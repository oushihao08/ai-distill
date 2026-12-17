"""只读定位私有出题备忘录，不创建文件，不选择版本。

本地作者在本次作者工作区根目录运行 current <本次 delivery.json 的绝对路径>。
用同目录 input.json 的题号定位。输出跟随 result_path：即使配置文件路径为绝对路径，
若结果是 output/result.json，也只打印相对于本次作者工作区根目录的路径。
打印不代表已保存。启用锚点时只由本次 input/solution_anchors.py 写入，
工具缺失或路径与本次输出不符时报告问题。网页没有本机配置时只用本次任务私记。

仅限获准维护：find <存储根> <题目 ID 或工作流 UUID> 列出匹配的已有文件。
工作流也接受唯一的八位 UUID 前缀。可能返回多个尝试，路径顺序不代表新旧；
核对工作流、尝试及版本后再读。作者不得用 find 跨尝试恢复或寻找答案。
"""

import argparse
import hashlib
import json
import re
from pathlib import Path
from uuid import UUID


def memo_name(question_id):
    digest = hashlib.sha256(question_id.encode("utf-8")).hexdigest()
    return f"design-memo-{digest}.json"


def current_path(delivery):
    with delivery.open(encoding="utf-8") as source:
        result = Path(json.load(source)["result_path"])
    with delivery.with_name("input.json").open(encoding="utf-8") as source:
        question_id = json.load(source)["question_id"]
    return result.with_name(memo_name(question_id))


def find_paths(storage, identifier):
    suffix = "*/private/authoring-*/author/output"
    roots = []
    try:
        workflow = UUID(identifier)
    except ValueError:
        if re.fullmatch(r"[0-9a-fA-F]{8}", identifier):
            for path in storage.glob(identifier.lower() + "-*"):
                try:
                    UUID(path.name)
                except ValueError:
                    continue
                if path.is_dir():
                    roots.append(path)
            if len(roots) > 1:
                choices = "、".join(sorted(path.name for path in roots))
                raise ValueError(f"此短 ID 对应多个工作流，请用完整 UUID 重查：{choices}")
    else:
        roots.append(storage / str(workflow))
    matches = set(storage.glob(f"*/{suffix}/{memo_name(identifier)}"))
    for root in roots:
        matches.update(root.glob(f"{suffix}/design-memo-*.json"))
    return sorted(path for path in matches if path.is_file())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    modes.add_parser("current").add_argument("delivery", type=Path)
    find = modes.add_parser("find")
    find.add_argument("storage", type=Path)
    find.add_argument("identifier")
    args = parser.parse_args()
    if args.mode == "current":
        print(current_path(args.delivery))
        return 0
    try:
        paths = find_paths(args.storage.resolve(), args.identifier)
    except ValueError as error:
        parser.exit(2, f"{error}\n")
    for path in paths:
        print(path)
    if not paths:
        parser.exit(1, "没有找到此 ID 对应的已保存备忘录。\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
