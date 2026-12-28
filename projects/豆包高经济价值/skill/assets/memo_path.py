"""只读定位私有出题备忘录并执行题面五维确定性抽样，不创建文件，不选择版本。

本地作者在本次作者工作区根目录运行 current <本次 delivery.json 的绝对路径>。
用同目录 input.json 的题号定位。输出跟随 result_path：即使配置文件路径为绝对路径，
若结果是 output/result.json，也只打印相对于本次作者工作区根目录的路径。
打印不代表已保存。启用锚点时只由本次 input/solution_anchors.py 写入，
工具缺失或路径与本次输出不符时报告问题。网页没有本机配置时只用本次任务私记。

五维题面结构抽样：运行 draw（传 --delivery <delivery.json路径> 或 --seed <种子>，
及 --seat / --entry / --flow / --layout / --ending 各维合法候选代码）。默认要求每维
至少 2 个候选（确因卷面客观限制仅 1 个候选时须显式传 --allow-single <维度名>）。
选择由单候选独立 HRW（Rendezvous）哈希 max(SHA-256(seed | dim | candidate)) 确定性算出，
不仅调整参数顺序不变，增删未中选边缘候选亦不会洗牌改变既有优胜结果。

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

DRAW_SPECS = {
    "seat": {
        "P1": "业务/财务/HR等内部部门经办直发，交代眼下待办与时间限制",
        "P2": "律所主办或合伙人向承办律师交接事项，按本案进展交代受托范围与接手用途",
        "P3": "企业法务致外聘律师或专项顾问，区分内部留存与对外发送范围",
        "P4": "自然人或一线经办人口述求助；仅在确有主观陈述且影响办理时随语境交代来源与核实边界",
        "P5": "突发外部来文或限期要求直入应急，围绕刚收到的文本展开核查",
        "P6": "专项复盘、尽调、研究或管理人接管视角，围绕受托判断对象展开",
    },
    "entry": {
        "A": "来件/通知/争议文本直入，次句再落定承办立场",
        "B": "所内派单交接切入，点明接手事项与核查重点",
        "C": "眼下商业或程序两难抉择倒推，再引出受托核查",
        "D": "业务部门内部协同需求直陈，交代待报方案与用途",
        "E": "前手程序或旧稿接棒审签，交代既有进度与待改对象",
        "F": "直抛 1–2 个委托人最急着定夺的具体问题，次句补立场与范围",
        "G": "口述或非正式转述切入，自然交代以原件记载为准",
    },
    "flow": {
        "K1": "核心两难倒推：先摆待拍板决定，再倒推各自所需成果与客观口径",
        "K2": "按使用人分块：按内部决策、对外交涉、财务/执行经办等接收人分别交办",
        "K3": "围绕在用旧稿/争议单纠偏：锁定待审稿件或争议账目，展开核真、改稿与备用安排",
        "K4": "按时间推进与后续变数串联：交代今日能定、缺件暂缓及新结果到达后的衔接",
        "K5": "单一主问题统领全篇：围绕一个核心判断展开核验范围、底线与配套用件",
    },
    "layout": {
        "L1": "2–4 段自然办公连段，不设编号或模块小标题",
        "L2": "短引段后接自然带出的阿拉伯数字核心待解追问（禁套“一、（一）”公文四节）",
        "L3": "工作邮件或交接便笺体短段分块，句子简短直接，按对象交清用途",
        "L4": "围绕具体争议条款、关键交易节点或已发文本焦点的直述转段",
    },
    "ending": {
        "S1": "以待拍板决定或委托人可自行安排的范围收住",
        "S2": "以审签与对外行动授权边界收住",
        "S3": "以现场或经办人直接签认采用的文字收住",
        "S4": "以开庭/截止前仍取不到原件的应对收住",
        "S5": "以内外读者披露隔离收住",
        "S6": "以适用范围外推或未覆盖对象追问收住",
        "S7": "以末件可续录台账或交接维护用途收住",
        "S8": "以具体争议条款或拟签文本收住",
    },
}
DRAW_ORDER = ("seat", "entry", "flow", "layout", "ending")


def parse_candidates(dim, raw, allow_single):
    valid = DRAW_SPECS[dim]
    items = [item.strip().upper() for item in raw.split(",") if item.strip()]
    if not items:
        raise ValueError(f"{dim} 不能为空")
    unknown = [item for item in items if item not in valid]
    if unknown:
        choices = ",".join(valid.keys())
        raise ValueError(f"{dim} 含未知代码 {','.join(unknown)}，允许值：{choices}")
    deduped = sorted(set(items))
    if len(deduped) < 2 and dim not in allow_single:
        raise ValueError(f"{dim} 至少需 2 个候选（当前仅 {deduped}）；确因客观限制仅 1 项时须显式传 --allow-single {dim}")
    return deduped


def draw_five_tuple(args):
    if bool(args.delivery) == bool(args.seed):
        raise ValueError("draw 必须且只能提供 --delivery 或 --seed 其中之一")
    if args.delivery:
        delivery = args.delivery.resolve()
        if not delivery.is_file():
            raise ValueError(f"--delivery 指向的文件不存在：{delivery}")
        input_path = delivery.with_name("input.json")
        if not input_path.is_file():
            raise ValueError(f"未找到同目录 input.json：{input_path}")
        with input_path.open(encoding="utf-8") as source:
            payload = json.load(source)
        if not isinstance(payload, dict) or not payload.get("question_id"):
            raise ValueError("input.json 必须为对象且包含非空 question_id")
        question_id = str(payload["question_id"]).strip()
        if not question_id:
            raise ValueError("input.json 的 question_id 不能为空")
        seed = f"{question_id}|{delivery}"
        seed_source = "delivery"
    else:
        seed = args.seed.strip()
        if not seed:
            raise ValueError("--seed 不能为空")
        seed_source = "seed"

    allow_single = {
        x.strip().lower() for x in (args.allow_single or "").split(",") if x.strip()
    }
    bad_dims = sorted(allow_single - set(DRAW_ORDER))
    if bad_dims:
        raise ValueError(f"--allow-single 含未知维度：{','.join(bad_dims)}")

    drawn = {}
    contract = {}
    candidates_used = {}
    for dim in DRAW_ORDER:
        deduped = parse_candidates(dim, getattr(args, dim), allow_single)
        candidates_used[dim] = deduped
        code = max(
            deduped,
            key=lambda item: hashlib.sha256(f"{seed}|{dim}|{item}".encode("utf-8")).digest(),
        )
        drawn[dim] = code
        contract[dim] = DRAW_SPECS[dim][code]

    return {
        "code_tuple": "-".join(drawn[dim] for dim in DRAW_ORDER),
        "seed_source": seed_source,
        "seed_sha256_prefix": hashlib.sha256(seed.encode("utf-8")).hexdigest()[:12],
        "candidates": candidates_used,
        "allow_single": sorted(allow_single),
        "drawn": drawn,
        "structural_contract": contract,
        "anti_gaming": "按单候选独立 SHA-256(seed | dim | candidate) 取最大值（HRW 哈希）；调整参数顺序或增删未中选边缘候选均不会改变优胜结果。题面只交代业务目标与范围，不预演解题子步骤。",
    }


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
    draw = modes.add_parser("draw", help="确定性五维题面结构抽样")
    draw.add_argument("--delivery", type=Path)
    draw.add_argument("--seed")
    for dim in DRAW_ORDER:
        draw.add_argument(f"--{dim}", required=True, help=f"逗号分隔候选代码：{','.join(DRAW_SPECS[dim])}")
    draw.add_argument("--allow-single", default="", help="确因客观限制仅 1 个候选时显式声明的维度，逗号分隔")
    args = parser.parse_args()
    if args.mode == "current":
        print(current_path(args.delivery))
        return 0
    if args.mode == "draw":
        try:
            result = draw_five_tuple(args)
        except (ValueError, OSError, KeyError, json.JSONDecodeError) as error:
            parser.exit(2, f"{error}\n")
        print(json.dumps(result, ensure_ascii=False, indent=2))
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
