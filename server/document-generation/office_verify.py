"""交付副本物理核验。通过 python-docx 修改指定文字，OOXML 部件只读，绝不补写编辑历史。"""
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from docx import Document
from openpyxl import load_workbook
from openpyxl.formula.tokenizer import Tokenizer
import pypdfium2 as pdfium
import subprocess

from attachment_review import W, check_office

PROCESSOR = "ai-distill 自动交付处理"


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


def prepare_sheet(src, dest, properties):
    book = load_workbook(src)
    try:
        props = book.properties
        props.title = properties["title"]
        props.subject = properties["subject"]
        props.description = properties["description"]
        if "creator" in properties:
            props.creator = properties["creator"]
        props.lastModifiedBy = PROCESSOR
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


def prepare_word(src, dest, replacements, properties, comments):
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
    for old, new in replacements:
        matches = [r for r in runs if old in r.text]
        if len(matches) != 1 or matches[0].text.count(old) != 1:
            raise ValueError("修订位置须唯一且位于同一文本段内")
        run = matches[0]
        if any(n.tag not in (W+"rPr", W+"t", W+"br", W+"tab") for n in run._r):
            raise ValueError("修订位置含字段或其他对象")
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
        props.subject = properties["subject"]
        props.comments = properties["description"]
        if "creator" in properties:
            props.author = properties["creator"]
    if replacements or properties or comments:
        doc.core_properties.last_modified_by = PROCESSOR
        doc.core_properties.modified = datetime.now(timezone.utc)
    doc.save(dest)
    if initial != word_body(dest):
        raise ValueError("正文修改超出计划范围")
    for note in comments:
        matches = [run for run in runs if run.text == note["anchor"]]
        if len(matches) != 1:
            raise ValueError("批注锚点须唯一且与修改后的完整文字片段一致")
        doc.add_comment(matches[0], text=note["text"], author=PROCESSOR, initials="")
    if comments:
        doc.save(dest)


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
    for token in Tokenizer(value).items:
        data = token.value
        if token.subtype == "RANGE":
            sheet, mark, address = data.rpartition("!")
            if sheet.startswith("'") and sheet.endswith("'"):
                sheet = sheet[1:-1].replace("''", "'")
            first, sep, last = address.partition(":")
            if sep and first == last:
                address = first
            data = (sheet, mark, address)
        items.append((token.type, token.subtype, data))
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
                if cell.data_type == "f":
                    value = canonical_formula(value)
                    result = values[sheet.title][cell.coordinate]
                    cache[(sheet.title, cell.coordinate)] = (result.data_type, result.value)
                comment = (cell.comment.author, cell.comment.text) if cell.comment else None
                cells[cell.coordinate] = (cell.data_type, value, comment)
            structure[sheet.title] = (sheet.sheet_state, sorted(map(str, sheet.merged_cells.ranges)), cells)
        return (doc.sheetnames, structure), cache
    finally:
        doc.close()
        values.close()


def verify(expected, saved, original):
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
