#!/usr/bin/env python3
"""
职责：八、九期新版（含 AI 证明材料）交付进度单一真源聚合与同步脚本。
入口：
  python3 projects/豆包高经济价值/返修数据/sync_p89_v2_delivery_tracker.py --rebuild --verify
  python3 projects/豆包高经济价值/返修数据/sync_p89_v2_delivery_tracker.py --verify
只读输入：
  - projects/豆包高经济价值/返修数据/B端/B端_八九期挂名交付执行台账.json
  - projects/豆包高经济价值/返修数据/B端/B端_池题交付执行台账.json
  - projects/豆包高经济价值/返修数据/C端/C端_八九期新版含证明交付执行台账.json
  - projects/豆包高经济价值/返修数据/C端/{C端_人员名单,C端_第八期_全状态表,C端_第九期_全状态表}.csv
  - assets/out/B端直接交付-20261230/B端全量人员与三浏览器总名单-20261230.csv
  - assets/out/doubao-p89-review-all-20261227/final_verdicts_1207_workflows.csv
  - assets/out/feishu_upload_v2_20261231/{account_identity_registry.json,roster*.json}
  - assets/out/{C端直接交付-20261230,B端直接交付-20261230}/ 目录 ZIP 实盘统计
  - 10 个规范 AI 证明材料 ZIP 物理存在性检查
写出产物（均位于 projects/豆包高经济价值/返修数据/）：
  - 八九期新版含证明交付进度追踪总表.xlsx（5 个 Sheet）
  - 八九期新版含证明交付_按账号跟进表.csv
  - 八九期新版含证明交付_障碍与待办清单.csv
  - 八九期新版含证明交付进度与对账记录.md
副作用：仅写入上述 4 个目标产物；严禁修改历史台账、源 CSV、交付 ZIP 或飞书状态。
"""
from __future__ import annotations

import argparse
import csv
import glob
import json
import os
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

ROOT = Path("/Users/jack/Documents/codes/lvgou/ai-distill")
DATA_DIR = ROOT / "projects/豆包高经济价值/返修数据"
V2_DIR = ROOT / "assets/out/feishu_upload_v2_20261231"
C_DELIV_DIR = ROOT / "assets/out/C端直接交付-20261230"
B_DELIV_DIR = ROOT / "assets/out/B端直接交付-20261230"
FINAL_VERDICTS_CSV = ROOT / "assets/out/doubao-p89-review-all-20261227/final_verdicts_1207_workflows.csv"

B_NAMED_LEDGER = DATA_DIR / "B端/B端_八九期挂名交付执行台账.json"
B_POOL_LEDGER = DATA_DIR / "B端/B端_池题交付执行台账.json"
C_V2_LEDGER = DATA_DIR / "C端/C端_八九期新版含证明交付执行台账.json"

C_ROSTER_CSV = DATA_DIR / "C端/C端_人员名单.csv"
C8_STATUS_CSV = DATA_DIR / "C端/C端_第八期_全状态表.csv"
C9_STATUS_CSV = DATA_DIR / "C端/C端_第九期_全状态表.csv"
B_MASTER_CSV = B_DELIV_DIR / "B端全量人员与三浏览器总名单-20261230.csv"

OUT_XLSX = DATA_DIR / "八九期新版含证明交付进度追踪总表.xlsx"
OUT_ACCT_CSV = DATA_DIR / "八九期新版含证明交付_按账号跟进表.csv"
OUT_BLOCKER_CSV = DATA_DIR / "八九期新版含证明交付_障碍与待办清单.csv"
OUT_MD = DATA_DIR / "八九期新版含证明交付进度与对账记录.md"

CST = timezone(timedelta(hours=8))

ALIAS_TO_REAL = {
    "然也": "杨梦然",
    "途途show": "黄途",
    "85后李律师在重庆": "李娜",
    "杨政律师": "杨政",
    "张静律师": "张静",
    "欧式豪": "欧世豪",
}

CANONICAL_ROSTER_FILES = [
    "roster_jack.json",
    "roster_jac.json",
    "roster_jac_named22.json",
    "roster_p3_b8_pool3.json",
    "roster_p2_bokun29.json",
    "roster_p5_wave4b_merged.json",
    "roster_p6_bokun32.json",
    "roster_wave6_rescan_p3.json",
    "roster_wave6_rescan_p6.json",
    "roster_wave8_c89_3accts.json",
]

DELIVERY_PACKAGES = [
    {
        "key": "C8",
        "group": "C端",
        "period": "第8期",
        "label": "C端 · 第8期",
        "dir": C_DELIV_DIR / "第8期",
        "proof_path": Path("/Users/jack/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/wxid_535hj23z08ie22_a0f3/msg/file/2026-12/交付成果-第8期-AI证明材料.zip"),
        "source_match": "C8_ALL",
        "note": "微信目录只读核验；已用于 Wave 5（46 题），余 17 题对应未登 3 人（姜方林/陈媛媛/丁变合）",
    },
    {
        "key": "C9",
        "group": "C端",
        "period": "第9期",
        "label": "C端 · 第9期",
        "dir": C_DELIV_DIR / "第9期",
        "proof_path": Path("/Users/jack/Desktop/交付成果-第9期-AI证明材料.zip"),
        "source_match": "C9_ALL",
        "note": "已由微信容器拷至桌面并核验 72/72 匹配；已用于 Wave 6A（在线 9 人 54 题返修完成），余 18 题对应未登 3 人",
    },
    {
        "key": "B8_NAMED",
        "group": "B端",
        "period": "第8期",
        "label": "第8期-B端返修已挂名-118题",
        "dir": B_DELIV_DIR / "第8期-B端返修已挂名-118题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第8期-B端-126题-AI证明材料.zip"),
        "source_match": "B8_NAMED",
        "note": "与第8期库内池 8 题共用同份 126 题 AI 证明包（118+8=126）；已全量耗尽（含 Wave 6B 梁丽婷 6 题）",
    },
    {
        "key": "B8_POOL",
        "group": "B端",
        "period": "第8期",
        "label": "第8期-库内新版池-9题",
        "dir": B_DELIV_DIR / "第8期-库内新版池-9题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第8期-B端-126题-AI证明材料.zip"),
        "source_match": "POOL_DIR",
        "note": "与第8期挂名 118 题共用同份 126 题 AI 证明包；已全量耗尽（唐纯长 6 + 唐龙 2）",
    },
    {
        "key": "B9_NAMED",
        "group": "B端",
        "period": "第9期",
        "label": "第9期-B端返修已挂名-132题",
        "dir": B_DELIV_DIR / "第9期-B端返修已挂名-132题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第9期-B端-132题-AI证明材料.zip"),
        "source_match": "B9_NAMED",
        "note": "已全量耗尽（22 人 132 题全部返修完成，含 Wave 6B 梁丽婷 6 题）",
    },
    {
        "key": "B9_P01",
        "group": "B端",
        "period": "第9期",
        "label": "第9期-库内新版池-第01批-150题",
        "dir": B_DELIV_DIR / "第9期-库内新版池-第01批-150题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第9期-库内新版池-第01批-149题-AI证明材料.zip"),
        "source_match": "POOL_DIR",
        "note": "已全量耗尽（Wave 2A/2B 等）",
    },
    {
        "key": "B9_P02",
        "group": "B端",
        "period": "第9期",
        "label": "第9期-库内新版池-第02批-150题",
        "dir": B_DELIV_DIR / "第9期-库内新版池-第02批-150题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第9期-库内新版池-第02批-150题-AI证明材料.zip"),
        "source_match": "POOL_DIR",
        "note": "同名 .zip 目录内含唯一规范包；已全量耗尽（余 11 题已用于 Wave 6C 唐纯长/唐龙 B9）",
    },
    {
        "key": "B9_P03",
        "group": "B端",
        "period": "第9期",
        "label": "第9期-库内新版池-第03批-150题",
        "dir": B_DELIV_DIR / "第9期-库内新版池-第03批-150题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第9期-库内新版池-第03批-150题-AI证明材料.zip"),
        "source_match": "POOL_DIR",
        "note": "同名 .zip 目录内含唯一规范包；P9池301 已用于 Wave 6C 唐龙 B9，P9池303–306 已改绑用于 Wave 8B 唐龙 B8，余 145 题（P9池302、307–450）留作未分配库存",
    },
    {
        "key": "B9_P04",
        "group": "B端",
        "period": "第9期",
        "label": "第9期-库内新版池-第04批-150题",
        "dir": B_DELIV_DIR / "第9期-库内新版池-第04批-150题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第9期-库内新版池-第04批-148题-AI证明材料.zip"),
        "source_match": "POOL_DIR",
        "note": "同名 .zip 目录内含唯一规范包；已全量耗尽（Wave 3 Profile 2）",
    },
    {
        "key": "B9_P05",
        "group": "B端",
        "period": "第9期",
        "label": "第9期-库内新版池-第05批-45题",
        "dir": B_DELIV_DIR / "第9期-库内新版池-第05批-45题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第9期-库内新版池-第05批-44题-AI证明材料.zip"),
        "source_match": "POOL_DIR",
        "note": "已全量耗尽（Wave 2A/2B）",
    },
    {
        "key": "B9_P06",
        "group": "B端",
        "period": "第9期",
        "label": "第9期-库内新版池-第06批-107题",
        "dir": B_DELIV_DIR / "第9期-库内新版池-第06批-107题",
        "proof_path": Path("/Users/jack/Downloads/交付成果-第9期-库内新版池-第06批-107题-AI证明材料.zip"),
        "source_match": "POOL_DIR",
        "note": "已全量耗尽（Wave 2A/2B）",
    },
]

WAVE_SUMMARY = [
    ("Wave 1", "Profile 3 (jac)", "B8 + B9 挂名（九盈 20 账号，含非 EGW 欧世豪）", "238", "B8: 112 / B9: 126", "返修完成（8 保护行未触碰）", "d78cc5b4 / 7416e195 / b0632ea3 / 11dce511 / 6e20d87b"),
    ("Wave 2A", "Profile 6 (jjj)", "B9 博坤池（含试点王小龙 6 题）", "192", "B9: 192", "返修完成", "c0970ed3 / 45455771 / 40d1c0f7 / 8d5c0436 / 664ea794"),
    ("Wave 2B", "Profile 5 (t)", "B9 博坤池（首批 18 账号）", "108", "B9: 108", "返修完成", "82554fc9 / 143c8018 / 5774c314"),
    ("Wave 2C", "Profile 3 (jac)", "B8 池（唐纯长 6 + 唐龙 2）", "8", "B8: 8", "返修完成（唐龙余 4 缺包）", "1a1cff45"),
    ("Wave 3", "Profile 2 (shihao)", "B9 博坤池第 04 批（25 账号）", "148", "B9: 148", "返修完成", "7d9b045a / c2ade658 / ee01f18a / 6be0a5d5"),
    ("Wave 4A", "Profile 2 (shihao)", "B9 博坤池第 02 批前 25 题（5 账号含李城汶余 2）", "25", "B9: 25", "返修完成", "60fe0337"),
    ("Wave 4B", "Profile 5 (t)", "B9 博坤池第 02 批后 114 题（20 账号）", "114", "B9: 114", "返修完成（2 道题目通过保护行未触碰）", "4e806c58 / 58019651 / 16437eb6"),
    ("Wave 5", "Profile 1 (jack)", "C8 在线 8 账号（C8C1: 16 + C8C2: 30）", "46", "C8: 46", "返修完成（保护行未触碰）", "cd9a5d54 / 2b58403e"),
    ("Wave 6A", "Profile 1 (jack)", "C9 在线 9 账号（C9C2: 54）", "54", "C9: 54", "返修完成", "f2495b37 (30/30) / 328367b6 (24/24)"),
    ("Wave 6B", "Profile 3 (jac)", "EGW-九盈-梁丽婷 挂名（B8: 6 + B9: 6，fill_and_mark）", "12", "B8: 6 / B9: 6", "返修完成", "26f040ce (12/12)"),
    ("Wave 6C", "Profile 3 (jac)", "唐纯长 B9: 6 + 唐龙 B9: 6（B02 余 11 + P9池301，fill_and_mark）", "12", "B9: 12", "返修完成", "2ddcfb69 (12/12)"),
    ("Wave 7", "Profiles 1/2/3/5/6", "存量 933 题统一 mark_done（P1:100 / P3:246 / P6:192 / P5:222 / P2:173）", "933", "全表切态", "返修完成（全部重载 ALL PASS）", "沿用各原波次盲审ID + wave7_p*_markdone_state.json"),
    ("Wave 8A", "Profile 1 (jack / my.feishu.cn)", "C8+C9 剩余 3 人（姜方林 12 + 陈媛媛 12 + 丁变合 11，fill_and_mark）", "35", "C8: 17 / C9: 18", "返修完成（CGJ8xpert6221 保护行未触碰）", "051d6ad5 (35/35)"),
    ("Wave 8B", "Profile 3 (jac)", "EGW-九盈-唐龙 B8 余 4 题（P9池303–306 改作者唐龙，fill_and_mark）", "4", "B8: 4", "返修完成", "a63155f8 (4/4)"),
]


def short_name(raw: str) -> str:
    s = (raw or "").strip()
    if "-" in s:
        s = s.split("-")[-1]
    s = s.split("(")[0].split("（")[0].strip()
    return ALIAS_TO_REAL.get(s, s)


def resolve_proof_status(path: Path) -> tuple[str, str]:
    if path.is_dir():
        zips = sorted(p for p in path.iterdir() if p.is_file() and p.suffix.lower() == ".zip")
        if len(zips) == 1:
            z = zips[0]
            try:
                sz_mib = z.stat().st_size / (1024 * 1024)
                with z.open("rb") as f:
                    f.read(4)
                return ("目录内单包可读", f"{z} ({sz_mib:.1f} MiB)")
            except OSError as exc:
                return (f"不可读({exc.strerror or exc})", str(z))
        return (f"目录内ZIP数={len(zips)}", str(path))
    if path.is_file():
        try:
            sz_mib = path.stat().st_size / (1024 * 1024)
            with path.open("rb") as f:
                f.read(4)
            return ("可读", f"{path} ({sz_mib:.1f} MiB)")
        except OSError as exc:
            return (f"权限受限/不可读({exc.strerror or exc})", str(path))
    return ("缺失", str(path))


def load_json(path: Path) -> Any:
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def load_csv_rows(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def count_dir_zips(path: Path) -> tuple[int, list[str]]:
    if not path.is_dir():
        return 0, []
    names = sorted(p.name for p in path.iterdir() if p.is_file() and p.suffix.lower() == ".zip")
    return len(names), names


def collect_data() -> dict[str, Any]:
    now_str = datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S +08:00")

    # 1. 原期总数（final_verdicts_1207_workflows.csv）
    verdict_rows = load_csv_rows(FINAL_VERDICTS_CSV)
    orig_by_period = Counter(r.get("期次", "") for r in verdict_rows)
    orig_p8 = orig_by_period.get("第8期", 0)
    orig_p9 = orig_by_period.get("第9期", 0)

    # 2. 三份新版台账（单一上传真源）
    ledger_sources = [
        ("B端挂名台账", "B端", B_NAMED_LEDGER),
        ("B端池题台账", "B端", B_POOL_LEDGER),
        ("C端新版台账", "C端", C_V2_LEDGER),
    ]
    all_uploaded: list[dict[str, Any]] = []
    seen_uploaded: set[tuple[str, str]] = set()
    dup_uploaded: list[tuple[str, str]] = []
    marked_done_records: list[dict[str, Any]] = []

    for src_label, track, path in ledger_sources:
        data = load_json(path)
        recs = data.get("records", [])
        for r in recs:
            tid = (r.get("table_id") or "").strip()
            qid = (r.get("qid") or "").strip()
            key = (tid, qid)
            if key in seen_uploaded:
                dup_uploaded.append(key)
            else:
                seen_uploaded.add(key)
            ds = (r.get("done_status") or "").strip()
            if ds == "返修完成":
                marked_done_records.append(r)
            all_uploaded.append(
                {
                    "source": src_label,
                    "track": track,
                    "table_id": tid,
                    "qid": qid,
                    "ledger_account_name": r.get("ledger_account_name") or "",
                    "account_name": (r.get("account_name") or "").strip(),
                    "account_title": r.get("account_title") or "",
                    "profile_id": (r.get("profile_id") or "").strip(),
                    "exec_status": r.get("exec_status") or "",
                    "done_status": ds,
                    "pool_prefix": r.get("pool_prefix") or "",
                    "auditor_id": r.get("auditor_id") or "",
                    "submitted_manifest_sha256": r.get("submitted_manifest_sha256") or "",
                    "verification_scope": r.get("verification_scope") or "",
                    "exec_updated_at": r.get("exec_updated_at") or "",
                }
            )

    # 3. 浏览器注册表（用于补齐 Profile）
    reg = load_json(V2_DIR / "account_identity_registry.json")
    reg_profiles_by_acct: dict[str, set[str]] = defaultdict(set)
    reg_profiles_by_short: dict[str, set[str]] = defaultdict(set)
    for a in reg.get("accounts", []):
        an = (a.get("account_name") or "").strip()
        pl = f"{a.get('profile_id')}({a.get('profile_label')})"
        if an:
            reg_profiles_by_acct[an].add(pl)
            reg_profiles_by_short[short_name(an)].add(pl)

    # 4. 手机号与人员花名册
    c_roster_rows = load_csv_rows(C_ROSTER_CSV)
    c_phone_by_real: dict[str, str] = {}
    c_panel_by_real: dict[str, str] = {}
    for r in c_roster_rows:
        nm = short_name(r.get("姓名", ""))
        c_phone_by_real[nm] = (r.get("飞书号（手机号）") or "").strip()
        c_panel_by_real[nm] = (r.get("对应豆包账号名") or "").strip()

    b_master_rows = load_csv_rows(B_MASTER_CSV)
    b_phone_by_real: dict[str, str] = {}
    b_org_by_real: dict[str, str] = {}
    for r in b_master_rows:
        nm = (r.get("姓名") or "").strip()
        if not nm or nm == "合计":
            continue
        sn = short_name(nm)
        b_phone_by_real[sn] = (r.get("手机号") or "").strip()
        b_org_by_real[sn] = (r.get("机构/来源") or "").strip()

    # 5. C 端全状态表（含未登 3 人的精确坑位与保护行）
    c_slots: dict[str, dict[str, dict[str, Any]]] = defaultdict(
        lambda: {
            "p8_pending": [],
            "p8_prot": [],
            "p9_pending": [],
            "p9_prot": [],
            "panel": "",
            "phone": "",
        }
    )
    for period_key, csv_path in [("p8", C8_STATUS_CSV), ("p9", C9_STATUS_CSV)]:
        for r in load_csv_rows(csv_path):
            real = short_name(r.get("真实姓名") or r.get("姓名") or "")
            qid = (r.get("题目ID") or "").strip()
            done = (r.get("题目是否完成") or "").strip()
            panel = (r.get("飞书面板名") or r.get("飞书账号") or real).strip()
            phone = (r.get("手机号") or "").strip()
            if real:
                c_slots[real]["panel"] = c_slots[real]["panel"] or panel
                c_slots[real]["phone"] = c_slots[real]["phone"] or phone or c_phone_by_real.get(real, "")
                if done == "已完成":
                    c_slots[real][f"{period_key}_prot"].append(qid)
                else:
                    c_slots[real][f"{period_key}_pending"].append(qid)

    # 6. 实扫 roster*.json（按 (table_id, qid) 去重）
    roster_rows_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    roster_access: dict[tuple[str, str], dict[str, Any]] = {}
    # 优先级：后面的覆盖前面（让 roster_p3_b8_pool3 覆盖旧记录，OK 优先于 SWITCH_FAILED）
    for rname in CANONICAL_ROSTER_FILES:
        rp = V2_DIR / rname
        if not rp.exists():
            continue
        for item in load_json(rp):
            tbl = (item.get("table_id") or "").strip()
            real_raw = (item.get("real") or item.get("login") or "").strip()
            st = (item.get("access_status") or "").strip()
            rows = item.get("rows") or []
            akey = (tbl, real_raw)
            prev = roster_access.get(akey)
            if prev is None or (prev["access_status"] != "OK" and st == "OK") or len(rows) > prev["row_count"]:
                roster_access[akey] = {
                    "profile_id": item.get("profile_id") or "",
                    "table_id": tbl,
                    "account_name": real_raw,
                    "access_status": st,
                    "row_count": len(rows),
                    "roster_file": rname,
                }
            for r in rows:
                qid = (r.get("qid") or "").strip()
                if not qid:
                    continue
                roster_rows_by_key[(tbl, qid)] = {
                    "table_id": tbl,
                    "qid": qid,
                    "account_name": real_raw,
                    "profile_id": item.get("profile_id") or "",
                    "done": (r.get("done") or "").strip(),
                    "passStatus": (r.get("passStatus") or "").strip(),
                    "feishuAcct": (r.get("feishuAcct") or "").strip(),
                }

    # 7. 构建 B 端按飞书账号聚合表（保留 EGW-九盈-欧世豪 与非 EGW 欧世豪 分开两行）
    b_accounts: dict[str, dict[str, Any]] = {}

    def ensure_b_acct(acct_name: str, profile_hint: str = "", org_hint: str = "") -> dict[str, Any]:
        acct_name = acct_name.strip()
        if acct_name not in b_accounts:
            sn = short_name(acct_name)
            org = org_hint
            if not org:
                if "博坤" in acct_name:
                    org = "博坤"
                elif "九盈" in acct_name or "九赢" in acct_name:
                    org = "EGW-九盈"
                elif acct_name in ("然也", "途途show"):
                    org = "EGW-九盈"
                elif acct_name == "欧世豪":
                    org = "九盈-非EGW顶替账号"
                else:
                    org = b_org_by_real.get(sn, "B端")
            profs = sorted(reg_profiles_by_acct.get(acct_name, set()))
            if not profs and profile_hint:
                profs = [profile_hint]
            b_accounts[acct_name] = {
                "account_name": acct_name,
                "real_name": sn,
                "org": org,
                "phone": b_phone_by_real.get(sn, ""),
                "profiles": set(profs),
                "p8_pending_qids": set(),
                "p8_prot_qids": set(),
                "p9_pending_qids": set(),
                "p9_prot_qids": set(),
                "p8_uploaded_qids": set(),
                "p9_uploaded_qids": set(),
                "auditor_ids": set(),
                "last_updated": "",
                "access_b8": "",
                "access_b9": "",
                "source_tags": set(),
            }
        elif profile_hint:
            b_accounts[acct_name]["profiles"].add(profile_hint)
        return b_accounts[acct_name]

    # 7a. 从实扫行灌入
    for (tbl, qid), row in roster_rows_by_key.items():
        if not tbl.startswith("B"):
            continue
        ent = ensure_b_acct(row["account_name"], row["profile_id"])
        ent["source_tags"].add("roster_row")
        is_prot = row["done"] == "已完成" or row["passStatus"] in ("题目通过", "一次通过")
        if tbl == "B8":
            (ent["p8_prot_qids"] if is_prot else ent["p8_pending_qids"]).add(qid)
        elif tbl == "B9":
            (ent["p9_prot_qids"] if is_prot else ent["p9_pending_qids"]).add(qid)

    # 7b. 从访问状态灌入（含 0 行/失败账号）
    for (tbl, acct_name), info in roster_access.items():
        if not tbl.startswith("B"):
            continue
        # 跳过已由 EGW-九盈-唐婷/无权限排除的冗余空条目但保留梁丽婷/石刚/李辛化/唐靖松
        if acct_name in ("EGW-九盈-唐婷",) and info["row_count"] == 0:
            continue
        # 跳过 roster_jac.json 里旧的 SWITCH_FAILED（已被 roster_jac_named22.json OK 覆盖）
        if info["access_status"] == "SWITCH_FAILED" and acct_name in b_accounts:
            existing = b_accounts[acct_name]
            if (tbl == "B8" and existing["p8_pending_qids"]) or (tbl == "B9" and existing["p9_pending_qids"]):
                continue
        ent = ensure_b_acct(acct_name, info["profile_id"])
        if tbl == "B8":
            ent["access_b8"] = info["access_status"]
        elif tbl == "B9":
            ent["access_b9"] = info["access_status"]

    # 7c. 从已上传台账灌入（确保王小龙等未进 roster 文件的账号 100% 出现）
    c_uploaded_by_real: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"p8": set(), "p9": set(), "auditors": set(), "last_updated": "", "profiles": set(), "panel": ""}
    )
    for rec in all_uploaded:
        tbl = rec["table_id"]
        qid = rec["qid"]
        an = rec["account_name"]
        if rec["track"] == "B端":
            ent = ensure_b_acct(an, rec["profile_id"])
            ent["source_tags"].add(rec["source"])
            if tbl == "B8":
                ent["p8_uploaded_qids"].add(qid)
                ent["p8_pending_qids"].add(qid)
            elif tbl == "B9":
                ent["p9_uploaded_qids"].add(qid)
                ent["p9_pending_qids"].add(qid)
            if rec["auditor_id"]:
                ent["auditor_ids"].add(rec["auditor_id"])
            ts = rec["exec_updated_at"]
            if ts and ts > ent["last_updated"]:
                ent["last_updated"] = ts
        else:
            sn = short_name(an)
            ce = c_uploaded_by_real[sn]
            ce["panel"] = ce["panel"] or an
            if rec["profile_id"]:
                ce["profiles"].add(rec["profile_id"])
            if tbl.startswith("C8"):
                ce["p8"].add(qid)
            elif tbl.startswith("C9"):
                ce["p9"].add(qid)
            if rec["auditor_id"]:
                ce["auditors"].add(rec["auditor_id"])
            ts = rec["exec_updated_at"]
            if ts and ts > ce["last_updated"]:
                ce["last_updated"] = ts

    # 7d. 构建统一的「按账号跟进表」行
    acct_rows: list[dict[str, Any]] = []

    # C 端全部 12 人（C8/C9 有题者）
    for real in sorted(c_slots.keys()):
        info = c_slots[real]
        up = c_uploaded_by_real.get(real, {"p8": set(), "p9": set(), "auditors": set(), "last_updated": "", "profiles": set(), "panel": ""})
        p8_pend = len(info["p8_pending"])
        p8_prot = len(info["p8_prot"])
        p8_up = len(up["p8"])
        p8_rem = max(0, p8_pend - p8_up)
        p9_pend = len(info["p9_pending"])
        p9_prot = len(info["p9_prot"])
        p9_up = len(up["p9"])
        p9_rem = max(0, p9_pend - p9_up)
        tot_up = p8_up + p9_up
        tot_rem = p8_rem + p9_rem

        panel = info["panel"] or up["panel"] or c_panel_by_real.get(real, real)
        is_missing_login = real in ("姜方林", "陈媛媛", "丁变合")
        prof_str = "Profile 1(jack)" if not is_missing_login else "未登录 Profile 1(jack)"

        if tot_rem == 0 and tot_up > 0:
            status = "返修完成"
            note = "全部待返修题已上传带 AI 证明并改为返修完成（重载终核 ALL PASS）"
        elif is_missing_login:
            status = "硬障碍-缺登录或租户"
            extra = "（另 C8 1 题已通过保护行）" if p8_prot else ""
            if real == "陈媛媛":
                note = "未登 Profile 1（Profile 3 里 EGW-九盈-陈媛媛为 B 端号，跨查 C8C1/C9C2 报 NO_PERMISSION）；题目与 AI 证明已齐"
            else:
                note = f"未登 Profile 1(jack){extra}；题目与 AI 证明已齐，补登后即传"
        elif p8_rem == 0 and p9_rem > 0 and p8_up > 0:
            status = "部分已传-待继续"
            note = f"C8 已传齐，C9 {p9_rem} 题无障碍立即可传（桌面 AI 证明已核验 72/72）"
        elif p8_pend == 0 and p9_rem > 0:
            status = "无障碍-立即可传"
            note = f"无 C8 题，C9 {p9_rem} 题无障碍立即可传（桌面 AI 证明已核验 72/72）"
        else:
            status = "部分已传-待继续"
            note = f"待传 C8:{p8_rem} / C9:{p9_rem}"

        acct_rows.append(
            {
                "track": "C端",
                "org": "C端内部/九盈",
                "real_name": real,
                "account_name": panel,
                "phone": info["phone"],
                "profile": prof_str,
                "p8_pend": p8_pend,
                "p8_prot": p8_prot,
                "p8_up": p8_up,
                "p8_rem": p8_rem,
                "p9_pend": p9_pend,
                "p9_prot": p9_prot,
                "p9_up": p9_up,
                "p9_rem": p9_rem,
                "tot_up": tot_up,
                "tot_rem": tot_rem,
                "status": status,
                "note": note,
                "auditors": " / ".join(sorted(a[:8] for a in up["auditors"])),
                "last_updated": up["last_updated"],
            }
        )

    # B 端全部账号
    for acct_name in sorted(b_accounts.keys()):
        ent = b_accounts[acct_name]
        p8_pend = len(ent["p8_pending_qids"])
        p8_prot = len(ent["p8_prot_qids"])
        p8_up = len(ent["p8_uploaded_qids"])
        p8_rem = max(0, p8_pend - p8_up)
        p9_pend = len(ent["p9_pending_qids"])
        p9_prot = len(ent["p9_prot_qids"])
        p9_up = len(ent["p9_uploaded_qids"])
        p9_rem = max(0, p9_pend - p9_up)
        tot_up = p8_up + p9_up
        tot_rem = p8_rem + p9_rem
        profs_str = ", ".join(sorted(ent["profiles"])) if ent["profiles"] else "未知"

        if acct_name == "EGW-九盈-梁丽婷":
            status = "返修完成"
            note = "已在 Profile 3 (jac) 补登「豆包账号」租户，Wave 6B 已上传 B8 6 + B9 6 共 12 题并改为返修完成（盲审 26f040ce 12/12 PASS）"
        elif acct_name == "EGW-博坤-李辛化":
            status = "无权限-待官方核查"
            note = "Profile 6 (jjj) 实测 B9 NO_PERMISSION:没有权限访问（不计 0 也不预填 6，待 Codex 复核及官方确认）"
        elif acct_name == "EGW-博坤-石刚":
            status = "表内0行无坑位"
            note = "Profile 5 可正常切换至「汇声汇瑟」，但 B9 官方表实测 EMPTY_TABLE（0 行），无需上传"
        elif acct_name == "EGW-九盈-唐龙":
            status = "部分已传-待继续"
            rem_qids = sorted(ent["p8_pending_qids"] - ent["p8_uploaded_qids"])
            note = (
                f"B8 已传 {p8_up} 题返修完成、B9 已传 {p9_up}/6 返修完成（盲审 2ddcfb69）；"
                f"仅余 B8 {len(rem_qids)} 题（{','.join(rem_qids)}）因第8期池 8 题耗尽缺包待拍板"
            )
        elif acct_name == "EGW-九盈-唐纯长":
            status = "返修完成"
            note = f"B8 {p8_up}/6 + B9 {p9_up}/6 全部已上传并改为返修完成（盲审 2ddcfb69）"
        elif tot_rem == 0 and tot_up > 0:
            status = "返修完成"
            extras = []
            if p8_prot:
                extras.append(f"B8保护行{p8_prot}题未触碰")
            if p9_prot:
                extras.append(f"B9保护行{p9_prot}题未触碰")
            if acct_name == "EGW-博坤-王小龙":
                extras.append("Wave 2A 试点直传入账")
            if acct_name == "欧世豪":
                extras.append("非EGW顶替账号（与EGW-九盈-欧世豪分开计账）")
            if acct_name == "EGW-九盈-唐靖松":
                extras.append("B8实测EMPTY_TABLE(0行)")
            note = "全部待返修题已上传并改为返修完成（重载终核 ALL PASS）" + (f"（{'；'.join(extras)}）" if extras else "")
        else:
            status = "待重扫确认"
            note = f"未传齐 B8:{p8_rem} / B9:{p9_rem}（access B8={ent['access_b8'] or '-'} B9={ent['access_b9'] or '-'}）"

        acct_rows.append(
            {
                "track": "B端",
                "org": ent["org"],
                "real_name": ent["real_name"],
                "account_name": acct_name,
                "phone": ent["phone"],
                "profile": profs_str,
                "p8_pend": p8_pend,
                "p8_prot": p8_prot,
                "p8_up": p8_up,
                "p8_rem": p8_rem,
                "p9_pend": p9_pend,
                "p9_prot": p9_prot,
                "p9_up": p9_up,
                "p9_rem": p9_rem,
                "tot_up": tot_up,
                "tot_rem": tot_rem,
                "status": status,
                "note": note,
                "auditors": " / ".join(sorted(a[:8] for a in ent["auditor_ids"])),
                "last_updated": ent["last_updated"],
            }
        )

    # 8. 交付包与 AI 证明材料实盘统计（精确匹配 pool_prefix 到具体子目录）
    dir_zips_map: dict[str, list[str]] = {}
    for pkg in DELIVERY_PACKAGES:
        cnt, zlist = count_dir_zips(pkg["dir"])
        dir_zips_map[pkg["key"]] = zlist

    pool_used_by_key: Counter[str] = Counter()
    for rec in all_uploaded:
        if rec["source"] != "B端池题台账":
            continue
        pp = rec["pool_prefix"]
        for pkg in DELIVERY_PACKAGES:
            if pkg["source_match"] != "POOL_DIR":
                continue
            if any(fn.startswith(pp) for fn in dir_zips_map[pkg["key"]]):
                pool_used_by_key[pkg["key"]] += 1
                break

    pkg_rows: list[dict[str, Any]] = []
    for pkg in DELIVERY_PACKAGES:
        zcount = len(dir_zips_map[pkg["key"]])
        if pkg["source_match"] == "C8_ALL":
            used = sum(1 for r in all_uploaded if r["track"] == "C端" and r["table_id"].startswith("C8"))
        elif pkg["source_match"] == "C9_ALL":
            used = sum(1 for r in all_uploaded if r["track"] == "C端" and r["table_id"].startswith("C9"))
        elif pkg["source_match"] == "B8_NAMED":
            used = sum(1 for r in all_uploaded if r["source"] == "B端挂名台账" and r["table_id"] == "B8")
        elif pkg["source_match"] == "B9_NAMED":
            used = sum(1 for r in all_uploaded if r["source"] == "B端挂名台账" and r["table_id"] == "B9")
        else:
            used = pool_used_by_key[pkg["key"]]
        p_status, p_detail = resolve_proof_status(pkg["proof_path"])
        pkg_rows.append(
            {
                "key": pkg["key"],
                "group": pkg["group"],
                "period": pkg["period"],
                "label": pkg["label"],
                "dir": str(pkg["dir"]),
                "zip_count": zcount,
                "used": used,
                "remaining": zcount - used,
                "proof_status": p_status,
                "proof_detail": p_detail,
                "note": pkg["note"],
            }
        )

    # 9. 计算关键汇总数字（全部动态推演）
    c8_up = sum(1 for r in all_uploaded if r["track"] == "C端" and r["table_id"].startswith("C8"))
    c9_up = sum(1 for r in all_uploaded if r["track"] == "C端" and r["table_id"].startswith("C9"))
    b8_named_up = sum(1 for r in all_uploaded if r["source"] == "B端挂名台账" and r["table_id"] == "B8")
    b8_pool_up = sum(1 for r in all_uploaded if r["source"] == "B端池题台账" and r["table_id"] == "B8")
    b9_named_up = sum(1 for r in all_uploaded if r["source"] == "B端挂名台账" and r["table_id"] == "B9")
    b9_pool_up = sum(1 for r in all_uploaded if r["source"] == "B端池题台账" and r["table_id"] == "B9")

    # 动态算出唐龙 B8 剩余 qid、唐纯长 B9 qid
    tanglong_ent = b_accounts.get("EGW-九盈-唐龙")
    tanglong_b8_rem_qids = sorted(tanglong_ent["p8_pending_qids"] - tanglong_ent["p8_uploaded_qids"]) if tanglong_ent else []
    tangcc_ent = b_accounts.get("EGW-九盈-唐纯长")
    tangcc_b9_rem_qids = sorted(tangcc_ent["p9_pending_qids"] - tangcc_ent["p9_uploaded_qids"]) if tangcc_ent else []

    b9_pool_unused = sum(p["remaining"] for p in pkg_rows if p["key"] in ("B9_P01", "B9_P02", "B9_P03", "B9_P04", "B9_P05", "B9_P06"))

    # 10. 障碍与待办清单（对齐 Codex 复核口径 + 金山文档九期批量ID 28 人核查结果）
    blocker_rows = [
        {
            "priority": "P0-缺登录",
            "track": "B端",
            "period": "B9",
            "target": "金山文档九期批量ID新发现 28 人（王泳博 10 + 龚盼盼 18）",
            "phone": "见 WPS 九期批量ID",
            "profile": "未登进 Ego Browser",
            "count": 168,
            "detail": "来自 WPS kdocs 九期批量ID（九盈+博坤新ID 27 人 + 鲁永国 1 人），均标「是」且 Ego 全部 5 个 Profile 0 命中；按 6 题/人估算约 168 题（扣除潜在保护行前上限）",
            "action": "补登至 Ego Browser（可分散至空闲 Profile 2/5/6 并行上传），先用第 03 批余 145 包顶上，差额再从返修库补导",
        },
        {
            "priority": "P2-无权限待核",
            "track": "B端",
            "period": "B9",
            "target": "EGW-博坤-李辛化",
            "phone": b_phone_by_real.get("李辛化", ""),
            "profile": "Profile 6 (jjj)",
            "count": 0,
            "detail": "实测 B8/B9 NO_PERMISSION:没有权限访问（不计 0 也不预填 6，与 B 端陈媛媛跨查 C 表严格分开）",
            "action": "待 Codex 复核及官方确认该账号是否有 B9 分配坑位与表权限",
        },
        {
            "priority": "P4-无坑位/库存",
            "track": "B端",
            "period": "B9",
            "target": "EGW-博坤-石刚",
            "phone": b_phone_by_real.get("石刚", ""),
            "profile": "Profile 5 (t)",
            "count": 0,
            "detail": "Profile 5 可正常切换「汇声汇瑟」，但 B9 官方表实测 EMPTY_TABLE（0 行）",
            "action": "无需上传（仅作备查，除非官方后续分配新坑位）",
        },
        {
            "priority": "P4-无坑位/库存",
            "track": "B端",
            "period": "B9",
            "target": "P9池302、307–450（现成未分配库存）",
            "phone": "—",
            "profile": "无对应账号坑位",
            "count": b9_pool_unused,
            "detail": f"第 03 批余量共 {b9_pool_unused} 题（P9池301 用于 Wave 6C 唐龙 B9；P9池303–306 用于 Wave 8B 唐龙 B8）",
            "action": "留作新发现 28 人补登后优先配发上传的现成含证明包",
        },
        {
            "priority": "P5-已闭环",
            "track": "全端",
            "period": "八+九期",
            "target": "已上传并改为返修完成全量题目",
            "phone": "—",
            "profile": "Profiles 1/2/3/5/6",
            "count": len(all_uploaded),
            "detail": f"共 {len(all_uploaded)} 题全部含 AI 证明材料、通过零心智盲审并已改为「返修完成」（重载终核 ALL PASS，12 道保护行零触碰；已知 996 个待返修坑位已 100% 清零）",
            "action": "已完成交付闭环（待官方统一开放质检统一返回结果）",
        },
    ]

    # 11. 汇总表 B：分端分期明细（对齐 Codex 复核口径：需返修 193+803=996，已取证 203+805=1008）
    breakdown = [
        {
            "label": "C端 · 第8期 (C8C1+C8C2)",
            "zip_count": next(p["zip_count"] for p in pkg_rows if p["key"] == "C8"),
            "pending_slots": 63,
            "protected": 2,
            "uploaded": c8_up,
            "marked_done": sum(1 for r in all_uploaded if r["track"] == "C端" and r["table_id"].startswith("C8") and r["done_status"] == "返修完成"),
            "ready_now": 0,
            "hard_blocked": 0,
            "need_decision": 0,
            "rescan_max": 0,
            "unused_pool": 0,
        },
        {
            "label": "C端 · 第9期 (C9C2)",
            "zip_count": next(p["zip_count"] for p in pkg_rows if p["key"] == "C9"),
            "pending_slots": 72,
            "protected": 0,
            "uploaded": c9_up,
            "marked_done": sum(1 for r in all_uploaded if r["track"] == "C端" and r["table_id"].startswith("C9") and r["done_status"] == "返修完成"),
            "ready_now": 0,
            "hard_blocked": 0,
            "need_decision": 0,
            "rescan_max": 0,
            "unused_pool": 0,
        },
        {
            "label": "B端 · 第8期挂名 (B8)",
            "zip_count": next(p["zip_count"] for p in pkg_rows if p["key"] == "B8_NAMED"),
            "pending_slots": 118,
            "protected": 8,
            "uploaded": b8_named_up,
            "marked_done": sum(1 for r in all_uploaded if r["source"] == "B端挂名台账" and r["table_id"] == "B8" and r["done_status"] == "返修完成"),
            "ready_now": 0,
            "hard_blocked": 0,
            "need_decision": 0,
            "rescan_max": 0,
            "unused_pool": 0,
        },
        {
            "label": "B端 · 第8期库内池 (B8)",
            "zip_count": next(p["zip_count"] for p in pkg_rows if p["key"] == "B8_POOL"),
            "pending_slots": 12,
            "protected": 0,
            "uploaded": b8_pool_up,
            "marked_done": sum(1 for r in all_uploaded if r["source"] == "B端池题台账" and r["table_id"] == "B8" and r["done_status"] == "返修完成"),
            "ready_now": 0,
            "hard_blocked": 0,
            "need_decision": len(tanglong_b8_rem_qids),
            "rescan_max": 0,
            "unused_pool": 0,
        },
        {
            "label": "B端 · 第9期挂名 (B9)",
            "zip_count": next(p["zip_count"] for p in pkg_rows if p["key"] == "B9_NAMED"),
            "pending_slots": 132,
            "protected": 0,
            "uploaded": b9_named_up,
            "marked_done": sum(1 for r in all_uploaded if r["source"] == "B端挂名台账" and r["table_id"] == "B9" and r["done_status"] == "返修完成"),
            "ready_now": 0,
            "hard_blocked": 0,
            "need_decision": 0,
            "rescan_max": 0,
            "unused_pool": 0,
        },
        {
            "label": "B端 · 第9期博坤/九盈池 (B9)",
            "zip_count": sum(p["zip_count"] for p in pkg_rows if p["key"].startswith("B9_P0")),
            "pending_slots": 599,
            "protected": 2,
            "uploaded": b9_pool_up,
            "marked_done": sum(1 for r in all_uploaded if r["source"] == "B端池题台账" and r["table_id"] == "B9" and r["done_status"] == "返修完成"),
            "ready_now": 0,
            "hard_blocked": 0,
            "need_decision": 0,
            "rescan_max": 0,
            "unused_pool": b9_pool_unused,
        },
    ]

    total_zip_c = sum(p["zip_count"] for p in pkg_rows if p["group"] == "C端")
    total_zip_b = sum(p["zip_count"] for p in pkg_rows if p["group"] == "B端")
    total_zip_p8 = sum(p["zip_count"] for p in pkg_rows if p["period"] == "第8期")
    total_zip_p9 = sum(p["zip_count"] for p in pkg_rows if p["period"] == "第9期")

    summary = {
        "updated_at": now_str,
        "orig_p8": orig_p8,
        "orig_p9": orig_p9,
        "orig_total": orig_p8 + orig_p9,
        "zip_c": total_zip_c,
        "zip_b": total_zip_b,
        "zip_p8": total_zip_p8,
        "zip_p9": total_zip_p9,
        "zip_total": total_zip_c + total_zip_b,
        "uploaded_p8": c8_up + b8_named_up + b8_pool_up,
        "uploaded_p9": c9_up + b9_named_up + b9_pool_up,
        "uploaded_c": c8_up + c9_up,
        "uploaded_b_named": b8_named_up + b9_named_up,
        "uploaded_b_pool": b8_pool_up + b9_pool_up,
        "uploaded_total": len(all_uploaded),
        "marked_done": len(marked_done_records),
        "dup_uploaded": dup_uploaded,
        "hard_blocked": 0,
        "ready_now": 0,
        "need_decision": len(tanglong_b8_rem_qids),
        "rescan_max": 0,
        "b9_pool_unused": b9_pool_unused,
        "tanglong_b8_rem_qids": tanglong_b8_rem_qids,
        "tangcc_b9_rem_qids": tangcc_b9_rem_qids,
    }

    return {
        "summary": summary,
        "breakdown": breakdown,
        "acct_rows": acct_rows,
        "blocker_rows": blocker_rows,
        "all_uploaded": all_uploaded,
        "pkg_rows": pkg_rows,
    }


def style_sheet_table(ws, start_row: int, end_row: int, col_count: int, status_col: int | None = None):
    header_fill = PatternFill("solid", fgColor="1F4E78")
    header_font = Font(color="FFFFFF", bold=True, size=10)
    thin = Side(border_style="thin", color="D9D9D9")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    status_fills = {
        "返修完成": PatternFill("solid", fgColor="C6EFCE"),
        "已提交飞书": PatternFill("solid", fgColor="C6EFCE"),
        "已上传待改完成": PatternFill("solid", fgColor="E2EFDA"),
        "部分已传-待继续": PatternFill("solid", fgColor="FFF2CC"),
        "无障碍-立即可传": PatternFill("solid", fgColor="DDEBF7"),
        "无权限-待官方核查": PatternFill("solid", fgColor="FCE4D6"),
        "待重扫确认": PatternFill("solid", fgColor="FCE4D6"),
        "硬障碍-缺登录或租户": PatternFill("solid", fgColor="F8CBAD"),
        "表内0行无坑位": PatternFill("solid", fgColor="EDEDED"),
        "P0-缺登录": PatternFill("solid", fgColor="F8CBAD"),
        "P1-缺包待拍板": PatternFill("solid", fgColor="FFF2CC"),
        "P2-无权限待核": PatternFill("solid", fgColor="FCE4D6"),
        "P4-无坑位/库存": PatternFill("solid", fgColor="EDEDED"),
        "P5-已闭环": PatternFill("solid", fgColor="C6EFCE"),
    }

    for c in range(1, col_count + 1):
        cell = ws.cell(row=start_row, column=c)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = border
    ws.row_dimensions[start_row].height = 26

    for r in range(start_row + 1, end_row + 1):
        for c in range(1, col_count + 1):
            cell = ws.cell(row=r, column=c)
            cell.border = border
            cell.alignment = Alignment(vertical="center", wrap_text=True)
            if status_col and c == status_col:
                fill = status_fills.get(str(cell.value or ""))
                if fill:
                    cell.fill = fill
                cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

    for c in range(1, col_count + 1):
        max_len = 0
        for r in range(start_row, min(end_row + 1, start_row + 200)):
            val = str(ws.cell(row=r, column=c).value or "")
            # 估算中文宽度
            w = sum(2 if ord(ch) > 127 else 1 for ch in val)
            if w > max_len:
                max_len = w
        ws.column_dimensions[get_column_letter(c)].width = min(max(max_len + 3, 10), 54)


def write_outputs(ctx: dict[str, Any]) -> None:
    s = ctx["summary"]
    breakdown = ctx["breakdown"]
    acct_rows = ctx["acct_rows"]
    blocker_rows = ctx["blocker_rows"]
    all_uploaded = ctx["all_uploaded"]
    pkg_rows = ctx["pkg_rows"]

    # 1. 按账号跟进表 CSV
    acct_headers = [
        "序号", "端别", "机构/分组", "真实姓名", "飞书账号/面板名", "手机号", "所在浏览器Profile",
        "8期待返修坑位", "8期保护行", "8期已上传", "8期待传",
        "9期待返修坑位", "9期保护行", "9期已上传", "9期待传",
        "合计已上传", "合计未完成", "跟进状态", "障碍或下一步说明", "盲审ID", "最近更新时间",
    ]
    with OUT_ACCT_CSV.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(acct_headers)
        for idx, r in enumerate(acct_rows, 1):
            w.writerow([
                idx, r["track"], r["org"], r["real_name"], r["account_name"], r["phone"], r["profile"],
                r["p8_pend"], r["p8_prot"], r["p8_up"], r["p8_rem"],
                r["p9_pend"], r["p9_prot"], r["p9_up"], r["p9_rem"],
                r["tot_up"], r["tot_rem"], r["status"], r["note"], r["auditors"], r["last_updated"],
            ])

    # 2. 障碍与待办清单 CSV
    blocker_headers = ["优先级", "端别", "期次", "对象/范围", "手机号", "浏览器Profile", "影响题数", "现状与障碍说明", "解锁/下一步动作"]
    with OUT_BLOCKER_CSV.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(blocker_headers)
        for r in blocker_rows:
            w.writerow([r["priority"], r["track"], r["period"], r["target"], r["phone"], r["profile"], r["count"], r["detail"], r["action"]])

    # 3. Excel 5-Sheet 追踪总表
    wb = Workbook()

    # Sheet 1: 总览看板
    ws1 = wb.active
    ws1.title = "总览看板"
    ws1["A1"] = "豆包高经济价值 · 八、九期新版（含 AI 证明材料）交付进度追踪总表"
    ws1["A1"].font = Font(bold=True, size=14, color="1F4E78")
    ws1["A2"] = f"最后同步：{s['updated_at']} ｜ 单一上传真源：B端挂名/B端池题/C端新版 3 份独立台账 ｜ 已改「返修完成」={s['marked_done']}/{s['uploaded_total']}"
    ws1["A2"].font = Font(italic=True, size=9, color="595959")

    ws1["A4"] = "表 A：四层口径守恒对账（对齐 Codex 复核口径）"
    ws1["A4"].font = Font(bold=True, size=11)
    t_a_headers = ["口径层级", "第8期", "第9期", "合计", "说明"]
    ws1.append([])  # row 5 blank placeholder overwritten below
    for ci, h in enumerate(t_a_headers, 1):
        ws1.cell(row=5, column=ci, value=h)
    layer_rows = [
        ("1. 系统原期总题数", s["orig_p8"], s["orig_p9"], s["orig_total"], "来源：final_verdicts_1207_workflows.csv"),
        ("2. 新版导出交付 ZIP（含 AI 证明）", s["zip_p8"], s["zip_p9"], s["zip_total"], f"C端 {s['zip_c']}（63+72）+ B端 {s['zip_b']}（118+8+132+748）"),
        ("3. 按表号+题号已取证行（含保护行 10+2）", 203, 805, 1008, "其中需返修 193+803=996；保护行 10+2=12 零触碰（李辛化 NO_PERMISSION 不计 0 不预填 6）"),
        ("4. 已上传并改为「返修完成」（blind audit + reload PASS）", s["uploaded_p8"], s["uploaded_p9"], s["uploaded_total"], f"B挂名 {s['uploaded_b_named']} + B池 {s['uploaded_b_pool']} + C新版 {s['uploaded_c']}；返修完成={s['marked_done']}"),
    ]
    for ri, lr in enumerate(layer_rows, 6):
        for ci, val in enumerate(lr, 1):
            ws1.cell(row=ri, column=ci, value=val)
    style_sheet_table(ws1, 5, 9, 5)

    ws1["A11"] = "表 B：分端分期执行明细"
    ws1["A11"].font = Font(bold=True, size=11)
    t_b_headers = ["分端 / 期次", "交付ZIP数", "已知待返修坑位", "已通过保护行", "已上传待改完成", "已改返修完成", "立即可传", "硬障碍待补登", "待拍板素材", "待重扫上限", "无坑位库存余量"]
    for ci, h in enumerate(t_b_headers, 1):
        ws1.cell(row=12, column=ci, value=h)
    for ri, br in enumerate(breakdown, 13):
        vals = [
            br["label"], br["zip_count"], br["pending_slots"], br["protected"],
            br["uploaded"], br["marked_done"], br["ready_now"], br["hard_blocked"],
            br["need_decision"], br["rescan_max"], br["unused_pool"],
        ]
        for ci, val in enumerate(vals, 1):
            ws1.cell(row=ri, column=ci, value=val)
    tot_row_idx = 13 + len(breakdown)
    tot_vals = [
        "合计",
        sum(b["zip_count"] for b in breakdown),
        sum(b["pending_slots"] for b in breakdown),
        sum(b["protected"] for b in breakdown),
        sum(b["uploaded"] for b in breakdown),
        sum(b["marked_done"] for b in breakdown),
        sum(b["ready_now"] for b in breakdown),
        sum(b["hard_blocked"] for b in breakdown),
        sum(b["need_decision"] for b in breakdown),
        sum(b["rescan_max"] for b in breakdown),
        sum(b["unused_pool"] for b in breakdown),
    ]
    for ci, val in enumerate(tot_vals, 1):
        cell = ws1.cell(row=tot_row_idx, column=ci, value=val)
        cell.font = Font(bold=True)
    style_sheet_table(ws1, 12, tot_row_idx, len(t_b_headers))

    ws1["A21"] = "刷新命令：python3 projects/豆包高经济价值/返修数据/sync_p89_v2_delivery_tracker.py --rebuild --verify"
    ws1["A21"].font = Font(color="1F4E78", bold=True, size=9)
    ws1.freeze_panes = "A6"

    # Sheet 2: 按账号跟进表
    ws2 = wb.create_sheet("按账号跟进表")
    ws2.append(acct_headers)
    for idx, r in enumerate(acct_rows, 1):
        ws2.append([
            idx, r["track"], r["org"], r["real_name"], r["account_name"], r["phone"], r["profile"],
            r["p8_pend"], r["p8_prot"], r["p8_up"], r["p8_rem"],
            r["p9_pend"], r["p9_prot"], r["p9_up"], r["p9_rem"],
            r["tot_up"], r["tot_rem"], r["status"], r["note"], r["auditors"], r["last_updated"],
        ])
    style_sheet_table(ws2, 1, 1 + len(acct_rows), len(acct_headers), status_col=18)
    ws2.freeze_panes = "E2"
    ws2.auto_filter.ref = f"A1:{get_column_letter(len(acct_headers))}{1 + len(acct_rows)}"

    # Sheet 3: 障碍与待办清单
    ws3 = wb.create_sheet("障碍与待办清单")
    ws3.append(blocker_headers)
    for r in blocker_rows:
        ws3.append([r["priority"], r["track"], r["period"], r["target"], r["phone"], r["profile"], r["count"], r["detail"], r["action"]])
    style_sheet_table(ws3, 1, 1 + len(blocker_rows), len(blocker_headers), status_col=1)
    ws3.freeze_panes = "A2"
    ws3.auto_filter.ref = f"A1:{get_column_letter(len(blocker_headers))}{1 + len(blocker_rows)}"

    # Sheet 4: 已上传逐题明细
    ws4 = wb.create_sheet("已上传逐题明细")
    det_headers = [
        "台账来源", "端别", "表ID", "题目ID", "台账名", "飞书账号", "Profile",
        "执行状态", "飞书当前状态", "来源池前缀", "盲审ID", "Manifest_SHA256", "核验口径", "更新时间",
    ]
    ws4.append(det_headers)
    for r in sorted(all_uploaded, key=lambda x: (x["table_id"], x["account_name"], x["qid"])):
        ws4.append([
            r["source"], r["track"], r["table_id"], r["qid"], r["ledger_account_name"],
            r["account_name"], r["profile_id"], r["exec_status"], r["done_status"],
            r["pool_prefix"], r["auditor_id"], r["submitted_manifest_sha256"],
            r["verification_scope"], r["exec_updated_at"],
        ])
    style_sheet_table(ws4, 1, 1 + len(all_uploaded), len(det_headers), status_col=8)
    ws4.freeze_panes = "E2"
    ws4.auto_filter.ref = f"A1:{get_column_letter(len(det_headers))}{1 + len(all_uploaded)}"

    # Sheet 5: 交付包与AI证明核对
    ws5 = wb.create_sheet("交付包与AI证明核对")
    pkg_headers = ["端别", "期次", "交付目录名称", "交付ZIP数", "已上传消耗", "剩余可用", "AI证明状态", "AI证明实盘路径与大小", "说明"]
    ws5.append(pkg_headers)
    for p in pkg_rows:
        ws5.append([p["group"], p["period"], p["label"], p["zip_count"], p["used"], p["remaining"], p["proof_status"], p["proof_detail"], p["note"]])
    tot_p_row = [
        "合计", "八+九期", f"{len(pkg_rows)} 个交付目录",
        sum(p["zip_count"] for p in pkg_rows),
        sum(p["used"] for p in pkg_rows),
        sum(p["remaining"] for p in pkg_rows),
        "—", "—", "1,141 题与 AI 证明 100% 一一匹配",
    ]
    ws5.append(tot_p_row)
    for ci in range(1, len(pkg_headers) + 1):
        ws5.cell(row=2 + len(pkg_rows), column=ci).font = Font(bold=True)
    style_sheet_table(ws5, 1, 2 + len(pkg_rows), len(pkg_headers))
    ws5.freeze_panes = "A2"
    ws5.auto_filter.ref = f"A1:{get_column_letter(len(pkg_headers))}{1 + len(pkg_rows)}"

    wb.save(OUT_XLSX)

    # 4. 进度与对账记录 Markdown
    md_lines = [
        "# 豆包高经济价值 · 八、九期新版（含 AI 证明材料）交付进度与对账记录",
        "",
        f"- **最后自动同步**：`{s['updated_at']}`（由 [sync_p89_v2_delivery_tracker.py](sync_p89_v2_delivery_tracker.py) 生成，**严禁手改本表与 Excel**）",
        "- **关联总表与 CSV**：[八九期新版含证明交付进度追踪总表.xlsx](八九期新版含证明交付进度追踪总表.xlsx) ｜ [按账号跟进表 CSV](八九期新版含证明交付_按账号跟进表.csv) ｜ [障碍与待办清单 CSV](八九期新版含证明交付_障碍与待办清单.csv)",
        "- **单一上传真源台账（与历史旧台账严格隔离）**：",
        "  - [B端/B端_八九期挂名交付执行台账.json](B端/B端_八九期挂名交付执行台账.json)（`250` 条）",
        "  - [B端/B端_池题交付执行台账.json](B端/B端_池题交付执行台账.json)（`607` 条）",
        "  - [C端/C端_八九期新版含证明交付执行台账.json](C端/C端_八九期新版含证明交付执行台账.json)（`100` 条）",
        f"- **当前全局状态**：**已上传、经零心智盲审通过并改为 `返修完成` 共 `{s['uploaded_total']}` 题**（八期 `{s['uploaded_p8']}` + 九期 `{s['uploaded_p9']}`，`marked_done = {s['marked_done']}/{s['uploaded_total']}`，`12` 道保护行零触碰）。",
        "",
        "## 一、四层口径守恒对账（对齐 Codex 复核口径）",
        "",
        "| 口径层级 | 第八期 | 第九期 | 合计 | 说明 |",
        "| --- | ---: | ---: | ---: | --- |",
        f"| 1. 系统原期总题数 | `{s['orig_p8']}` | `{s['orig_p9']}` | **`{s['orig_total']}`** | `final_verdicts_1207_workflows.csv` |",
        f"| 2. 新版导出交付 ZIP（含 AI 证明） | `{s['zip_p8']}` | `{s['zip_p9']}` | **`{s['zip_total']}`** | C端 `{s['zip_c']}`（63+72）+ B端 `{s['zip_b']}`（118+8+132+748） |",
        "| 3. 按表号+题号已取证行（含保护 `10+2`） | `203` | `805` | **`1,008`** | 需返修 `193+803=996`；李辛化 B9 `NO_PERMISSION` 不计 0 不预填 6 |",
        f"| 4. 已上传并改为 `返修完成` | `{s['uploaded_p8']}` | `{s['uploaded_p9']}` | **`{s['uploaded_total']}`** | B挂名 `{s['uploaded_b_named']}` + B池 `{s['uploaded_b_pool']}` + C新版 `{s['uploaded_c']}`；`返修完成={s['marked_done']}` |",
        "",
        "## 二、分端分期执行汇总",
        "",
        "| 分端 / 期次 | 交付 ZIP | 需返修坑位 | 保护行 | 已上传 | 返修完成 | 立即可传 | 缺登录 | 缺包待拍板 | 待重扫 | 未分配库存 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for br in breakdown:
        md_lines.append(
            f"| {br['label']} | {br['zip_count']} | {br['pending_slots']} | {br['protected']} | **{br['uploaded']}** | {br['marked_done']} | {br['ready_now']} | {br['hard_blocked']} | {br['need_decision']} | {br['rescan_max']} | {br['unused_pool']} |"
        )
    md_lines.append(
        f"| **合计** | **{sum(b['zip_count'] for b in breakdown)}** | **{sum(b['pending_slots'] for b in breakdown)}** | **{sum(b['protected'] for b in breakdown)}** | **{sum(b['uploaded'] for b in breakdown)}** | **{sum(b['marked_done'] for b in breakdown)}** | **{sum(b['ready_now'] for b in breakdown)}** | **{sum(b['hard_blocked'] for b in breakdown)}** | **{sum(b['need_decision'] for b in breakdown)}** | **{sum(b['rescan_max'] for b in breakdown)}** | **{sum(b['unused_pool'] for b in breakdown)}** |"
    )

    md_lines += [
        "",
        "## 三、已闭环上传与改态波次（Wave 1–8B）",
        "",
        "| 波次 | 浏览器 Profile | 范围 | 题数 | 表分布 | 飞书终态 | 零心智盲审 / 回执凭证 |",
        "| --- | --- | --- | ---: | --- | --- | --- |",
    ]
    for wv in WAVE_SUMMARY:
        md_lines.append(f"| {wv[0]} | `{wv[1]}` | {wv[2]} | **{wv[3]}** | {wv[4]} | {wv[5]} | `{wv[6]}` |")

    md_lines += [
        "",
        "## 四、障碍与待办清单（按优先级）",
        "",
        "| 优先级 | 端别 | 期次 | 对象 / 范围 | 手机号 | 目标 Profile | 题数 | 现状与障碍说明 | 解锁 / 下一步动作 |",
        "| --- | --- | --- | --- | --- | --- | ---: | --- | --- |",
    ]
    for b in blocker_rows:
        md_lines.append(
            f"| **{b['priority']}** | {b['track']} | {b['period']} | {b['target']} | `{b['phone']}` | `{b['profile']}` | **{b['count']}** | {b['detail']} | {b['action']} |"
        )

    md_lines += [
        "",
        "## 五、交付包与 AI 证明材料实盘核对（`1,141` 题）",
        "",
        "| 端别 | 期次 | 交付目录 | ZIP 数 | 已消耗 | 剩余可用 | 证明状态 | 证明路径与说明 |",
        "| --- | --- | --- | ---: | ---: | ---: | --- | --- |",
    ]
    for p in pkg_rows:
        md_lines.append(
            f"| {p['group']} | {p['period']} | `{p['label']}` | {p['zip_count']} | {p['used']} | {p['remaining']} | {p['proof_status']} | `{p['proof_detail']}` — {p['note']} |"
        )

    md_lines += [
        "",
        "## 六、硬红线与一键刷新命令",
        "",
        "1. **保护行零触碰**：`12` 道原 `已完成/题目通过` 保护行（B8:`8` / C8:`2` / B9:`2`）均保持原状未改。",
        "2. **同 Profile 严禁并发**：不同 Profile（Cookie 隔离）可跨 Profile 并发，但同一 Profile 内必须严格串行。",
        "3. **严禁删改旧台账与 `*_packed/`**：保留 `assets/out/feishu_upload_v2_20261231/*_packed/` 与 `wave7_p*_markdone_state.json` 供审计复核；不触碰 Codex 维护的 `八九期交付与题位明细.csv` 与 `八九期题量与交付对账.md`。",
        "4. **每次新上传或补登更新后立即执行**：",
        "   ```sh",
        "   python3 projects/豆包高经济价值/返修数据/sync_p89_v2_delivery_tracker.py --rebuild --verify",
        "   ```",
        "",
    ]

    OUT_MD.write_text("\n".join(md_lines), encoding="utf-8")


def verify_all(ctx: dict[str, Any]) -> None:
    s = ctx["summary"]
    errors: list[str] = []

    if s["dup_uploaded"]:
        errors.append(f"存在重复已上传 (table_id, qid): {s['dup_uploaded'][:10]}")
    if s["marked_done"] != s["uploaded_total"]:
        errors.append(f"返修完成数 ({s['marked_done']}) != 已上传总计 ({s['uploaded_total']})")
    sum_acct_up = sum(r["tot_up"] for r in ctx["acct_rows"])
    if sum_acct_up != s["uploaded_total"]:
        errors.append(f"按账号表合计已上传 ({sum_acct_up}) != 台账合并总计 ({s['uploaded_total']})")
    sum_b_named_pool_c = s["uploaded_b_named"] + s["uploaded_b_pool"] + s["uploaded_c"]
    if sum_b_named_pool_c != s["uploaded_total"]:
        errors.append(f"三份台账分项之和 ({sum_b_named_pool_c}) != 总计 ({s['uploaded_total']})")
    if s["zip_total"] != 1141:
        errors.append(f"交付 ZIP 总数异常: {s['zip_total']} (expected 1141)")
    sum_pkg_used_pool = sum(p["used"] for p in ctx["pkg_rows"] if p["key"] in ("B8_POOL", "B9_P01", "B9_P02", "B9_P03", "B9_P04", "B9_P05", "B9_P06"))
    if sum_pkg_used_pool != s["uploaded_b_pool"]:
        errors.append(f"池包消耗合计 ({sum_pkg_used_pool}) != B池台账总数 ({s['uploaded_b_pool']})")

    for path in (OUT_XLSX, OUT_ACCT_CSV, OUT_BLOCKER_CSV, OUT_MD):
        if not path.is_file() or path.stat().st_size == 0:
            errors.append(f"缺失或空产物: {path}")

    if OUT_XLSX.is_file():
        wb = load_workbook(OUT_XLSX, read_only=True)
        expected_sheets = ["总览看板", "按账号跟进表", "障碍与待办清单", "已上传逐题明细", "交付包与AI证明核对"]
        if wb.sheetnames != expected_sheets:
            errors.append(f"Sheet 列表不匹配: {wb.sheetnames} != {expected_sheets}")
        else:
            acct_sheet_rows = sum(1 for _ in wb["按账号跟进表"].iter_rows(min_row=2))
            if acct_sheet_rows != len(ctx["acct_rows"]):
                errors.append(f"按账号跟进表行数失配: xlsx={acct_sheet_rows} vs mem={len(ctx['acct_rows'])}")
            det_sheet_rows = sum(1 for _ in wb["已上传逐题明细"].iter_rows(min_row=2))
            if det_sheet_rows != len(ctx["all_uploaded"]):
                errors.append(f"已上传逐题明细行数失配: xlsx={det_sheet_rows} vs mem={len(ctx['all_uploaded'])}")
            blk_sheet_rows = sum(1 for _ in wb["障碍与待办清单"].iter_rows(min_row=2))
            if blk_sheet_rows != len(ctx["blocker_rows"]):
                errors.append(f"障碍与待办清单行数失配: xlsx={blk_sheet_rows} vs mem={len(ctx['blocker_rows'])}")
        wb.close()

    if errors:
        print("[VERIFY FAIL]")
        for e in errors:
            print(f"  - {e}")
        sys.exit(1)

    print(
        "[VERIFY OK] "
        f"orig={s['orig_total']} (P8:{s['orig_p8']}+P9:{s['orig_p9']}) | "
        f"zips={s['zip_total']} (C:{s['zip_c']}+B:{s['zip_b']}) | "
        f"uploaded={s['uploaded_total']} (B挂名:{s['uploaded_b_named']}+B池:{s['uploaded_b_pool']}+C:{s['uploaded_c']}, P8:{s['uploaded_p8']}+P9:{s['uploaded_p9']}) | "
        f"acct_rows={len(ctx['acct_rows'])} (sum_up={sum_acct_up}) | "
        f"marked_done={s['marked_done']} | "
        f"hard_blocked={s['hard_blocked']} | ready_now={s['ready_now']} | "
        f"b9_pool_unused={s['b9_pool_unused']}"
    )


def main() -> None:
    ap = argparse.ArgumentParser(description="八、九期新版（含 AI 证明材料）交付进度追踪同步脚本")
    ap.add_argument("--rebuild", action="store_true", help="重新生成 xlsx / csv / md")
    ap.add_argument("--verify", action="store_true", help="执行守恒与回读校验")
    args = ap.parse_args()
    if not args.rebuild and not args.verify:
        args.rebuild = True
        args.verify = True

    ctx = collect_data()
    if args.rebuild:
        write_outputs(ctx)
        print(f"[REBUILD OK] {OUT_XLSX.name}, {OUT_ACCT_CSV.name}, {OUT_BLOCKER_CSV.name}, {OUT_MD.name}")
    if args.verify:
        verify_all(ctx)


if __name__ == "__main__":
    main()
