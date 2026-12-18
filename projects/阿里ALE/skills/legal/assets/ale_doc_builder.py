#!/usr/bin/env python3
"""Offline DOCX/PDF layout helpers for ALE task authors.

Public functions write documents to the requested path and create parent directories.
They format caller-supplied text only; they do not generate facts or assess task quality.
PDF pages use height-aware wrapping and readable aligned column pairs. STSong-Light
is a standard CJK CID font reference, not an embedded font; render in the target viewer
when validating portability. File size is not a guarantee about extracted text volume.
"""
from __future__ import annotations

import zipfile
from pathlib import Path
from typing import Sequence


def _xml_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def write_prose_docx(
    out_path: str | Path,
    title: str,
    sections: Sequence[tuple[str, Sequence[str]]],
) -> Path:
    """Write a valid OOXML `.docx` containing only headings and prose paragraphs (no tables)."""
    p = Path(out_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    body_parts: list[str] = []

    def add_para(txt: str, bold: bool = False, sz_half_pt: int = 22) -> None:
        clean = txt.strip()
        if not clean:
            return
        rpr = f"<w:rPr>{'<w:b/>' if bold else ''}<w:sz w:val=\"{sz_half_pt}\"/></w:rPr>"
        body_parts.append(
            f"<w:p><w:r>{rpr}<w:t xml:space=\"preserve\">{_xml_escape(clean)}</w:t></w:r></w:p>"
        )

    add_para(title, bold=True, sz_half_pt=28)
    for sec_heading, paragraphs in sections:
        if sec_heading.strip():
            add_para(sec_heading, bold=True, sz_half_pt=24)
        for para in paragraphs:
            add_para(para, bold=False, sz_half_pt=21)

    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{''.join(body_parts)}"
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>'
        "</w:body></w:document>"
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        "</Types>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/></Relationships>'
    )
    with zipfile.ZipFile(p, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/document.xml", doc_xml)

    return p


def _utf16be_hex(text: str) -> str:
    return "<" + text.encode("utf-16-be").hex().upper() + ">"


def _wrap_cjk_lines(text: str, width_units: int = 22) -> list[str]:
    """Wrap conservatively for the CID font's 1000-unit default advance."""
    lines: list[str] = []
    for raw_para in text.splitlines():
        s = raw_para.strip()
        if not s:
            continue
        cur: list[str] = []
        acc = 0.0
        for ch in s:
            w = 2.0 if ord(ch) > 0xFFFF else 1.0
            if acc + w > width_units and cur:
                lines.append("".join(cur))
                cur = [ch]
                acc = w
            else:
                cur.append(ch)
                acc += w
        if cur:
            lines.append("".join(cur))
    return lines


def write_newspaper_two_column_pdf(
    out_path: str | Path,
    doc_title: str,
    paired_blocks: Sequence[tuple[str, str]],
    blocks_per_page: int = 6,
) -> Path:
    """Write aligned two-column blocks, splitting long blocks across A4 pages.

    ``blocks_per_page`` is an upper bound retained for existing callers. Physical
    line capacity takes precedence, so even a single tall block is safely paginated.
    Text is emitted in visible row order without deliberate extraction obfuscation.
    """
    if isinstance(blocks_per_page, bool) or not isinstance(blocks_per_page, int) or blocks_per_page < 1:
        raise ValueError("blocks_per_page must be a positive integer")
    p = Path(out_path)
    p.parent.mkdir(parents=True, exist_ok=True)

    # Each row contains left text, right text, and a title flag. The 13-point
    # grid leaves both the header and bottom margin clear, including descenders.
    rows_per_page = 56
    pages: list[list[tuple[str, str, bool]]] = [[]]

    def add_row(left: str, right: str = "", is_title: bool = False) -> None:
        if len(pages[-1]) == rows_per_page:
            pages.append([])
        pages[-1].append((left, right, is_title))

    for line in _wrap_cjk_lines(doc_title, width_units=43):
        add_row(line, is_title=True)
    if pages[-1]:
        add_row("")
    block_count = 0
    for left_text, right_text in paired_blocks:
        if block_count == blocks_per_page and pages[-1]:
            pages.append([])
            block_count = 0
        left_lines = _wrap_cjk_lines(left_text, width_units=22)
        right_lines = _wrap_cjk_lines(right_text, width_units=22)
        start_page = len(pages)
        for index in range(max(len(left_lines), len(right_lines))):
            add_row(
                left_lines[index] if index < len(left_lines) else "",
                right_lines[index] if index < len(right_lines) else "",
            )
        block_count = 1 if len(pages) > start_page else block_count + 1
        if len(pages[-1]) < rows_per_page:
            add_row("")

    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    font_desc_id = add_obj(
        b"<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light "
        b"/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> "
        b"/DW 1000 >>"
    )
    font_id = add_obj(
        f"<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H "
        f"/DescendantFonts [{font_desc_id} 0 R] >>".encode("ascii")
    )

    page_ids: list[int] = []
    pages_root_placeholder = add_obj(b"")  # filled after pages

    for page_idx, page_rows in enumerate(pages):
        cmds: list[str] = [
            f"BT /F1 10 Tf 1 0 0 1 36 810 Tm {_utf16be_hex(f'第{page_idx + 1}页')} Tj ET"
        ]
        for row_index, (left, right, is_title) in enumerate(page_rows):
            y = 780.0 - row_index * 13.0
            size = 11.5 if is_title else 9.5
            if left:
                cmds.append(f"BT /F1 {size} Tf 1 0 0 1 36 {y:.2f} Tm {_utf16be_hex(left)} Tj ET")
            if right:
                cmds.append(f"BT /F1 9.5 Tf 1 0 0 1 304 {y:.2f} Tm {_utf16be_hex(right)} Tj ET")

        stream_bytes = "\n".join(cmds).encode("ascii")
        content_id = add_obj(
            f"<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii")
            + stream_bytes
            + b"\nendstream"
        )
        page_id = add_obj(
            f"<< /Type /Page /Parent {pages_root_placeholder} 0 R /MediaBox [0 0 595 842] "
            f"/Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {content_id} 0 R >>".encode("ascii")
        )
        page_ids.append(page_id)

    kids_str = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[pages_root_placeholder - 1] = (
        f"<< /Type /Pages /Kids [{kids_str}] /Count {len(page_ids)} >>".encode("ascii")
    )
    catalog_id = add_obj(f"<< /Type /Catalog /Pages {pages_root_placeholder} 0 R >>".encode("ascii"))

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for idx, obj in enumerate(objects, start=1):
        offsets.append(len(out))
        out.extend(f"{idx} 0 obj\n".encode("ascii"))
        out.extend(obj)
        out.extend(b"\nendobj\n")

    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    p.write_bytes(bytes(out))

    return p
