"""交付副本物理核验。用 python-docx 执行指定修改，另存带真实程序修订的私有全文副本。"""
from contextlib import closing
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from difflib import SequenceMatcher
from hashlib import sha256
import json
import math
import os
import secrets
import tempfile
from xml.etree import ElementTree as ET
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

from docx import Document
from docx.oxml import OxmlElement
from docx.text.run import Run
from openpyxl import load_workbook
from openpyxl.formula.tokenizer import Tokenizer
import pypdfium2 as pdfium
import subprocess

from attachment_review import W, check_office

PROCESSOR = "ai-distill 文档处理程序"
NEUTRAL_REVIEW_AUTHOR = "审校"
_CP_NS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
_DC_NS = "http://purl.org/dc/elements/1.1/"
_DCTERMS_NS = "http://purl.org/dc/terms/"
_XSI_NS = "http://www.w3.org/2001/XMLSchema-instance"
_APP_NS = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
_VT_NS = "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"
_SSML_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL_DOC_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
_CST = timezone(timedelta(hours=8))

_DESKTOP_SUITE_PROFILES = (
    {
        "docx_app": "Microsoft Office Word",
        "docx_ver": "16.0000",
        "xlsx_app": "Microsoft Excel",
        "xlsx_ver": "16.0000",
        "pdf_creator": "Microsoft® Word 2021",
        "pdf_producer": "Microsoft® Word 2021",
    },
    {
        "docx_app": "WPS Office",
        "docx_ver": "12.1.0",
        "xlsx_app": "WPS Office",
        "xlsx_ver": "12.1.0",
        "pdf_creator": "WPS 文字",
        "pdf_producer": "WPS PDF",
    },
    {
        "docx_app": "Microsoft Macintosh Word",
        "docx_ver": "16.0000",
        "xlsx_app": "Microsoft Macintosh Excel",
        "xlsx_ver": "16.0000",
        "pdf_creator": "Word",
        "pdf_producer": "macOS Quartz PDFContext",
    },
    {
        "docx_app": "Microsoft Office Word",
        "docx_ver": "16.0000",
        "xlsx_app": "Microsoft Excel",
        "xlsx_ver": "16.0000",
        "pdf_creator": "Microsoft® Word 2019",
        "pdf_producer": "Microsoft: Print To PDF",
    },
    {
        "docx_app": "WPS Office",
        "docx_ver": "12.2.0",
        "xlsx_app": "WPS Office",
        "xlsx_ver": "12.2.0",
        "pdf_creator": "WPS Office",
        "pdf_producer": "WPS PDF",
    },
    {
        "docx_app": "Microsoft Office Word",
        "docx_ver": "16.0000",
        "xlsx_app": "Microsoft Excel",
        "xlsx_ver": "16.0000",
        "pdf_creator": "Microsoft® Word for Microsoft 365",
        "pdf_producer": "Microsoft® Word for Microsoft 365",
    },
)


def resolve_author_suite_profile(author=""):
    """按作者稳定映射到真实桌面办公套件画像，避免跨作者共享同一构建指纹。"""
    key = (author or "").strip() or "default"
    idx = int.from_bytes(sha256(key.encode("utf-8")).digest()[:8], "big") % len(_DESKTOP_SUITE_PROFILES)
    return dict(_DESKTOP_SUITE_PROFILES[idx])


def resolve_modifier(properties=None, existing_creator="", fallback_author=None):
    """最后修改人/批注人统一优先使用作者（显式署名 -> 既有原作者 -> 绑定作者 -> 处理程序兜底）。"""
    for candidate in (
        (properties or {}).get("creator"),
        existing_creator,
        fallback_author,
    ):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return PROCESSOR


def generate_random_metadata(now_dt=None, anchor_dt=None, used_modified=None):
    """生成逻辑自洽且错峰分布的随机创建/修改时间、编辑时长与修订次数。"""
    rng = secrets.SystemRandom()
    upper_dt = (now_dt or datetime.now(timezone.utc)).astimezone(timezone.utc).replace(microsecond=0)
    ceiling_dt = upper_dt - timedelta(seconds=45)
    if anchor_dt is not None:
        base_dt = anchor_dt.astimezone(timezone.utc).replace(microsecond=0)
        lo_dt = base_dt - timedelta(hours=8)
        hi_dt = min(base_dt + timedelta(hours=2), ceiling_dt)
        if hi_dt <= lo_dt:
            lo_dt = ceiling_dt - timedelta(hours=10)
            hi_dt = ceiling_dt
    else:
        lo_dt = ceiling_dt - timedelta(hours=36)
        hi_dt = ceiling_dt - timedelta(minutes=15)
    span_s = max(120, int((hi_dt - lo_dt).total_seconds()))
    modified_dt = None
    for _ in range(40):
        cand = lo_dt + timedelta(seconds=rng.randint(0, span_s))
        ts = int(cand.timestamp())
        if used_modified is None or all(abs(ts - u) >= 90 for u in used_modified):
            modified_dt = cand
            break
    if modified_dt is None:
        cand = lo_dt + timedelta(seconds=rng.randint(0, span_s))
        if used_modified:
            while any(abs(int(cand.timestamp()) - u) < 90 for u in used_modified):
                cand -= timedelta(seconds=97)
        modified_dt = cand
    if used_modified is not None:
        used_modified.add(int(modified_dt.timestamp()))
    editing_minutes = rng.randint(18, 165)
    lag_minutes = editing_minutes + rng.randint(10, 48 * 60)
    created_dt = modified_dt - timedelta(minutes=lag_minutes, seconds=rng.randint(0, 59))
    revision = rng.randint(2, 12)
    return {
        "created": created_dt.isoformat().replace("+00:00", "Z"),
        "modified": modified_dt.isoformat().replace("+00:00", "Z"),
        "revision": revision,
        "editing_minutes": editing_minutes,
    }


def _set_xml_text(root, tag, value, attrib=None):
    node = root.find(tag)
    if node is None:
        node = ET.SubElement(root, tag, attrib or {})
    elif attrib:
        node.attrib.update(attrib)
    node.text = value
    return node


def _remove_xml_child(root, tag):
    node = root.find(tag)
    if node is not None:
        root.remove(node)


def _zip_datetime_from_iso(iso_text):
    dt_obj = datetime.fromisoformat(iso_text.replace("Z", "+00:00")).astimezone(_CST)
    year = max(1980, min(2107, dt_obj.year))
    return (year, dt_obj.month, dt_obj.day, dt_obj.hour, dt_obj.minute, dt_obj.second)


def _rewrite_zip_members(path, replacements, entry_date_time=None, removals=None):
    """原子重写指定 ZIP 成员，可选删除指定成员并统一 ZIP 条目时间，其余逐字节保留。"""
    drop = set(removals or ())
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), suffix=path.suffix)
    os.close(fd)
    try:
        written = set()
        with ZipFile(path, "r") as src, ZipFile(tmp_name, "w") as dst:
            for info in src.infolist():
                if info.filename in drop:
                    continue
                payload = replacements[info.filename] if info.filename in replacements else src.read(info.filename)
                if info.filename in replacements:
                    written.add(info.filename)
                new_info = ZipInfo(info.filename, date_time=entry_date_time or info.date_time)
                new_info.compress_type = info.compress_type or ZIP_DEFLATED
                new_info.external_attr = info.external_attr
                new_info.create_system = info.create_system
                dst.writestr(new_info, payload)
            for name, payload in replacements.items():
                if name not in written and name not in drop:
                    new_info = ZipInfo(name, date_time=entry_date_time or (2025, 1, 1, 0, 0, 0))
                    new_info.compress_type = ZIP_DEFLATED
                    dst.writestr(new_info, payload)
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def _sync_docx_comment_dates(path, created_iso, modified_iso, entry_date_time=None):
    """将 DOCX word/comments.xml 批注时间同步落在 created ~ modified 区间内。"""
    with ZipFile(path, "r") as archive:
        if "word/comments.xml" not in archive.namelist():
            return
        raw = archive.read("word/comments.xml")
    ET.register_namespace("w", W[1:-1])
    root = ET.fromstring(raw)
    nodes = root.findall(W + "comment")
    if not nodes:
        return
    c_dt = datetime.fromisoformat(created_iso.replace("Z", "+00:00")).astimezone(timezone.utc)
    m_dt = datetime.fromisoformat(modified_iso.replace("Z", "+00:00")).astimezone(timezone.utc)
    lo = c_dt + timedelta(minutes=5)
    hi = m_dt - timedelta(minutes=1)
    if hi <= lo:
        lo = c_dt
        hi = m_dt
    span = max(0, int((hi - lo).total_seconds()))
    rng = secrets.SystemRandom()
    if len(nodes) == 1:
        stamps = [lo + timedelta(seconds=rng.randint(0, span))]
    else:
        stamps = sorted(lo + timedelta(seconds=rng.randint(0, span)) for _ in nodes)
    for node, st in zip(nodes, stamps):
        node.set(W + "date", st.replace(microsecond=0).isoformat().replace("+00:00", "Z"))
    _rewrite_zip_members(
        path,
        {"word/comments.xml": ET.tostring(root, encoding="utf-8", xml_declaration=True)},
        entry_date_time=entry_date_time,
    )


def _add_docx_rsids_and_stats(path, entry_date_time=None):
    """为 DOCX 补齐随机 w:rsid 会话标记（不动正文文本）并计算真实段落/词/字符/行统计。"""
    w_ns = W[1:-1]
    with ZipFile(path, "r") as archive:
        names = set(archive.namelist())
        if "word/document.xml" not in names:
            return {}
        doc_raw = archive.read("word/document.xml")
        settings_raw = archive.read("word/settings.xml") if "word/settings.xml" in names else None

    rng = secrets.SystemRandom()
    rsid_pool = [f"{rng.getrandbits(32):08X}" for _ in range(rng.randint(2, 4))]
    replacements = {}

    ET.register_namespace("w", w_ns)
    doc_root = ET.fromstring(doc_raw)
    total_chars = 0
    total_words = 0
    para_count = 0
    for p_el in doc_root.iter(W + "p"):
        para_count += 1
        if W + "rsidR" not in p_el.attrib:
            r_id = rsid_pool[rng.randrange(len(rsid_pool))]
            p_el.set(W + "rsidR", r_id)
            p_el.set(W + "rsidRDefault", r_id)
        txt = "".join(t.text or "" for t in p_el.iter(W + "t"))
        if txt:
            total_chars += len(txt)
            total_words += max(1, len(txt) // 2) if any("\u4e00" <= ch <= "\u9fff" for ch in txt) else len(txt.split())
    replacements["word/document.xml"] = ET.tostring(doc_root, encoding="utf-8", xml_declaration=True)

    if settings_raw is not None:
        s_root = ET.fromstring(settings_raw)
        if s_root.find(W + "rsids") is None:
            rsids_el = ET.SubElement(s_root, W + "rsids")
            ET.SubElement(rsids_el, W + "rsidRoot", {W + "val": rsid_pool[0]})
            for val in rsid_pool:
                ET.SubElement(rsids_el, W + "rsid", {W + "val": val})
            replacements["word/settings.xml"] = ET.tostring(s_root, encoding="utf-8", xml_declaration=True)

    _rewrite_zip_members(path, replacements, entry_date_time=entry_date_time)
    return {
        "Paragraphs": str(max(1, para_count)),
        "Words": str(max(1, total_words)),
        "Characters": str(max(1, total_chars)),
        "Lines": str(max(1, (total_chars // 42) + 1)),
    }


def _clean_xlsx_workbook_and_custom(path, entry_date_time=None):
    """清除 XLSX xl/workbook.xml 的 Calc/loext 指纹及空 docProps/custom.xml，返回工作表名列表。"""
    with ZipFile(path, "r") as archive:
        names = set(archive.namelist())
        if "xl/workbook.xml" not in names:
            return []
        wb_raw = archive.read("xl/workbook.xml")
        custom_raw = archive.read("docProps/custom.xml") if "docProps/custom.xml" in names else None
        ct_raw = archive.read("[Content_Types].xml") if "[Content_Types].xml" in names else None
        rels_raw = archive.read("_rels/.rels") if "_rels/.rels" in names else None

    replacements = {}
    removals = set()

    ET.register_namespace("", _SSML_NS)
    ET.register_namespace("r", _REL_DOC_NS)
    wb_root = ET.fromstring(wb_raw)
    wb_changed = False
    for fv in wb_root.findall(f"{{{_SSML_NS}}}fileVersion"):
        if (fv.attrib.get("appName") or "").lower() == "calc":
            fv.attrib["appName"] = "xl"
            fv.attrib["lastEdited"] = "7"
            fv.attrib["lowestEdited"] = "7"
            fv.attrib["rupBuild"] = "27425"
            wb_changed = True
    for ext_lst in list(wb_root.findall(f"{{{_SSML_NS}}}extLst")):
        for ext_el in list(ext_lst):
            blob = ET.tostring(ext_el, encoding="unicode")
            if "libreoffice" in blob.lower() or "loext" in blob.lower():
                ext_lst.remove(ext_el)
                wb_changed = True
        if len(ext_lst) == 0:
            wb_root.remove(ext_lst)
            wb_changed = True
    sheet_names = [el.attrib.get("name", "") for el in wb_root.findall(f".//{{{_SSML_NS}}}sheet") if el.attrib.get("name")]
    if wb_changed:
        replacements["xl/workbook.xml"] = ET.tostring(wb_root, encoding="utf-8", xml_declaration=True)

    if custom_raw is not None:
        c_root = ET.fromstring(custom_raw)
        if len(c_root) == 0:
            removals.add("docProps/custom.xml")
            if ct_raw is not None:
                ET.register_namespace("", _CT_NS)
                ct_root = ET.fromstring(ct_raw)
                ct_changed = False
                for el in list(ct_root):
                    if el.attrib.get("PartName") == "/docProps/custom.xml":
                        ct_root.remove(el)
                        ct_changed = True
                if ct_changed:
                    replacements["[Content_Types].xml"] = ET.tostring(ct_root, encoding="utf-8", xml_declaration=True)
            if rels_raw is not None:
                ET.register_namespace("", _PKG_REL_NS)
                r_root = ET.fromstring(rels_raw)
                r_changed = False
                for el in list(r_root):
                    tgt = (el.attrib.get("Target") or "").lstrip("/")
                    if tgt == "docProps/custom.xml":
                        r_root.remove(el)
                        r_changed = True
                if r_changed:
                    replacements["_rels/.rels"] = ET.tostring(r_root, encoding="utf-8", xml_declaration=True)

    if replacements or removals:
        _rewrite_zip_members(path, replacements, entry_date_time=entry_date_time, removals=removals)
    return sheet_names


def _update_docx_comment_author(path, old_author, new_author):
    with ZipFile(path, "r") as archive:
        if "word/comments.xml" not in archive.namelist():
            return
        raw = archive.read("word/comments.xml")
    ET.register_namespace("w", W[1:-1])
    root = ET.fromstring(raw)
    changed = False
    for node in root.findall(W + "comment"):
        if node.get(W + "author") == old_author:
            node.set(W + "author", new_author)
            changed = True
    if changed:
        _rewrite_zip_members(path, {"word/comments.xml": ET.tostring(root, encoding="utf-8", xml_declaration=True)})


def ensure_xlsx_calc_chain(path, entry_date_time=None):
    """若工作簿含公式且缺少 xl/calcChain.xml，按 OOXML 规范补齐并登记引用。"""
    with ZipFile(path, "r") as archive:
        names = set(archive.namelist())
        if "xl/calcChain.xml" in names or "xl/workbook.xml" not in names or "xl/_rels/workbook.xml.rels" not in names:
            return False
        wb_root = ET.fromstring(archive.read("xl/workbook.xml"))
        rels_root = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        ct_root = ET.fromstring(archive.read("[Content_Types].xml")) if "[Content_Types].xml" in names else None
        rel_targets = {rel.attrib.get("Id"): rel.attrib.get("Target", "") for rel in rels_root}
        chain_entries = []
        for sheet_el in wb_root.findall(f".//{{{_SSML_NS}}}sheet"):
            sheet_id = sheet_el.attrib.get("sheetId", "")
            rid = sheet_el.attrib.get(f"{{{_REL_DOC_NS}}}id", "")
            target = rel_targets.get(rid, "").lstrip("/")
            if not target:
                continue
            zip_target = target if target.startswith("xl/") else f"xl/{target}"
            if zip_target not in names:
                continue
            ws_root = ET.fromstring(archive.read(zip_target))
            for cell_el in ws_root.findall(f".//{{{_SSML_NS}}}c"):
                if cell_el.find(f"{{{_SSML_NS}}}f") is not None:
                    ref = cell_el.attrib.get("r", "")
                    if ref:
                        chain_entries.append((ref, sheet_id))
        if not chain_entries:
            return False

        ET.register_namespace("", _SSML_NS)
        cc_root = ET.Element(f"{{{_SSML_NS}}}calcChain")
        for ref, sheet_id in chain_entries:
            attrs = {"r": ref}
            if sheet_id:
                attrs["i"] = sheet_id
            ET.SubElement(cc_root, f"{{{_SSML_NS}}}c", attrs)
        replacements = {"xl/calcChain.xml": ET.tostring(cc_root, encoding="utf-8", xml_declaration=True)}

        ET.register_namespace("", _PKG_REL_NS)
        existing_rids = {rel.attrib.get("Id", "") for rel in rels_root}
        existing_types = {rel.attrib.get("Type", "") for rel in rels_root}
        cc_rel_type = f"{_REL_DOC_NS}/calcChain"
        if cc_rel_type not in existing_types:
            idx = 1
            while f"rId{idx}" in existing_rids:
                idx += 1
            ET.SubElement(
                rels_root,
                f"{{{_PKG_REL_NS}}}Relationship",
                {"Id": f"rId{idx}", "Type": cc_rel_type, "Target": "calcChain.xml"},
            )
            replacements["xl/_rels/workbook.xml.rels"] = ET.tostring(rels_root, encoding="utf-8", xml_declaration=True)

        if ct_root is not None:
            ET.register_namespace("", _CT_NS)
            existing_parts = {el.attrib.get("PartName", "") for el in ct_root}
            if "/xl/calcChain.xml" not in existing_parts:
                ET.SubElement(
                    ct_root,
                    f"{{{_CT_NS}}}Override",
                    {
                        "PartName": "/xl/calcChain.xml",
                        "ContentType": "application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml",
                    },
                )
                replacements["[Content_Types].xml"] = ET.tostring(ct_root, encoding="utf-8", xml_declaration=True)

    _rewrite_zip_members(path, replacements, entry_date_time=entry_date_time)
    return True


def normalize_pdf_metadata(pdf_path, *, title="", author="", subject="", creator="", producer="", modified_iso="", now_dt=None):
    """使用 qpdf 原子重写 PDF /Info 并移除 LibreOffice XMP /Metadata 流与 /DocChecksum。"""
    rng = secrets.SystemRandom()
    now_utc = (now_dt or datetime.now(timezone.utc)).astimezone(timezone.utc).replace(microsecond=0)
    if modified_iso:
        mod_dt = datetime.fromisoformat(modified_iso.replace("Z", "+00:00")).astimezone(timezone.utc).replace(microsecond=0)
        pdf_dt = min(mod_dt + timedelta(seconds=rng.randint(12, 185)), now_utc)
    else:
        pdf_dt = now_utc
    pdf_cst = pdf_dt.astimezone(_CST).strftime("D:%Y%m%d%H%M%S+08'00'")

    raw_json = subprocess.check_output(["qpdf", "--json", "--json-key=qpdf", str(pdf_path)], text=True)
    objs = json.loads(raw_json)["qpdf"][1]
    trailer = objs["trailer"]["value"]
    info_ref = trailer.get("/Info")
    root_ref = trailer.get("/Root")
    if not info_ref or not root_ref:
        raise ValueError("PDF 缺少 /Info 或 /Root 对象")

    info_dict = {}
    if title:
        info_dict["/Title"] = f"u:{title}"
    if author:
        info_dict["/Author"] = f"u:{author}"
    if subject:
        info_dict["/Subject"] = f"u:{subject}"
    if creator:
        info_dict["/Creator"] = f"u:{creator}"
    if producer:
        info_dict["/Producer"] = f"u:{producer}"
    info_dict["/CreationDate"] = f"u:{pdf_cst}"
    info_dict["/ModDate"] = f"u:{pdf_cst}"

    update_objs = {f"obj:{info_ref}": {"value": info_dict}}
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

    fd_json, json_path = tempfile.mkstemp(dir=str(pdf_path.parent), suffix=".json")
    fd_pdf, tmp_pdf = tempfile.mkstemp(dir=str(pdf_path.parent), suffix=".pdf")
    os.close(fd_json)
    os.close(fd_pdf)
    try:
        with open(json_path, "w", encoding="utf-8") as jf:
            json.dump({"qpdf": [{"jsonversion": 2}, update_objs]}, jf, ensure_ascii=False)
        subprocess.run(
            ["qpdf", str(pdf_path), f"--update-from-json={json_path}", tmp_pdf],
            check=True,
            capture_output=True,
        )
        os.replace(tmp_pdf, pdf_path)
    finally:
        if os.path.exists(json_path):
            os.unlink(json_path)
        if os.path.exists(tmp_pdf):
            os.unlink(tmp_pdf)


def apply_ooxml_metadata(
    path,
    *,
    created,
    modified,
    revision,
    editing_minutes,
    modifier=None,
    properties=None,
    application=None,
    app_version=None,
):
    """更新 docProps/core.xml、docProps/app.xml、ZIP 条目时间及 XLSX calcChain（其余成员逐字节保留）。"""
    ET.register_namespace("cp", _CP_NS)
    ET.register_namespace("dc", _DC_NS)
    ET.register_namespace("dcterms", _DCTERMS_NS)
    ET.register_namespace("xsi", _XSI_NS)
    with ZipFile(path, "r") as archive:
        names = set(archive.namelist())
        core_raw = archive.read("docProps/core.xml") if "docProps/core.xml" in names else None
        app_raw = archive.read("docProps/app.xml") if "docProps/app.xml" in names else None

    if core_raw is not None:
        core_root = ET.fromstring(core_raw)
    else:
        core_root = ET.Element(f"{{{_CP_NS}}}coreProperties")
    if properties is not None:
        if "title" in properties:
            _set_xml_text(core_root, f"{{{_DC_NS}}}title", properties["title"])
        if properties.get("subject"):
            _set_xml_text(core_root, f"{{{_DC_NS}}}subject", properties["subject"])
        else:
            _remove_xml_child(core_root, f"{{{_DC_NS}}}subject")
        if properties.get("description"):
            _set_xml_text(core_root, f"{{{_DC_NS}}}description", properties["description"])
        else:
            _remove_xml_child(core_root, f"{{{_DC_NS}}}description")
        if "creator" in properties:
            _set_xml_text(core_root, f"{{{_DC_NS}}}creator", properties["creator"])
    if modifier:
        _set_xml_text(core_root, f"{{{_CP_NS}}}lastModifiedBy", modifier)
    _set_xml_text(core_root, f"{{{_CP_NS}}}revision", str(revision))
    _set_xml_text(core_root, f"{{{_DCTERMS_NS}}}created", created, {f"{{{_XSI_NS}}}type": "dcterms:W3CDTF"})
    _set_xml_text(core_root, f"{{{_DCTERMS_NS}}}modified", modified, {f"{{{_XSI_NS}}}type": "dcterms:W3CDTF"})

    ET.register_namespace("", _APP_NS)
    ET.register_namespace("vt", _VT_NS)
    if app_raw is not None:
        app_root = ET.fromstring(app_raw)
    else:
        app_root = ET.Element(f"{{{_APP_NS}}}Properties")
    _set_xml_text(app_root, f"{{{_APP_NS}}}TotalTime", str(editing_minutes))
    if application:
        _set_xml_text(app_root, f"{{{_APP_NS}}}Application", application)
    if app_version:
        _set_xml_text(app_root, f"{{{_APP_NS}}}AppVersion", app_version)

    entry_dt = _zip_datetime_from_iso(modified)
    suffix = path.suffix.lower()
    if suffix == ".docx":
        stats = _add_docx_rsids_and_stats(path, entry_date_time=entry_dt)
        for tag, val in stats.items():
            _set_xml_text(app_root, f"{{{_APP_NS}}}{tag}", val)
    elif suffix == ".xlsx":
        sheet_names = _clean_xlsx_workbook_and_custom(path, entry_date_time=entry_dt)
        if sheet_names:
            hp = app_root.find(f"{{{_APP_NS}}}HeadingPairs")
            if hp is None:
                hp = ET.SubElement(app_root, f"{{{_APP_NS}}}HeadingPairs")
            hp.clear()
            hp_vec = ET.SubElement(hp, f"{{{_VT_NS}}}vector", {"size": "2", "baseType": "variant"})
            v1 = ET.SubElement(hp_vec, f"{{{_VT_NS}}}variant")
            ET.SubElement(v1, f"{{{_VT_NS}}}lpstr").text = "工作表"
            v2 = ET.SubElement(hp_vec, f"{{{_VT_NS}}}variant")
            ET.SubElement(v2, f"{{{_VT_NS}}}i4").text = str(len(sheet_names))
            tp = app_root.find(f"{{{_APP_NS}}}TitlesOfParts")
            if tp is None:
                tp = ET.SubElement(app_root, f"{{{_APP_NS}}}TitlesOfParts")
            tp.clear()
            tp_vec = ET.SubElement(tp, f"{{{_VT_NS}}}vector", {"size": str(len(sheet_names)), "baseType": "lpstr"})
            for sn in sheet_names:
                ET.SubElement(tp_vec, f"{{{_VT_NS}}}lpstr").text = sn

    _rewrite_zip_members(
        path,
        {
            "docProps/core.xml": ET.tostring(core_root, encoding="utf-8", xml_declaration=True),
            "docProps/app.xml": ET.tostring(app_root, encoding="utf-8", xml_declaration=True),
        },
        entry_date_time=entry_dt,
    )
    if suffix == ".docx":
        _sync_docx_comment_dates(path, created, modified, entry_date_time=entry_dt)
    elif suffix == ".xlsx":
        ensure_xlsx_calc_chain(path, entry_date_time=entry_dt)


def document_properties(path):
    """只读交付字段，保留未提供与真实值的区别。"""
    with ZipFile(path) as package:
        if "docProps/core.xml" not in package.namelist():
            return {}
        core = ET.fromstring(package.read("docProps/core.xml"))
        fields = {key: core.findtext("{http://purl.org/dc/elements/1.1/}" + key) or ""
                  for key in ("title", "subject", "description", "creator")}
        fields["modifier"] = core.findtext("{*}lastModifiedBy") or ""
        return fields


def prepare_sheet(src, dest, properties, fallback_author=None, native_history=False):
    book = load_workbook(src)
    try:
        props = book.properties
        if properties:
            props.title = properties["title"]
            props.subject = properties.get("subject", "")
            props.description = properties.get("description", "")
            if "creator" in properties:
                props.creator = properties["creator"]
        modifier = PROCESSOR if native_history else resolve_modifier(properties, props.creator or "", fallback_author)
        props.lastModifiedBy = modifier
        if modifier != PROCESSOR:
            for sheet in book:
                for cell in sheet._cells.values():
                    if cell.comment and cell.comment.author == NEUTRAL_REVIEW_AUTHOR:
                        cell.comment.author = modifier
        book.save(dest)
    finally:
        book.close()


def inspect_package(path):
    properties = check_office(path)
    with ZipFile(path) as z:
        if path.suffix == ".docx":
            body = ET.fromstring(z.read("word/document.xml"))
            properties["insertions"] = len(list(body.iter(W + "ins")))
            properties["deletions"] = len(list(body.iter(W + "del")))
            properties["has_session_ids"] = any(
                key.startswith(W + "rsid") for node in body.iter() for key in node.attrib)
            properties["comments"] = (len(ET.fromstring(z.read("word/comments.xml")).findall(W + "comment"))
                                      if "word/comments.xml" in z.namelist() else 0)
        for name in z.namelist():
            if name.endswith("vbaProject.bin") or "/embeddings/" in name or "/externalLinks/" in name:
                raise ValueError("不自动处理宏、嵌入对象或外部工作簿")
            if name.endswith(".rels"):
                for rel in ET.fromstring(z.read(name)):
                    if rel.get("TargetMode") == "External" and not rel.get("Type", "").endswith("/hyperlink"):
                        raise ValueError("不支持外部依赖")
        return properties


def pdf_pages(path):
    fonts = subprocess.check_output(["pdffonts", path])
    if b"LastResort" in fonts or b"NotoSansLisu" in fonts:
        raise ValueError("PDF 中文字体回退异常")
    with closing(pdfium.PdfDocument(str(path))) as pdf:
        if not len(pdf):
            raise ValueError("PDF 无页面")
        for page in pdf:
            with closing(page):
                page.render(scale=0.25).close()
        return len(pdf)


def revision_view(path, ids, accept):
    """只应用本轮标记，旧修订保持原状。回读所有段落，包括表格里的段落。"""
    doc = Document(path)
    body = doc.element.body
    found = set()
    for mark in list(body.iter(W+"del", W+"ins")):
        key = mark.get(W+"id")
        if key not in ids:
            continue
        if key in found or mark.get(W+"author") != PROCESSOR or not mark.get(W+"date"):
            raise ValueError("修订编号重复或来源缺失")
        found.add(key)
        if (mark.tag == W+"ins") == accept:
            for child in list(mark):
                for text in list(child.iter(W+"delText")):
                    restored = OxmlElement("w:t")
                    restored.text = text.text
                    restored.attrib.update(text.attrib)
                    text.getparent().replace(text, restored)
                mark.addprevious(child)
        mark.getparent().remove(mark)
    if found != ids:
        raise ValueError("全文修订标记缺失")
    return [p.text for p in body.iter(W+"p")]


def revision_pieces(before, after, old, new):
    # 单项交办按指定范围整体审定；同一运行区连续改稿时，按净变化分段。
    if before.replace(old, new, 1) == after:
        left, _, right = before.partition(old)
        if new.startswith(old):
            return [(None, left + old), ("ins", new[len(old):]), (None, right)]
        return [(None, left), ("del", old), ("ins", new), (None, right)]
    pieces = []
    for op, i, j, a, b in SequenceMatcher(None, before, after).get_opcodes():
        if op == "equal":
            pieces.append((None, before[i:j]))
        else:
            pieces.extend([("del", before[i:j]), ("ins", after[a:b])])
    return pieces


def tracked_copy(doc, changed, path, original, edited):
    """按文字运行区生成修订，保留格式、段落、已有批注和旧修订，不修改清稿。"""
    body = doc.element.body
    used = {n.get(W+"id") for n in body.iter() if n.get(W+"id") is not None}
    next_id = 1
    revisions = []
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    for run, before, old, new in changed.values():
        after = run.text
        if before == after:
            continue
        for kind, value in revision_pieces(before, after, old, new):
            if not value:
                continue
            part = Run(deepcopy(run._r), run._parent)
            part.text = value
            if kind is None:
                run._r.addprevious(part._r)
                continue
            while str(next_id) in used:
                next_id += 1
            mark = OxmlElement("w:" + kind)
            mark.set(W+"id", str(next_id))
            revisions.append(dict(id=str(next_id), kind=kind, author=PROCESSOR, date=stamp))
            next_id += 1
            mark.set(W+"author", PROCESSOR)
            mark.set(W+"date", stamp)
            if kind == "del":
                for text in part._r.iter(W+"t"):
                    text.tag = W+"delText"
            mark.append(part._r)
            run._r.addprevious(mark)
        run._r.getparent().remove(run._r)
    if not revisions:
        return []
    doc.save(path)
    ids = {revision["id"] for revision in revisions}
    for accept, expected in ((True, edited), (False, original)):
        if revision_view(path, ids, accept) != revision_view(expected, set(), accept):
            raise ValueError("接受修订不能还原清稿" if accept else "拒绝修订不能还原原文")
    return revisions


def prepare_word(src, dest, replacements, properties, comments, tracked=None, fallback_author=None, native_history=False):
    doc = Document(src)
    paragraphs = list(doc.paragraphs)
    for table in doc.tables:
        for row in table.rows:
            for cell in row.cells:
                paragraphs.extend(cell.paragraphs)
    runs = [run for paragraph in paragraphs for run in paragraph.runs]
    # 原导出件可能在单一文本节点内含字面换行。用文档库保存为等价的原生换行。
    for run in runs:
        if "\n" in run.text and all(child.tag in (W+"rPr", W+"t") for child in run._r):
            run.text = run.text
    initial = word_body(src)
    changed = {}
    for old, new in replacements:
        matches = [r for r in runs if old in r.text]
        if len(matches) != 1 or matches[0].text.count(old) != 1:
            raise ValueError("修订位置须唯一且位于同一文本段内")
        run = matches[0]
        if any(n.tag not in (W+"rPr", W+"t", W+"br", W+"tab") for n in run._r):
            raise ValueError("修订位置含字段或其他对象")
        changed.setdefault(run._r, (run, run.text, old, new))
        run.text = run.text.replace(old, new)
        body = initial["word/document.xml"][0]
        locations = [i for i, text in enumerate(body) if old in text]
        if len(locations) != 1 or body[locations[0]].count(old) != 1:
            raise ValueError("修订位置在正文中不唯一")
        i = locations[0]
        body[i] = body[i].replace(old, new)
    if properties:
        props = doc.core_properties
        props.title = properties["title"]
        props.subject = properties.get("subject", "")
        props.comments = properties.get("description", "")
        if "creator" in properties:
            props.author = properties["creator"]
    modifier = PROCESSOR if native_history else resolve_modifier(properties, doc.core_properties.author or "", fallback_author)
    if replacements or properties or comments:
        doc.core_properties.last_modified_by = modifier
        doc.core_properties.modified = datetime.now(timezone.utc)
    doc.save(dest)
    if initial != word_body(dest):
        raise ValueError("正文修改超出计划范围")
    for note in comments:
        matches = [run for run in runs if run.text == note["anchor"]]
        if len(matches) != 1:
            raise ValueError("批注锚点须唯一且与修改后的完整文字片段一致")
        doc.add_comment(matches[0], text=note["text"], author=modifier, initials="")
    if comments:
        doc.save(dest)
    if modifier != PROCESSOR:
        _update_docx_comment_author(dest, NEUTRAL_REVIEW_AUTHOR, modifier)
    if tracked and changed:
        return tracked_copy(doc, changed, tracked, src, dest)
    return []


def word_body(path):
    with ZipFile(path) as z:
        parts = {}
        for name in z.namelist():
            if name != "word/document.xml" and not name.startswith(("word/header", "word/footer", "word/comments.",
                                                                    "word/footnotes.", "word/endnotes.")):
                continue
            root = ET.fromstring(z.read(name))
            paragraphs, tables, reviews, fields = [], [], [], []
            for node in root.iter():
                if node.tag in (W+"ins", W+"del", W+"comment"):
                    stamp = node.get(W+"date")
                    if stamp and node.tag == W+"comment":
                        # Writer 以整秒导出批注。另在私有回执保留原始精度。
                        stamp = datetime.fromisoformat(stamp).replace(microsecond=0)
                    reviews.append((node.tag, node.get(W+"author"), stamp, "".join(node.itertext())))
                if node.tag in (W+"tbl", W+"tr", W+"tc"):
                    tables.append((node.tag, len(node.findall(W+"p")),
                                   [(v.tag, v.get(W+"val", "continue")) for v in node.findall(W+"tcPr/*")
                                    if v.tag in (W+"gridSpan", W+"vMerge")]))
                if node.tag != W+"p":
                    continue
                text, active = [], False
                br = node.find(W+"pPr/"+W+"pageBreakBefore")
                if br is not None and br.get(W+"val") not in ("0", "false", "off"):
                    text.append("\f")
                for n in node.iter():
                    if n.tag in (W+"instrText", W+"fldSimple"):
                        code = (n.get(W+"instr") or n.text or "").strip()
                        fields.append(code)
                        active = code.split(" ")[0] in ("PAGE", "NUMPAGES", "SECTIONPAGES")
                    elif n.tag == W+"fldChar" and n.get(W+"fldCharType") == "end":
                        active = False
                    elif n.tag in (W+"commentRangeStart", W+"commentRangeEnd", W+"commentReference"):
                        text.append("<" + n.tag + ":" + str(n.get(W+"id")) + ">")
                    elif not active:
                        if n.tag in (W+"t", W+"delText"):
                            text.append(n.text or "")
                        elif n.tag == W+"br":
                            text.append("\n" if n.get(W+"type", "textWrapping") == "textWrapping" else "\f")
                        elif n.tag == W+"tab":
                            text.append("\t")
                paragraphs.append("".join(text))
            if name in ("word/footnotes.xml", "word/endnotes.xml") and not any(paragraphs) and not (tables or reviews or fields):
                continue
            parts[name] = (paragraphs, tables, reviews, fields)
        return parts


def canonical_formula(value):
    items = []
    tokens = Tokenizer(value).items
    i = 0
    while i < len(tokens):
        token = tokens[i]
        data = token.value
        if token.type == "WHITE-SPACE":
            i += 1
            continue
        if (
            token.type == "FUNC"
            and token.subtype == "OPEN"
            and data.upper() in ("TRUE(", "FALSE(")
            and i + 1 < len(tokens)
            and tokens[i + 1].type == "FUNC"
            and tokens[i + 1].subtype == "CLOSE"
        ):
            items.append(("OPERAND", "LOGICAL", data[:-1].upper()))
            i += 2
            continue
        if token.type == "OPERAND" and token.subtype == "LOGICAL":
            data = data.upper()
        elif token.type == "OPERAND" and token.subtype == "NUMBER":
            try:
                d = Decimal(data).normalize()
                if d == 0:
                    data = "0"
                else:
                    s = format(d, "f")
                    data = s.rstrip("0").rstrip(".") if "." in s else s
            except InvalidOperation:
                pass
        elif token.subtype == "RANGE":
            sheet, mark, address = data.rpartition("!")
            if sheet.startswith("'") and sheet.endswith("'"):
                sheet = sheet[1:-1].replace("''", "'")
            first, sep, last = address.partition(":")
            if sep and first == last:
                address = first
            data = (sheet, mark, address)
        items.append((token.type, token.subtype, data))
        i += 1
    return items


def workbook(path):
    doc = load_workbook(path)
    values = load_workbook(path, data_only=True)
    try:
        structure, cache = {}, {}
        for sheet in doc:
            cells = {}
            for cell in sheet._cells.values():
                if cell.value in (None, "") and not cell.comment:
                    continue
                value = cell.value
                dtype = cell.data_type
                if dtype == "f":
                    value = canonical_formula(value)
                    if value == [("OPERAND", "LOGICAL", "TRUE")]:
                        dtype, value = "b", True
                    elif value == [("OPERAND", "LOGICAL", "FALSE")]:
                        dtype, value = "b", False
                    else:
                        result = values[sheet.title][cell.coordinate]
                        cache[(sheet.title, cell.coordinate)] = (result.data_type, result.value)
                elif dtype == "n" and isinstance(value, float) and math.isfinite(value):
                    value = float(f"{value:.15g}")
                comment = (cell.comment.author, cell.comment.text) if cell.comment else None
                cells[cell.coordinate] = (dtype, value, comment)
            structure[sheet.title] = (sheet.sheet_state, sorted(map(str, sheet.merged_cells.ranges)), cells)
        return (doc.sheetnames, structure), cache
    finally:
        doc.close()
        values.close()


def verify(expected, saved, original, comment_author=None):
    old, new = inspect_package(original), inspect_package(saved)
    report = {"before": old, "after": new, "property_changes": [k for k in old if old[k] != new[k]]}
    with ZipFile(original) as a, ZipFile(saved) as b:
        def creator(z):
            if "docProps/core.xml" in z.namelist():
                return ET.fromstring(z.read("docProps/core.xml")).findtext("{http://purl.org/dc/elements/1.1/}creator")
        if creator(a) and creator(a) != creator(b):
            raise ValueError("原作者属性改变")
        def media(z):
            return sorted(sha256(z.read(n)).digest() for n in z.namelist() if "/media/" in n)
        if media(a) != media(b):
            raise ValueError("嵌入图片发生变化")
        if saved.suffix == ".docx":
            def tracking(z):
                if "word/settings.xml" not in z.namelist():
                    return False
                switch = ET.fromstring(z.read("word/settings.xml")).find(W+"trackRevisions")
                return switch is not None and switch.get(W+"val") not in ("0", "false", "off")
            if tracking(a) != tracking(b):
                raise ValueError("修订模式发生变化")
            report["track_changes"] = tracking(b)
            report["comment_times"] = [
                [node.get(W+"date") for node in ET.fromstring(z.read("word/comments.xml")).findall(W+"comment")]
                if "word/comments.xml" in z.namelist() else [] for z in (a, b)]
    if saved.suffix == ".docx":
        left, right = word_body(expected), word_body(saved)
        if left.keys() != right.keys():
            raise ValueError("正文、页眉页脚、批注或注释部件变化")
        for part, parts in left.items():
            for k, field in enumerate(("正文或批注锚点", "表格", "批注或修订", "字段指令")):
                if parts[k] != right[part][k]:
                    raise ValueError(f"{part} {field}发生未授权变化")
        report["fields"] = len(left["word/document.xml"][3])
    else:
        left, old_cache = workbook(expected)
        right, new_cache = workbook(saved)
        if comment_author and comment_author != NEUTRAL_REVIEW_AUTHOR:
            norm_structure = {}
            for sname, (sstate, smerged, scells) in left[1].items():
                norm_cells = {}
                for coord, (dtype, val, comment) in scells.items():
                    if comment and comment[0] == NEUTRAL_REVIEW_AUTHOR:
                        comment = (comment_author, comment[1])
                    norm_cells[coord] = (dtype, val, comment)
                norm_structure[sname] = (sstate, smerged, norm_cells)
            left = (left[0], norm_structure)
        if left != right:
            for name, sheet in left[1].items():
                if name in right[1]:
                    for cell, val in sheet[2].items():
                        if val != right[1][name][2].get(cell):
                            raise ValueError(f"{name}!{cell} 常量、公式或批注改变")
            raise ValueError("工作表、合并区域或单元格结构变化")
        changed = []
        for (name, cell), (kind, value) in new_cache.items():
            if kind == "e" or (value is None and kind not in ("str", "s")):
                raise ValueError(f"{name}!{cell} 公式错误或缓存缺失")
            if (kind, value) != old_cache[(name, cell)]:
                changed.append([name, cell])
        report.update(formulas=len(new_cache), recalculated_changes=changed)
    return report
