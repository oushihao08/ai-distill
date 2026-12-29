"""在 local-review 工作流锁内制作私有审阅单，归存填报原件。不代签、不判断内容或改变发布状态。"""
from datetime import datetime, timezone
import json
from pathlib import Path
from zipfile import BadZipFile
from xml.etree.ElementTree import ParseError

from docx import Document
from docx.shared import Cm, Pt
from docx.opc.exceptions import PackageNotFoundError
from attachment_review import digest
from office_verify import PROCESSOR, inspect_package


PERSON = ["实际审阅人", "审阅时间（含时区）", "审阅记录编号或链接"]
HEAD = ["核对对象", "通过或退改", "核对位置及意见"]


def table(doc, rows, widths):
    grid = doc.add_table(rows=0, cols=len(widths), style="Table Grid")
    grid.autofit = False
    for column, width in zip(grid.columns, widths):
        column.width = Cm(width)
    for values in rows:
        for cell, value in zip(grid.add_row().cells, values):
            cell.text = value


def template(stage, keys, labels, question):
    doc = Document()
    page = doc.sections[0]
    page.page_width, page.page_height = Cm(21), Cm(29.7)
    page.left_margin = page.right_margin = page.top_margin = page.bottom_margin = Cm(1.5)
    doc.styles["Normal"].font.size = Pt(10)
    doc.styles["Normal"].paragraph_format.space_after = Pt(4)
    doc.core_properties.author = PROCESSOR
    doc.core_properties.created = doc.core_properties.modified = datetime.now(timezone.utc)
    doc.add_heading("内部审阅单", 0)
    doc.add_paragraph(question["task_name"])
    doc.add_paragraph("本人逐项填写并另存为 DOCX。时间格式为 YYYY-MM-DDTHH:MM+08:00。请保留表头、编号和对象原文。")
    table(doc, keys + [[name, ""] for name in PERSON], [4.2, 13.8])
    doc.add_paragraph("请核实题面、评分要求、依据和交付件一致，写明页码、段落或单元格及意见。")
    table(doc, [HEAD] + [[label, "", ""] for label in labels], [7, 2.6, 8.4])
    doc.save(stage / "审阅单.docx")
    rubric = []
    for point in question["rubric"]:
        if isinstance(point, str):
            rubric.append(point)
        else:
            attrs = {k: v for k, v in point.items() if k != "criterion"}
            rubric.append(json.dumps(attrs, ensure_ascii=False) + "\n" + point["criterion"])
    sections = [question["task_name"], question["task_type"], "题面", question["question"],
                "作答思路", question["answer_approach"], "考点", *rubric, "参考答案正文", question["reference_answer"]]
    (stage / "审阅正文.txt").write_text("\n\n".join(sections), encoding="utf-8")


def read_form(path, keys, labels):
    try:
        info = inspect_package(path)
        if info["insertions"] or info["deletions"]:
            raise ValueError("请先确认审阅单内的修订再回收，审改附件另存")
        doc = Document(path)
        identity, decisions = [[[c.text.strip() for c in row.cells] for row in t.rows] for t in doc.tables]
    except (BadZipFile, KeyError, ParseError, PackageNotFoundError, IndexError) as exc:
        raise ValueError("无法读取审阅单 DOCX") from exc
    if (identity[:len(keys)] != keys or not decisions or decisions[0] != HEAD
            or any(len(r) != 3 for r in decisions) or [r[0] for r in decisions[1:]] != labels):
        raise ValueError("审阅单版本或对象不符")
    person = identity[len(keys):]
    if any(len(r) != 2 or not r[1] for r in person) or [r[0] for r in person] != PERSON:
        raise ValueError("请由本人填写实际审阅人、时间和记录编号或链接")
    reviewer, when, reference = [r[1] for r in person]
    try:
        instant = datetime.fromisoformat(when)
    except ValueError as exc:
        raise ValueError("审阅时间格式错误") from exc
    if instant.tzinfo is None or instant > datetime.now(timezone.utc):
        raise ValueError("审阅时间须含时区且不得晚于当前时间")
    items = []
    for label, decision, note in decisions[1:]:
        if decision not in ("通过", "退改") or not note:
            raise ValueError("请逐件填写通过或退改及核对位置和意见")
        items.append(dict(object=label, decision=decision, note=note))
    return dict(reviewer=reviewer, reviewed_at=when, reference=reference, items=items,
                claimed_decision="退改" if any(r["decision"] == "退改" for r in items) else "通过")


def process_review(job, folder, report):
    spec = json.loads((job / "expert.json").read_bytes())
    keys = [["工作流", report["workflow"]], ["出题版本", spec["attempt"]],
            ["快照 SHA-256", report["version"]], ["复核批号", folder.name]]
    roles = {"inputs": "输入材料", "answers": "标答附件", "proofs": "证明材料"}
    labels = ["题面及任务信息", "作答思路", "考点", "参考答案正文"]
    attachments = report["files"] + spec["proofs"]
    labels.extend(roles[f["role"]] + " / " + f["name"] for f in attachments)
    dest, stage, source = folder / "expert", job / "stage", job / "returned.docx"
    if dest.is_symlink():
        raise ValueError("禁止审阅目录链接")
    stage.mkdir()
    if not dest.exists():
        if source.exists():
            raise ValueError("请先为本版生成审阅单")
        template(stage, keys, labels, spec["question"])
        index = {p.name: digest(p) for p in stage.iterdir()}
        (stage / "index.json").write_text(json.dumps(index), encoding="utf-8")
        stage.rename(dest)
    index = json.loads((dest / "index.json").read_bytes())
    for name in ("审阅单.docx", "审阅正文.txt"):
        if index.get(name) != digest(dest / name):
            raise ValueError("审阅底稿已变化，请保留原件并另存填写版")
    if not source.exists():
        return dict(status="template", form=str(dest / "审阅单.docx"), text=str(dest / "审阅正文.txt"))
    fields = read_form(source, keys, labels)
    checksum = digest(source)
    archive = dest / checksum
    receipt = archive / "receipt.json"
    record = dict(**fields, workflow=report["workflow"], version=report["version"], attempt=spec["attempt"],
                  batch=folder.name, form_sha256=checksum, template=index,
                  files=[{k: f[k] for k in ("role", "name", "sha256")} for f in attachments],
                  scope="仅记录填报，未认证人员身份或核实意见，无发布效力")
    reused = archive.exists()
    if archive.is_symlink() or receipt.is_symlink():
        raise ValueError("禁止回执链接")
    if reused:
        saved = json.loads(receipt.read_bytes())
        if not saved.pop("recorded_at", None) or saved != record or digest(archive / "原单.docx") != checksum:
            raise ValueError("已存回执与填报不一致")
    else:
        source.rename(stage / "原单.docx")
        record["recorded_at"] = datetime.now(timezone.utc).isoformat()
        (stage / "receipt.json").write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
        stage.rename(archive)
    return dict(status="recorded", claimed_decision=fields["claimed_decision"], receipt=str(receipt), reused=reused)
