"""local-review --metadata-only 私有台账。只读容器元数据和结构，按整包摘要关联回执，不保存正文或推进复核版本。"""
from contextlib import closing
from datetime import datetime
import hashlib
import json
from pathlib import Path
import subprocess
from xml.etree import ElementTree as ET
from zipfile import ZipFile, BadZipFile

from attachment_review import digest, check_office, W

MISSING = "文件未提供"


def xml(archive, name):
    if name not in archive.namelist():
        return ET.Element("missing")
    raw = archive.read(name)
    if b"<!DOCTYPE" in raw:
        raise ValueError("不支持含 DTD 的属性")
    return ET.fromstring(raw)


def word(archive):
    nodes = [xml(archive, name) for name in ("word/document.xml", "word/settings.xml", "word/comments.xml")]
    parts = {}
    for part in ("styles.xml", "settings.xml", "fontTable.xml"):
        name = "word/" + part
        parts[part] = hashlib.sha256(archive.read(name)).hexdigest() if name in archive.namelist() else MISSING
    marks = {}
    for tag in ("ins", "del", "comment", "moveFrom", "moveTo"):
        rows = [dict(author=n.get(W+"author") or MISSING, date=n.get(W+"date") or MISSING)
                for root in nodes for n in root.iter(W+tag)]
        marks[tag] = dict(count=len(rows), attribution=rows or "无对应事件")
    sessions = any(n.tag == W+"rsid" or any(k.startswith(W+"rsid") for k in n.attrib)
                   for root in nodes for n in root.iter())
    return dict(rsid_present=sessions, marks=marks, parts_sha256=parts, scope="主文档、设置及传统批注")


def excel(archive):
    book = xml(archive, "xl/workbook.xml")
    calc = book.find("{*}calcPr")
    sheets = [s.get("name") or MISSING for s in book.findall("{*}sheets/{*}sheet")]
    formulas = cached = notes = empty_strings = 0
    for name in archive.namelist():
        if name.startswith("xl/worksheets/") and name.endswith(".xml"):
            for cell in xml(archive, name).iterfind(".//{*}c"):
                if cell.find("{*}f") is not None:
                    formulas += 1
                    value = cell.find("{*}v")
                    if value is not None and value.text:
                        cached += 1
                    elif value is not None and cell.get("t") == "str":
                        empty_strings += 1
                        cached += 1
        elif name.startswith("xl/") and Path(name).name.startswith("comments") and name.endswith(".xml"):
            notes += len(xml(archive, name).findall(".//{*}comment"))
    return dict(sheets=sheets or MISSING, calc_settings=calc.attrib if calc is not None and calc.attrib else MISSING,
                formulas=formulas, cached=cached, cached_empty_strings=empty_strings,
                traditional_comments=notes, styles="xl/styles.xml" in archive.namelist(),
                external_workbooks=len(book.findall("{*}externalReferences/{*}externalReference")))


def office(path):
    check_office(path)
    with ZipFile(path) as archive:
        core, app = xml(archive, "docProps/core.xml"), xml(archive, "docProps/app.xml")
        fields = ("creator", "lastModifiedBy", "created", "modified", "revision", "title", "subject",
                  "description", "language", "TotalTime", "Application", "AppVersion", "Template", "Paragraphs")
        values = {k: (core.findtext("{*}"+k) or app.findtext("{*}"+k) or "").strip() or MISSING for k in fields}
        if path.suffix == ".docx":
            return dict(properties=values, word=word(archive))
        return dict(properties=values, excel=excel(archive))


def pdf(path):
    import pypdfium2 as engine
    with closing(engine.PdfDocument(path)) as doc:
        info = doc.get_metadata_dict()
        fields = {k: info.get(k) or MISSING for k in ("Author","Creator","Producer","CreationDate","ModDate","Title","Subject")}
        version = doc.get_version()
        fields["PDFVersion"] = f"{version//10}.{version%10}" if version else MISSING
        fields["signature_objects"] = engine.raw.FPDF_GetSignatureCount(doc)
    raw = subprocess.check_output(["pdfinfo", "-meta", str(path)])
    fields["XMP"] = bool(raw.strip())
    if b"<!DOCTYPE" in raw:
        raise ValueError("不支持含 DTD 的 XMP")
    root = ET.fromstring(raw) if raw.strip() else ET.Element("missing")
    for key in ("CreateDate", "ModifyDate"):
        prop = "{http://ns.adobe.com/xap/1.0/}" + key
        fields["XMP_"+key] = root.findtext(".//"+prop) or next((e.get(prop) for e in root.iter() if e.get(prop)), MISSING)
    return fields


def instant(value):
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError:
        return None
    return stamp if stamp.tzinfo else None


def time_check(item, declared):
    """对照来源填报、回读值和处理记录。旧版本无时区时不推定本地时区。"""
    issues = []
    for side in ("before", "after"):
        props = item[side]
        created, modified = instant(props.get("created")), instant(props.get("modified"))
        if not created or not modified:
            issues.append(side + " 文档时间不全或无时区")
        elif created > modified:
            issues.append(side + " 创建晚于修改")
        elif side == "after" and (processed := instant(item.get("processed_at"))) and modified > processed:
            issues.append("文档修改时间晚于处理记录")
    for name in ("created", "modified", "editing_minutes"):
        if name not in declared:
            continue
        old, value = item["before"].get(name), declared[name]
        match = str(old) == str(value) if name == "editing_minutes" else instant(old) == instant(value)
        if not match:
            issues.append("来源填报与原件属性不一致或原件缺失：" + name)
    return issues or ["已核时间顺序，未发现倒置"]


def delivery(path, data, attempt):
    rec = json.loads(path.read_bytes())
    outputs = {f["role"]+"/"+f["name"]: f["sha256"] for f in data["files"]}
    if (rec.get("workflow") != data["workflow"] or rec.get("attempt") not in (None, attempt)
            or rec.get("files") != outputs or rec.get("binding", {}).get("workflow") != data["workflow"]):
        raise ValueError("Office 回执工作流、版本或交付文件摘要不符")
    missing = "回执未记录"
    docs = []
    for item in rec["documents"]:
        label = item["file"]
        if label not in outputs or item["hashes"]["result"+Path(label).suffix.lower()] != outputs[label]:
            raise ValueError("Office 回执逐件摘要不符")
        summary = {k:item[k] for k in ("file","processed_at","reused","retained","property_changes",
                   "before","after","formulas","recalculated_changes","property_updates") if k in item}
        summary["processing_session"] = item.get("processing_session", missing)
        summary["tracked_sha256"] = item["hashes"].get("tracked.docx")
        created = instant(item["after"].get("created"))
        modified = instant(item["after"].get("modified"))
        summary["modification_lag_seconds"] = (modified - created).total_seconds() if created and modified else None
        summary["time_check"] = time_check(item, rec.get("declared_sources", {}).get(label, {}))
        docs.append(summary)
    return dict(receipt_sha256=digest(path), question_id=rec["binding"].get("qid") or missing,
                author=rec["binding"].get("author") or missing, reviewer=rec["binding"].get("reviewer") or "未登记审核人",
                processor=rec["processor"], processed_at=rec["generated_at"], attempt=rec.get("attempt") or missing,
                started_at=rec.get("started_at", missing), processing_ms=rec.get("processing_ms", missing),
                declared_sources=rec.get("declared_sources") or "无外部填报", source_sha256=rec["sources"],
                documents=docs or "未转换 Office 文件")


def metadata_only(job, root, data):
    attempt = json.loads((job / "metadata.json").read_bytes())["attempt"]
    receipt = job / "office.json"
    context = delivery(receipt, data, attempt) if receipt.exists() else "未提供 Office 回执"
    for item in data["files"]:
        path = Path(item.pop("file"))
        if digest(path) != item["sha256"]:
            raise ValueError("分件摘要变化")
        try:
            if path.suffix == ".pdf":
                item["pdf"] = pdf(path)
            elif path.suffix in (".docx", ".xlsx"):
                item.update(office(path))
            else:
                item["scope"] = "图片只记录文件摘要"
        except (BadZipFile, ET.ParseError, subprocess.CalledProcessError) as exc:
            raise ValueError("无法读取附件元数据") from exc
    data.update(attempt=attempt, delivery=context, schema=1,
                scope="文件声明、结构及选传回执。无正文摘录，未重算公式、认证身份或判定写作方式。")
    raw = json.dumps(data, ensure_ascii=False, indent=2).encode()
    report = root / ("metadata-" + hashlib.sha256(raw).hexdigest() + ".json")
    reused = report.exists()
    if report.is_symlink() or (reused and report.read_bytes() != raw):
        raise ValueError("元数据快验报告已变化")
    if not reused:
        temp = job / "report.tmp"
        temp.write_bytes(raw)
        temp.rename(report)
    return dict(mode="metadata-only", report=str(report), reused=reused)
