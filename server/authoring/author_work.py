"""步骤 4 作者私有工具。CLI 批读本次文本，Python 调用可并行核算、存取本次输出目录的独占底稿。"""

import json
import os
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


INPUT = Path(__file__).resolve().parent
OUTPUT = INPUT.parent / "output"


def batch(**jobs):
    """并发执行作者提供的独立零参函数，按传入顺序返回每项结果或异常。"""
    with ThreadPoolExecutor() as pool:
        pending = {key: pool.submit(job) for key, job in jobs.items()}
        results = {}
        for key, future in pending.items():
            try:
                results[key] = {"ok": True, "value": future.result()}
            except Exception as error:
                results[key] = {"ok": False, "error": f"{type(error).__name__}: {error}"}
        return results


def _snapshot(name):
    if not name or not all(c.isalnum() or c in "-_" for c in name):
        raise ValueError("底稿名仅可用文字、数字、下划线或短横线")
    if OUTPUT.is_symlink() or not OUTPUT.is_dir():
        raise ValueError("私有输出目录无效")
    return OUTPUT / f".author-{name}.json"


def save(name, data):
    """以新名称原子发布 JSON 底稿，同名写入失败，调用方保留版本选择权。"""
    target = _snapshot(name)
    with tempfile.NamedTemporaryFile(dir=OUTPUT, mode="w", encoding="utf-8") as tmp:
        payload = json.dumps(data, ensure_ascii=False, allow_nan=False)
        if json.loads(payload) != data:
            raise ValueError("底稿须可无损往返 JSON，请使用字符串键和数组")
        tmp.write(payload)
        tmp.flush()
        os.link(tmp.name, target)


def load(name):
    target = _snapshot(name)
    if target.is_symlink() or not target.is_file():
        raise ValueError("底稿不存在或不是普通文件")
    return json.loads(target.read_text(encoding="utf-8"))


def _read(materials, spec):
    number, sep, interval = spec.partition(":")
    index = int(number)
    if not 1 <= index <= len(materials):
        raise ValueError("附件序号越界")
    entry = materials[index - 1]
    path = INPUT / "attachments" / f"附件{index}.txt"
    if path.parent.is_symlink() or path.is_symlink() or not path.is_file():
        raise ValueError("附件路径无效")
    if entry["path"] != path.relative_to(INPUT.parent).as_posix():
        raise ValueError("附件与清单不匹配")
    if path.stat().st_size != entry["size_bytes"]:
        raise ValueError("附件大小与清单不符")
    start, end = 1, None
    if sep:
        first, dash, last = interval.partition("-")
        start = int(first)
        end = int(last) if last else (None if dash else start)
    # 大卷按行流读，只保留请求区间。保留原换行符和正文中的分页符。
    total = 0
    selected = []
    with path.open(encoding="utf-8", newline="") as source:
        for total, line in enumerate(source, 1):
            if total >= start and (end is None or total <= end):
                selected.append(line)
    if end is None:
        end = total
    if not 1 <= start <= end <= total:
        raise ValueError(f"行号越界，共 {total} 行")
    header = f'[{entry["name"]} {start}-{end}/{total}]'
    return header + "\n" + "".join(selected)


def main(specs):
    if not specs:
        sys.exit("用法：python3 -B author_work.py 附件序号[:起行-止行] ...")
    materials = json.loads((INPUT / "input.json").read_text(encoding="utf-8"))["materials"]
    jobs = {str(i): lambda spec=spec: _read(materials, spec) for i, spec in enumerate(specs)}
    failed = False
    for spec, result in zip(specs, batch(**jobs).values()):
        if result["ok"]:
            value = result["value"]
            print(value, end="" if value.endswith("\n") else "\n")
        else:
            print(spec, result["error"], file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
