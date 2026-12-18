"""作者沙盒 input/solution_anchors.py：分组读写本次 design-memo，冻结或另启解题版本。
只保存作者提供的 JSON 和版本关系，不推断答案、覆盖情况或分数。单作者串行写，原子替换。
"""

import argparse
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path


def save_atomic(path, memo):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as tmp:
        try:
            json.dump(memo, tmp, ensure_ascii=False, indent=2, allow_nan=False)
            tmp.flush()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def update(book, patch):
    if not isinstance(patch, dict) or patch.keys() - {"brief", "desk", "cards", "links"}:
        raise ValueError("save 仅接收 brief、desk、cards、links、notes 的 JSON 对象")
    if book["frozen"] and ("brief" in patch or "cards" in patch):
        raise ValueError("题面和锚点已冻结，变更请先 revise")
    if "links" in patch and not book["frozen"]:
        raise ValueError("先 freeze 再记录考点、标答和判据去向")
    for key, value in patch.items():
        if not isinstance(value, dict):
            raise ValueError(f"{key} 须为对象")
        if key in ("desk", "brief"):
            book[key] = value
            continue
        for item_id, entry in value.items():
            if entry is None:
                book[key].pop(item_id, None)
            elif isinstance(entry, dict):
                book[key].setdefault(item_id, {}).update(entry)
            else:
                raise ValueError("卡片、去向须为按 ID 索引的对象，删除用 null")
    active = book["desk"].get("active", [])
    if not isinstance(active, list) or not all(isinstance(i, str) for i in active):
        raise ValueError("desk.active 须为 ID 字符串数组")
    if (set(active) | book["links"].keys()) - book["cards"].keys():
        raise ValueError("active 或 links 引用了不存在的卡片")


def run(action, ids):
    folder = Path(__file__).resolve().parent
    question = json.loads((folder / "input.json").read_text(encoding="utf-8"))["question_id"]
    # 与两项目 memo_path.py current 同名；不按题号跨尝试查找，不接受外部文件路径。
    digest = hashlib.sha256(question.encode("utf-8")).hexdigest()
    path = folder.parent / "output" / f"design-memo-{digest}.json"
    if path.is_symlink() or path.parent.is_symlink():
        raise ValueError("私有备忘录路径不能是软链接")
    memo = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if not isinstance(memo, dict) or memo.setdefault("question_id", question) != question:
        raise ValueError("备忘录对象或题号不匹配")
    versions = memo.setdefault("solution_anchors", [])
    if not versions:
        if action != "save":
            raise ValueError("尚无锚点，先用 save 保存本题交办和便签")
        versions.append({"brief": {}, "cards": {}, "desk": {}, "links": {}, "frozen": False})
    book = versions[-1]
    if action == "save":
        patch = json.load(sys.stdin)
        if isinstance(patch, dict) and "notes" in patch:
            notes = patch.pop("notes")
            if not isinstance(notes, dict) or {"solution_anchors", "question_id"} & notes.keys():
                raise ValueError("notes 只接收项目笔记，题号及版本由工具管理")
            memo.update(notes)
        update(book, patch)
    elif action == "freeze":
        if not book["brief"] or not book["cards"]:
            raise ValueError("缺少 brief 或 cards")
        book["frozen"] = True
    elif action == "revise":
        if not book["frozen"]:
            raise ValueError("当前是草稿，直接 save")
        # 继承求解起点，清空下游引用。序列化后新旧版本独立。
        book = {**book, "frozen": False, "links": {},
                "desk": {**book["desk"], "阶段": "重新求解", "下一步": "核对变更及依赖"}}
        versions.append(book)
    header = {"version": len(versions), "frozen": book["frozen"], "desk": book["desk"]}
    if action == "index":
        return {**header, "index": {k: v.get("标题", v.get("交办")) for k, v in book["cards"].items()}}
    if action == "focus":
        selected = ids or book["desk"].get("active", [])
        # 空便签不能替作者选择业务组。保留旧响应字段，避免自动展开整本笔记。
        if not selected:
            hint = ("用 index 选组，再 focus ID ... 取完整卡与去向"
                    if book["cards"] else "尚未建卡，先 brief 回读交办并按组 save")
            return {**header, "cards": {}, "links": {}, "next": hint}
        return {**header, "cards": {i: book["cards"][i] for i in selected},
                "links": {i: book["links"][i] for i in selected if i in book["links"]}}
    if action == "brief":
        # 单独回看交办时不附带便签中的疑点、预期或任何答案提示。
        return {"version": len(versions), "frozen": book["frozen"], "brief": book["brief"]}
    save_atomic(path, memo)
    return {**header, "memo": str(path)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["save", "freeze", "revise", "brief", "index", "focus"])
    parser.add_argument("ids", nargs="*", help="focus 可选卡片 ID，默认 desk.active")
    args = parser.parse_args()
    if args.ids and args.action != "focus":
        parser.error("仅 focus 接收卡片 ID")
    try:
        print(json.dumps(run(args.action, args.ids), ensure_ascii=False))
    except (KeyError, TypeError, ValueError, OSError) as exc:
        parser.error(str(exc))
