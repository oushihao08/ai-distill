"""作者沙盒 input/solution_anchors.py：分组读写本次 design-memo，冻结或另启解题版本。
只保存作者提供的 JSON 和版本关系，不推断答案、覆盖情况或分数。单作者串行写，原子替换。
支持 `save --focus [ID ...]` 一次完成保存并返回所选完整卡片与去向，减少机械往返。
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


def _focus_payload(header, book, ids):
    selected = ids or book["desk"].get("active", [])
    # 空便签不能替作者选择业务组。保留旧响应字段，避免自动展开整本笔记。
    if not selected:
        hint = ("用 index 选组，再 focus ID ... 取完整卡与去向"
                if book["cards"] else "尚未建卡，先 brief 回读交办并按组 save")
        return {**header, "cards": {}, "links": {}, "next": hint}
    missing = [i for i in selected if i not in book["cards"]]
    if missing:
        raise ValueError(f"focus 引用了不存在的卡片: {', '.join(missing)}")
    return {
        **header,
        "cards": {i: book["cards"][i] for i in selected},
        "links": {i: book["links"][i] for i in selected if i in book["links"]},
    }


def run(action, ids, focus_ids=None):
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
            if not isinstance(notes, dict) or {"solution_anchors", "question_id", "notes"} & notes.keys():
                raise ValueError("notes 只接收项目笔记，不能嵌套 notes 或覆盖题号及版本")
            memo.update(notes)
        update(book, patch)
        if focus_ids is not None:
            # 原子性保障：落盘前先校验 focus_ids 全部存在
            header_preview = {"version": len(versions), "frozen": book["frozen"], "desk": book["desk"]}
            focus_result = _focus_payload(header_preview, book, focus_ids)
        else:
            focus_result = None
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
        return _focus_payload(header, book, ids)
    if action == "brief":
        # 单独回看交办时不附带便签中的疑点、预期或任何答案提示。
        return {"version": len(versions), "frozen": book["frozen"], "brief": book["brief"]}
    # 旧工具按顶层键取私记。镜像仅供直接读盘，不随命令回显或复制历史卡片。
    if isinstance(memo.get("notes", {}), dict):
        memo["notes"] = {
            **memo.get("notes", {}),
            **{k: v for k, v in memo.items() if k not in ("question_id", "solution_anchors", "notes")},
        }
    save_atomic(path, memo)
    result = {**header, "memo": str(path)}
    if action == "save" and focus_result is not None:
        result.update({k: v for k, v in focus_result.items() if k in ("cards", "links", "next")})
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["save", "freeze", "revise", "brief", "index", "focus"])
    parser.add_argument("ids", nargs="*", help="focus 可选卡片 ID，默认 desk.active")
    parser.add_argument("--focus", nargs="*", dest="focus_ids", default=None,
                        help="仅 save 可用：保存后同调用返回指定卡片（或默认 desk.active）的 focus 结果")
    args = parser.parse_args()
    if args.ids and args.action != "focus":
        parser.error("仅 focus 接收卡片 ID")
    if args.focus_ids is not None and args.action != "save":
        parser.error("仅 save 支持 --focus")
    try:
        print(json.dumps(run(args.action, args.ids, args.focus_ids), ensure_ascii=False))
    except (KeyError, TypeError, ValueError, OSError) as exc:
        parser.error(str(exc))
