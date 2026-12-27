"""单账号闭环回账工具：将已通过双遍核查并完成状态变更（默认 返修完成，可传 --done-status 覆盖如 已完成）的账号清单回写台账，并强制触发 sync_repair_ledger.py --rebuild --verify。"""
import argparse
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path("/Users/jack/Documents/codes/lvgou/ai-distill")
LEDGER = ROOT / "projects/豆包高经济价值/返修数据/返修材料包执行台账.json"
SYNC_SCRIPT = ROOT / "projects/豆包高经济价值/返修数据/sync_repair_ledger.py"


def main() -> int:
    ap = argparse.ArgumentParser(description="回写单个飞书账号已提交记录并重建校验双端台账。")
    ap.add_argument("--manifest", required=True, help="account_<slug>.json 路径（兼容 v1 单表 manifest）")
    ap.add_argument("--auditor-id", required=True, help="零心智盲审子 Agent conversationId")
    ap.add_argument("--done-status", default="返修完成", help="飞书表 题目是否完成 写入的目标状态（默认：返修完成；B6 若用 已完成 可显式指定）")
    ap.add_argument("--note", default="", help="可选附加备注")
    args = ap.parse_args()

    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    data = json.loads(LEDGER.read_text(encoding="utf-8"))
    by_idx = {r["global_idx"]: r for r in data["records"]}
    now_iso = datetime.now(timezone(timedelta(hours=8))).isoformat()

    tables = manifest.get("tables")
    if not tables:
        # Backward compatibility with v1 single-table manifest
        tables = [{"table_id": manifest.get("batch_id", "single"), "items": manifest.get("items", [])}]

    updated = []
    skipped = []
    for tbl in tables:
        tid = tbl.get("table_id", "")
        for it in tbl.get("items", []):
            idx = it["global_idx"]
            r = by_idx[idx]
            if r["exec_status"] == "已提交飞书":
                skipped.append((idx, it.get("qid", "")))
                continue
            if r["exec_status"] != "已重出待提交":
                raise SystemExit(f"[ABORT] idx={idx} qid={it.get('qid')} exec_status={r['exec_status']} (expected 已重出待提交)")
            r["exec_status"] = "已提交飞书"
            r["exec_updated_by"] = "submission-kit-v2"
            extra = f" | {args.note}" if args.note else ""
            r["exec_evidence_note"] = (
                (r.get("exec_evidence_note") or "")
                + f" | {tid}已提交={args.done_status}({manifest.get('profile_id')}/{manifest.get('account_name')}/{it.get('qid')})"
                + f" | 盲审PASS={args.auditor_id}{extra} | {now_iso[:10]}"
            )
            r["exec_updated_at"] = now_iso
            updated.append((idx, it.get("qid", "")))

    LEDGER.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[ACCOUNT LEDGER OK] {manifest.get('account_name')} updated={len(updated)} skipped={len(skipped)} items={updated}")

    proc = subprocess.run([sys.executable, str(SYNC_SCRIPT), "--rebuild", "--verify"], cwd=str(ROOT))
    return proc.returncode


if __name__ == "__main__":
    raise SystemExit(main())
