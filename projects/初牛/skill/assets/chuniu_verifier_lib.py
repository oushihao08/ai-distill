#!/usr/bin/env python3
"""
[AUTO-GENERATED FILE — DO NOT EDIT THIS BUNDLE DIRECTLY]
生成来源：server/project-cage/python/ooxml_verifier_core.py + scripts/chuniu_verifier_tail.py
同步方式：修改上述源文件后自动同步，或手动运行 bun scripts/runtime/sync-cage-tools.ts
职责：初牛（Chuniu）Harbor Verifier 标准公共判分底座库（由 server/project-cage/python/ooxml_verifier_core.py + scripts/chuniu_verifier_tail.py 自动组装，请勿直接手改生成副本；随每题自动装入私有 tests/chuniu_verifier_lib.py）。
"""
from __future__ import annotations

import argparse
import calendar
import copy
import datetime as _dt
import hashlib
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation, ROUND_DOWN, ROUND_HALF_UP, ROUND_UP
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence


EXCEL_EPOCH = _dt.date(1899, 12, 30)
EXCEL_ERRORS = frozenset({"#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#GETTING_DATA", "#CYCLE!", "#SYNTAX!"})


class ExcelError(Exception):
    def __init__(self, code: str = "#VALUE!", detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code if code.startswith("#") else f"#{code}"
        self.detail = detail


def is_excel_error(val: Any) -> bool:
    return isinstance(val, str) and (val in EXCEL_ERRORS or val.startswith("#ERR") or val.startswith("#FUNC:"))


_STD_NORMAL = statistics.NormalDist(0.0, 1.0)


def _xl_percentile(sorted_vals: Sequence[float], p: float, exclusive: bool = False) -> float:
    n = len(sorted_vals)
    if n == 0:
        raise ExcelError("#NUM!")
    if exclusive:
        if p <= 1.0 / (n + 1) - 1e-15 or p >= n / (n + 1.0) + 1e-15:
            raise ExcelError("#NUM!")
        pos = p * (n + 1) - 1.0
    else:
        if p < -1e-15 or p > 1.0 + 1e-15:
            raise ExcelError("#NUM!")
        p = max(0.0, min(1.0, p))
        if n == 1:
            return float(sorted_vals[0])
        pos = p * (n - 1)
    lo = max(0, min(n - 1, int(math.floor(pos))))
    hi = max(0, min(n - 1, lo + 1))
    frac = pos - lo
    return float(sorted_vals[lo] + frac * (sorted_vals[hi] - sorted_vals[lo]))


def _reg_ibeta(x: float, a: float, b: float) -> float:
    """Regularized incomplete beta I_x(a, b) via Lentz continued fraction (pure stdlib, ~1e-13 accuracy)."""
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    if x > (a + 1.0) / (a + b + 2.0):
        return 1.0 - _reg_ibeta(1.0 - x, b, a)
    lbeta = math.lgamma(a) + math.lgamma(b) - math.lgamma(a + b)
    front = math.exp(a * math.log(x) + b * math.log(1.0 - x) - lbeta) / a
    tiny = 1e-30
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < tiny:
        d = tiny
    d = 1.0 / d
    h = d
    for m in range(1, 201):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < tiny:
            d = tiny
        c = 1.0 + aa / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < tiny:
            d = tiny
        c = 1.0 + aa / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        del_v = d * c
        h *= del_v
        if abs(del_v - 1.0) < 1e-14:
            break
    return max(0.0, min(1.0, front * h))


def _xl_t_dist_2t(x: float, df: float) -> float:
    if x < 0.0 or df < 1.0:
        raise ExcelError("#NUM!")
    if x == 0.0:
        return 1.0
    t2 = x * x
    return _reg_ibeta(df / (df + t2), 0.5 * df, 0.5)


def _xl_t_inv_2t(prob: float, df: float) -> float:
    if prob <= 0.0 or prob > 1.0 or df < 1.0:
        raise ExcelError("#NUM!")
    if abs(prob - 1.0) <= 1e-15:
        return 0.0
    lo, hi = 0.0, max(10.0, abs(_STD_NORMAL.inv_cdf(1.0 - prob / 2.0)) * (1.0 + 4.0 / df) + 5.0)
    while _xl_t_dist_2t(hi, df) > prob and hi < 1e8:
        hi *= 2.0
    for _ in range(90):
        mid = 0.5 * (lo + hi)
        if _xl_t_dist_2t(mid, df) > prob:
            lo = mid
        else:
            hi = mid
        if hi - lo <= 1e-12 * max(1.0, mid):
            break
    return 0.5 * (lo + hi)


# ---------------------------------------------------------------------------
# 坐标与引用工具
# ---------------------------------------------------------------------------

_CELL_RE = re.compile(r"^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$")
_COL_ONLY_RE = re.compile(r"^(\$?)([A-Za-z]{1,3})$")


def col_to_index(col_str: str) -> int:
    idx = 0
    for ch in col_str.upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx


def index_to_col(idx: int) -> str:
    if idx < 1:
        raise ValueError(f"Invalid column index: {idx}")
    chars: list[str] = []
    n = idx
    while n > 0:
        n, rem = divmod(n - 1, 26)
        chars.append(chr(ord("A") + rem))
    return "".join(reversed(chars))


def split_cell_coord(coord: str) -> tuple[int, int, bool, bool]:
    m = _CELL_RE.match(coord.strip())
    if not m:
        raise ValueError(f"Invalid cell coordinate: {coord!r}")
    abs_col, col_s, abs_row, row_s = m.groups()
    return col_to_index(col_s), int(row_s), bool(abs_col), bool(abs_row)


def normalize_coord(coord: str) -> str:
    c, r, _, _ = split_cell_coord(coord)
    return f"{index_to_col(c)}{r}"


_REF_SHIFT_RE = re.compile(
    r"""(?P<str>"(?:""|[^"])*")|(?P<sheet>(?:'(?:''|[^'])+'|[A-Za-z0-9_\u4e00-\u9fff.]+)!)?(?P<c1>\$?[A-Za-z]{1,3})(?P<r1>\$?\d+)(?::(?P<c2>\$?[A-Za-z]{1,3})(?P<r2>\$?\d+))?(?![A-Za-z0-9_(])"""
)


def shift_formula_references(formula: str, d_col: int, d_row: int) -> str:
    if d_col == 0 and d_row == 0:
        return formula

    def _shift_single(col_part: str, row_part: str) -> str:
        abs_c = col_part.startswith("$")
        raw_c = col_part[1:] if abs_c else col_part
        abs_r = row_part.startswith("$")
        raw_r = int(row_part[1:] if abs_r else row_part)
        new_c = col_to_index(raw_c) if abs_c else max(1, col_to_index(raw_c) + d_col)
        new_r = raw_r if abs_r else max(1, raw_r + d_row)
        return f"{'$' if abs_c else ''}{index_to_col(new_c)}{'$' if abs_r else ''}{new_r}"

    def _repl(m: re.Match[str]) -> str:
        if m.group("str") is not None:
            return m.group("str")
        prefix = m.group("sheet") or ""
        left = _shift_single(m.group("c1"), m.group("r1"))
        if m.group("c2") and m.group("r2"):
            right = _shift_single(m.group("c2"), m.group("r2"))
            return f"{prefix}{left}:{right}"
        return f"{prefix}{left}"

    return _REF_SHIFT_RE.sub(_repl, formula)


# ---------------------------------------------------------------------------
# 日期与数值转换原语（兼容 Excel 1900 序列号与中文/ISO 日期字符串）
# ---------------------------------------------------------------------------

_ISO_DATE_RE = re.compile(
    r"^\s*(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)?\s*$"
)


def date_to_excel_serial(d: _dt.date) -> int:
    if isinstance(d, _dt.datetime):
        d = d.date()
    serial = (d - EXCEL_EPOCH).days
    if d < _dt.date(1900, 3, 1):
        serial -= 1
    return serial


def excel_serial_to_date(serial: float | int) -> _dt.date:
    s = int(math.floor(float(serial) + 1e-9))
    if s == 60:
        return _dt.date(1900, 2, 28)
    if s < 60:
        return _dt.date(1899, 12, 31) + _dt.timedelta(days=s)
    return EXCEL_EPOCH + _dt.timedelta(days=s)


def try_parse_date_text(text: str) -> _dt.date | None:
    m = _ISO_DATE_RE.match(text)
    if not m:
        return None
    y, mo, da = int(m.group(1)), int(m.group(2)), int(m.group(3))
    try:
        return _dt.date(y, mo, da)
    except ValueError:
        return None


def coerce_to_date(val: Any) -> _dt.date:
    if is_excel_error(val):
        raise ExcelError(str(val))
    if isinstance(val, _dt.datetime):
        return val.date()
    if isinstance(val, _dt.date):
        return val
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        if not math.isfinite(val) or val < 1:
            raise ExcelError("#NUM!", f"Invalid date serial: {val}")
        return excel_serial_to_date(val)
    if isinstance(val, str):
        dt = try_parse_date_text(val)
        if dt is not None:
            return dt
        try:
            num = float(val.replace(",", "").strip())
            return excel_serial_to_date(num)
        except ValueError:
            pass
    raise ExcelError("#VALUE!", f"Cannot convert {val!r} to date")


def coerce_to_serial(val: Any) -> float:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val)
    return float(date_to_excel_serial(coerce_to_date(val)))


def coerce_to_number(val: Any, blank_as_zero: bool = True) -> float:
    if is_excel_error(val):
        raise ExcelError(str(val))
    if val is None or val == "":
        if blank_as_zero:
            return 0.0
        raise ExcelError("#VALUE!", "Blank cannot coerce to number")
    if isinstance(val, bool):
        return 1.0 if val else 0.0
    if isinstance(val, (int, float)):
        if not math.isfinite(val):
            raise ExcelError("#NUM!")
        return float(val)
    if isinstance(val, (_dt.date, _dt.datetime)):
        return float(date_to_excel_serial(val))
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return 0.0 if blank_as_zero else (_ for _ in ()).throw(ExcelError("#VALUE!"))
        dt = try_parse_date_text(s)
        if dt is not None:
            return float(date_to_excel_serial(dt))
        cleaned = s.replace(",", "").replace("¥", "").replace("￥", "")
        if cleaned.endswith("%"):
            try:
                return float(cleaned[:-1]) / 100.0
            except ValueError:
                pass
        try:
            return float(cleaned)
        except ValueError as exc:
            raise ExcelError("#VALUE!", f"Cannot parse number: {val!r}") from exc
    raise ExcelError("#VALUE!", f"Unsupported type: {type(val)}")


def coerce_to_bool(val: Any) -> bool:
    if is_excel_error(val):
        raise ExcelError(str(val))
    if isinstance(val, bool):
        return val
    if val is None or val == "":
        return False
    if isinstance(val, (int, float)):
        return val != 0
    if isinstance(val, str):
        up = val.strip().upper()
        if up == "TRUE":
            return True
        if up == "FALSE":
            return False
    raise ExcelError("#VALUE!", f"Cannot convert {val!r} to bool")


def excel_round(val: float, digits: int = 0, mode: str = "half_up") -> float:
    if not math.isfinite(val):
        raise ExcelError("#NUM!")
    d_digits = int(math.trunc(digits))
    try:
        dec = Decimal(str(val))
        quant = Decimal(10) ** (-d_digits)
        rounding = {"half_up": ROUND_HALF_UP, "up": ROUND_UP, "down": ROUND_DOWN}[mode]
        res = float(dec.quantize(quant, rounding=rounding))
        return 0.0 if res == 0.0 else res
    except (InvalidOperation, OverflowError) as exc:
        raise ExcelError("#NUM!") from exc


# ---------------------------------------------------------------------------
# Excel 公式词法分析与递归下降语法树（支持惰性求值）
# ---------------------------------------------------------------------------

@dataclass
class Token:
    kind: str  # NUM, STR, BOOL, ERR, REF, IDENT, OP, LPAREN, RPAREN, LBRACE, RBRACE, COMMA, SEMI, EOF
    value: str


_ERROR_LITERALS = ("#GETTING_DATA", "#DIV/0!", "#VALUE!", "#NAME?", "#NULL!", "#REF!", "#NUM!", "#N/A")



def _scan_sheet_coord_or_range(s: str, pos: int) -> tuple[str, int]:
    """扫描工作表限定后的单元格或区间（兼容 Sheet!A1:B2 与 Sheet!A1:Sheet!B2 重复表名写法）。"""
    n = len(s)
    j = pos
    while j < n and (s[j].isalnum() or s[j] == "$"):
        j += 1
    left = s[pos:j]
    if j < n and s[j] == ":":
        k = j + 1
        if k < n and s[k] == "'":
            q = k + 1
            while q < n:
                if s[q] == "'":
                    if q + 1 < n and s[q + 1] == "'":
                        q += 2
                        continue
                    q += 1
                    break
                q += 1
            if q < n and s[q] == "!":
                k = q + 1
        else:
            q = k
            while q < n and (s[q].isalnum() or s[q] in "$_." or ord(s[q]) > 127):
                q += 1
            if q < n and s[q] == "!":
                k = q + 1
        r_start = k
        while k < n and (s[k].isalnum() or s[k] == "$"):
            k += 1
        right = s[r_start:k]
        if right:
            return f"{left}:{right}", k
    return left, j


def tokenize_excel_formula(expr: str) -> list[Token]:
    s = expr.strip()
    if s.startswith("="):
        s = s[1:].lstrip()
    tokens: list[Token] = []
    i = 0
    n = len(s)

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
            tokens.append(Token("STR", "".join(buf)))
            i = j
            continue
        if ch == "#":
            matched_err = None
            up_tail = s[i:].upper()
            for lit in _ERROR_LITERALS:
                if up_tail.startswith(lit):
                    matched_err = lit
                    break
            if matched_err:
                tokens.append(Token("ERR", matched_err))
                i += len(matched_err)
                continue
        if ch == "'":
            # 单引号包裹的工作表引用：'Sheet Name'!$A$1:$B$10
            j = i + 1
            sheet_buf: list[str] = []
            while j < n:
                if s[j] == "'":
                    if j + 1 < n and s[j + 1] == "'":
                        sheet_buf.append("'")
                        j += 2
                        continue
                    j += 1
                    break
                sheet_buf.append(s[j])
                j += 1
            if j < n and s[j] == "!":
                j += 1
                coord_part, j = _scan_sheet_coord_or_range(s, j)
                tokens.append(Token("REF", f"'{''.join(sheet_buf)}'!{coord_part}"))
                i = j
                continue
            raise ExcelError("#SYNTAX!", f"Malformed quoted sheet reference near: {s[i:i+25]!r}")
        if ch.isdigit() or (ch == "." and i + 1 < n and s[i + 1].isdigit()):
            j = i
            while j < n and (s[j].isdigit() or s[j] == "."):
                j += 1
            if j < n and s[j] in "eE":
                k = j + 1
                if k < n and s[k] in "+-":
                    k += 1
                if k < n and s[k].isdigit():
                    j = k + 1
                    while j < n and s[j].isdigit():
                        j += 1
            # 处理未加单引号但以数字开头的工作表名，如 2020分段!A1（严禁吞入减号运算符如 1-参数!B4）
            if j < n and (s[j] == "!" or (not s[i:j].replace(".", "").isdigit())):
                pass
            elif j < n and (s[j].isalpha() or ord(s[j]) > 127 or s[j] == "_"):
                k = j
                while k < n and (s[k].isalnum() or ord(s[k]) > 127 or s[k] in "_."):
                    k += 1
                if k < n and s[k] == "!":
                    sheet_name = s[i:k]
                    k += 1
                    coord_part, k = _scan_sheet_coord_or_range(s, k)
                    tokens.append(Token("REF", f"'{sheet_name}'!{coord_part}"))
                    i = k
                    continue
            tokens.append(Token("NUM", s[i:j]))
            i = j
            continue
        if s[i : i + 2] in ("<>", "<=", ">="):
            tokens.append(Token("OP", s[i : i + 2]))
            i += 2
            continue
        if ch in "+-*/^&=<>%":
            tokens.append(Token("OP", ch))
            i += 1
            continue
        if ch == "(":
            tokens.append(Token("LPAREN", ch))
            i += 1
            continue
        if ch == ")":
            tokens.append(Token("RPAREN", ch))
            i += 1
            continue
        if ch == "{":
            tokens.append(Token("LBRACE", ch))
            i += 1
            continue
        if ch == "}":
            tokens.append(Token("RBRACE", ch))
            i += 1
            continue
        if ch == ",":
            tokens.append(Token("COMMA", ch))
            i += 1
            continue
        if ch == ";":
            tokens.append(Token("SEMI", ch))
            i += 1
            continue
        # 标识符、函数名、布尔值、无引号跨表引用或单元格/区间引用
        if ch.isalpha() or ch in "$_" or ord(ch) > 127:
            j = i
            while j < n and (s[j].isalnum() or s[j] in "$_." or ord(s[j]) > 127):
                j += 1
            if j < n and s[j] == "!":
                sheet_name = s[i:j]
                j += 1
                coord_part, j = _scan_sheet_coord_or_range(s, j)
                tokens.append(Token("REF", f"'{sheet_name}'!{coord_part}"))
                i = j
                continue
            if j < n and s[j] == ":":
                j += 1
                while j < n and (s[j].isalnum() or s[j] == "$"):
                    j += 1
                tokens.append(Token("REF", s[i:j]))
                i = j
                continue
            word = s[i:j]
            # 紧跟 '(' 则为函数调用
            k = j
            while k < n and s[k] in " \t":
                k += 1
            if k < n and s[k] == "(":
                tokens.append(Token("IDENT", word))
            elif word.upper() in ("TRUE", "FALSE"):
                tokens.append(Token("BOOL", word.upper()))
            elif _CELL_RE.match(word):
                tokens.append(Token("REF", word))
            else:
                tokens.append(Token("IDENT", word))
            i = j
            continue
        raise ExcelError("#SYNTAX!", f"Unexpected character {ch!r} in formula {expr!r}")

    tokens.append(Token("EOF", ""))
    return tokens



# AST 节点类型（轻量元组表示，极速且易调试）
@dataclass
class RangeValue:
    sheet: str
    c1: int
    r1: int
    c2: int
    r2: int
    values: list[list[Any]]  # 2D [row][col]
    _flat_cache: list[Any] | None = field(default=None, init=False, repr=False)

    def flat(self) -> list[Any]:
        if self._flat_cache is None:
            self._flat_cache = [cell for row in self.values for cell in row]
        return self._flat_cache


class FormulaParser:
    def __init__(self, tokens: list[Token]) -> None:
        self.tokens = tokens
        self.pos = 0

    def peek(self) -> Token:
        return self.tokens[self.pos]

    def consume(self, expected_kind: str | None = None) -> Token:
        tok = self.tokens[self.pos]
        if expected_kind and tok.kind != expected_kind:
            raise ExcelError("#SYNTAX!", f"Expected {expected_kind}, got {tok}")
        self.pos += 1
        return tok

    def parse(self) -> tuple[Any, ...]:
        node = self.parse_comparison()
        if self.peek().kind != "EOF":
            raise ExcelError("#SYNTAX!", f"Trailing token: {self.peek()}")
        return node

    def parse_comparison(self) -> tuple[Any, ...]:
        node = self.parse_concat()
        while self.peek().kind == "OP" and self.peek().value in ("=", "<>", "<", "<=", ">", ">="):
            op = self.consume().value
            right = self.parse_concat()
            node = ("binop", op, node, right)
        return node

    def parse_concat(self) -> tuple[Any, ...]:
        node = self.parse_additive()
        while self.peek().kind == "OP" and self.peek().value == "&":
            op = self.consume().value
            right = self.parse_additive()
            node = ("binop", op, node, right)
        return node

    def parse_additive(self) -> tuple[Any, ...]:
        node = self.parse_multiplicative()
        while self.peek().kind == "OP" and self.peek().value in ("+", "-"):
            op = self.consume().value
            right = self.parse_multiplicative()
            node = ("binop", op, node, right)
        return node

    def parse_multiplicative(self) -> tuple[Any, ...]:
        node = self.parse_power()
        while self.peek().kind == "OP" and self.peek().value in ("*", "/"):
            op = self.consume().value
            right = self.parse_power()
            node = ("binop", op, node, right)
        return node

    def parse_power(self) -> tuple[Any, ...]:
        node = self.parse_unary()
        while self.peek().kind == "OP" and self.peek().value == "^":
            self.consume()
            right = self.parse_unary()
            node = ("binop", "^", node, right)
        return node

    def parse_unary(self) -> tuple[Any, ...]:
        if self.peek().kind == "OP" and self.peek().value in ("+", "-"):
            op = self.consume().value
            operand = self.parse_unary()
            return ("unary", op, operand)
        return self.parse_postfix()

    def parse_postfix(self) -> tuple[Any, ...]:
        node = self.parse_primary()
        while self.peek().kind == "OP" and self.peek().value == "%":
            self.consume()
            node = ("percent", node)
        return node

    def parse_primary(self) -> tuple[Any, ...]:
        tok = self.peek()
        if tok.kind == "NUM":
            self.consume()
            return ("lit", float(tok.value))
        if tok.kind == "STR":
            self.consume()
            return ("lit", tok.value)
        if tok.kind == "BOOL":
            self.consume()
            return ("lit", tok.value == "TRUE")
        if tok.kind == "ERR":
            self.consume()
            return ("err", tok.value)
        if tok.kind == "REF":
            self.consume()
            return ("ref", tok.value)
        if tok.kind == "LPAREN":
            self.consume("LPAREN")
            inner = self.parse_comparison()
            self.consume("RPAREN")
            return inner
        if tok.kind == "LBRACE":
            self.consume("LBRACE")
            rows: list[list[tuple[Any, ...]]] = [[]]
            if self.peek().kind != "RBRACE":
                rows[-1].append(self.parse_comparison())
                while self.peek().kind in ("COMMA", "SEMI"):
                    sep = self.consume().kind
                    if sep == "SEMI":
                        rows.append([])
                    rows[-1].append(self.parse_comparison())
            self.consume("RBRACE")
            return ("array", rows)
        if tok.kind == "IDENT":
            name = self.consume().value
            if self.peek().kind == "LPAREN":
                self.consume("LPAREN")
                args: list[tuple[Any, ...]] = []
                if self.peek().kind != "RPAREN":
                    if self.peek().kind == "COMMA":
                        args.append(("lit", None))
                    else:
                        args.append(self.parse_comparison())
                    while self.peek().kind == "COMMA":
                        self.consume("COMMA")
                        if self.peek().kind in ("COMMA", "RPAREN"):
                            args.append(("lit", None))
                        else:
                            args.append(self.parse_comparison())
                self.consume("RPAREN")
                return ("call", name, args)
            return ("name", name)
        raise ExcelError("#SYNTAX!", f"Unexpected token in primary: {tok}")


# ---------------------------------------------------------------------------
# 工作表与工作簿模型 + 纯 Python / LibreOffice 双引擎求值器
# ---------------------------------------------------------------------------

@dataclass
class CellData:
    coord: str
    value: Any = None
    formula: str | None = None
    data_type: str = "n"  # n, s, b, e, d, inlineStr, str


@dataclass
class SheetModel:
    name: str
    cells: dict[str, CellData] = field(default_factory=dict)
    max_row: int = 1
    max_col: int = 1


_NS_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_NS_REL_ATTR = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def _norm_label(text: Any) -> str:
    s = str(text or "").strip()
    s = re.sub(r"^[（(]?[一二三四五六七八九十\d]+[)）、.．\s]+", "", s)
    s = re.sub(r"[\s:：—\-–_]+", "", s)
    return s.lower()


_SCI_SINGLE_UNIT_RE = (
    r"(?:万元|元|人民币|RMB|CNY|USD|%|％|天|日|月|年"
    r"|个|孔|支|管|项|例|人|次|板|瓶|份|株|代|细胞|事件|斑点|拷贝|微滴|测试|反应|倍"
    r"|bp|kb|Mb|nt|Da|kDa|MDa|mol|mmol|[μµu]mol|nmol|pmol|fmol"
    r"|M|mM|[μµu]M|nM|pM|fM|kg|g|mg|[μµu]g|ng|pg|L|dL|mL|[μµu]L|nL"
    r"|h|hr|hrs|min|mins|sec|s|ms|°C|℃|K|folds?|tests?|vials?|cells?|events?|copies"
    r"|CFU|SFU|PFU|IU|U|RU|LUFS|dB|dBTP|ppm|ppb|asinh|log2FC)"
)
_SCI_UNIT_EXPR_RE = (
    rf"{_SCI_SINGLE_UNIT_RE}"
    rf"(?:\s*[/／·⋅*×]\s*(?:\d+(?:\^\d+)?\s*)?{_SCI_SINGLE_UNIT_RE})*"
)
_SCI_TRAILING_UNIT_PAREN_RE = re.compile(rf"[（(]\s*{_SCI_UNIT_EXPR_RE}\s*[）)]\s*$")
_FIN_UNIT_PAREN_RE = re.compile(r"[（(][^）)]*(?:元|万元|%|％|天|日|年|人民币|RMB|口径|单位)[^）)]*[）)]")


def _strip_unit_paren(label: str) -> str:
    s = _FIN_UNIT_PAREN_RE.sub("", label)
    return _SCI_TRAILING_UNIT_PAREN_RE.sub("", s)


_CRIT_OP_RE = re.compile(r"^(<>|<=|>=|=|<|>)(.*)$")


def _compile_criteria(criteria: Any):
    """预编译 SUMIF/COUNTIF/SUMIFS 等条件谓词，避免行循环内重复正则与异常抛接。"""
    if isinstance(criteria, (int, float)) and not isinstance(criteria, bool):
        target_num = float(criteria)

        def _pred_num(cell_val: Any) -> bool:
            if is_excel_error(cell_val):
                return False
            if isinstance(cell_val, (int, float)) and not isinstance(cell_val, bool):
                return abs(float(cell_val) - target_num) <= 1e-9
            try:
                return abs(coerce_to_number(cell_val, blank_as_zero=False) - target_num) <= 1e-9
            except ExcelError:
                return False

        return _pred_num

    if isinstance(criteria, bool):
        def _pred_bool(cell_val: Any) -> bool:
            return not is_excel_error(cell_val) and isinstance(cell_val, bool) and cell_val == criteria

        return _pred_bool

    crit_s = str(criteria if criteria is not None else "")
    m = _CRIT_OP_RE.match(crit_s.strip())
    op = "="
    rhs_raw = crit_s
    if m:
        op, rhs_raw = m.group(1), m.group(2).strip()

    if rhs_raw == "":
        def _pred_empty(cell_val: Any) -> bool:
            if is_excel_error(cell_val):
                return False
            is_empty = cell_val is None or cell_val == ""
            return (not is_empty) if op == "<>" else (is_empty if op == "=" else False)

        return _pred_empty

    rhs_num: float | None = None
    try:
        rhs_num = coerce_to_number(rhs_raw, blank_as_zero=False)
    except ExcelError:
        rhs_num = None

    if rhs_num is not None:
        rnum = rhs_num

        def _pred_num_op(cell_val: Any) -> bool:
            if is_excel_error(cell_val):
                return False
            if isinstance(cell_val, (int, float)) and not isinstance(cell_val, bool):
                lhs_num = float(cell_val)
            else:
                try:
                    lhs_num = coerce_to_number(cell_val, blank_as_zero=False)
                except ExcelError:
                    return op == "<>"
            if op == "=":
                return abs(lhs_num - rnum) <= 1e-9
            if op == "<>":
                return abs(lhs_num - rnum) > 1e-9
            if op == "<":
                return lhs_num < rnum - 1e-12
            if op == "<=":
                return lhs_num <= rnum + 1e-12
            if op == ">":
                return lhs_num > rnum + 1e-12
            if op == ">=":
                return lhs_num >= rnum - 1e-12
            return False

        return _pred_num_op

    if op in ("=", "<>") and ("*" in rhs_raw or "?" in rhs_raw):
        pat = re.compile("^" + re.escape(rhs_raw).replace(r"\*", ".*").replace(r"\?", ".") + "$", flags=re.IGNORECASE)
        want = op == "="

        def _pred_wild(cell_val: Any) -> bool:
            if is_excel_error(cell_val):
                return False
            lhs_s = str(cell_val if cell_val is not None else "").strip()
            return bool(pat.match(lhs_s)) == want

        return _pred_wild

    rhs_low = rhs_raw.strip().lower()

    def _pred_str_op(cell_val: Any) -> bool:
        if is_excel_error(cell_val):
            return False
        lhs_low = (cell_val.strip().lower() if isinstance(cell_val, str) else str(cell_val if cell_val is not None else "").strip().lower())
        if op == "=":
            return lhs_low == rhs_low
        if op == "<>":
            return lhs_low != rhs_low
        if op == "<":
            return lhs_low < rhs_low
        if op == "<=":
            return lhs_low <= rhs_low
        if op == ">":
            return lhs_low > rhs_low
        if op == ">=":
            return lhs_low >= rhs_low
        return False

    return _pred_str_op


def _match_criteria(cell_val: Any, criteria: Any) -> bool:
    return _compile_criteria(criteria)(cell_val)


class ExcelEvaluator:
    """支持纯 Python OOXML+AST 与可选 LibreOffice 无头重算的双引擎 Excel 核验器。"""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        if not self.path.is_file():
            raise FileNotFoundError(f"XLSX file not found: {self.path}")
        self.sheets: dict[str, SheetModel] = {}
        self.sheet_order: list[str] = []
        self.defined_names: dict[str, tuple[str | None, str]] = {}
        self._ast_cache: dict[str, tuple[Any, ...]] = {}
        self._eval_cache: dict[tuple[str, str], Any] = {}
        self._range_cache: dict[tuple[str, int, int, int, int], RangeValue] = {}
        self._evaluating: set[tuple[str, str]] = set()
        self._date_xf_indices: set[int] = set()
        self._load_ooxml()

    def _load_ooxml(self) -> None:
        with zipfile.ZipFile(self.path, "r") as zf:
            names = set(zf.namelist())
            if "xl/workbook.xml" not in names:
                raise ValueError(f"Invalid XLSX (missing xl/workbook.xml): {self.path}")

            # 1. sharedStrings.xml
            shared_strings: list[str] = []
            if "xl/sharedStrings.xml" in names:
                ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
                for si in ss_root.findall(f"{_NS_MAIN}si"):
                    parts = [t.text or "" for t in si.iter(f"{_NS_MAIN}t")]
                    shared_strings.append("".join(parts))

            # 2. styles.xml（识别内建及自定义日期格式 xf 索引）
            if "xl/styles.xml" in names:
                try:
                    st_root = ET.fromstring(zf.read("xl/styles.xml"))
                    custom_date_fmts: set[int] = set()
                    for nf in st_root.iter(f"{_NS_MAIN}numFmt"):
                        fmt_id = int(nf.attrib.get("numFmtId", "0"))
                        code = nf.attrib.get("formatCode", "").lower()
                        cleaned_code = re.sub(r'"[^"]*"|\[[^\]]*\]', "", code)
                        if any(tok in cleaned_code for tok in ("yy", "mm", "dd", "年", "月", "日")) and "#" not in cleaned_code and "0.0" not in cleaned_code:
                            custom_date_fmts.add(fmt_id)
                    builtin_dates = set(range(14, 23)) | set(range(27, 37)) | set(range(45, 48)) | set(range(50, 59))
                    cell_xfs = st_root.find(f"{_NS_MAIN}cellXfs")
                    if cell_xfs is not None:
                        for idx, xf in enumerate(cell_xfs.findall(f"{_NS_MAIN}xf")):
                            nf_id = int(xf.attrib.get("numFmtId", "0"))
                            if nf_id in builtin_dates or nf_id in custom_date_fmts:
                                self._date_xf_indices.add(idx)
                except Exception:
                    pass

            # 3. workbook.xml & _rels
            rels_map: dict[str, str] = {}
            if "xl/_rels/workbook.xml.rels" in names:
                rels_root = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
                for rel in rels_root:
                    rid = rel.attrib.get("Id", "")
                    target = rel.attrib.get("Target", "").lstrip("/")
                    if not target.startswith("xl/"):
                        target = f"xl/{target}"
                    rels_map[rid] = target

            wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
            sheets_el = wb_root.find(f"{_NS_MAIN}sheets")
            sheet_entries: list[tuple[str, str]] = []
            if sheets_el is not None:
                for idx, sh in enumerate(sheets_el.findall(f"{_NS_MAIN}sheet")):
                    sh_name = sh.attrib.get("name", f"Sheet{idx + 1}")
                    rid = sh.attrib.get(_NS_REL_ATTR, "")
                    target = rels_map.get(rid, f"xl/worksheets/sheet{idx + 1}.xml")
                    sheet_entries.append((sh_name, target))

            defined_el = wb_root.find(f"{_NS_MAIN}definedNames")
            if defined_el is not None:
                for dn in defined_el.findall(f"{_NS_MAIN}definedName"):
                    dn_name = dn.attrib.get("name", "").strip()
                    if not dn_name or dn_name.startswith("_xlnm."):
                        continue
                    local_id = dn.attrib.get("localSheetId")
                    scope_sheet = sheet_entries[int(local_id)][0] if (local_id is not None and local_id.isdigit() and int(local_id) < len(sheet_entries)) else None
                    if dn.text and dn.text.strip():
                        self.defined_names[dn_name.upper()] = (scope_sheet, dn.text.strip())

            # 4. 各工作表解析（含共享公式展开）
            for sh_name, target in sheet_entries:
                self.sheet_order.append(sh_name)
                model = SheetModel(name=sh_name)
                if target not in names:
                    self.sheets[sh_name] = model
                    continue
                ws_root = ET.fromstring(zf.read(target))
                shared_masters: dict[str, tuple[int, int, str]] = {}
                pending_shared_slaves: list[tuple[CellData, str, int, int]] = []

                for row_idx, row_el in enumerate(ws_root.iter(f"{_NS_MAIN}row"), start=1):
                    r_num = int(row_el.attrib.get("r", str(row_idx)))
                    for col_idx, c_el in enumerate(row_el.findall(f"{_NS_MAIN}c"), start=1):
                        raw_ref = c_el.attrib.get("r")
                        if raw_ref:
                            c_num, r_num, _, _ = split_cell_coord(raw_ref)
                            coord = f"{index_to_col(c_num)}{r_num}"
                        else:
                            c_num = col_idx
                            coord = f"{index_to_col(c_num)}{r_num}"
                        model.max_row = max(model.max_row, r_num)
                        model.max_col = max(model.max_col, c_num)

                        c_type = c_el.attrib.get("t", "n")
                        f_el = c_el.find(f"{_NS_MAIN}f")
                        v_el = c_el.find(f"{_NS_MAIN}v")
                        is_el = c_el.find(f"{_NS_MAIN}is")

                        val: Any = None
                        if c_type == "s" and v_el is not None and v_el.text is not None:
                            s_idx = int(v_el.text.strip())
                            val = shared_strings[s_idx] if 0 <= s_idx < len(shared_strings) else ""
                        elif c_type == "inlineStr" and is_el is not None:
                            val = "".join(t.text or "" for t in is_el.iter(f"{_NS_MAIN}t"))
                        elif c_type == "b" and v_el is not None and v_el.text is not None:
                            val = v_el.text.strip() in ("1", "true", "TRUE")
                        elif c_type in ("str", "e") and v_el is not None:
                            val = v_el.text or ""
                        elif c_type == "d" and v_el is not None and v_el.text:
                            dt = try_parse_date_text(v_el.text[:10])
                            val = float(date_to_excel_serial(dt)) if dt else v_el.text
                        elif v_el is not None and v_el.text is not None and v_el.text.strip() != "":
                            raw_v = v_el.text.strip()
                            try:
                                num_v = float(raw_v)
                                val = int(num_v) if num_v.is_integer() and "." not in raw_v and "e" not in raw_v.lower() else num_v
                            except ValueError:
                                val = raw_v

                        formula_str: str | None = None
                        if f_el is not None:
                            f_type = f_el.attrib.get("t", "")
                            si = f_el.attrib.get("si", "")
                            f_text = (f_el.text or "").strip()
                            if f_type == "shared" and si != "":
                                if f_text:
                                    shared_masters[si] = (c_num, r_num, f_text)
                                    formula_str = f_text
                                else:
                                    cell_obj = CellData(coord=coord, value=val, formula=None, data_type=c_type)
                                    model.cells[coord] = cell_obj
                                    pending_shared_slaves.append((cell_obj, si, c_num, r_num))
                                    continue
                            elif f_text:
                                formula_str = f_text

                        model.cells[coord] = CellData(coord=coord, value=val, formula=formula_str, data_type=c_type)

                for slave_cell, si, c_num, r_num in pending_shared_slaves:
                    master = shared_masters.get(si)
                    if master is not None:
                        mc, mr, mf = master
                        slave_cell.formula = shift_formula_references(mf, c_num - mc, r_num - mr)

                self.sheets[sh_name] = model

    @property
    def sheet_names(self) -> list[str]:
        return list(self.sheet_order)

    @property
    def sheetnames(self) -> list[str]:
        return list(self.sheet_order)

    def eval_cell(self, sheet: str | None, coord: str) -> Any:
        return self.evaluate_cell(sheet, coord)

    def resolve_sheet_name(self, name: str | None) -> str:
        if not name:
            if not self.sheet_order:
                raise ExcelError("#REF!", "Workbook has no sheets")
            return self.sheet_order[0]
        cleaned = name.strip()
        if cleaned.startswith("'") and cleaned.endswith("'"):
            cleaned = cleaned[1:-1].replace("''", "'")
        if cleaned in self.sheets:
            return cleaned
        low = cleaned.lower()
        for k in self.sheet_order:
            if k.lower() == low:
                return k
        raise ExcelError("#REF!", f"Unknown sheet: {name!r}")

    def get_cell_data(self, sheet: str | None, coord: str) -> CellData | None:
        sh = self.resolve_sheet_name(sheet)
        return self.sheets[sh].cells.get(normalize_coord(coord))

    def get_formula(self, sheet: str | None, coord: str) -> str | None:
        cd = self.get_cell_data(sheet, coord)
        if cd and cd.formula is not None:
            return cd.formula if cd.formula.startswith("=") else f"={cd.formula}"
        return None

    def has_formula(self, sheet: str | None, coord: str) -> bool:
        return self.get_formula(sheet, coord) is not None

    def get_cached_value(self, sheet: str | None, coord: str) -> Any:
        cd = self.get_cell_data(sheet, coord)
        return cd.value if cd else None

    def formula_references_cells(self, sheet: str | None, coord: str) -> bool:
        """检查单元格公式是否引用了至少一个单元格或定义了合法零值表达式（拦截 =90000+0 伪公式）。"""
        f = self.get_formula(sheet, coord)
        if not f:
            return False
        toks = tokenize_excel_formula(f)
        if any(t.kind == "REF" for t in toks):
            return True
        if any(t.kind == "IDENT" and t.value.upper() in self.defined_names for t in toks):
            return True
        return False

    def is_live_formula(self, sheet: str | None, coord: str, allow_zero_literal: bool = True) -> bool:
        """
        判断单元格是否为真实活公式：
        - 引用了上游单元格/命名区域的公式 -> True；
        - 当重算结果恰为 0 且 allow_zero_literal=True 时，允许 `=0` 等显式零值公式 -> True；
        - 非零纯常量表达式（如 `=90000+0`、`=IF(1=1,90000,0)`）-> False（拦截 M02 伪公式作弊）。
        """
        f = self.get_formula(sheet, coord)
        if not f:
            return False
        if self.formula_references_cells(sheet, coord):
            return True
        if allow_zero_literal:
            val = self.evaluate_cell(sheet, coord)
            if isinstance(val, (int, float)) and not isinstance(val, bool) and abs(float(val)) <= 1e-9:
                return True
        return False

    def evaluate_cell(self, sheet: str | None, coord: str) -> Any:
        sh = self.resolve_sheet_name(sheet)
        norm_c = normalize_coord(coord)
        key = (sh, norm_c)
        if key in self._eval_cache:
            return self._eval_cache[key]
        if key in self._evaluating:
            return "#CYCLE!"

        cd = self.sheets[sh].cells.get(norm_c)
        if cd is None:
            return None
        if cd.formula is None:
            self._eval_cache[key] = cd.value
            return cd.value

        self._evaluating.add(key)
        try:
            ast_root = self._ast_cache.get(cd.formula)
            if ast_root is None:
                tokens = tokenize_excel_formula(cd.formula)
                ast_root = FormulaParser(tokens).parse()
                self._ast_cache[cd.formula] = ast_root
            res = self._eval_node(ast_root, sh, norm_c)
            if isinstance(res, RangeValue):
                flat = res.flat()
                res = flat[0] if flat else None
        except ExcelError as err:
            res = err.code
        except ZeroDivisionError:
            res = "#DIV/0!"
        except Exception:
            res = "#VALUE!"
        finally:
            self._evaluating.discard(key)

        self._eval_cache[key] = res
        return res

    def evaluate_all(self) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for sh in self.sheet_order:
            sh_res: dict[str, Any] = {}
            for coord in self.sheets[sh].cells:
                sh_res[coord] = self.evaluate_cell(sh, coord)
            out[sh] = sh_res
        return out

    def _parse_ref_bounds(
        self,
        ref_text: str,
        current_sheet: str,
    ) -> tuple[str, int, int, int, int, int]:
        """解析引用文本的 (target_sheet, c_min, r_min, c_max, r_max, raw_r_max)，不触发单元格求值。"""
        target_sheet = current_sheet
        coord_part = ref_text.strip()
        if "!" in coord_part:
            sh_raw, coord_part = coord_part.rsplit("!", 1)
            target_sheet = self.resolve_sheet_name(sh_raw)
        sh_model = self.sheets[target_sheet]

        if ":" in coord_part:
            left_s, right_s = coord_part.split(":", 1)
            m_col1, m_col2 = _COL_ONLY_RE.match(left_s.strip()), _COL_ONLY_RE.match(right_s.strip())
            if m_col1 and m_col2:
                c1 = col_to_index(m_col1.group(2))
                c2 = col_to_index(m_col2.group(2))
                r_min, r_max = 1, max(1, sh_model.max_row)
                raw_r_max = 1048576
            else:
                c1, r1, _, _ = split_cell_coord(left_s)
                c2, r2, _, _ = split_cell_coord(right_s)
                r_lo, r_hi = min(r1, r2), max(r1, r2)
                raw_r_max = r_hi
                r_min = r_lo
                r_max = min(r_hi, max(r_lo, sh_model.max_row + 50))
        else:
            c1, r1, _, _ = split_cell_coord(coord_part)
            c2 = c1
            r_min = r_max = raw_r_max = r1

        c_min, c_max = min(c1, c2), max(c1, c2)
        return target_sheet, c_min, r_min, c_max, r_max, raw_r_max

    def _resolve_ref_bounds(
        self,
        node: tuple[Any, ...],
        current_sheet: str,
        env: dict[str, Any] | None = None,
        _depth: int = 0,
    ) -> tuple[str, int, int, int, int] | None:
        """在不求值区间内单元格的前提下，将 ref 或指向 ref 的命名区域解析为 (sheet, c_min, r_min, c_max, r_max)。"""
        b_full = self._resolve_ref_bounds_with_raw(node, current_sheet, env, _depth)
        return b_full[:5] if b_full is not None else None

    def _resolve_ref_bounds_with_raw(
        self,
        node: tuple[Any, ...],
        current_sheet: str,
        env: dict[str, Any] | None = None,
        _depth: int = 0,
    ) -> tuple[str, int, int, int, int, int] | None:
        if _depth > 8 or not node:
            return None
        kind = node[0]
        if kind == "ref":
            return self._parse_ref_bounds(node[1], current_sheet)
        if kind == "name":
            nm = str(node[1]).upper()
            if env and nm in env:
                return None
            if nm in self.defined_names:
                scope_sh, target_expr = self.defined_names[nm]
                dn_key = f"__dn__:{target_expr}"
                ast_dn = self._ast_cache.get(dn_key)
                if ast_dn is None:
                    ast_dn = FormulaParser(tokenize_excel_formula(target_expr)).parse()
                    self._ast_cache[dn_key] = ast_dn
                return self._resolve_ref_bounds_with_raw(ast_dn, scope_sh or current_sheet, None, _depth + 1)
        return None

    def _eval_single_coord(self, target_sheet: str, col_idx: int, row_idx: int) -> Any:
        """按 (sheet, col_idx, row_idx) 按需惰性求值单个单元格，不预热整块矩形区域。"""
        if col_idx < 1 or row_idx < 1:
            raise ExcelError("#REF!")
        norm_c = f"{index_to_col(col_idx)}{row_idx}"
        ck = (target_sheet, norm_c)
        if ck in self._eval_cache:
            return self._eval_cache[ck]
        sh_model = self.sheets[target_sheet]
        cd = sh_model.cells.get(norm_c)
        if cd is None:
            return None
        if cd.formula is None:
            self._eval_cache[ck] = cd.value
            return cd.value
        return self.evaluate_cell(target_sheet, norm_c)

    def _parse_ref_spec(self, ref_text: str, current_sheet: str) -> RangeValue:
        target_sheet, c_min, r_min, c_max, r_max, _ = self._parse_ref_bounds(ref_text, current_sheet)
        sh_model = self.sheets[target_sheet]
        rc_key = (target_sheet, c_min, r_min, c_max, r_max)
        cached_rng = self._range_cache.get(rc_key)
        if cached_rng is not None:
            return cached_rng
        col_names = [index_to_col(c) for c in range(c_min, c_max + 1)]
        cells_map = sh_model.cells
        eval_cache = self._eval_cache
        has_cycle = False
        vals: list[list[Any]] = []
        for r in range(r_min, r_max + 1):
            r_str = str(r)
            row_vals: list[Any] = []
            for col_name in col_names:
                norm_c = col_name + r_str
                ck = (target_sheet, norm_c)
                if ck in eval_cache:
                    v = eval_cache[ck]
                else:
                    cd = cells_map.get(norm_c)
                    if cd is None:
                        v = None
                    elif cd.formula is None:
                        v = cd.value
                        eval_cache[ck] = v
                    else:
                        v = self.evaluate_cell(target_sheet, norm_c)
                if v == "#CYCLE!":
                    has_cycle = True
                row_vals.append(v)
            vals.append(row_vals)
        rng_val = RangeValue(sheet=target_sheet, c1=c_min, r1=r_min, c2=c_max, r2=r_max, values=vals)
        if not has_cycle and not self._evaluating:
            self._range_cache[rc_key] = rng_val
        elif not has_cycle:
            self._range_cache[rc_key] = rng_val
        return rng_val

    def _scalar(self, val: Any) -> Any:
        if isinstance(val, RangeValue):
            flat = val.flat()
            val = flat[0] if flat else None
        if is_excel_error(val):
            raise ExcelError(str(val))
        return val

    def _eval_node(self, node: tuple[Any, ...], current_sheet: str, current_coord: str, env: dict[str, Any] | None = None) -> Any:
        kind = node[0]
        if kind == "lit":
            return node[1]
        if kind == "err":
            raise ExcelError(node[1])
        if kind == "ref":
            rv = self._parse_ref_spec(node[1], current_sheet)
            if rv.c1 == rv.c2 and rv.r1 == rv.r2:
                return rv.values[0][0]
            return rv
        if kind == "name":
            nm = str(node[1]).upper()
            if env and nm in env:
                return env[nm]
            if nm in self.defined_names:
                scope_sh, target_expr = self.defined_names[nm]
                ast_dn = FormulaParser(tokenize_excel_formula(target_expr)).parse()
                return self._eval_node(ast_dn, scope_sh or current_sheet, current_coord, env)
            raise ExcelError("#NAME?", f"Unknown name: {node[1]}")
        if kind == "array":
            rows_ast = node[1]
            mat = [[self._eval_node(cell_ast, current_sheet, current_coord, env) for cell_ast in r] for r in rows_ast]
            return RangeValue(sheet=current_sheet, c1=1, r1=1, c2=len(mat[0]) if mat else 1, r2=len(mat), values=mat)
        if kind == "percent":
            v = coerce_to_number(self._scalar(self._eval_node(node[1], current_sheet, current_coord, env)))
            return v / 100.0
        if kind == "unary":
            op = node[1]
            raw_v = self._eval_node(node[2], current_sheet, current_coord, env)
            if isinstance(raw_v, RangeValue) and (len(raw_v.values) > 1 or (raw_v.values and len(raw_v.values[0]) > 1)):
                mat_u: list[list[Any]] = []
                for row_vals in raw_v.values:
                    row_u: list[Any] = []
                    for cell in row_vals:
                        try:
                            num_c = coerce_to_number(cell)
                            row_u.append(-num_c if op == "-" else num_c)
                        except ExcelError as e:
                            row_u.append(e.code)
                    mat_u.append(row_u)
                return RangeValue(
                    sheet=raw_v.sheet,
                    c1=1,
                    r1=1,
                    c2=len(mat_u[0]) if mat_u else 1,
                    r2=len(mat_u),
                    values=mat_u,
                )
            v = coerce_to_number(self._scalar(raw_v))
            return -v if op == "-" else v
        if kind == "binop":
            op, left_n, right_n = node[1], node[2], node[3]
            raw_lv = self._eval_node(left_n, current_sheet, current_coord, env)
            raw_rv = self._eval_node(right_n, current_sheet, current_coord, env)
            is_l_multi = isinstance(raw_lv, RangeValue) and (
                len(raw_lv.values) > 1 or (raw_lv.values and len(raw_lv.values[0]) > 1)
            )
            is_r_multi = isinstance(raw_rv, RangeValue) and (
                len(raw_rv.values) > 1 or (raw_rv.values and len(raw_rv.values[0]) > 1)
            )
            if is_l_multi or is_r_multi:
                l_mat = raw_lv.values if isinstance(raw_lv, RangeValue) else [[raw_lv]]
                r_mat = raw_rv.values if isinstance(raw_rv, RangeValue) else [[raw_rv]]
                l_rows, l_cols = len(l_mat), (len(l_mat[0]) if l_mat else 0)
                r_rows, r_cols = len(r_mat), (len(r_mat[0]) if r_mat else 0)
                if l_rows == 0 or l_cols == 0 or r_rows == 0 or r_cols == 0:
                    raise ExcelError("#VALUE!")
                if (l_rows not in (1, r_rows) and r_rows != 1) or (l_cols not in (1, r_cols) and r_cols != 1):
                    raise ExcelError("#VALUE!")
                out_rows, out_cols = max(l_rows, r_rows), max(l_cols, r_cols)
                out_mat: list[list[Any]] = []
                for rr in range(out_rows):
                    out_row: list[Any] = []
                    for cc in range(out_cols):
                        cell_l = l_mat[rr if l_rows > 1 else 0][cc if l_cols > 1 else 0]
                        cell_r = r_mat[rr if r_rows > 1 else 0][cc if r_cols > 1 else 0]
                        try:
                            cell_res = self._eval_scalar_binop(op, cell_l, cell_r)
                        except ExcelError as e:
                            cell_res = e.code
                        except ZeroDivisionError:
                            cell_res = "#DIV/0!"
                        except OverflowError:
                            cell_res = "#NUM!"
                        out_row.append(cell_res)
                    out_mat.append(out_row)
                return RangeValue(sheet=current_sheet, c1=1, r1=1, c2=out_cols, r2=out_rows, values=out_mat)
            lv = self._scalar(raw_lv)
            rv = self._scalar(raw_rv)
            return self._eval_scalar_binop(op, lv, rv)
        if kind == "call":
            raw_fn = str(node[1]).upper()
            for prefix in ("_XLFN._XLWS.", "_XLFN.", "_XLWS."):
                if raw_fn.startswith(prefix):
                    raw_fn = raw_fn[len(prefix) :]
            args_ast: list[tuple[Any, ...]] = node[2]
            return self._eval_call(raw_fn, args_ast, current_sheet, current_coord, env)
        raise ExcelError("#SYNTAX!", f"Unknown AST node: {kind}")

    def _eval_scalar_binop(self, op: str, lv: Any, rv: Any) -> Any:
        if is_excel_error(lv):
            raise ExcelError(str(lv))
        if is_excel_error(rv):
            raise ExcelError(str(rv))
        if op == "&":
            ls = "" if lv is None else (str(int(lv)) if isinstance(lv, float) and lv.is_integer() else str(lv))
            rs = "" if rv is None else (str(int(rv)) if isinstance(rv, float) and rv.is_integer() else str(rv))
            return ls + rs
        if op in ("+", "-", "*", "/", "^"):
            ln = coerce_to_number(lv)
            rn = coerce_to_number(rv)
            if op == "+":
                return ln + rn
            if op == "-":
                return ln - rn
            if op == "*":
                return ln * rn
            if op == "/":
                if abs(rn) <= 1e-15:
                    raise ExcelError("#DIV/0!")
                return ln / rn
            if op == "^":
                return float(ln**rn)
        if op in ("=", "<>", "<", "<=", ">", ">="):
            return self._compare_values(lv, rv, op)
        raise ExcelError("#SYNTAX!", f"Unknown binary operator: {op}")

    def _compare_values(self, lv: Any, rv: Any, op: str) -> bool:
        # 处理日期字符串与序列号混合比较（如 "2020-08-20" >= DATE(2020,8,20)）
        if isinstance(lv, str) and isinstance(rv, (int, float)) and not isinstance(rv, bool):
            dt = try_parse_date_text(lv)
            if dt is not None:
                lv = float(date_to_excel_serial(dt))
        elif isinstance(rv, str) and isinstance(lv, (int, float)) and not isinstance(lv, bool):
            dt = try_parse_date_text(rv)
            if dt is not None:
                rv = float(date_to_excel_serial(dt))

        l_norm = 0.0 if lv is None and isinstance(rv, (int, float)) else ("" if lv is None and isinstance(rv, str) else lv)
        r_norm = 0.0 if rv is None and isinstance(lv, (int, float)) else ("" if rv is None and isinstance(lv, str) else rv)

        if isinstance(l_norm, (int, float)) and not isinstance(l_norm, bool) and isinstance(r_norm, (int, float)) and not isinstance(r_norm, bool):
            diff = float(l_norm) - float(r_norm)
            if op == "=":
                return abs(diff) <= 1e-9
            if op == "<>":
                return abs(diff) > 1e-9
            if op == "<":
                return diff < -1e-12
            if op == "<=":
                return diff <= 1e-12
            if op == ">":
                return diff > 1e-12
            if op == ">=":
                return diff >= -1e-12

        if isinstance(l_norm, str) and isinstance(r_norm, str):
            a, b = l_norm.lower(), r_norm.lower()
            return {"=": a == b, "<>": a != b, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b}[op]

        eq = l_norm == r_norm
        if op == "=":
            return eq
        if op == "<>":
            return not eq
        # Excel 跨类型排序：数值 < 文本 < 布尔
        def _rank(x: Any) -> tuple[int, Any]:
            if x is None:
                return (0, 0)
            if isinstance(x, bool):
                return (3, int(x))
            if isinstance(x, (int, float)):
                return (1, float(x))
            return (2, str(x).lower())

        ra, rb = _rank(l_norm), _rank(r_norm)
        return {"<": ra < rb, "<=": ra <= rb, ">": ra > rb, ">=": ra >= rb}[op]

    def _iter_numbers_from_arg(self, val: Any, is_range: bool) -> list[float]:
        if isinstance(val, RangeValue):
            nums: list[float] = []
            for item in val.flat():
                if is_excel_error(item):
                    raise ExcelError(str(item))
                if isinstance(item, (int, float)) and not isinstance(item, bool):
                    nums.append(float(item))
            return nums
        if is_excel_error(val):
            raise ExcelError(str(val))
        if val is None:
            return [] if is_range else [0.0]
        return [coerce_to_number(val)]

    def _eval_call(
        self,
        fn: str,
        args: list[tuple[Any, ...]],
        sh: str,
        coord: str,
        env: dict[str, Any] | None,
    ) -> Any:
        while fn.startswith("_XLFN.") or fn.startswith("_XLWS."):
            fn = fn.split(".", 1)[1]
        ev = lambda idx: self._eval_node(args[idx], sh, coord, env)
        ev_s = lambda idx: self._scalar(ev(idx))

        # --- 1. 惰性分支控制函数 ---
        if fn == "IF":
            if len(args) < 2:
                raise ExcelError("#SYNTAX!")
            cond = coerce_to_bool(ev_s(0))
            if cond:
                return ev(1)
            return ev(2) if len(args) >= 3 else False

        if fn == "IFS":
            for i in range(0, len(args) - 1, 2):
                if coerce_to_bool(ev_s(i)):
                    return ev(i + 1)
            raise ExcelError("#N/A")

        if fn == "IFERROR":
            try:
                res = ev(0)
                if isinstance(res, RangeValue):
                    res = res.flat()[0] if res.flat() else None
                if is_excel_error(res):
                    return ev(1)
                return res
            except ExcelError:
                return ev(1)

        if fn == "IFNA":
            try:
                res = ev_s(0)
                return res
            except ExcelError as e:
                if e.code == "#N/A":
                    return ev(1)
                raise

        if fn == "CHOOSE":
            idx = int(math.trunc(coerce_to_number(ev_s(0))))
            if idx < 1 or idx >= len(args):
                raise ExcelError("#VALUE!")
            return ev(idx)

        if fn == "SWITCH":
            target = ev_s(0)
            i = 1
            while i + 1 < len(args):
                if self._compare_values(target, ev_s(i), "="):
                    return ev(i + 1)
                i += 2
            if i < len(args):
                return ev(i)
            raise ExcelError("#N/A")

        if fn == "LET":
            local_env = dict(env or {})
            for i in range(0, len(args) - 1, 2):
                name_node = args[i]
                if name_node[0] not in ("name", "ref"):
                    raise ExcelError("#SYNTAX!")
                local_env[str(name_node[1]).upper()] = self._eval_node(args[i + 1], sh, coord, local_env)
            return self._eval_node(args[-1], sh, coord, local_env)

        # --- 2. 逻辑函数 ---
        if fn in ("TRUE", "FALSE"):
            return fn == "TRUE"
        if fn == "NA":
            raise ExcelError("#N/A")
        if fn == "NOT":
            return not coerce_to_bool(ev_s(0))
        if fn in ("AND", "OR", "XOR"):
            bools: list[bool] = []
            for a in args:
                v = self._eval_node(a, sh, coord, env)
                if isinstance(v, RangeValue):
                    for cell in v.flat():
                        if is_excel_error(cell):
                            raise ExcelError(str(cell))
                        if isinstance(cell, bool):
                            bools.append(cell)
                        elif isinstance(cell, (int, float)):
                            bools.append(cell != 0)
                else:
                    if is_excel_error(v):
                        raise ExcelError(str(v))
                    if v is not None and v != "":
                        bools.append(coerce_to_bool(v))
            if not bools:
                raise ExcelError("#VALUE!")
            if fn == "AND":
                return all(bools)
            if fn == "OR":
                return any(bools)
            return sum(1 for b in bools if b) % 2 == 1

        # --- 3. 类型检测函数 ---
        if fn in ("ISERROR", "ISERR", "ISNA", "ISNUMBER", "ISBLANK", "ISTEXT", "ISLOGICAL"):
            try:
                raw = ev(0)
                if isinstance(raw, RangeValue):
                    raw = raw.flat()[0] if raw.flat() else None
            except ExcelError as e:
                raw = e.code
            if fn == "ISERROR":
                return is_excel_error(raw)
            if fn == "ISNA":
                return raw == "#N/A"
            if fn == "ISERR":
                return is_excel_error(raw) and raw != "#N/A"
            if fn == "ISBLANK":
                return raw is None
            if fn == "ISNUMBER":
                return isinstance(raw, (int, float)) and not isinstance(raw, bool)
            if fn == "ISTEXT":
                return isinstance(raw, str) and not is_excel_error(raw)
            if fn == "ISLOGICAL":
                return isinstance(raw, bool)

        # --- 4. 聚合与条件统计函数 ---
        if fn in ("SUM", "MIN", "MAX", "AVERAGE", "MEDIAN", "PRODUCT"):
            nums: list[float] = []
            for a in args:
                v = self._eval_node(a, sh, coord, env)
                nums.extend(self._iter_numbers_from_arg(v, isinstance(v, RangeValue)))
            if fn == "SUM":
                return float(sum(nums))
            if fn == "PRODUCT":
                p = 1.0
                for x in nums:
                    p *= x
                return p if nums else 0.0
            if not nums:
                return 0.0 if fn in ("MIN", "MAX") else (_ for _ in ()).throw(ExcelError("#DIV/0!"))
            if fn == "MIN":
                return min(nums)
            if fn == "MAX":
                return max(nums)
            if fn == "AVERAGE":
                return sum(nums) / len(nums)
            s_nums = sorted(nums)
            mid = len(s_nums) // 2
            return s_nums[mid] if len(s_nums) % 2 == 1 else (s_nums[mid - 1] + s_nums[mid]) / 2.0

        if fn in ("LARGE", "SMALL"):
            rv = ev(0)
            nums = self._iter_numbers_from_arg(rv, isinstance(rv, RangeValue))
            k = int(math.trunc(coerce_to_number(ev_s(1))))
            if k < 1 or k > len(nums):
                raise ExcelError("#NUM!")
            s_nums = sorted(nums, reverse=(fn == "LARGE"))
            return s_nums[k - 1]

        if fn in ("COUNT", "COUNTA", "COUNTBLANK"):
            cnt = 0
            for a in args:
                v = self._eval_node(a, sh, coord, env)
                items = v.flat() if isinstance(v, RangeValue) else [v]
                for it in items:
                    if fn == "COUNT":
                        if isinstance(it, (int, float)) and not isinstance(it, bool):
                            cnt += 1
                    elif fn == "COUNTA":
                        if it is not None and it != "":
                            cnt += 1
                    elif fn == "COUNTBLANK":
                        if it is None or it == "":
                            cnt += 1
            return float(cnt)

        if fn == "SUBTOTAL":
            f_code = int(math.trunc(coerce_to_number(ev_s(0)))) % 100
            mapping = {1: "AVERAGE", 2: "COUNT", 3: "COUNTA", 4: "MAX", 5: "MIN", 6: "PRODUCT", 7: "STDEV.S", 8: "STDEV.P", 9: "SUM", 10: "VAR.S", 11: "VAR.P"}
            sub_fn = mapping.get(f_code)
            if not sub_fn:
                raise ExcelError("#VALUE!")
            return self._eval_call(sub_fn, args[1:], sh, coord, env)

        if fn in ("STDEV", "STDEV.S", "STDEVA", "STDEV.P", "STDEVP", "VAR", "VAR.S", "VAR.P", "VARP", "GEOMEAN", "HARMEAN"):
            nums = []
            for a in args:
                v = self._eval_node(a, sh, coord, env)
                nums.extend(self._iter_numbers_from_arg(v, isinstance(v, RangeValue)))
            if fn in ("GEOMEAN", "HARMEAN"):
                if not nums or any(x <= 0.0 for x in nums):
                    raise ExcelError("#NUM!")
                if fn == "GEOMEAN":
                    return math.exp(sum(math.log(x) for x in nums) / len(nums))
                return len(nums) / sum(1.0 / x for x in nums)
            is_pop = fn in ("STDEV.P", "STDEVP", "VAR.P", "VARP")
            min_n = 1 if is_pop else 2
            if len(nums) < min_n:
                raise ExcelError("#DIV/0!")
            mean_v = sum(nums) / len(nums)
            denom = len(nums) if is_pop else (len(nums) - 1)
            var_v = sum((x - mean_v) ** 2 for x in nums) / denom
            return var_v if fn.startswith("VAR") else math.sqrt(var_v)

        if fn in ("PERCENTILE", "PERCENTILE.INC", "PERCENTILE.EXC", "QUARTILE", "QUARTILE.INC", "QUARTILE.EXC"):
            rv = ev(0)
            nums = sorted(self._iter_numbers_from_arg(rv, isinstance(rv, RangeValue)))
            arg1 = coerce_to_number(ev_s(1))
            excl = fn.endswith(".EXC")
            if fn.startswith("QUARTILE"):
                q = int(math.trunc(arg1))
                if excl and (q < 1 or q > 3):
                    raise ExcelError("#NUM!")
                if not excl and (q < 0 or q > 4):
                    raise ExcelError("#NUM!")
                p_val = q / 4.0
            else:
                p_val = arg1
            return _xl_percentile(nums, p_val, exclusive=excl)

        if fn in ("SLOPE", "INTERCEPT", "CORREL", "RSQ"):
            y_rv, x_rv = ev(0), ev(1)
            y_seq = y_rv.flat() if isinstance(y_rv, RangeValue) else [y_rv]
            x_seq = x_rv.flat() if isinstance(x_rv, RangeValue) else [x_rv]
            if len(y_seq) != len(x_seq):
                raise ExcelError("#N/A")
            pairs = [
                (float(xv), float(yv))
                for xv, yv in zip(x_seq, y_seq)
                if isinstance(xv, (int, float)) and not isinstance(xv, bool) and isinstance(yv, (int, float)) and not isinstance(yv, bool)
            ]
            if len(pairs) < 2:
                raise ExcelError("#DIV/0!")
            mx = sum(p[0] for p in pairs) / len(pairs)
            my = sum(p[1] for p in pairs) / len(pairs)
            sxx = sum((p[0] - mx) ** 2 for p in pairs)
            syy = sum((p[1] - my) ** 2 for p in pairs)
            sxy = sum((p[0] - mx) * (p[1] - my) for p in pairs)
            if sxx <= 1e-30:
                raise ExcelError("#DIV/0!")
            if fn == "SLOPE":
                return sxy / sxx
            if fn == "INTERCEPT":
                return my - (sxy / sxx) * mx
            if syy <= 1e-30:
                raise ExcelError("#DIV/0!")
            r_v = sxy / math.sqrt(sxx * syy)
            return r_v * r_v if fn == "RSQ" else r_v

        if fn == "SUMPRODUCT":
            arrays: list[list[float]] = []
            for a in args:
                v = self._eval_node(a, sh, coord, env)
                items = v.flat() if isinstance(v, RangeValue) else [v]
                arr: list[float] = []
                for it in items:
                    if is_excel_error(it):
                        raise ExcelError(str(it))
                    if isinstance(it, bool):
                        arr.append(0.0)
                    elif isinstance(it, (int, float)):
                        arr.append(float(it))
                    else:
                        arr.append(0.0)
                arrays.append(arr)
            if not arrays or len({len(a) for a in arrays}) > 1:
                raise ExcelError("#VALUE!")
            return float(sum(math.prod(col) for col in zip(*arrays)))

        if fn in ("SUMIF", "COUNTIF", "AVERAGEIF"):
            if len(args) < 2:
                raise ExcelError("#SYNTAX!")
            rng = ev(0)
            pred = _compile_criteria(ev_s(1))
            if fn == "COUNTIF":
                crit_cells = rng.flat() if isinstance(rng, RangeValue) else [rng]
                return float(sum(1 for c in crit_cells if pred(c)))
            matched_nums: list[float] = []
            has_val_arg = len(args) >= 3 and args[2] != ("lit", None)
            if has_val_arg:
                val_bounds = self._resolve_ref_bounds(args[2], sh, env)
                if val_bounds is not None:
                    val_sh, val_c_min, val_r_min, _, _ = val_bounds
                    rng_rows = rng.values if isinstance(rng, RangeValue) else [[rng]]
                    for dr, row_vals in enumerate(rng_rows):
                        for dc, c in enumerate(row_vals):
                            if pred(c):
                                vc = self._eval_single_coord(val_sh, val_c_min + dc, val_r_min + dr)
                                if is_excel_error(vc):
                                    raise ExcelError(str(vc))
                                if isinstance(vc, (int, float)) and not isinstance(vc, bool):
                                    matched_nums.append(float(vc))
                else:
                    crit_cells = rng.flat() if isinstance(rng, RangeValue) else [rng]
                    val_rng = ev(2)
                    val_cells = val_rng.flat() if isinstance(val_rng, RangeValue) else [val_rng]
                    for idx, c in enumerate(crit_cells):
                        if pred(c) and idx < len(val_cells):
                            vc = val_cells[idx]
                            if is_excel_error(vc):
                                raise ExcelError(str(vc))
                            if isinstance(vc, (int, float)) and not isinstance(vc, bool):
                                matched_nums.append(float(vc))
            else:
                crit_cells = rng.flat() if isinstance(rng, RangeValue) else [rng]
                for c in crit_cells:
                    if pred(c):
                        if is_excel_error(c):
                            raise ExcelError(str(c))
                        if isinstance(c, (int, float)) and not isinstance(c, bool):
                            matched_nums.append(float(c))
            if fn == "SUMIF":
                return float(sum(matched_nums))
            if not matched_nums:
                raise ExcelError("#DIV/0!")
            return sum(matched_nums) / len(matched_nums)

        if fn in ("SUMIFS", "COUNTIFS", "AVERAGEIFS", "MAXIFS", "MINIFS"):
            is_countifs = fn == "COUNTIFS"
            if is_countifs:
                if len(args) < 2 or len(args) % 2 != 0:
                    raise ExcelError("#SYNTAX!")
                pair_start = 0
            else:
                if len(args) < 3 or len(args) % 2 != 1:
                    raise ExcelError("#SYNTAX!")
                pair_start = 1

            def _prep_ifs_range(ast_node: tuple[Any, ...]) -> tuple[str, Any, int, int, int, int, int]:
                b = self._resolve_ref_bounds_with_raw(ast_node, sh, env)
                if b is not None:
                    b_sh, c1, r1, c2, r2, raw_r2 = b
                    return ("bounds", b_sh, c1, r1, r2 - r1 + 1, c2 - c1 + 1, raw_r2 - r1 + 1)
                rv = self._eval_node(ast_node, sh, coord, env)
                mat = rv.values if isinstance(rv, RangeValue) else [[rv]]
                rows_n = len(mat)
                cols_n = len(mat[0]) if mat else 0
                return ("mat", mat, 0, 0, rows_n, cols_n, rows_n)

            t_spec = None if is_countifs else _prep_ifs_range(args[0])
            crit_specs: list[tuple[tuple[str, Any, int, int, int, int, int], Callable[[Any], bool]]] = []
            for i in range(pair_start, len(args), 2):
                r_spec = _prep_ifs_range(args[i])
                pred = _compile_criteria(ev_s(i + 1))
                crit_specs.append((r_spec, pred))

            all_specs = [s for s, _ in crit_specs] if t_spec is None else [t_spec, *(s for s, _ in crit_specs)]
            cols_set = {s[5] for s in all_specs}
            if not all_specs or len(cols_set) != 1 or 0 in cols_set:
                raise ExcelError("#VALUE!")
            eff_cols = next(iter(cols_set))

            clamped_rows_set = {s[4] for s in all_specs}
            if len(clamped_rows_set) == 1:
                eff_rows = next(iter(clamped_rows_set))
            elif all(s[0] == "bounds" for s in all_specs) and len({s[6] for s in all_specs}) == 1:
                eff_rows = max(s[4] for s in all_specs)
            else:
                raise ExcelError("#VALUE!")
            if eff_rows <= 0:
                raise ExcelError("#VALUE!")

            if is_countifs:
                cnt_matched = 0
                for dr in range(eff_rows):
                    for dc in range(eff_cols):
                        ok = True
                        for r_spec, pred in crit_specs:
                            cv = (
                                self._eval_single_coord(r_spec[1], r_spec[2] + dc, r_spec[3] + dr)
                                if r_spec[0] == "bounds"
                                else r_spec[1][dr][dc]
                            )
                            if not pred(cv):
                                ok = False
                                break
                        if ok:
                            cnt_matched += 1
                return float(cnt_matched)

            assert t_spec is not None
            matched_nums = []
            for dr in range(eff_rows):
                for dc in range(eff_cols):
                    ok = True
                    for r_spec, pred in crit_specs:
                        cv = (
                            self._eval_single_coord(r_spec[1], r_spec[2] + dc, r_spec[3] + dr)
                            if r_spec[0] == "bounds"
                            else r_spec[1][dr][dc]
                        )
                        if not pred(cv):
                            ok = False
                            break
                    if ok:
                        tv = (
                            self._eval_single_coord(t_spec[1], t_spec[2] + dc, t_spec[3] + dr)
                            if t_spec[0] == "bounds"
                            else t_spec[1][dr][dc]
                        )
                        if is_excel_error(tv):
                            raise ExcelError(str(tv))
                        if isinstance(tv, (int, float)) and not isinstance(tv, bool):
                            matched_nums.append(float(tv))

            if fn == "SUMIFS":
                return float(sum(matched_nums))
            if fn == "MAXIFS":
                return max(matched_nums) if matched_nums else 0.0
            if fn == "MINIFS":
                return min(matched_nums) if matched_nums else 0.0
            if not matched_nums:
                raise ExcelError("#DIV/0!")
            return sum(matched_nums) / len(matched_nums)

        # --- 5. 舍入与数学函数 ---
        if fn in ("ROUND", "ROUNDUP", "ROUNDDOWN"):
            x = coerce_to_number(ev_s(0))
            d = int(math.trunc(coerce_to_number(ev_s(1)))) if len(args) >= 2 and args[1] != ("lit", None) else 0
            mode = {"ROUND": "half_up", "ROUNDUP": "up", "ROUNDDOWN": "down"}[fn]
            return excel_round(x, d, mode)
        if fn == "TRUNC":
            x = coerce_to_number(ev_s(0))
            d = int(math.trunc(coerce_to_number(ev_s(1)))) if len(args) >= 2 and args[1] != ("lit", None) else 0
            return excel_round(x, d, "down")
        if fn == "INT":
            return float(math.floor(coerce_to_number(ev_s(0)) + 1e-12))
        if fn == "ABS":
            return abs(coerce_to_number(ev_s(0)))
        if fn == "SIGN":
            x = coerce_to_number(ev_s(0))
            return 1.0 if x > 0 else (-1.0 if x < 0 else 0.0)
        if fn == "MOD":
            n_val = coerce_to_number(ev_s(0))
            d_val = coerce_to_number(ev_s(1))
            if abs(d_val) <= 1e-15:
                raise ExcelError("#DIV/0!")
            return n_val - d_val * math.floor(n_val / d_val)
        if fn == "QUOTIENT":
            n_val = coerce_to_number(ev_s(0))
            d_val = coerce_to_number(ev_s(1))
            if abs(d_val) <= 1e-15:
                raise ExcelError("#DIV/0!")
            return float(math.trunc(n_val / d_val))
        if fn in ("CEILING", "CEILING.MATH", "CEILING.PRECISE", "ISO.CEILING", "FLOOR", "FLOOR.MATH", "FLOOR.PRECISE", "MROUND"):
            x = coerce_to_number(ev_s(0))
            sig = coerce_to_number(ev_s(1)) if len(args) >= 2 and args[1] != ("lit", None) else 1.0
            if abs(sig) <= 1e-15:
                return 0.0
            if fn in ("CEILING.PRECISE", "ISO.CEILING", "FLOOR.PRECISE"):
                step = abs(sig)
                return (math.ceil(x / step - 1e-12) if "CEILING" in fn else math.floor(x / step + 1e-12)) * step
            if fn == "MROUND":
                if x * sig < 0:
                    raise ExcelError("#NUM!")
                return excel_round(x / sig, 0, "half_up") * sig
            if fn.startswith("CEILING"):
                return math.ceil(x / sig - 1e-12) * sig
            return math.floor(x / sig + 1e-12) * sig
        if fn == "POWER":
            return float(coerce_to_number(ev_s(0)) ** coerce_to_number(ev_s(1)))
        if fn == "SQRT":
            x = coerce_to_number(ev_s(0))
            if x < 0:
                raise ExcelError("#NUM!")
            return math.sqrt(x)
        if fn == "EXP":
            return math.exp(coerce_to_number(ev_s(0)))
        if fn == "LN":
            x = coerce_to_number(ev_s(0))
            if x <= 0:
                raise ExcelError("#NUM!")
            return math.log(x)
        if fn in ("LOG", "LOG10"):
            x = coerce_to_number(ev_s(0))
            base = 10.0 if fn == "LOG10" or len(args) < 2 else coerce_to_number(ev_s(1))
            if x <= 0 or base <= 0 or abs(base - 1.0) <= 1e-12:
                raise ExcelError("#NUM!")
            return math.log(x, base)
        if fn == "PI":
            return math.pi
        if fn == "N":
            v = ev_s(0)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                return float(v)
            if isinstance(v, bool):
                return 1.0 if v else 0.0
            return 0.0
        if fn == "VALUE":
            return coerce_to_number(ev_s(0), blank_as_zero=False)

        # --- 6. 全套无副作用日期函数（含 WEEKDAY / EDATE / EOMONTH / DATEDIF / WORKDAY） ---
        if fn == "DATE":
            y = int(math.trunc(coerce_to_number(ev_s(0))))
            m = int(math.trunc(coerce_to_number(ev_s(1))))
            d = int(math.trunc(coerce_to_number(ev_s(2))))
            if 0 <= y < 1900:
                y += 1900
            y_adj, m_zero = divmod(m - 1, 12)
            base_dt = _dt.date(y + y_adj, m_zero + 1, 1) + _dt.timedelta(days=d - 1)
            return float(date_to_excel_serial(base_dt))

        if fn == "DATEVALUE":
            dt = coerce_to_date(ev_s(0))
            return float(date_to_excel_serial(dt))

        if fn == "DAYS":
            end_s = coerce_to_serial(ev_s(0))
            start_s = coerce_to_serial(ev_s(1))
            return float(int(end_s) - int(start_s))

        if fn == "DAYS360":
            d1 = coerce_to_date(ev_s(0))
            d2 = coerce_to_date(ev_s(1))
            euro = coerce_to_bool(ev_s(2)) if len(args) >= 3 else False
            y1, m1, day1 = d1.year, d1.month, d1.day
            y2, m2, day2 = d2.year, d2.month, d2.day
            if euro:
                day1 = min(day1, 30)
                day2 = min(day2, 30)
            else:
                if day1 == 31 or (m1 == 2 and day1 == calendar.monthrange(y1, 2)[1]):
                    day1 = 30
                if day2 == 31 and day1 >= 30:
                    day2 = 30
            return float((y2 - y1) * 360 + (m2 - m1) * 30 + (day2 - day1))

        if fn == "DATEDIF":
            d1 = coerce_to_date(ev_s(0))
            d2 = coerce_to_date(ev_s(1))
            if d1 > d2:
                raise ExcelError("#NUM!")
            unit = str(ev_s(2) or "D").strip().upper()
            if unit == "D":
                return float((d2 - d1).days)
            months = (d2.year - d1.year) * 12 + (d2.month - d1.month) - (1 if d2.day < d1.day else 0)
            if unit == "M":
                return float(months)
            if unit == "Y":
                return float(months // 12)
            if unit == "YM":
                return float(months % 12)
            if unit == "MD":
                if d2.day >= d1.day:
                    return float(d2.day - d1.day)
                prev_m_year = d2.year if d2.month > 1 else d2.year - 1
                prev_m = d2.month - 1 if d2.month > 1 else 12
                prev_days = calendar.monthrange(prev_m_year, prev_m)[1]
                return float((_dt.date(d2.year, d2.month, d2.day) - _dt.date(prev_m_year, prev_m, min(d1.day, prev_days))).days)
            if unit == "YD":
                cand = _dt.date(d2.year, d1.month, min(d1.day, calendar.monthrange(d2.year, d1.month)[1]))
                if cand > d2:
                    cand = _dt.date(d2.year - 1, d1.month, min(d1.day, calendar.monthrange(d2.year - 1, d1.month)[1]))
                return float((d2 - cand).days)
            raise ExcelError("#NUM!")

        if fn == "YEARFRAC":
            d1 = coerce_to_date(ev_s(0))
            d2 = coerce_to_date(ev_s(1))
            if d1 > d2:
                d1, d2 = d2, d1
            basis = int(math.trunc(coerce_to_number(ev_s(2)))) if len(args) >= 3 else 0
            days = (d2 - d1).days
            if basis in (0, 4):
                d360 = self._eval_call("DAYS360", [args[0], args[1], ("lit", basis == 4)], sh, coord, env)
                return abs(float(d360)) / 360.0
            if basis == 2:
                return days / 360.0
            if basis == 3:
                return days / 365.0
            # basis == 1: actual/actual
            if d1.year == d2.year:
                denom = 366.0 if calendar.isleap(d1.year) else 365.0
                return days / denom
            years = range(d1.year, d2.year + 1)
            avg_denom = sum(366.0 if calendar.isleap(y) else 365.0 for y in years) / len(years)
            return days / avg_denom

        if fn in ("YEAR", "MONTH", "DAY"):
            dt = coerce_to_date(ev_s(0))
            return float({"YEAR": dt.year, "MONTH": dt.month, "DAY": dt.day}[fn])

        if fn == "WEEKDAY":
            dt = coerce_to_date(ev_s(0))
            rtype = int(math.trunc(coerce_to_number(ev_s(1)))) if len(args) >= 2 and args[1] != ("lit", None) else 1
            iso = dt.isoweekday()  # Mon=1 .. Sun=7
            if rtype == 1 or rtype == 17:
                return float((iso % 7) + 1)  # Sun=1, Mon=2 .. Sat=7
            if rtype == 2 or rtype == 11:
                return float(iso)  # Mon=1 .. Sun=7
            if rtype == 3:
                return float(iso - 1)  # Mon=0 .. Sun=6
            if 12 <= rtype <= 16:
                start_iso = rtype - 10  # 12->Tue(2) .. 16->Sat(6)
                return float(((iso - start_iso) % 7) + 1)
            raise ExcelError("#NUM!")

        if fn in ("ISOWEEKNUM", "WEEKNUM"):
            dt = coerce_to_date(ev_s(0))
            if fn == "ISOWEEKNUM":
                return float(dt.isocalendar()[1])
            rtype = int(math.trunc(coerce_to_number(ev_s(1)))) if len(args) >= 2 else 1
            if rtype == 21:
                return float(dt.isocalendar()[1])
            jan1 = _dt.date(dt.year, 1, 1)
            offset = (jan1.isoweekday() % 7) if rtype == 1 else (jan1.isoweekday() - 1)
            return float(((dt - jan1).days + offset) // 7 + 1)

        if fn in ("EDATE", "EOMONTH"):
            dt = coerce_to_date(ev_s(0))
            months = int(math.trunc(coerce_to_number(ev_s(1))))
            y_adj, m_zero = divmod((dt.month - 1) + months, 12)
            ny, nm = dt.year + y_adj, m_zero + 1
            last_day = calendar.monthrange(ny, nm)[1]
            res_dt = _dt.date(ny, nm, last_day if fn == "EOMONTH" else min(dt.day, last_day))
            return float(date_to_excel_serial(res_dt))

        if fn in ("WORKDAY", "WORKDAY.INTL"):
            cur = coerce_to_date(ev_s(0))
            days = int(math.trunc(coerce_to_number(ev_s(1))))
            weekend_set = {6, 7}  # Sat, Sun in isoweekday
            hol_arg_idx = 2
            if fn == "WORKDAY.INTL":
                hol_arg_idx = 3
                if len(args) >= 3 and args[2] != ("lit", None):
                    wk = ev_s(2)
                    if isinstance(wk, str) and len(wk) == 7 and set(wk) <= {"0", "1"}:
                        weekend_set = {i + 1 for i, ch in enumerate(wk) if ch == "1"}
                    else:
                        wk_code = int(math.trunc(coerce_to_number(wk)))
                        wk_map = {1: {6, 7}, 2: {7, 1}, 3: {1, 2}, 4: {2, 3}, 5: {3, 4}, 6: {4, 5}, 7: {5, 6}, 11: {7}, 12: {1}, 13: {2}, 14: {3}, 15: {4}, 16: {5}, 17: {6}}
                        weekend_set = wk_map.get(wk_code, {6, 7})
            holidays: set[_dt.date] = set()
            if len(args) > hol_arg_idx and args[hol_arg_idx] != ("lit", None):
                hv = ev(hol_arg_idx)
                for item in (hv.flat() if isinstance(hv, RangeValue) else [hv]):
                    if item is not None and item != "":
                        holidays.add(coerce_to_date(item))
            step = 1 if days >= 0 else -1
            rem = abs(days)
            while rem > 0:
                cur += _dt.timedelta(days=step)
                if cur.isoweekday() not in weekend_set and cur not in holidays:
                    rem -= 1
            return float(date_to_excel_serial(cur))

        if fn in ("NETWORKDAYS", "NETWORKDAYS.INTL"):
            d1 = coerce_to_date(ev_s(0))
            d2 = coerce_to_date(ev_s(1))
            weekend_set = {6, 7}
            hol_idx = 2
            if fn == "NETWORKDAYS.INTL":
                hol_idx = 3
                if len(args) >= 3 and args[2] != ("lit", None):
                    wk = ev_s(2)
                    if isinstance(wk, str) and len(wk) == 7 and set(wk) <= {"0", "1"}:
                        weekend_set = {i + 1 for i, ch in enumerate(wk) if ch == "1"}
            holidays = set()
            if len(args) > hol_idx and args[hol_idx] != ("lit", None):
                hv = ev(hol_idx)
                for item in (hv.flat() if isinstance(hv, RangeValue) else [hv]):
                    if item is not None and item != "":
                        holidays.add(coerce_to_date(item))
            sign = 1 if d2 >= d1 else -1
            lo, hi = (d1, d2) if d2 >= d1 else (d2, d1)
            cnt = 0
            cur = lo
            while cur <= hi:
                if cur.isoweekday() not in weekend_set and cur not in holidays:
                    cnt += 1
                cur += _dt.timedelta(days=1)
            return float(sign * cnt)

        # --- 7. 查找与引用函数 ---
        if fn in ("ROW", "COLUMN"):
            if not args:
                c_idx, r_idx, _, _ = split_cell_coord(coord)
                return float(r_idx if fn == "ROW" else c_idx)
            rv = ev(0)
            if isinstance(rv, RangeValue):
                return float(rv.r1 if fn == "ROW" else rv.c1)
            raise ExcelError("#VALUE!")

        if fn in ("ROWS", "COLUMNS"):
            rv = ev(0)
            if isinstance(rv, RangeValue):
                return float((rv.r2 - rv.r1 + 1) if fn == "ROWS" else (rv.c2 - rv.c1 + 1))
            return 1.0

        if fn == "INDEX":
            if not args:
                raise ExcelError("#SYNTAX!")
            r_num = int(math.trunc(coerce_to_number(ev_s(1)))) if len(args) >= 2 and args[1] != ("lit", None) else 1
            c_num = int(math.trunc(coerce_to_number(ev_s(2)))) if len(args) >= 3 and args[2] != ("lit", None) else 1
            if r_num < 0 or c_num < 0:
                raise ExcelError("#VALUE!")
            t_bounds = self._resolve_ref_bounds(args[0], sh, env)
            if t_bounds is not None and r_num >= 1 and c_num >= 1:
                t_sh, c_min, r_min, c_max, r_max = t_bounds
                rows_cnt = r_max - r_min + 1
                cols_cnt = c_max - c_min + 1
                if rows_cnt == 1 and len(args) == 2 and r_num > 1:
                    if r_num > cols_cnt:
                        raise ExcelError("#REF!")
                    return self._eval_single_coord(t_sh, c_min + r_num - 1, r_min)
                if r_num > rows_cnt or c_num > cols_cnt:
                    raise ExcelError("#REF!")
                return self._eval_single_coord(t_sh, c_min + c_num - 1, r_min + r_num - 1)
            arr = ev(0)
            if not isinstance(arr, RangeValue):
                if r_num in (0, 1) and c_num in (0, 1):
                    return arr
                raise ExcelError("#REF!")
            rows_cnt, cols_cnt = len(arr.values), len(arr.values[0]) if arr.values else 0
            if rows_cnt == 1 and len(args) == 2 and r_num > 1 and cols_cnt >= r_num:
                return arr.values[0][r_num - 1]
            r_idx = max(0, r_num - 1)
            c_idx = max(0, c_num - 1)
            if r_idx >= rows_cnt or c_idx >= cols_cnt:
                raise ExcelError("#REF!")
            return arr.values[r_idx][c_idx]

        if fn == "LOOKUP":
            if len(args) < 2:
                raise ExcelError("#SYNTAX!")
            lookup = ev_s(0)
            if lookup is None:
                lookup = 0.0

            def _lookup_le(item: Any) -> bool:
                if item is None or is_excel_error(item):
                    return False
                if isinstance(lookup, bool):
                    return isinstance(item, bool) and item <= lookup
                if isinstance(lookup, (int, float)) and not isinstance(lookup, bool):
                    if isinstance(item, (int, float)) and not isinstance(item, bool):
                        return self._compare_values(item, lookup, "<=")
                    if isinstance(item, str) and try_parse_date_text(item) is not None:
                        return self._compare_values(item, lookup, "<=")
                    return False
                if isinstance(lookup, str):
                    if isinstance(item, str):
                        return self._compare_values(item, lookup, "<=")
                    if isinstance(item, (int, float)) and not isinstance(item, bool) and try_parse_date_text(lookup) is not None:
                        return self._compare_values(item, lookup, "<=")
                    return False
                return False

            if len(args) >= 3 and args[2] != ("lit", None):
                l_arr = ev(1)
                l_seq = l_arr.flat() if isinstance(l_arr, RangeValue) else [l_arr]
                best_idx: int | None = None
                for idx, item in enumerate(l_seq):
                    if _lookup_le(item):
                        best_idx = idx
                if best_idx is None:
                    raise ExcelError("#N/A")
                r_bounds = self._resolve_ref_bounds(args[2], sh, env)
                if r_bounds is not None:
                    r_sh, rc_min, rr_min, rc_max, rr_max = r_bounds
                    if rc_min == rc_max and rr_min == rr_max:
                        if best_idx != 0:
                            raise ExcelError("#N/A")
                        res = self._eval_single_coord(r_sh, rc_min, rr_min)
                    elif rc_min == rc_max:
                        if rr_min + best_idx > rr_max:
                            raise ExcelError("#N/A")
                        res = self._eval_single_coord(r_sh, rc_min, rr_min + best_idx)
                    elif rr_min == rr_max:
                        if rc_min + best_idx > rc_max:
                            raise ExcelError("#N/A")
                        res = self._eval_single_coord(r_sh, rc_min + best_idx, rr_min)
                    else:
                        r_arr = ev(2)
                        r_seq = r_arr.flat() if isinstance(r_arr, RangeValue) else [r_arr]
                        if best_idx >= len(r_seq):
                            raise ExcelError("#N/A")
                        res = r_seq[best_idx]
                else:
                    r_arr = ev(2)
                    r_seq = r_arr.flat() if isinstance(r_arr, RangeValue) else [r_arr]
                    if best_idx >= len(r_seq):
                        raise ExcelError("#N/A")
                    res = r_seq[best_idx]
                if is_excel_error(res):
                    raise ExcelError(str(res))
                return res

            a_bounds = self._resolve_ref_bounds(args[1], sh, env)
            if a_bounds is not None:
                a_sh, ac_min, ar_min, ac_max, ar_max = a_bounds
                rows_cnt = ar_max - ar_min + 1
                cols_cnt = ac_max - ac_min + 1
                if rows_cnt == 0 or cols_cnt == 0:
                    raise ExcelError("#N/A")
                if cols_cnt > rows_cnt:
                    l_seq = [self._eval_single_coord(a_sh, ac_min + dc, ar_min) for dc in range(cols_cnt)]
                    best_idx = None
                    for idx, item in enumerate(l_seq):
                        if _lookup_le(item):
                            best_idx = idx
                    if best_idx is None:
                        raise ExcelError("#N/A")
                    res = self._eval_single_coord(a_sh, ac_min + best_idx, ar_max)
                else:
                    l_seq = [self._eval_single_coord(a_sh, ac_min, ar_min + dr) for dr in range(rows_cnt)]
                    best_idx = None
                    for idx, item in enumerate(l_seq):
                        if _lookup_le(item):
                            best_idx = idx
                    if best_idx is None:
                        raise ExcelError("#N/A")
                    res = self._eval_single_coord(a_sh, ac_max, ar_min + best_idx)
                if is_excel_error(res):
                    raise ExcelError(str(res))
                return res

            arr = ev(1)
            if not isinstance(arr, RangeValue):
                if _lookup_le(arr):
                    if is_excel_error(arr):
                        raise ExcelError(str(arr))
                    return arr
                raise ExcelError("#N/A")
            rows_cnt = len(arr.values)
            cols_cnt = len(arr.values[0]) if rows_cnt else 0
            if rows_cnt == 0 or cols_cnt == 0:
                raise ExcelError("#N/A")
            if cols_cnt > rows_cnt:
                l_seq = arr.values[0]
                r_seq = arr.values[-1]
            else:
                l_seq = [r[0] for r in arr.values]
                r_seq = [r[-1] for r in arr.values]
            best_idx = None
            for idx, item in enumerate(l_seq):
                if _lookup_le(item):
                    best_idx = idx
            if best_idx is None:
                raise ExcelError("#N/A")
            res = r_seq[best_idx]
            if is_excel_error(res):
                raise ExcelError(str(res))
            return res

        if fn == "MATCH":
            lookup = ev_s(0)
            arr = ev(1)
            m_type = int(math.trunc(coerce_to_number(ev_s(2)))) if len(args) >= 3 and args[2] != ("lit", None) else 1
            seq = arr.flat() if isinstance(arr, RangeValue) else [arr]
            if m_type == 0:
                for idx, item in enumerate(seq, start=1):
                    if _match_criteria(item, lookup) or self._compare_values(item, lookup, "="):
                        return float(idx)
                raise ExcelError("#N/A")
            best_idx: int | None = None
            for idx, item in enumerate(seq, start=1):
                if item is None or is_excel_error(item):
                    continue
                if m_type == 1 and self._compare_values(item, lookup, "<="):
                    best_idx = idx
                elif m_type == -1 and self._compare_values(item, lookup, ">="):
                    best_idx = idx
            if best_idx is None:
                raise ExcelError("#N/A")
            return float(best_idx)

        if fn in ("VLOOKUP", "HLOOKUP"):
            lookup = ev_s(0)
            tbl = ev(1)
            if not isinstance(tbl, RangeValue):
                raise ExcelError("#N/A")
            idx_num = int(math.trunc(coerce_to_number(ev_s(2))))
            approx = coerce_to_bool(ev_s(3)) if len(args) >= 4 and args[3] != ("lit", None) else True
            if fn == "VLOOKUP":
                if idx_num < 1 or idx_num > len(tbl.values[0]):
                    raise ExcelError("#REF!")
                best_r: int | None = None
                for r_i, row in enumerate(tbl.values):
                    key_cell = row[0]
                    if not approx:
                        if _match_criteria(key_cell, lookup) or self._compare_values(key_cell, lookup, "="):
                            return row[idx_num - 1]
                    elif key_cell is not None and not is_excel_error(key_cell) and self._compare_values(key_cell, lookup, "<="):
                        best_r = r_i
                if approx and best_r is not None:
                    return tbl.values[best_r][idx_num - 1]
                raise ExcelError("#N/A")
            else:
                if idx_num < 1 or idx_num > len(tbl.values):
                    raise ExcelError("#REF!")
                best_c: int | None = None
                for c_i, key_cell in enumerate(tbl.values[0]):
                    if not approx:
                        if _match_criteria(key_cell, lookup) or self._compare_values(key_cell, lookup, "="):
                            return tbl.values[idx_num - 1][c_i]
                    elif key_cell is not None and not is_excel_error(key_cell) and self._compare_values(key_cell, lookup, "<="):
                        best_c = c_i
                if approx and best_c is not None:
                    return tbl.values[idx_num - 1][best_c]
                raise ExcelError("#N/A")

        if fn == "XLOOKUP":
            lookup = ev_s(0)
            l_arr = ev(1)
            r_arr = ev(2)
            l_seq = l_arr.flat() if isinstance(l_arr, RangeValue) else [l_arr]
            r_seq = r_arr.flat() if isinstance(r_arr, RangeValue) else [r_arr]
            for idx, item in enumerate(l_seq):
                if self._compare_values(item, lookup, "=") and idx < len(r_seq):
                    return r_seq[idx]
            if len(args) >= 4 and args[3] != ("lit", None):
                return ev(3)
            raise ExcelError("#N/A")

        # --- 8. 常用文本函数 ---
        if fn in ("TRIM", "UPPER", "LOWER", "LEN", "LEFT", "RIGHT", "MID", "SUBSTITUTE", "EXACT", "CONCAT", "CONCATENATE", "TEXTJOIN", "TEXT"):
            if fn in ("CONCAT", "CONCATENATE"):
                parts: list[str] = []
                for a in args:
                    v = self._eval_node(a, sh, coord, env)
                    for it in (v.flat() if isinstance(v, RangeValue) else [v]):
                        if it is not None:
                            parts.append(str(int(it)) if isinstance(it, float) and it.is_integer() else str(it))
                return "".join(parts)
            if fn == "TEXTJOIN":
                delim = str(ev_s(0) or "")
                ignore_empty = coerce_to_bool(ev_s(1))
                parts = []
                for a in args[2:]:
                    v = self._eval_node(a, sh, coord, env)
                    for it in (v.flat() if isinstance(v, RangeValue) else [v]):
                        s_it = "" if it is None else (str(int(it)) if isinstance(it, float) and it.is_integer() else str(it))
                        if ignore_empty and s_it == "":
                            continue
                        parts.append(s_it)
                return delim.join(parts)
            if fn == "TEXT":
                val = ev_s(0)
                fmt = str(ev_s(1) or "")
                if any(tok in fmt.lower() for tok in ("yyyy", "mm-dd", "yyyy/mm")):
                    dt = coerce_to_date(val)
                    return dt.isoformat()
                m_dec = re.search(r"\.(0+)", fmt)
                if m_dec:
                    n_dec = len(m_dec.group(1))
                    return f"{excel_round(coerce_to_number(val), n_dec):.0{n_dec}f}"
                return str(val if val is not None else "")
            s0 = str(ev_s(0) or "")
            if fn == "TRIM":
                return re.sub(r"\s+", " ", s0).strip()
            if fn == "UPPER":
                return s0.upper()
            if fn == "LOWER":
                return s0.lower()
            if fn == "LEN":
                return float(len(s0))
            if fn == "LEFT":
                k = int(math.trunc(coerce_to_number(ev_s(1)))) if len(args) >= 2 else 1
                return s0[: max(0, k)]
            if fn == "RIGHT":
                k = int(math.trunc(coerce_to_number(ev_s(1)))) if len(args) >= 2 else 1
                return "" if k <= 0 else s0[-k:]
            if fn == "MID":
                st = max(1, int(math.trunc(coerce_to_number(ev_s(1)))))
                ln = max(0, int(math.trunc(coerce_to_number(ev_s(2)))))
                return s0[st - 1 : st - 1 + ln]
            if fn == "SUBSTITUTE":
                old_s = str(ev_s(1) or "")
                new_s = str(ev_s(2) or "")
                if not old_s:
                    return s0
                if len(args) >= 4:
                    nth = int(math.trunc(coerce_to_number(ev_s(3))))
                    if nth < 1:
                        raise ExcelError("#VALUE!")
                    matches = list(re.finditer(re.escape(old_s), s0))
                    if nth <= len(matches):
                        m_hit = matches[nth - 1]
                        return s0[: m_hit.start()] + new_s + s0[m_hit.end() :]
                    return s0
                return s0.replace(old_s, new_s)
            if fn == "EXACT":
                return s0 == str(ev_s(1) or "")

        if fn in ("SINH", "COSH", "TANH", "ASINH", "ACOSH", "ATANH"):
            xv = coerce_to_number(ev_s(0))
            if fn == "SINH":
                return math.sinh(xv)
            if fn == "COSH":
                return math.cosh(xv)
            if fn == "TANH":
                return math.tanh(xv)
            if fn == "ASINH":
                return math.asinh(xv)
            if fn == "ACOSH":
                if xv < 1.0:
                    raise ExcelError("#NUM!")
                return math.acosh(xv)
            if xv <= -1.0 or xv >= 1.0:
                raise ExcelError("#NUM!")
            return math.atanh(xv)

        if fn in (
            "NORM.S.DIST", "NORMSDIST", "NORM.DIST", "NORMDIST",
            "NORM.S.INV", "NORMSINV", "NORM.INV", "NORMINV",
            "T.DIST.2T", "TDIST", "T.DIST", "T.DIST.RT",
            "T.INV.2T", "TINV", "T.INV",
        ):
            if fn in ("NORM.S.DIST", "NORMSDIST"):
                zv = coerce_to_number(ev_s(0))
                cum = True if fn == "NORMSDIST" or len(args) < 2 else coerce_to_bool(ev_s(1))
                return _STD_NORMAL.cdf(zv) if cum else _STD_NORMAL.pdf(zv)
            if fn in ("NORM.DIST", "NORMDIST"):
                xv = coerce_to_number(ev_s(0))
                mu = coerce_to_number(ev_s(1))
                sd = coerce_to_number(ev_s(2))
                if sd <= 0.0:
                    raise ExcelError("#NUM!")
                cum = True if len(args) < 4 else coerce_to_bool(ev_s(3))
                zv = (xv - mu) / sd
                return _STD_NORMAL.cdf(zv) if cum else _STD_NORMAL.pdf(zv) / sd
            if fn in ("NORM.S.INV", "NORMSINV"):
                pv = coerce_to_number(ev_s(0))
                if pv <= 0.0 or pv >= 1.0:
                    raise ExcelError("#NUM!")
                return _STD_NORMAL.inv_cdf(pv)
            if fn in ("NORM.INV", "NORMINV"):
                pv = coerce_to_number(ev_s(0))
                mu = coerce_to_number(ev_s(1))
                sd = coerce_to_number(ev_s(2))
                if pv <= 0.0 or pv >= 1.0 or sd <= 0.0:
                    raise ExcelError("#NUM!")
                return mu + sd * _STD_NORMAL.inv_cdf(pv)
            if fn in ("T.DIST.2T", "TDIST"):
                xv = coerce_to_number(ev_s(0))
                dfv = math.trunc(coerce_to_number(ev_s(1)))
                p2 = _xl_t_dist_2t(xv, float(dfv))
                if fn == "TDIST" and len(args) >= 3 and int(math.trunc(coerce_to_number(ev_s(2)))) == 1:
                    return 0.5 * p2
                return p2
            if fn == "T.DIST":
                xv = coerce_to_number(ev_s(0))
                dfv = math.trunc(coerce_to_number(ev_s(1)))
                if dfv < 1:
                    raise ExcelError("#NUM!")
                cum = True if len(args) < 3 else coerce_to_bool(ev_s(2))
                if not cum:
                    return math.exp(math.lgamma(0.5 * (dfv + 1.0)) - math.lgamma(0.5 * dfv)) / math.sqrt(dfv * math.pi) * ((1.0 + (xv * xv) / dfv) ** (-0.5 * (dfv + 1.0)))
                p2 = _xl_t_dist_2t(abs(xv), float(dfv))
                return 0.5 * p2 if xv < 0.0 else 1.0 - 0.5 * p2
            if fn == "T.DIST.RT":
                xv = coerce_to_number(ev_s(0))
                dfv = math.trunc(coerce_to_number(ev_s(1)))
                if dfv < 1:
                    raise ExcelError("#NUM!")
                p2 = _xl_t_dist_2t(abs(xv), float(dfv))
                return 0.5 * p2 if xv >= 0.0 else 1.0 - 0.5 * p2
            if fn == "T.INV":
                pv = coerce_to_number(ev_s(0))
                dfv = math.trunc(coerce_to_number(ev_s(1)))
                if pv <= 0.0 or pv >= 1.0 or dfv < 1:
                    raise ExcelError("#NUM!")
                if abs(pv - 0.5) <= 1e-15:
                    return 0.0
                return -_xl_t_inv_2t(2.0 * pv, float(dfv)) if pv < 0.5 else _xl_t_inv_2t(2.0 * (1.0 - pv), float(dfv))
            pv = coerce_to_number(ev_s(0))
            dfv = math.trunc(coerce_to_number(ev_s(1)))
            return _xl_t_inv_2t(pv, float(dfv))

        raise ExcelError(f"#FUNC:{fn}", f"Unsupported function: {fn}")

    # -----------------------------------------------------------------------
    # 高阶核验助手：不锁行号的主键检索 + 安全微扰动 probe()
    # -----------------------------------------------------------------------

    def find_row_metric(
        self,
        keys: str | Sequence[str],
        sheet: str | None = None,
        prefer_formula: bool = False,
    ) -> tuple[str, str, Any, str | None] | None:
        """
        按行首/标签格模糊匹配业务终点指标键（自动兼容别名、忽略（元）单位后缀、不锁行号），
        返回 (sheet_name, value_coord, evaluated_value, formula_or_none)。
        """
        aliases = [keys] if isinstance(keys, str) else list(keys)
        norm_targets = {_norm_label(_strip_unit_paren(a)) for a in aliases if str(a).strip()}
        raw_targets = {_norm_label(a) for a in aliases if str(a).strip()}
        search_sheets = [self.resolve_sheet_name(sheet)] if sheet else list(self.sheet_order)

        best_fallback: tuple[str, str, Any, str | None] | None = None

        for sh in search_sheets:
            sh_model = self.sheets[sh]
            # 按行聚合
            rows_map: dict[int, list[tuple[int, str, CellData]]] = {}
            for coord, cd in sh_model.cells.items():
                c_i, r_i, _, _ = split_cell_coord(coord)
                rows_map.setdefault(r_i, []).append((c_i, coord, cd))

            for r_i in sorted(rows_map):
                row_cells = sorted(rows_map[r_i], key=lambda x: x[0])
                hit_col_idx: int | None = None
                for pos, (c_i, coord, cd) in enumerate(row_cells[:4]):
                    val = self.evaluate_cell(sh, coord)
                    if not isinstance(val, str) or is_excel_error(val):
                        continue
                    nl = _norm_label(val)
                    nl_clean = _norm_label(_strip_unit_paren(val))
                    if nl in raw_targets or nl_clean in norm_targets:
                        hit_col_idx = c_i
                        break
                if hit_col_idx is None:
                    continue

                # 从匹配标签格右侧找第一个数值（或公式数值）单元格
                for c_i, coord, cd in row_cells:
                    if c_i <= hit_col_idx:
                        continue
                    ev_val = self.evaluate_cell(sh, coord)
                    f_str = self.get_formula(sh, coord)
                    if isinstance(ev_val, (int, float)) and not isinstance(ev_val, bool):
                        cand = (sh, coord, float(ev_val), f_str)
                        if not prefer_formula or f_str is not None:
                            return cand
                        if best_fallback is None:
                            best_fallback = cand
                    elif isinstance(ev_val, str) and not is_excel_error(ev_val):
                        try:
                            num = coerce_to_number(ev_val, blank_as_zero=False)
                            cand = (sh, coord, num, f_str)
                            if not prefer_formula or f_str is not None:
                                return cand
                            if best_fallback is None:
                                best_fallback = cand
                        except ExcelError:
                            continue
        return best_fallback

    def find_metric_by_column_role(
        self,
        keys: str | Sequence[str],
        sheet: str | None = None,
        target_col_aliases: Sequence[str] = (),
        exclude_col_aliases: Sequence[str] = (),
        prefer_formula: bool = False,
        *,
        header_row: int = 1,
    ) -> tuple[str, str, Any, str | None] | None:
        """按显式表头和行键取唯一数值；保留入口名，不推断列的业务含义。

        调用方须提供完整表头名称和表头行。缺失、重复或歧义返回 None。
        文本内容的正确性由调用方之外的专业审查处理。
        """
        aliases = [keys] if isinstance(keys, str) else list(keys)
        row_keys = {str(value).strip() for value in aliases}
        targets = {str(value).strip() for value in target_col_aliases}
        excluded = {str(value).strip() for value in exclude_col_aliases}
        if not targets or header_row < 1:
            return None
        matches: list[tuple[str, str, Any, str | None]] = []
        search_sheets = [self.resolve_sheet_name(sheet)] if sheet else self.sheet_order
        for sh in search_sheets:
            rows: dict[int, list[tuple[int, str]]] = {}
            for coord in self.sheets[sh].cells:
                col, row, _, _ = split_cell_coord(coord)
                rows.setdefault(row, []).append((col, coord))
            target_cols = [
                col for col, coord in rows.get(header_row, [])
                if str(self.evaluate_cell(sh, coord)).strip() in targets - excluded
            ]
            if len(target_cols) != 1:
                continue
            for row, cells in rows.items():
                if row <= header_row:
                    continue
                key_hits = [
                    coord for col, coord in cells if col != target_cols[0]
                    and str(self.evaluate_cell(sh, coord)).strip() in row_keys
                ]
                if len(key_hits) != 1:
                    continue
                for col, coord in cells:
                    if col != target_cols[0]:
                        continue
                    value = self.evaluate_cell(sh, coord)
                    formula = self.get_formula(sh, coord)
                    if isinstance(value, bool) or is_excel_error(value):
                        continue
                    try:
                        number = coerce_to_number(value, blank_as_zero=False)
                    except ExcelError:
                        continue
                    if prefer_formula and formula is None:
                        continue
                    matches.append((sh, coord, number, formula))
        return matches[0] if len(matches) == 1 else None

    def clone_with_overrides(
        self,
        overrides: Mapping[tuple[str | None, str] | str, Any],
    ) -> "ExcelEvaluator":
        """在内存中克隆工作簿并注入参数微扰动，返回重算后的新 ExcelEvaluator（毫秒级，零磁盘污染）。"""
        cloned = object.__new__(ExcelEvaluator)
        cloned.path = self.path
        cloned.sheets = dict(self.sheets)
        cloned.sheet_order = list(self.sheet_order)
        cloned.defined_names = dict(self.defined_names)
        cloned._ast_cache = self._ast_cache
        cloned._eval_cache = {}
        cloned._range_cache = {}
        cloned._evaluating = set()
        cloned._date_xf_indices = set(self._date_xf_indices)
        mutated_sheets: set[str] = set()

        def _ensure_mutable_sheet(sh_key: str) -> SheetModel:
            if sh_key not in mutated_sheets:
                orig = cloned.sheets[sh_key]
                cloned.sheets[sh_key] = SheetModel(
                    name=orig.name,
                    cells=dict(orig.cells),
                    max_row=orig.max_row,
                    max_col=orig.max_col,
                )
                mutated_sheets.add(sh_key)
            return cloned.sheets[sh_key]

        for target, new_val in overrides.items():
            if isinstance(target, tuple):
                sh_name, cell_or_key = target
            elif "!" in target:
                sh_raw, cell_or_key = target.rsplit("!", 1)
                sh_name = sh_raw
            else:
                sh_name, cell_or_key = None, target

            if _CELL_RE.match(cell_or_key.strip()):
                sh_resolved = cloned.resolve_sheet_name(sh_name)
                norm_c = normalize_coord(cell_or_key)
                _ensure_mutable_sheet(sh_resolved).cells[norm_c] = CellData(
                    coord=norm_c,
                    value=new_val,
                    formula=None,
                    data_type="b" if isinstance(new_val, bool) else ("n" if isinstance(new_val, (int, float)) else "s"),
                )
            else:
                hit = self.find_row_metric(cell_or_key, sheet=sh_name)
                if hit is None:
                    raise KeyError(f"Override target metric key not found: {target!r}")
                sh_hit, c_hit, _, _ = hit
                _ensure_mutable_sheet(sh_hit).cells[c_hit] = CellData(
                    coord=c_hit,
                    value=new_val,
                    formula=None,
                    data_type="b" if isinstance(new_val, bool) else ("n" if isinstance(new_val, (int, float)) else "s"),
                )
        return cloned

    def probe(
        self,
        sheet: str | None,
        cell_or_key: str | Sequence[str],
        overrides: Mapping[tuple[str | None, str] | str, Any],
        engine: str = "python",
    ) -> tuple[float, float, float]:
        """
        对指定目标（精确单元格坐标如 "B12" 或终点指标键名如 "目标汇总指标"）执行输入微扰动联动断言：
        返回 (base_value, perturbed_value, delta = perturbed_value - base_value)。
        若 engine="auto" 且宿主机安装 LibreOffice 且使用精确坐标，支持 soffice 外部验证；默认纯 Python 内存重算确定性零延迟。
        """
        if isinstance(cell_or_key, str) and _CELL_RE.match(cell_or_key.strip()):
            target_sh = self.resolve_sheet_name(sheet)
            target_coord = normalize_coord(cell_or_key)
            base_raw = self.evaluate_cell(target_sh, target_coord)
        else:
            hit = self.find_row_metric(cell_or_key, sheet=sheet, prefer_formula=True)
            if hit is None:
                raise KeyError(f"Probe target metric not found: {cell_or_key!r}")
            target_sh, target_coord, base_raw, _ = hit

        base_num = coerce_to_number(base_raw, blank_as_zero=False)

        if engine == "soffice":
            soffice_bin = shutil.which("soffice") or shutil.which("libreoffice")
            if soffice_bin:
                try:
                    perturbed_num = self._probe_via_soffice(soffice_bin, target_sh, target_coord, overrides)
                    return base_num, perturbed_num, perturbed_num - base_num
                except ImportError:
                    pass

        perturbed_wb = self.clone_with_overrides(overrides)
        pert_raw = perturbed_wb.evaluate_cell(target_sh, target_coord)
        pert_num = coerce_to_number(pert_raw, blank_as_zero=False)
        return base_num, pert_num, pert_num - base_num

    def _probe_via_soffice(
        self,
        soffice_bin: str,
        target_sh: str,
        target_coord: str,
        overrides: Mapping[tuple[str | None, str] | str, Any],
    ) -> float:
        import openpyxl  # type: ignore

        with tempfile.TemporaryDirectory(prefix="ale-soffice-") as td:
            src_copy = Path(td) / "work.xlsx"
            wb = openpyxl.load_workbook(self.path, data_only=False)
            for target, new_val in overrides.items():
                if isinstance(target, tuple):
                    sh_n, ck = target
                elif "!" in target:
                    sh_n, ck = target.rsplit("!", 1)
                else:
                    sh_n, ck = None, target
                if _CELL_RE.match(ck.strip()):
                    sh_res = self.resolve_sheet_name(sh_n)
                    c_res = normalize_coord(ck)
                else:
                    hit = self.find_row_metric(ck, sheet=sh_n)
                    if hit is None:
                        raise KeyError(f"Override target not found: {target!r}")
                    sh_res, c_res, _, _ = hit
                wb[sh_res][c_res].value = new_val
            wb.save(src_copy)
            out_dir = Path(td) / "recalc"
            out_dir.mkdir(parents=True, exist_ok=True)
            lo_prof = (Path(td) / "lo_profile").as_posix()
            subprocess.run(
                [
                    soffice_bin,
                    f"-env:UserInstallation=file://{lo_prof}",
                    "--headless",
                    "--convert-to",
                    "xlsx",
                    "--outdir",
                    str(out_dir),
                    str(src_copy),
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=30,
            )
            recalc_wb = ExcelEvaluator(out_dir / "work.xlsx")
            cached = recalc_wb.get_cached_value(target_sh, target_coord)
            if cached is not None and not is_excel_error(cached):
                return coerce_to_number(cached, blank_as_zero=False)
            return coerce_to_number(recalc_wb.evaluate_cell(target_sh, target_coord), blank_as_zero=False)

    def collect_formula_errors(self) -> list[dict[str, str]]:
        errors: list[dict[str, str]] = []
        for sh in self.sheet_order:
            for coord, cd in self.sheets[sh].cells.items():
                val = self.evaluate_cell(sh, coord)
                if is_excel_error(val):
                    errors.append(
                        {
                            "sheet": sh,
                            "cell": coord,
                            "error": str(val),
                            "formula": self.get_formula(sh, coord) or "",
                        }
                    )
        return errors


# ---------------------------------------------------------------------------
# DocxExtractor：兼容任意多列表格（3+ 列备注/来源/单位零误杀）与归一化枚举提取
# ---------------------------------------------------------------------------

_NS_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_CELL_UNIT_OPT_RE = rf"(?:万元|元|%|％|{_SCI_UNIT_EXPR_RE})?"
_NUM_IN_CELL_RE = re.compile(
    rf"(?<![A-Za-z0-9_])([+-]?\d{{1,3}}(?:,\d{{3}})+(?:\.\d+)?|[+-]?\d+(?:\.\d+)?)\s*({_CELL_UNIT_OPT_RE})"
)


class DocxExtractor:
    """纯标准库 .docx 结构化段落与多列表格提取器。"""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        if not self.path.is_file():
            raise FileNotFoundError(f"DOCX file not found: {self.path}")
        self.paragraphs: list[str] = []
        self.tables: list[list[list[str]]] = []
        self._load_docx()

    def _cell_text(self, tc_el: ET.Element) -> str:
        p_texts: list[str] = []
        for p in tc_el.findall(f".//{_NS_W}p"):
            runs = [t.text or "" for t in p.findall(f".//{_NS_W}t")]
            s = "".join(runs).strip()
            if s:
                p_texts.append(s)
        return "\n".join(p_texts).strip()

    def _load_docx(self) -> None:
        with zipfile.ZipFile(self.path, "r") as zf:
            if "word/document.xml" not in zf.namelist():
                raise ValueError(f"Invalid DOCX (missing word/document.xml): {self.path}")
            root = ET.fromstring(zf.read("word/document.xml"))
            body = root.find(f"{_NS_W}body")
            if body is None:
                return
            for child in body:
                if child.tag == f"{_NS_W}p":
                    txt = "".join(t.text or "" for t in child.findall(f".//{_NS_W}t")).strip()
                    if txt:
                        self.paragraphs.append(txt)
                elif child.tag == f"{_NS_W}tbl":
                    tbl_rows: list[list[str]] = []
                    for tr in child.findall(f"{_NS_W}tr"):
                        row_cells: list[str] = []
                        for tc in tr.findall(f"{_NS_W}tc"):
                            # 跳过纵向合并的续行空占位格 vMerge（无 val="restart"）
                            tc_pr = tc.find(f"{_NS_W}tcPr")
                            if tc_pr is not None:
                                vm = tc_pr.find(f"{_NS_W}vMerge")
                                if vm is not None and vm.attrib.get(f"{_NS_W}val", "") != "restart":
                                    row_cells.append("")
                                    continue
                            row_cells.append(self._cell_text(tc))
                        if any(c.strip() for c in row_cells):
                            tbl_rows.append(row_cells)
                    if tbl_rows:
                        self.tables.append(tbl_rows)

    @property
    def full_text(self) -> str:
        blocks = list(self.paragraphs)
        for tbl in self.tables:
            for row in tbl:
                blocks.append(" | ".join(row))
        return "\n".join(blocks)

    @staticmethod
    def _parse_pure_or_currency_cell(cell_str: str) -> float | None:
        s = cell_str.strip()
        if not s:
            return None
        # 剔除常见货币前缀与尾注括号（如 "¥1,234,567.89 元" 或 "1,234.50（含税）"）
        s_clean = re.sub(r"^(?:人民币|RMB|CNY|USD|¥|￥)\s*", "", s, flags=re.IGNORECASE)
        s_clean = re.sub(r"[（(][^）)]*[）)]\s*$", "", s_clean).strip()
        m = re.match(rf"^([+-]?(?:\d{{1,3}}(?:,\d{{3}})+|\d+)(?:\.\d+)?)\s*({_CELL_UNIT_OPT_RE})$", s_clean)
        if not m:
            return None
        num = float(m.group(1).replace(",", ""))
        unit = (m.group(2) or "").strip()
        if unit in ("%", "％"):
            return num / 100.0
        return num

    def extract_key_number(
        self,
        keys: str | Sequence[str],
        allow_paragraph_fallback: bool = False,
    ) -> float | None:
        """读取显式键值表中相邻数值字段；可选解析完整的“键: 数值”行。

        不从备注或散文中猜测金额，冲突值返回 None。
        """
        aliases = [keys] if isinstance(keys, str) else list(keys)
        targets = {_norm_label(_strip_unit_paren(a)) for a in aliases}
        values: list[float] = []
        for table in self.tables:
            for row in table:
                if len(row) >= 2 and _norm_label(_strip_unit_paren(row[0])) in targets:
                    parsed = self._parse_pure_or_currency_cell(row[1])
                    if parsed is None:
                        return None
                    values.append(parsed)
        if allow_paragraph_fallback:
            for paragraph in self.paragraphs:
                match = re.fullmatch(r"([^:：=]+)[:：=](.+)", paragraph.strip())
                if match and _norm_label(_strip_unit_paren(match[1])) in targets:
                    parsed = self._parse_pure_or_currency_cell(match[2])
                    if parsed is None:
                        return None
                    values.append(parsed)
        return values[0] if values and len(set(values)) == 1 else None

    def extract_key_cell_text(self, keys: str | Sequence[str]) -> str | None:
        """按行首主键提取第 2 列（首个非空值列）原始文本；兼容首行为表头列名（如 ['指标', '金额', '报价判断']）的纵列结论。"""
        aliases = [keys] if isinstance(keys, str) else list(keys)
        norm_targets = {_norm_label(_strip_unit_paren(a)) for a in aliases if str(a).strip()}
        raw_targets = {_norm_label(a) for a in aliases if str(a).strip()}

        for tbl in self.tables:
            for row in tbl:
                for col_i, cell_txt in enumerate(row[:2]):
                    if _norm_label(cell_txt) in raw_targets or _norm_label(_strip_unit_paren(cell_txt)) in norm_targets:
                        for right_cell in row[col_i + 1 :]:
                            if right_cell.strip():
                                return right_cell.strip()
            if len(tbl) >= 2:
                header = tbl[0]
                for col_i, cell_txt in enumerate(header):
                    if _norm_label(cell_txt) in raw_targets or _norm_label(_strip_unit_paren(cell_txt)) in norm_targets:
                        col_vals = [r[col_i].strip() for r in tbl[1:] if col_i < len(r) and r[col_i].strip()]
                        if col_vals:
                            unique_vals = list(dict.fromkeys(col_vals))
                            return unique_vals[0] if len(unique_vals) == 1 else "；".join(unique_vals)
        return None

    def extract_enum_choice(
        self,
        keys: str | Sequence[str] | None,
        allowed_codes: Sequence[str],
    ) -> str | None:
        """读取显式键值表中的完整枚举字段，不解释自然语言、否定词或勾选上下文。"""
        if keys is None:
            return None
        aliases = {str(value).strip() for value in ([keys] if isinstance(keys, str) else keys)}
        allowed = {str(value).strip() for value in allowed_codes}
        matches: list[str] = []
        for table in self.tables:
            for row in table:
                if len(row) >= 2 and row[0].strip() in aliases:
                    value = row[1].strip()
                    if value not in allowed:
                        return None
                    matches.append(value)
            if len(table) >= 2:
                columns = [i for i, name in enumerate(table[0]) if name.strip() in aliases]
                if len(columns) == 1:
                    for row in table[1:]:
                        if columns[0] >= len(row) or row[columns[0]].strip() not in allowed:
                            return None
                        matches.append(row[columns[0]].strip())
        return matches[0] if matches and len(set(matches)) == 1 else None


# ---------------------------------------------------------------------------
# MarkdownExtractor：同级标题子树提取（防 #### 子标题截断）与表头动态映射表格解析
# ---------------------------------------------------------------------------

def _md_strip_inline(text: Any) -> str:
    s = unicodedata.normalize("NFKC", str(text if text is not None else ""))
    s = re.sub(r"[*_`~]+", "", s)
    return s.strip()


def _md_norm_key(text: Any) -> str:
    s = _md_strip_inline(text)
    s = re.sub(r"^(?:第[一二三四五六七八九十百\d]+[章节部分条项]\s*|[（(]?[一二三四五六七八九十\d]+[)）、.．:：\s]+|[①②③④⑤⑥⑦⑧⑨⑩]\s*)", "", s)
    s = _strip_unit_paren(s)
    s = re.sub(r"[\s:：—\-–_·•|]+", "", s)
    return s.lower()


@dataclass
class MarkdownSection:
    level: int
    title: str
    norm_title: str
    body_own: str
    body_subtree: str


class MarkdownRowDict(dict):
    """支持按原始表头名或归一化别名/去单位表头名读取单元格与数值的字典。"""

    def get_col(self, keys: str | Sequence[str], default: str = "") -> str:
        aliases = [keys] if isinstance(keys, str) else list(keys)
        for a in aliases:
            if a in self:
                return str(self[a])
        norm_targets = {_md_norm_key(a) for a in aliases if str(a).strip()}
        for k, v in self.items():
            if _md_norm_key(k) in norm_targets:
                return str(v)
        for k, v in self.items():
            nk = _md_norm_key(k)
            if nk and any(t in nk or nk in t for t in norm_targets if len(t) >= 2):
                return str(v)
        return default

    def get_number(self, keys: str | Sequence[str]) -> float | None:
        raw = self.get_col(keys, "")
        if not raw:
            return None
        clean = _md_strip_inline(raw)
        parsed = DocxExtractor._parse_pure_or_currency_cell(clean)
        if parsed is not None:
            return parsed
        m = _NUM_IN_CELL_RE.search(clean)
        if m:
            val = float(m.group(1).replace(",", ""))
            return val / 100.0 if ((m.group(2) or "").strip() in ("%", "％")) else val
        return None


@dataclass
class MarkdownTable:
    headers: list[str]
    rows: list[list[str]]

    def to_dicts(self) -> list[MarkdownRowDict]:
        out: list[MarkdownRowDict] = []
        for r in self.rows:
            d = MarkdownRowDict()
            for i, h in enumerate(self.headers):
                d[h] = r[i] if i < len(r) else ""
            out.append(d)
        return out


class MarkdownExtractor:
    """
    纯标准库 Markdown 结构化提取器（解决手写正则引起的 #### 子标题截断、表格首列序号与列下标硬编码误杀）：
    - `get_section(keys, any_of=..., include_subheadings=True)`：按标题层级返回完整子树（自动包含下属更深级标题如 #### 申请事项）；
    - `find_table(required_headers)` / `find_table_row(keys, required_headers=..., extra_match=...)`：
      自动跳过前置 `序号` 列、自动剥离 `1. ` / `（一）` 等编号并按表头名动态映射列。
    """

    _FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
    _ATX_HEADING_RE = re.compile(r"^\s*(#{1,6})\s+(.+?)\s*#*\s*$")
    _BOLD_HEADING_RE = re.compile(r"^\s*\*\*([^*\n]{2,60})\*\*\s*$")
    _PIPE_SEP_CELL_RE = re.compile(r"^:?-{2,}:?$")

    def __init__(self, source: str | Path, *, is_text: bool = False) -> None:
        if isinstance(source, Path):
            if not source.is_file():
                raise FileNotFoundError(f"Markdown file not found: {source}")
            self.path: Path | None = source
            raw = source.read_text(encoding="utf-8-sig")
        elif not is_text and "\n" not in source and len(source) < 512 and Path(source).is_file():
            self.path = Path(source)
            raw = self.path.read_text(encoding="utf-8-sig")
        else:
            self.path = None
            raw = str(source)

        self.full_text: str = raw.replace("\r\n", "\n")
        self.plain_text: str = re.sub(r"\s+", "", _md_strip_inline(self.full_text))
        self.sections: list[MarkdownSection] = []
        self.tables: list[MarkdownTable] = []
        self._parse()

    @staticmethod
    def _split_pipe_row(line: str) -> list[str]:
        s = line.strip()
        if s.startswith("|"):
            s = s[1:]
        if s.endswith("|") and not s.endswith(r"\|"):
            s = s[:-1]
        parts = re.split(r"(?<!\\)\|", s)
        return [p.replace(r"\|", "|").strip() for p in parts]

    @classmethod
    def _is_separator_row(cls, cells: Sequence[str]) -> bool:
        return bool(cells) and all(cls._PIPE_SEP_CELL_RE.match(c.replace(" ", "")) is not None for c in cells if c != "") and any(cells)

    def _parse(self) -> None:
        lines = self.full_text.split("\n")
        in_fence: str | None = None
        heading_spans: list[tuple[int, int, str]] = []  # (line_idx, level, raw_title)

        i = 0
        n = len(lines)
        while i < n:
            ln = lines[i]
            m_fence = self._FENCE_RE.match(ln)
            if m_fence:
                marker = m_fence.group(1)[0]
                if in_fence is None:
                    in_fence = marker
                elif in_fence == marker:
                    in_fence = None
                i += 1
                continue

            if in_fence is None:
                m_h = self._ATX_HEADING_RE.match(ln)
                if m_h:
                    heading_spans.append((i, len(m_h.group(1)), m_h.group(2).strip()))
                    i += 1
                    continue
                m_b = self._BOLD_HEADING_RE.match(ln)
                if m_b and "|" not in ln:
                    heading_spans.append((i, 7, m_b.group(1).strip()))
                    i += 1
                    continue

                # 检测 GFM 管道表（表头行 + 分隔行）
                if "|" in ln and i + 1 < n and "|" in lines[i + 1]:
                    hdr_cells = self._split_pipe_row(ln)
                    sep_cells = self._split_pipe_row(lines[i + 1])
                    if len(hdr_cells) >= 2 and len(sep_cells) >= 2 and self._is_separator_row(sep_cells):
                        data_rows: list[list[str]] = []
                        j = i + 2
                        while j < n:
                            row_ln = lines[j]
                            if not row_ln.strip() or "|" not in row_ln or self._FENCE_RE.match(row_ln) or self._ATX_HEADING_RE.match(row_ln):
                                break
                            rc = self._split_pipe_row(row_ln)
                            if not self._is_separator_row(rc):
                                data_rows.append(rc)
                            j += 1
                        self.tables.append(MarkdownTable(headers=hdr_cells, rows=data_rows))
                        i = j
                        continue
            i += 1

        for idx, (ln_i, lvl, title) in enumerate(heading_spans):
            own_end = heading_spans[idx + 1][0] if idx + 1 < len(heading_spans) else n
            sub_end = n
            for next_ln_i, next_lvl, _ in heading_spans[idx + 1 :]:
                if next_lvl <= lvl:
                    sub_end = next_ln_i
                    break
            body_own = "\n".join(lines[ln_i + 1 : own_end]).strip()
            body_subtree = "\n".join(lines[ln_i + 1 : sub_end]).strip()
            self.sections.append(
                MarkdownSection(
                    level=lvl,
                    title=title,
                    norm_title=_md_norm_key(title),
                    body_own=body_own,
                    body_subtree=body_subtree,
                )
            )

    def get_section(
        self,
        keys: str | Sequence[str],
        any_of: str | Sequence[str] | None = None,
        include_subheadings: bool = True,
        include_heading: bool = True,
    ) -> str | None:
        """
        按标题关键词/别名提取章节正文（默认 `include_subheadings=True` 完整包含下属子标题，绝不被 `####` 截断）。
        可选 `any_of` 用于区分同类多份文书（如两份退费申请书按案号尾号或合同类型区分）。
        """
        aliases = [keys] if isinstance(keys, str) else list(keys)
        norm_aliases = [_md_norm_key(a) for a in aliases if _md_norm_key(a)]
        qualifiers = ([any_of] if isinstance(any_of, str) else list(any_of)) if any_of is not None else []
        norm_quals = [_md_norm_key(q) for q in qualifiers if _md_norm_key(q)]

        candidates: list[tuple[int, MarkdownSection]] = []
        for sec in self.sections:
            if not any(na in sec.norm_title or sec.norm_title == na for na in norm_aliases):
                continue
            body = sec.body_subtree if include_subheadings else sec.body_own
            if norm_quals:
                in_title = any(nq in sec.norm_title or q in sec.title for q, nq in zip(qualifiers, norm_quals))
                in_body = any(q in body or nq in _md_norm_key(body[:240]) for q, nq in zip(qualifiers, norm_quals))
                if not (in_title or in_body):
                    continue
                score = 2 if in_title else 1
            else:
                score = 2 if sec.norm_title in norm_aliases else 1
            candidates.append((score, sec))

        if not candidates:
            return None
        candidates.sort(key=lambda item: (-item[0], item[1].level))
        best = candidates[0][1]
        body_out = best.body_subtree if include_subheadings else best.body_own
        return f"{best.title}\n{body_out}".strip() if include_heading else body_out

    def find_tables(self, required_headers: Sequence[str] | None = None) -> list[MarkdownTable]:
        if not required_headers:
            return list(self.tables)
        req_norms = [_md_norm_key(h) for h in required_headers if _md_norm_key(h)]
        matched: list[MarkdownTable] = []
        for tbl in self.tables:
            hdr_norms = [_md_norm_key(h) for h in tbl.headers]
            if all(any(rn == hn or rn in hn for hn in hdr_norms) for rn in req_norms):
                matched.append(tbl)
        return matched

    def find_table(self, required_headers: Sequence[str]) -> MarkdownTable | None:
        hits = self.find_tables(required_headers)
        return hits[0] if hits else None

    @staticmethod
    def _cell_matches_keys(cell_text: str, aliases: Sequence[str]) -> tuple[bool, bool]:
        """返回 (exact_match, substring_match)，自动剥离前导序号与 Markdown 修饰符。"""
        nc = _md_norm_key(cell_text)
        if not nc:
            return False, False
        raw_clean = _md_strip_inline(cell_text)
        for a in aliases:
            na = _md_norm_key(a)
            if not na:
                continue
            if nc == na:
                return True, True
            if na in nc or a in raw_clean:
                return False, True
        return False, False

    def find_table_row(
        self,
        keys: str | Sequence[str],
        required_headers: Sequence[str] | None = None,
        extra_match: str | Sequence[str] | None = None,
    ) -> MarkdownRowDict | None:
        """
        按主键（或别名列表）在表格中检索行（自动兼容前置 `序号` 列、`1. 恢复执行` 编号及 `诉讼费退费` 同义扩展），
        可选 `extra_match` 支持双主键（如同时限定案号尾号 `52` 与情景 `基准`）。
        """
        aliases = [keys] if isinstance(keys, str) else list(keys)
        extra_aliases = ([extra_match] if isinstance(extra_match, str) else list(extra_match)) if extra_match is not None else []
        candidate_tables = self.find_tables(required_headers)

        best_sub: MarkdownRowDict | None = None
        for tbl in candidate_tables:
            for row_dict in tbl.to_dicts():
                vals = list(row_dict.values())
                # 检查前 3 列（兼容首列为纯数字序号列）
                exact_hit = False
                sub_hit = False
                for cell_val in vals[:3]:
                    ex, sb = self._cell_matches_keys(cell_val, aliases)
                    if ex:
                        exact_hit = True
                        break
                    if sb:
                        sub_hit = True
                if not (exact_hit or sub_hit):
                    continue
                if extra_aliases:
                    if not any(self._cell_matches_keys(cv, extra_aliases)[1] for cv in vals):
                        continue
                if exact_hit:
                    return row_dict
                if best_sub is None:
                    best_sub = row_dict
        return best_sub

    def extract_key_number(
        self,
        keys: str | Sequence[str],
        col_keys: str | Sequence[str] | None = None,
        required_headers: Sequence[str] | None = None,
        extra_match: str | Sequence[str] | None = None,
    ) -> float | None:
        row = self.find_table_row(keys, required_headers=required_headers, extra_match=extra_match)
        if row is not None:
            if col_keys is not None:
                return row.get_number(col_keys)
            for v in list(row.values())[1:]:
                num = MarkdownRowDict({"v": v}).get_number("v")
                if num is not None:
                    return num
        return None


# ---------------------------------------------------------------------------
# 容差比对、通用单号/尾号匹配与文件 SHA-256 原语
# ---------------------------------------------------------------------------

_NEG_PAREN_NOTE_RE = re.compile(r"[（(][^）)]*(?:不含|排除|非|区别于|不涉|未含|扣除)[^）)]*[）)]")
_COMPETING_CASE_KINDS = ("执恢", "执保", "执异", "民初", "民终", "民再", "刑初", "行初", "破")


def match_case_id(value: Any, tail: str | int, kind: str | None = None) -> bool:
    """
    通用脱敏案号/业务单号尾号匹配原语（防 `**38`、`***52`、数值 `38.0` 或 `52（不含38）` 误判）：
    - 兼容纯整数/整数值浮点（`38` / `38.0`）、星号遮蔽尾号（`**38` / `***52号`）、简称（`执38` / `尾号38`）及完整脱敏案号（`(20**)渝****执**38号`）；
    - 自动剥离包含“不含/排除/非/未含”的括注（如 `52（不含38）` 只匹配 `52`，绝不误匹配 `38`）；
    - 当指定 `kind`（如 `kind="执"` 或 `kind="民初"`）时，校验对应程序字号并拒绝冲突字号（如 `民初` 不会误判为 `执`）。
    """
    if value is None or isinstance(value, bool) or is_excel_error(value):
        return False
    tail_str = re.sub(r"\s+", "", unicodedata.normalize("NFKC", str(tail))).lstrip("*＊#")
    if not tail_str:
        return False

    if isinstance(value, (int, float)):
        if kind is not None or not math.isfinite(value) or abs(value - round(value)) > 1e-9:
            return False
        return str(int(round(value))) == tail_str

    raw = unicodedata.normalize("NFKC", str(value)).strip()
    if not raw:
        return False
    cleaned = re.sub(r"\s+", "", _NEG_PAREN_NOTE_RE.sub("", raw))
    # 剥离年份遮蔽前缀（如 `(20**)` 或 `（2024）`），避免年份数字干扰尾号边界
    without_year = re.sub(r"[（(]20[\d*＊#xX]{2}[）)]", "", cleaned)
    esc = re.escape(tail_str)

    if kind:
        k_norm = unicodedata.normalize("NFKC", kind).strip()
        if k_norm == "执":
            # 防止把 执恢/执保/执异 误当作普通 执 字号（除非同串另有独立 执 字号）
            scoped = re.sub(r"执(?:恢|保|异)[*＊#xX\-]*\d+号?", "", without_year)
        else:
            scoped = without_year
        if re.search(rf"{re.escape(k_norm)}[*＊#xX\-]*0*(?<!\d){esc}(?!\d)", scoped):
            return True
        if any(other != k_norm and other in without_year for other in _COMPETING_CASE_KINDS):
            return False
        bare = re.sub(r"[（(].*?[）)]", "", without_year)
        return re.fullmatch(rf"(?:尾号(?:为)?|案号(?:尾)?|第)?[*＊#xX\-]*0*{esc}(?:号|案)?", bare) is not None

    bare = re.sub(r"[（(].*?[）)]", "", without_year)
    if re.fullmatch(rf"(?:执行案|案号(?:尾)?|尾号(?:为)?|第)?[*＊#xX\-]*0*{esc}(?:号|案|尾号)?", bare):
        return True
    if re.search(rf"(?:执恢|执保|执异|民初|民终|执|尾号(?:为)?|案号(?:尾)?)[*＊#xX\-]*0*(?<!\d){esc}(?!\d)", without_year):
        return True
    if re.search(rf"[*＊#]+0*(?<!\d){esc}(?!\d)(?:号|案|$)", without_year):
        return True
    return False


match_identifier_tail = match_case_id


def approx_equal(observed: Any, expected: float, abs_tol: float = 0.02, rel_tol: float = 0.0) -> bool:
    if observed is None or isinstance(observed, bool) or is_excel_error(observed):
        return False
    try:
        obs_f = coerce_to_number(observed, blank_as_zero=False)
    except ExcelError:
        return False
    limit = max(abs_tol, abs(expected) * rel_tol)
    return abs(obs_f - expected) <= limit + 1e-9


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# 初牛（Chuniu）Harbor 专属只读数据室校验与 VerifierReporter（唯一维护源：chuniu_verifier_tail.py）
# ---------------------------------------------------------------------------

def verify_frozen_inputs(
    expected_hashes: Mapping[str, str],
    input_dir: str | Path | None = None,
    artifacts_dir: str | Path | None = None,
    tests_dir: str | Path | None = None,
) -> tuple[bool, dict[str, str]]:
    """
    校验只读可见材料 SHA-256（拦截篡改只读输入作弊）：
    - 若待评产物目录内混入同名 model_visible_data_room/<file> 篡改副本，优先检出并拦截；
    - 默认核验 environment/model_visible_data_room 目录。
    """
    mismatches: dict[str, str] = {}
    if input_dir:
        resolved_in: Path | None = Path(input_dir)
    elif tests_dir:
        cand_room = Path(tests_dir).resolve().parent / "environment" / "model_visible_data_room"
        cand_legacy = Path(tests_dir).resolve().parent / "environment" / "input"
        resolved_in = cand_room if cand_room.is_dir() else cand_legacy
    else:
        resolved_in = None

    for rel_name, exp_sha in expected_hashes.items():
        clean_name = Path(rel_name).name
        if artifacts_dir is not None:
            for sub in ("model_visible_data_room", "input"):
                tampered_cand = Path(artifacts_dir) / sub / clean_name
                if tampered_cand.is_file():
                    actual = sha256_file(tampered_cand)
                    if actual.lower() != exp_sha.lower():
                        mismatches[clean_name] = f"tampered_in_artifacts:{actual[:16]}"
                        break
            if clean_name in mismatches:
                continue
        if resolved_in is not None:
            src_cand = resolved_in / clean_name
            if not src_cand.is_file():
                mismatches[clean_name] = "missing_input"
            else:
                actual = sha256_file(src_cand)
                if actual.lower() != exp_sha.lower():
                    mismatches[clean_name] = f"sha256_mismatch:{actual[:16]}"
    return len(mismatches) == 0, mismatches


@dataclass
class SubCheck:
    name: str
    passed: bool
    expected: Any = None
    observed: Any = None
    weight: float = 1.0
    deduction_reason: str = ""


class VerifierReporter:
    """
    初牛 Harbor Verifier 标准计分汇总器：
    - 读取 tests/verifier_rubric.json，支持满分(1.0) / 部分分(0~1) / 零分(0.0)、前置依赖与关键违规封顶（cap_score）；
    - 分离输出纯数值 reward.txt + reward.json（不含任何说明文字）与详细 scores.json（含逐项分数、总分、依据及扣分原因）。
    """

    def __init__(
        self,
        task_id: str | None = None,
        rubric_path: str | Path | None = None,
        verifier_version: str = "1.0.0",
        run_id: str | None = None,
        default_cap_on_fatal: float = 0.15,
    ) -> None:
        self.rubric_meta: dict[str, dict[str, Any]] = {}
        inferred_task_id = task_id or "UNKNOWN-TASK"
        inferred_cap = default_cap_on_fatal
        self.reward_scale: str = "unit"  # "unit" -> [0, 1], "percent" -> [0, 100]

        if rubric_path and Path(rubric_path).is_file():
            rub = json.loads(Path(rubric_path).read_text("utf-8"))
            inferred_task_id = task_id or str(rub.get("task_id") or inferred_task_id)
            scale_cfg = rub.get("scale") or {}
            if isinstance(scale_cfg.get("fatal_violation_cap"), (int, float)):
                inferred_cap = float(scale_cfg["fatal_violation_cap"])
            if scale_cfg.get("reward_scale") in ("unit", "percent"):
                self.reward_scale = str(scale_cfg["reward_scale"])
            for c in rub.get("criteria", []):
                cid = str(c.get("criterion_id") or c.get("id") or "")
                if cid:
                    self.rubric_meta[cid] = c

        inferred_ver = verifier_version
        if rubric_path and Path(rubric_path).is_file():
            manifest_cand = Path(rubric_path).resolve().parent / "verifier_manifest.json"
            if manifest_cand.is_file():
                try:
                    mf = json.loads(manifest_cand.read_text("utf-8"))
                    mf_ver = str(mf.get("verifier_version") or "").strip()
                    if mf_ver and (mf_ver != "1.0.0" or inferred_ver == "1.0.0"):
                        inferred_ver = mf_ver
                except Exception:
                    pass

        env_run_id = (os.environ.get("HARBOR_RUN_ID") or "").strip() or None
        self.task_id = inferred_task_id
        self.verifier_version = inferred_ver
        self.run_id = (str(run_id).strip() if run_id is not None and str(run_id).strip() else None) or env_run_id
        self.fatal_violation_cap = max(0.0, min(1.0, inferred_cap))
        self.items: list[dict[str, Any]] = []
        self.cap_reasons: list[str] = []

    def trigger_score_cap(self, max_normalized_score: float, reason: str) -> None:
        """违反关键业务约束或不可能方案时触发总分封顶（初牛规范 3.2 节）。"""
        self.fatal_violation_cap = min(self.fatal_violation_cap, max(0.0, min(1.0, float(max_normalized_score))))
        if reason:
            self.cap_reasons.append(reason)

    def add_item(
        self,
        criterion_id: str,
        score: float,
        expected: Any,
        observed: Any,
        evidence_path: str = "",
        deduction_reason: str = "",
        weight: float | None = None,
        is_critical_constraint: bool | None = None,
    ) -> dict[str, Any]:
        meta = self.rubric_meta.get(criterion_id, {})
        w = float(weight if weight is not None else meta.get("weight", meta.get("max_score", 10.0)))
        critical = bool(
            is_critical_constraint
            if is_critical_constraint is not None
            else meta.get("is_critical_constraint", meta.get("is_key_gate", False))
        )
        clamped = max(0.0, min(1.0, float(score)))
        earned_points = round(w * clamped, 4)
        if clamped < 0.999999 and not deduction_reason:
            deduction_reason = f"未完全满足判据 {criterion_id}（得分比例 {clamped:.2%}）"
        if critical and clamped < 0.5:
            cap_val = float(meta.get("violation_cap", self.fatal_violation_cap))
            self.trigger_score_cap(cap_val, f"违反关键业务约束 {criterion_id}: {deduction_reason or observed}")

        rec = {
            "criterion_id": criterion_id,
            "title": str(meta.get("title") or meta.get("dimension") or criterion_id),
            "weight": w,
            "score_ratio": round(clamped, 6),
            "earned_points": earned_points,
            "is_critical_constraint": critical,
            "expected": expected,
            "observed": observed,
            "basis": str(meta.get("prompt_basis") or meta.get("condition") or ""),
            "deduction_reason": "" if clamped >= 0.999999 else deduction_reason,
            "evidence_path": evidence_path,
        }
        self.items.append(rec)
        return rec

    def add_subchecks(
        self,
        criterion_id: str,
        subchecks: Sequence[SubCheck],
        evidence_path: str = "",
        weight: float | None = None,
        is_critical_constraint: bool | None = None,
    ) -> dict[str, Any]:
        if not subchecks:
            return self.add_item(
                criterion_id=criterion_id,
                score=0.0,
                expected="non-empty subchecks",
                observed="no subchecks executed",
                evidence_path=evidence_path,
                deduction_reason="未找到可核验的子项结果",
                weight=weight,
                is_critical_constraint=is_critical_constraint,
            )
        total_w = sum(max(0.0, sc.weight) for sc in subchecks)
        passed_w = sum(max(0.0, sc.weight) for sc in subchecks if sc.passed)
        ratio = (passed_w / total_w) if total_w > 0 else 0.0
        failed_reasons = [
            sc.deduction_reason or f"{sc.name} 不符（期望 {sc.expected!r}，实测 {sc.observed!r}）"
            for sc in subchecks
            if not sc.passed
        ]
        exp_summary = {sc.name: sc.expected for sc in subchecks}
        obs_summary = {sc.name: {"ok": sc.passed, "val": sc.observed} for sc in subchecks}
        return self.add_item(
            criterion_id=criterion_id,
            score=ratio,
            expected=exp_summary,
            observed=obs_summary,
            evidence_path=evidence_path,
            deduction_reason="；".join(failed_reasons),
            weight=weight,
            is_critical_constraint=is_critical_constraint,
        )

    def fail_all_missing(self, reason: str = "未检测到约定交付产物（空输出）", evidence_path: str = "output/") -> dict[str, Any]:
        """当待测产物为空（空输出自检）时，全部条目记 0 分并输出合法 0.0 奖励。"""
        self.items.clear()
        self.cap_reasons.clear()
        for cid, meta in self.rubric_meta.items():
            self.add_item(
                criterion_id=cid,
                score=0.0,
                expected=meta.get("condition", "交付物存在且内容有效"),
                observed="missing",
                evidence_path=evidence_path,
                deduction_reason=reason,
                weight=float(meta.get("weight", meta.get("max_score", 10.0))),
                is_critical_constraint=False,
            )
        return self.build_scores_report()

    def build_scores_report(self, error_note: str | None = None) -> dict[str, Any]:
        raw_points = sum(it["earned_points"] for it in self.items if it["weight"] > 0)
        max_points = sum(it["weight"] for it in self.items if it["weight"] > 0)
        uncapped_norm = max(0.0, min(1.0, raw_points / max_points)) if max_points > 0 else 0.0
        capped = bool(self.cap_reasons) and uncapped_norm > self.fatal_violation_cap
        final_norm = min(uncapped_norm, self.fatal_violation_cap) if self.cap_reasons else uncapped_norm
        if error_note:
            final_norm = 0.0
        score_100 = round(final_norm * 100.0, 4)
        reward_value = score_100 if self.reward_scale == "percent" else round(final_norm, 6)
        return {
            "schema_version": "chuniu.scores.v1",
            "task_id": self.task_id,
            "run_id": self.run_id,
            "verifier_version": self.verifier_version,
            "status": "ERROR" if error_note else "GRADED",
            "reward": reward_value,
            "normalized_score": round(final_norm, 6),
            "uncapped_normalized_score": round(uncapped_norm, 6),
            "score_100": score_100,
            "raw_points": round(raw_points, 4),
            "max_points": round(max_points, 4),
            "cap_applied": capped,
            "cap_reasons": list(self.cap_reasons),
            "error": error_note,
            "items": self.items,
        }

    def write_outputs(
        self,
        verifier_log_dir: str | Path | None = None,
        scores_output_path: str | Path | None = None,
        error_note: str | None = None,
    ) -> dict[str, Any]:
        """
        写入 Harbor 标准输出：
        1. verifier_log_dir/reward.txt（单个纯数值，零说明文字）与 reward.json（指标名 -> 纯数值）
        2. scores.json（逐项分数、总分、依据及扣分原因）
        """
        report = self.build_scores_report(error_note=error_note)
        log_dir = Path(verifier_log_dir or os.environ.get("HARBOR_VERIFIER_LOG_DIR", "/logs/verifier"))
        log_dir.mkdir(parents=True, exist_ok=True)

        reward_num = report["reward"]
        reward_str = f"{reward_num:.6f}".rstrip("0").rstrip(".") if isinstance(reward_num, float) else str(reward_num)
        if reward_str in ("", "-0"):
            reward_str = "0"
        (log_dir / "reward.txt").write_text(f"{reward_str}\n", encoding="utf-8")

        reward_metrics: dict[str, float | int] = {
            "reward": float(report["reward"]),
            "normalized_score": float(report["normalized_score"]),
            "score_100": float(report["score_100"]),
            "raw_points": float(report["raw_points"]),
            "max_points": float(report["max_points"]),
        }
        (log_dir / "reward.json").write_text(json.dumps(reward_metrics, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        scores_text = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
        (log_dir / "scores.json").write_text(scores_text, encoding="utf-8")
        if scores_output_path:
            out_p = Path(scores_output_path)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            if out_p.resolve() != (log_dir / "scores.json").resolve():
                out_p.write_text(scores_text, encoding="utf-8")
        return report


# 保持向后兼容别名，方便跨项目复用检查逻辑
GradeReporter = VerifierReporter


def parse_verifier_cli_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Chuniu Harbor Deterministic Verifier")
    parser.add_argument("--artifacts-dir", default="/workspace", help="Directory containing agent deliverables")
    parser.add_argument(
        "--verifier-log-dir",
        default=os.environ.get("HARBOR_VERIFIER_LOG_DIR", "/logs/verifier"),
        help="Directory to write reward.txt, reward.json, and scores.json",
    )
    parser.add_argument("--scores-output", default=None, help="Optional extra path for scores.json")
    parser.add_argument("--input-dir", default=None, help="Optional readonly model_visible_data_room directory")
    parser.add_argument(
        "--run-id",
        default=(os.environ.get("HARBOR_RUN_ID") or "").strip() or None,
        help="Optional run identifier (defaults to HARBOR_RUN_ID env var)",
    )
    return parser.parse_args(argv)


parse_grade_cli_args = parse_verifier_cli_args
