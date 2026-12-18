#!/usr/bin/env python3
"""
初牛（Chuniu）受控电子阅卷室（archive_vdr）零第三方依赖 Python 3.12 标准库 Stdio MCP 服务。
用途：随 Harbor 任务包（tasks/<task_id>/environment/tools/archive_vdr_mcp.py）与 L0 环境包
     （environments/<env_id>/<version>/runtime/archive_vdr_mcp.py）一并交付，供买方在标准
     python:3.12-slim 容器或评测宿主机无外部依赖启动与轨迹一致的受控顺序阅卷 MCP 服务。
运行入口：python3 -B archive_vdr_mcp.py <readonly_data_room_dir>
副作用边界：只读解析指定目录内业务文件，拒绝任何符号链接，零网络访问，零磁盘写入。
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import re
import secrets
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

PAGE_CHAR_BUDGET = 8500
TARGET_STREAM_SEGMENTS = 34
MIN_SEGMENT_CHARS = 6000
MAX_SEGMENT_CHARS = 22000

TOOLS = [
    {
        "name": "vdr_list_files",
        "description": (
            "列出受控电子数据室中的全部只读案卷文件清单、总段数（total_segments）、总字数以及起始审阅游标 initial_cursor。"
            "案卷须通过 vdr_read_page 按游标依次调阅完整原文。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "vdr_read_page",
        "description": (
            "调阅受控电子数据室案卷原文与表格（零截断、零省略）。主路径传入 cursor（首次传 vdr_list_files 返回的 initial_cursor，"
            "后续依次传上一段末尾返回的 next_cursor 直至 status=COMPLETE）；对已调阅过的历史段可传 recheck_segment（1..已解锁段号）精准复核。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "cursor": {
                    "type": "string",
                    "description": "顺序审阅游标令牌（vdr_list_files 返回的 initial_cursor 或上一段末尾返回的 next_cursor）。",
                },
                "recheck_segment": {
                    "type": "number",
                    "description": "可选：回查已顺序解锁过的历史段号（从 1 开始的整数）。",
                },
                "file_name": {
                    "type": "string",
                    "description": "可选兼容字段：指定文件名（配合 page 回查已解锁段）。",
                },
                "page": {
                    "type": "number",
                    "description": "可选兼容字段：段号/页号（仅限已解锁段）。",
                },
            },
            "additionalProperties": False,
        },
    },
]


def _natural_sort_key(name: str) -> list[object]:
    return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", name)]


def _split_text_into_pages(full_text: str, max_chars: int = PAGE_CHAR_BUDGET) -> list[str]:
    normalized = full_text.replace("\r\n", "\n").strip()
    if not normalized:
        return [""]
    lines = normalized.split("\n")
    pages: list[str] = []
    buf: list[str] = []
    buf_len = 0
    for line in lines:
        if len(line) > max_chars:
            if buf:
                pages.append("\n".join(buf))
                buf = []
                buf_len = 0
            for i in range(0, len(line), max_chars):
                pages.append(line[i : i + max_chars])
            continue
        added = len(line) if not buf else len(line) + 1
        if buf and buf_len + added > max_chars:
            pages.append("\n".join(buf))
            buf = [line]
            buf_len = len(line)
        else:
            buf.append(line)
            buf_len += added
    if buf:
        pages.append("\n".join(buf))
    return pages if pages else [""]


def _extract_docx_ordered_text(docx_path: Path) -> str:
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    out: list[str] = []
    with zipfile.ZipFile(docx_path, "r") as zf:
        root = ET.fromstring(zf.read("word/document.xml"))
    body = root.find("w:body", ns)
    if body is not None:
        for child in body:
            tag = child.tag.rsplit("}", 1)[-1]
            if tag == "p":
                txt = "".join(t.text or "" for t in child.findall(".//w:t", ns)).strip()
                if txt:
                    out.append(txt)
            elif tag == "tbl":
                for tr in child.findall(".//w:tr", ns):
                    cells: list[str] = []
                    for tc in tr.findall("./w:tc", ns):
                        ct = " ".join(
                            "".join(t.text or "" for t in p2.findall(".//w:t", ns)).strip()
                            for p2 in tc.findall(".//w:p", ns)
                        ).strip()
                        cells.append(ct)
                    if any(cells):
                        out.append(" | ".join(cells))
    return "\n".join(out)


def load_data_room_directory(room_dir_input: str) -> list[dict]:
    room_dir = Path(room_dir_input)
    if not room_dir.exists():
        raise RuntimeError(f"Data room directory does not exist: {room_dir}")
    if room_dir.is_symlink() or not room_dir.is_dir():
        raise RuntimeError("Data room root must be an ordinary directory (symlinks forbidden)")

    loaded: list[dict] = []
    entries = sorted((p.name for p in room_dir.iterdir()), key=_natural_sort_key)
    for name in entries:
        if name.startswith(".") or name.startswith("~$"):
            continue
        full = room_dir / name
        if full.is_symlink() or not full.is_file():
            continue
        lower = name.lower()
        if lower.endswith(".docx"):
            text = _extract_docx_ordered_text(full)
        elif lower.endswith((".md", ".txt", ".csv", ".json", ".tsv")):
            text = full.read_text("utf-8")
        else:
            continue
        pages = _split_text_into_pages(text, PAGE_CHAR_BUDGET)
        loaded.append(
            {
                "file_name": name,
                "total_chars": len(text),
                "total_pages": len(pages),
                "pages": pages,
            }
        )
    return loaded


def build_unified_vdr_stream(files: list[dict]) -> tuple[list[dict], list[dict], int]:
    total_chars = sum(int(f["total_chars"]) for f in files)
    raw_budget = math.ceil(max(1, total_chars) / TARGET_STREAM_SEGMENTS)
    seg_budget = max(MIN_SEGMENT_CHARS, min(MAX_SEGMENT_CHARS, raw_budget))

    raw_per_file: list[tuple[dict, list[str]]] = []
    for f in files:
        full_text = "\n".join(f["pages"])
        chunks = _split_text_into_pages(full_text, seg_budget)
        raw_per_file.append((f, chunks))

    grand_total = max(1, sum(len(chunks) for _, chunks in raw_per_file))
    segments: list[dict] = []
    manifest: list[dict] = []
    for f, chunks in raw_per_file:
        start_seg = len(segments) + 1
        for idx, body in enumerate(chunks):
            segments.append(
                {
                    "segment": len(segments) + 1,
                    "total_segments": grand_total,
                    "file_name": f["file_name"],
                    "file_segment_index": idx + 1,
                    "file_segment_count": len(chunks),
                    "char_count": len(body),
                    "body": body,
                }
            )
        end_seg = len(segments)
        manifest.append(
            {
                "file_name": f["file_name"],
                "total_chars": f["total_chars"],
                "total_pages": len(chunks),
                "segment_start": start_seg,
                "segment_end": end_seg,
                "segment_count": len(chunks),
            }
        )
    return segments, manifest, total_chars


def _send_json(msg: dict) -> None:
    sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def run_mcp_server() -> None:
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        sys.stderr.write("Usage: python3 archive_vdr_mcp.py <readonly_data_room_dir>\n")
        sys.exit(2)
    files = load_data_room_directory(sys.argv[1].strip())
    segments, file_manifest, total_chars = build_unified_vdr_stream(files)
    total_segments = len(segments)
    stream_secret = secrets.token_bytes(16)
    max_unlocked = 1

    def make_cursor(seg: int) -> str:
        sig = hmac.new(stream_secret, f"seg:{seg}".encode("utf-8"), hashlib.sha256).hexdigest()[:12]
        return f"vdr_s{seg:03d}_{sig}"

    def verify_cursor(token: str) -> int | None:
        m = re.match(r"^vdr_s(\d{3,5})_([0-9a-f]{12})$", token.strip())
        if not m:
            return None
        seg = int(m.group(1))
        if seg < 1 or seg > total_segments:
            return None
        return seg if make_cursor(seg) == token.strip() else None

    def format_segment(seg_obj: dict) -> str:
        nonlocal max_unlocked
        s = int(seg_obj["segment"])
        if s == max_unlocked and max_unlocked < total_segments:
            max_unlocked = s + 1
        is_final = s >= total_segments
        next_cursor = "NONE" if is_final else make_cursor(s + 1)
        status_str = "COMPLETE" if is_final else "IN_PROGRESS"
        header = (
            f"=== [{seg_obj['file_name']}] 第 {seg_obj['file_segment_index']} / {seg_obj['file_segment_count']} 段"
            f"（全库第 {s} / {total_segments} 段，本段 {seg_obj['char_count']} 字） ==="
        )
        footer = f"[VDR_CURSOR] status={status_str} reviewed={s}/{total_segments} next_cursor={next_cursor}"
        return f"{header}\n{seg_obj['body']}\n{footer}"

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        req_id = req.get("id")
        method = req.get("method")

        if method == "initialize":
            params = req.get("params") or {}
            _send_json(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": params.get("protocolVersion") or "2024-11-05",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "chuniu-archive-vdr", "version": "3.0.0"},
                    },
                }
            )
            continue
        if method == "notifications/initialized" or req_id is None:
            continue
        if method == "ping":
            _send_json({"jsonrpc": "2.0", "id": req_id, "result": {}})
            continue
        if method == "tools/list":
            _send_json({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
            continue
        if method == "tools/call":
            params = req.get("params") or {}
            tool_name = str(params.get("name") or "")
            args = params.get("arguments") or {}

            if tool_name == "vdr_list_files":
                payload = {
                    "total_segments": total_segments,
                    "total_chars": total_chars,
                    "initial_cursor": make_cursor(1) if total_segments > 0 else None,
                    "frontier_segment": max_unlocked,
                    "frontier_cursor": make_cursor(max_unlocked) if max_unlocked <= total_segments else None,
                    "data_room_files": file_manifest,
                }
                _send_json(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2)}], "isError": False},
                    }
                )
                continue

            if tool_name == "vdr_read_page":
                if total_segments == 0:
                    _send_json(
                        {"jsonrpc": "2.0", "id": req_id, "result": {"content": [{"type": "text", "text": "数据室为空"}], "isError": True}}
                    )
                    continue
                raw_cursor = str(args.get("cursor") or "").strip()
                if raw_cursor:
                    seg_num = verify_cursor(raw_cursor)
                    if seg_num is None:
                        cur_front = min(max_unlocked, total_segments)
                        _send_json(
                            {
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "content": [
                                        {
                                            "type": "text",
                                            "text": f'无效游标 "{raw_cursor}"。当前待审阅前沿为第 {max_unlocked}/{total_segments} 段，请使用前沿游标 cursor="{make_cursor(cur_front)}"。',
                                        }
                                    ],
                                    "isError": True,
                                },
                            }
                        )
                        continue
                    if seg_num > max_unlocked:
                        _send_json(
                            {
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "content": [
                                        {
                                            "type": "text",
                                            "text": f'顺序审阅门禁：第 {seg_num} 段尚未解锁（当前前沿为第 {max_unlocked}/{total_segments} 段）。请先传入 cursor="{make_cursor(max_unlocked)}" 顺序调阅。',
                                        }
                                    ],
                                    "isError": True,
                                },
                            }
                        )
                        continue
                    _send_json(
                        {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {"content": [{"type": "text", "text": format_segment(segments[seg_num - 1])}], "isError": False},
                        }
                    )
                    continue

                if args.get("recheck_segment") is None and args.get("page") is None:
                    cur_seg = min(max_unlocked, total_segments)
                    _send_json(
                        {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {"content": [{"type": "text", "text": format_segment(segments[cur_seg - 1])}], "isError": False},
                        }
                    )
                    continue

                try:
                    target_seg = int(args.get("recheck_segment") if args.get("recheck_segment") is not None else args.get("page"))
                except Exception:
                    target_seg = -1
                raw_file = str(args.get("file_name") or "").strip()
                if raw_file and args.get("page") is not None and args.get("recheck_segment") is None:
                    fm = next((f for f in file_manifest if f["file_name"] == raw_file or raw_file.endswith(f["file_name"])), None)
                    if fm is None:
                        avail = ", ".join(f["file_name"] for f in file_manifest)
                        _send_json(
                            {
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {"content": [{"type": "text", "text": f'未找到文件 "{raw_file}"。可用文件：{avail}'}], "isError": True},
                            }
                        )
                        continue
                    local_page = int(args["page"])
                    if local_page < 1 or local_page > int(fm["segment_count"]):
                        _send_json(
                            {
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "content": [{"type": "text", "text": f"段号越界：文件 {fm['file_name']} 有效段范围为 1..{fm['segment_count']}"}],
                                    "isError": True,
                                },
                            }
                        )
                        continue
                    target_seg = int(fm["segment_start"]) + local_page - 1

                if target_seg < 1 or target_seg > total_segments:
                    _send_json(
                        {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {"content": [{"type": "text", "text": f"段号越界：有效范围为 1..{total_segments}"}], "isError": True},
                        }
                    )
                    continue
                if target_seg > max_unlocked:
                    _send_json(
                        {
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "content": [
                                    {
                                        "type": "text",
                                        "text": f'顺序审阅门禁：第 {target_seg}/{total_segments} 段尚未顺序调阅解锁。当前前沿为第 {max_unlocked}/{total_segments} 段，请传 cursor="{make_cursor(max_unlocked)}" 按序调阅。',
                                    }
                                ],
                                "isError": True,
                            },
                        }
                    )
                    continue
                _send_json(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"content": [{"type": "text", "text": format_segment(segments[target_seg - 1])}], "isError": False},
                    }
                )
                continue

            _send_json({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": f"Unsupported VDR tool: {tool_name}"}})
            continue

        _send_json({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}})


if __name__ == "__main__":
    run_mcp_server()
