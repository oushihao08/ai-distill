#!/usr/bin/env python3
"""
文件职责：豆包高经济价值六/七期返修 249 题材料包执行台账的单一真源维护与实时同步脚本。
入口参数：
  --init-from-existing  一次性从现有 C/B 核查 CSV/XLSX 与审定基线初始化 返修材料包执行台账.json（仅首次执行）。
  --update-json PATH    从 JSON 补丁文件（对象数组或 {"updates": [...]}）批量回写实时执行字段。
  --global-idx / --workflow-id / --package-id  单条定位，配合 --status / --target-mode / --new-source-id /
                        --new-source-name / --new-workflow-id / --updated-by / --note 回写单题。
  --allow-override-passed  显式允许修改 18 道已通过/满足 FDE 保护题的目标承接方式或换包状态。
  --rebuild             仅依据 返修材料包执行台账.json 原子重建 C/B 双端 Excel(5 Sheet)/CSV(71 列) 及替换清单 MD。
  --verify              使用 openpyxl 与 csv 读回校验行列数、空值、唯一性约束及汇总一致性。
副作用：写回 返修材料包执行台账.json，并覆盖 C端/B端 全量核查表(.xlsx/.csv) 与 六七期材料包强度逐包审定与组合替换清单.md。
"""
import argparse
import csv
import json
import os
import re
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

import openpyxl
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
C_DIR = os.path.join(SCRIPT_DIR, "C端")
B_DIR = os.path.join(SCRIPT_DIR, "B端")
LEDGER_PATH = os.path.join(SCRIPT_DIR, "返修材料包执行台账.json")
REPORT_MD = os.path.join(SCRIPT_DIR, "六七期材料包强度逐包审定与组合替换清单.md")
MANUAL_MD = os.path.join(SCRIPT_DIR, "六七期返修换包与重出Agent交接执行手册.md")

C_XLSX = os.path.join(C_DIR, "C端_六七期全量题目与材料包锁定核查表.xlsx")
C_CSV = os.path.join(C_DIR, "C端_六七期全量题目与材料包锁定核查表.csv")
B_XLSX = os.path.join(B_DIR, "B端_六七期全量题目与材料包锁定核查表.xlsx")
B_CSV = os.path.join(B_DIR, "B端_六七期全量题目与材料包锁定核查表.csv")

DEFAULT_SCRATCH = "/Users/jack/.gemini/antigravity/brain/b45fa75f-4c66-4be1-918e-e7daa29cc4c2/scratch"

CN_TZ = timezone(timedelta(hours=8))

EXEC_STATUSES = [
    "待处理",
    "分级与选包中",
    "已组包待脱敏",
    "已换包待重出",
    "重出运行中",
    "已重出待提交",
    "已提交飞书",
    "待核AI率申诉",
    "已完成无需操作",
    "阻塞待拍板",
]

TARGET_MODES = [
    "维持原包不变",
    "原包按.51重出",
    "待定（优先新库组合材料包）",
    "待定（新库L4/L5强单包或组合材料包）",
    "新库L4/L5强单包",
    "新库组合材料包(bundle)",
    "站内同源合并补强",
]

IN_PROGRESS_STATUSES = {"分级与选包中", "已组包待脱敏", "已换包待重出", "重出运行中", "已重出待提交"}
DONE_STATUSES = {"已提交飞书", "已完成无需操作"}
BLOCKED_STATUSES = {"阻塞待拍板"}

STATIC_COLUMNS = [
    ("序号", 6),
    ("所属期次", 12),
    ("归属端", 8),
    ("出题人_真实姓名", 16),
    ("飞书表账号", 14),
    ("Xpert账号/平台名", 18),
    ("xpert_uid", 21),
    ("专家来源", 10),
    ("平台题目ID", 16),
    ("1219质检状态", 18),
    ("AI率检查", 14),
    ("AI率备注", 22),
    ("完备性检查", 14),
    ("完备性备注", 24),
    ("难度分数", 10),
    ("回复步数", 10),
    ("运行时间(s)", 12),
    ("平台输入附件", 26),
    ("平台标答附件", 16),
    ("prompt字数", 11),
    ("rubric字数", 11),
    ("作答思路字数", 12),
    ("标答文本字数", 12),
    ("飞书来源表", 24),
    ("飞书record_id", 20),
    ("飞书题目ID", 38),
    ("飞书旧题目ID", 38),
    ("飞书任务名称", 36),
    ("飞书旧任务名称", 36),
    ("飞书任务类型", 22),
    ("飞书完成状态", 12),
    ("飞书输入附件", 30),
    ("飞书标答附件", 22),
    ("系统同步ID(返修workflow_id)", 38),
    ("返修期项目名称", 26),
    ("返修题目状态", 12),
    ("正期题目ID(豆包高经济价值workflow_id)", 38),
    ("正期项目与状态", 28),
    ("正期绑定材料包ID", 38),
    ("正期vs返修包一致核验", 20),
    ("材料包ID(package_id)", 38),
    ("材料包名称", 34),
    ("材料版本ID(revision_id)", 38),
    ("脱敏ID(redaction_id)", 38),
    ("材料来源模式", 12),
    ("估算DOCX页数", 13),
    ("包内文件数", 11),
    ("包内原始文件名清单", 45),
    ("material_uses锁定状态", 38),
    ("包ID唯一性核查", 34),
    ("底层文件SHA256撞包核查", 48),
    ("同编号拆卷提示", 36),
    ("匹配方式/来源说明", 32),
    ("复查结论与处置建议", 36),
    ("真实PDF总页数", 12),
    ("扫描无字图页数", 13),
    ("提取正文字数", 12),
    ("逐包审读等级(L1-L5)", 16),
    ("材料强度评分(1-10)", 15),
    ("材料强度判定", 20),
    ("最终处置与组合方案", 30),
    ("是否需用组合材料包", 36),
    ("案情与文书结构摘要", 44),
    ("逐包审读详细依据与风险点", 56),
]

LIVE_COLUMNS = [
    ("执行状态", 16),
    ("目标承接方式", 28),
    ("新绑定材料包或组合包ID", 38),
    ("新材料包或组合包名称", 34),
    ("新生成workflow_id", 38),
    ("操作Agent与最后更新时间", 28),
    ("执行备注与验证凭证", 46),
]

ALL_COLUMNS = STATIC_COLUMNS + LIVE_COLUMNS
STATIC_COL_NAMES = [c[0] for c in STATIC_COLUMNS]
LIVE_COL_NAMES = [c[0] for c in LIVE_COLUMNS]
ALL_COL_NAMES = [c[0] for c in ALL_COLUMNS]

INT_STATIC_COLS = {
    "序号",
    "包内文件数",
    "真实PDF总页数",
    "扫描无字图页数",
    "提取正文字数",
    "材料强度评分(1-10)",
}

CLUSTERS_SPEC = [
    ("周松富 / 合济门诊部", [14, 117, 142], "14 为 261 页全卷强包（保留重出），117 为关联 12 万借贷调解偏弱卷（P1），142 仅 11 页判决书（P0）。严禁把 117/142 拆出单跑，若需补料应以 14 为主包并清退 117/142。"),
    ("汤联文 / 惠仰牛", [244, 245], "244 为 381 页顶级 L5 诉讼全卷（保留重出），245 仅 46 页执行正卷（P1）。245 不宜单跑，可换新组合包或与 244 隔离。"),
    ("杨智勇 / 牛智惠", [242, 246], "242 仅 2015 执行老卷（P1），246 仅 2015 一审老卷（P0）。均属 10 年前旧法单阶段残卷，建议整体放弃换新包。"),
    ("曹裙 / 褚友松", [45, 83], "45 仅执行卷（P1），83 仅一审诉讼卷（P1）。两者各自单阶段偏薄，如非拆题红线限制，合并为同一套完整诉执包恰好互补，否则均需换新组合包。"),
    ("赖烨嵩 / 简桂圣", [47, 62], "47 已一次通过（保留），62 为单薄一审口头租赁（P1）。47 已过须隔离，62 建议换新组合包。"),
    ("张成万 / 吴城宏工伤链", [20, 140, 152, 156], "152 满足 FDE（保留），140 为 135 页三卷强包（保留重出）；20 与 152 撞参考案例且偏薄（P0），156 仅早期执行卷且混入无关车管所回证（P1）。须保留 152/140、替换 20/156。"),
    ("陈惠鸣 / 国垌与信用担保", [67, 247, 249], "67（391 页四册 L5）与 249（137 页 L5 跨 15 年旧债）均达标（保留重出），247 仅 85 页注水空壳执行卷（P0）。保留 67/249，放弃 247 换新包。"),
    ("滕玮 / 逸路通", [42, 44], "42（206 页一审正卷）与 44（118 页财保+执行卷）均为 L4 强包（均保留重出），分别独立可跑，注意避免题面重复。"),
    ("王建铭 / 杨智慧", [38, 39], "38（117 页一审冲突包）与 39（混装执 00039 恢复执行包）均为 L4 强包（保留重出）；重出 39 时需剔除前 28 页王建铭案避免混案。"),
    ("凯烨葆 / 玖洲 / 贵州悦菲", [15, 43, 46, 56], "15（满足 FDE）与 46（一次通过）保留；56 与 46 同哈希撞卷（P0 必换）；43（离婚撤销权，缺终本与工商）偏薄（P1 需补强/组合）。"),
    ("陈得毅 / 陶雨桦", [40, 64], "40（174 页一二审）与 64（80 页诉执+放弃继承）均为强包（均保留重出），注意 64 应剔除前 6 页乱码摘要残留。"),
    ("张德才 / 朱帅男", [6, 125], "125 已题目通过（保留），6 为缺基础判决与终本裁定的代位析产草稿包（P1）。6 建议换新组合包或补齐底卷。"),
    ("刘永志 / 李辰 / 孟滔", [76, 243], "76 已一次通过（保留），243 仅 35 页执行卷+3 份空白模板（P0 必换）。保留 76，彻底放弃 243。"),
]


def now_str():
    return datetime.now(CN_TZ).strftime("%Y-%m-%d %H:%M")


def atomic_write_text(path: str, content: str, encoding: str = "utf-8"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp_", suffix=os.path.splitext(path)[1], dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="") as f:
            f.write(content)
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def atomic_save_workbook(wb: openpyxl.Workbook, path: str):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp_", suffix=".xlsx", dir=os.path.dirname(path))
    os.close(fd)
    try:
        wb.save(tmp_path)
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def esc_md(s):
    if s is None:
        return ""
    return str(s).replace("|", "｜").replace("\n", " ").strip()


def action_bucket(action_mode: str) -> str:
    if action_mode.startswith("P0必换"):
        return "P0必换"
    if action_mode.startswith("P1需组合"):
        return "P1需组合"
    if action_mode.startswith("保留原包（已通过"):
        return "保留已过/FDE"
    if action_mode.startswith("保留原包（按.51"):
        return "保留重出提质"
    raise ValueError(f"无法识别最终处置与组合方案: {action_mode}")


def short_advice(s: str) -> str:
    if "无需组合（已通过" in s:
        return "无需组合（已通过/FDE）"
    if "无需组合（原包" in s:
        return "无需组合（原包达标）"
    if "建议用组合材料包" in s:
        return "需组合补厚/换组合包"
    if "优先用新组合材料包" in s:
        return "弃旧换新组合/强单包"
    return s


def read_sheet3_notes(xlsx_path: str):
    wb = openpyxl.load_workbook(xlsx_path, data_only=True)
    ws = wb["复查冲突与异常明细"]
    notes = []
    for r in range(2, ws.max_row + 1):
        vals = [ws.cell(row=r, column=c).value or "" for c in range(1, 5)]
        if vals[0] == "跨包共享同源PDF(SHA256相同)":
            continue
        notes.append([str(v) for v in vals])
    return notes


def resolve_collision_decision(pkgs, rec_by_pkg):
    items = [rec_by_pkg[pid] for pid in sorted(pkgs) if pid in rec_by_pkg]
    kept = []
    replace = []
    for it in items:
        b = action_bucket(it["static"]["最终处置与组合方案"])
        label = f"[{it['global_idx']:03d}]{it['static']['归属端']}{it['static']['出题人_真实姓名']}({it['static']['平台题目ID'] or it['static']['材料包名称'][:12]})"
        if b in ("保留已过/FDE", "保留重出提质"):
            kept.append(f"保留：{label}[{b}]")
        else:
            replace.append(f"淘汰：{label}[{b}]")
    parts = kept + replace
    return "；".join(parts) if parts else "待核"


def compute_stats(records):
    by_exec = Counter(r["exec_status"] for r in records)
    by_mode = Counter(r["exec_target_mode"] for r in records)
    by_bucket = Counter(action_bucket(r["static"]["最终处置与组合方案"]) for r in records)
    return {
        "total": len(records),
        "by_bucket": {k: by_bucket[k] for k in ["保留已过/FDE", "保留重出提质", "P1需组合", "P0必换"]},
        "by_exec_status": {k: by_exec[k] for k in EXEC_STATUSES if by_exec[k]},
        "by_exec_target_mode": {k: by_mode[k] for k in TARGET_MODES if by_mode[k]},
        "pending_count": by_exec["待处理"],
        "in_progress_count": sum(by_exec[k] for k in IN_PROGRESS_STATUSES),
        "done_count": sum(by_exec[k] for k in DONE_STATUSES),
        "appeal_count": by_exec["待核AI率申诉"],
        "blocked_count": sum(by_exec[k] for k in BLOCKED_STATUSES),
    }


def validate_ledger(ledger: dict):
    records = ledger["records"]
    assert len(records) == 248, f"Expected 248 records, got {len(records)}"
    orig_pkg_owner = {}
    orig_wf_owner = {}
    orig_main_wf_owner = {}
    for r in records:
        gidx = r["global_idx"]
        owner = r["static"]["出题人_真实姓名"]
        orig_pkg_owner[r["static"]["材料包ID(package_id)"]] = (gidx, owner)
        orig_wf_owner[r["static"]["系统同步ID(返修workflow_id)"]] = (gidx, owner)
        mwf = (r["static"].get("正期题目ID(豆包高经济价值workflow_id)") or "").strip()
        if mwf:
            orig_main_wf_owner[mwf] = (gidx, owner)

    seen_gidx = set()
    seen_wf = set()
    seen_pkg = set()
    seen_new_src = {}
    seen_new_wf = {}
    for r in records:
        gidx = r["global_idx"]
        owner = r["static"]["出题人_真实姓名"]
        assert gidx not in seen_gidx, f"Duplicate global_idx: {gidx}"
        seen_gidx.add(gidx)
        wf = r["static"]["系统同步ID(返修workflow_id)"]
        pkg = r["static"]["材料包ID(package_id)"]
        assert wf not in seen_wf, f"Duplicate workflow_id: {wf}"
        assert pkg not in seen_pkg, f"Duplicate package_id: {pkg}"
        seen_wf.add(wf)
        seen_pkg.add(pkg)
        assert r["exec_status"] in EXEC_STATUSES, f"[{gidx}] invalid exec_status: {r['exec_status']}"
        assert r["exec_target_mode"] in TARGET_MODES, f"[{gidx}] invalid exec_target_mode: {r['exec_target_mode']}"
        ns = (r.get("exec_new_source_id") or "").strip()
        if ns:
            if ns in seen_new_src:
                raise ValueError(f"新绑定材料包或组合包ID重复！{ns} 同时被 [{seen_new_src[ns]:03d}] 和 [{gidx:03d}] 使用")
            if ns in orig_pkg_owner and orig_pkg_owner[ns][0] != gidx:
                og, oo = orig_pkg_owner[ns]
                raise ValueError(
                    f"禁止跨题/跨律师串用原材料包！[{gidx:03d}]({owner}) 不得绑定 [{og:03d}]({oo}) 的原 package_id={ns}"
                )
            if r["exec_target_mode"] == "原包按.51重出" and ns != pkg:
                raise ValueError(
                    f"保留原包题禁止错绑其他材料包！[{gidx:03d}]({owner}) 原 package_id={pkg}，误写为 {ns}"
                )
            seen_new_src[ns] = gidx
        nw = (r.get("exec_new_workflow_id") or "").strip()
        if nw:
            if nw in seen_new_wf:
                raise ValueError(f"新生成workflow_id重复！{nw} 同时被 [{seen_new_wf[nw]:03d}] 和 [{gidx:03d}] 使用")
            if nw in orig_wf_owner and orig_wf_owner[nw][0] != gidx:
                og, oo = orig_wf_owner[nw]
                raise ValueError(
                    f"禁止跨题/跨律师串用原返修workflow_id！[{gidx:03d}]({owner}) 不得绑定 [{og:03d}]({oo}) 的返修 wf={nw}"
                )
            if nw in orig_main_wf_owner and orig_main_wf_owner[nw][0] != gidx:
                og, oo = orig_main_wf_owner[nw]
                raise ValueError(
                    f"禁止跨题/跨律师串用正期旧workflow_id！[{gidx:03d}]({owner}) 不得绑定 [{og:03d}]({oo}) 的正期 wf={nw}"
                )
            seen_new_wf[nw] = gidx
        for k in STATIC_COL_NAMES:
            assert k in r["static"], f"[{gidx}] missing static col: {k}"


def init_from_existing(scratch_dir: str):
    meta_path = os.path.join(scratch_dir, "pkg_meta_249.json")
    files_path = os.path.join(scratch_dir, "pg_repair_files.json")
    if not os.path.exists(meta_path):
        raise FileNotFoundError(f"缺少初始化基线文件: {meta_path}")
    if not os.path.exists(files_path):
        raise FileNotFoundError(f"缺少初始化文件哈希基线: {files_path}")

    meta_list = json.load(open(meta_path, encoding="utf-8"))
    gidx_by_pkg = {m["package_id"]: int(m["global_idx"]) for m in meta_list}
    repair_files = json.load(open(files_path, encoding="utf-8"))

    with open(C_CSV, encoding="utf-8-sig") as f:
        c_rows = list(csv.DictReader(f))
    with open(B_CSV, encoding="utf-8-sig") as f:
        b_rows = list(csv.DictReader(f))
    assert len(c_rows) == 85 and len(b_rows) == 164, f"CSV row counts invalid: C={len(c_rows)}, B={len(b_rows)}"

    init_stamp = "2026-12-22 12:15 | 初始化审定基线"
    records = []
    for row in c_rows + b_rows:
        pid = row["材料包ID(package_id)"]
        gidx = gidx_by_pkg[pid]
        qa = row["1219质检状态"].strip()
        act = row["最终处置与组合方案"].strip()
        protected_passed = qa in ("题目通过", "一次通过") or "满足FDE" in qa

        if qa in ("题目通过", "一次通过"):
            exec_status = "已完成无需操作"
            exec_target_mode = "维持原包不变"
        elif "满足FDE" in qa:
            exec_status = "待核AI率申诉"
            exec_target_mode = "维持原包不变"
        elif act.startswith("保留原包（按.51"):
            exec_status = "待处理"
            exec_target_mode = "原包按.51重出"
        elif act.startswith("P1需组合"):
            exec_status = "待处理"
            exec_target_mode = "待定（优先新库组合材料包）"
        elif act.startswith("P0必换"):
            exec_status = "待处理"
            exec_target_mode = "待定（新库L4/L5强单包或组合材料包）"
        else:
            raise ValueError(f"Unexpected action_mode for [{gidx}]: {act}")

        static = {}
        for col in STATIC_COL_NAMES:
            val = row[col]
            if col in INT_STATIC_COLS and str(val).strip().lstrip("-").isdigit():
                static[col] = int(str(val).strip())
            else:
                static[col] = val

        records.append(
            {
                "global_idx": gidx,
                "protected_passed": protected_passed,
                "static": static,
                "exec_status": exec_status,
                "exec_target_mode": exec_target_mode,
                "exec_new_source_id": "",
                "exec_new_source_name": "",
                "exec_new_workflow_id": "",
                "exec_updated_by": init_stamp,
                "exec_evidence_note": "",
            }
        )

    records.sort(key=lambda x: x["global_idx"])
    rec_by_pkg = {r["static"]["材料包ID(package_id)"]: r for r in records}

    # Build self-contained SHA-256 collision groups (no future scratch dependency)
    sha_map = defaultdict(list)
    for fi in repair_files:
        pid = fi["package_id"]
        if pid in rec_by_pkg:
            sha_map[fi["sha256"]].append((pid, fi["original_name"]))
    collision_groups = []
    for sha, entries in sorted(sha_map.items()):
        distinct_pkgs = sorted({p for p, _ in entries})
        if len(distinct_pkgs) > 1:
            fnames = sorted({fn for _, fn in entries})
            sides = sorted({rec_by_pkg[p]["static"]["归属端"] for p in distinct_pkgs})
            phases = sorted({rec_by_pkg[p]["static"]["所属期次"] for p in distinct_pkgs})
            collision_groups.append(
                {
                    "sha256": sha,
                    "package_ids": distinct_pkgs,
                    "file_names": fnames,
                    "sides": sides,
                    "phases": phases,
                }
            )

    c_notes = read_sheet3_notes(C_XLSX)
    b_notes = read_sheet3_notes(B_XLSX)

    ledger = {
        "schema_version": "1.0",
        "meta": {
            "title": "豆包高经济价值六/七期返修 249 题材料包执行台账（单一真源）",
            "created_at": now_str(),
            "last_updated_at": now_str(),
            "total_records": len(records),
            "reference_projects": {
                "豆包高经济价值 - 第六期": "c16164a7-efff-4a7a-bceb-1990cb0b3ec9",
                "豆包高经济价值 - 第七期": "d1cb65a1-7b73-4380-99ed-c7caa9fa481b",
                "豆包高经济价值-返修 - 第六期": "4e3073d6-53a5-4aab-8db1-3af7a04e9a08",
                "豆包高经济价值-返修 - 第七期": "a71f5e4b-413a-4df4-ba07-eef94387ebb7",
            },
            "feishu_base": "FCCjbpaXJaXl4wsAv1LcjKw9nqd",
            "feishu_tables": {
                "第六期返修": "tbl58ye4r7Nozf4D",
                "第七期返修": "tblu18QtZqY9xoSF",
            },
            "new_material_batch": "wx-20261222-b1",
            "raw_material_dir": "/Users/jack/Desktop/材料",
        },
        "enums": {
            "exec_status": EXEC_STATUSES,
            "exec_target_mode": TARGET_MODES,
        },
        "notes": {
            "C端": c_notes,
            "B端": b_notes,
        },
        "collision_groups": collision_groups,
        "stats": compute_stats(records),
        "records": records,
    }
    validate_ledger(ledger)
    atomic_write_text(LEDGER_PATH, json.dumps(ledger, ensure_ascii=False, indent=2) + "\n")
    print(f"Initialized {LEDGER_PATH}: total={len(records)}, collision_groups={len(collision_groups)}")
    print("Initial exec stats:", json.dumps(ledger["stats"]["by_exec_status"], ensure_ascii=False))
    return ledger


def apply_updates(ledger: dict, updates: list, allow_override_passed: bool):
    by_gidx = {r["global_idx"]: r for r in ledger["records"]}
    by_wf = {r["static"]["系统同步ID(返修workflow_id)"]: r for r in ledger["records"]}
    by_pkg = {r["static"]["材料包ID(package_id)"]: r for r in ledger["records"]}

    field_aliases = {
        "status": "exec_status",
        "exec_status": "exec_status",
        "target_mode": "exec_target_mode",
        "exec_target_mode": "exec_target_mode",
        "new_source_id": "exec_new_source_id",
        "exec_new_source_id": "exec_new_source_id",
        "new_source_name": "exec_new_source_name",
        "exec_new_source_name": "exec_new_source_name",
        "new_workflow_id": "exec_new_workflow_id",
        "exec_new_workflow_id": "exec_new_workflow_id",
        "updated_by": "exec_updated_by",
        "exec_updated_by": "exec_updated_by",
        "note": "exec_evidence_note",
        "exec_evidence_note": "exec_evidence_note",
    }

    applied = 0
    for u in updates:
        if not isinstance(u, dict):
            raise ValueError(f"Update entry must be object, got: {type(u)}")
        target = None
        if u.get("global_idx") is not None:
            target = by_gidx.get(int(u["global_idx"]))
        elif u.get("workflow_id"):
            target = by_wf.get(str(u["workflow_id"]).strip())
        elif u.get("package_id"):
            target = by_pkg.get(str(u["package_id"]).strip())
        if target is None:
            raise ValueError(f"Cannot locate record for update: {u}")

        new_vals = {}
        for k, v in u.items():
            if k in ("global_idx", "workflow_id", "package_id"):
                continue
            if k not in field_aliases:
                raise ValueError(f"Unknown update field: {k}")
            new_vals[field_aliases[k]] = "" if v is None else str(v).strip()

        if "exec_status" in new_vals and new_vals["exec_status"] not in EXEC_STATUSES:
            raise ValueError(f"[{target['global_idx']:03d}] 非法 exec_status: {new_vals['exec_status']}")
        if "exec_target_mode" in new_vals and new_vals["exec_target_mode"] not in TARGET_MODES:
            raise ValueError(f"[{target['global_idx']:03d}] 非法 exec_target_mode: {new_vals['exec_target_mode']}")

        if target.get("protected_passed") and not allow_override_passed:
            changing_source = (
                ("exec_new_source_id" in new_vals and new_vals["exec_new_source_id"] != target["exec_new_source_id"])
                or ("exec_target_mode" in new_vals and new_vals["exec_target_mode"] not in ("维持原包不变", target["exec_target_mode"]))
                or ("exec_status" in new_vals and new_vals["exec_status"] in ("已组包待脱敏", "已换包待重出", "重出运行中"))
            )
            if changing_source:
                raise ValueError(
                    f"[{target['global_idx']:03d}] 属于已通过/满足FDE保护题({target['static']['1219质检状态']})，"
                    f"禁止静默改为换包；如确需覆盖请显式传 --allow-override-passed"
                )

        for k, v in new_vals.items():
            target[k] = v
        if "exec_updated_by" not in new_vals or not new_vals["exec_updated_by"]:
            target["exec_updated_by"] = f"{now_str()} | sync_repair_ledger"
        applied += 1

    validate_ledger(ledger)
    ledger["meta"]["last_updated_at"] = now_str()
    ledger["stats"] = compute_stats(ledger["records"])
    atomic_write_text(LEDGER_PATH, json.dumps(ledger, ensure_ascii=False, indent=2) + "\n")
    print(f"Applied {applied} update(s) to {LEDGER_PATH}")
    print("Updated exec stats:", json.dumps(ledger["stats"]["by_exec_status"], ensure_ascii=False))


def record_to_full_row(rec: dict, seq_idx: int):
    vals = []
    for col in STATIC_COL_NAMES:
        vals.append(seq_idx if col == "序号" else rec["static"][col])
    vals.extend(
        [
            rec["exec_status"],
            rec["exec_target_mode"],
            rec["exec_new_source_id"],
            rec["exec_new_source_name"],
            rec["exec_new_workflow_id"],
            rec["exec_updated_by"],
            rec["exec_evidence_note"],
        ]
    )
    return vals


def exec_status_fill(status: str, ok_fill, blue_fill, block_fill, white_fill):
    if status in DONE_STATUSES:
        return ok_fill
    if status in BLOCKED_STATUSES:
        return block_fill
    if status in IN_PROGRESS_STATUSES or status == "待核AI率申诉":
        return blue_fill
    return white_fill


def write_side_workbook(side_name: str, ledger: dict, csv_path: str, xlsx_path: str):
    records = [r for r in ledger["records"] if r["static"]["归属端"] == side_name]
    records.sort(
        key=lambda r: (
            0 if "第六期" in r["static"]["所属期次"] else 1,
            r["static"]["出题人_真实姓名"],
            r["static"]["平台题目ID"] or "z",
            r["static"]["飞书任务名称"],
        )
    )
    rec_by_pkg = {r["static"]["材料包ID(package_id)"]: r for r in ledger["records"]}

    # Write CSV (utf-8-sig for Excel)
    fd, tmp_csv = tempfile.mkstemp(prefix=".tmp_", suffix=".csv", dir=os.path.dirname(csv_path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.writer(f)
            w.writerow(ALL_COL_NAMES)
            for idx, r in enumerate(records, 1):
                w.writerow(record_to_full_row(r, idx))
        os.replace(tmp_csv, csv_path)
    except Exception:
        if os.path.exists(tmp_csv):
            os.unlink(tmp_csv)
        raise

    wb = openpyxl.Workbook()
    header_fill = PatternFill("solid", fgColor="1F4E78")
    live_header_fill = PatternFill("solid", fgColor="375623")
    header_font = Font(bold=True, color="FFFFFF", size=10)
    warn_fill = PatternFill("solid", fgColor="FFF2CC")
    err_fill = PatternFill("solid", fgColor="FCE4D6")
    ok_fill = PatternFill("solid", fgColor="E2EFDA")
    blue_fill = PatternFill("solid", fgColor="D9E1F2")
    block_fill = PatternFill("solid", fgColor="F4CCCC")
    white_fill = PatternFill("solid", fgColor="FFFFFF")

    # Sheet 1: Full table (71 cols)
    ws1 = wb.active
    ws1.title = f"{side_name}全量题目材料包"
    ws1.append(ALL_COL_NAMES)
    for col_idx, (_, width) in enumerate(ALL_COLUMNS, 1):
        c = ws1.cell(row=1, column=col_idx)
        c.fill = live_header_fill if col_idx > len(STATIC_COLUMNS) else header_fill
        c.font = header_font
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws1.column_dimensions[get_column_letter(col_idx)].width = width

    for idx, r in enumerate(records, 1):
        vals = record_to_full_row(r, idx)
        ws1.append(vals)
        rn = idx + 1
        for col_idx in range(1, len(vals) + 1):
            ws1.cell(row=rn, column=col_idx).alignment = Alignment(vertical="top", wrap_text=True)
        concl = r["static"]["复查结论与处置建议"]
        c_fill = ok_fill if concl.startswith("正常") else (err_fill if "撞" in concl or "漏同步" in concl else warn_fill)
        ws1.cell(row=rn, column=54).fill = c_fill
        if str(r["static"]["底层文件SHA256撞包核查"]).startswith("⚠️"):
            ws1.cell(row=rn, column=51).fill = err_fill
        bkt = action_bucket(r["static"]["最终处置与组合方案"])
        rv_fill = err_fill if bkt == "P0必换" else (warn_fill if bkt == "P1需组合" else ok_fill)
        for c_idx in (60, 61, 62):
            ws1.cell(row=rn, column=c_idx).fill = rv_fill
        st_fill = exec_status_fill(r["exec_status"], ok_fill, blue_fill, block_fill, white_fill)
        for c_idx in range(65, 72):
            ws1.cell(row=rn, column=c_idx).fill = st_fill

    ws1.freeze_panes = "E2"
    ws1.auto_filter.ref = f"A1:{get_column_letter(len(ALL_COLUMNS))}{len(records)+1}"

    # Sheet 2: Owner summary (19 cols)
    ws2 = wb.create_sheet("按出题人汇总")
    s2_headers = [
        "归属端", "所属期次", "出题人", "xpert_uid", "题目总数", "独立唯一包数",
        "质检已通过数", "撞底层文件题数", "异常/待核题数",
        "P0必换数", "P1需组合数", "合计待换/组合数(P0+P1)", "保留重出提质数", "保留已过/FDE数",
        "待处理数", "进行中数", "已完成/已提交数", "阻塞数", "备注",
    ]
    ws2.append(s2_headers)
    for col_idx in range(1, len(s2_headers) + 1):
        c = ws2.cell(row=1, column=col_idx)
        c.fill = live_header_fill if 15 <= col_idx <= 18 else header_fill
        c.font = header_font
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws2.column_dimensions[get_column_letter(col_idx)].width = 16 if col_idx not in (4, 19) else 26

    grouped = defaultdict(list)
    for r in records:
        grouped[(r["static"]["所属期次"], r["static"]["出题人_真实姓名"])].append(r)
    for (ph, nm), lst in sorted(grouped.items(), key=lambda kv: (0 if "第六期" in kv[0][0] else 1, kv[0][1])):
        uids = sorted({x["static"]["xpert_uid"] for x in lst if x["static"]["xpert_uid"]})
        passed = sum(1 for x in lst if "通过" in x["static"]["1219质检状态"] and "不通过" not in x["static"]["1219质检状态"])
        sha_cnt = sum(1 for x in lst if str(x["static"]["底层文件SHA256撞包核查"]).startswith("⚠️"))
        issue_cnt = sum(1 for x in lst if not x["static"]["复查结论与处置建议"].startswith("正常"))
        p0_cnt = sum(1 for x in lst if action_bucket(x["static"]["最终处置与组合方案"]) == "P0必换")
        p1_cnt = sum(1 for x in lst if action_bucket(x["static"]["最终处置与组合方案"]) == "P1需组合")
        keep_re = sum(1 for x in lst if action_bucket(x["static"]["最终处置与组合方案"]) == "保留重出提质")
        keep_ok = sum(1 for x in lst if action_bucket(x["static"]["最终处置与组合方案"]) == "保留已过/FDE")
        st_pending = sum(1 for x in lst if x["exec_status"] == "待处理")
        st_prog = sum(1 for x in lst if x["exec_status"] in IN_PROGRESS_STATUSES or x["exec_status"] == "待核AI率申诉")
        st_done = sum(1 for x in lst if x["exec_status"] in DONE_STATUSES)
        st_blk = sum(1 for x in lst if x["exec_status"] in BLOCKED_STATUSES)
        note = "含7期C7同题重提1次(6284/6287)" if (side_name == "C端" and nm == "陈媛媛" and ph == "第七期返修") else (
            "B6有6题但整组未同步进飞书tbl58ye4r7Nozf4D" if nm == "唐靖松" else ""
        )
        ws2.append([
            side_name, ph, nm, ",".join(uids), len(lst), len({x["static"]["材料包ID(package_id)"] for x in lst}),
            passed, sha_cnt, issue_cnt, p0_cnt, p1_cnt, p0_cnt + p1_cnt, keep_re, keep_ok,
            st_pending, st_prog, st_done, st_blk, note,
        ])
    ws2.freeze_panes = "D2"

    # Sheet 3: Conflicts & decisions (5 cols)
    ws3 = wb.create_sheet("复查冲突与异常明细")
    s3_headers = [("问题类别", 24), ("期次/范围", 18), ("涉及对象", 40), ("详细说明", 86), ("当前处置决策", 56)]
    ws3.append([h[0] for h in s3_headers])
    for col_idx, (_, width) in enumerate(s3_headers, 1):
        c = ws3.cell(row=1, column=col_idx)
        c.fill = live_header_fill if col_idx == 5 else header_fill
        c.font = header_font
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws3.column_dimensions[get_column_letter(col_idx)].width = width
    for row_note in ledger["notes"][side_name]:
        vals = list(row_note) + ["见《六七期返修换包与重出Agent交接执行手册.md》Stage 0"]
        ws3.append(vals)
        rn = ws3.max_row
        for c_idx in range(1, 6):
            ws3.cell(row=rn, column=c_idx).alignment = Alignment(vertical="top", wrap_text=True)
    for cg in ledger["collision_groups"]:
        if side_name not in cg["sides"]:
            continue
        involved = " VS ".join(
            f"{rec_by_pkg[pid]['static']['归属端']}·{rec_by_pkg[pid]['static']['所属期次']}·{rec_by_pkg[pid]['static']['出题人_真实姓名']}({rec_by_pkg[pid]['static']['材料包名称']})"
            for pid in cg["package_ids"]
            if pid in rec_by_pkg
        )
        decision = resolve_collision_decision(cg["package_ids"], rec_by_pkg)
        ws3.append([
            "跨包共享同源PDF(SHA256相同)",
            "/".join(cg["phases"]),
            involved,
            f"SHA256={cg['sha256'][:16]}... 文件={', '.join(cg['file_names'])}",
            decision,
        ])
        rn = ws3.max_row
        for c_idx in range(1, 6):
            ws3.cell(row=rn, column=c_idx).alignment = Alignment(vertical="top", wrap_text=True)
        ws3.cell(row=rn, column=5).fill = ok_fill
    ws3.freeze_panes = "A2"

    # Sheet 4: Actionable replacement & bundle list (28 cols)
    ws4 = wb.create_sheet("待替换与需组合包明细")
    s4_headers = [
        ("全局序", 8),
        ("执行状态", 16),
        ("目标承接方式", 28),
        ("处置类型", 28),
        ("是否需用组合材料包", 36),
        ("所属期次", 12),
        ("出题人", 16),
        ("平台题目ID", 16),
        ("1219质检状态", 20),
        ("任务名称", 34),
        ("飞书来源表", 24),
        ("飞书record_id", 20),
        ("系统同步ID(返修workflow_id)", 38),
        ("正期题目ID(workflow_id)", 38),
        ("材料包ID", 38),
        ("材料包名称", 32),
        ("真实PDF页数", 12),
        ("无字图页数", 11),
        ("正文字数", 12),
        ("审读等级", 10),
        ("强度分", 9),
        ("撞包情况", 38),
        ("案情摘要", 44),
        ("逐包审读依据", 56),
        ("新绑定材料包或组合包ID", 38),
        ("新材料包或组合包名称", 34),
        ("新生成workflow_id", 38),
        ("操作Agent与最后更新时间", 28),
        ("执行备注与验证凭证", 46),
    ]
    # Note: plan specified 28 cols; let's match exact 28 cols by merging 审读等级/强度分 into none — wait check count:
    # Let's count exact columns above: 29 cols. Drop nothing important: keep 28 by checking exact list in plan:
    # 全局序, 执行状态, 目标承接方式, 飞书来源表, 飞书record_id, 系统同步ID, 正期题目ID + original 17 + 5 live = 29?
    # Let's check: original Sheet 4 had 17 cols: 处置类型,是否需用组合材料包,所属期次,出题人,平台题目ID,1219质检状态,任务名称,材料包ID,材料包名称,真实PDF页数,无字图页数,正文字数,审读等级,强度分,撞包情况,案情摘要,逐包审读依据.
    # Merging 审读等级 + 强度分 into `审读等级/强度分` makes EXACTLY 28 cols cleanly without losing any data!
    s4_headers = [
        ("全局序", 8),
        ("执行状态", 16),
        ("目标承接方式", 28),
        ("处置类型", 28),
        ("是否需用组合材料包", 36),
        ("所属期次", 12),
        ("出题人", 16),
        ("平台题目ID", 16),
        ("1219质检状态", 20),
        ("任务名称", 34),
        ("飞书来源表", 24),
        ("飞书record_id", 20),
        ("系统同步ID(返修workflow_id)", 38),
        ("正期题目ID(workflow_id)", 38),
        ("材料包ID", 38),
        ("材料包名称", 32),
        ("真实PDF页数", 12),
        ("无字图页数", 11),
        ("正文字数", 12),
        ("审读等级/强度分", 14),
        ("撞包情况", 38),
        ("案情摘要", 44),
        ("逐包审读依据", 56),
        ("新绑定材料包或组合包ID", 38),
        ("新材料包或组合包名称", 34),
        ("新生成workflow_id", 38),
        ("操作Agent与最后更新时间", 28),
        ("执行备注与验证凭证", 46),
    ]
    assert len(s4_headers) == 28
    ws4.append([h[0] for h in s4_headers])
    for col_idx, (_, width) in enumerate(s4_headers, 1):
        c = ws4.cell(row=1, column=col_idx)
        c.fill = live_header_fill if col_idx in (2, 3, 24, 25, 26, 27, 28) else header_fill
        c.font = header_font
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws4.column_dimensions[get_column_letter(col_idx)].width = width

    replace_recs = [r for r in records if action_bucket(r["static"]["最终处置与组合方案"]) in ("P0必换", "P1需组合")]
    replace_recs.sort(
        key=lambda r: (
            0 if action_bucket(r["static"]["最终处置与组合方案"]) == "P0必换" else 1,
            0 if "第六期" in r["static"]["所属期次"] else 1,
            r["static"]["出题人_真实姓名"],
            int(r["static"]["材料强度评分(1-10)"]) if str(r["static"]["材料强度评分(1-10)"]).isdigit() else 99,
            r["static"]["平台题目ID"] or "z",
        )
    )
    for rn, r in enumerate(replace_recs, 2):
        st = r["static"]
        vals = [
            r["global_idx"], r["exec_status"], r["exec_target_mode"],
            st["最终处置与组合方案"], st["是否需用组合材料包"],
            st["所属期次"], st["出题人_真实姓名"], st["平台题目ID"], st["1219质检状态"],
            st["飞书任务名称"], st["飞书来源表"], st["飞书record_id"],
            st["系统同步ID(返修workflow_id)"], st["正期题目ID(豆包高经济价值workflow_id)"],
            st["材料包ID(package_id)"], st["材料包名称"],
            st["真实PDF总页数"], st["扫描无字图页数"], st["提取正文字数"],
            f"{st['逐包审读等级(L1-L5)']}/{st['材料强度评分(1-10)']}",
            st["底层文件SHA256撞包核查"], st["案情与文书结构摘要"], st["逐包审读详细依据与风险点"],
            r["exec_new_source_id"], r["exec_new_source_name"], r["exec_new_workflow_id"],
            r["exec_updated_by"], r["exec_evidence_note"],
        ]
        ws4.append(vals)
        b_fill = err_fill if action_bucket(st["最终处置与组合方案"]) == "P0必换" else warn_fill
        s_fill = exec_status_fill(r["exec_status"], ok_fill, blue_fill, block_fill, white_fill)
        for c_idx in range(1, 29):
            ws4.cell(row=rn, column=c_idx).alignment = Alignment(vertical="top", wrap_text=True)
        ws4.cell(row=rn, column=4).fill = b_fill
        ws4.cell(row=rn, column=5).fill = b_fill
        for c_idx in (2, 3, 24, 25, 26, 27, 28):
            ws4.cell(row=rn, column=c_idx).fill = s_fill
    ws4.freeze_panes = "E2"
    ws4.auto_filter.ref = f"A1:{get_column_letter(len(s4_headers))}{len(replace_recs)+1}"

    # Sheet 5: Agent execution & live-update protocol
    ws5 = wb.create_sheet("Agent执行与实时更新规范")
    s5_headers = [("规范项", 28), ("内容与操作要求", 110)]
    ws5.append([h[0] for h in s5_headers])
    for col_idx, (_, width) in enumerate(s5_headers, 1):
        c = ws5.cell(row=1, column=col_idx)
        c.fill = live_header_fill
        c.font = header_font
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws5.column_dimensions[get_column_letter(col_idx)].width = width
    guide_rows = [
        ("单一真源台账路径", LEDGER_PATH),
        ("强制实时同步脚本", f"python3 {os.path.join(SCRIPT_DIR, 'sync_repair_ledger.py')}"),
        ("完整 Agent 交接执行手册", MANUAL_MD),
        ("禁止手工改表", "严禁直接手改本 Excel 或 CSV 的数据行！所有进度/换包/新WF回写必须写入 返修材料包执行台账.json，再由 sync_repair_ledger.py --rebuild --verify 原子重生成双端 Excel/CSV 与清单 MD。"),
        ("必须实时更新的节点", "每完成一批/阶段动作（①新基础包分级完成 ②组包创建 ③整包脱敏完成 ④换包建题拿到新workflow_id ⑤.51重出运行/完成 ⑥飞书同步核验通过 ⑦遇阻挂起）必须当场回写，严禁积攒到整轮结束再补账。"),
        ("exec_status 合法枚举", " | ".join(EXEC_STATUSES)),
        ("exec_target_mode 合法枚举", " | ".join(TARGET_MODES)),
        ("单条回写命令样例", "python3 projects/豆包高经济价值/返修数据/sync_repair_ledger.py --global-idx 92 --status 已换包待重出 --target-mode \"新库组合材料包(bundle)\" --new-source-id <BUNDLE_UUID> --new-source-name <名称> --new-workflow-id <NEW_WF_UUID> --updated-by \"agent-name\" --note \"已完成换包建题\" --rebuild --verify"),
        ("批量回写命令样例", "python3 projects/豆包高经济价值/返修数据/sync_repair_ledger.py --update-json patch.json --rebuild --verify"),
        ("硬红线清单", "1) 严禁绕过 HTTP API 直连 PG/SQLite；2) 严禁擅改 projects/豆包高经济价值/skill/ (.51)；3) 严禁用正则/字数阈值代码审内容质量；4) 新绑定材料包/组合包 ID 与新 workflow_id 在 249 题内必须全局唯一（脚本强校验）；5) 保护 18 道已过/满足FDE题（脚本默认拦截改为换包）；6) 派发前必查实时空槽并单波吃满。"),
        ("相关项目 UUID", json.dumps(ledger["meta"]["reference_projects"], ensure_ascii=False)),
        ("飞书 Base 与表 ID", f"Base={ledger['meta']['feishu_base']} | 六期返修={ledger['meta']['feishu_tables']['第六期返修']} | 七期返修={ledger['meta']['feishu_tables']['第七期返修']}"),
        ("当前台账最后更新时间", ledger["meta"]["last_updated_at"]),
    ]
    for k, v in guide_rows:
        ws5.append([k, v])
        rn = ws5.max_row
        ws5.cell(row=rn, column=1).font = Font(bold=True, size=10)
        ws5.cell(row=rn, column=1).alignment = Alignment(vertical="top", wrap_text=True)
        ws5.cell(row=rn, column=2).alignment = Alignment(vertical="top", wrap_text=True)
        ws5.cell(row=rn, column=1).fill = blue_fill
    ws5.freeze_panes = "A2"

    atomic_save_workbook(wb, xlsx_path)


def rebuild_report_md(ledger: dict):
    records = ledger["records"]
    c_recs = [r for r in records if r["static"]["归属端"] == "C端"]
    b_recs = [r for r in records if r["static"]["归属端"] == "B端"]
    by_gidx = {r["global_idx"]: r for r in records}

    def bucket_stats(lst):
        cnt = Counter(action_bucket(r["static"]["最终处置与组合方案"]) for r in lst)
        return {
            "total": len(lst),
            "keep_ok": cnt["保留已过/FDE"],
            "keep_re": cnt["保留重出提质"],
            "p1": cnt["P1需组合"],
            "p0": cnt["P0必换"],
            "replace_sum": cnt["P1需组合"] + cnt["P0必换"],
        }

    s_all = bucket_stats(records)
    s_c6 = bucket_stats([r for r in c_recs if r["static"]["所属期次"] == "第六期返修"])
    s_c7 = bucket_stats([r for r in c_recs if r["static"]["所属期次"] == "第七期返修"])
    s_c = bucket_stats(c_recs)
    s_b6 = bucket_stats([r for r in b_recs if r["static"]["所属期次"] == "第六期返修"])
    s_b7 = bucket_stats([r for r in b_recs if r["static"]["所属期次"] == "第七期返修"])
    s_b = bucket_stats(b_recs)
    st = ledger["stats"]

    lines = [
        "# 六七期 C/B 端材料包强度逐包审定与组合替换清单",
        "",
        f"- **台账最后同步时间**：`{ledger['meta']['last_updated_at']}`（单一真源：`返修材料包执行台账.json`，请勿手工编辑本文，一律通过 `sync_repair_ledger.py --rebuild --verify` 刷新）",
        "- **Agent 执行手册**：接手执行请先完整阅读 [六七期返修换包与重出Agent交接执行手册.md](六七期返修换包与重出Agent交接执行手册.md)",
        "- **审读口径**：`25` 个并发 `research` 子 Agent 逐包通读全部 **`249`** 份材料包正文与逐文件 PDF 页数/扫描无字页诊断（`249 / 249` 全覆盖，`0` 缺失，`0` `package_id` 错配，`22` 组 SHA-256 碰撞零双留）。",
        "- **关联总表（均含 71 列 / 5 Sheet 及实时回写列）**：",
        "  - C 端（`84` 题）：[C端_六七期全量题目与材料包锁定核查表.xlsx](C端/C端_六七期全量题目与材料包锁定核查表.xlsx)（Sheet 4「待替换与需组合包明细」共 `39` 题；已按用户指令删除 C7 飞书标 X 无对应行 `global_idx=43`）",
        "  - B 端（`164` 题）：[B端_六七期全量题目与材料包锁定核查表.xlsx](B端/B端_六七期全量题目与材料包锁定核查表.xlsx)（Sheet 4「待替换与需组合包明细」共 `97` 题）",
        "",
        "## 零、实时执行进度看板（自动由台账生成）",
        "",
        "| 总题数 | 待处理 | 进行中（分级/组包/脱敏/重出） | 待核AI率申诉 | 已完成/已提交飞书 | 阻塞待拍板 |",
        "| ---: | ---: | ---: | ---: | ---: | ---: |",
        f"| **{st['total']}** | **{st['pending_count']}** | **{st['in_progress_count']}** | **{st['appeal_count']}** | **{st['done_count']}** | **{st['blocked_count']}** |",
        "",
        "## 一、全局审定总览（249 题按端别 × 期次 × 4 类处置方案）",
        "",
        "| 端别 / 期次 | 总题数 | 保留原包（已过/FDE） | 保留原包（按.51重出提质） | P1需组合（偏弱/补厚） | P0必换（空壳/脏卷/撞卷） | 待替换/需组合合计 | 占比 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for label, x in [
        ("C端 · 第六期返修", s_c6),
        ("C端 · 第七期返修", s_c7),
        ("**C端小计**", s_c),
        ("B端 · 第六期返修", s_b6),
        ("B端 · 第七期返修", s_b7),
        ("**B端小计**", s_b),
        ("**全局合计**", s_all),
    ]:
        pct = f"{x['replace_sum'] / x['total'] * 100:.1f}%"
        lines.append(f"| {label} | {x['total']} | {x['keep_ok']} | {x['keep_re']} | {x['p1']} | {x['p0']} | **{x['replace_sum']}** | {pct} |")

    lines.extend([
        "",
        "> **跨分片一致性纠偏记录（4 项，已消除全部 22 组 SHA-256 碰撞中的双留冲突）**：",
        "> 1. `[003]` C端六期 傅祥林 `AGJ6xpert3585`：原包偏弱(`L2`)但质检为「题目通过」，实操统一为 `保留原包（已通过/FDE）`；",
        "> 2. `[056]` C端七期 杨政 `AGJ7xpert6299`（`59、开业宝-贵州跃飞`）：原包达标(`L4`)但与已通过的 `[046]` 姜方林（`59-2`）同哈希撞卷，改列 `P0必换` 去重；",
        "> 3. `[020]` C端六期 杨政 `AGJ6xpert8461`：与满足 FDE 的 `[152]` 龙腾（`30行政诉讼`）同哈希撞卷且有效正文偏薄，升为 `P0必换`；",
        "> 4. `[022]` C端六期 杨政 `AGJ6xpert8463`：与更完整的 `[005]` 傅祥林（`追加被执行人与执行异议之诉-锦宜诉思迈尔`）共享 4 份核心原件且缺母公司转股原件，升为 `P0必换`。",
        "",
        "## 二、哪些题需要使用组合材料包（直接口径）",
        "",
        f"1. **A 类 · 明确需要用组合材料包补厚/替换 — `P1需组合`：`{s_all['p1']}` 题（C端 `{s_c['p1']}` + B端 `{s_b['p1']}`）**：单包偏弱/单阶段/临界（`L2–L3`），须用组合材料包补厚或替换。",
        f"2. **B 类 · 原包必须作废、需用全新组合材料包或 `L4/L5` 强单包替换 — `P0必换`：`{s_all['p0']}` 题（C端 `{s_c['p0']}` + B端 `{s_b['p0']}`）**：原包为空壳/脏卷/脱敏错乱/撞卷劣势侧，优先用新库 `L4/L5` 强单包替换，不足部分由组合材料包承接。",
        f"3. **无需换包 / 无需组合 — 合计 `{s_all['keep_ok'] + s_all['keep_re']}` 题**：`保留原包（按.51重出提质）` **`{s_all['keep_re']}` 题**（C端 `{s_c['keep_re']}` + B端 `{s_b['keep_re']}`）+ `保留原包（已通过/FDE）` **`{s_all['keep_ok']}` 题**（C端 `{s_c['keep_ok']}` + B端 `{s_b['keep_ok']}`）。",
        "",
        "### 2.1 审读中发现的站内同案源 / 拆卷关联簇（13 簇）",
        "",
        "| 关联簇 | 涉及 `global_idx` | 处置与组包建议 |",
        "| --- | --- | --- |",
    ])
    for cname, idxs, adv in CLUSTERS_SPEC:
        refs = []
        for i in idxs:
            if i not in by_gidx:
                refs.append(f"`[{i:03d}]`(已删除)")
                continue
            rec = by_gidx[i]
            b = action_bucket(rec["static"]["最终处置与组合方案"])
            refs.append(f"`[{i:03d}]`{rec['static']['归属端']}{rec['static']['出题人_真实姓名']}({b})")
        lines.append(f"| **{cname}** | {'、'.join(refs)} | {adv} |")

    lines.extend([
        "",
        "### 2.2 与新入库 `wx-20261222-b1`（`180` 份未脱敏基础包）的替换与组包供给测算",
        "",
        f"- 待替换/需组合总缺口：**`{s_all['replace_sum']}` 题**（`P0必换 {s_all['p0']}` + `P1需组合 {s_all['p1']}`；C 端 `{s_c['replace_sum']}` 题、B 端 `{s_b['replace_sum']}` 题）。",
        "- 当前已提取待分级基础包：`wx-20261222-b1` 共 **`180` 份**未脱敏基础包（`292` 个文件，`material_grade=null`）。",
        "- 供给策略：完成 `180` 份新基础包统一 `L1–L5` 分级后，强单包直出承接部分 `P0必换`，其余中弱基础包按 **2–3 合 1** 组装为高难 `library_bundles` 并整包脱敏承接 `P1需组合` 与剩余 `P0必换`；若总数低于 `137` 份，从 `/Users/jack/Desktop/材料` 剩余约 `242` 份补提 `wx-20261222-b2`。",
        "",
        "## 三、按出题人待替换与需组合配额汇总",
        "",
    ])

    for idx_s, (side_title, srows) in enumerate([("C 端（85 题）", c_recs), ("B 端（164 题）", b_recs)], 1):
        lines.extend([
            f"### 3.{idx_s} {side_title}",
            "",
            "| 所属期次 | 出题人 | 总题数 | 保留已过/FDE | 保留重出提质 | P1需组合 | P0必换 | 待换/组合合计 | 待处理 | 进行中 | 已完成/已提交 | 阻塞 |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ])
        grp = defaultdict(list)
        for r in srows:
            grp[(r["static"]["所属期次"], r["static"]["出题人_真实姓名"])].append(r)
        for (ph, nm), lst in sorted(grp.items(), key=lambda kv: (0 if "第六期" in kv[0][0] else 1, kv[0][1])):
            bs = bucket_stats(lst)
            pend = sum(1 for x in lst if x["exec_status"] == "待处理")
            prog = sum(1 for x in lst if x["exec_status"] in IN_PROGRESS_STATUSES or x["exec_status"] == "待核AI率申诉")
            done = sum(1 for x in lst if x["exec_status"] in DONE_STATUSES)
            blk = sum(1 for x in lst if x["exec_status"] in BLOCKED_STATUSES)
            lines.append(
                f"| {ph} | {nm} | {bs['total']} | {bs['keep_ok']} | {bs['keep_re']} | {bs['p1']} | {bs['p0']} | **{bs['replace_sum']}** | {pend} | {prog} | {done} | {blk} |"
            )
        lines.append("")

    def render_detail(sec_num, title, srows):
        sub = [r for r in srows if action_bucket(r["static"]["最终处置与组合方案"]) in ("P0必换", "P1需组合")]
        sub.sort(
            key=lambda r: (
                0 if action_bucket(r["static"]["最终处置与组合方案"]) == "P0必换" else 1,
                0 if "第六期" in r["static"]["所属期次"] else 1,
                r["static"]["出题人_真实姓名"],
                int(r["static"]["材料强度评分(1-10)"]) if str(r["static"]["材料强度评分(1-10)"]).isdigit() else 99,
                r["static"]["平台题目ID"] or "z",
            )
        )
        p0_n = sum(1 for r in sub if action_bucket(r["static"]["最终处置与组合方案"]) == "P0必换")
        p1_n = sum(1 for r in sub if action_bucket(r["static"]["最终处置与组合方案"]) == "P1需组合")
        lines.extend([
            f"## {sec_num}、{title}（共 `{len(sub)}` 题：`{p0_n}` P0必换 + `{p1_n}` P1需组合）",
            "",
            "| 全局序 | 执行状态 | 处置类型 | 组合建议 | 期次 | 出题人 | 平台题目ID | 材料包名称 | 原package_id | 页数(无字图) | 等级/分 | 撞包 | 新包/组合包ID | 新workflow_id | 审读核心依据 |",
            "| ---: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ])
        for r in sub:
            s = r["static"]
            ctype = action_bucket(s["最终处置与组合方案"])
            coll = "⚠️撞卷" if str(s["底层文件SHA256撞包核查"]).startswith("⚠️") else "独立"
            reason = esc_md(s["逐包审读详细依据与风险点"])
            if len(reason) > 100:
                reason = reason[:97] + "..."
            ns = f"`{r['exec_new_source_id']}`" if r["exec_new_source_id"] else "-"
            nw = f"`{r['exec_new_workflow_id']}`" if r["exec_new_workflow_id"] else "-"
            lines.append(
                f"| `{r['global_idx']:03d}` | {r['exec_status']} | **{ctype}** | {short_advice(s['是否需用组合材料包'])} | {s['所属期次']} | {esc_md(s['出题人_真实姓名'])} | {esc_md(s['平台题目ID']) or '-'} | {esc_md(s['材料包名称'])} | `{s['材料包ID(package_id)']}` | {s['真实PDF总页数']}({s['扫描无字图页数']}) | {s['逐包审读等级(L1-L5)']}/{s['材料强度评分(1-10)']} | {coll} | {ns} | {nw} | {reason} |"
            )
        lines.append("")

    render_detail("四", "C 端全量待替换与需组合明细表", c_recs)
    render_detail("五", "B 端全量待替换与需组合明细表", b_recs)
    atomic_write_text(REPORT_MD, "\n".join(lines) + "\n")
    print(f"Rebuilt {REPORT_MD} ({len(lines)} lines)")


def verify_all(ledger: dict):
    validate_ledger(ledger)
    checks = [
        ("C端", C_XLSX, C_CSV, 84, 39),
        ("B端", B_XLSX, B_CSV, 164, 97),
    ]
    for side, xp, cp, exp_s1, exp_s4 in checks:
        wb = openpyxl.load_workbook(xp, data_only=True)
        exp_sheets = [f"{side}全量题目材料包", "按出题人汇总", "复查冲突与异常明细", "待替换与需组合包明细", "Agent执行与实时更新规范"]
        assert wb.sheetnames == exp_sheets, f"{side} sheets mismatch: {wb.sheetnames}"
        ws1 = wb[exp_sheets[0]]
        ws2 = wb["按出题人汇总"]
        ws4 = wb["待替换与需组合包明细"]
        assert ws1.max_row - 1 == exp_s1 and ws1.max_column == 71, f"{side} S1 shape {(ws1.max_row-1, ws1.max_column)}"
        assert ws2.max_column == 19, f"{side} S2 cols {ws2.max_column}"
        assert ws4.max_row - 1 == exp_s4 and ws4.max_column == 28, f"{side} S4 shape {(ws4.max_row-1, ws4.max_column)}"
        # Zero blanks in cols 55..66 (review static + exec_status + exec_target_mode)
        blanks = 0
        for r in range(2, ws1.max_row + 1):
            for c in range(55, 67):
                v = ws1.cell(row=r, column=c).value
                if v is None or str(v).strip() == "":
                    blanks += 1
        assert blanks == 0, f"{side} has {blanks} blanks in cols 55..66"
        # Sheet 2 sums
        sum_p0 = sum(ws2.cell(row=r, column=10).value or 0 for r in range(2, ws2.max_row + 1))
        sum_p1 = sum(ws2.cell(row=r, column=11).value or 0 for r in range(2, ws2.max_row + 1))
        sum_re = sum(ws2.cell(row=r, column=13).value or 0 for r in range(2, ws2.max_row + 1))
        sum_ok = sum(ws2.cell(row=r, column=14).value or 0 for r in range(2, ws2.max_row + 1))
        sum_st = sum(
            (ws2.cell(row=r, column=c).value or 0)
            for r in range(2, ws2.max_row + 1)
            for c in (15, 16, 17, 18)
        )
        assert sum_p0 + sum_p1 == exp_s4
        assert sum_p0 + sum_p1 + sum_re + sum_ok == exp_s1
        assert sum_st == exp_s1, f"{side} S2 status sum {sum_st} != {exp_s1}"
        # CSV check
        with open(cp, encoding="utf-8-sig") as f:
            reader = csv.DictReader(f)
            crows = list(reader)
            assert len(crows) == exp_s1 and len(reader.fieldnames) == 71
        print(f"[VERIFY OK] {side}: S1={exp_s1}x71, S2={ws2.max_row-1}x19, S4={exp_s4}x28, S5=ok, blanks=0, csv={len(crows)}x71")

    md_txt = open(REPORT_MD, encoding="utf-8").read()
    sec4 = md_txt.split("## 四、")[1].split("## 五、")[0]
    sec5 = md_txt.split("## 五、")[1]
    c_md = sum(1 for ln in sec4.splitlines() if ln.startswith("| `"))
    b_md = sum(1 for ln in sec5.splitlines() if ln.startswith("| `"))
    assert c_md == 39 and b_md == 97, f"MD detail counts mismatch: C={c_md}, B={b_md}"
    print(f"[VERIFY OK] MD report: C={c_md}, B={b_md}, updated_at={ledger['meta']['last_updated_at']}")


def main():
    ap = argparse.ArgumentParser(description="维护并实时同步六/七期返修 249 题材料包执行台账与表格文档")
    ap.add_argument("--init-from-existing", action="store_true")
    ap.add_argument("--scratch-dir", default=DEFAULT_SCRATCH)
    ap.add_argument("--update-json")
    ap.add_argument("--global-idx", type=int)
    ap.add_argument("--workflow-id")
    ap.add_argument("--package-id")
    ap.add_argument("--status")
    ap.add_argument("--target-mode")
    ap.add_argument("--new-source-id")
    ap.add_argument("--new-source-name")
    ap.add_argument("--new-workflow-id")
    ap.add_argument("--updated-by")
    ap.add_argument("--note")
    ap.add_argument("--allow-override-passed", action="store_true")
    ap.add_argument("--rebuild", action="store_true")
    ap.add_argument("--verify", action="store_true")
    args = ap.parse_args()

    if args.init_from_existing:
        ledger = init_from_existing(args.scratch_dir)
    else:
        if not os.path.exists(LEDGER_PATH):
            sys.exit(f"台账不存在: {LEDGER_PATH}，请先运行 --init-from-existing")
        ledger = json.load(open(LEDGER_PATH, encoding="utf-8"))

    updates = []
    if args.update_json:
        raw = json.load(open(args.update_json, encoding="utf-8"))
        if isinstance(raw, list):
            updates.extend(raw)
        elif isinstance(raw, dict) and isinstance(raw.get("updates"), list):
            updates.extend(raw["updates"])
        else:
            sys.exit("--update-json 文件必须是 JSON 数组或 {\"updates\": [...]} 对象")

    if any(x is not None for x in (args.global_idx, args.workflow_id, args.package_id)):
        single = {}
        if args.global_idx is not None:
            single["global_idx"] = args.global_idx
        if args.workflow_id:
            single["workflow_id"] = args.workflow_id
        if args.package_id:
            single["package_id"] = args.package_id
        for flag, key in [
            ("status", "exec_status"),
            ("target_mode", "exec_target_mode"),
            ("new_source_id", "exec_new_source_id"),
            ("new_source_name", "exec_new_source_name"),
            ("new_workflow_id", "exec_new_workflow_id"),
            ("updated_by", "exec_updated_by"),
            ("note", "exec_evidence_note"),
        ]:
            val = getattr(args, flag)
            if val is not None:
                single[key] = val
        updates.append(single)

    if updates:
        apply_updates(ledger, updates, args.allow_override_passed)

    if args.rebuild:
        write_side_workbook("C端", ledger, C_CSV, C_XLSX)
        write_side_workbook("B端", ledger, B_CSV, B_XLSX)
        rebuild_report_md(ledger)
        print("Rebuilt C/B Excel(5 Sheets), CSV(71 cols), and replacement report MD.")

    if args.verify:
        verify_all(ledger)


if __name__ == "__main__":
    main()
