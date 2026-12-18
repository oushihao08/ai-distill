#!/usr/bin/env python3
"""
职责：依据与 ai-distill 第 8 步归档及盲测引擎（shared/material-filenames.ts +
server/materials/redacted-docx-export.ts + server/project-cage/deterministic-materials.ts）
100% 同源的 NFKC 文件名净化算法，优先读取沙盒 `input/material-scope.json` 的可见
`documents`（若无则回退解析 `input/attachments/`），输出精确的 `001-<stem>.docx`
文件名清单，确保出题人编写的 Prompt、输入附件清单、子目录映射与评分要点依据逐字对齐实际文件。

入口：python3 -B map_attachment_names.py [--scope input/material-scope.json] [attachments_dir_or_file] [--json]
副作用：只读输入文件，不修改沙盒材料。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path

_EXT_RE = re.compile(r"\.(?:docx?|pdf|ofd|txt|md)$", re.IGNORECASE)
_UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
_HEX16_RE = re.compile(r"[0-9a-f]{16,}", re.IGNORECASE)
_ILLEGAL_RE = re.compile(r'[\\/\u0000-\u001f<>:"|?*]')
_WS_RE = re.compile(r"\s+")
_DASH_RE = re.compile(r"[-_ ]{2,}")
_EDGE_RE = re.compile(r"^[.\s_-]+|[.\s_-]+$")
_END_EDGE_RE = re.compile(r"[.\s_-]+$")
_PAGE_MARKER_RE = re.compile(r"^【第\s*\d+\s*页】$")


def material_filename_stem(value: str, fallback: str = "材料") -> str:
    cleaned = unicodedata.normalize("NFKC", value)
    cleaned = _EXT_RE.sub("", cleaned)
    cleaned = _UUID_RE.sub("", cleaned)
    cleaned = _HEX16_RE.sub("", cleaned)
    cleaned = _ILLEGAL_RE.sub("_", cleaned)
    cleaned = _WS_RE.sub(" ", cleaned)
    cleaned = _DASH_RE.sub("-", cleaned)
    cleaned = _EDGE_RE.sub("", cleaned)
    stem_chars: list[str] = []
    byte_len = 0
    for ch in cleaned:
        ch_bytes = len(ch.encode("utf-8"))
        if byte_len + ch_bytes > 180:
            break
        stem_chars.append(ch)
        byte_len += ch_bytes
    stem = _END_EDGE_RE.sub("", "".join(stem_chars))
    return stem or fallback


def prepared_docx_filename(title: str, index_zero_based: int) -> str:
    return f"{index_zero_based + 1:03d}-{material_filename_stem(title)}.docx"


def extract_from_material_scope(scope_path: Path) -> list[dict[str, str | int]]:
    raw = json.loads(scope_path.read_text("utf-8"))
    container = raw.get("result", raw) if isinstance(raw, dict) else {}
    docs = container.get("documents", []) if isinstance(container, dict) else []
    items: list[dict[str, str | int]] = []
    for doc in docs:
        if not isinstance(doc, dict):
            continue
        if doc.get("visibility") == "hidden":
            continue
        block_ids = doc.get("block_ids")
        if isinstance(block_ids, list) and len(block_ids) == 0:
            continue
        title = str(doc.get("title") or "").strip()
        if not title:
            continue
        idx = len(items)
        items.append(
            {
                "index": idx + 1,
                "source_file": str(scope_path),
                "doc_id": str(doc.get("id") or ""),
                "title": title,
                "docx_filename": prepared_docx_filename(title, idx),
                "chars": len(str(doc.get("summary") or doc.get("text") or "")),
            }
        )
    return items


def extract_sections(text: str) -> list[dict[str, str | int]]:
    sections: list[dict[str, str | int]] = []
    raw_blocks = re.split(r"\n\n---\n\n", text.strip()) if text.strip() else []
    for block in raw_blocks:
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        non_marker_lines = [ln for ln in lines if not _PAGE_MARKER_RE.match(ln)]
        first = non_marker_lines[0] if non_marker_lines else lines[0]
        if first.startswith("#"):
            title = re.sub(r"^#+\s*", "", first).strip()
        else:
            title = first[:120]
        if not title:
            title = f"材料{len(sections) + 1}"
        idx = len(sections)
        sections.append(
            {
                "index": idx + 1,
                "title": title,
                "docx_filename": prepared_docx_filename(title, idx),
                "chars": len(block),
            }
        )
    return sections


def main() -> int:
    parser = argparse.ArgumentParser(description="预览当前冻结材料在归档/盲测时生成的精确 001-xxx.docx 文件名列表")
    parser.add_argument("target", nargs="?", default="input/attachments", help="附件目录或单个附件文本路径（回退源）")
    parser.add_argument("--scope", default="input/material-scope.json", help="优先读取的 material-scope.json 路径")
    parser.add_argument("--json", action="store_true", help="以 JSON 格式输出")
    args = parser.parse_args()

    scope_path = Path(args.scope)
    all_items: list[dict[str, str | int]] = []
    source_mode = "attachments_fallback"

    target = Path(args.target)
    att_items: list[dict[str, str | int]] = []
    if target.exists():
        files = (
            sorted(p for p in target.rglob("*") if p.is_file() and not p.name.startswith("."))
            if target.is_dir()
            else [target]
        )
        global_idx = 0
        for file_path in files:
            text = file_path.read_text("utf-8", errors="replace")
            for sec in extract_sections(text):
                sec_title = str(sec["title"])
                att_items.append(
                    {
                        "index": global_idx + 1,
                        "source_file": str(file_path),
                        "title": sec_title,
                        "docx_filename": prepared_docx_filename(sec_title, global_idx),
                        "chars": int(sec["chars"]),
                    }
                )
                global_idx += 1

    if scope_path.exists() and scope_path.is_file():
        scope_items = extract_from_material_scope(scope_path)
        if scope_items and (not att_items or len(scope_items) == len(att_items)):
            all_items = scope_items
            source_mode = "material_scope_json"
        elif att_items:
            all_items = att_items
            source_mode = "attachments_projection_verified"

    if not all_items:
        if not att_items:
            print(f"ERROR: neither {scope_path} nor {target} found", file=sys.stderr)
            return 1
        all_items = att_items

    if args.json:
        print(
            json.dumps(
                {"source_mode": source_mode, "count": len(all_items), "files": all_items},
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        print(f"Source mode: {source_mode} | Total prepared docx sections: {len(all_items)}")
        for item in all_items:
            print(f"[{item['index']:03d}] {item['docx_filename']}  <-  {item['title']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
