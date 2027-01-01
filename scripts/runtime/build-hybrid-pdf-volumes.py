#!/usr/bin/env python3
"""
职责：将确定性脱敏分册/连续流式分段 DOCX 批量编译为 PDF：`per_document: true` 逐份输出 `<文书名>.pdf`（无分册、无 `001-` 前缀）；`single_volume: true` 固定输出单文件不分册 `案卷材料.pdf`；历史分卷模式保留 `案卷材料_第01册.pdf..第NN册.pdf` 兼容。
机制：
  1. 同一卷册内的连续常规文书由上游合并为连续流式排版 DOCX（`pagination: 'flow'`），渲染为保留中文字体层的矢量排版 PDF，并经公共 `pdf_whitespace_trim.trim_vector_pdf_file` 剔除空白页与收紧段末大片留白；
  2. 按确定性法务/财务凭证规则挑选最多 4 份短页核心金额/结算/授权凭证栅格化为 200 DPI 无文本层扫描页，经公共 `pdf_whitespace_trim.trim_pil_pages` 裁剪大片底部留白后原位嵌入合册；
  3. 采用内容寻址磁盘缓存（默认 `.storage/deterministic-pdf-cache-v2`），保证跨阶段逐字节 SHA-256 100% 恒定且二次读取毫秒级返回。
入口：python3 scripts/runtime/build-hybrid-pdf-volumes.py --manifest <input.json>
副作用：仅在指定缓存目录与输出目录写入转换后的 PDF 与 manifest.json，不访问网络或数据库。
"""

import argparse
from concurrent.futures import ProcessPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from xml.sax.saxutils import escape
from zipfile import ZipFile

import pypdfium2 as pdfium

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pdf_whitespace_trim import trim_pil_pages, trim_vector_pdf_file  # noqa: E402


CACHE_SCHEMA_VERSION = "hybrid-pdf-volumes-v2"
SCAN_DPI = 200
SCAN_JPEG_QUALITY = 92
MAX_SCAN_DOCS = 4
MAX_SCAN_DOC_BYTES = 16500

SKIP_SCAN_RE = re.compile(
    r"(空表|封面|卷内目录|证据目录|廉政监督卡|送达回证|权利义务告知书|举证通知书|应诉通知书|传票|公告)",
    re.I,
)
TIER1_VOUCHER_RE = re.compile(
    r"(决算单|结算单|对账单|付款回单|暂存款管理明细表|网络资金冻结反馈表|面积确认单|诉讼收费票据|往来结算票据)",
    re.I,
)
TIER2_VOUCHER_RE = re.compile(
    r"(授权委托书|事实确认表)",
    re.I,
)
TIER3_FALLBACK_RE = re.compile(
    r"(回执|验资|批准证书|营业执照|核准通知书|年检报告|迁移证明|权属证明|资质证书|资产负债表|损益表|利润表|检验报告|处方|校准)",
    re.I,
)
FALLBACK_SCAN_DOCS = 2
CJK_FONT_RE = re.compile(
    r"(?:PingFang|Songti|Hira|Heiti|Noto(?:Sans|Serif)CJK|SourceHan|ArialUnicode|WenQuanYi|MicrosoftYaHei|SimSun)",
    re.I,
)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def resolve_soffice(explicit: str | None) -> str:
    if explicit and Path(explicit).is_file():
        return explicit
    env_p = os.environ.get("LIBREOFFICE_PATH", "").strip()
    if env_p and Path(env_p).is_file():
        return env_p
    for cand in [
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "/Applications/LibreOfficeDev.app/Contents/MacOS/soffice",
        str(
            Path.home()
            / ".cache/codex-runtimes/codex-primary-runtime/dependencies/native/libreoffice-headless/libreoffice/LibreOfficeDev.app/Contents/MacOS/soffice"
        ),
    ]:
        if Path(cand).is_file() and os.access(cand, os.X_OK):
            return cand
    found = shutil.which("soffice") or shutil.which("libreoffice")
    if found:
        return found
    raise RuntimeError("soffice is required for hybrid PDF volume generation")


def build_office_env(work: Path) -> dict[str, str]:
    env = os.environ.copy()
    if sys.platform == "darwin":
        dirs = [Path("/System/Library/Fonts"), Path("/Library/Fonts")]
        assets = Path("/System/Library/AssetsV2")
        if assets.exists():
            dirs += [p for p in assets.iterdir() if p.name.startswith("com_apple_MobileAsset_Font")]
        cfg = work / "fonts.conf"
        cfg.write_text(
            '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>'
            + "".join(f"<dir>{escape(str(p))}</dir>" for p in dirs)
            + f"<cachedir>{escape(str(work / 'font-cache'))}</cachedir></fontconfig>",
            encoding="utf-8",
        )
        env["FONTCONFIG_FILE"] = str(cfg)
    return env


def docx_has_chinese(source: Path) -> bool:
    with ZipFile(source) as zf:
        return bool(re.search(r"[\u4e00-\u9fff]", zf.read("word/document.xml").decode("utf-8", "ignore")))


def verify_vector_pdf_fonts(docx_path: Path, pdf_path: Path) -> None:
    if not docx_has_chinese(docx_path):
        return
    pdffonts_bin = (
        shutil.which("pdffonts")
        or ("/opt/homebrew/bin/pdffonts" if Path("/opt/homebrew/bin/pdffonts").is_file() else None)
        or ("/usr/local/bin/pdffonts" if Path("/usr/local/bin/pdffonts").is_file() else None)
    )
    if not pdffonts_bin:
        raise RuntimeError("pdffonts is required to validate embedded CJK fonts")
    report = subprocess.run([pdffonts_bin, str(pdf_path)], check=True, capture_output=True, text=True, timeout=60).stdout
    if "NotoSansLisu" in report or "LastResort" in report:
        raise RuntimeError(f"Chinese font fallback failed in {docx_path.name}")
    rows = [ln.split() for ln in report.splitlines()[2:] if ln.strip()]
    if not any(CJK_FONT_RE.search(r[0]) and len(r) >= 5 and r[-5] == "yes" for r in rows):
        raise RuntimeError(f"No embedded CJK font in converted PDF for {docx_path.name}")


def select_scan_doc_indices(docs: list[dict], selection_version: str = "v2") -> set[int]:
    """Deterministically pick up to MAX_SCAN_DOCS short key financial/authority vouchers for 200-DPI scan rendering."""
    tier1: list[tuple[str, int, int]] = []
    tier2: list[tuple[str, int, int]] = []
    tier3: list[tuple[str, int, int]] = []
    eligible_short: list[tuple[str, int, int]] = []
    for item in docs:
        idx = int(item["index"])
        title = str(item.get("title") or item["name"])
        size_b = int(item["size_bytes"])
        if size_b > MAX_SCAN_DOC_BYTES or SKIP_SCAN_RE.search(title):
            continue
        norm_stem = re.sub(r"^\d+-|\([一二三四五六七八九十\d]+\)|\.docx$", "", title)
        eligible_short.append((norm_stem, size_b, idx))
        if TIER1_VOUCHER_RE.search(title):
            tier1.append((norm_stem, size_b, idx))
        elif TIER2_VOUCHER_RE.search(title):
            tier2.append((norm_stem, size_b, idx))
        elif selection_version == "v3" and TIER3_FALLBACK_RE.search(title):
            tier3.append((norm_stem, size_b, idx))

    chosen: list[int] = []
    seen_stems: set[str] = set()
    for pool in (tier1, tier2):
        for stem, _, idx in pool:
            if len(chosen) >= MAX_SCAN_DOCS:
                break
            if stem not in seen_stems:
                seen_stems.add(stem)
                chosen.append(idx)
    for stem, _, idx in tier1:
        if len(chosen) >= MAX_SCAN_DOCS:
            break
        if idx not in chosen:
            chosen.append(idx)
    if selection_version == "v3" and not chosen:
        for pool in (tier3, eligible_short):
            for stem, _, idx in pool:
                if len(chosen) >= FALLBACK_SCAN_DOCS:
                    break
                if stem not in seen_stems:
                    seen_stems.add(stem)
                    chosen.append(idx)
            if chosen:
                break
    return set(chosen)


def choose_volume_count(total_docs: int) -> int:
    if total_docs <= 12:
        return max(1, min(3, total_docs))
    if total_docs <= 80:
        return 5
    if total_docs <= 160:
        return 6
    return 8


def _convert_batch_worker(args: tuple[str, list[dict], str]) -> list[dict]:
    soffice, batch_items, page_cache_dir_str = args
    page_cache_dir = Path(page_cache_dir_str)
    with tempfile.TemporaryDirectory(prefix="ale-lo-batch-") as tmp:
        work = Path(tmp)
        vec_dir = work / "vec"
        vec_dir.mkdir(parents=True, exist_ok=True)
        env = build_office_env(work)
        src_map: list[tuple[dict, Path]] = []
        for pos, it in enumerate(batch_items):
            safe_src = work / f"seg_{pos:04d}.docx"
            shutil.copyfile(it["docx_path"], safe_src)
            src_map.append((it, safe_src))

        subprocess.run(
            [
                soffice,
                f"-env:UserInstallation={(work / 'profile').as_uri()}",
                "--headless",
                "--convert-to",
                "pdf",
                "--outdir",
                str(vec_dir),
                *[str(s) for _, s in src_map],
            ],
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=600,
        )

        out_records: list[dict] = []
        for pos, (it, safe_src) in enumerate(src_map):
            vec_pdf = vec_dir / f"{safe_src.stem}.pdf"
            if not vec_pdf.is_file():
                raise RuntimeError(f"LibreOffice failed to produce {vec_pdf.name}")
            verify_vector_pdf_fonts(safe_src, vec_pdf)
            mode = it["mode"]
            target_cache = Path(it["cache_pdf_path"])
            tmp_target = page_cache_dir / f".tmp-{os.getpid()}-{pos}-{mode}.pdf"
            if mode == "vector":
                trim_vector_pdf_file(vec_pdf, tmp_target, seed_hex=str(it.get("docx_sha256") or it.get("id") or ""))
            else:
                doc = pdfium.PdfDocument(str(vec_pdf))
                raw_imgs = []
                trimmed_imgs = []
                try:
                    scale = SCAN_DPI / 72.0
                    for p_i in range(len(doc)):
                        pg = doc[p_i]
                        try:
                            raw_imgs.append(pg.render(scale=scale).to_pil().convert("RGB"))
                        finally:
                            pg.close()
                    if not raw_imgs:
                        raise RuntimeError(f"Empty PDF when rasterizing {it.get('id', pos)}")
                    trimmed_imgs = trim_pil_pages(raw_imgs, SCAN_DPI, keep_at_least_one=True)
                    trimmed_imgs[0].save(
                        str(tmp_target),
                        "PDF",
                        resolution=float(SCAN_DPI),
                        quality=SCAN_JPEG_QUALITY,
                        title="",
                        save_all=True,
                        append_images=trimmed_imgs[1:],
                    )
                finally:
                    for im in raw_imgs:
                        im.close()
                    for im in trimmed_imgs:
                        im.close()
                    doc.close()
            os.replace(tmp_target, target_cache)
            out_records.append({"id": it["id"], "cache_pdf_path": str(target_cache)})
        return out_records


def _normalize_volume_specs(spec: dict) -> list[dict]:
    """Support both pre-grouped continuous-flow `volumes` specs and raw `documents` specs."""
    if isinstance(spec.get("volumes"), list) and spec["volumes"]:
        norm_vols: list[dict] = []
        for v in spec["volumes"]:
            v_idx = int(v["volume_index"])
            segs = []
            for s_idx, s in enumerate(v.get("segments", []), start=1):
                segs.append(
                    {
                        "id": f"v{v_idx:02d}_s{s_idx:03d}",
                        "segment_index": s_idx,
                        "mode": str(s["mode"]),
                        "docx_sha256": str(s["sha256"]),
                        "docx_path": str(s["docx_path"]),
                        "doc_count": int(s.get("doc_count", 1)),
                    }
                )
            norm_vols.append(
                {
                    "volume_index": v_idx,
                    "doc_count": int(v.get("doc_count") or sum(x["doc_count"] for x in segs)),
                    "segments": segs,
                }
            )
        return norm_vols

    docs: list[dict] = spec.get("documents") or []
    if not docs:
        raise RuntimeError("No volumes or documents provided to build-hybrid-pdf-volumes.py")
    selection_version = str(spec.get("selection_version") or "v2")
    scan_indices = select_scan_doc_indices(docs, selection_version=selection_version)
    vol_count = 1 if bool(spec.get("single_volume")) else choose_volume_count(len(docs))
    n = len(docs)
    norm_vols = []
    for v_pos in range(vol_count):
        start = round(v_pos * n / vol_count)
        end = round((v_pos + 1) * n / vol_count)
        slice_docs = docs[start:end]
        if not slice_docs:
            continue
        v_idx = v_pos + 1
        segs = []
        for s_idx, d in enumerate(slice_docs, start=1):
            idx = int(d["index"])
            mode = "scan" if idx in scan_indices else "vector"
            segs.append(
                {
                    "id": f"v{v_idx:02d}_d{idx:04d}",
                    "segment_index": s_idx,
                    "mode": mode,
                    "docx_sha256": str(d["sha256"]),
                    "docx_path": str(d["docx_path"]),
                    "doc_count": 1,
                }
            )
        norm_vols.append({"volume_index": v_idx, "doc_count": len(slice_docs), "segments": segs})
    return norm_vols


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--result-file", required=False)
    args = parser.parse_args()

    spec = json.loads(Path(args.manifest).read_text("utf-8"))
    cache_root = Path(spec["cache_dir"]).resolve()
    out_dir = Path(spec["output_dir"]).resolve()
    soffice_arg = spec.get("soffice")

    if bool(spec.get("per_document")):
        docs = spec.get("documents") or []
        if not docs:
            raise RuntimeError("No documents provided for per_document mode")
        page_cache_dir = cache_root / "segments-v2"
        page_cache_dir.mkdir(parents=True, exist_ok=True)
        out_dir.mkdir(parents=True, exist_ok=True)

        norm_docs: list[dict] = []
        uncached_by_key: dict[str, dict] = {}
        for d in docs:
            name = str(d.get("name") or "")
            if not name or "/" in name or "\\" in name or name in (".", "..") or not name.lower().endswith(".pdf"):
                raise RuntimeError(f"Invalid per_document PDF name: {name!r}")
            mode = str(d.get("mode") or "vector")
            if mode not in ("vector", "scan"):
                raise RuntimeError(f"Invalid per_document mode: {mode!r}")
            sha = str(d["sha256"])
            cp = page_cache_dir / f"{sha}_{mode}_v3.pdf"
            item = {
                "id": f"doc_{int(d['index']):04d}",
                "index": int(d["index"]),
                "name": name,
                "mode": mode,
                "docx_sha256": sha,
                "docx_path": str(d["docx_path"]),
                "cache_pdf_path": str(cp),
            }
            norm_docs.append(item)
            cache_k = f"{sha}_{mode}"
            if not (cp.is_file() and cp.stat().st_size > 10 and cp.read_bytes()[:5] == b"%PDF-"):
                uncached_by_key[cache_k] = item

        uncached = list(uncached_by_key.values())
        if uncached:
            soffice = resolve_soffice(soffice_arg)
            workers = min(os.cpu_count() or 4, 6, max(1, (len(uncached) + 7) // 8))
            chunks: list[list[dict]] = [[] for _ in range(workers)]
            for i, item in enumerate(uncached):
                chunks[i % workers].append(item)
            tasks = [(soffice, ch, str(page_cache_dir)) for ch in chunks if ch]
            if len(tasks) == 1:
                _convert_batch_worker(tasks[0])
            else:
                with ProcessPoolExecutor(max_workers=len(tasks)) as pool:
                    list(pool.map(_convert_batch_worker, tasks))

        volumes_out: list[dict] = []
        for item in norm_docs:
            cp = Path(item["cache_pdf_path"])
            src_pdf = pdfium.PdfDocument(str(cp))
            try:
                p_len = len(src_pdf)
            finally:
                src_pdf.close()
            digest = sha256_file(cp)
            size_b = cp.stat().st_size
            shutil.copyfile(cp, out_dir / item["name"])
            volumes_out.append(
                {
                    "volume_index": item["index"],
                    "name": item["name"],
                    "sha256": digest,
                    "bytes": size_b,
                    "page_count": p_len,
                    "doc_count": 1,
                    "scan_pages": [],
                }
            )
        res = {
            "cache": "hit" if not uncached else "miss",
            "mode": "per_document",
            "volume_count": len(volumes_out),
            "volumes": volumes_out,
        }
        if args.result_file:
            Path(args.result_file).write_text(json.dumps(res, ensure_ascii=False), encoding="utf-8")
        print(json.dumps(res, ensure_ascii=False))
        return

    single_volume = bool(spec.get("single_volume"))
    volume_specs = _normalize_volume_specs(spec)
    vol_count = len(volume_specs)

    manifest_key_payload: dict = {
        "schema": CACHE_SCHEMA_VERSION,
        "scan_dpi": SCAN_DPI,
        "scan_quality": SCAN_JPEG_QUALITY,
        "volumes": [
            {
                "volume_index": v["volume_index"],
                "doc_count": v["doc_count"],
                "segments": [
                    {"segment_index": s["segment_index"], "docx_sha256": s["docx_sha256"], "mode": s["mode"]}
                    for s in v["segments"]
                ],
            }
            for v in volume_specs
        ],
    }
    if single_volume:
        manifest_key_payload["single_volume"] = True

    manifest_key = hashlib.sha256(
        json.dumps(manifest_key_payload, sort_keys=True).encode("utf-8")
    ).hexdigest()[:32]

    vol_cache_dir = cache_root / "volumes" / manifest_key
    page_cache_dir = cache_root / "segments-v2"
    vol_cache_dir.mkdir(parents=True, exist_ok=True)
    page_cache_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    cached_meta_path = vol_cache_dir / "manifest.json"
    if cached_meta_path.is_file():
        try:
            cached = json.loads(cached_meta_path.read_text("utf-8"))
            vols = cached.get("volumes", [])
            ok = len(vols) == vol_count
            for v in vols:
                cp = vol_cache_dir / v["name"]
                if (
                    not cp.is_file()
                    or cp.stat().st_size != v["bytes"]
                    or cp.read_bytes()[:5] != b"%PDF-"
                    or sha256_file(cp) != v["sha256"]
                ):
                    ok = False
                    break
            if ok:
                for v in vols:
                    shutil.copyfile(vol_cache_dir / v["name"], out_dir / v["name"])
                hit_res = {"cache": "hit", "manifest_key": manifest_key, **cached}
                if args.result_file:
                    Path(args.result_file).write_text(json.dumps(hit_res, ensure_ascii=False), encoding="utf-8")
                print(json.dumps(hit_res, ensure_ascii=False))
                return
        except Exception:
            pass

    uncached_by_key: dict[str, dict] = {}
    for v in volume_specs:
        for s in v["segments"]:
            cp = page_cache_dir / f"{s['docx_sha256']}_{s['mode']}_v2.pdf"
            s["cache_pdf_path"] = str(cp)
            cache_k = f"{s['docx_sha256']}_{s['mode']}"
            if not (cp.is_file() and cp.stat().st_size > 10 and cp.read_bytes()[:5] == b"%PDF-"):
                uncached_by_key[cache_k] = s

    uncached = list(uncached_by_key.values())
    if uncached:
        soffice = resolve_soffice(soffice_arg)
        workers = min(os.cpu_count() or 4, 6, max(1, (len(uncached) + 3) // 4))
        chunks: list[list[dict]] = [[] for _ in range(workers)]
        for i, item in enumerate(uncached):
            chunks[i % workers].append(item)
        tasks = [(soffice, ch, str(page_cache_dir)) for ch in chunks if ch]
        if len(tasks) == 1:
            _convert_batch_worker(tasks[0])
        else:
            with ProcessPoolExecutor(max_workers=len(tasks)) as pool:
                list(pool.map(_convert_batch_worker, tasks))

    volumes_out: list[dict] = []
    for v in volume_specs:
        v_idx = v["volume_index"]
        vol_name = "案卷材料.pdf" if (single_volume and vol_count == 1) else f"案卷材料_第{v_idx:02d}册.pdf"
        merged = pdfium.PdfDocument.new()
        cur_page = 1
        page_spans: list[dict] = []
        try:
            for s in v["segments"]:
                src_pdf = pdfium.PdfDocument(s["cache_pdf_path"])
                try:
                    p_len = len(src_pdf)
                    merged.import_pages(src_pdf, list(range(p_len)))
                    page_spans.append(
                        {
                            "segment_index": s["segment_index"],
                            "mode": s["mode"],
                            "start_page": cur_page,
                            "end_page": cur_page + p_len - 1,
                        }
                    )
                    cur_page += p_len
                finally:
                    src_pdf.close()
            tmp_vol = vol_cache_dir / f".tmp-{os.getpid()}-{vol_name}"
            merged.save(str(tmp_vol))
        finally:
            merged.close()

        final_cache_vol = vol_cache_dir / vol_name
        os.replace(tmp_vol, final_cache_vol)
        digest = sha256_file(final_cache_vol)
        size_b = final_cache_vol.stat().st_size
        shutil.copyfile(final_cache_vol, out_dir / vol_name)
        volumes_out.append(
            {
                "volume_index": v_idx,
                "name": vol_name,
                "sha256": digest,
                "bytes": size_b,
                "page_count": cur_page - 1,
                "doc_count": v["doc_count"],
                "scan_pages": [
                    p
                    for sp in page_spans
                    if sp["mode"] == "scan"
                    for p in range(sp["start_page"], sp["end_page"] + 1)
                ],
            }
        )

    meta = {
        "schema": CACHE_SCHEMA_VERSION,
        "scan_dpi": SCAN_DPI,
        "volume_count": len(volumes_out),
        "volumes": volumes_out,
    }
    tmp_meta = vol_cache_dir / f".tmp-{os.getpid()}-manifest.json"
    tmp_meta.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_meta, cached_meta_path)
    miss_res = {"cache": "miss", "manifest_key": manifest_key, **meta}
    if args.result_file:
        Path(args.result_file).write_text(json.dumps(miss_res, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(miss_res, ensure_ascii=False))


if __name__ == "__main__":
    main()
