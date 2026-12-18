"""供 gemini blind answer 读取已冻结 ZIP。只转写清单内 TXT 和本项目纯正文、表格 DOCX。"""
import hashlib
import io
import json
import sys
import xml.etree.ElementTree as ET
import zipfile

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def paragraph(node):
    return "".join(t.text or "" for t in node.iter(W + "t"))


def table(node):
    yield "<table>"
    for row in node.findall(W + "tr"):
        cells = []
        for cell in row.findall(W + "tc"):
            attrs = ""
            for name in ("gridSpan", "vMerge"):
                prop = cell.find(W + "tcPr/" + W + name)
                if prop is not None:
                    value = prop.get(W + "val", "continue")
                    attrs += f' {name}="{value}"'
            body = "\n".join(paragraph(p) for p in cell.findall(W + "p"))
            cells.append(f"<td{attrs}>{body}</td>")
        yield "<tr>" + "".join(cells) + "</tr>"
    yield "</table>"


def docx_text(data):
    with zipfile.ZipFile(io.BytesIO(data)) as doc:
        if any(name.startswith(("word/media/", "word/embeddings/", "word/header", "word/footer"))
               for name in doc.namelist()):
            raise ValueError("含非正文材料，请走原件通道")
        if doc.getinfo("word/document.xml").file_size > 64 * 1024 * 1024:
            raise ValueError("正文超出文本转换范围")
        root = ET.fromstring(doc.read("word/document.xml"))
    body = root.find(W + "body")
    if body is None or body.find(".//" + W + "tc/" + W + "tbl") is not None:
        raise ValueError("缺少正文或存在嵌套表格")
    if any(x.tag in {W + k for k in ("drawing", "pict", "br", "tab", "footnoteReference",
                                      "endnoteReference", "numPr", "fldChar", "del", "ins")} for x in body.iter()):
        raise ValueError("存在无法无损转写的文档元素")
    for node in body:
        if node.tag == W + "p":
            yield paragraph(node)
        elif node.tag == W + "tbl":
            yield from table(node)
        elif node.tag != W + "sectPr":
            raise ValueError("存在未支持的正文结构")


def main():
    manifest = json.load(sys.stdin)
    with zipfile.ZipFile(sys.argv[1]) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError("材料重名")
        for name, digest in manifest:
            if archive.getinfo(name).file_size > 64 * 1024 * 1024:
                raise ValueError("材料超出文本转换范围")
            raw = archive.read(name)
            if hashlib.sha256(raw).hexdigest() != digest:
                raise ValueError("材料 SHA-256 不匹配")
            print(f"\n===== {name} =====")
            if name.lower().endswith(".txt"):
                print(raw.decode("utf-8-sig"))
            else:
                print("\n".join(docx_text(raw)))


if __name__ == "__main__":
    main()
