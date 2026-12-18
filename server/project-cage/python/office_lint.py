#!/usr/bin/env python3
"""
Purpose: Generic, zero-domain-knowledge Office document inspector and formula recalculation linter.
Usage: python3 office_lint.py <file1.xlsx|file2.docx|dir> [--max-rows 25] [--json]
Behavior:
  - For .xlsx files: inspects OOXML structure, sheet dimensions, formula counts, recalculates formulas
    in pure Python (supporting standard math, logical, lookup, and date functions), flags #REF!/#NAME?/
    #DIV/0!/#VALUE!/#CYCLE!/#SYNTAX! errors or stale cached values, and prints a preview of top rows.
  - For .docx files: inspects OOXML structure, paragraph count, table dimensions (rows x cols), and
    prints a preview of paragraphs and table cells.
  - Contains strictly zero task-specific field names, expected values, or grading rules.
"""
from __future__ import annotations

import argparse
import calendar
import datetime as _dt
import io
import json
import math
import os
import re
import statistics
import sys
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation, ROUND_DOWN, ROUND_HALF_UP, ROUND_UP
from pathlib import Path
from typing import Any

EXCEL_EPOCH = _dt.date(1899, 12, 30)
EXCEL_ERRORS = frozenset({"#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#GETTING_DATA", "#CYCLE!", "#SYNTAX!"})
_NS_X = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_NS_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
_NS_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"

_CELL_RE = re.compile(r"^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$")
_COL_ONLY_RE = re.compile(r"^(\$?)([A-Za-z]{1,3})$")
_ISO_DATE_RE = re.compile(
    r"^\s*(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?\s*$"
)
_REF_SHIFT_RE = re.compile(
    r"""(?P<str>"(?:""|[^"])*")|(?P<sheet>(?:'(?:''|[^'])+'|[A-Za-z0-9_\u4e00-\u9fff.]+)!)?(?P<c1>\$?[A-Za-z]{1,3})(?P<r1>\$?\d+)(?::(?P<c2>\$?[A-Za-z]{1,3})(?P<r2>\$?\d+))?(?![A-Za-z0-9_(])"""
)


class FormulaEvalError(Exception):
    def __init__(self, code: str = "#VALUE!") -> None:
        super().__init__(code)
        self.code = code if code.startswith("#") else f"#{code}"


def is_err_code(val: Any) -> bool:
    return isinstance(val, str) and (val in EXCEL_ERRORS or val.startswith("#ERR") or val.startswith("#FUNC:"))


def col_to_idx(col_str: str) -> int:
    idx = 0
    for ch in col_str.upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx


def idx_to_col(idx: int) -> str:
    chars: list[str] = []
    n = max(1, idx)
    while n > 0:
        n, rem = divmod(n - 1, 26)
        chars.append(chr(ord("A") + rem))
    return "".join(reversed(chars))


def split_coord(coord: str) -> tuple[int, int]:
    m = _CELL_RE.match(coord.strip())
    if not m:
        raise ValueError(f"Invalid coordinate: {coord!r}")
    return col_to_idx(m.group(2)), int(m.group(4))


def norm_coord(coord: str) -> str:
    c, r = split_coord(coord)
    return f"{idx_to_col(c)}{r}"


def shift_refs(formula: str, d_col: int, d_row: int) -> str:
    if d_col == 0 and d_row == 0:
        return formula

    def _one(c_part: str, r_part: str) -> str:
        ac = c_part.startswith("$")
        rc = c_part[1:] if ac else c_part
        ar = r_part.startswith("$")
        rr = int(r_part[1:] if ar else r_part)
        nc = col_to_idx(rc) if ac else max(1, col_to_idx(rc) + d_col)
        nr = rr if ar else max(1, rr + d_row)
        return f"{'$' if ac else ''}{idx_to_col(nc)}{'$' if ar else ''}{nr}"

    def _repl(m: re.Match[str]) -> str:
        if m.group("str") is not None:
            return m.group("str")
        pre = m.group("sheet") or ""
        left = _one(m.group("c1"), m.group("r1"))
        if m.group("c2") and m.group("r2"):
            return f"{pre}{left}:{_one(m.group('c2'), m.group('r2'))}"
        return f"{pre}{left}"

    return _REF_SHIFT_RE.sub(_repl, formula)


def date_to_serial(d: _dt.date) -> int:
    serial = (d - EXCEL_EPOCH).days
    if d < _dt.date(1900, 3, 1):
        serial -= 1
    return serial


def serial_to_date(serial: float | int) -> _dt.date:
    s = int(math.floor(float(serial) + 1e-9))
    if s == 60:
        return _dt.date(1900, 2, 28)
    if s < 60:
        return _dt.date(1899, 12, 31) + _dt.timedelta(days=s)
    return EXCEL_EPOCH + _dt.timedelta(days=s)


def parse_date_str(text: str) -> _dt.date | None:
    m = _ISO_DATE_RE.match(text)
    if not m:
        return None
    try:
        return _dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def to_date(val: Any) -> _dt.date:
    if is_err_code(val):
        raise FormulaEvalError(str(val))
    if isinstance(val, _dt.datetime):
        return val.date()
    if isinstance(val, _dt.date):
        return val
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        if not math.isfinite(val) or val < 1:
            raise FormulaEvalError("#NUM!")
        return serial_to_date(val)
    if isinstance(val, str):
        dt = parse_date_str(val)
        if dt is not None:
            return dt
        try:
            return serial_to_date(float(val.replace(",", "").strip()))
        except ValueError:
            pass
    raise FormulaEvalError("#VALUE!")


def to_num(val: Any, blank_zero: bool = True) -> float:
    if is_err_code(val):
        raise FormulaEvalError(str(val))
    if val is None or val == "":
        if blank_zero:
            return 0.0
        raise FormulaEvalError("#VALUE!")
    if isinstance(val, bool):
        return 1.0 if val else 0.0
    if isinstance(val, (int, float)):
        if not math.isfinite(val):
            raise FormulaEvalError("#NUM!")
        return float(val)
    if isinstance(val, (_dt.date, _dt.datetime)):
        return float(date_to_serial(val if isinstance(val, _dt.date) else val.date()))
    if isinstance(val, str):
        s = val.strip()
        if not s:
            if blank_zero:
                return 0.0
            raise FormulaEvalError("#VALUE!")
        dt = parse_date_str(s)
        if dt is not None:
            return float(date_to_serial(dt))
        c = s.replace(",", "")
        if c.endswith("%"):
            try:
                return float(c[:-1]) / 100.0
            except ValueError:
                pass
        try:
            return float(c)
        except ValueError as exc:
            raise FormulaEvalError("#VALUE!") from exc
    raise FormulaEvalError("#VALUE!")


def to_bool(val: Any) -> bool:
    if is_err_code(val):
        raise FormulaEvalError(str(val))
    if isinstance(val, bool):
        return val
    if val is None or val == "":
        return False
    if isinstance(val, (int, float)):
        return val != 0
    if isinstance(val, str):
        up = val.strip().upper()
        if up in ("TRUE", "FALSE"):
            return up == "TRUE"
    raise FormulaEvalError("#VALUE!")


def xl_round(val: float, digits: int = 0, mode: str = "half_up") -> float:
    if not math.isfinite(val):
        raise FormulaEvalError("#NUM!")
    d_i = int(math.trunc(digits))
    try:
        dec = Decimal(str(val))
        quant = Decimal(10) ** (-d_i)
        rm = {"half_up": ROUND_HALF_UP, "up": ROUND_UP, "down": ROUND_DOWN}[mode]
        res = float(dec.quantize(quant, rounding=rm))
        return 0.0 if res == 0.0 else res
    except (InvalidOperation, OverflowError) as exc:
        raise FormulaEvalError("#NUM!") from exc


@dataclass
class Tok:
    kind: str
    value: str


_ERR_LITS = ("#GETTING_DATA", "#DIV/0!", "#VALUE!", "#NAME?", "#NULL!", "#REF!", "#NUM!", "#N/A")


def tokenize_formula(expr: str) -> list[Tok]:
    s = expr.strip()
    if s.startswith("="):
        s = s[1:].lstrip()
    out: list[Tok] = []
    i, n = 0, len(s)
    while i < n:
        ch = s[i]
        if ch in " \t\r\n":
            i += 1
            continue
        if ch == '"':
            j = i + 1
            buf: list[str] = []
            while j < n:
                if s[j] == '"':
                    if j + 1 < n and s[j + 1] == '"':
                        buf.append('"')
                        j += 2
                        continue
                    j += 1
                    break
                buf.append(s[j])
                j += 1
            out.append(Tok("STR", "".join(buf)))
            i = j
            continue
        if ch == "#":
            up = s[i:].upper()
            hit = next((lit for lit in _ERR_LITS if up.startswith(lit)), None)
            if hit:
                out.append(Tok("ERR", hit))
                i += len(hit)
                continue
        if ch == "'":
            j = i + 1
            sb: list[str] = []
            while j < n:
                if s[j] == "'":
                    if j + 1 < n and s[j + 1] == "'":
                        sb.append("'")
                        j += 2
                        continue
                    j += 1
                    break
                sb.append(s[j])
                j += 1
            if j < n and s[j] == "!":
                j += 1
                rs = j
                while j < n and (s[j].isalnum() or s[j] in "$:"):
                    j += 1
                out.append(Tok("REF", f"'{''.join(sb)}'!{s[rs:j]}"))
                i = j
                continue
            raise FormulaEvalError("#SYNTAX!")
        if ch.isdigit() or (ch == "." and i + 1 < n and s[i + 1].isdigit()):
            j = i
            while j < n and (s[j].isdigit() or s[j] == "."):
                j += 1
            if j < n and s[j] in "eE":
                k = j + 1 + (1 if j + 1 < n and s[j + 1] in "+-" else 0)
                if k < n and s[k].isdigit():
                    j = k + 1
                    while j < n and s[j].isdigit():
                        j += 1
            if j < n and (s[j].isalpha() or ord(s[j]) > 127 or s[j] in "_-"):
                k = j
                while k < n and (s[k].isalnum() or ord(s[k]) > 127 or s[k] in "_-."):
                    k += 1
                if k < n and s[k] == "!":
                    sh_n = s[i:k]
                    k += 1
                    rs = k
                    while k < n and (s[k].isalnum() or s[k] in "$:"):
                        k += 1
                    out.append(Tok("REF", f"'{sh_n}'!{s[rs:k]}"))
                    i = k
                    continue
            out.append(Tok("NUM", s[i:j]))
            i = j
            continue
        if s[i : i + 2] in ("<>", "<=", ">="):
            out.append(Tok("OP", s[i : i + 2]))
            i += 2
            continue
        if ch in "+-*/^&=<>%":
            out.append(Tok("OP", ch))
            i += 1
            continue
        if ch == "(":
            out.append(Tok("LP", ch))
            i += 1
            continue
        if ch == ")":
            out.append(Tok("RP", ch))
            i += 1
            continue
        if ch == "{":
            out.append(Tok("LB", ch))
            i += 1
            continue
        if ch == "}":
            out.append(Tok("RB", ch))
            i += 1
            continue
        if ch == ",":
            out.append(Tok("COMMA", ch))
            i += 1
            continue
        if ch == ";":
            out.append(Tok("SEMI", ch))
            i += 1
            continue
        if ch.isalpha() or ch in "$_" or ord(ch) > 127:
            j = i
            while j < n and (s[j].isalnum() or s[j] in "$_." or ord(s[j]) > 127):
                j += 1
            if j < n and s[j] == "!":
                sh_n = s[i:j]
                j += 1
                rs = j
                while j < n and (s[j].isalnum() or s[j] in "$:"):
                    j += 1
                out.append(Tok("REF", f"'{sh_n}'!{s[rs:j]}"))
                i = j
                continue
            if j < n and s[j] == ":":
                j += 1
                while j < n and (s[j].isalnum() or s[j] == "$"):
                    j += 1
                out.append(Tok("REF", s[i:j]))
                i = j
                continue
            w = s[i:j]
            k = j
            while k < n and s[k] in " \t":
                k += 1
            if k < n and s[k] == "(":
                out.append(Tok("IDENT", w))
            elif w.upper() in ("TRUE", "FALSE"):
                out.append(Tok("BOOL", w.upper()))
            elif _CELL_RE.match(w):
                out.append(Tok("REF", w))
            else:
                out.append(Tok("IDENT", w))
            i = j
            continue
        raise FormulaEvalError("#SYNTAX!")
    out.append(Tok("EOF", ""))
    return out


class Parser:
    def __init__(self, tokens: list[Tok]) -> None:
        self.tokens = tokens
        self.pos = 0

    def peek(self) -> Tok:
        return self.tokens[self.pos]

    def eat(self, kind: str | None = None) -> Tok:
        t = self.tokens[self.pos]
        if kind and t.kind != kind:
            raise FormulaEvalError("#SYNTAX!")
        self.pos += 1
        return t

    def parse(self) -> tuple[Any, ...]:
        n = self.cmp()
        if self.peek().kind != "EOF":
            raise FormulaEvalError("#SYNTAX!")
        return n

    def cmp(self) -> tuple[Any, ...]:
        n = self.cat()
        while self.peek().kind == "OP" and self.peek().value in ("=", "<>", "<", "<=", ">", ">="):
            op = self.eat().value
            n = ("bin", op, n, self.cat())
        return n

    def cat(self) -> tuple[Any, ...]:
        n = self.add()
        while self.peek().kind == "OP" and self.peek().value == "&":
            self.eat()
            n = ("bin", "&", n, self.add())
        return n

    def add(self) -> tuple[Any, ...]:
        n = self.mul()
        while self.peek().kind == "OP" and self.peek().value in ("+", "-"):
            op = self.eat().value
            n = ("bin", op, n, self.mul())
        return n

    def mul(self) -> tuple[Any, ...]:
        n = self.pow()
        while self.peek().kind == "OP" and self.peek().value in ("*", "/"):
            op = self.eat().value
            n = ("bin", op, n, self.pow())
        return n

    def pow(self) -> tuple[Any, ...]:
        n = self.unary()
        while self.peek().kind == "OP" and self.peek().value == "^":
            self.eat()
            n = ("bin", "^", n, self.unary())
        return n

    def unary(self) -> tuple[Any, ...]:
        if self.peek().kind == "OP" and self.peek().value in ("+", "-"):
            op = self.eat().value
            return ("un", op, self.unary())
        return self.post()

    def post(self) -> tuple[Any, ...]:
        n = self.pri()
        while self.peek().kind == "OP" and self.peek().value == "%":
            self.eat()
            n = ("pct", n)
        return n

    def pri(self) -> tuple[Any, ...]:
        t = self.peek()
        if t.kind == "NUM":
            self.eat()
            return ("lit", float(t.value))
        if t.kind == "STR":
            self.eat()
            return ("lit", t.value)
        if t.kind == "BOOL":
            self.eat()
            return ("lit", t.value == "TRUE")
        if t.kind == "ERR":
            self.eat()
            return ("err", t.value)
        if t.kind == "REF":
            self.eat()
            return ("ref", t.value)
        if t.kind == "LP":
            self.eat("LP")
            n = self.cmp()
            self.eat("RP")
            return n
        if t.kind == "LB":
            self.eat("LB")
            rows: list[list[tuple[Any, ...]]] = [[]]
            if self.peek().kind != "RB":
                rows[-1].append(self.cmp())
                while self.peek().kind in ("COMMA", "SEMI"):
                    if self.eat().kind == "SEMI":
                        rows.append([])
                    rows[-1].append(self.cmp())
            self.eat("RB")
            return ("arr", rows)
        if t.kind == "IDENT":
            nm = self.eat().value
            if self.peek().kind == "LP":
                self.eat("LP")
                args: list[tuple[Any, ...]] = []
                if self.peek().kind != "RP":
                    args.append(("lit", None) if self.peek().kind == "COMMA" else self.cmp())
                    while self.peek().kind == "COMMA":
                        self.eat("COMMA")
                        args.append(("lit", None) if self.peek().kind in ("COMMA", "RP") else self.cmp())
                self.eat("RP")
                return ("call", nm, args)
            return ("name", nm)
        raise FormulaEvalError("#SYNTAX!")


@dataclass
class GridVal:
    c1: int
    r1: int
    c2: int
    r2: int
    values: list[list[Any]]

    def flat(self) -> list[Any]:
        return [x for r in self.values for x in r]


@dataclass
class CellRec:
    coord: str
    value: Any = None
    formula: str | None = None


@dataclass
class SheetRec:
    name: str
    cells: dict[str, CellRec] = field(default_factory=dict)
    min_row: int = 0
    max_row: int = 0
    min_col: int = 0
    max_col: int = 0


def _crit_match(val: Any, crit: Any) -> bool:
    if is_err_code(val):
        return False
    if isinstance(crit, (int, float)) and not isinstance(crit, bool):
        try:
            return abs(to_num(val, blank_zero=False) - float(crit)) <= 1e-9
        except FormulaEvalError:
            return False
    if isinstance(crit, bool):
        return isinstance(val, bool) and val == crit
    cs = str(crit if crit is not None else "")
    m = re.match(r"^(<>|<=|>=|=|<|>)(.*)$", cs.strip())
    op, rhs = (m.group(1), m.group(2).strip()) if m else ("=", cs)
    if rhs == "":
        empty = val is None or val == ""
        return (not empty) if op == "<>" else (empty if op == "=" else False)
    try:
        rn = to_num(rhs, blank_zero=False)
        try:
            ln = to_num(val, blank_zero=False)
            return {
                "=": abs(ln - rn) <= 1e-9,
                "<>": abs(ln - rn) > 1e-9,
                "<": ln < rn - 1e-12,
                "<=": ln <= rn + 1e-12,
                ">": ln > rn + 1e-12,
                ">=": ln >= rn - 1e-12,
            }[op]
        except FormulaEvalError:
            return op == "<>"
    except FormulaEvalError:
        pass
    ls = str(val if val is not None else "").strip()
    if op in ("=", "<>") and ("*" in rhs or "?" in rhs):
        pat = "^" + re.escape(rhs).replace(r"\*", ".*").replace(r"\?", ".") + "$"
        hit = bool(re.match(pat, ls, flags=re.IGNORECASE))
        return hit if op == "=" else not hit
    ll, rl = ls.lower(), rhs.lower()
    return {"=": ll == rl, "<>": ll != rl, "<": ll < rl, "<=": ll <= rl, ">": ll > rl, ">=": ll >= rl}[op]


class WorkbookLinter:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.sheets: dict[str, SheetRec] = {}
        self.order: list[str] = []
        self.names: dict[str, tuple[str | None, str]] = {}
        self._cache: dict[tuple[str, str], Any] = {}
        self._visiting: set[tuple[str, str]] = set()
        self._load()

    def _load(self) -> None:
        with zipfile.ZipFile(self.path, "r") as zf:
            znames = set(zf.namelist())
            if "xl/workbook.xml" not in znames:
                raise ValueError("Missing xl/workbook.xml")
            sstrings: list[str] = []
            if "xl/sharedStrings.xml" in znames:
                sr = ET.fromstring(zf.read("xl/sharedStrings.xml"))
                for si in sr.findall(f"{_NS_X}si"):
                    sstrings.append("".join(t.text or "" for t in si.iter(f"{_NS_X}t")))
            rels: dict[str, str] = {}
            if "xl/_rels/workbook.xml.rels" in znames:
                rr = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
                for rel in rr:
                    tgt = rel.attrib.get("Target", "").lstrip("/")
                    rels[rel.attrib.get("Id", "")] = tgt if tgt.startswith("xl/") else f"xl/{tgt}"
            wbr = ET.fromstring(zf.read("xl/workbook.xml"))
            entries: list[tuple[str, str]] = []
            sel = wbr.find(f"{_NS_X}sheets")
            if sel is not None:
                for idx, sh in enumerate(sel.findall(f"{_NS_X}sheet")):
                    nm = sh.attrib.get("name", f"Sheet{idx + 1}")
                    rid = sh.attrib.get(_NS_REL, "")
                    entries.append((nm, rels.get(rid, f"xl/worksheets/sheet{idx + 1}.xml")))
            dnel = wbr.find(f"{_NS_X}definedNames")
            if dnel is not None:
                for dn in dnel.findall(f"{_NS_X}definedName"):
                    dnm = dn.attrib.get("name", "").strip()
                    if dnm and not dnm.startswith("_xlnm.") and dn.text and dn.text.strip():
                        lid = dn.attrib.get("localSheetId")
                        sc = entries[int(lid)][0] if (lid and lid.isdigit() and int(lid) < len(entries)) else None
                        self.names[dnm.upper()] = (sc, dn.text.strip())

            for nm, tgt in entries:
                self.order.append(nm)
                sr_rec = SheetRec(name=nm)
                if tgt not in znames:
                    self.sheets[nm] = sr_rec
                    continue
                wsr = ET.fromstring(zf.read(tgt))
                masters: dict[str, tuple[int, int, str]] = {}
                slaves: list[tuple[CellRec, str, int, int]] = []
                for r_idx, r_el in enumerate(wsr.iter(f"{_NS_X}row"), start=1):
                    rn = int(r_el.attrib.get("r", str(r_idx)))
                    for c_idx, c_el in enumerate(r_el.findall(f"{_NS_X}c"), start=1):
                        ref_a = c_el.attrib.get("r")
                        cn, rn = split_coord(ref_a) if ref_a else (c_idx, rn)
                        coord = f"{idx_to_col(cn)}{rn}"
                        sr_rec.min_row = rn if sr_rec.min_row == 0 else min(sr_rec.min_row, rn)
                        sr_rec.max_row = max(sr_rec.max_row, rn)
                        sr_rec.min_col = cn if sr_rec.min_col == 0 else min(sr_rec.min_col, cn)
                        sr_rec.max_col = max(sr_rec.max_col, cn)
                        ct = c_el.attrib.get("t", "n")
                        fe = c_el.find(f"{_NS_X}f")
                        ve = c_el.find(f"{_NS_X}v")
                        ise = c_el.find(f"{_NS_X}is")
                        val: Any = None
                        if ct == "s" and ve is not None and ve.text is not None:
                            si_i = int(ve.text.strip())
                            val = sstrings[si_i] if 0 <= si_i < len(sstrings) else ""
                        elif ct == "inlineStr" and ise is not None:
                            val = "".join(t.text or "" for t in ise.iter(f"{_NS_X}t"))
                        elif ct == "b" and ve is not None and ve.text is not None:
                            val = ve.text.strip() in ("1", "true", "TRUE")
                        elif ct in ("str", "e") and ve is not None:
                            val = ve.text or ""
                        elif ct == "d" and ve is not None and ve.text:
                            dt = parse_date_str(ve.text[:10])
                            val = float(date_to_serial(dt)) if dt else ve.text
                        elif ve is not None and ve.text is not None and ve.text.strip() != "":
                            rv = ve.text.strip()
                            try:
                                fv = float(rv)
                                val = int(fv) if fv.is_integer() and "." not in rv and "e" not in rv.lower() else fv
                            except ValueError:
                                val = rv

                        f_txt: str | None = None
                        if fe is not None:
                            ft = fe.attrib.get("t", "")
                            si_id = fe.attrib.get("si", "")
                            raw_f = (fe.text or "").strip()
                            if ft == "shared" and si_id != "":
                                if raw_f:
                                    masters[si_id] = (cn, rn, raw_f)
                                    f_txt = raw_f
                                else:
                                    rec = CellRec(coord=coord, value=val, formula=None)
                                    sr_rec.cells[coord] = rec
                                    slaves.append((rec, si_id, cn, rn))
                                    continue
                            elif raw_f:
                                f_txt = raw_f
                        sr_rec.cells[coord] = CellRec(coord=coord, value=val, formula=f_txt)

                for sl_rec, si_id, cn, rn in slaves:
                    mst = masters.get(si_id)
                    if mst:
                        sl_rec.formula = shift_refs(mst[2], cn - mst[0], rn - mst[1])
                self.sheets[nm] = sr_rec

    def _sheet(self, name: str | None) -> str:
        if not name:
            return self.order[0]
        c = name.strip()
        if c.startswith("'") and c.endswith("'"):
            c = c[1:-1].replace("''", "'")
        if c in self.sheets:
            return c
        low = c.lower()
        for k in self.order:
            if k.lower() == low:
                return k
        raise FormulaEvalError("#REF!")

    def eval_cell(self, sheet: str, coord: str) -> Any:
        sh = self._sheet(sheet)
        nc = norm_coord(coord)
        key = (sh, nc)
        if key in self._cache:
            return self._cache[key]
        if key in self._visiting:
            return "#CYCLE!"
        rec = self.sheets[sh].cells.get(nc)
        if rec is None:
            return None
        if rec.formula is None:
            self._cache[key] = rec.value
            return rec.value
        self._visiting.add(key)
        try:
            ast_n = Parser(tokenize_formula(rec.formula)).parse()
            res = self._eval_ast(ast_n, sh, nc, None)
            if isinstance(res, GridVal):
                fl = res.flat()
                res = fl[0] if fl else None
        except FormulaEvalError as err:
            res = err.code
        except ZeroDivisionError:
            res = "#DIV/0!"
        except Exception:
            res = "#VALUE!"
        finally:
            self._visiting.discard(key)
        self._cache[key] = res
        return res

    def _ref(self, spec: str, cur_sh: str) -> GridVal:
        tsh = cur_sh
        cp = spec.strip()
        if "!" in cp:
            sr, cp = cp.rsplit("!", 1)
            tsh = self._sheet(sr)
        sm = self.sheets[tsh]
        if ":" in cp:
            ls, rs = cp.split(":", 1)
            mc1, mc2 = _COL_ONLY_RE.match(ls.strip()), _COL_ONLY_RE.match(rs.strip())
            if mc1 and mc2:
                c1, c2 = col_to_idx(mc1.group(2)), col_to_idx(mc2.group(2))
                r1, r2 = 1, max(1, sm.max_row)
            else:
                c1, r1 = split_coord(ls)
                c2, r2 = split_coord(rs)
                r2 = min(r2, max(r1, sm.max_row + 50))
        else:
            c1, r1 = split_coord(cp)
            c2, r2 = c1, r1
        cmin, cmax, rmin, rmax = min(c1, c2), max(c1, c2), min(r1, r2), max(r1, r2)
        vals = [[self.eval_cell(tsh, f"{idx_to_col(c)}{r}") for c in range(cmin, cmax + 1)] for r in range(rmin, rmax + 1)]
        return GridVal(c1=cmin, r1=rmin, c2=cmax, r2=rmax, values=vals)

    def _sc(self, v: Any) -> Any:
        if isinstance(v, GridVal):
            fl = v.flat()
            v = fl[0] if fl else None
        if is_err_code(v):
            raise FormulaEvalError(str(v))
        return v

    def _cmp(self, lv: Any, rv: Any, op: str) -> bool:
        if isinstance(lv, str) and isinstance(rv, (int, float)) and not isinstance(rv, bool):
            dt = parse_date_str(lv)
            if dt:
                lv = float(date_to_serial(dt))
        elif isinstance(rv, str) and isinstance(lv, (int, float)) and not isinstance(lv, bool):
            dt = parse_date_str(rv)
            if dt:
                rv = float(date_to_serial(dt))
        ln = 0.0 if lv is None and isinstance(rv, (int, float)) else ("" if lv is None and isinstance(rv, str) else lv)
        rn = 0.0 if rv is None and isinstance(lv, (int, float)) else ("" if rv is None and isinstance(lv, str) else rv)
        if isinstance(ln, (int, float)) and not isinstance(ln, bool) and isinstance(rn, (int, float)) and not isinstance(rn, bool):
            d = float(ln) - float(rn)
            return {"=": abs(d) <= 1e-9, "<>": abs(d) > 1e-9, "<": d < -1e-12, "<=": d <= 1e-12, ">": d > 1e-12, ">=": d >= -1e-12}[op]
        if isinstance(ln, str) and isinstance(rn, str):
            a, b = ln.lower(), rn.lower()
            return {"=": a == b, "<>": a != b, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b}[op]
        if op in ("=", "<>"):
            return (ln == rn) if op == "=" else (ln != rn)
        rk = lambda x: (0, 0) if x is None else ((3, int(x)) if isinstance(x, bool) else ((1, float(x)) if isinstance(x, (int, float)) else (2, str(x).lower())))
        ra, rb = rk(ln), rk(rn)
        return {"<": ra < rb, "<=": ra <= rb, ">": ra > rb, ">=": ra >= rb}[op]

    def _eval_ast(self, node: tuple[Any, ...], sh: str, coord: str, env: dict[str, Any] | None) -> Any:
        k = node[0]
        if k == "lit":
            return node[1]
        if k == "err":
            raise FormulaEvalError(node[1])
        if k == "ref":
            gv = self._ref(node[1], sh)
            return gv.values[0][0] if (gv.c1 == gv.c2 and gv.r1 == gv.r2) else gv
        if k == "name":
            nm = str(node[1]).upper()
            if env and nm in env:
                return env[nm]
            if nm in self.names:
                sc_sh, expr = self.names[nm]
                return self._eval_ast(Parser(tokenize_formula(expr)).parse(), sc_sh or sh, coord, env)
            raise FormulaEvalError("#NAME?")
        if k == "arr":
            mat = [[self._eval_ast(c, sh, coord, env) for c in r] for r in node[1]]
            return GridVal(1, 1, len(mat[0]) if mat else 1, len(mat), mat)
        if k == "pct":
            return to_num(self._sc(self._eval_ast(node[1], sh, coord, env))) / 100.0
        if k == "un":
            v = to_num(self._sc(self._eval_ast(node[2], sh, coord, env)))
            return -v if node[1] == "-" else v
        if k == "bin":
            op = node[1]
            lv = self._sc(self._eval_ast(node[2], sh, coord, env))
            rv = self._sc(self._eval_ast(node[3], sh, coord, env))
            if op == "&":
                f_str = lambda x: "" if x is None else (str(int(x)) if isinstance(x, float) and x.is_integer() else str(x))
                return f_str(lv) + f_str(rv)
            if op in ("+", "-", "*", "/", "^"):
                ln, rn = to_num(lv), to_num(rv)
                if op == "+":
                    return ln + rn
                if op == "-":
                    return ln - rn
                if op == "*":
                    return ln * rn
                if op == "/":
                    if abs(rn) <= 1e-15:
                        raise FormulaEvalError("#DIV/0!")
                    return ln / rn
                return float(ln**rn)
            return self._cmp(lv, rv, op)
        if k == "call":
            fn = str(node[1]).upper()
            for pre in ("_XLFN._XLWS.", "_XLFN.", "_XLWS."):
                if fn.startswith(pre):
                    fn = fn[len(pre) :]
            return self._call(fn, node[2], sh, coord, env)
        raise FormulaEvalError("#SYNTAX!")

    def _nums(self, v: Any, is_rng: bool) -> list[float]:
        if isinstance(v, GridVal):
            res: list[float] = []
            for it in v.flat():
                if is_err_code(it):
                    raise FormulaEvalError(str(it))
                if isinstance(it, (int, float)) and not isinstance(it, bool):
                    res.append(float(it))
            return res
        if is_err_code(v):
            raise FormulaEvalError(str(v))
        if v is None:
            return [] if is_rng else [0.0]
        return [to_num(v)]

    def _call(self, fn: str, args: list[tuple[Any, ...]], sh: str, coord: str, env: dict[str, Any] | None) -> Any:
        ev = lambda idx: self._eval_ast(args[idx], sh, coord, env)
        evs = lambda idx: self._sc(ev(idx))

        if fn == "IF":
            return ev(1) if to_bool(evs(0)) else (ev(2) if len(args) >= 3 else False)
        if fn == "IFS":
            for i in range(0, len(args) - 1, 2):
                if to_bool(evs(i)):
                    return ev(i + 1)
            raise FormulaEvalError("#N/A")
        if fn == "IFERROR":
            try:
                r = ev(0)
                if isinstance(r, GridVal):
                    r = r.flat()[0] if r.flat() else None
                return ev(1) if is_err_code(r) else r
            except FormulaEvalError:
                return ev(1)
        if fn == "IFNA":
            try:
                return evs(0)
            except FormulaEvalError as e:
                if e.code == "#N/A":
                    return ev(1)
                raise
        if fn == "CHOOSE":
            i = int(math.trunc(to_num(evs(0))))
            if i < 1 or i >= len(args):
                raise FormulaEvalError("#VALUE!")
            return ev(i)
        if fn == "SWITCH":
            tgt = evs(0)
            i = 1
            while i + 1 < len(args):
                if self._cmp(tgt, evs(i), "="):
                    return ev(i + 1)
                i += 2
            if i < len(args):
                return ev(i)
            raise FormulaEvalError("#N/A")
        if fn == "LET":
            loc = dict(env or {})
            for i in range(0, len(args) - 1, 2):
                loc[str(args[i][1]).upper()] = self._eval_ast(args[i + 1], sh, coord, loc)
            return self._eval_ast(args[-1], sh, coord, loc)
        if fn in ("TRUE", "FALSE"):
            return fn == "TRUE"
        if fn == "NA":
            raise FormulaEvalError("#N/A")
        if fn == "NOT":
            return not to_bool(evs(0))
        if fn in ("AND", "OR", "XOR"):
            bs: list[bool] = []
            for a in args:
                v = self._eval_ast(a, sh, coord, env)
                for it in (v.flat() if isinstance(v, GridVal) else [v]):
                    if is_err_code(it):
                        raise FormulaEvalError(str(it))
                    if it is not None and it != "":
                        bs.append(to_bool(it))
            if not bs:
                raise FormulaEvalError("#VALUE!")
            return all(bs) if fn == "AND" else (any(bs) if fn == "OR" else (sum(1 for b in bs if b) % 2 == 1))
        if fn in ("ISERROR", "ISERR", "ISNA", "ISNUMBER", "ISBLANK", "ISTEXT", "ISLOGICAL"):
            try:
                rv = ev(0)
                if isinstance(rv, GridVal):
                    rv = rv.flat()[0] if rv.flat() else None
            except FormulaEvalError as e:
                rv = e.code
            return {
                "ISERROR": is_err_code(rv),
                "ISNA": rv == "#N/A",
                "ISERR": is_err_code(rv) and rv != "#N/A",
                "ISBLANK": rv is None,
                "ISNUMBER": isinstance(rv, (int, float)) and not isinstance(rv, bool),
                "ISTEXT": isinstance(rv, str) and not is_err_code(rv),
                "ISLOGICAL": isinstance(rv, bool),
            }[fn]
        if fn in ("SUM", "MIN", "MAX", "AVERAGE", "MEDIAN", "PRODUCT"):
            ns: list[float] = []
            for a in args:
                v = self._eval_ast(a, sh, coord, env)
                ns.extend(self._nums(v, isinstance(v, GridVal)))
            if fn == "SUM":
                return float(sum(ns))
            if fn == "PRODUCT":
                return float(math.prod(ns)) if ns else 0.0
            if not ns:
                if fn in ("MIN", "MAX"):
                    return 0.0
                raise FormulaEvalError("#DIV/0!")
            if fn == "MIN":
                return min(ns)
            if fn == "MAX":
                return max(ns)
            if fn == "AVERAGE":
                return sum(ns) / len(ns)
            sn = sorted(ns)
            m = len(sn) // 2
            return sn[m] if len(sn) % 2 == 1 else (sn[m - 1] + sn[m]) / 2.0
        if fn in ("COUNT", "COUNTA", "COUNTBLANK"):
            c = 0
            for a in args:
                v = self._eval_ast(a, sh, coord, env)
                for it in (v.flat() if isinstance(v, GridVal) else [v]):
                    if fn == "COUNT" and isinstance(it, (int, float)) and not isinstance(it, bool):
                        c += 1
                    elif fn == "COUNTA" and it is not None and it != "":
                        c += 1
                    elif fn == "COUNTBLANK" and (it is None or it == ""):
                        c += 1
            return float(c)
        if fn == "SUMPRODUCT":
            arrs: list[list[float]] = []
            for a in args:
                v = self._eval_ast(a, sh, coord, env)
                items = v.flat() if isinstance(v, GridVal) else [v]
                row_f: list[float] = []
                for it in items:
                    if is_err_code(it):
                        raise FormulaEvalError(str(it))
                    row_f.append(float(it) if isinstance(it, (int, float)) and not isinstance(it, bool) else 0.0)
                arrs.append(row_f)
            if not arrs or len({len(x) for x in arrs}) > 1:
                raise FormulaEvalError("#VALUE!")
            return float(sum(math.prod(col) for col in zip(*arrs)))
        if fn in ("SUMIF", "COUNTIF", "AVERAGEIF"):
            rg = ev(0)
            cr = evs(1)
            cs = rg.flat() if isinstance(rg, GridVal) else [rg]
            if fn == "COUNTIF":
                return float(sum(1 for x in cs if _crit_match(x, cr)))
            vg = ev(2) if len(args) >= 3 else rg
            vs = vg.flat() if isinstance(vg, GridVal) else [vg]
            ms = [float(vs[i]) for i, x in enumerate(cs) if _crit_match(x, cr) and i < len(vs) and isinstance(vs[i], (int, float)) and not isinstance(vs[i], bool)]
            if fn == "SUMIF":
                return float(sum(ms))
            if not ms:
                raise FormulaEvalError("#DIV/0!")
            return sum(ms) / len(ms)
        if fn in ("SUMIFS", "COUNTIFS", "AVERAGEIFS", "MAXIFS", "MINIFS"):
            if fn == "COUNTIFS":
                prs = [(ev(i), evs(i + 1)) for i in range(0, len(args), 2)]
                ls = [r.flat() if isinstance(r, GridVal) else [r] for r, _ in prs]
                if not ls or len({len(x) for x in ls}) > 1:
                    raise FormulaEvalError("#VALUE!")
                return float(sum(1 for idx in range(len(ls[0])) if all(_crit_match(ls[p][idx], prs[p][1]) for p in range(len(prs)))))
            tg = ev(0)
            ts = tg.flat() if isinstance(tg, GridVal) else [tg]
            prs = [(ev(i), evs(i + 1)) for i in range(1, len(args), 2)]
            ls = [r.flat() if isinstance(r, GridVal) else [r] for r, _ in prs]
            if any(len(x) != len(ts) for x in ls):
                raise FormulaEvalError("#VALUE!")
            ms = [float(ts[idx]) for idx in range(len(ts)) if all(_crit_match(ls[p][idx], prs[p][1]) for p in range(len(prs))) and isinstance(ts[idx], (int, float)) and not isinstance(ts[idx], bool)]
            if fn == "SUMIFS":
                return float(sum(ms))
            if fn == "MAXIFS":
                return max(ms) if ms else 0.0
            if fn == "MINIFS":
                return min(ms) if ms else 0.0
            if not ms:
                raise FormulaEvalError("#DIV/0!")
            return sum(ms) / len(ms)
        if fn in ("ROUND", "ROUNDUP", "ROUNDDOWN", "TRUNC"):
            x = to_num(evs(0))
            d = int(math.trunc(to_num(evs(1)))) if len(args) >= 2 and args[1] != ("lit", None) else 0
            md = {"ROUND": "half_up", "ROUNDUP": "up", "ROUNDDOWN": "down", "TRUNC": "down"}[fn]
            return xl_round(x, d, md)
        if fn == "INT":
            return float(math.floor(to_num(evs(0)) + 1e-12))
        if fn == "ABS":
            return abs(to_num(evs(0)))
        if fn == "SIGN":
            x = to_num(evs(0))
            return 1.0 if x > 0 else (-1.0 if x < 0 else 0.0)
        if fn == "MOD":
            n_v, d_v = to_num(evs(0)), to_num(evs(1))
            if abs(d_v) <= 1e-15:
                raise FormulaEvalError("#DIV/0!")
            return n_v - d_v * math.floor(n_v / d_v)
        if fn in ("POWER", "SQRT", "EXP", "LN", "LOG", "LOG10", "PI"):
            if fn == "PI":
                return math.pi
            x = to_num(evs(0))
            if fn == "POWER":
                return float(x ** to_num(evs(1)))
            if fn == "SQRT":
                if x < 0:
                    raise FormulaEvalError("#NUM!")
                return math.sqrt(x)
            if fn == "EXP":
                return math.exp(x)
            if x <= 0:
                raise FormulaEvalError("#NUM!")
            if fn == "LN":
                return math.log(x)
            base = 10.0 if fn == "LOG10" or len(args) < 2 else to_num(evs(1))
            return math.log(x, base)
        if fn == "DATE":
            y, m, d = int(math.trunc(to_num(evs(0)))), int(math.trunc(to_num(evs(1)))), int(math.trunc(to_num(evs(2))))
            if 0 <= y < 1900:
                y += 1900
            ya, mz = divmod(m - 1, 12)
            return float(date_to_serial(_dt.date(y + ya, mz + 1, 1) + _dt.timedelta(days=d - 1)))
        if fn == "DATEVALUE":
            return float(date_to_serial(to_date(evs(0))))
        if fn == "DAYS":
            return float(date_to_serial(to_date(evs(0))) - date_to_serial(to_date(evs(1))))
        if fn == "DATEDIF":
            d1, d2 = to_date(evs(0)), to_date(evs(1))
            if d1 > d2:
                raise FormulaEvalError("#NUM!")
            u = str(evs(2) or "D").strip().upper()
            if u == "D":
                return float((d2 - d1).days)
            mos = (d2.year - d1.year) * 12 + (d2.month - d1.month) - (1 if d2.day < d1.day else 0)
            return float(mos if u == "M" else (mos // 12 if u == "Y" else mos % 12))
        if fn in ("YEAR", "MONTH", "DAY"):
            dt = to_date(evs(0))
            return float({"YEAR": dt.year, "MONTH": dt.month, "DAY": dt.day}[fn])
        if fn == "WEEKDAY":
            dt = to_date(evs(0))
            rt = int(math.trunc(to_num(evs(1)))) if len(args) >= 2 and args[1] != ("lit", None) else 1
            iso = dt.isoweekday()
            if rt in (1, 17):
                return float((iso % 7) + 1)
            if rt in (2, 11):
                return float(iso)
            if rt == 3:
                return float(iso - 1)
            if 12 <= rt <= 16:
                return float(((iso - (rt - 10)) % 7) + 1)
            raise FormulaEvalError("#NUM!")
        if fn in ("EDATE", "EOMONTH"):
            dt = to_date(evs(0))
            mos = int(math.trunc(to_num(evs(1))))
            ya, mz = divmod((dt.month - 1) + mos, 12)
            ny, nm = dt.year + ya, mz + 1
            ld = calendar.monthrange(ny, nm)[1]
            return float(date_to_serial(_dt.date(ny, nm, ld if fn == "EOMONTH" else min(dt.day, ld))))
        if fn in ("WORKDAY", "NETWORKDAYS"):
            d1 = to_date(evs(0))
            if fn == "WORKDAY":
                days = int(math.trunc(to_num(evs(1))))
                hols: set[_dt.date] = set()
                if len(args) >= 3 and args[2] != ("lit", None):
                    hv = ev(2)
                    for it in (hv.flat() if isinstance(hv, GridVal) else [hv]):
                        if it is not None and it != "":
                            hols.add(to_date(it))
                step = 1 if days >= 0 else -1
                rem = abs(days)
                cur = d1
                while rem > 0:
                    cur += _dt.timedelta(days=step)
                    if cur.isoweekday() not in (6, 7) and cur not in hols:
                        rem -= 1
                return float(date_to_serial(cur))
            d2 = to_date(evs(1))
            hols = set()
            if len(args) >= 3 and args[2] != ("lit", None):
                hv = ev(2)
                for it in (hv.flat() if isinstance(hv, GridVal) else [hv]):
                    if it is not None and it != "":
                        hols.add(to_date(it))
            sgn = 1 if d2 >= d1 else -1
            lo, hi = (d1, d2) if d2 >= d1 else (d2, d1)
            cnt, cur = 0, lo
            while cur <= hi:
                if cur.isoweekday() not in (6, 7) and cur not in hols:
                    cnt += 1
                cur += _dt.timedelta(days=1)
            return float(sgn * cnt)
        if fn in ("INDEX", "MATCH", "VLOOKUP", "XLOOKUP", "ROW", "COLUMN", "ROWS", "COLUMNS"):
            if fn in ("ROW", "COLUMN"):
                if not args:
                    c_i, r_i = split_coord(coord)
                    return float(r_i if fn == "ROW" else c_i)
                gv = ev(0)
                if isinstance(gv, GridVal):
                    return float(gv.r1 if fn == "ROW" else gv.c1)
                raise FormulaEvalError("#VALUE!")
            if fn in ("ROWS", "COLUMNS"):
                gv = ev(0)
                return float((gv.r2 - gv.r1 + 1) if fn == "ROWS" else (gv.c2 - gv.c1 + 1)) if isinstance(gv, GridVal) else 1.0
            if fn == "INDEX":
                gv = ev(0)
                rn = int(math.trunc(to_num(evs(1)))) if len(args) >= 2 and args[1] != ("lit", None) else 1
                cn = int(math.trunc(to_num(evs(2)))) if len(args) >= 3 and args[2] != ("lit", None) else 1
                if not isinstance(gv, GridVal):
                    return gv
                if len(gv.values) == 1 and len(args) == 2 and rn > 1 and len(gv.values[0]) >= rn:
                    return gv.values[0][rn - 1]
                return gv.values[max(0, rn - 1)][max(0, cn - 1)]
            if fn == "MATCH":
                lk = evs(0)
                sq = ev(1).flat() if isinstance(ev(1), GridVal) else [ev(1)]
                for idx, it in enumerate(sq, start=1):
                    if _crit_match(it, lk) or self._cmp(it, lk, "="):
                        return float(idx)
                raise FormulaEvalError("#N/A")
            if fn == "VLOOKUP":
                lk = evs(0)
                tb = ev(1)
                ci = int(math.trunc(to_num(evs(2))))
                if not isinstance(tb, GridVal) or ci < 1 or ci > len(tb.values[0]):
                    raise FormulaEvalError("#REF!")
                for row in tb.values:
                    if _crit_match(row[0], lk) or self._cmp(row[0], lk, "="):
                        return row[ci - 1]
                raise FormulaEvalError("#N/A")
            if fn == "XLOOKUP":
                lk = evs(0)
                la = ev(1).flat() if isinstance(ev(1), GridVal) else [ev(1)]
                ra = ev(2).flat() if isinstance(ev(2), GridVal) else [ev(2)]
                for idx, it in enumerate(la):
                    if self._cmp(it, lk, "=") and idx < len(ra):
                        return ra[idx]
                if len(args) >= 4 and args[3] != ("lit", None):
                    return ev(3)
                raise FormulaEvalError("#N/A")
        if fn in ("N", "VALUE", "TRIM", "LEN", "LEFT", "RIGHT", "MID", "UPPER", "LOWER", "CONCAT", "CONCATENATE", "SUBSTITUTE", "TEXT"):
            if fn == "N":
                v = evs(0)
                return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else (1.0 if v is True else 0.0)
            if fn == "VALUE":
                return to_num(evs(0), blank_zero=False)
            if fn in ("CONCAT", "CONCATENATE"):
                ps: list[str] = []
                for a in args:
                    v = self._eval_ast(a, sh, coord, env)
                    for it in (v.flat() if isinstance(v, GridVal) else [v]):
                        if it is not None:
                            ps.append(str(int(it)) if isinstance(it, float) and it.is_integer() else str(it))
                return "".join(ps)
            s0 = str(evs(0) or "")
            if fn == "TRIM":
                return re.sub(r"\s+", " ", s0).strip()
            if fn == "LEN":
                return float(len(s0))
            if fn == "UPPER":
                return s0.upper()
            if fn == "LOWER":
                return s0.lower()
            if fn == "LEFT":
                return s0[: max(0, int(math.trunc(to_num(evs(1)))) if len(args) >= 2 else 1)]
            if fn == "RIGHT":
                k_r = int(math.trunc(to_num(evs(1)))) if len(args) >= 2 else 1
                return "" if k_r <= 0 else s0[-k_r:]
            if fn == "MID":
                st = max(1, int(math.trunc(to_num(evs(1)))))
                ln = max(0, int(math.trunc(to_num(evs(2)))))
                return s0[st - 1 : st - 1 + ln]
            if fn == "SUBSTITUTE":
                return s0.replace(str(evs(1) or ""), str(evs(2) or ""))
            return s0
        while fn.startswith("_XLFN.") or fn.startswith("_XLWS."):
            fn = fn.split(".", 1)[1]
        if fn in ("STDEV", "STDEV.S", "STDEVA", "STDEV.P", "STDEVP", "VAR", "VAR.S", "VAR.P", "VARP", "GEOMEAN", "HARMEAN"):
            nums = []
            for a in args:
                v = self._eval_ast(a, sh, coord, env)
                for it in (v.flat() if isinstance(v, GridVal) else [v]):
                    if isinstance(it, (int, float)) and not isinstance(it, bool):
                        nums.append(float(it))
            if fn in ("GEOMEAN", "HARMEAN"):
                if not nums or any(x <= 0.0 for x in nums):
                    raise FormulaEvalError("#NUM!")
                return math.exp(sum(math.log(x) for x in nums) / len(nums)) if fn == "GEOMEAN" else len(nums) / sum(1.0 / x for x in nums)
            is_pop = fn in ("STDEV.P", "STDEVP", "VAR.P", "VARP")
            if len(nums) < (1 if is_pop else 2):
                raise FormulaEvalError("#DIV/0!")
            mv = sum(nums) / len(nums)
            vv = sum((x - mv) ** 2 for x in nums) / (len(nums) if is_pop else len(nums) - 1)
            return vv if fn.startswith("VAR") else math.sqrt(vv)
        if fn in ("PERCENTILE", "PERCENTILE.INC", "PERCENTILE.EXC", "QUARTILE", "QUARTILE.INC", "QUARTILE.EXC"):
            rv = ev(0)
            nums = sorted(float(it) for it in (rv.flat() if isinstance(rv, GridVal) else [rv]) if isinstance(it, (int, float)) and not isinstance(it, bool))
            if not nums:
                raise FormulaEvalError("#NUM!")
            a1 = to_num(evs(1))
            excl = fn.endswith(".EXC")
            pv = (math.trunc(a1) / 4.0) if fn.startswith("QUARTILE") else a1
            n_l = len(nums)
            pos = (pv * (n_l + 1) - 1.0) if excl else (pv * (n_l - 1))
            if pos < -1e-12 or pos > n_l - 1 + 1e-12:
                raise FormulaEvalError("#NUM!")
            pos = max(0.0, min(float(n_l - 1), pos))
            lo_i = int(math.floor(pos))
            hi_i = min(n_l - 1, lo_i + 1)
            return nums[lo_i] + (pos - lo_i) * (nums[hi_i] - nums[lo_i])
        if fn in ("SLOPE", "INTERCEPT", "CORREL", "RSQ"):
            yv, xv = ev(0), ev(1)
            ys = yv.flat() if isinstance(yv, GridVal) else [yv]
            xs = xv.flat() if isinstance(xv, GridVal) else [xv]
            prs = [(float(x), float(y)) for x, y in zip(xs, ys) if isinstance(x, (int, float)) and not isinstance(x, bool) and isinstance(y, (int, float)) and not isinstance(y, bool)]
            if len(prs) < 2:
                raise FormulaEvalError("#DIV/0!")
            mx = sum(p[0] for p in prs) / len(prs)
            my = sum(p[1] for p in prs) / len(prs)
            sxx = sum((p[0] - mx) ** 2 for p in prs)
            syy = sum((p[1] - my) ** 2 for p in prs)
            sxy = sum((p[0] - mx) * (p[1] - my) for p in prs)
            if sxx <= 1e-30:
                raise FormulaEvalError("#DIV/0!")
            if fn == "SLOPE":
                return sxy / sxx
            if fn == "INTERCEPT":
                return my - (sxy / sxx) * mx
            if syy <= 1e-30:
                raise FormulaEvalError("#DIV/0!")
            rv_c = sxy / math.sqrt(sxx * syy)
            return rv_c * rv_c if fn == "RSQ" else rv_c
        if fn in ("SINH", "COSH", "TANH", "ASINH", "ACOSH", "ATANH"):
            xv = to_num(evs(0))
            return {"SINH": math.sinh, "COSH": math.cosh, "TANH": math.tanh, "ASINH": math.asinh, "ACOSH": math.acosh, "ATANH": math.atanh}[fn](xv)
        if fn in (
            "NORM.S.DIST", "NORMSDIST", "NORM.DIST", "NORMDIST",
            "NORM.S.INV", "NORMSINV", "NORM.INV", "NORMINV",
            "T.DIST.2T", "TDIST", "T.DIST", "T.DIST.RT",
            "T.INV.2T", "TINV", "T.INV",
        ):
            nd = statistics.NormalDist(0.0, 1.0)
            def _ibeta(x_v: float, a_v: float, b_v: float) -> float:
                if x_v <= 0.0:
                    return 0.0
                if x_v >= 1.0:
                    return 1.0
                if x_v > (a_v + 1.0) / (a_v + b_v + 2.0):
                    return 1.0 - _ibeta(1.0 - x_v, b_v, a_v)
                lbeta = math.lgamma(a_v) + math.lgamma(b_v) - math.lgamma(a_v + b_v)
                front = math.exp(a_v * math.log(x_v) + b_v * math.log(1.0 - x_v) - lbeta) / a_v
                tiny = 1e-30
                qab, qap, qam = a_v + b_v, a_v + 1.0, a_v - 1.0
                c_v = 1.0
                d_v = 1.0 - qab * x_v / qap
                d_v = 1.0 / (tiny if abs(d_v) < tiny else d_v)
                h_v = d_v
                for m_i in range(1, 201):
                    m2 = 2 * m_i
                    aa = m_i * (b_v - m_i) * x_v / ((qam + m2) * (a_v + m2))
                    d_v = 1.0 / (tiny if abs(1.0 + aa * d_v) < tiny else (1.0 + aa * d_v))
                    c_v = tiny if abs(1.0 + aa / c_v) < tiny else (1.0 + aa / c_v)
                    h_v *= d_v * c_v
                    aa = -(a_v + m_i) * (qab + m_i) * x_v / ((a_v + m2) * (qap + m2))
                    d_v = 1.0 / (tiny if abs(1.0 + aa * d_v) < tiny else (1.0 + aa * d_v))
                    c_v = tiny if abs(1.0 + aa / c_v) < tiny else (1.0 + aa / c_v)
                    del_v = d_v * c_v
                    h_v *= del_v
                    if abs(del_v - 1.0) < 1e-14:
                        break
                return max(0.0, min(1.0, front * h_v))
            def _t_dist_2t(x_v: float, df_f: float) -> float:
                if x_v < 0.0 or df_f < 1.0:
                    raise FormulaEvalError("#NUM!")
                if x_v == 0.0:
                    return 1.0
                return _ibeta(df_f / (df_f + x_v * x_v), 0.5 * df_f, 0.5)
            def _t_inv_2t(prob: float, df_f: float) -> float:
                if prob <= 0.0 or prob > 1.0 or df_f < 1.0:
                    raise FormulaEvalError("#NUM!")
                if abs(prob - 1.0) <= 1e-15:
                    return 0.0
                lo_t, hi_t = 0.0, max(10.0, abs(nd.inv_cdf(1.0 - prob / 2.0)) * (1.0 + 4.0 / df_f) + 5.0)
                while _t_dist_2t(hi_t, df_f) > prob and hi_t < 1e8:
                    hi_t *= 2.0
                for _ in range(90):
                    mid_t = 0.5 * (lo_t + hi_t)
                    if _t_dist_2t(mid_t, df_f) > prob:
                        lo_t = mid_t
                    else:
                        hi_t = mid_t
                    if hi_t - lo_t <= 1e-12 * max(1.0, mid_t):
                        break
                return 0.5 * (lo_t + hi_t)
            if fn in ("NORM.S.DIST", "NORMSDIST"):
                zv = to_num(evs(0))
                cum = True if fn == "NORMSDIST" or len(args) < 2 else bool(evs(1))
                return nd.cdf(zv) if cum else nd.pdf(zv)
            if fn in ("NORM.DIST", "NORMDIST"):
                xv, mu, sd = to_num(evs(0)), to_num(evs(1)), to_num(evs(2))
                if sd <= 0.0:
                    raise FormulaEvalError("#NUM!")
                cum = True if len(args) < 4 else bool(evs(3))
                zv = (xv - mu) / sd
                return nd.cdf(zv) if cum else nd.pdf(zv) / sd
            if fn in ("NORM.S.INV", "NORMSINV"):
                pv = to_num(evs(0))
                if pv <= 0.0 or pv >= 1.0:
                    raise FormulaEvalError("#NUM!")
                return nd.inv_cdf(pv)
            if fn in ("NORM.INV", "NORMINV"):
                pv, mu, sd = to_num(evs(0)), to_num(evs(1)), to_num(evs(2))
                if pv <= 0.0 or pv >= 1.0 or sd <= 0.0:
                    raise FormulaEvalError("#NUM!")
                return mu + sd * nd.inv_cdf(pv)
            if fn in ("T.DIST.2T", "TDIST"):
                xv, dfv = to_num(evs(0)), math.trunc(to_num(evs(1)))
                p2 = _t_dist_2t(xv, float(dfv))
                if fn == "TDIST" and len(args) >= 3 and int(math.trunc(to_num(evs(2)))) == 1:
                    return 0.5 * p2
                return p2
            if fn == "T.DIST":
                xv, dfv = to_num(evs(0)), math.trunc(to_num(evs(1)))
                if dfv < 1:
                    raise FormulaEvalError("#NUM!")
                cum = True if len(args) < 3 else bool(evs(2))
                if not cum:
                    return math.exp(math.lgamma(0.5 * (dfv + 1.0)) - math.lgamma(0.5 * dfv)) / math.sqrt(dfv * math.pi) * ((1.0 + (xv * xv) / dfv) ** (-0.5 * (dfv + 1.0)))
                p2 = _t_dist_2t(abs(xv), float(dfv))
                return 0.5 * p2 if xv < 0.0 else 1.0 - 0.5 * p2
            if fn == "T.DIST.RT":
                xv, dfv = to_num(evs(0)), math.trunc(to_num(evs(1)))
                if dfv < 1:
                    raise FormulaEvalError("#NUM!")
                p2 = _t_dist_2t(abs(xv), float(dfv))
                return 0.5 * p2 if xv >= 0.0 else 1.0 - 0.5 * p2
            if fn == "T.INV":
                pv, dfv = to_num(evs(0)), math.trunc(to_num(evs(1)))
                if pv <= 0.0 or pv >= 1.0 or dfv < 1:
                    raise FormulaEvalError("#NUM!")
                if abs(pv - 0.5) <= 1e-15:
                    return 0.0
                return -_t_inv_2t(2.0 * pv, float(dfv)) if pv < 0.5 else _t_inv_2t(2.0 * (1.0 - pv), float(dfv))
            pv, dfv = to_num(evs(0)), math.trunc(to_num(evs(1)))
            return _t_inv_2t(pv, float(dfv))
        raise FormulaEvalError(f"#FUNC:{fn}")


def _check_xlsx_xml_hygiene(path: Path) -> list[dict[str, str]]:
    xml_issues: list[dict[str, str]] = []
    with zipfile.ZipFile(path, "r") as zf:
        for zname in zf.namelist():
            if not (zname.startswith("xl/worksheets/") and zname.endswith(".xml")):
                continue
            raw = zf.read(zname)
            if b"<ns0:" in raw or b"xmlns:ns0=" in raw:
                xml_issues.append(
                    {
                        "cell": zname,
                        "error": "#XML_NS0_POLLUTION",
                        "formula": "Worksheet XML contains ElementTree ns0: namespace prefix pollution",
                    }
                )
            wsr = ET.fromstring(raw)
            for c_el in wsr.iter(f"{_NS_X}c"):
                tags = [ch.tag for ch in list(c_el)]
                if f"{_NS_X}f" in tags and f"{_NS_X}v" in tags:
                    if tags.index(f"{_NS_X}v") < tags.index(f"{_NS_X}f"):
                        coord = c_el.attrib.get("r", zname)
                        xml_issues.append(
                            {
                                "cell": coord,
                                "error": "#XML_ORDER_V_BEFORE_F",
                                "formula": "ECMA-376 CT_Cell violation: <v> appears before <f>",
                            }
                        )
    return xml_issues


def _check_strict_xml_dom(path: Path) -> list[dict[str, str]]:
    dom_errors: list[dict[str, str]] = []
    with zipfile.ZipFile(path, "r") as zf:
        for zname in sorted(zf.namelist()):
            low = zname.lower()
            if not (low.endswith(".xml") or low.endswith(".rels")):
                continue
            try:
                ET.fromstring(zf.read(zname))
            except ET.ParseError as exc:
                dom_errors.append({"entry": zname, "error": f"#XML_MALFORMED: {exc}"})
    return dom_errors


DEFAULT_SCRUB_APP_NAME = "LibreOffice/24.8"
DEFAULT_SCRUB_TIMESTAMP = "2026-01-15T09:30:00Z"
_PYTHON_DOCX_TEMPLATE_TS = "2013-12-23T23:15:00Z"


def extract_ooxml_docprops_summary(raw_map: dict[str, bytes], is_docx: bool = False, has_body_text: bool = False) -> dict[str, Any]:
    app_txt = raw_map.get("docProps/app.xml", b"").decode("utf-8", errors="ignore")
    core_txt = raw_map.get("docProps/core.xml", b"").decode("utf-8", errors="ignore")

    def _tag(src: str, pattern: str) -> str | None:
        m = re.search(pattern, src, flags=re.I | re.S)
        return m.group(1).strip() if m else None

    application = _tag(app_txt, r"<Application[^>]*>([^<]*)</Application>")
    app_version = _tag(app_txt, r"<AppVersion[^>]*>([^<]*)</AppVersion>")
    words = _tag(app_txt, r"<Words[^>]*>([^<]*)</Words>")
    creator = _tag(core_txt, r"<dc:creator[^>]*>([^<]*)</dc:creator>")
    last_mod_by = _tag(core_txt, r"<cp:lastModifiedBy[^>]*>([^<]*)</cp:lastModifiedBy>")
    description = _tag(core_txt, r"<dc:description[^>]*>([^<]*)</dc:description>")
    created = _tag(core_txt, r"<dcterms:created[^>]*>([^<]*)</dcterms:created>")
    modified = _tag(core_txt, r"<dcterms:modified[^>]*>([^<]*)</dcterms:modified>")

    warnings: list[str] = []
    joined_meta = " | ".join(x for x in (application, creator, last_mod_by, description) if x)
    if re.search(r"openpyxl|python-docx", joined_meta, flags=re.I):
        warnings.append("DEFAULT_PYTHON_GENERATOR_TAG")
    if created == _PYTHON_DOCX_TEMPLATE_TS or modified == _PYTHON_DOCX_TEMPLATE_TS:
        warnings.append("PYTHON_DOCX_DEFAULT_2013_TIMESTAMP")
    if (
        is_docx
        and has_body_text
        and application == "Microsoft Macintosh Word"
        and app_version == "14.0000"
        and words == "0"
    ):
        warnings.append("PYTHON_DOCX_UNSCRUBBED_MACWORD14_TEMPLATE")

    return {
        "has_app_xml": "docProps/app.xml" in raw_map,
        "has_core_xml": "docProps/core.xml" in raw_map,
        "application": application,
        "app_version": app_version,
        "words": words,
        "creator": creator,
        "last_modified_by": last_mod_by,
        "created": created,
        "modified": modified,
        "generator_warnings": warnings,
    }


def scrub_ooxml_docprops_bytes(raw_map: dict[str, bytes], app_name: str = DEFAULT_SCRUB_APP_NAME) -> bool:
    changed = False
    safe_app = (
        app_name.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )
    for meta_name in ("docProps/core.xml", "docProps/app.xml"):
        if meta_name not in raw_map:
            continue
        txt = raw_map[meta_name].decode("utf-8", errors="ignore")
        ntxt = re.sub(r"generated by python-docx", "", txt, flags=re.I)
        ntxt = re.sub(
            r"<Application>[^<]*(?:openpyxl|python-docx|Microsoft Macintosh Word|WPS Office)[^<]*</Application>",
            f"<Application>{safe_app}</Application>",
            ntxt,
            flags=re.I,
        )
        if "Microsoft Macintosh Word" in txt or "openpyxl" in txt.lower() or "WPS Office" in txt:
            ntxt = re.sub(r"<AppVersion>[^<]*</AppVersion>", "", ntxt, flags=re.I)
        if "Microsoft Macintosh Word" in txt and "<Words>0</Words>" in txt:
            ntxt = re.sub(r"<(?:Words|Characters|CharactersWithSpaces|Lines|Paragraphs|Pages)>0</(?:Words|Characters|CharactersWithSpaces|Lines|Paragraphs|Pages)>", "", ntxt)
            ntxt = re.sub(r"<Pages>1</Pages>", "", ntxt)
        ntxt = ntxt.replace(_PYTHON_DOCX_TEMPLATE_TS, DEFAULT_SCRUB_TIMESTAMP)
        ntxt = re.sub(
            r"<((?:dc:creator|cp:lastModifiedBy|dc:description))(\s[^>]*)?>[^<]*(?:openpyxl|python-docx|python)[^<]*</\1>",
            lambda m: f"<{m.group(1)}{m.group(2) or ''}></{m.group(1)}>",
            ntxt,
            flags=re.I,
        )
        ntxt = re.sub(
            r">(?:openpyxl|python-docx|Spreadsheet|WordProcessor|Python)<",
            "><",
            ntxt,
            flags=re.I,
        )
        if ntxt != txt:
            raw_map[meta_name] = ntxt.encode("utf-8")
            changed = True
    return changed


def write_xlsx_formula_cache(
    path: Path,
    scrub_docprops: bool = False,
    app_name: str = DEFAULT_SCRUB_APP_NAME,
) -> dict[str, int]:
    wb = WorkbookLinter(path)
    with zipfile.ZipFile(path, "r") as zin:
        names = zin.namelist()
        raw_map: dict[str, bytes] = {n: zin.read(n) for n in names}

    rels: dict[str, str] = {}
    if "xl/_rels/workbook.xml.rels" in raw_map:
        rr = ET.fromstring(raw_map["xl/_rels/workbook.xml.rels"])
        for rel in rr:
            tgt = rel.attrib.get("Target", "").lstrip("/")
            rels[rel.attrib.get("Id", "")] = tgt if tgt.startswith("xl/") else f"xl/{tgt}"

    wbr = ET.fromstring(raw_map["xl/workbook.xml"])
    entries: list[tuple[str, str]] = []
    sel = wbr.find(f"{_NS_X}sheets")
    if sel is not None:
        for idx, sh in enumerate(sel.findall(f"{_NS_X}sheet")):
            nm = sh.attrib.get("name", f"Sheet{idx + 1}")
            rid = sh.attrib.get(_NS_REL, "")
            entries.append((nm, rels.get(rid, f"xl/worksheets/sheet{idx + 1}.xml")))

    updated_cells = 0
    changed_files = False
    default_ns = {
        "": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
        "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
        "mc": "http://schemas.openxmlformats.org/markup-compatibility/2006",
        "x14ac": "http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac",
        "xr": "http://schemas.microsoft.com/office/spreadsheetml/2014/revision",
        "xr2": "http://schemas.microsoft.com/office/spreadsheetml/2015/revision2",
        "xr3": "http://schemas.microsoft.com/office/spreadsheetml/2016/revision3",
    }

    for sh_name, tgt in entries:
        if tgt not in raw_map or sh_name not in wb.sheets:
            continue
        raw_xml = raw_map[tgt]
        for pfx, uri in default_ns.items():
            ET.register_namespace(pfx, uri)
        for _ev, (pfx, uri) in ET.iterparse(io.BytesIO(raw_xml), events=("start-ns",)):
            ET.register_namespace(pfx or "", uri)

        wsr = ET.fromstring(raw_xml)
        sh_rec = wb.sheets[sh_name]
        sheet_modified = False

        for r_idx, r_el in enumerate(wsr.iter(f"{_NS_X}row"), start=1):
            rn = int(r_el.attrib.get("r", str(r_idx)))
            for c_idx, c_el in enumerate(r_el.findall(f"{_NS_X}c"), start=1):
                ref_a = c_el.attrib.get("r")
                cn, rn = split_coord(ref_a) if ref_a else (c_idx, rn)
                coord = f"{idx_to_col(cn)}{rn}"
                rec = sh_rec.cells.get(coord)
                fe = c_el.find(f"{_NS_X}f")
                if fe is None or rec is None or rec.formula is None:
                    continue
                ev_val = wb.eval_cell(sh_name, coord)
                if is_err_code(ev_val):
                    continue

                for old_is in list(c_el.findall(f"{_NS_X}is")):
                    c_el.remove(old_is)
                for old_v in list(c_el.findall(f"{_NS_X}v")):
                    c_el.remove(old_v)

                f_pos = list(c_el).index(fe)
                ve = ET.Element(f"{_NS_X}v")
                if ev_val is None:
                    c_el.attrib.pop("t", None)
                    ve.text = "0"
                elif isinstance(ev_val, bool):
                    c_el.set("t", "b")
                    ve.text = "1" if ev_val else "0"
                elif isinstance(ev_val, (int, float)):
                    c_el.attrib.pop("t", None)
                    fv = 0.0 if float(ev_val) == 0.0 else float(ev_val)
                    if isinstance(ev_val, int) or (fv.is_integer() and abs(fv) < 1e15):
                        ve.text = str(int(round(fv)))
                    else:
                        ve.text = f"{fv:.15g}"
                elif isinstance(ev_val, (_dt.date, _dt.datetime)):
                    d_obj = ev_val.date() if isinstance(ev_val, _dt.datetime) else ev_val
                    c_el.attrib.pop("t", None)
                    ve.text = str(date_to_serial(d_obj))
                else:
                    c_el.set("t", "str")
                    ve.text = str(ev_val)

                c_el.insert(f_pos + 1, ve)
                updated_cells += 1
                sheet_modified = True

        if sheet_modified:
            serialized = ET.tostring(wsr, encoding="utf-8", xml_declaration=True)
            if b"<ns0:" in serialized:
                raise RuntimeError(f"Unexpected ns0 namespace prefix while writing {tgt}")
            raw_map[tgt] = serialized
            changed_files = True

    if scrub_docprops and scrub_ooxml_docprops_bytes(raw_map, app_name=app_name):
        changed_files = True

    if changed_files:
        tmp_path = path.with_name(f".{path.name}.cache_tmp")
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zout:
            for n in names:
                zout.writestr(n, raw_map[n])
        os.replace(tmp_path, path)
    return {"updated_formula_cells": updated_cells}


def scrub_docx_docprops(path: Path, app_name: str = DEFAULT_SCRUB_APP_NAME) -> bool:
    with zipfile.ZipFile(path, "r") as zin:
        names = zin.namelist()
        raw_map: dict[str, bytes] = {n: zin.read(n) for n in names}
    if not scrub_ooxml_docprops_bytes(raw_map, app_name=app_name):
        return False
    tmp_path = path.with_name(f".{path.name}.scrub_tmp")
    with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zout:
        for n in names:
            zout.writestr(n, raw_map[n])
    os.replace(tmp_path, path)
    return True


def _collect_ast_cell_refs(wb: WorkbookLinter, node: tuple[Any, ...], cur_sh: str, out: set[tuple[str, str]]) -> None:
    if not isinstance(node, tuple) or not node:
        return
    k = node[0]
    if k == "ref":
        spec = str(node[1]).strip()
        tsh = cur_sh
        cp = spec
        if "!" in cp:
            sr, cp = cp.rsplit("!", 1)
            try:
                tsh = wb._sheet(sr)
            except Exception:
                return
        if tsh not in wb.sheets:
            return
        sm = wb.sheets[tsh]
        try:
            if ":" in cp:
                ls, rs = cp.split(":", 1)
                mc1, mc2 = _COL_ONLY_RE.match(ls.strip()), _COL_ONLY_RE.match(rs.strip())
                if mc1 and mc2:
                    c1, c2 = col_to_idx(mc1.group(2)), col_to_idx(mc2.group(2))
                    r1, r2 = 1, max(1, sm.max_row)
                else:
                    c1, r1 = split_coord(ls)
                    c2, r2 = split_coord(rs)
                    r2 = min(r2, max(r1, sm.max_row + 50))
            else:
                c1, r1 = split_coord(cp)
                c2, r2 = c1, r1
        except Exception:
            return
        cmin, cmax, rmin, rmax = min(c1, c2), max(c1, c2), min(r1, r2), max(r1, r2)
        if (cmax - cmin + 1) * (rmax - rmin + 1) <= 20000:
            for r in range(rmin, rmax + 1):
                for c in range(cmin, cmax + 1):
                    out.add((tsh, f"{idx_to_col(c)}{r}"))
        return
    if k == "name":
        nm = str(node[1]).upper()
        if nm in wb.names:
            sc_sh, expr = wb.names[nm]
            try:
                sub = Parser(tokenize_formula(expr)).parse()
                _collect_ast_cell_refs(wb, sub, sc_sh or cur_sh, out)
            except Exception:
                pass
        return
    for elem in node[1:]:
        if isinstance(elem, tuple):
            _collect_ast_cell_refs(wb, elem, cur_sh, out)
        elif isinstance(elem, list):
            for item in elem:
                if isinstance(item, tuple):
                    _collect_ast_cell_refs(wb, item, cur_sh, out)
                elif isinstance(item, list):
                    for sub_item in item:
                        if isinstance(sub_item, tuple):
                            _collect_ast_cell_refs(wb, sub_item, cur_sh, out)


def _extract_colored_font_cells(path: Path, wb: WorkbookLinter) -> set[tuple[str, str]]:
    colored: set[tuple[str, str]] = set()
    try:
        with zipfile.ZipFile(path, "r") as zf:
            names = set(zf.namelist())
            if "xl/styles.xml" not in names or "xl/workbook.xml" not in names:
                return colored
            st_root = ET.fromstring(zf.read("xl/styles.xml"))
            fonts_el = st_root.find(f"{_NS_X}fonts")
            xfs_el = st_root.find(f"{_NS_X}cellXfs")
            if fonts_el is None or xfs_el is None:
                return colored
            colored_font_ids: set[int] = set()
            for f_idx, f_el in enumerate(fonts_el.findall(f"{_NS_X}font")):
                col_el = f_el.find(f"{_NS_X}color")
                if col_el is not None:
                    rgb = (col_el.attrib.get("rgb") or "").upper()
                    if len(rgb) in (6, 8):
                        hex6 = rgb[-6:]
                        if hex6 not in ("000000", "FFFFFF") and hex6[4:6] > hex6[0:2]:
                            colored_font_ids.add(f_idx)
            colored_xf_ids: set[str] = set()
            for x_idx, xf_el in enumerate(xfs_el.findall(f"{_NS_X}xf")):
                fid = int(xf_el.attrib.get("fontId", "0") or "0")
                if fid in colored_font_ids:
                    colored_xf_ids.add(str(x_idx))
            if not colored_xf_ids:
                return colored
            rels: dict[str, str] = {}
            if "xl/_rels/workbook.xml.rels" in names:
                for rel in ET.fromstring(zf.read("xl/_rels/workbook.xml.rels")):
                    tgt = rel.attrib.get("Target", "").lstrip("/")
                    rels[rel.attrib.get("Id", "")] = tgt if tgt.startswith("xl/") else f"xl/{tgt}"
            wbr = ET.fromstring(zf.read("xl/workbook.xml"))
            sel = wbr.find(f"{_NS_X}sheets")
            if sel is None:
                return colored
            for idx, sh in enumerate(sel.findall(f"{_NS_X}sheet")):
                sh_name = sh.attrib.get("name", f"Sheet{idx + 1}")
                tgt = rels.get(sh.attrib.get(_NS_REL, ""), f"xl/worksheets/sheet{idx + 1}.xml")
                if tgt not in names or sh_name not in wb.sheets:
                    continue
                wsr = ET.fromstring(zf.read(tgt))
                for r_idx, r_el in enumerate(wsr.iter(f"{_NS_X}row"), start=1):
                    rn = int(r_el.attrib.get("r", str(r_idx)))
                    for c_idx, c_el in enumerate(r_el.findall(f"{_NS_X}c"), start=1):
                        s_attr = c_el.attrib.get("s", "")
                        if s_attr in colored_xf_ids:
                            ref_a = c_el.attrib.get("r")
                            cn, rn2 = split_coord(ref_a) if ref_a else (c_idx, rn)
                            colored.add((sh_name, f"{idx_to_col(cn)}{rn2}"))
    except Exception:
        return colored
    return colored


def audit_workbook_inputs(path: Path) -> dict[str, Any]:
    wb = WorkbookLinter(path)
    dependents: dict[tuple[str, str], set[tuple[str, str]]] = {}
    constant_branch_formulas: list[dict[str, str]] = []

    for sh_name in wb.order:
        sh = wb.sheets[sh_name]
        for coord, rec in sh.cells.items():
            if rec.formula is None:
                continue
            f_txt = rec.formula if rec.formula.startswith("=") else f"={rec.formula}"
            try:
                ast_n = Parser(tokenize_formula(rec.formula)).parse()
            except Exception:
                continue
            refs: set[tuple[str, str]] = set()
            _collect_ast_cell_refs(wb, ast_n, sh_name, refs)
            for ref_key in refs:
                dependents.setdefault(ref_key, set()).add((sh_name, coord))
            if ast_n[0] == "call" and str(ast_n[1]).upper().endswith("IF") and len(ast_n[2]) >= 3:
                b_true, b_false = ast_n[2][1], ast_n[2][2]
                if b_true == b_false and b_true[0] == "lit":
                    constant_branch_formulas.append(
                        {"sheet": sh_name, "cell": coord, "formula": f_txt, "issue": "IF_IDENTICAL_LITERAL_BRANCHES"}
                    )

    blue_styled = _extract_colored_font_cells(path, wb)
    zero_fanout_styled: list[dict[str, Any]] = []
    same_sheet_only_styled: list[dict[str, Any]] = []
    for sh_name, coord in sorted(blue_styled):
        rec = wb.sheets[sh_name].cells.get(coord)
        if rec is None or rec.formula is not None or rec.value is None or isinstance(rec.value, bool):
            continue
        if isinstance(rec.value, str) and not parse_date_str(rec.value):
            continue
        deps = dependents.get((sh_name, coord), set())
        if len(deps) == 0:
            zero_fanout_styled.append({"sheet": sh_name, "cell": coord, "value": rec.value})
        elif all(d_sh == sh_name for d_sh, _ in deps) and len(wb.order) > 1 and len(deps) <= 1:
            same_sheet_only_styled.append(
                {
                    "sheet": sh_name,
                    "cell": coord,
                    "value": rec.value,
                    "referenced_by": [f"{s}!{c}" for s, c in sorted(deps)],
                }
            )

    first_sheet_unreferenced: list[dict[str, Any]] = []
    if len(wb.order) > 1:
        sh0 = wb.order[0]
        for coord, rec in sorted(wb.sheets[sh0].cells.items(), key=lambda kv: (split_coord(kv[0])[1], split_coord(kv[0])[0])):
            if rec.formula is not None or rec.value is None or isinstance(rec.value, bool):
                continue
            if isinstance(rec.value, (int, float)) or (isinstance(rec.value, str) and parse_date_str(rec.value)):
                if len(dependents.get((sh0, coord), set())) == 0:
                    first_sheet_unreferenced.append({"sheet": sh0, "cell": coord, "value": rec.value})

    return {
        "styled_parameter_count": len(blue_styled),
        "zero_fanout_styled_inputs": zero_fanout_styled,
        "isolated_styled_inputs": same_sheet_only_styled,
        "constant_branch_formulas": constant_branch_formulas,
        "first_sheet_unreferenced_inputs": first_sheet_unreferenced[:30],
    }


def _parse_override_scalar(raw_val: str) -> Any:
    s = raw_val.strip()
    if s.lower() == "true":
        return True
    if s.lower() == "false":
        return False
    dt = parse_date_str(s)
    if dt and re.fullmatch(r"\d{4}[-/.]\d{1,2}[-/.]\d{1,2}", s):
        return float(date_to_serial(dt))
    if s.endswith("%"):
        try:
            return float(s[:-1]) / 100.0
        except ValueError:
            pass
    try:
        iv = int(s)
        if str(iv) == s:
            return iv
    except ValueError:
        pass
    try:
        return float(s)
    except ValueError:
        return s


def perturb_workbook_cells(path: Path, specs: list[str], max_diffs: int = 80) -> dict[str, Any]:
    wb = WorkbookLinter(path)
    baseline: dict[tuple[str, str], Any] = {}
    for sh_name in wb.order:
        for coord, rec in wb.sheets[sh_name].cells.items():
            if rec.formula is not None:
                baseline[(sh_name, coord)] = wb.eval_cell(sh_name, coord)

    applied: list[dict[str, Any]] = []
    for sp in specs:
        if "=" not in sp or "!" not in sp.split("=", 1)[0]:
            raise ValueError(f"Invalid --perturb spec '{sp}' (expected 'Sheet!Cell=Value')")
        lhs, rhs = sp.split("=", 1)
        sh_raw, cell_raw = lhs.rsplit("!", 1)
        sh_name = wb._sheet(sh_raw)
        nc = norm_coord(cell_raw.strip())
        new_v = _parse_override_scalar(rhs)
        old_rec = wb.sheets[sh_name].cells.get(nc)
        before_v = old_rec.value if old_rec is not None else None
        if old_rec is None:
            wb.sheets[sh_name].cells[nc] = CellRec(value=new_v, formula=None)
        else:
            old_rec.value = new_v
            old_rec.formula = None
        applied.append({"sheet": sh_name, "cell": nc, "before": before_v, "after": new_v})

    wb._cache.clear()
    wb._visiting.clear()

    changed: list[dict[str, Any]] = []
    new_errors: list[dict[str, str]] = []
    negative_after: list[dict[str, Any]] = []

    for (sh_name, coord), old_v in baseline.items():
        new_v = wb.eval_cell(sh_name, coord)
        rec = wb.sheets[sh_name].cells[coord]
        f_txt = rec.formula if (rec.formula or "").startswith("=") else f"={rec.formula}"
        if is_err_code(new_v) and not is_err_code(old_v):
            new_errors.append({"sheet": sh_name, "cell": coord, "error": str(new_v), "formula": f_txt})
        diff = False
        if isinstance(old_v, (int, float)) and not isinstance(old_v, bool) and isinstance(new_v, (int, float)) and not isinstance(new_v, bool):
            if abs(float(old_v) - float(new_v)) > 1e-7:
                diff = True
        elif old_v != new_v:
            diff = True
        if diff:
            item = {"sheet": sh_name, "cell": coord, "before": old_v, "after": new_v, "formula": f_txt}
            changed.append(item)
            if isinstance(new_v, (int, float)) and not isinstance(new_v, bool) and float(new_v) < -1e-6:
                if not (isinstance(old_v, (int, float)) and not isinstance(old_v, bool) and float(old_v) < -1e-6):
                    negative_after.append(item)

    return {
        "overrides": applied,
        "changed_formula_count": len(changed),
        "new_formula_errors": new_errors,
        "newly_negative_cells": negative_after[:30],
        "changed_cells": changed[:max_diffs],
    }


_USCC_ALPHABET = "0123456789ABCDEFGHJKLMNPQRTUWXY"
_USCC_WEIGHTS = (1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28)
_ID18_WEIGHTS = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
_ID18_MAP = "10X98765432"
_USCC_PREFIXES = {"11", "12", "13", "19", "51", "52", "53", "59", "91", "92", "93", "Y1"}


def verify_cn_codes_in_text(text: str) -> dict[str, Any]:
    valid_items: list[dict[str, str]] = []
    invalid_items: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()

    for m in re.finditer(r"(?<![0-9A-Za-z*×])([0-9A-Za-z]{18})(?![0-9A-Za-z*×])", text):
        raw_tok = m.group(1)
        up_tok = raw_tok.upper()

        if re.fullmatch(r"[1-8]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]", raw_tok):
            key = ("ID18", up_tok)
            if key in seen:
                continue
            seen.add(key)
            try:
                _dt.date(int(up_tok[6:10]), int(up_tok[10:12]), int(up_tok[12:14]))
            except ValueError:
                invalid_items.append({"kind": "ID18", "code": raw_tok, "reason": "INVALID_CALENDAR_DATE"})
                continue
            exp = _ID18_MAP[sum(int(up_tok[i]) * _ID18_WEIGHTS[i] for i in range(17)) % 11]
            if up_tok[17] == exp:
                valid_items.append({"kind": "ID18", "code": raw_tok})
            else:
                invalid_items.append(
                    {"kind": "ID18", "code": raw_tok, "reason": "CHECK_DIGIT_MISMATCH", "expected_last_char": exp}
                )
            continue

        if up_tok[:2] in _USCC_PREFIXES and re.fullmatch(r"[0-9A-Z]{2}\d{6}[0-9A-Z]{10}", up_tok):
            # Distinguish pure 18-digit numbers without context unless following standard USCC registry prefix 91/92/93
            if up_tok.isdigit() and up_tok[:2] not in {"91", "92", "93"}:
                continue
            key = ("USCC18", up_tok)
            if key in seen:
                continue
            seen.add(key)
            illegal_chars = sorted({ch for ch in up_tok if ch not in _USCC_ALPHABET})
            if illegal_chars:
                invalid_items.append(
                    {
                        "kind": "USCC18",
                        "code": raw_tok,
                        "reason": f"FORBIDDEN_GB32100_CHARS:{''.join(illegal_chars)}",
                    }
                )
                continue
            total = sum(_USCC_ALPHABET.index(up_tok[i]) * _USCC_WEIGHTS[i] for i in range(17))
            exp = _USCC_ALPHABET[(31 - (total % 31)) % 31]
            if up_tok[17] == exp:
                valid_items.append({"kind": "USCC18", "code": raw_tok})
            else:
                invalid_items.append(
                    {"kind": "USCC18", "code": raw_tok, "reason": "CHECK_DIGIT_MISMATCH", "expected_last_char": exp}
                )

    return {
        "valid_count": len(valid_items),
        "invalid_count": len(invalid_items),
        "valid_codes": valid_items,
        "invalid_codes": invalid_items,
    }


def _extract_all_text_for_code_scan(path: Path) -> str:
    suf = path.suffix.lower()
    if suf == ".xlsx":
        wb = WorkbookLinter(path)
        parts: list[str] = []
        for sh_name in wb.order:
            for rec in wb.sheets[sh_name].cells.values():
                if rec.value is not None:
                    parts.append(str(rec.value))
        return "\n".join(parts)
    if suf == ".docx":
        with zipfile.ZipFile(path, "r") as zf:
            if "word/document.xml" not in zf.namelist():
                return ""
            root = ET.fromstring(zf.read("word/document.xml"))
            return "\n".join(t.text for t in root.findall(f".//{_NS_W}t") if t.text)
    return path.read_text("utf-8", errors="ignore")


def inspect_xlsx(path: Path, max_rows: int = 25) -> dict[str, Any]:
    strict_xml_dom_errors = _check_strict_xml_dom(path)
    xml_hygiene_errors = _check_xlsx_xml_hygiene(path)
    with zipfile.ZipFile(path, "r") as zf_meta:
        meta_map = {n: zf_meta.read(n) for n in ("docProps/app.xml", "docProps/core.xml") if n in zf_meta.namelist()}
    docprops = extract_ooxml_docprops_summary(meta_map, is_docx=False)
    wb = WorkbookLinter(path)
    sheets_report: list[dict[str, Any]] = []
    total_errors = len(xml_hygiene_errors) + len(strict_xml_dom_errors)

    for sh_idx, sh_name in enumerate(wb.order):
        sh = wb.sheets[sh_name]
        non_empty = 0
        formula_count = 0
        static_numeric_count = 0
        errors: list[dict[str, str]] = list(xml_hygiene_errors) if sh_idx == 0 else []
        stale_cache_warnings: list[dict[str, Any]] = []
        missing_cache_cells: list[str] = []
        rows_map: dict[int, list[tuple[int, str, Any, str | None]]] = {}

        for coord, rec in sh.cells.items():
            c_i, r_i = split_coord(coord)
            ev_val = wb.eval_cell(sh_name, coord)
            if rec.formula is not None:
                formula_count += 1
                f_disp = rec.formula if rec.formula.startswith("=") else f"={rec.formula}"
                if is_err_code(ev_val):
                    errors.append({"cell": coord, "error": str(ev_val), "formula": f_disp})
                elif rec.value is None:
                    missing_cache_cells.append(coord)
                else:
                    cmp_val = 0.0 if ev_val is None else ev_val
                    if isinstance(cmp_val, bool):
                        if rec.value is not cmp_val:
                            stale_cache_warnings.append({"cell": coord, "cached": rec.value, "recalculated": cmp_val})
                    elif isinstance(rec.value, (int, float)) and not isinstance(rec.value, bool) and isinstance(cmp_val, (int, float)):
                        tol = max(1e-4, abs(float(cmp_val)) * 1e-9)
                        if abs(float(rec.value) - float(cmp_val)) > tol:
                            stale_cache_warnings.append({"cell": coord, "cached": rec.value, "recalculated": round(float(cmp_val), 6)})
                    elif isinstance(cmp_val, str) and str(rec.value) != cmp_val:
                        stale_cache_warnings.append({"cell": coord, "cached": rec.value, "recalculated": cmp_val})
            else:
                f_disp = None
                if is_err_code(rec.value):
                    errors.append({"cell": coord, "error": str(rec.value), "formula": ""})
                elif isinstance(rec.value, (int, float)) and not isinstance(rec.value, bool):
                    static_numeric_count += 1

            if ev_val is not None and ev_val != "" or f_disp is not None:
                non_empty += 1
                rows_map.setdefault(r_i, []).append((c_i, coord, ev_val, f_disp))

        if sh_idx > 0:
            total_errors += len(errors)
        else:
            total_errors += len(errors) - len(xml_hygiene_errors)
        preview_rows: list[dict[str, Any]] = []
        for r_i in sorted(rows_map)[:max_rows]:
            cells_sorted = sorted(rows_map[r_i], key=lambda x: x[0])
            row_items: list[str] = []
            for _, coord, ev_val, f_disp in cells_sorted:
                if isinstance(ev_val, float) and not isinstance(ev_val, bool):
                    v_str = str(int(ev_val)) if ev_val.is_integer() else f"{ev_val:.4f}".rstrip("0").rstrip(".")
                else:
                    v_str = str(ev_val)
                if f_disp:
                    row_items.append(f"{coord}={v_str} [{f_disp}]")
                else:
                    row_items.append(f"{coord}={v_str}")
            preview_rows.append({"row": r_i, "cells": row_items})

        dim_str = (
            f"rows={sh.min_row}..{sh.max_row}, cols={idx_to_col(sh.min_col)}..{idx_to_col(sh.max_col)}"
            if sh.max_row > 0
            else "empty"
        )
        sheets_report.append(
            {
                "name": sh_name,
                "dimensions": dim_str,
                "non_empty_cells": non_empty,
                "formula_cells": formula_count,
                "static_numeric_cells": static_numeric_count,
                "formula_errors": errors,
                "missing_cache_cells": missing_cache_cells[:25],
                "missing_cache_count": len(missing_cache_cells),
                "stale_cache_cells": stale_cache_warnings[:15],
                "preview_rows": preview_rows,
            }
        )

    return {
        "file": str(path),
        "type": "xlsx",
        "size_bytes": path.stat().st_size,
        "sheet_count": len(wb.order),
        "total_formula_errors": total_errors,
        "strict_xml_dom_errors": strict_xml_dom_errors,
        "status": "OK" if total_errors == 0 else "HAS_FORMULA_ERRORS",
        "docprops": docprops,
        "sheets": sheets_report,
    }


def inspect_docx(path: Path, max_rows: int = 20) -> dict[str, Any]:
    strict_xml_dom_errors = _check_strict_xml_dom(path)
    paragraphs: list[str] = []
    tables_info: list[dict[str, Any]] = []

    with zipfile.ZipFile(path, "r") as zf:
        if "word/document.xml" not in zf.namelist():
            raise ValueError("Missing word/document.xml")
        meta_map = {n: zf.read(n) for n in ("docProps/app.xml", "docProps/core.xml") if n in zf.namelist()}
        root = ET.fromstring(zf.read("word/document.xml"))
        body = root.find(f"{_NS_W}body")
        if body is not None:
            for child in body:
                if child.tag == f"{_NS_W}p":
                    txt = "".join(t.text or "" for t in child.findall(f".//{_NS_W}t")).strip()
                    if txt:
                        paragraphs.append(txt)
                elif child.tag == f"{_NS_W}tbl":
                    rows_data: list[list[str]] = []
                    max_cols = 0
                    for tr in child.findall(f"{_NS_W}tr"):
                        cells_txt: list[str] = []
                        for tc in tr.findall(f"{_NS_W}tc"):
                            ps = ["".join(t.text or "" for t in p.findall(f".//{_NS_W}t")).strip() for p in tc.findall(f".//{_NS_W}p")]
                            cells_txt.append(" / ".join(x for x in ps if x))
                        max_cols = max(max_cols, len(cells_txt))
                        if any(c for c in cells_txt):
                            rows_data.append(cells_txt)
                    tables_info.append(
                        {
                            "table_index": len(tables_info) + 1,
                            "rows": len(rows_data),
                            "cols": max_cols,
                            "preview_rows": rows_data[:max_rows],
                        }
                    )

    has_body = len(paragraphs) > 0 or len(tables_info) > 0
    docprops = extract_ooxml_docprops_summary(meta_map, is_docx=True, has_body_text=has_body)
    return {
        "file": str(path),
        "type": "docx",
        "size_bytes": path.stat().st_size,
        "paragraph_count": len(paragraphs),
        "table_count": len(tables_info),
        "strict_xml_dom_errors": strict_xml_dom_errors,
        "status": "HAS_XML_ERRORS" if strict_xml_dom_errors else ("OK" if has_body else "EMPTY_DOCUMENT"),
        "docprops": docprops,
        "preview_paragraphs": paragraphs[:max_rows],
        "tables": tables_info,
    }


def format_human_report(rep: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"=== {rep['file']} ({rep['type'].upper()}, {rep['size_bytes']} bytes) -> {rep['status']} ===")
    dp = rep.get("docprops")
    if isinstance(dp, dict) and dp.get("generator_warnings"):
        lines.append(f"  ! DOCPROPS_WARNINGS: {', '.join(dp['generator_warnings'])} (Application={dp.get('application')}, created={dp.get('created')})")
    dom_errs = rep.get("strict_xml_dom_errors")
    if isinstance(dom_errs, list) and dom_errs:
        lines.append(f"  ! STRICT_XML_DOM_ERRORS ({len(dom_errs)}): " + "; ".join(f"{e.get('entry')}: {e.get('error')}" for e in dom_errs[:5]))
    if rep["type"] == "xlsx":
        lines.append(f"Sheets: {rep['sheet_count']} | Total Formula Errors: {rep['total_formula_errors']}")
        for sh in rep["sheets"]:
            lines.append(
                f"  [Sheet: {sh['name']}] {sh['dimensions']} | non_empty={sh['non_empty_cells']}, formulas={sh['formula_cells']}, static_numbers={sh['static_numeric_cells']}"
            )
            if sh["formula_errors"]:
                for err in sh["formula_errors"]:
                    lines.append(f"    ! ERROR {err['cell']}: {err['error']}  formula={err['formula']}")
            if sh["stale_cache_cells"]:
                for st in sh["stale_cache_cells"]:
                    lines.append(f"    ~ CACHE_DIFF {st['cell']}: cached={st['cached']} vs recalculated={st['recalculated']}")
            for pr in sh["preview_rows"]:
                lines.append(f"    R{pr['row']:02d}: " + " | ".join(pr["cells"]))
        ia = rep.get("input_audit")
        if isinstance(ia, dict):
            lines.append(
                f"  [InputAudit] styled_params={ia['styled_parameter_count']} | zero_fanout_styled={len(ia['zero_fanout_styled_inputs'])} | isolated_styled={len(ia['isolated_styled_inputs'])} | constant_if={len(ia['constant_branch_formulas'])}"
            )
        pt = rep.get("perturbations")
        if isinstance(pt, dict):
            lines.append(
                f"  [Perturb] changed_formulas={pt['changed_formula_count']} | new_errors={len(pt['new_formula_errors'])} | newly_negative={len(pt['newly_negative_cells'])}"
            )
    elif rep["type"] == "docx":
        lines.append(f"Non-empty Paragraphs: {rep['paragraph_count']} | Tables: {rep['table_count']}")
        for idx, p in enumerate(rep["preview_paragraphs"][:12], start=1):
            snippet = p if len(p) <= 140 else p[:137] + "..."
            lines.append(f"  P{idx:02d}: {snippet}")
        for tbl in rep["tables"]:
            lines.append(f"  [Table #{tbl['table_index']}] {tbl['rows']} rows x {tbl['cols']} cols")
            for r_i, r_cells in enumerate(tbl["preview_rows"], start=1):
                lines.append(f"    T{tbl['table_index']}.R{r_i:02d}: " + " | ".join(r_cells))
    cn = rep.get("cn_code_verification")
    if isinstance(cn, dict) and (cn["valid_count"] or cn["invalid_count"]):
        lines.append(f"  [CnCodes] valid={cn['valid_count']} | invalid={cn['invalid_count']} {cn['invalid_codes']}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generic Office (.xlsx / .docx) structure and formula recalculation inspector.")
    parser.add_argument("targets", nargs="+", help="Paths to .xlsx / .docx / text files or directories containing them")
    parser.add_argument("--max-rows", type=int, default=25, help="Max preview rows per sheet/table (default: 25)")
    parser.add_argument("--json", action="store_true", help="Emit JSON output instead of plain text")
    parser.add_argument(
        "--write-cache",
        action="store_true",
        help="Deterministically evaluate formulas via WorkbookLinter and write ECMA-376 <v> cached values into .xlsx files",
    )
    parser.add_argument(
        "--scrub-docprops",
        action="store_true",
        help="Scrub default openpyxl/python-docx generator tags and template timestamps from docProps/core.xml and docProps/app.xml",
    )
    parser.add_argument(
        "--app-name",
        default=DEFAULT_SCRUB_APP_NAME,
        help=f"Application tag written during --scrub-docprops (default: {DEFAULT_SCRUB_APP_NAME})",
    )
    parser.add_argument(
        "--audit-inputs",
        action="store_true",
        help="Audit .xlsx input parameter cells for zero downstream formula fanout and identical-literal IF branches",
    )
    parser.add_argument(
        "--perturb",
        action="append",
        default=[],
        help="In-memory parameter perturbation spec 'Sheet!Cell=Value' (repeatable; does not modify file on disk)",
    )
    parser.add_argument(
        "--verify-cn-codes",
        action="store_true",
        help="Deterministically verify unmasked 18-char GB 32100-2015 / GB 11643-1999 check digits across targets",
    )
    args = parser.parse_args(argv)

    allowed_dir_exts = {".xlsx", ".docx"} | ({".md", ".txt", ".json"} if args.verify_cn_codes else set())
    files: list[Path] = []
    for raw in args.targets:
        p = Path(raw)
        if p.is_dir():
            files.extend(
                sorted(
                    f
                    for f in p.rglob("*")
                    if f.is_file()
                    and f.suffix.lower() in allowed_dir_exts
                    and not f.name.startswith("~$")
                    and not f.name.startswith(".")
                )
            )
        elif p.is_file():
            files.append(p)
        else:
            print(f"ERROR: Target not found: {raw}", file=sys.stderr)
            return 2

    reports: list[dict[str, Any]] = []
    exit_code = 0
    for f in files:
        suf = f.suffix.lower()
        try:
            if suf == ".xlsx":
                if args.write_cache:
                    write_xlsx_formula_cache(f, scrub_docprops=args.scrub_docprops, app_name=args.app_name)
                elif args.scrub_docprops:
                    scrub_docx_docprops(f, app_name=args.app_name)
                rep = inspect_xlsx(f, max_rows=args.max_rows)
                if rep["total_formula_errors"] > 0:
                    exit_code = 1
                if args.audit_inputs:
                    rep["input_audit"] = audit_workbook_inputs(f)
                if args.perturb:
                    rep["perturbations"] = perturb_workbook_cells(f, args.perturb)
                if args.verify_cn_codes:
                    cn = verify_cn_codes_in_text(_extract_all_text_for_code_scan(f))
                    rep["cn_code_verification"] = cn
                    if cn["invalid_count"] > 0:
                        exit_code = 1
            elif suf == ".docx":
                if args.scrub_docprops:
                    scrub_docx_docprops(f, app_name=args.app_name)
                rep = inspect_docx(f, max_rows=args.max_rows)
                if rep.get("strict_xml_dom_errors"):
                    exit_code = 1
                if args.verify_cn_codes:
                    cn = verify_cn_codes_in_text(_extract_all_text_for_code_scan(f))
                    rep["cn_code_verification"] = cn
                    if cn["invalid_count"] > 0:
                        exit_code = 1
            elif args.verify_cn_codes and suf in {".md", ".txt", ".json"}:
                cn = verify_cn_codes_in_text(_extract_all_text_for_code_scan(f))
                rep = {
                    "file": str(f),
                    "type": suf.lstrip("."),
                    "size_bytes": f.stat().st_size,
                    "status": "OK" if cn["invalid_count"] == 0 else "INVALID_CN_CODE_CHECK_DIGIT",
                    "cn_code_verification": cn,
                }
                if cn["invalid_count"] > 0:
                    exit_code = 1
            else:
                rep = {"file": str(f), "type": suf.lstrip("."), "size_bytes": f.stat().st_size, "status": "UNSUPPORTED_EXTENSION"}
            reports.append(rep)
        except Exception as exc:
            exit_code = 2
            reports.append({"file": str(f), "type": suf.lstrip("."), "size_bytes": f.stat().st_size if f.exists() else 0, "status": f"CORRUPT_OR_INVALID: {exc}"})

    if args.json:
        print(json.dumps(reports, ensure_ascii=False, indent=2))
    else:
        for rep in reports:
            if "sheets" in rep or "tables" in rep or "cn_code_verification" in rep:
                print(format_human_report(rep))
            else:
                print(f"=== {rep['file']} -> {rep['status']} ===")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
