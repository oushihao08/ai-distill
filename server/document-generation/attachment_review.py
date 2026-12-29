"""附件复核子进程。只在独占临时目录读写，按工作流发布私有版本，禁止将对照稿用作签审记录。"""
import datetime
import difflib
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import uuid
from xml.etree import ElementTree as ET
from zipfile import ZipFile, ZIP_DEFLATED

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "project-cage" / "python"))
from ooxml_verifier_core import ExcelEvaluator, is_excel_error

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
CP = "{http://schemas.openxmlformats.org/package/2006/metadata/core-properties}"
APP = "{http://schemas.openxmlformats.org/officeDocument/2006/extended-properties}"
TERMS = "{http://purl.org/dc/terms/}"
ET.register_namespace("w", W[1:-1])


def digest(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("复核文件缺失或存在链接")
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def office_properties(z):
    """记录文件声明值。缺失与显式零分开；不复制作者姓名或推断审签。"""
    def read_part(name):
        if name not in z.namelist():
            return ET.Element("missing")
        raw = z.read(name)
        if b"<!DOCTYPE" in raw:
            raise ValueError("Office 属性含不支持的 DTD")
        try:
            return ET.fromstring(raw)
        except ET.ParseError as exc:
            raise ValueError("Office 属性 XML 损坏") from exc

    core = read_part("docProps/core.xml")
    app = read_part("docProps/app.xml")
    return {
        "creator_present": bool(core.findtext("{http://purl.org/dc/elements/1.1/}creator", "").strip()),
        "last_modifier_present": bool(core.findtext(CP + "lastModifiedBy", "").strip()),
        "created": core.findtext(TERMS + "created") or None,
        "modified": core.findtext(TERMS + "modified") or None,
        "revision": core.findtext(CP + "revision") or None,
        "application": app.findtext(APP + "Application") or None,
        "editing_minutes": app.findtext(APP + "TotalTime") or None,
    }


def check_office(path):
    with ZipFile(path) as z:
        entries = z.infolist()
        if (len(entries) != len(set(z.namelist()))
                or sum(part.file_size for part in entries) > 512 * 1024 * 1024
                or any(part.file_size > 64 * 1024 * 1024 for part in entries if part.filename.endswith(".xml"))
                or z.testzip() is not None):
            raise ValueError("Office 包重复、损坏或解压超过复核上限")
        return office_properties(z)


def word_body(path):
    """只投影主文档的当前正文，含表格内的段落。跳过删除、移出及浮动文本框。"""
    with ZipFile(path) as z:
        root = ET.fromstring(z.read("word/document.xml"))
        body = root.find(W + "body")
        if body is None:
            raise ValueError("缺少 Word 主文档正文")
        notes = 0
        if "word/comments.xml" in z.namelist():
            notes = len(ET.fromstring(z.read("word/comments.xml")).findall(W + "comment"))
    paragraphs = []
    special = {W + "tab": "\t", W + "br": "\n", W + "cr": "\n"}

    def visit(node, chunks):
        if node.tag in (W + "del", W + "moveFrom", W + "txbxContent"):
            return
        if node.tag == W + "p":
            chunks = []
        if node.tag == W + "t":
            chunks.append(node.text or "")
        if node.tag in special:
            chunks.append(special[node.tag])
        for part in node:
            visit(part, chunks)
        if node.tag == W + "p":
            paragraphs.append("".join(chunks))

    visit(body, [])
    info = {"paragraphs": len(paragraphs), "body_characters": sum(map(len, paragraphs)),
            "comments": notes, "tables": len(list(body.iter(W + "tbl"))),
            "insertions": len(list(body.iter(W + "ins"))), "deletions": len(list(body.iter(W + "del")))}
    return paragraphs, info


def compare_body(old, new, dest):
    """独立正文差异摘录，原生段内修订。保留原稿，绝不将旧文字写回对外交付件。"""
    doc = ET.Element(W + "document")
    body = ET.SubElement(doc, W + "body")
    title = ET.SubElement(body, W + "p")
    ET.SubElement(ET.SubElement(title, W + "r"), W + "t").text = "内部版本对照 · 仅列正文变化，系统比较生成"
    change_id = 0
    for tag, a, b, c, d in difflib.SequenceMatcher(None, old, new).get_opcodes():
        if tag == "equal":
            continue
        for index in range(max(b-a, d-c)):
            p = ET.SubElement(body, W + "p")
            for action, lines, start, end in (("del", old, a, b), ("ins", new, c, d)):
                if start + index >= end:
                    continue
                text = lines[start + index]
                if not text:
                    continue
                change_id += 1
                mark = ET.SubElement(p, W + action, {W + "id": str(change_id), W + "author": "系统版本比较"})
                run = ET.SubElement(mark, W + "r")
                for pos, line in enumerate(text.split("\n")):
                    if pos:
                        ET.SubElement(run, W + "br")
                    for col, segment in enumerate(line.split("\t")):
                        if col:
                            ET.SubElement(run, W + "tab")
                        child = ET.SubElement(run, W + ("delText" if action == "del" else "t"))
                        child.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
                        child.text = segment
    if change_id == 0:
        return False
    with ZipFile(dest, "x", ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
            </Types>""")
        z.writestr("_rels/.rels", """<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
            </Relationships>""")
        z.writestr("word/document.xml", ET.tostring(doc, encoding="utf-8", xml_declaration=True))
    return True


def workbook(path):
    book = ExcelEvaluator(path)
    if not book.sheet_order:
        raise ValueError("工作簿没有工作表")
    checks = 0
    issues = []
    for sheet in book.sheet_order:
        for addr, cell in book.sheets[sheet].cells.items():
            if cell.formula is None:
                continue
            checks += 1
            result = book.evaluate_cell(sheet, addr)
            cached = cell.value
            if is_excel_error(result) or result is None:
                reason = "重算出错或不支持"
            elif cached is None:
                reason = "缺缓存"
            elif type(result) in (int, float) and type(cached) in (int, float):
                if math.isclose(cached, result, rel_tol=1e-12, abs_tol=1e-10):
                    continue
                reason = "数值与缓存不一致"
            elif type(result) is type(cached) and result == cached:
                continue
            else:
                reason = "类型或结果与缓存不一致"
            issues.append({"sheet": sheet, "cell": addr, "reason": reason})
    return {"sheets": book.sheet_order, "formulas": checks, "issues": issues}


def inspect(file, prior, previous):
    path = Path(file["file"])
    if digest(path) != file["sha256"]:
        raise ValueError("分件摘要变化")
    file["status"] = "new" if not prior else "unchanged" if prior["sha256"] == file["sha256"] else "changed"
    if path.suffix in (".docx", ".xlsx"):
        file["office"] = check_office(path)
    if path.suffix == ".docx":
        current, file["word"] = word_body(path)
        if file["status"] == "changed":
            prior_lines, _ = word_body(previous / prior["file"])
            redline = Path("对照-" + path.name)
            if compare_body(prior_lines, current, redline):
                file["redline"] = {"file": redline.name, "sha256": digest(redline)}
        return
    if path.suffix == ".xlsx":
        file["workbook"] = workbook(path)
    elif path.suffix == ".pdf":
        result = subprocess.run(["pdfinfo", str(path)], capture_output=True, env={**os.environ, "LC_ALL": "C"})
        pages = next((int(line.split(b":", 1)[1]) for line in result.stdout.splitlines()
                      if line.startswith(b"Pages:")), 0)
        if result.returncode or not pages:
            raise ValueError("PDF 无法读取页数")
        file["pages"] = pages
    # PDF、表格和图片仅留摘要与核查结果，正文对照仅需 DOCX。
    path.unlink()


def baseline(root, workflow):
    pointer = root / "latest.json"
    if pointer.is_symlink():
        raise ValueError("拒绝版本指针链接")
    if not pointer.exists():
        return None, None
    record = json.loads(pointer.read_bytes())
    folder = root / uuid.UUID(record["id"]).hex
    report = folder / "report.json"
    if folder.is_symlink() or digest(report) != record["sha256"]:
        raise ValueError("上次复核报告校验失败")
    data = json.loads(report.read_bytes())
    if data["workflow"] != workflow:
        raise ValueError("上次复核工作流不一致")
    for item in data["files"]:
        for ref in (item, item.get("redline")):
            if ref and ref["file"].endswith(".docx"):
                name = ref["file"]
                if Path(name).name != name or digest(folder / name) != ref["sha256"]:
                    raise ValueError("上次文档或修订对照稿校验失败")
    return folder, data


def publish(root, data):
    previous, old = baseline(root, data["workflow"])
    data["report_version"] = 2
    fingerprint = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
    if old and old["fingerprint"] == fingerprint:
        return previous, old, True
    prior = {(item["role"], item["name"]): item for item in old["files"]} if old else {}
    for item in data["files"]:
        inspect(item, prior.pop((item["role"], item["name"]), None), previous)
    data.update(fingerprint=fingerprint, previous=previous.name if previous else None,
                removed=[{"role": role, "name": name} for role, name in prior],
                reviewed_at=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                scope="Office 属性为文件声明值，word 为文件内记录，redline 为系统生成的主文档正文差异摘录，均不证明人工签审")
    report = Path("report.json")
    report.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    folder = root / uuid.uuid4().hex
    pointer = {"id": folder.name, "sha256": digest(report)}
    Path("pointer.tmp").write_text(json.dumps(pointer), encoding="utf-8")
    Path.cwd().rename(folder)
    try:
        (folder / "pointer.tmp").replace(root / "latest.json")
    except OSError:
        shutil.rmtree(folder)
        raise
    return folder, data, False


def review(job):
    os.umask(0o077)
    os.chdir(job / "files")
    request = Path("request.json")
    data = json.loads(request.read_bytes())
    if not data["workflow"] or not data["workflow"].replace("-", "").replace("_", "").isalnum():
        raise ValueError("工作流无效")
    for index, item in enumerate(data["files"]):
        name = item["file"]
        if name != str(index) + Path(name).suffix:
            raise ValueError("分件路径无效")
    request.unlink()
    root = job.parent / data["workflow"]
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_mode & 0o077 or root.stat().st_uid != os.getuid():
        raise ValueError("工作流复核目录不安全")
    lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if (job / "metadata.json").exists():
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from attachment_metadata import metadata_only
            return metadata_only(job, root, data)
        if (job / "returned.docx").exists():
            folder, report = baseline(root, data["workflow"])
            if not report or report["version"] != data["version"]:
                raise ValueError("审阅单须对应当前复核版本，旧单不可沿用")
            reused = True
        else:
            folder, report, reused = publish(root, data)
        extra = {}
        if (job / "expert.json").exists():
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from expert_review import process_review
            extra["expert"] = process_review(job, folder, report)
    finally:
        os.close(lock)
    return {**extra, "report": str(folder / "report.json"), "reused": reused,
            "warnings": sum(len(item.get("workbook", {}).get("issues", [])) for item in report["files"]),
            "redlines": [str(folder / item["redline"]["file"]) for item in report["files"] if "redline" in item]}


if __name__ == "__main__":
    job = Path(sys.argv[1]).absolute()
    if not job.name.startswith(".review-") or job.is_symlink() or (job / "files").is_symlink():
        raise ValueError("复核临时目录无效")
    try:
        result = review(job)
    except ValueError as error:
        result = {"error": str(error)}
    with (job / "result.json").open("x", encoding="utf-8") as output:
        json.dump(result, output)
