"""步骤 4 作者完整工具套装（6 大纯确定性模块，零业务语义审查）。

模块总览：
1. 读卷与结构抽取：`init` / `pages` / `clean` / `tables` / `grep` / 原样批读 `1:1-50 2` / `w.verify_hashes()` / `w.extract_tables()`
2. 高精度财务与日期数学原语：`w.round_half_up()` / `w.days_between()` / `w.add_days()` / `w.date_segments()` / `w.tiered_fee()` / `w.waterfall()`
3. 工作簿构造与内存自动回填缓存：`w.F()` / `w.sheet()` / `w.book()` / `w.fill_cache()`
4. 分件正文与段号自动索引：`w.DocPack()`（自动生成 1-based `paragraphs`、`internal_review.comments` 独立意见段及隔离尾节）
5. 全量契约与结构审计：`check`（递归校验 `delivery.json` JSON Schema、`rubric` 总分 100、65 函数白名单、段号覆盖、`internal_review` 防自引用、`design-memo` 冻结同步）
6. 内存 Excel AST 重算与多场景扰动：`recalc [--write-cache]` / `probe --spec` / `verify [--probe]` / `project` / `assemble [--verify]` / `guide`

副作用：仅 `save()`、`recalc --write-cache` 与 `assemble` 写本次私有 `output/` 目录；其余全只读。严禁评判内容质量或硬编码法条利率。
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import html
import json
import math
import os
import re
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal, ROUND_HALF_UP
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Iterable, Sequence


INPUT = Path(__file__).resolve().parent
OUTPUT = INPUT.parent / "output"

# 与 shared/reference-files.ts 严格同源的 65 函数白名单与物理校验正则
ALLOWED_EXCEL_FUNCTIONS = frozenset({
    "ABS", "AND", "AVERAGE", "AVERAGEIF", "AVERAGEIFS", "CEILING", "CHOOSE",
    "COUNT", "COUNTA", "COUNTBLANK", "COUNTIF", "COUNTIFS", "DATE", "DATEDIF",
    "DAY", "DAYS", "EDATE", "EOMONTH", "EXACT", "FALSE", "FLOOR", "HLOOKUP",
    "IF", "IFERROR", "IFNA", "INDEX", "INT", "ISBLANK", "ISERROR", "ISNA",
    "ISNUMBER", "ISTEXT", "LEFT", "LEN", "LOOKUP", "MATCH", "MAX", "MID",
    "MIN", "MOD", "MONTH", "NETWORKDAYS", "NOT", "OR", "POWER", "PRODUCT",
    "RIGHT", "ROUND", "ROUNDDOWN", "ROUNDUP", "SIGN", "SUBTOTAL", "SUM",
    "SUMIF", "SUMIFS", "SUMPRODUCT", "TEXT", "TRUE", "TRUNC", "VALUE",
    "VLOOKUP", "WEEKDAY", "WORKDAY", "YEAR", "YEARFRAC",
})

_ILLEGAL_XML_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")
_FORMULA_ERROR_RE = re.compile(
    r"^#(?:NULL!|DIV/0!|VALUE!|REF!|NAME\?|NUM!|N/A|CALC!|SPILL!)$", re.IGNORECASE
)
_FORMULA_STR_OR_SHEET_RE = re.compile(r'"(?:[^"]|"")*"|\'(?:[^\']|\'\')*\'!')
_FORMULA_CALL_RE = re.compile(r"([^\s()+\-*/^&,=<>%;:]+)\s*\(")
_SHEET_INVALID_RE = re.compile(r"[\\/?*\[\]:\x00-\x1f]|^'|'$")
_FILENAME_INVALID_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
_DATE_FUNC_RE = re.compile(r"\b(?:DATE|EDATE|EOMONTH|WORKDAY)\s*\(", re.IGNORECASE)
_TEXT_FUNC_RE = re.compile(r"\bTEXT\s*\(", re.IGNORECASE)
_CELL_COORD_RE = re.compile(r"^\$?[A-Za-z]{1,3}\$?\d+$")
_PAGE_MARKER_RE = re.compile(r"【第\s*(\d+)\s*页】|<!--\s*page\s*(\d+)\s*-->", re.IGNORECASE)
_INLINE_HTML_RE = re.compile(r"</?(?:p|br|div|span|b|strong|i|em|u|sub|sup|font|table|thead|tbody|tfoot|tr|td|th|colgroup|col)\b[^>]*>", re.IGNORECASE)
_FULL_TABLE_RE = re.compile(r"<table\b[^>]*>.*?</table\s*>", re.IGNORECASE | re.DOTALL)

_SUBCOMMANDS = frozenset({
    "init", "guide", "read", "clean", "pages", "tables", "grep",
    "check", "recalc", "probe", "verify", "project", "assemble",
})


# ---------------------------------------------------------------------------
# 既有公共编程接口（严格保持向后兼容）
# ---------------------------------------------------------------------------

def batch(**jobs):
    """并发执行作者提供的独立零参函数，按传入顺序返回每项结果或异常。"""
    with ThreadPoolExecutor() as pool:
        pending = {key: pool.submit(job) for key, job in jobs.items()}
        results = {}
        for key, future in pending.items():
            try:
                results[key] = {"ok": True, "value": future.result()}
            except Exception as error:
                results[key] = {"ok": False, "error": f"{type(error).__name__}: {error}"}
        return results


def _snapshot(name):
    if not name or not all(c.isalnum() or c in "-_" for c in name):
        raise ValueError("底稿名仅可用文字、数字、下划线或短横线")
    if OUTPUT.is_symlink() or not OUTPUT.is_dir():
        raise ValueError("私有输出目录无效")
    return OUTPUT / f".author-{name}.json"


def save(name, data):
    """以新名称原子发布 JSON 底稿，同名写入失败，调用方保留版本选择权。"""
    target = _snapshot(name)
    with tempfile.NamedTemporaryFile(dir=OUTPUT, mode="w", encoding="utf-8") as tmp:
        payload = json.dumps(data, ensure_ascii=False, allow_nan=False)
        if json.loads(payload) != data:
            raise ValueError("底稿须可无损往返 JSON，请使用字符串键和数组")
        tmp.write(payload)
        tmp.flush()
        os.link(tmp.name, target)


def load(name):
    target = _snapshot(name)
    if target.is_symlink() or not target.is_file():
        raise ValueError("底稿不存在或不是普通文件")
    return json.loads(target.read_text(encoding="utf-8"))


def _save_json_atomic(target: Path, data: Any) -> None:
    if target.is_symlink() or target.parent.is_symlink():
        raise ValueError("目标写入路径不能包含软链接")
    resolved_out = OUTPUT.resolve()
    resolved_target = target.resolve()
    if resolved_target != resolved_out and resolved_out not in resolved_target.parents:
        raise ValueError("仅允许写入本次私有 output 目录")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        dir=target.parent, mode="w", encoding="utf-8", delete=False
    ) as tmp:
        try:
            json.dump(data, tmp, ensure_ascii=False, indent=2, allow_nan=False)
            tmp.flush()
            os.chmod(tmp.name, 0o600)
            os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# 模块 1：读卷、分页索引、HTML 拆表、检索与无损精简读
# ---------------------------------------------------------------------------

def _load_materials() -> list[dict[str, Any]]:
    return json.loads((INPUT / "input.json").read_text(encoding="utf-8"))["materials"]


def _resolve_attachment(materials: list[dict[str, Any]], index: int) -> tuple[dict[str, Any], Path]:
    if not 1 <= index <= len(materials):
        raise ValueError("附件序号越界")
    entry = materials[index - 1]
    path = INPUT / "attachments" / f"附件{index}.txt"
    if path.parent.is_symlink() or path.is_symlink() or not path.is_file():
        raise ValueError("附件路径无效")
    if entry["path"] != path.relative_to(INPUT.parent).as_posix():
        raise ValueError("附件与清单不匹配")
    if path.stat().st_size != entry["size_bytes"]:
        raise ValueError("附件大小与清单不符")
    return entry, path


def verify_hashes() -> list[dict[str, Any]]:
    """逐份核对冻结附件 SHA-256 与 input.json 清单一致。"""
    materials = _load_materials()
    rows = []
    for idx, m in enumerate(materials, 1):
        entry, path = _resolve_attachment(materials, idx)
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        ok = actual == entry["sha256"]
        rows.append({"index": idx, "name": entry["name"], "sha256_ok": ok, "sha256": actual})
        if not ok:
            raise ValueError(f"{entry['name']} SHA-256 与清单不符")
    return rows


def read_lines(index: int, start: int = 1, end: int | None = None) -> list[tuple[int, str]]:
    """Python 编程读取附件指定 1-based 行区间，返回 [(行号, 原文不含换行), ...]。"""
    materials = _load_materials()
    _, path = _resolve_attachment(materials, index)
    selected: list[tuple[int, str]] = []
    with path.open(encoding="utf-8", newline="") as source:
        for total, line in enumerate(source, 1):
            if total >= start and (end is None or total <= end):
                selected.append((total, line.rstrip("\r\n")))
    return selected


def _parse_spec(spec: str) -> tuple[int, int, int | None]:
    number, sep, interval = spec.partition(":")
    index = int(number)
    start, end = 1, None
    if sep:
        first, dash, last = interval.partition("-")
        start = int(first)
        end = int(last) if last else (None if dash else start)
    return index, start, end


def _read(materials, spec):
    index, start, end = _parse_spec(spec)
    entry, path = _resolve_attachment(materials, index)
    total = 0
    selected = []
    with path.open(encoding="utf-8", newline="") as source:
        for total, line in enumerate(source, 1):
            if total >= start and (end is None or total <= end):
                selected.append(line)
    if end is None:
        end = total
    if not 1 <= start <= end <= total:
        raise ValueError(f"行号越界，共 {total} 行")
    header = f'[{entry["name"]} {start}-{end}/{total}]'
    return header + "\n" + "".join(selected)


class _HtmlTableParser(HTMLParser):
    """把 HTML <table> 或残表 <tr><td> 无损转成二维数组，保留全部单元格原文与列序。"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[list[str]] = []
        self._cur_row: list[str] | None = None
        self._cur_cell: list[str] | None = None
        self._colspan: int = 1

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t == "tr":
            self._cur_row = []
        elif t in ("td", "th"):
            if self._cur_row is None:
                self._cur_row = []
            self._cur_cell = []
            self._colspan = 1
            for k, v in attrs:
                if k.lower() == "colspan" and v and v.isdigit():
                    self._colspan = max(1, min(int(v), 50))
        elif t == "br" and self._cur_cell is not None:
            self._cur_cell.append(" ")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("td", "th") and self._cur_cell is not None:
            raw = "".join(self._cur_cell)
            cell = re.sub(r"\s+", " ", raw).strip()
            if self._cur_row is not None:
                self._cur_row.append(cell)
                for _ in range(self._colspan - 1):
                    self._cur_row.append("")
            self._cur_cell = None
            self._colspan = 1
        elif t == "tr" and self._cur_row is not None:
            if any(c for c in self._cur_row):
                self.rows.append(self._cur_row)
            self._cur_row = None

    def handle_data(self, data: str) -> None:
        if self._cur_cell is not None:
            self._cur_cell.append(data)


def _parse_html_rows(raw_html: str) -> list[list[str]]:
    parser = _HtmlTableParser()
    parser.feed(raw_html)
    parser.close()
    return parser.rows


def _strip_inline_html(text: str) -> str:
    if "<" not in text:
        return text
    if re.search(r"<t[rdh]\b", text, re.IGNORECASE):
        rows = _parse_html_rows(text)
        if rows:
            return "\n".join("| " + " | ".join(r) + " |" for r in rows)
    cleaned = _INLINE_HTML_RE.sub(" ", text)
    cleaned = html.unescape(cleaned)
    return re.sub(r"[ \t]{2,}", " ", cleaned).strip()


def _render_html_table(raw_html: str) -> list[str]:
    rows = _parse_html_rows(raw_html)
    if not rows:
        stripped = _strip_inline_html(raw_html)
        return [stripped] if stripped else []
    return ["| " + " | ".join(row) + " |" for row in rows]


def _clean_lines(numbered_lines: list[tuple[int, str]], min_dup_len: int = 25) -> str:
    """
    无损可逆精简视图：
    1. 将单行/跨行/同行多张 HTML <table>...</table> 及半截 <tr><td> 残表与散标签无损展开为紧凑竖线行，附原物理起止行；
    2. 仅对逐字符完全相同且长度 >= min_dup_len 的长行折叠后续重复，并在末段汇总全部原始物理行号；
    3. 严禁摘要、改写、删数字或按相似度合并。
    """
    out: list[str] = []
    seen_first: dict[str, int] = {}
    dup_refs: dict[int, list[int]] = {}

    i = 0
    n = len(numbered_lines)
    while i < n:
        lineno, raw_line = numbered_lines[i]
        stripped = raw_line.rstrip("\r\n")
        low = stripped.lower()

        if "<table" in low:
            start_ln = lineno
            buf = [stripped]
            j = i
            while buf[-1].lower().count("<table") > buf[-1].lower().count("</table") and j + 1 < n:
                j += 1
                buf.append(numbered_lines[j][1].rstrip("\r\n"))
            # 兜底跨行闭合
            joined_low = "\n".join(buf).lower()
            while joined_low.count("<table") > joined_low.count("</table") and j + 1 < n:
                j += 1
                buf.append(numbered_lines[j][1].rstrip("\r\n"))
                joined_low = "\n".join(buf).lower()
            end_ln = numbered_lines[j][0]
            block = "\n".join(buf)
            tag = f"[表 L{start_ln}]" if start_ln == end_ln else f"[表 L{start_ln}-{end_ln}]"
            pos = 0
            emitted_any = False
            for m in _FULL_TABLE_RE.finditer(block):
                before = _strip_inline_html(block[pos : m.start()]).strip()
                if before:
                    out.append(before)
                rows = _render_html_table(m.group(0))
                if not emitted_any:
                    out.append(tag)
                    emitted_any = True
                out.extend(rows)
                pos = m.end()
            tail = _strip_inline_html(block[pos:]).strip()
            if tail:
                if not emitted_any:
                    out.append(tag)
                out.append(tail)
            i = j + 1
            continue

        # 处理切片落在半截表格内或零散 HTML 标签的情况
        if "<" in stripped and _INLINE_HTML_RE.search(stripped):
            stripped = _strip_inline_html(stripped)

        key = stripped.strip()
        if len(key) >= min_dup_len:
            first_ln = seen_first.get(key)
            if first_ln is not None:
                dup_refs.setdefault(first_ln, []).append(lineno)
                i += 1
                continue
            seen_first[key] = lineno

        if not key and out and out[-1] == "":
            i += 1
            continue
        out.append(stripped)
        i += 1

    if dup_refs:
        out.append("")
        out.append("[完全同文重扫行号索引（正文已在首现行完整输出，零删节）]")
        for first_ln, extras in sorted(dup_refs.items()):
            extra_str = ",".join(f"L{x}" for x in extras)
            out.append(f"  L{first_ln} == {extra_str}")

    return "\n".join(out) + "\n"


def read_clean(specs: list[str]) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """按文件单次打开批量读取多个区间并输出无损精简视图。"""
    materials = _load_materials()
    by_file: dict[int, list[tuple[int, str, int, int | None]]] = {}
    errors: list[tuple[str, str]] = []
    outputs: dict[int, tuple[str, str]] = {}

    for pos, spec in enumerate(specs):
        try:
            index, start, end = _parse_spec(spec)
            _resolve_attachment(materials, index)
            by_file.setdefault(index, []).append((pos, spec, start, end))
        except Exception as err:
            errors.append((spec, f"{type(err).__name__}: {err}"))

    for index, reqs in by_file.items():
        entry, path = _resolve_attachment(materials, index)
        buckets: dict[int, list[tuple[int, str]]] = {pos: [] for pos, _, _, _ in reqs}
        total = 0
        with path.open(encoding="utf-8", newline="") as source:
            for total, line in enumerate(source, 1):
                for pos, _, start, end in reqs:
                    if total >= start and (end is None or total <= end):
                        buckets[pos].append((total, line))
        for pos, spec, start, end in reqs:
            real_end = total if end is None else end
            if not 1 <= start <= real_end <= total:
                errors.append((spec, f"ValueError: 行号越界，共 {total} 行"))
                continue
            cleaned = _clean_lines(buckets[pos])
            raw_chars = sum(len(x[1]) for x in buckets[pos])
            header = (
                f'[{entry["name"]} {start}-{real_end}/{total} clean '
                f'raw={raw_chars}c->clean={len(cleaned)}c]'
            )
            outputs[pos] = (spec, header + "\n" + cleaned)

    ordered = [outputs[pos] for pos in sorted(outputs)]
    return ordered, errors


def list_pages(att_indices: list[int] | None = None) -> list[dict[str, Any]]:
    """扫描附件中的分页标记【第 N 页】/<!-- page N -->与 Markdown 标题，返回页码与起止行索引。"""
    materials = _load_materials()
    indices = att_indices or list(range(1, len(materials) + 1))
    out = []
    for idx in indices:
        entry, path = _resolve_attachment(materials, idx)
        pages: list[dict[str, Any]] = []
        headings: list[dict[str, Any]] = []
        total = 0
        with path.open(encoding="utf-8", errors="replace") as fh:
            for total, raw in enumerate(fh, 1):
                s = raw.strip()
                m = _PAGE_MARKER_RE.search(s)
                if m:
                    pno = int(m.group(1) or m.group(2))
                    if pages:
                        pages[-1]["end_line"] = total - 1
                    pages.append({"page": pno, "start_line": total, "end_line": total, "preview": ""})
                elif s.startswith("#"):
                    headings.append({"line": total, "title": _strip_inline_html(s)[:100]})
                    if pages and not pages[-1]["preview"]:
                        pages[-1]["preview"] = _strip_inline_html(s)[:80]
                elif s and s != "---" and pages and not pages[-1]["preview"]:
                    pages[-1]["preview"] = _strip_inline_html(s)[:80]
        if pages:
            pages[-1]["end_line"] = total
        out.append({
            "index": idx,
            "name": entry["name"],
            "total_lines": total,
            "page_count": len(pages),
            "pages": pages,
            "headings": headings[:120],
        })
    return out


def extract_tables(index: int, start: int = 1, end: int | None = None) -> list[dict[str, Any]]:
    """抽取附件指定行区间内所有 HTML <table>（含残表 <tr><td>）为结构化二维数组。"""
    lines = read_lines(index, start, end)
    tables: list[dict[str, Any]] = []
    i = 0
    n = len(lines)
    while i < n:
        ln, text = lines[i]
        low = text.lower()
        if "<table" in low:
            buf = [text]
            j = i
            while "\n".join(buf).lower().count("<table") > "\n".join(buf).lower().count("</table") and j + 1 < n:
                j += 1
                buf.append(lines[j][1])
            block = "\n".join(buf)
            end_ln = lines[j][0]
            for m in _FULL_TABLE_RE.finditer(block):
                rows = _parse_html_rows(m.group(0))
                if rows:
                    tables.append({"start_line": ln, "end_line": end_ln, "row_count": len(rows), "rows": rows})
            i = j + 1
            continue
        if "<tr" in low:
            buf = [text]
            j = i
            while j + 1 < n and ("<tr" in lines[j + 1][1].lower() or "<td" in lines[j + 1][1].lower() or "</tr" in lines[j + 1][1].lower()):
                j += 1
                buf.append(lines[j][1])
            rows = _parse_html_rows("\n".join(buf))
            if rows:
                tables.append({"start_line": ln, "end_line": lines[j][0], "row_count": len(rows), "rows": rows})
            i = j + 1
            continue
        i += 1
    return tables


def grep_materials(
    pattern: str,
    att_indices: list[int] | None = None,
    use_regex: bool = False,
    context: int = 0,
    limit: int = 120,
) -> dict[str, Any]:
    """跨附件检索关键词或正则，返回物理页码、行号与去标签原文。"""
    materials = _load_materials()
    indices = att_indices or list(range(1, len(materials) + 1))
    rx = re.compile(pattern if use_regex else re.escape(pattern), re.IGNORECASE)
    hits: list[dict[str, Any]] = []
    truncated = False

    for idx in indices:
        entry, path = _resolve_attachment(materials, idx)
        all_lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        cur_page: int | None = None
        for i, raw in enumerate(all_lines):
            m_pg = _PAGE_MARKER_RE.search(raw)
            if m_pg:
                cur_page = int(m_pg.group(1) or m_pg.group(2))
            cleaned = _strip_inline_html(raw)
            if rx.search(raw) or rx.search(cleaned):
                if len(hits) >= limit:
                    truncated = True
                    break
                item: dict[str, Any] = {
                    "att": idx,
                    "page": cur_page,
                    "line": i + 1,
                    "text": cleaned[:300],
                }
                if context > 0:
                    lo = max(0, i - context)
                    hi = min(len(all_lines), i + context + 1)
                    item["context"] = [
                        {"line": k + 1, "text": _strip_inline_html(all_lines[k])[:240]}
                        for k in range(lo, hi)
                    ]
                hits.append(item)
        if truncated:
            break
    return {"pattern": pattern, "count": len(hits), "truncated": truncated, "hits": hits}


# ---------------------------------------------------------------------------
# 模块 2：高精度财务与日期确定性数学原语（零硬编码法条/利率假设）
# ---------------------------------------------------------------------------

def _to_dec(val: Any) -> Decimal:
    if isinstance(val, Decimal):
        return val
    return Decimal(str(val))


def _to_date(val: str | _dt.date) -> _dt.date:
    if isinstance(val, _dt.date):
        return val
    return _dt.date.fromisoformat(str(val).strip())


def round_half_up(val: Any, digits: int = 2) -> float:
    """精确 Decimal 四舍五入（规避浮点银行家舍入误差）。"""
    q = Decimal("1") if digits == 0 else Decimal("1." + "0" * digits)
    res = _to_dec(val).quantize(q, rounding=ROUND_HALF_UP)
    return float(res) if digits > 0 else int(res)


def days_between(start: str | _dt.date, end: str | _dt.date, inclusive: bool = False) -> int:
    """精确日历天数差；inclusive=True 时含首尾两日。"""
    delta = (_to_date(end) - _to_date(start)).days + (1 if inclusive else 0)
    return max(0, delta)


def add_days(d: str | _dt.date, days: int) -> str:
    return (_to_date(d) + _dt.timedelta(days=days)).isoformat()


def date_segments(
    principal: Any,
    start: str | _dt.date,
    end: str | _dt.date,
    schedule: Sequence[tuple[str | _dt.date, Any]],
    basis: int = 365,
    inclusive: bool = False,
) -> dict[str, Any]:
    """
    通用分段利率按日计息器（作者传入已核实利率表 [(生效日, 年利率小数如0.0385), ...]）。
    同时返回合并后四舍五入（sum_then_round）与分段四舍五入后相加（round_then_sum）双口径。
    """
    p = _to_dec(principal)
    s_dt = _to_date(start)
    e_dt = _to_date(end) + (_dt.timedelta(days=1) if inclusive else _dt.timedelta(days=0))
    if e_dt <= s_dt or not schedule:
        return {"total_days": 0, "sum_then_round": 0.0, "round_then_sum": 0.0, "segments": []}
    sched = sorted(((_to_date(d), _to_dec(r)) for d, r in schedule), key=lambda x: x[0])
    basis_d = _to_dec(basis)
    segs = []
    exact_sum = Decimal("0")
    rounded_sum = Decimal("0")
    total_days = 0
    for idx, (eff, rate) in enumerate(sched):
        nxt = sched[idx + 1][0] if idx + 1 < len(sched) else e_dt
        lo = max(s_dt, eff)
        hi = min(e_dt, nxt)
        if hi <= lo:
            continue
        days = (hi - lo).days
        exact = p * Decimal(days) * rate / basis_d
        seg_r = exact.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        exact_sum += exact
        rounded_sum += seg_r
        total_days += days
        segs.append({
            "from": lo.isoformat(),
            "to_exclusive": hi.isoformat(),
            "days": days,
            "rate": float(rate),
            "exact": float(exact),
            "rounded": float(seg_r),
        })
    return {
        "total_days": total_days,
        "sum_then_round": float(exact_sum.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "round_then_sum": float(rounded_sum),
        "segments": segs,
    }


def tiered_fee(amount: Any, brackets: Sequence[tuple[Any, Any, Any]]) -> float:
    """
    通用分段超额累进费率计算器。
    brackets: [(该档上限金额或None表示无上限, 边际费率小数, 该档固定加额或0), ...] 按上限升序。
    若某档费率==0，则取固定额；否则按区间增量 * 费率 + 固定额累加。
    """
    amt = _to_dec(amount)
    if amt <= 0:
        return 0.0
    total = Decimal("0")
    prev_cap = Decimal("0")
    for cap, rate, fixed in brackets:
        rate_d = _to_dec(rate)
        fixed_d = _to_dec(fixed)
        if cap is None:
            span = max(Decimal("0"), amt - prev_cap)
            total += span * rate_d + fixed_d
            break
        cap_d = _to_dec(cap)
        if amt <= prev_cap:
            break
        if rate_d == 0:
            total += fixed_d
        else:
            span = min(amt, cap_d) - prev_cap
            if span > 0:
                total += span * rate_d + fixed_d
        prev_cap = cap_d
        if amt <= cap_d:
            break
    return float(total.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def waterfall(
    principal: Any,
    events: Sequence[dict[str, Any]],
    initial_interest: Any = 0,
    initial_fee: Any = 0,
    order: Sequence[str] = ("fee", "interest", "principal"),
) -> dict[str, Any]:
    """
    通用清偿瀑布抵充计算器。
    每条 event: {"date": "...", "accrued_interest": 0, "accrued_fee": 0, "payment": 1000, "note": "..."}。
    按 order 顺序逐项扣减，返回逐笔台账与最终结余。
    """
    bal = {
        "fee": _to_dec(initial_fee),
        "interest": _to_dec(initial_interest),
        "principal": _to_dec(principal),
    }
    ledger = []
    overpaid = Decimal("0")
    for ev in events:
        bal["interest"] += _to_dec(ev.get("accrued_interest", 0))
        bal["fee"] += _to_dec(ev.get("accrued_fee", 0))
        pay = _to_dec(ev.get("payment", 0))
        paid = {}
        rem = pay
        for bucket in order:
            take = min(bal[bucket], rem)
            bal[bucket] -= take
            rem -= take
            paid[bucket] = float(take.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
        overpaid += rem
        ledger.append({
            "date": ev.get("date", ""),
            "payment": float(pay.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
            "paid": paid,
            "surplus": float(rem.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
            "balance": {k: float(v.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)) for k, v in bal.items()},
            "note": ev.get("note", ""),
        })
    return {
        "final_balance": {k: float(v.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)) for k, v in bal.items()},
        "total_surplus": float(overpaid.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
        "ledger": ledger,
    }


# ---------------------------------------------------------------------------
# 模块 3：轻量工作簿声明构造与内存自动缓存回填
# ---------------------------------------------------------------------------

def F(formula: str, cached_value: Any = None) -> dict[str, Any]:
    """构造 reference_files 公式单元格；cached_value 可留空后统一用 fill_cache() 精确回填。"""
    expr = formula if formula.startswith("=") else "=" + formula
    if isinstance(cached_value, Decimal):
        cached_value = float(cached_value)
    return {"formula": expr, "cached_value": cached_value}


def sheet(name: str, columns: str | Sequence[str], rows: Sequence[Sequence[Any]]) -> dict[str, Any]:
    """构造工作表对象，立即校验列宽一致性与非空列名。"""
    cols = columns.split() if isinstance(columns, str) else list(columns)
    if not cols or len(set(cols)) != len(cols):
        raise ValueError(f"工作表 {name!r} 列名无效或存在重复")
    out_rows = []
    for idx, row in enumerate(rows, 2):
        row_list = [float(x) if isinstance(x, Decimal) else x for x in row]
        if len(row_list) != len(cols):
            raise ValueError(f"工作表 {name!r} 第 {idx} 行列数={len(row_list)}，与 columns({len(cols)}) 不符")
        out_rows.append(row_list)
    return {"name": name, "columns": cols, "rows": out_rows}


def book(
    name: str,
    *sheets: dict[str, Any],
    pdf: bool = False,
    internal_review: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构造 .xlsx 工作簿声明（自动补 .xlsx 后缀）。"""
    fname = name if name.endswith(".xlsx") else f"{name}.xlsx"
    res: dict[str, Any] = {"name": fname, "pdf": bool(pdf), "sheets": list(sheets)}
    if internal_review is not None:
        if pdf:
            raise ValueError("带 internal_review 的工作簿 pdf 必须为 False")
        res["internal_review"] = internal_review
    return res


def fill_cache(books: dict[str, Any] | list[dict[str, Any]]) -> dict[str, Any]:
    """
    在内存中用 Excel AST 引擎全表求值并自动回填每个公式单元格的 cached_value。
    遇任何 Excel 错误码（#VALUE!/#REF!/#DIV/0! 等）立即抛错定位，杜绝手算缓存误差。
    """
    target_list = [books] if isinstance(books, dict) else list(books)
    ovc = _load_ooxml_core()
    filled = 0
    for rf in target_list:
        ev = _build_in_memory_evaluator(ovc, rf["name"], rf["sheets"])
        for sh in rf["sheets"]:
            sname = sh["name"]
            for ridx, row in enumerate(sh["rows"], 2):
                for cidx, cell in enumerate(row, 1):
                    if not (isinstance(cell, dict) and "formula" in cell):
                        continue
                    coord = f"{ovc.index_to_col(cidx)}{ridx}"
                    val = ev.evaluate_cell(sname, coord)
                    if ovc.is_excel_error(val):
                        raise ValueError(f"{rf['name']}!{sname}!{coord} 公式 {cell['formula']!r} 求值报错: {val}")
                    cell["cached_value"] = _normalize_json_value(val)
                    filled += 1
    return {"ok": True, "filled_formulas": filled}


# ---------------------------------------------------------------------------
# 模块 4：分件正文与段号自动索引组装器（彻底消灭人工数段号与批注自引用）
# ---------------------------------------------------------------------------

class DocPack:
    """
    自动汇总多份 .docx 正文、internal_review 独立意见段与文末工作簿说明尾节：
    - `add_doc(name, content, pdf=False, track_changes=False, comments=None)`
      其中 `comments` 为 `[(本件内1-based段号, 意见文本), ...]`；
    - `add_trailing_note(content)` 追加文末独立说明节（绝不混入任何 .docx 的 paragraphs）；
    - `build()` 返回 `(reference_answer, docx_reference_files)`。
    """

    def __init__(self) -> None:
        self._docs: list[dict[str, Any]] = []
        self._trailing: list[str] = []

    @staticmethod
    def _split_paras(content: str | Sequence[str]) -> list[str]:
        if isinstance(content, str):
            return reference_paragraphs(content)
        out: list[str] = []
        for item in content:
            out.extend(reference_paragraphs(str(item)))
        return out

    def add_doc(
        self,
        name: str,
        content: str | Sequence[str],
        *,
        pdf: bool = False,
        track_changes: bool = False,
        comments: Sequence[tuple[int, str]] | None = None,
    ) -> "DocPack":
        fname = name if name.endswith(".docx") else f"{name}.docx"
        paras = self._split_paras(content)
        if not paras:
            raise ValueError(f"{fname} 正文不能为空")
        comment_list = list(comments or [])
        if (track_changes or comment_list) and pdf:
            raise ValueError(f"{fname} 含 internal_review 时 pdf 必须为 False")
        self._docs.append({
            "name": fname,
            "pdf": bool(pdf),
            "paras": paras,
            "track_changes": bool(track_changes),
            "comments": comment_list,
        })
        return self

    def add_trailing_note(self, content: str | Sequence[str]) -> "DocPack":
        self._trailing.extend(self._split_paras(content))
        return self

    def build(self) -> tuple[str, list[dict[str, Any]]]:
        all_paras: list[str] = []
        doc_entries: list[dict[str, Any]] = []
        pending_reviews: list[tuple[dict[str, Any], list[int], list[tuple[int, str]]]] = []

        for d in self._docs:
            start = len(all_paras) + 1
            all_paras.extend(d["paras"])
            para_ids = list(range(start, len(all_paras) + 1))
            entry: dict[str, Any] = {"name": d["name"], "pdf": d["pdf"], "paragraphs": para_ids}
            doc_entries.append(entry)
            if d["track_changes"] or d["comments"]:
                pending_reviews.append((entry, para_ids, d["comments"]))

        # 所有 internal_review 批注意见独立追加在各正式 .docx 正文之后，杜绝自引用或跨件污染
        for entry, para_ids, comments in pending_reviews:
            resolved_comments = []
            seen_targets: set[int] = set()
            for rel_idx, note_text in comments:
                if not (1 <= rel_idx <= len(para_ids)):
                    raise ValueError(f"{entry['name']} 批注段号 {rel_idx} 超出本件段数 {len(para_ids)}")
                abs_target = para_ids[rel_idx - 1]
                if abs_target in seen_targets:
                    raise ValueError(f"{entry['name']} 第 {rel_idx} 段存在重复批注")
                seen_targets.add(abs_target)
                note_clean = str(note_text).strip()
                if not note_clean:
                    raise ValueError(f"{entry['name']} 第 {rel_idx} 段批注内容为空")
                all_paras.append(note_clean)
                note_abs = len(all_paras)
                resolved_comments.append({"paragraph": abs_target, "note_paragraph": note_abs})
            entry["internal_review"] = {
                "track_changes": True if not resolved_comments else bool(
                    next(x["track_changes"] for x in self._docs if x["name"] == entry["name"])
                ),
                "comments": resolved_comments,
            }

        all_paras.extend(self._trailing)
        return "\n\n".join(all_paras), doc_entries


# ---------------------------------------------------------------------------
# init & guide：合并初始化与 6 模块速查指南
# ---------------------------------------------------------------------------

TOOLKIT_QUICKSTART = {
    "1_read": "author_work.py pages | clean 1:1-200 2 | tables 1:100-200 --json | grep 金额",
    "2_math": "import author_work as w -> w.round_half_up / w.days_between / w.date_segments(双口径) / w.tiered_fee / w.waterfall",
    "3_xlsx": "wb = w.book('台账', w.sheet('明细', '列1 列2', rows)); w.fill_cache(wb)  # 自动回填全部公式 cached_value",
    "4_docs": "p = w.DocPack().add_doc('意见.docx', text).add_trailing_note(note); ans, docs = p.build()  # 自动算段号与批注段",
    "5_verify": "author_work.py verify [result.json] [--probe probe.json]  # 一次跑完 Schema+锚点+65函数+AST全表重算+动态扰动",
    "6_more": "author_work.py guide  # 打印完整命令行与 Python API 签名速查",
}


def cmd_init() -> dict[str, Any]:
    inp_path = INPUT / "input.json"
    deliv_path = INPUT / "delivery.json"
    inp = json.loads(inp_path.read_text(encoding="utf-8"))
    deliv = json.loads(deliv_path.read_text(encoding="utf-8")) if deliv_path.is_file() else {}
    qid = str(inp.get("question_id") or "")
    memo_name = f"design-memo-{hashlib.sha256(qid.encode('utf-8')).hexdigest()}.json" if qid else ""
    memo_path = str(OUTPUT / memo_name) if memo_name else ""

    attachments = []
    for idx, m in enumerate(inp.get("materials") or [], 1):
        att_path = INPUT / "attachments" / f"附件{idx}.txt"
        lines = 0
        page_count = 0
        has_html = False
        sha_ok = False
        if att_path.is_file() and not att_path.is_symlink():
            raw_bytes = att_path.read_bytes()
            sha_ok = hashlib.sha256(raw_bytes).hexdigest() == m.get("sha256")
            text = raw_bytes.decode("utf-8", errors="replace")
            for line in text.splitlines():
                lines += 1
                if not has_html and "<table" in line.lower():
                    has_html = True
                if _PAGE_MARKER_RE.search(line):
                    page_count += 1
        attachments.append({
            "index": idx,
            "name": m.get("name"),
            "id": m.get("id"),
            "path": m.get("path"),
            "size_bytes": m.get("size_bytes"),
            "sha256_ok": sha_ok,
            "lines": lines,
            "pages": page_count,
            "has_html_table": has_html,
        })

    skill_dir = None
    for cand in (INPUT / "project-context" / "skill", INPUT / "rules" / "skill"):
        if cand.is_dir():
            skill_dir = str(cand)
            break

    schema = deliv.get("schema") if isinstance(deliv.get("schema"), dict) else {}
    return {
        "question_id": qid,
        "project_name": inp.get("project_name"),
        "authoring_direction": inp.get("authoring_direction"),
        "source_files": inp.get("source_files") or [],
        "attachments": attachments,
        "skill_dir": skill_dir,
        "delivery": {
            "result_path": deliv.get("result_path"),
            "document_path": deliv.get("document_path"),
            "solution_anchors": bool(deliv.get("solution_anchors")),
            "registered_tool_names": deliv.get("registered_tool_names") or [],
            "memo_path": memo_path,
            "schema_required": schema.get("required") or [],
            "check_command": deliv.get("check_command"),
            "render_command": deliv.get("render_command"),
        },
        "toolkit_quickstart": TOOLKIT_QUICKSTART,
    }


def cmd_guide() -> str:
    return "\n".join([
        "=== author_work.py 6 模块工具套装速查（零业务判断，纯确定性计算与结构核验）===",
        "1. 读卷与抽表（CLI：`python3 -B input/author_work.py <子命令>`）:",
        "   init                       # 一次取清单、契约、SHA核验、行数/页数与备忘录路径",
        "   pages [1]                  # 列出所有【第N页】起止行号与首行摘要",
        "   clean 1:1-200 1:350-500 2  # 无损精简读：展开HTML表/散标签+折叠完全同文重扫并留原行号",
        "   tables 1:100-300 --json    # 把HTML表直接抽成二维数组 JSON",
        "   grep 金额 [--att 1] [--regex] [--context 1]",
        "2. 高精度财务与日期数学（Python：`sys.path.insert(0, '<input目录>'); import author_work as w`）:",
        "   w.round_half_up(x, 2) | w.days_between(d1, d2, inclusive=False) | w.add_days(d, n)",
        "   w.date_segments(principal, start, end, [(eff_date, annual_rate), ...], basis=365)  # 返回 sum_then_round & round_then_sum 双口径",
        "   w.tiered_fee(amount, [(cap, rate, fixed), ...]) | w.waterfall(principal, events, order=('fee','interest','principal'))",
        "3. 工作簿构造与自动缓存回填（精确签名，无需翻源码）:",
        "   w.sheet(name: str, columns: list[str] | str, rows: list[list[Any]]) -> dict",
        "   w.F(formula: str, cached_value: Any = None) -> dict   # 自动补前导 '='",
        "   w.book(name: str, *sheets: dict, pdf: bool = False, internal_review: dict | None = None) -> dict  # 自动补 .xlsx；有 internal_review 时 pdf 须为 False",
        "   w.fill_cache(books: dict | list[dict]) -> {'ok': True, 'filled_formulas': int}  # 内存 Excel AST 自动填满 cached_value，遇 #REF!/#DIV/0! 等立即抛错",
        "4. 分件正文与段号自动索引（精确签名，无需翻源码）:",
        "   p = w.DocPack()",
        "   p.add_doc(name: str, content: str | list[str], *, pdf: bool = False, track_changes: bool = False, comments: list[tuple[int, str]] | None = None)",
        "     # 自动补 .docx；comments 中段号为本件 1-based 段号；track_changes 或 comments 非空时 pdf 须为 False",
        "   p.add_trailing_note(content: str | list[str])  # 工作簿等尾节说明，自动隔离在所有 docx 段号之后",
        "   reference_answer, docx_files = p.build()",
        "5. 组装、一键全量核验与扰动探针（CLI）:",
        "   verify [output/result.json] [--probe probe.json]  # Schema+Rubric分项与总分+工作簿表头+锚点+65函数+AST重算+扰动",
        "   assemble --parts draft.json --verify --probe probe.json | recalc --write-cache | project [文件名]",
        "   probe.json 格式: [{\"name\": \"场景名\", \"file\": \"表名.xlsx\", \"overrides\": {\"表名!B2\": 0}, \"watch\": [\"表名!D10\"]}]",
        "     # 单工作簿可省 file；overrides/watch 省略表名时默认首张表",
        "6. 解题锚点合步（CLI）:",
        "   python3 -B input/solution_anchors.py save --focus C1 C2 < patch.json  # 私记见 memo['notes']，当前版见 memo['solution_anchors'][-1]",
    ])


# ---------------------------------------------------------------------------
# 模块 5：完整 JSON Schema + 契约 + 锚点同步 + 65 函数确定性审计
# ---------------------------------------------------------------------------

def reference_paragraphs(text: str) -> list[str]:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    return [p for p in re.split(r"\n(?:[ \t]*\n)+", normalized) if p.strip()]


def _validate_json_schema(schema: dict[str, Any], value: Any, path: str, errors: list[str], limit: int = 30) -> None:
    if len(errors) >= limit or not isinstance(schema, dict):
        return
    if "anyOf" in schema:
        for branch in schema["anyOf"]:
            sub: list[str] = []
            _validate_json_schema(branch, value, path, sub, limit=1)
            if not sub:
                return
        errors.append(f"Schema {path}: 不匹配任何 anyOf 分支")
        return
    t = schema.get("type")
    if t == "object":
        if not isinstance(value, dict):
            errors.append(f"Schema {path}: 须为 object，实际={type(value).__name__}")
            return
        req = schema.get("required") or []
        for k in req:
            if k not in value:
                errors.append(f"Schema {path}: 缺少必填键 {k!r}")
        props = schema.get("properties") or {}
        if schema.get("additionalProperties") is False:
            extra = sorted(set(value.keys()) - set(props.keys()))
            if extra:
                errors.append(f"Schema {path}: 含不允许的额外键 {extra}")
        for k, v in value.items():
            if k in props:
                _validate_json_schema(props[k], v, f"{path}.{k}", errors, limit)
    elif t == "array":
        if not isinstance(value, list):
            errors.append(f"Schema {path}: 须为 array，实际={type(value).__name__}")
            return
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"Schema {path}: 元素数 {len(value)} < minItems {schema['minItems']}")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"Schema {path}: 元素数 {len(value)} > maxItems {schema['maxItems']}")
        if schema.get("uniqueItems"):
            seen_u = set()
            for x in value:
                k = json.dumps(x, sort_keys=True, ensure_ascii=False)
                if k in seen_u:
                    errors.append(f"Schema {path}: 含重复元素")
                    break
                seen_u.add(k)
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for idx, item in enumerate(value):
                _validate_json_schema(item_schema, item, f"{path}[{idx}]", errors, limit)
    elif t == "string":
        if not isinstance(value, str):
            errors.append(f"Schema {path}: 须为 string，实际={type(value).__name__}")
            return
        if "minLength" in schema and len(value) < schema["minLength"]:
            errors.append(f"Schema {path}: 长度 {len(value)} < minLength {schema['minLength']}")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errors.append(f"Schema {path}: 不满足正则 {schema['pattern']!r}")
    elif t == "integer":
        if not (isinstance(value, int) and not isinstance(value, bool)):
            errors.append(f"Schema {path}: 须为 integer，实际={value!r}")
            return
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"Schema {path}: {value} < minimum {schema['minimum']}")
    elif t == "number":
        if not (isinstance(value, (int, float)) and not isinstance(value, bool)):
            errors.append(f"Schema {path}: 须为 number，实际={value!r}")
            return
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"Schema {path}: {value} < minimum {schema['minimum']}")
    elif t == "boolean":
        if not isinstance(value, bool):
            errors.append(f"Schema {path}: 须为 boolean，实际={value!r}")
            return
    elif t == "null":
        if value is not None:
            errors.append(f"Schema {path}: 须为 null，实际={type(value).__name__}")
            return
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"Schema {path}: 值 {value!r} 不在允许枚举 {schema['enum']!r} 内")


def _is_nonempty_str(val: Any) -> bool:
    return isinstance(val, str) and bool(val.strip()) and not _ILLEGAL_XML_RE.search(val)


def _is_valid_text_cell(val: Any) -> bool:
    return (
        isinstance(val, str)
        and len(val) <= 30_000
        and not _ILLEGAL_XML_RE.search(val)
        and not _FORMULA_ERROR_RE.match(val.strip())
    )


def _is_valid_cached_value(val: Any) -> bool:
    if val is None or isinstance(val, bool):
        return True
    if isinstance(val, (int, float)):
        return math.isfinite(val)
    if isinstance(val, str):
        return _is_valid_text_cell(val)
    return False


def _validate_formula_cell(cell: dict[str, Any]) -> tuple[list[str], list[str]]:
    errs: list[str] = []
    warns: list[str] = []
    if set(cell.keys()) != {"formula", "cached_value"}:
        errs.append(f"公式单元格字段必须严格为 formula+cached_value，实际={sorted(cell.keys())}")
        return errs, warns
    formula = cell["formula"]
    cached = cell["cached_value"]
    if not _is_nonempty_str(formula):
        errs.append("公式文本为空或含非法 XML 控制符")
        return errs, warns
    if not _is_valid_cached_value(cached):
        errs.append(f"cached_value 无效或含错误码: {cached!r}")
    if cached is None:
        warns.append(f"公式 {formula!r} 的 cached_value 为 null，请填入实算值")
    expr = formula[1:] if formula.startswith("=") else formula
    if not expr.strip() or len(expr) > 8192 or re.search(r"[\x00-\x1f\[\]]", expr):
        errs.append(f"公式长度超限或含非法字符/外部工作簿引用: {formula!r}")
        return errs, warns
    stripped = _FORMULA_STR_OR_SHEET_RE.sub("0", expr)
    if re.search(r"[\"'|\\#]", stripped):
        errs.append(f"公式含非法引号或错误字面量: {formula!r}")
        return errs, warns
    for m in _FORMULA_CALL_RE.finditer(stripped):
        fn = m.group(1).upper()
        if fn not in ALLOWED_EXCEL_FUNCTIONS:
            errs.append(f"函数 {fn} 不在 65 函数白名单内: {formula!r}")
    if (
        isinstance(cached, (int, float))
        and not isinstance(cached, bool)
        and float(cached).is_integer()
        and 30000 <= cached <= 65000
        and _DATE_FUNC_RE.search(expr)
        and not _TEXT_FUNC_RE.search(expr)
        and not re.search(r"[*/]|ROUND\s*\(", expr, re.IGNORECASE)
    ):
        warns.append(f"日期公式 {formula!r} 缓存为 Excel 序列号 {cached}，展示日期建议用 TEXT(...,\"yyyy-mm-dd\")")
    return errs, warns


def _resolve_result_path(path_arg: str | None) -> Path:
    if path_arg:
        return Path(path_arg)
    deliv_path = INPUT / "delivery.json"
    if deliv_path.is_file():
        rp = json.loads(deliv_path.read_text(encoding="utf-8")).get("result_path")
        if rp:
            p = Path(rp)
            return p if p.is_absolute() else (INPUT.parent / p)
    return OUTPUT / "result.json"


def check_result(result_path: Path | None = None, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []
    if payload is None:
        rp = result_path or _resolve_result_path(None)
        if not rp.is_file():
            return {"ok": False, "errors": [f"结果文件不存在: {rp}"], "warnings": [], "summary": {}}
        try:
            payload = json.loads(rp.read_text(encoding="utf-8"))
        except Exception as err:
            return {"ok": False, "errors": [f"JSON 解析失败: {err}"], "warnings": [], "summary": {}}
    if not isinstance(payload, dict):
        return {"ok": False, "errors": ["result.json 顶层须为 JSON 对象"], "warnings": [], "summary": {}}

    # 1. delivery.json 完整递归 JSON Schema & registered_tool_names 校验
    deliv_path = INPUT / "delivery.json"
    deliv: dict[str, Any] = {}
    if deliv_path.is_file():
        deliv = json.loads(deliv_path.read_text(encoding="utf-8"))
        schema = deliv.get("schema")
        if isinstance(schema, dict):
            _validate_json_schema(schema, payload, "$", errors)
        reg_tools = deliv.get("registered_tool_names")
        req_tools = (payload.get("answer_requirements") or {}).get("tools") if isinstance(payload.get("answer_requirements"), dict) else None
        if isinstance(reg_tools, list) and isinstance(req_tools, list):
            bad_tools = [t for t in req_tools if t not in set(reg_tools)]
            if bad_tools:
                errors.append(f"answer_requirements.tools 含未注册工具: {bad_tools}")

    # 2. attachment_ids 检查
    inp_path = INPUT / "input.json"
    qid = ""
    if inp_path.is_file():
        inp_data = json.loads(inp_path.read_text(encoding="utf-8"))
        qid = str(inp_data.get("question_id") or "")
        if "attachment_ids" in payload:
            inp_ids = {m["id"] for m in inp_data.get("materials") or []}
            att_ids = payload.get("attachment_ids")
            if not isinstance(att_ids, list) or not att_ids:
                errors.append("attachment_ids 须为非空数组")
            else:
                unknown = [i for i in att_ids if i not in inp_ids]
                if unknown:
                    errors.append(f"attachment_ids 含清单外 ID: {unknown}")

    # 3. rubric 结构与总分检查
    rubric = payload.get("rubric")
    rubric_summary: dict[str, Any] = {}
    if isinstance(rubric, list):
        rubric_summary["count"] = len(rubric)
        if not rubric:
            errors.append("rubric 不能为空")
        seen_rids: set[str] = set()
        scores: list[int | float] = []
        rubric_items_summary: list[dict[str, Any]] = []
        has_max_score = any(isinstance(r, dict) and "max_score" in r for r in rubric)
        for idx, item in enumerate(rubric, 1):
            if not isinstance(item, dict):
                errors.append(f"rubric[{idx}] 非对象")
                continue
            rid = item.get("id")
            if not _is_nonempty_str(rid):
                errors.append(f"rubric[{idx}] 缺少有效 id")
            elif rid in seen_rids:
                errors.append(f"rubric id 重复: {rid}")
            else:
                seen_rids.add(rid)
            if has_max_score:
                ms = item.get("max_score")
                if not isinstance(ms, (int, float)) or isinstance(ms, bool):
                    errors.append(f"rubric[{rid or idx}] max_score 非数值: {ms!r}")
                else:
                    scores.append(ms)
                    rubric_items_summary.append({"id": str(rid or idx), "max_score": ms})
                    if not float(ms).is_integer():
                        errors.append(f"rubric[{rid or idx}] max_score 非整数: {ms}")
                    elif ms < 3 or ms > 12:
                        warnings.append(f"rubric[{rid or idx}] max_score={ms} 超出常规 3-12 分区间")
        if has_max_score and scores:
            total_score = sum(scores)
            rubric_summary["sum"] = total_score
            rubric_summary["min"] = min(scores)
            rubric_summary["max"] = max(scores)
            rubric_summary["items"] = rubric_items_summary
            if abs(total_score - 100) > 1e-9:
                errors.append(f"rubric 总分={total_score}，须等于 100")

    # 4. reference_answer 与 reference_files 严格结构校验
    ref_answer = payload.get("reference_answer")
    parts = reference_paragraphs(ref_answer) if isinstance(ref_answer, str) else []
    ref_files = payload.get("reference_files")
    file_summaries: list[dict[str, Any]] = []
    mapped_doc_paras: set[int] = set()
    mapped_note_paras: set[int] = set()

    if ref_files is not None:
        if not isinstance(ref_files, list):
            errors.append("reference_files 须为数组")
        else:
            seen_names: set[str] = set()
            has_xlsx = any(isinstance(rf, dict) and "sheets" in rf for rf in ref_files)
            docx_para_sets: list[tuple[str, set[int]]] = []
            review_notes: list[tuple[str, str, int]] = []

            if isinstance(ref_answer, str) and has_xlsx:
                tab_lines = [ln for ln, s in enumerate(ref_answer.splitlines(), 1) if s.count("\t") >= 2]
                if tab_lines:
                    warnings.append(f"reference_answer 含 {len(tab_lines)} 行制表符表格（首行 L{tab_lines[0]}），已配 .xlsx 时建议改走工作簿")

            for fidx, rf in enumerate(ref_files, 1):
                if not isinstance(rf, dict):
                    errors.append(f"reference_files[{fidx}] 非对象")
                    continue
                is_doc = "paragraphs" in rf
                is_book = "sheets" in rf
                has_review = "internal_review" in rf
                expected_keys = {"name", "pdf"} | ({"internal_review"} if has_review else set()) | (
                    {"paragraphs"} if is_doc else ({"sheets"} if is_book else set())
                )
                if "properties" in rf:
                    expected_keys.add("properties")
                    props = rf["properties"]
                    if (not isinstance(props, dict) or set(props) != {"title", "subject", "description"}
                            or not all(_is_nonempty_str(v) and v.isprintable() for v in props.values())):
                        errors.append(f"reference_files[{fidx}].properties 仅接受 title、subject、description 非空单行文本")
                if is_doc == is_book or set(rf.keys()) != expected_keys:
                    errors.append(f"reference_files[{fidx}] 字段组合无效: {sorted(rf.keys())}")
                    continue
                name = rf.get("name")
                pdf = rf.get("pdf")
                if (
                    not _is_nonempty_str(name)
                    or not isinstance(pdf, bool)
                    or name != name.strip()
                    or name.startswith(".")
                    or name.startswith("~$")
                    or _FILENAME_INVALID_RE.search(name)
                    or len(name.encode("utf-8")) > 255
                    or not name.endswith(".docx" if is_doc else ".xlsx")
                ):
                    errors.append(f"reference_files[{fidx}] 文件名/扩展名/pdf 标志无效: {name!r}, pdf={pdf!r}")
                    continue
                if has_review and pdf is not False:
                    errors.append(f"{name}: internal_review 存在时 pdf 必须为 false")
                for out_name in ([name, name[:-5] + ".pdf"] if pdf else [name]):
                    key = out_name.lower()
                    if key in seen_names:
                        errors.append(f"标答文件或印本重名: {out_name}")
                    seen_names.add(key)

                if is_doc:
                    paras = rf.get("paragraphs")
                    if not parts:
                        errors.append(f"{name}: reference_answer 为空，无法映射 paragraphs")
                    elif not isinstance(paras, list) or not all(
                        isinstance(i, int) and not isinstance(i, bool) and 1 <= i <= len(parts) for i in paras
                    ):
                        errors.append(f"{name}: paragraphs 含越界或非整数段号（总段数 {len(parts)}）")
                    else:
                        if not paras and (len(ref_files) > 1 or has_xlsx):
                            warnings.append(f"{name}: 多件或含工作簿时 paragraphs 为空 [] 会导入整篇标答正文")
                        if len(paras) != len(set(paras)):
                            warnings.append(f"{name}: paragraphs 含重复段号")
                        para_set = set(paras)
                        mapped_doc_paras |= para_set
                        docx_para_sets.append((name, para_set))
                        if has_review:
                            rev = rf["internal_review"]
                            if (
                                not isinstance(rev, dict)
                                or set(rev.keys()) != {"track_changes", "comments"}
                                or not isinstance(rev.get("track_changes"), bool)
                                or not isinstance(rev.get("comments"), list)
                                or (not rev["comments"] and not rev["track_changes"])
                            ):
                                errors.append(f"{name}: internal_review 结构无效")
                            else:
                                c_targets: set[int] = set()
                                for cidx, c in enumerate(rev["comments"], 1):
                                    if not isinstance(c, dict) or set(c.keys()) != {"paragraph", "note_paragraph"}:
                                        errors.append(f"{name}: comments[{cidx}] 字段无效")
                                        continue
                                    p_no, n_no = c["paragraph"], c["note_paragraph"]
                                    if not (isinstance(p_no, int) and not isinstance(p_no, bool) and 1 <= p_no <= len(parts)):
                                        errors.append(f"{name}: comments[{cidx}] paragraph={p_no} 越界")
                                        continue
                                    if (paras and p_no not in para_set) or paras.count(p_no) > 1 or p_no in c_targets:
                                        errors.append(f"{name}: comments[{cidx}] paragraph={p_no} 须对应本件唯一选中段落且每段一条")
                                    c_targets.add(p_no)
                                    if not (isinstance(n_no, int) and not isinstance(n_no, bool) and 1 <= n_no <= len(parts)):
                                        errors.append(f"{name}: comments[{cidx}] note_paragraph={n_no} 越界")
                                        continue
                                    if p_no == n_no:
                                        errors.append(f"{name}: comments[{cidx}] paragraph 与 note_paragraph 同段 ({p_no})")
                                    if n_no in para_set:
                                        errors.append(f"{name}: comments[{cidx}] note_paragraph={n_no} 被同时收入本件正文 paragraphs，批注段须与正文分离")
                                    mapped_note_paras.add(n_no)
                                    review_notes.append((name, f"P{p_no}", n_no))
                    file_summaries.append({
                        "name": name,
                        "type": "docx",
                        "pdf": pdf,
                        "paragraphs": len(paras) if isinstance(paras, list) else 0,
                        "internal_review": has_review,
                    })
                else:
                    sheets = rf.get("sheets")
                    formula_cnt = 0
                    if not isinstance(sheets, list) or not (1 <= len(sheets) <= 200):
                        errors.append(f"{name}: sheets 须有 1 至 200 张工作表")
                        continue
                    sh_names: set[str] = set()
                    sh_map: dict[str, dict[str, Any]] = {}
                    for sidx, sh in enumerate(sheets, 1):
                        if not isinstance(sh, dict) or set(sh.keys()) != {"name", "columns", "rows"}:
                            errors.append(f"{name}: sheets[{sidx}] 字段无效")
                            continue
                        sname = sh["name"]
                        if (
                            not _is_nonempty_str(sname)
                            or len(sname) > 31
                            or sname != sname.strip()
                            or _SHEET_INVALID_RE.search(sname)
                            or sname.lower() in sh_names
                        ):
                            errors.append(f"{name}: 工作表名无效或重名: {sname!r}")
                            continue
                        sh_names.add(sname.lower())
                        sh_map[sname] = sh
                        cols = sh["columns"]
                        rows = sh["rows"]
                        if (
                            not isinstance(cols, list)
                            or not cols
                            or len(cols) > 16_384
                            or not all(_is_nonempty_str(c) and len(c) <= 30_000 for c in cols)
                            or len(set(cols)) != len(cols)
                        ):
                            errors.append(f"{name}!{sname}: 列名无效或重复")
                            continue
                        if not isinstance(rows, list) or not rows or len(rows) >= 1_048_576:
                            errors.append(f"{name}!{sname}: 行结构无效")
                            continue
                        for ridx, row in enumerate(rows, 2):
                            if not isinstance(row, list) or len(row) != len(cols):
                                errors.append(f"{name}!{sname} 第 {ridx} 行列宽与 columns({len(cols)}) 不符")
                                continue
                            for cidx, cell in enumerate(row, 1):
                                if cell is None or isinstance(cell, bool):
                                    continue
                                if isinstance(cell, (int, float)):
                                    if not math.isfinite(cell):
                                        errors.append(f"{name}!{sname} R{ridx}C{cidx} 含非有限数")
                                    continue
                                if isinstance(cell, str):
                                    if not _is_valid_text_cell(cell):
                                        errors.append(f"{name}!{sname} R{ridx}C{cidx} 文本无效或含错误码: {cell!r}")
                                    continue
                                if isinstance(cell, dict):
                                    formula_cnt += 1
                                    ce, cw = _validate_formula_cell(cell)
                                    errors.extend(f"{name}!{sname} R{ridx}C{cidx}: {x}" for x in ce)
                                    warnings.extend(f"{name}!{sname} R{ridx}C{cidx}: {x}" for x in cw)
                                else:
                                    errors.append(f"{name}!{sname} R{ridx}C{cidx} 数据类型不支持: {type(cell).__name__}")
                    if has_review:
                        rev = rf["internal_review"]
                        if not isinstance(rev, dict) or set(rev.keys()) != {"comments"} or not isinstance(rev["comments"], list) or not rev["comments"]:
                            errors.append(f"{name}: 工作簿 internal_review 无效")
                        else:
                            seen_cells: set[tuple[str, int, int]] = set()
                            for cidx, c in enumerate(rev["comments"], 1):
                                if not isinstance(c, dict) or set(c.keys()) != {"sheet", "row", "column", "note_paragraph"}:
                                    errors.append(f"{name}: comments[{cidx}] 字段无效")
                                    continue
                                sname, r_no, col_no, n_no = c["sheet"], c["row"], c["column"], c["note_paragraph"]
                                sh = sh_map.get(sname)
                                if not sh or not (isinstance(r_no, int) and 1 <= r_no <= len(sh["rows"]) + 1) or not (isinstance(col_no, int) and 1 <= col_no <= len(sh["columns"])):
                                    errors.append(f"{name}: comments[{cidx}] 表名或行列越界")
                                    continue
                                key = (sname, r_no, col_no)
                                if key in seen_cells:
                                    errors.append(f"{name}: comments[{cidx}] 单元格批注重复 {key}")
                                seen_cells.add(key)
                                if not (isinstance(n_no, int) and 1 <= n_no <= len(parts)):
                                    errors.append(f"{name}: comments[{cidx}] note_paragraph={n_no} 越界")
                                    continue
                                mapped_note_paras.add(n_no)
                                review_notes.append((name, f"{sname}!R{r_no}C{col_no}", n_no))
                    file_summaries.append({
                        "name": name,
                        "type": "xlsx",
                        "pdf": pdf,
                        "sheets": len(sheets),
                        "sheet_headers": [
                            {
                                "name": s["name"],
                                "columns": s["columns"],
                                "rows": len(s["rows"]),
                            }
                            for s in sheets
                            if isinstance(s, dict) and isinstance(s.get("name"), str) and isinstance(s.get("columns"), list) and isinstance(s.get("rows"), list)
                        ],
                        "formulas": formula_cnt,
                        "internal_review": has_review,
                    })

            for src_name, anchor, n_no in review_notes:
                for doc_name, pset in docx_para_sets:
                    if doc_name != src_name and n_no in pset:
                        warnings.append(f"{src_name} 批注({anchor})引用的意见段 P{n_no} 同时出现在另一文档 {doc_name} 正文 paragraphs 中")

    # 5. design-memo 冻结与卡片/去向同步检查（仅在存在本地备忘录时提示）
    memo_summary: dict[str, Any] | None = None
    if deliv.get("solution_anchors") and qid:
        memo_path = OUTPUT / f"design-memo-{hashlib.sha256(qid.encode('utf-8')).hexdigest()}.json"
        if memo_path.is_file() and not memo_path.is_symlink():
            try:
                memo = json.loads(memo_path.read_text(encoding="utf-8"))
                anchors = memo.get("solution_anchors") or []
                if anchors:
                    cur = anchors[-1]
                    cards = set((cur.get("cards") or {}).keys())
                    links = set((cur.get("links") or {}).keys())
                    unlinked = sorted(cards - links)
                    memo_summary = {
                        "version": len(anchors),
                        "frozen": bool(cur.get("frozen")),
                        "cards": len(cards),
                        "links": len(links),
                        "unlinked_cards": unlinked,
                    }
                    if not cur.get("frozen"):
                        warnings.append("design-memo 当前版本尚未 freeze")
                    if unlinked:
                        warnings.append(f"design-memo 有未建 links 的卡片: {unlinked}")
            except Exception as err:
                warnings.append(f"读取 design-memo 失败: {err}")

    unmapped_paras = sorted(set(range(1, len(parts) + 1)) - mapped_doc_paras - mapped_note_paras)
    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "summary": {
            "rubric": rubric_summary,
            "reference_answer_paragraphs": len(parts),
            "mapped_doc_paragraphs": len(mapped_doc_paras),
            "mapped_note_paragraphs": len(mapped_note_paras),
            "unmapped_trailing_paragraphs": unmapped_paras,
            "reference_files": file_summaries,
            **({"memo": memo_summary} if memo_summary is not None else {}),
        },
    }


# ---------------------------------------------------------------------------
# 模块 6：内存 Excel AST 全表重算 + 多场景动态微扰动探针
# ---------------------------------------------------------------------------

def _load_ooxml_core():
    candidates = [
        INPUT / "_ooxml_verifier_core.py",
        Path(__file__).resolve().parent.parent / "project-cage" / "python" / "ooxml_verifier_core.py",
    ]
    for cand in candidates:
        if cand.is_file():
            folder = str(cand.parent)
            if folder not in sys.path:
                sys.path.insert(0, folder)
            mod_name = cand.stem
            return __import__(mod_name)
    raise RuntimeError("未找到 Excel 公式求值核心模块 _ooxml_verifier_core.py")


def _build_in_memory_evaluator(ovc, book_name: str, sheets: list[dict[str, Any]]):
    ev = object.__new__(ovc.ExcelEvaluator)
    ev.path = Path(book_name)
    ev.sheets = {}
    ev.sheet_order = []
    ev.defined_names = {}
    ev._ast_cache = {}
    ev._eval_cache = {}
    ev._range_cache = {}
    ev._evaluating = set()
    ev._date_xf_indices = set()

    for sh in sheets:
        sname = sh["name"]
        cols = sh["columns"]
        rows = sh["rows"]
        model = ovc.SheetModel(
            name=sname,
            cells={},
            max_row=len(rows) + 1,
            max_col=len(cols),
        )
        for cidx, col_name in enumerate(cols, 1):
            coord = f"{ovc.index_to_col(cidx)}1"
            model.cells[coord] = ovc.CellData(coord=coord, value=col_name, formula=None, data_type="s")
        for ridx, row in enumerate(rows, 2):
            for cidx, cell in enumerate(row, 1):
                coord = f"{ovc.index_to_col(cidx)}{ridx}"
                if isinstance(cell, dict) and "formula" in cell:
                    raw_f = str(cell["formula"])
                    f_body = raw_f[1:] if raw_f.startswith("=") else raw_f
                    cv = cell.get("cached_value")
                    dt = "b" if isinstance(cv, bool) else ("n" if isinstance(cv, (int, float)) else "s")
                    model.cells[coord] = ovc.CellData(coord=coord, value=cv, formula=f_body, data_type=dt)
                else:
                    dt = "b" if isinstance(cell, bool) else ("n" if isinstance(cell, (int, float)) else "s")
                    model.cells[coord] = ovc.CellData(coord=coord, value=cell, formula=None, data_type=dt)
        ev.sheets[sname] = model
        ev.sheet_order.append(sname)
    return ev


def _values_match(ovc, cached: Any, evaluated: Any, tol: float) -> bool:
    if ovc.is_excel_error(evaluated):
        return False
    if isinstance(cached, bool) or isinstance(evaluated, bool):
        return bool(cached) == bool(evaluated)
    if isinstance(cached, (int, float)) and isinstance(evaluated, (int, float)):
        return abs(float(cached) - float(evaluated)) <= tol
    if cached is None and (evaluated is None or evaluated == ""):
        return True
    if isinstance(cached, str) and isinstance(evaluated, str):
        return cached == evaluated
    if isinstance(cached, (int, float)) and isinstance(evaluated, str):
        try:
            return abs(float(cached) - float(evaluated)) <= tol
        except ValueError:
            return False
    return cached == evaluated


def _normalize_json_value(val: Any) -> Any:
    if val is None or isinstance(val, (bool, str)):
        return val
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        if not math.isfinite(val):
            return None
        rounded = round(val, 10)
        if abs(rounded - round(rounded)) <= 1e-10:
            return int(round(rounded))
        return rounded
    return str(val)


def recalc_result(
    result_path: Path | None = None,
    payload: dict[str, Any] | None = None,
    tol: float = 0.05,
    write_cache: bool = False,
) -> dict[str, Any]:
    rp = result_path or _resolve_result_path(None)
    if payload is None:
        if not rp.is_file():
            return {"ok": False, "errors": [f"结果文件不存在: {rp}"], "workbooks": []}
        payload = json.loads(rp.read_text(encoding="utf-8"))
    ref_files = payload.get("reference_files") or []
    books = [rf for rf in ref_files if isinstance(rf, dict) and "sheets" in rf]
    if not books:
        return {"ok": True, "workbooks": [], "updated_cells": 0}

    ovc = _load_ooxml_core()
    wb_reports = []
    all_ok = True
    updated_cells = 0

    for rf in books:
        ev = _build_in_memory_evaluator(ovc, rf["name"], rf["sheets"])
        formula_count = 0
        matched = 0
        mismatches = []
        eval_errors = []
        for sh in rf["sheets"]:
            sname = sh["name"]
            for ridx, row in enumerate(sh["rows"], 2):
                for cidx, cell in enumerate(row, 1):
                    if not (isinstance(cell, dict) and "formula" in cell):
                        continue
                    formula_count += 1
                    coord = f"{ovc.index_to_col(cidx)}{ridx}"
                    try:
                        val = ev.evaluate_cell(sname, coord)
                    except Exception as err:
                        all_ok = False
                        eval_errors.append({
                            "sheet": sname, "coord": coord,
                            "formula": cell["formula"], "error": f"{type(err).__name__}: {err}",
                        })
                        continue
                    if ovc.is_excel_error(val):
                        all_ok = False
                        eval_errors.append({
                            "sheet": sname, "coord": coord,
                            "formula": cell["formula"], "error": str(val),
                        })
                        continue
                    cached = cell.get("cached_value")
                    if _values_match(ovc, cached, val, tol):
                        matched += 1
                    else:
                        if write_cache:
                            cell["cached_value"] = _normalize_json_value(val)
                            updated_cells += 1
                            matched += 1
                        else:
                            all_ok = False
                            diff = None
                            if isinstance(cached, (int, float)) and isinstance(val, (int, float)) and not isinstance(cached, bool) and not isinstance(val, bool):
                                diff = round(float(val) - float(cached), 6)
                            mismatches.append({
                                "sheet": sname, "coord": coord,
                                "formula": cell["formula"],
                                "cached_value": cached,
                                "evaluated": _normalize_json_value(val),
                                "diff": diff,
                            })
        wb_reports.append({
            "name": rf["name"],
            "sheets": len(rf["sheets"]),
            "formula_count": formula_count,
            "matched": matched,
            "mismatch_count": len(mismatches),
            "error_count": len(eval_errors),
            "mismatches": mismatches[:50],
            "errors": eval_errors[:50],
        })

    if write_cache and updated_cells > 0:
        _save_json_atomic(rp, payload)

    return {
        "ok": all_ok,
        "workbooks": wb_reports,
        "updated_cells": updated_cells,
    }


def _parse_sheet_coord(ev, target: str) -> tuple[str, str]:
    if "!" in target:
        sh_raw, coord = target.rsplit("!", 1)
        sh_clean = sh_raw.strip()
        if sh_clean.startswith("'") and sh_clean.endswith("'"):
            sh_clean = sh_clean[1:-1].replace("''", "'")
        return ev.resolve_sheet_name(sh_clean), coord.strip()
    return ev.sheet_order[0], target.strip()


def probe_result(
    specs: list[dict[str, Any]] | dict[str, Any],
    result_path: Path | None = None,
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if isinstance(specs, dict):
        specs = [specs]
    if payload is None:
        rp = result_path or _resolve_result_path(None)
        payload = json.loads(rp.read_text(encoding="utf-8"))
    ref_files = payload.get("reference_files") or []
    books = {rf["name"]: rf for rf in ref_files if isinstance(rf, dict) and "sheets" in rf}
    if not books:
        return {"ok": False, "error": "result.json 中无 .xlsx 工作簿", "cases": []}

    ovc = _load_ooxml_core()
    evaluators = {name: _build_in_memory_evaluator(ovc, name, rf["sheets"]) for name, rf in books.items()}
    case_reports = []
    all_ok = True

    for idx, case in enumerate(specs, 1):
        cname = case.get("name") or f"probe-{idx}"
        fname = case.get("file")
        if not fname:
            if len(books) == 1:
                fname = next(iter(books))
            else:
                all_ok = False
                case_reports.append({"name": cname, "ok": False, "error": f"存在多个工作簿 {list(books)}，请指定 file"})
                continue
        if fname not in evaluators:
            all_ok = False
            case_reports.append({"name": cname, "ok": False, "error": f"未找到工作簿: {fname}"})
            continue

        ev = evaluators[fname]
        raw_overrides = case.get("overrides") or {}
        norm_overrides: dict[tuple[str | None, str], Any] = {}
        for k, v in raw_overrides.items():
            sh, coord = _parse_sheet_coord(ev, str(k))
            norm_overrides[(sh, coord)] = v

        try:
            cloned = ev.clone_with_overrides(norm_overrides)
        except Exception as err:
            all_ok = False
            case_reports.append({"name": cname, "file": fname, "ok": False, "error": f"扰动注入失败: {err}"})
            continue

        watch_results = []
        for target in case.get("watch") or []:
            sh, coord = _parse_sheet_coord(ev, str(target))
            coord_norm = ovc.normalize_coord(coord) if _CELL_COORD_RE.match(coord) else coord
            before = ev.evaluate_cell(sh, coord_norm)
            after = cloned.evaluate_cell(sh, coord_norm)
            delta = None
            if (
                isinstance(before, (int, float)) and isinstance(after, (int, float))
                and not isinstance(before, bool) and not isinstance(after, bool)
            ):
                delta = round(float(after) - float(before), 6)
            changed = before != after if delta is None else abs(delta) > 1e-9
            watch_results.append({
                "target": f"{sh}!{coord_norm}",
                "before": _normalize_json_value(before),
                "after": _normalize_json_value(after),
                "delta": delta,
                "changed": changed,
            })

        errs_after = cloned.collect_formula_errors()
        case_ok = len(errs_after) == 0
        if not case_ok:
            all_ok = False
        case_reports.append({
            "name": cname,
            "file": fname,
            "ok": case_ok,
            "results": watch_results,
            "watch": watch_results,
            "formula_errors_after": errs_after[:20],
        })

    return {"ok": all_ok, "cases": case_reports}


def project_result(result_path: Path | None = None, names: list[str] | None = None) -> dict[str, Any]:
    rp = result_path or _resolve_result_path(None)
    payload = json.loads(rp.read_text(encoding="utf-8"))
    parts = reference_paragraphs(payload.get("reference_answer") or "")
    ref_files = payload.get("reference_files") or []
    wanted = set(names or [])
    items = []
    for rf in ref_files:
        name = rf.get("name", "")
        if wanted and name not in wanted:
            continue
        if "paragraphs" in rf:
            paras = rf["paragraphs"] or list(range(1, len(parts) + 1))
            entry: dict[str, Any] = {
                "name": name, "type": "docx", "pdf": rf.get("pdf"),
                "paragraph_indices": paras,
            }
            if wanted:
                entry["paragraphs"] = [{"p": p, "text": parts[p - 1]} for p in paras if 1 <= p <= len(parts)]
                if "internal_review" in rf:
                    entry["comments"] = [
                        {
                            "paragraph": c["paragraph"],
                            "note_paragraph": c["note_paragraph"],
                            "note_text": parts[c["note_paragraph"] - 1] if 1 <= c["note_paragraph"] <= len(parts) else "",
                        }
                        for c in rf["internal_review"].get("comments", [])
                    ]
            items.append(entry)
        elif "sheets" in rf:
            entry = {
                "name": name, "type": "xlsx", "pdf": rf.get("pdf"),
                "sheets": [
                    {"name": s["name"], "columns": s["columns"], "row_count": len(s["rows"])}
                    for s in rf["sheets"]
                ],
            }
            if wanted:
                entry["preview_rows"] = {s["name"]: s["rows"][:5] for s in rf["sheets"]}
            items.append(entry)
    return {"total_paragraphs": len(parts), "files": items}


def _load_json_spec(spec_arg: str) -> Any:
    p = Path(spec_arg)
    if p.is_file():
        return json.loads(p.read_text(encoding="utf-8"))
    return json.loads(spec_arg)


def assemble_result(
    parts_arg: str | None = None,
    from_drafts: list[str] | None = None,
    out_path: Path | None = None,
) -> tuple[Path, dict[str, Any]]:
    merged: dict[str, Any] = {}
    for dname in from_drafts or []:
        chunk = load(dname)
        if not isinstance(chunk, dict):
            raise ValueError(f"底稿 {dname} 须为 JSON 对象")
        merged.update(chunk)
    if parts_arg:
        p = Path(parts_arg)
        if p.is_dir():
            for child in sorted(p.iterdir()):
                if child.is_file() and child.suffix == ".json":
                    chunk = json.loads(child.read_text(encoding="utf-8"))
                    if not isinstance(chunk, dict):
                        raise ValueError(f"{child.name} 须为 JSON 对象")
                    merged.update(chunk)
        elif p.is_file():
            chunk = json.loads(p.read_text(encoding="utf-8"))
            if not isinstance(chunk, dict):
                raise ValueError(f"{p} 须为 JSON 对象")
            merged.update(chunk)
        else:
            chunk = json.loads(parts_arg)
            if not isinstance(chunk, dict):
                raise ValueError("--parts JSON 须为对象")
            merged.update(chunk)
    elif not from_drafts:
        chunk = json.load(sys.stdin)
        if not isinstance(chunk, dict):
            raise ValueError("stdin JSON 须为对象")
        merged.update(chunk)

    target = out_path or _resolve_result_path(None)
    _save_json_atomic(target, merged)
    return target, merged


# ---------------------------------------------------------------------------
# CLI 入口（保持旧位置参数批读 100% 兼容）
# ---------------------------------------------------------------------------

def _legacy_read(specs: list[str]) -> int:
    materials = _load_materials()
    jobs = {str(i): lambda spec=spec: _read(materials, spec) for i, spec in enumerate(specs)}
    failed = False
    for spec, result in zip(specs, batch(**jobs).values()):
        if result["ok"]:
            value = result["value"]
            print(value, end="" if value.endswith("\n") else "\n")
        else:
            print(spec, result["error"], file=sys.stderr)
            failed = True
    return int(failed)


def main(argv: list[str]) -> int:
    if not argv:
        sys.exit(
            "用法：python3 -B author_work.py [init | guide | pages | clean 1:1-200 | tables 1 | grep 词 | check | recalc | probe | verify | project | assemble | 附件序号[:起行-止行] ...]"
        )

    cmd = argv[0]
    if cmd == "--clean":
        ordered, errs = read_clean(argv[1:])
        for _, text in ordered:
            print(text, end="" if text.endswith("\n") else "\n")
        for spec, msg in errs:
            print(spec, msg, file=sys.stderr)
        return int(bool(errs))

    if cmd not in _SUBCOMMANDS:
        return _legacy_read(argv)

    if cmd == "init":
        print(json.dumps(cmd_init(), ensure_ascii=False))
        return 0

    if cmd == "guide":
        print(cmd_guide())
        return 0

    if cmd == "pages":
        indices = [int(x) for x in argv[1:]] if len(argv) > 1 else None
        print(json.dumps(list_pages(indices), ensure_ascii=False, indent=2))
        return 0

    if cmd == "tables":
        ap = argparse.ArgumentParser(prog="author_work.py tables")
        ap.add_argument("spec", help="附件序号[:起行-止行]")
        ap.add_argument("--json", action="store_true", dest="as_json")
        ns = ap.parse_args(argv[1:])
        idx, start, end = _parse_spec(ns.spec)
        tbls = extract_tables(idx, start, end)
        if ns.as_json:
            print(json.dumps(tbls, ensure_ascii=False, indent=2))
        else:
            for ti, t in enumerate(tbls, 1):
                print(f"[表#{ti} L{t['start_line']}-{t['end_line']} rows={t['row_count']}]")
                for row in t["rows"]:
                    print("| " + " | ".join(row) + " |")
        return 0

    if cmd == "grep":
        ap = argparse.ArgumentParser(prog="author_work.py grep")
        ap.add_argument("pattern")
        ap.add_argument("--att", default="", help="逗号分隔附件号，默认全部")
        ap.add_argument("--regex", action="store_true")
        ap.add_argument("--context", type=int, default=0)
        ap.add_argument("--limit", type=int, default=120)
        ns = ap.parse_args(argv[1:])
        atts = [int(x) for x in ns.att.split(",") if x.strip()] or None
        print(json.dumps(grep_materials(ns.pattern, atts, ns.regex, ns.context, ns.limit), ensure_ascii=False, indent=2))
        return 0

    if cmd == "read":
        ap = argparse.ArgumentParser(prog="author_work.py read")
        ap.add_argument("--clean", action="store_true")
        ap.add_argument("specs", nargs="+")
        ns = ap.parse_args(argv[1:])
        if ns.clean:
            ordered, errs = read_clean(ns.specs)
            for _, text in ordered:
                print(text, end="" if text.endswith("\n") else "\n")
            for spec, msg in errs:
                print(spec, msg, file=sys.stderr)
            return int(bool(errs))
        return _legacy_read(ns.specs)

    if cmd == "clean":
        if len(argv) < 2:
            sys.exit("用法：python3 -B author_work.py clean 附件序号[:起行-止行] ...")
        ordered, errs = read_clean(argv[1:])
        for _, text in ordered:
            print(text, end="" if text.endswith("\n") else "\n")
        for spec, msg in errs:
            print(spec, msg, file=sys.stderr)
        return int(bool(errs))

    if cmd == "check":
        ap = argparse.ArgumentParser(prog="author_work.py check")
        ap.add_argument("result_path", nargs="?")
        ns = ap.parse_args(argv[1:])
        res = check_result(Path(ns.result_path) if ns.result_path else None)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res["ok"] else 1

    if cmd == "recalc":
        ap = argparse.ArgumentParser(prog="author_work.py recalc")
        ap.add_argument("result_path", nargs="?")
        ap.add_argument("--tol", type=float, default=0.05)
        ap.add_argument("--write-cache", action="store_true")
        ns = ap.parse_args(argv[1:])
        res = recalc_result(
            Path(ns.result_path) if ns.result_path else None,
            tol=ns.tol,
            write_cache=ns.write_cache,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res["ok"] else 1

    if cmd == "probe":
        ap = argparse.ArgumentParser(prog="author_work.py probe")
        ap.add_argument("result_path", nargs="?")
        ap.add_argument("--spec", help="JSON 字符串或文件路径；省略则从 stdin 读取")
        ns = ap.parse_args(argv[1:])
        specs = _load_json_spec(ns.spec) if ns.spec else json.load(sys.stdin)
        res = probe_result(specs, Path(ns.result_path) if ns.result_path else None)
        print(json.dumps(res, ensure_ascii=False, separators=(",", ":")))
        return 0 if res["ok"] else 1

    if cmd == "verify":
        ap = argparse.ArgumentParser(prog="author_work.py verify")
        ap.add_argument("result_path", nargs="?")
        ap.add_argument("--tol", type=float, default=0.05)
        ap.add_argument("--probe", help="可选 probe JSON 字符串或文件路径")
        ns = ap.parse_args(argv[1:])
        rp = Path(ns.result_path) if ns.result_path else _resolve_result_path(None)
        if not rp.is_file():
            print(json.dumps({"ok": False, "errors": [f"结果文件不存在: {rp}"]}, ensure_ascii=False))
            return 1
        payload = json.loads(rp.read_text(encoding="utf-8"))
        chk = check_result(rp, payload=payload)
        rec = recalc_result(rp, payload=payload, tol=ns.tol)
        prb = probe_result(_load_json_spec(ns.probe), rp, payload=payload) if ns.probe else None
        ok = chk["ok"] and rec["ok"] and (prb["ok"] if prb is not None else True)
        out: dict[str, Any] = {"ok": ok, "check": chk, "recalc": rec}
        if prb is not None:
            out["probe"] = prb
        print(json.dumps(out, ensure_ascii=False, indent=None if ns.probe else 2))
        return 0 if ok else 1

    if cmd == "project":
        ap = argparse.ArgumentParser(prog="author_work.py project")
        ap.add_argument("result_path", nargs="?")
        ap.add_argument("--files", nargs="*", default=[])
        ns = ap.parse_args(argv[1:])
        rp: Path | None = None
        names = list(ns.files)
        if ns.result_path:
            cand = Path(ns.result_path)
            if cand.suffix == ".json" and cand.is_file():
                rp = cand
            else:
                names.insert(0, ns.result_path)
        res = project_result(rp, names)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if cmd == "assemble":
        ap = argparse.ArgumentParser(prog="author_work.py assemble")
        ap.add_argument("--parts", help="JSON 对象字符串、JSON 文件或包含若干 JSON 文件的目录")
        ap.add_argument("--from-draft", default="", help="逗号分隔的 w.save() 底稿名，按序合并")
        ap.add_argument("--out", help="目标输出路径，默认 delivery.json 的 result_path")
        ap.add_argument("--verify", action="store_true")
        ap.add_argument("--tol", type=float, default=0.05)
        ap.add_argument("--probe", help="配合 --verify 执行动态扰动测试的 JSON 或文件路径")
        ns = ap.parse_args(argv[1:])
        drafts = [x.strip() for x in ns.from_draft.split(",") if x.strip()]
        target, merged = assemble_result(ns.parts, drafts, Path(ns.out) if ns.out else None)
        out: dict[str, Any] = {"ok": True, "result_path": str(target), "keys": sorted(merged.keys())}
        if ns.verify:
            chk = check_result(target, payload=merged)
            rec = recalc_result(target, payload=merged, tol=ns.tol)
            prb = probe_result(_load_json_spec(ns.probe), target, payload=merged) if ns.probe else None
            out["check"] = chk
            out["recalc"] = rec
            if prb is not None:
                out["probe"] = prb
            out["ok"] = chk["ok"] and rec["ok"] and (prb["ok"] if prb is not None else True)
        print(json.dumps(out, ensure_ascii=False, indent=None if ns.probe else 2))
        return 0 if out["ok"] else 1

    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
