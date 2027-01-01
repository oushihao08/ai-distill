"""单账号闭环回账。ZIP 交付须核本地附件、逐行回执和整表刷新结果，仅回写匹配的台账行。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path("/Users/jack/Documents/codes/lvgou/ai-distill")
DEFAULT_LEDGER = ROOT / "projects/豆包高经济价值/返修数据/返修材料包执行台账.json"
SYNC_SCRIPT = ROOT / "projects/豆包高经济价值/返修数据/sync_repair_ledger.py"
LEGACY_TABLES = {"B6", "B7", "C6C1", "C7C1", "C7C2"}
PHASE9_TABLES = {"B9", "C8C1", "C8C2", "C9C1", "C9C2"}
INDEPENDENT_LEDGER_TABLES = PHASE9_TABLES | {"B8"}
TABLE_ALIAS = {
    "B6": "B6",
    "B7": "B7",
    "B8": "B8",
    "B9": "B9",
    "C6C1": "C6C1",
    "C7C1": "C7C1",
    "C7C2": "C7C2",
    "C8C1": "C8C1",
    "C8C2": "C8C2",
    "C8_1": "C8C1",
    "C8_2": "C8C2",
    "C9C1": "C9C1",
    "C9C2": "C9C2",
    "C9_1": "C9C1",
    "C9_2": "C9C2",
}
ALLOWED_DONE_BY_TABLE = {
    "B6": {"未完成", "已完成", "待返修", "废弃", "放弃返修"},
    "B7": {"未完成", "已完成", "待返修", "返修完成", "修改中"},
    "B8": {"未完成", "已完成", "待返修", "返修完成", "放弃返修"},
    "B9": {"未完成", "已完成", "待返修", "返修完成"},
    "C6C1": {"未完成", "已完成", "待返修", "返修完成"},
    "C7C1": {"未完成", "已完成", "待返修", "返修完成"},
    "C7C2": {"未完成", "已完成", "待返修", "返修完成"},
    "C8C1": {"未完成", "已完成", "待返修", "返修完成", "放弃返修"},
    "C8C2": {"未完成", "已完成", "待返修", "返修完成", "放弃返修"},
    "C9C1": {"未完成", "已完成", "待返修", "返修完成"},
    "C9C2": {"未完成", "已完成", "待返修", "返修完成"},
}


def normalize_table_id(raw: str) -> str:
    s = str(raw or "").strip().upper()
    return TABLE_ALIAS.get(s, s)


def parse_done_status_map(raw: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for part in (raw or "").split(","):
        part = part.strip()
        if not part:
            continue
        if "=" not in part:
            raise ValueError(f"--done-status-map 格式须为 表ID=状态，当前：{part}")
        k, v = part.split("=", 1)
        result[normalize_table_id(k)] = v.strip()
    return result


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def is_zip_delivery(item: dict) -> bool:
    if "input_archive" in item or "source_manifest_sha256" in item:
        return True
    for entry in item.get("expected_input_files") or []:
        names = (entry.get("name"), entry.get("path")) if isinstance(entry, dict) else (entry,)
        if any(str(name).lower().endswith(".zip") for name in names):
            return True
    return False


def verify_zip_delivery(item: dict) -> None:
    """按 buildInputDelivery 的字段和顺序重建摘要，避免用旧回执核销新附件。"""
    archive = item.get("input_archive")
    files = item.get("expected_input_files") or []
    source = item.get("source_manifest_sha256")
    if (not isinstance(archive, dict) or archive.get("format") != "input-zip-v1"
            or not isinstance(archive.get("members"), list) or not archive["members"]
            or not isinstance(files, list) or len(files) != 1 or not isinstance(files[0], dict)
            or not isinstance(source, str) or len(source) != 64 or any(c not in "0123456789abcdef" for c in source)):
        raise ValueError("输入 ZIP 清单不完整")
    fields = ("name", "size_bytes", "sha256")
    zipped = files[0]
    if (any(zipped.get(k) != archive.get(k) for k in fields)
            or zipped.get("name") != f"输入附件-{str(archive.get('sha256'))[:16]}.zip"):
        raise ValueError("输入附件与 ZIP 清单不一致")
    refs = item.get("expected_ref_files") or []
    proofs = item.get("expected_proof_files") or []
    payload = {
        "source_manifest_sha256": item["source_manifest_sha256"],
        "input_archive": archive,
        "answers": [{k: f[k] for k in fields} for f in refs],
        "proofs": [{k: f[k] for k in fields} for f in proofs],
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    if hashlib.sha256(encoded).hexdigest() != item.get("manifest_sha256"):
        raise ValueError("ZIP 交付摘要不符")
    for entry in [zipped, *refs, *proofs]:
        path = Path(entry["path"])
        if (path.name != entry["name"] or path.is_symlink() or not path.is_file()
                or path.stat().st_size != entry["size_bytes"] or sha256_file(path) != entry["sha256"]):
            raise ValueError("交付附件名、大小或摘要不符")


def load_audit_index(audit_path: Path | None) -> dict[tuple[str, str], dict]:
    if not audit_path:
        return {}
    raw = json.loads(audit_path.read_text(encoding="utf-8"))
    accounts = raw.get("accounts") if isinstance(raw.get("accounts"), list) else [raw]
    idx: dict[tuple[str, str], dict] = {}
    for acc in accounts:
        if not isinstance(acc, dict):
            continue
        for tbl in acc.get("tables", []):
            tid = normalize_table_id(tbl.get("table_id", ""))
            for comp in tbl.get("comparisons", []):
                qid = str(comp.get("qid", "")).strip()
                if not tid or not qid:
                    continue
                key = (tid, qid)
                if key in idx:
                    raise ValueError(f"盲审报告含重复行 ({tid}, {qid})，拒绝静默覆盖")
                idx[key] = comp
    return idx


def verify_audit_account(audit_path: Path | None, manifest: dict) -> None:
    if not audit_path:
        return
    raw = json.loads(audit_path.read_text(encoding="utf-8"))
    if isinstance(raw.get("accounts"), list):
        return
    v_acct = str(raw.get("verified_account") or "").strip()
    m_acct = str(manifest.get("account_name") or "").strip()
    if v_acct and m_acct and v_acct != m_acct:
        raise ValueError(f"盲审报告账号不匹配: audit={v_acct!r} != manifest={m_acct!r}")
    v_prof = str(raw.get("profile_id") or "").strip()
    m_prof = str(manifest.get("profile_id") or "").strip()
    if v_prof and m_prof and v_prof != m_prof:
        raise ValueError(f"盲审报告 Profile 不匹配: audit={v_prof!r} != manifest={m_prof!r}")
    v_title = str(raw.get("verified_title") or raw.get("account_title") or "").strip()
    m_title = str(manifest.get("account_title") or "").strip()
    if v_title and m_title and v_title != m_title:
        raise ValueError(f"盲审报告租户不匹配: audit={v_title!r} != manifest={m_title!r}")


def lookup_verified_account_map(bucket: dict | object, manifest: dict) -> dict | None:
    if not isinstance(bucket, dict):
        return None
    prof = str(manifest.get("profile_id") or "").strip()
    name = str(manifest.get("account_name") or "").strip()
    title = str(manifest.get("account_title") or "").strip()
    scoped_key = f"{prof}::{name}::{title}"
    entry = bucket.get(scoped_key)
    if isinstance(entry, dict):
        return entry
    fallback = bucket.get(name)
    return fallback if isinstance(fallback, dict) else None


def sync_account_ledger(
    manifest_path: Path,
    auditor_id: str,
    ledger_path: Path = DEFAULT_LEDGER,
    done_status: str = "",
    done_status_map: dict[str, str] | None = None,
    receipt_path: Path | None = None,
    audit_path: Path | None = None,
    note: str = "",
    run_legacy_rebuild: bool = True,
    stage: str = "marked_done",
) -> tuple[int, dict]:
    if stage not in ("marked_done", "filled"):
        raise ValueError(f"--stage 须为 'marked_done' 或 'filled'，当前：{stage}")
    manifest_bytes = manifest_path.read_bytes()
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    manifest = json.loads(manifest_bytes.decode("utf-8"))
    data = json.loads(ledger_path.read_text(encoding="utf-8"))
    is_legacy_ledger = ledger_path.resolve() == DEFAULT_LEDGER.resolve()
    if is_legacy_ledger and stage == "filled":
        raise ValueError("旧台账不支持 --stage filled，请使用独立台账或 --stage marked_done")
    now_iso = datetime.now(timezone(timedelta(hours=8))).isoformat()

    tables = manifest.get("tables")
    if not tables:
        tables = [{"table_id": manifest.get("batch_id", "single"), "items": manifest.get("items", [])}]

    table_ids = {normalize_table_id(t.get("table_id", "")) for t in tables}
    is_phase9_manifest = bool(table_ids & INDEPENDENT_LEDGER_TABLES) or manifest.get("schema") == "feishu-account-submission-manifest-v3"
    if is_legacy_ledger and (is_phase9_manifest or not table_ids.issubset(LEGACY_TABLES)):
        raise ValueError(f"拒绝把九期/非六七期 manifest ({sorted(table_ids)}) 回写进六/七期旧台账 {ledger_path}；请显式指定 --ledger")

    has_zip = any(is_zip_delivery(item) for table in tables for item in table.get("items", []))
    if (has_zip or not is_legacy_ledger) and not receipt_path:
        raise ValueError("ZIP 交付或非旧台账回账必须提供 --receipt <state.json>")

    receipt_state = json.loads(receipt_path.read_text(encoding="utf-8")) if receipt_path else None
    if receipt_path and (not isinstance(receipt_state, dict) or not receipt_state):
        raise ValueError("--receipt 必须是非空 JSON 对象")
    marked_done_map = (receipt_state or {}).get("marked_done", {})
    filled_map = (receipt_state or {}).get("filled", {})
    if not isinstance(marked_done_map, dict):
        raise ValueError("--receipt 的 marked_done 必须是对象")
    if not isinstance(filled_map, dict):
        raise ValueError("--receipt 的 filled 必须是对象")
    audit_index = load_audit_index(audit_path)
    verify_audit_account(audit_path, manifest)
    norm_status_map = {normalize_table_id(k): v for k, v in (done_status_map or {}).items()}

    if is_legacy_ledger:
        by_idx = {r["global_idx"]: r for r in data.get("records", [])}
        by_key = None
    else:
        by_idx = None
        by_key = {}
        for r in data.get("records", []):
            key = (normalize_table_id(r.get("table_id", "")), str(r.get("qid", "")).strip())
            if not key[0] or not key[1]:
                raise ValueError(f"台账记录缺少 table_id 或 qid：{r}")
            if key in by_key:
                raise ValueError(f"台账含重复记录 {key}，拒绝静默覆盖")
            by_key[key] = r

    updated = []
    skipped = []
    failed = []
    total_items = 0
    extra = f" | {note}" if note else ""

    for tbl in tables:
        raw_tid = str(tbl.get("table_id", "")).strip()
        tid = normalize_table_id(raw_tid)
        target_status = norm_status_map.get(tid) or norm_status_map.get(raw_tid) or str(tbl.get("done_status", "")).strip() or done_status.strip()
        if not target_status:
            if is_legacy_ledger and tid != "B6":
                target_status = "返修完成"
            else:
                raise ValueError(f"目标表 {tid} 缺少明确 done_status（请通过 --done-status-map {tid}=<状态> 或 --done-status 指定）")
        allowed = ALLOWED_DONE_BY_TABLE.get(tid)
        if allowed and target_status not in allowed:
            raise ValueError(f"目标表 {tid} 不允许目标状态 {target_status!r}（实表允许：{sorted(allowed)}）")

        for it in tbl.get("items", []):
            total_items += 1
            qid = str(it.get("qid", "")).strip()
            item_sha = str(it.get("manifest_sha256") or manifest_sha).strip().lower()
            resume_key = f"{raw_tid}:{qid}@{item_sha}"
            norm_resume_key = f"{tid}:{qid}@{item_sha}"
            zip_delivery = is_zip_delivery(it)
            if zip_delivery:
                try:
                    verify_zip_delivery(it)
                except (KeyError, TypeError, ValueError, OSError) as exc:
                    failed.append({"table_id": tid, "qid": qid, "reason": f"INVALID_INPUT_ARCHIVE:{exc}"})
                    continue

            expected_initial = str(it.get("expected_initial_status") or "待返修").strip()
            expected_audit_done = expected_initial if stage == "filled" else target_status
            if receipt_state is not None:
                if stage == "filled":
                    fill_entry = filled_map.get(resume_key) or filled_map.get(norm_resume_key)
                    if not isinstance(fill_entry, dict):
                        failed.append({"table_id": tid, "qid": qid, "reason": "FILLED_RECEIPT_MISSING_OR_VERSION_MISMATCH"})
                        continue
                    if str(fill_entry.get("manifest_sha256", "")).lower() != item_sha:
                        failed.append({"table_id": tid, "qid": qid, "reason": "FILLED_RECEIPT_SHA_MISMATCH"})
                        continue
                    if zip_delivery:
                        verified = receipt_state.get("verified_filled", {})
                        account = lookup_verified_account_map(verified, manifest)
                        table_key = f"{raw_tid}@{manifest_sha}@{expected_initial}"
                        final = account.get(table_key) if isinstance(account, dict) else None
                        if (not isinstance(final, dict) or final.get("manifest_sha256") != manifest_sha
                                or final.get("target_status") != expected_initial):
                            failed.append({"table_id": tid, "qid": qid, "reason": "VERIFIED_FILLED_MISSING_OR_MISMATCH"})
                            continue
                        if (final.get("profile_id") and manifest.get("profile_id")
                                and str(final.get("profile_id")).strip() != str(manifest.get("profile_id")).strip()):
                            failed.append({"table_id": tid, "qid": qid, "reason": "VERIFIED_FILLED_PROFILE_MISMATCH"})
                            continue
                        if (final.get("account_title") and manifest.get("account_title")
                                and str(final.get("account_title")).strip() != str(manifest.get("account_title")).strip()):
                            failed.append({"table_id": tid, "qid": qid, "reason": "VERIFIED_FILLED_TENANT_MISMATCH"})
                            continue
                else:
                    mark_entry = marked_done_map.get(resume_key) or marked_done_map.get(norm_resume_key)
                    if not isinstance(mark_entry, dict):
                        failed.append({"table_id": tid, "qid": qid, "reason": "RECEIPT_MISSING_OR_VERSION_MISMATCH"})
                        continue
                    if str(mark_entry.get("manifest_sha256", "")).lower() != item_sha:
                        failed.append({"table_id": tid, "qid": qid, "reason": "RECEIPT_SHA_MISMATCH"})
                        continue
                    if str(mark_entry.get("target_status", "")).strip() != target_status:
                        failed.append({"table_id": tid, "qid": qid, "reason": f"RECEIPT_STATUS_MISMATCH:{mark_entry.get('target_status')}"})
                        continue
                    if zip_delivery:
                        verified = receipt_state.get("verified_accounts", {})
                        account = lookup_verified_account_map(verified, manifest)
                        table_key = f"{raw_tid}@{manifest_sha}@{target_status}"
                        final = account.get(table_key) if isinstance(account, dict) else None
                        if (not isinstance(final, dict) or final.get("manifest_sha256") != manifest_sha
                                or final.get("target_status") != target_status):
                            failed.append({"table_id": tid, "qid": qid, "reason": "FINAL_VERIFICATION_MISSING_OR_MISMATCH"})
                            continue
                        if (final.get("profile_id") and manifest.get("profile_id")
                                and str(final.get("profile_id")).strip() != str(manifest.get("profile_id")).strip()):
                            failed.append({"table_id": tid, "qid": qid, "reason": "FINAL_VERIFICATION_PROFILE_MISMATCH"})
                            continue
                        if (final.get("account_title") and manifest.get("account_title")
                                and str(final.get("account_title")).strip() != str(manifest.get("account_title")).strip()):
                            failed.append({"table_id": tid, "qid": qid, "reason": "FINAL_VERIFICATION_TENANT_MISMATCH"})
                            continue

            if audit_path is not None:
                comp = audit_index.get((tid, qid))
                if not comp:
                    failed.append({"table_id": tid, "qid": qid, "reason": "AUDIT_ROW_MISSING"})
                    continue
                if comp.get("status") != "PASS":
                    failed.append({"table_id": tid, "qid": qid, "reason": f"AUDIT_NOT_PASS:{comp.get('status')}"})
                    continue
                comp_sha = str(comp.get("manifest_sha256", "")).strip().lower()
                if not comp_sha or comp_sha != item_sha:
                    failed.append({"table_id": tid, "qid": qid, "reason": "AUDIT_SHA_MISSING_OR_MISMATCH"})
                    continue
                comp_done = str(comp.get("expectedDone", "")).strip()
                if not comp_done or comp_done != expected_audit_done:
                    failed.append({"table_id": tid, "qid": qid, "reason": f"AUDIT_STATUS_MISSING_OR_MISMATCH:{comp_done}"})
                    continue

            if is_legacy_ledger:
                idx = it["global_idx"]
                r = by_idx[idx]
                if r["exec_status"] == "已提交飞书":
                    skipped.append({"table_id": tid, "qid": qid, "global_idx": idx, "reason": "ALREADY_SUBMITTED"})
                    continue
                if r["exec_status"] != "已重出待提交":
                    failed.append({"table_id": tid, "qid": qid, "global_idx": idx, "reason": f"UNEXPECTED_STATUS:{r['exec_status']}"})
                    continue
                r["exec_status"] = "已提交飞书"
                r["exec_updated_by"] = "submission-kit-v2"
                if zip_delivery:
                    r["submitted_manifest_sha256"] = item_sha
                audit_label = "盲审编号" if zip_delivery and not audit_path else "盲审PASS"
                r["exec_evidence_note"] = (
                    (r.get("exec_evidence_note") or "")
                    + f" | {tid}已提交={target_status}({manifest.get('profile_id')}/{manifest.get('account_name')}/{qid})"
                    + f" | sha={item_sha[:12]} | {audit_label}={auditor_id}{extra} | {now_iso[:10]}"
                )
                r["exec_updated_at"] = now_iso
                updated.append({"table_id": tid, "qid": qid, "global_idx": idx, "done_status": target_status, "manifest_sha256": item_sha})
            else:
                r = by_key.get((tid, qid))
                if r is None:
                    failed.append({"table_id": tid, "qid": qid, "reason": "LEDGER_ROW_MISSING"})
                    continue
                if it.get("record_id") and r.get("record_id") and str(it["record_id"]) != str(r["record_id"]):
                    failed.append({"table_id": tid, "qid": qid, "reason": "LEDGER_RECORD_ID_MISMATCH"})
                    continue
                if stage == "filled":
                    if r.get("exec_status") == "已上传待改完成" and str(r.get("submitted_manifest_sha256", "")).lower() == item_sha:
                        skipped.append({"table_id": tid, "qid": qid, "reason": "ALREADY_FILLED_SAME_SHA"})
                        continue
                    if r.get("exec_status") not in ("已重出待提交", "待提交飞书", "待返修", "已上传飞书_状态回退待返修", "阻塞待处理", "已上传待改完成"):
                        failed.append({"table_id": tid, "qid": qid, "reason": f"UNEXPECTED_STATUS:{r.get('exec_status')}"})
                        continue
                    r["exec_status"] = "已上传待改完成"
                    r["done_status"] = expected_initial
                    r["submitted_manifest_sha256"] = item_sha
                    r["verification_scope"] = "browser_attachment_names_only_not_remote_bytes_sha256"
                    r["exec_updated_by"] = "submission-kit-v2.5"
                    r["auditor_id"] = auditor_id
                    r["exec_updated_at"] = now_iso
                    if extra:
                        r["exec_evidence_note"] = (r.get("exec_evidence_note") or "") + extra
                    updated.append({"table_id": tid, "qid": qid, "done_status": expected_initial, "manifest_sha256": item_sha})
                else:
                    if r.get("exec_status") == "已提交飞书" and str(r.get("submitted_manifest_sha256", "")).lower() == item_sha:
                        skipped.append({"table_id": tid, "qid": qid, "reason": "ALREADY_SUBMITTED_SAME_SHA"})
                        continue
                    if r.get("exec_status") not in ("已重出待提交", "待提交飞书", "待返修", "已上传飞书_状态回退待返修", "阻塞待处理", "已上传待改完成"):
                        failed.append({"table_id": tid, "qid": qid, "reason": f"UNEXPECTED_STATUS:{r.get('exec_status')}"})
                        continue
                    r["exec_status"] = "已提交飞书"
                    r["done_status"] = target_status
                    r["submitted_manifest_sha256"] = item_sha
                    r["verification_scope"] = "browser_attachment_names_only_not_remote_bytes_sha256"
                    r["exec_updated_by"] = "submission-kit-v3"
                    r["auditor_id"] = auditor_id
                    r["exec_updated_at"] = now_iso
                    if extra:
                        r["exec_evidence_note"] = (r.get("exec_evidence_note") or "") + extra
                    updated.append({"table_id": tid, "qid": qid, "done_status": target_status, "manifest_sha256": item_sha})

    if updated:
        tmp_path = ledger_path.with_name(f"{ledger_path.name}.tmp.{os.getpid()}")
        tmp_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_path, ledger_path)

    account_complete = total_items > 0 and len(failed) == 0 and len(skipped) == 0
    summary = {
        "account_name": manifest.get("account_name"),
        "ledger_path": str(ledger_path),
        "manifest_sha256": manifest_sha,
        "total_items": total_items,
        "account_fully_submitted": account_complete,
        "updated": updated,
        "skipped": skipped,
        "failed": failed,
    }
    print(json.dumps(summary, ensure_ascii=False))

    if is_legacy_ledger and run_legacy_rebuild and len(updated) > 0:
        proc = subprocess.run([sys.executable, str(SYNC_SCRIPT), "--rebuild", "--verify"], cwd=str(ROOT))
        if proc.returncode != 0:
            return proc.returncode, summary

    return (0 if (total_items > 0 and len(failed) == 0) else 2), summary


def main() -> int:
    ap = argparse.ArgumentParser(description="按实表/题号/清单版本/每表目标状态逐行核回执并回写账号台账。")
    ap.add_argument("--manifest", required=True, help="account_<slug>.json 路径")
    ap.add_argument("--auditor-id", required=True, help="零心智盲审子 Agent conversationId")
    ap.add_argument("--ledger", default=str(DEFAULT_LEDGER), help="目标台账 JSON（九期必须显式指定独立台账，禁写六/七期旧台账）")
    ap.add_argument("--done-status", default="", help="单表回退目标状态（多表/B9 建议显式使用 --done-status-map）")
    ap.add_argument("--done-status-map", default="", help="分表目标状态映射，如 B9=已完成,C9C1=返修完成")
    ap.add_argument("--receipt", default="", help="feishu_submit.mjs 生成的 state.json（ZIP 或非旧台账必填）")
    ap.add_argument("--audit", default="", help="可选 feishu_blind_audit.mjs 盲审输出 JSON，核验同版 PASS、清单摘要与预期状态")
    ap.add_argument("--note", default="", help="可选附加备注")
    ap.add_argument("--stage", choices=["marked_done", "filled"], default="marked_done", help="回账阶段：filled=仅上传字段保持待返修，marked_done=已改完成态")
    args = ap.parse_args()

    rc, _ = sync_account_ledger(
        manifest_path=Path(args.manifest),
        auditor_id=args.auditor_id,
        ledger_path=Path(args.ledger),
        done_status=args.done_status,
        done_status_map=parse_done_status_map(args.done_status_map),
        receipt_path=Path(args.receipt) if args.receipt else None,
        audit_path=Path(args.audit) if args.audit else None,
        note=args.note,
        stage=args.stage,
    )
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
