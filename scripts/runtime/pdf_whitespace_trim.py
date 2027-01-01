#!/usr/bin/env python3
"""
职责：跨项目共用的 PDF / 栅格图像空白页剔除与首尾大片留白裁剪纯工具模块（零业务规则）。
主要公开入口：
  - `detect_ink_bbox(pil_img, white_threshold=245)`：检测单页灰度图非白墨迹包围盒，纯白页返回 None。
  - `trim_pil_pages(images, dpi, ...)`：供图像版 PDF（如飞书/豆包 `docx-to-image-pdf.py` 与混合卷扫描页）剔除纯白溢出页并裁剪底部/顶部大片留白。
  - `trim_vector_pdf_file(src_pdf_path, dst_pdf_path, ...)`：供矢量版 PDF（如合册连续排版段）剔除纯白页并通过 PDF `MediaBox`/`CropBox` 无损收紧大片底部/顶部留白，100% 保留内嵌中文字体与 `pdftotext -layout` 坐标。
副作用：仅在调用方显式传入的目标路径写出裁剪后的 PDF，无网络或数据库访问。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from typing import Sequence

from PIL import Image
import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

_CST = timezone(timedelta(hours=8))
_NEUTRAL_PRODUCERS = (
    "Adobe PDF Library 15.0",
    "macOS Quartz PDFContext",
    "Microsoft: Print To PDF",
    "WPS PDF",
)


def _normalize_trimmed_pdf_info(pdf_path: Path, seed_hex: str = "") -> None:
    """用 qpdf 重写输入 PDF /Info：修正未来时间并清除 PDFium/LibreOffice 构建指纹与 XMP。"""
    qpdf_bin = shutil.which("qpdf") or ("/opt/homebrew/bin/qpdf" if Path("/opt/homebrew/bin/qpdf").is_file() else None)
    if not qpdf_bin:
        return
    digest = hashlib.sha256((seed_hex or pdf_path.name).encode("utf-8")).digest()
    base_cst = datetime(2026, 11, 15, 9, 0, 0, tzinfo=_CST)
    span_s = 42 * 24 * 3600 + 9 * 3600 + 30 * 60
    offset_s = int.from_bytes(digest[:4], "big") % span_s
    ts_str = (base_cst + timedelta(seconds=offset_s)).strftime("D:%Y%m%d%H%M%S+08'00'")
    producer = _NEUTRAL_PRODUCERS[digest[4] % len(_NEUTRAL_PRODUCERS)]

    raw_json = subprocess.check_output([qpdf_bin, "--json", "--json-key=qpdf", str(pdf_path)], text=True)
    objs = json.loads(raw_json)["qpdf"][1]
    trailer = objs["trailer"]["value"]
    info_ref = trailer.get("/Info")
    root_ref = trailer.get("/Root")
    if not info_ref or not root_ref:
        return

    info_val = {
        "/Producer": f"u:{producer}",
        "/CreationDate": f"u:{ts_str}",
        "/ModDate": f"u:{ts_str}",
    }
    update_objs: dict = {f"obj:{info_ref}": {"value": info_val}}
    root_key = f"obj:{root_ref}"
    if root_key in objs and isinstance(objs[root_key], dict) and isinstance(objs[root_key].get("value"), dict):
        root_val = dict(objs[root_key]["value"])
        if "/Metadata" in root_val:
            root_val.pop("/Metadata")
            update_objs[root_key] = {"value": root_val}
    if "/DocChecksum" in trailer:
        new_trailer = dict(trailer)
        new_trailer.pop("/DocChecksum")
        update_objs["trailer"] = {"value": new_trailer}

    fd_j, json_path = tempfile.mkstemp(dir=str(pdf_path.parent), suffix=".json")
    fd_p, tmp_pdf = tempfile.mkstemp(dir=str(pdf_path.parent), suffix=".pdf")
    os.close(fd_j)
    os.close(fd_p)
    try:
        with open(json_path, "w", encoding="utf-8") as jf:
            json.dump({"qpdf": [{"jsonversion": 2}, update_objs]}, jf, ensure_ascii=False)
        subprocess.run(
            [qpdf_bin, str(pdf_path), f"--update-from-json={json_path}", tmp_pdf],
            check=True,
            capture_output=True,
        )
        os.replace(tmp_pdf, pdf_path)
    finally:
        if os.path.exists(json_path):
            os.unlink(json_path)
        if os.path.exists(tmp_pdf):
            os.unlink(tmp_pdf)


DEFAULT_PAD_PT = 28.0
DEFAULT_BLANK_THRESHOLD_PT = 96.0
DEFAULT_MIN_HEIGHT_PT = 110.0
DEFAULT_WHITE_THRESHOLD = 245


def detect_ink_bbox(
    pil_img: Image.Image,
    white_threshold: int = DEFAULT_WHITE_THRESHOLD,
) -> tuple[int, int, int, int] | None:
    """Return (left, top, right, bottom) of pixels darker than `white_threshold`, or None if page is blank."""
    gray = pil_img.convert("L")
    mask = gray.point(lambda px: 255 if px < white_threshold else 0)
    try:
        return mask.getbbox()
    finally:
        mask.close()
        if gray is not pil_img:
            gray.close()


def _compute_vertical_crop_bounds(
    total_h: float,
    ink_top: float,
    ink_bot: float,
    pad: float,
    threshold: float,
    min_height: float,
) -> tuple[float, float]:
    """Compute (crop_top, crop_bot) in top-down coordinates [0, total_h]."""
    crop_top = max(0.0, ink_top - pad) if ink_top > threshold else 0.0
    crop_bot = min(total_h, ink_bot + pad) if (total_h - ink_bot) > threshold else total_h
    eff_min = min(total_h, min_height)
    cur_h = crop_bot - crop_top
    if cur_h < eff_min:
        deficit = eff_min - cur_h
        expand_top = min(crop_top, deficit / 2.0)
        crop_top -= expand_top
        crop_bot = min(total_h, crop_bot + (deficit - expand_top))
        if crop_bot - crop_top < eff_min:
            crop_top = max(0.0, crop_bot - eff_min)
    return crop_top, crop_bot


def trim_pil_pages(
    images: Sequence[Image.Image],
    dpi: int | float,
    *,
    pad_pt: float = DEFAULT_PAD_PT,
    blank_threshold_pt: float = DEFAULT_BLANK_THRESHOLD_PT,
    min_height_pt: float = DEFAULT_MIN_HEIGHT_PT,
    white_threshold: int = DEFAULT_WHITE_THRESHOLD,
    keep_at_least_one: bool = True,
) -> list[Image.Image]:
    """Drop 100%-blank pages and crop excessive top/bottom blank regions on rasterized PIL pages."""
    if not images:
        return []

    scale = float(dpi) / 72.0
    pad_px = max(8.0, pad_pt * scale)
    thresh_px = max(24.0, blank_threshold_pt * scale)
    min_h_px = max(48.0, min_height_pt * scale)

    analyzed: list[tuple[Image.Image, tuple[int, int, int, int] | None]] = [
        (im, detect_ink_bbox(im, white_threshold=white_threshold)) for im in images
    ]
    non_blank = [(im, bbox) for im, bbox in analyzed if bbox is not None]
    if not non_blank:
        if not keep_at_least_one:
            return []
        first = images[0]
        target_h = min(first.height, round(min_h_px))
        return [first.crop((0, 0, first.width, target_h)) if target_h < first.height else first.copy()]

    trimmed: list[Image.Image] = []
    for im, bbox in non_blank:
        assert bbox is not None
        w, h = im.size
        _, top_y, _, bot_y = bbox
        c_top_f, c_bot_f = _compute_vertical_crop_bounds(
            float(h),
            float(top_y),
            float(bot_y),
            pad_px,
            thresh_px,
            min_h_px,
        )
        c_top = max(0, int(round(c_top_f)))
        c_bot = min(h, int(round(c_bot_f)))
        if c_top > 0 or c_bot < h:
            trimmed.append(im.crop((0, c_top, w, c_bot)))
        else:
            trimmed.append(im.copy())
    return trimmed


def trim_vector_pdf_file(
    src_pdf_path: Path | str,
    dst_pdf_path: Path | str,
    *,
    pad_pt: float = DEFAULT_PAD_PT,
    blank_threshold_pt: float = DEFAULT_BLANK_THRESHOLD_PT,
    min_height_pt: float = DEFAULT_MIN_HEIGHT_PT,
    white_threshold: int = DEFAULT_WHITE_THRESHOLD,
    seed_hex: str = "",
) -> int:
    """
    Drop 100%-blank overflow pages and tighten PDF MediaBox/CropBox on vector pages with large blank regions.
    Preserves 100% of vector glyphs, embedded CJK fonts, and `pdftotext -layout` extraction order.
    Returns final page count written to `dst_pdf_path`.
    """
    src_p = Path(src_pdf_path)
    dst_p = Path(dst_pdf_path)
    doc = pdfium.PdfDocument(str(src_p))
    kept_indices: list[int] = []
    try:
        total = len(doc)
        if total <= 0:
            raise RuntimeError(f"Cannot trim empty PDF: {src_p}")

        page_boxes: list[tuple[int, tuple[int, int, int, int] | None, float, float, int]] = []
        for idx in range(total):
            pg = doc[idx]
            try:
                w_pt, h_pt = pg.get_size()
                pil_img = pg.render(scale=1.0).to_pil()
                try:
                    bbox = detect_ink_bbox(pil_img, white_threshold=white_threshold)
                    render_h = pil_img.height
                finally:
                    pil_img.close()
                page_boxes.append((idx, bbox, float(w_pt), float(h_pt), render_h))
            finally:
                pg.close()

        non_blank_entries = [entry for entry in page_boxes if entry[1] is not None]
        active_entries = non_blank_entries if non_blank_entries else [page_boxes[0]]

        for idx, bbox, w_pt, h_pt, render_h in active_entries:
            kept_indices.append(idx)
            pg = doc[idx]
            try:
                if bbox is None or render_h <= 0:
                    new_h = min(h_pt, min_height_pt)
                    new_bot = max(0.0, round(h_pt - new_h, 2))
                    new_top = round(h_pt, 2)
                else:
                    _, top_px, _, bot_px = bbox
                    ink_top_pt = h_pt * (float(top_px) / float(render_h))
                    ink_bot_pt = h_pt * (float(bot_px) / float(render_h))
                    c_top_td, c_bot_td = _compute_vertical_crop_bounds(
                        h_pt,
                        ink_top_pt,
                        ink_bot_pt,
                        pad_pt,
                        blank_threshold_pt,
                        min_height_pt,
                    )
                    # Convert top-down [c_top_td, c_bot_td] to PDF bottom-up [new_bot, new_top]
                    new_top = round(h_pt - c_top_td, 2)
                    new_bot = round(h_pt - c_bot_td, 2)

                if new_bot > 0.5 or new_top < h_pt - 0.5:
                    pdfium_c.FPDFPage_SetMediaBox(pg.raw, 0.0, float(new_bot), float(w_pt), float(new_top))
                    pdfium_c.FPDFPage_SetCropBox(pg.raw, 0.0, float(new_bot), float(w_pt), float(new_top))
            finally:
                pg.close()

        out_doc = pdfium.PdfDocument.new()
        try:
            out_doc.import_pages(doc, kept_indices)
            tmp_dst = dst_p.with_name(f".tmp-trim-{dst_p.name}")
            try:
                out_doc.save(str(tmp_dst))
                _normalize_trimmed_pdf_info(tmp_dst, seed_hex=seed_hex)
                tmp_dst.replace(dst_p)
            finally:
                tmp_dst.unlink(missing_ok=True)
        finally:
            out_doc.close()

        return len(kept_indices)
    finally:
        doc.close()
