"""被测对象：sync_account_ledger.py（E3-5 防误写六/七期旧台账、显式 --ledger、分表状态校验与逐行回执核对）。"""
import hashlib
import json
import sys
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from pathlib import Path

KIT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(KIT_DIR))
import sync_account_ledger as sal  # noqa: E402


class SyncAccountLedgerTest(unittest.TestCase):
    def _write_json(self, path: Path, obj: dict) -> bytes:
        raw = (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        path.write_bytes(raw)
        return raw

    def test_zip_legacy_requires_receipt_recomputed_item_and_verified_table(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ledger, receipt, manifest = root / "ledger.json", root / "state.json", root / "manifest.json"
            untouched = self._write_json(ledger, {"records": [{"global_idx": 1, "exec_status": "已重出待提交"}]})
            path = root / "tmp.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("案卷.pdf", b"pdf")
            digest = sal.sha256_file(path)
            path = path.rename(root / f"输入附件-{digest[:16]}.zip")
            file = {"name": path.name, "size_bytes": path.stat().st_size, "sha256": digest}
            source = "1" * 64
            archive_info = {
                **file, "format": "input-zip-v1", "source_kind": "workflow_pdf",
                "members": [{"name": "案卷.pdf", "size_bytes": 3, "sha256": hashlib.sha256(b"pdf").hexdigest()}],
            }
            payload = {"input_archive": archive_info, "source_manifest_sha256": source, "answers": [], "proofs": []}
            item_sha = hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            item = {
                "global_idx": 1, "qid": "Q1", "source_manifest_sha256": source, "manifest_sha256": item_sha,
                "input_archive": archive_info, "expected_input_files": [{**file, "path": str(path)}],
            }
            account = {"account_name": "甲", "tables": [{"table_id": "B7", "items": [item]}]}
            account_sha = hashlib.sha256(self._write_json(manifest, account)).hexdigest()
            status = "返修完成"
            state = {"marked_done": {f"B7:Q1@{item_sha}": {"manifest_sha256": item_sha, "target_status": status}}}

            def sync(receipt_path=receipt):
                with patch.object(sal, "DEFAULT_LEDGER", ledger):
                    return sal.sync_account_ledger(manifest, "audit", ledger_path=ledger, receipt_path=receipt_path, run_legacy_rebuild=False)

            with self.assertRaisesRegex(ValueError, "--receipt"):
                sync(None)
            for malformed in ("null", "{}", "[]"):
                receipt.write_text(malformed)
                with self.assertRaisesRegex(ValueError, "--receipt"):
                    sync()
            self._write_json(receipt, state)
            self.assertEqual(sync()[1]["failed"][0]["reason"], "FINAL_VERIFICATION_MISSING_OR_MISMATCH")
            key = f"B7@{account_sha}@{status}"
            final = {"manifest_sha256": "e" * 64, "target_status": status}
            state["verified_accounts"] = {"甲": {key: final}}
            self._write_json(receipt, state)
            self.assertEqual(sync()[0], 2)
            final["manifest_sha256"] = account_sha
            self._write_json(receipt, state)
            item["manifest_sha256"] = "f" * 64
            self._write_json(manifest, account)
            self.assertIn("INVALID_INPUT_ARCHIVE", sync()[1]["failed"][0]["reason"])
            item["manifest_sha256"] = item_sha
            self._write_json(manifest, account)
            original = path.read_bytes()
            path.write_bytes(b"x" * len(original))
            self.assertIn("INVALID_INPUT_ARCHIVE", sync()[1]["failed"][0]["reason"])
            self.assertEqual(ledger.read_bytes(), untouched)
            path.write_bytes(original)
            self.assertEqual(sync()[0], 0)
            self.assertEqual(json.loads(ledger.read_bytes())["records"][0]["submitted_manifest_sha256"], item_sha)

    def test_rejects_phase9_manifest_against_legacy_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            m = Path(tmp) / "m.json"
            self._write_json(m, {
                "schema": "feishu-account-submission-manifest-v3",
                "account_name": "刘中兵",
                "tables": [{"table_id": "B9", "items": [{"qid": "BGJ9xpert1", "manifest_sha256": "a" * 64}]}],
            })
            with self.assertRaisesRegex(ValueError, "拒绝把九期"):
                sal.sync_account_ledger(m, "aud-1", ledger_path=sal.DEFAULT_LEDGER, done_status="已完成", run_legacy_rebuild=False)

    def test_rejects_custom_ledger_without_receipt_and_forbids_b9_repair_done(self):
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            m = t / "m.json"
            ledger = t / "p9_ledger.json"
            receipt = t / "state.json"
            self._write_json(m, {
                "schema": "feishu-account-submission-manifest-v3",
                "account_name": "刘中兵",
                "tables": [{"table_id": "B9", "items": [{"qid": "BGJ9xpert1", "record_id": "rec1", "manifest_sha256": "a" * 64}]}],
            })
            self._write_json(ledger, {"records": [{"table_id": "B9", "qid": "BGJ9xpert1", "record_id": "rec1", "exec_status": "已重出待提交"}]})
            with self.assertRaisesRegex(ValueError, "--receipt"):
                sal.sync_account_ledger(m, "aud-1", ledger_path=ledger, done_status_map={"B9": "已完成"})
            self._write_json(receipt, {"marked_done": {}})
            with self.assertRaisesRegex(ValueError, "不允许目标状态"):
                sal.sync_account_ledger(m, "aud-1", ledger_path=ledger, done_status_map={"B9": "废弃"}, receipt_path=receipt)

    def test_per_row_receipt_and_audit_version_binding(self):
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            m = t / "m.json"
            ledger = t / "p9_ledger.json"
            receipt = t / "state.json"
            audit = t / "audit.json"
            sha1 = "a" * 64
            sha2 = "b" * 64
            m_bytes = self._write_json(m, {
                "schema": "feishu-account-submission-manifest-v3",
                "account_name": "测试律师",
                "tables": [
                    {"table_id": "B9", "items": [{"qid": "BGJ9xpert1", "record_id": "recB1", "manifest_sha256": sha1}]},
                    {"table_id": "C9C1", "items": [{"qid": "CGJ9xpert2", "record_id": "recC2", "manifest_sha256": sha2}]},
                ],
            })
            self.assertTrue(hashlib.sha256(m_bytes).hexdigest())
            self._write_json(ledger, {
                "records": [
                    {"table_id": "B9", "qid": "BGJ9xpert1", "record_id": "recB1", "exec_status": "已重出待提交"},
                    {"table_id": "C9C1", "qid": "CGJ9xpert2", "record_id": "recC2", "exec_status": "已重出待提交"},
                ]
            })
            # 仅 B9 有匹配回执；C9C1 版本不匹配 -> 不得标整账号完成，返回码 2
            self._write_json(receipt, {
                "marked_done": {
                    f"B9:BGJ9xpert1@{sha1}": {"manifest_sha256": sha1, "target_status": "已完成"},
                    f"C9C1:CGJ9xpert2@{'f' * 64}": {"manifest_sha256": "f" * 64, "target_status": "返修完成"},
                }
            })
            self._write_json(audit, {
                "tables": [
                    {"table_id": "B9", "comparisons": [{"qid": "BGJ9xpert1", "status": "PASS", "manifest_sha256": sha1, "expectedDone": "已完成"}]},
                    {"table_id": "C9C1", "comparisons": [{"qid": "CGJ9xpert2", "status": "PASS", "manifest_sha256": sha2, "expectedDone": "返修完成"}]},
                ]
            })
            rc, summary = sal.sync_account_ledger(
                m, "aud-1", ledger_path=ledger, done_status_map={"B9": "已完成", "C9C1": "返修完成"},
                receipt_path=receipt, audit_path=audit,
            )
            self.assertEqual(rc, 2)
            self.assertFalse(summary["account_fully_submitted"])
            self.assertEqual(len(summary["updated"]), 1)
            self.assertEqual(len(summary["failed"]), 1)
            updated_ledger = json.loads(ledger.read_text(encoding="utf-8"))
            self.assertEqual(updated_ledger["records"][0]["exec_status"], "已提交飞书")
            self.assertEqual(updated_ledger["records"][0]["done_status"], "已完成")
            self.assertEqual(updated_ledger["records"][1]["exec_status"], "已重出待提交")

            # 补齐 C9C1 同版回执后再次运行：B9 幂等跳过，C9C1 更新，整账号仍显 skipped=1 不伪报全量新提交
            self._write_json(receipt, {
                "marked_done": {
                    f"B9:BGJ9xpert1@{sha1}": {"manifest_sha256": sha1, "target_status": "已完成"},
                    f"C9C1:CGJ9xpert2@{sha2}": {"manifest_sha256": sha2, "target_status": "返修完成"},
                }
            })
            rc2, summary2 = sal.sync_account_ledger(
                m, "aud-1", ledger_path=ledger, done_status_map={"B9": "已完成", "C9C1": "返修完成"},
                receipt_path=receipt, audit_path=audit,
            )
            self.assertEqual(rc2, 0)
            self.assertEqual(len(summary2["updated"]), 1)
            self.assertEqual(len(summary2["skipped"]), 1)
            self.assertFalse(summary2["account_fully_submitted"])
            final_ledger = json.loads(ledger.read_text(encoding="utf-8"))
            self.assertEqual(final_ledger["records"][1]["exec_status"], "已提交飞书")
            self.assertEqual(final_ledger["records"][1]["done_status"], "返修完成")

    def test_audit_empty_or_missing_sha_or_done_never_bypass(self):
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            m = t / "m.json"
            ledger = t / "p9_ledger.json"
            receipt = t / "state.json"
            audit = t / "audit.json"
            sha1 = "c" * 64
            self._write_json(m, {
                "schema": "feishu-account-submission-manifest-v3",
                "account_name": "测试律师",
                "tables": [{"table_id": "B9", "items": [{"qid": "BGJ9xpert9", "record_id": "recB9", "manifest_sha256": sha1}]}],
            })
            self._write_json(ledger, {"records": [{"table_id": "B9", "qid": "BGJ9xpert9", "record_id": "recB9", "exec_status": "已重出待提交"}]})
            self._write_json(receipt, {"marked_done": {f"B9:BGJ9xpert9@{sha1}": {"manifest_sha256": sha1, "target_status": "已完成"}}})

            # 空 audit 对象绝不能绕过核验
            self._write_json(audit, {})
            rc_empty, sum_empty = sal.sync_account_ledger(
                m, "aud-1", ledger_path=ledger, done_status_map={"B9": "已完成"}, receipt_path=receipt, audit_path=audit
            )
            self.assertEqual(rc_empty, 2)
            self.assertEqual(sum_empty["failed"][0]["reason"], "AUDIT_ROW_MISSING")

            # audit 缺 manifest_sha256 或 expectedDone 绝不能放行
            self._write_json(audit, {"tables": [{"table_id": "B9", "comparisons": [{"qid": "BGJ9xpert9", "status": "PASS"}]}]})
            rc_nosha, sum_nosha = sal.sync_account_ledger(
                m, "aud-1", ledger_path=ledger, done_status_map={"B9": "已完成"}, receipt_path=receipt, audit_path=audit
            )
            self.assertEqual(rc_nosha, 2)
            self.assertEqual(sum_nosha["failed"][0]["reason"], "AUDIT_SHA_MISSING_OR_MISMATCH")

            # 别名 C9_1/b9 小写也必须严格受 B9 状态白名单拦截
            m_b9_lower = t / "m_lower.json"
            self._write_json(m_b9_lower, {
                "schema": "feishu-account-submission-manifest-v3",
                "account_name": "测试律师",
                "tables": [{"table_id": "b9", "items": [{"qid": "BGJ9xpert9", "record_id": "recB9", "manifest_sha256": sha1}]}],
            })
            with self.assertRaisesRegex(ValueError, "不允许目标状态"):
                sal.sync_account_ledger(
                    m_b9_lower, "aud-1", ledger_path=ledger, done_status_map={"b9": "废弃"}, receipt_path=receipt
                )

    def test_b8_and_reverted_status_and_profile_tenant_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            m = t / "m_b8.json"
            ledger = t / "b8_ledger.json"
            receipt = t / "state_b8.json"
            audit = t / "audit_b8.json"
            sha1 = "d" * 64
            m_bytes = self._write_json(m, {
                "schema": "feishu-account-submission-manifest-v3",
                "profile_id": "Profile 3",
                "account_name": "测试律师",
                "account_title": "豆包账号",
                "tables": [{"table_id": "B8", "items": [{"qid": "BGJ8xpert1", "manifest_sha256": sha1}]}],
            })
            self.assertTrue(hashlib.sha256(m_bytes).hexdigest())
            # B8 不得写入旧六七期台账
            with self.assertRaisesRegex(ValueError, "拒绝把九期"):
                sal.sync_account_ledger(m, "aud-1", ledger_path=sal.DEFAULT_LEDGER, done_status="返修完成", run_legacy_rebuild=False)
            self._write_json(ledger, {
                "records": [{"table_id": "B8", "qid": "BGJ8xpert1", "exec_status": "已上传飞书_状态回退待返修"}]
            })
            self._write_json(receipt, {
                "marked_done": {f"B8:BGJ8xpert1@{sha1}": {"manifest_sha256": sha1, "target_status": "返修完成"}},
            })
            self._write_json(audit, {
                "tables": [{"table_id": "B8", "comparisons": [{"qid": "BGJ8xpert1", "status": "PASS", "manifest_sha256": sha1, "expectedDone": "返修完成"}]}]
            })
            rc, summary = sal.sync_account_ledger(
                m, "aud-1", ledger_path=ledger, done_status_map={"B8": "返修完成"}, receipt_path=receipt, audit_path=audit
            )
            self.assertEqual(rc, 0)
            self.assertEqual(summary["updated"][0]["done_status"], "返修完成")

    def test_v25_filled_stage_then_marked_done_transition(self):
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            m = t / "m_b9.json"
            ledger = t / "pool_ledger.json"
            receipt = t / "state_filled.json"
            audit_pending = t / "audit_pending.json"
            audit_done = t / "audit_done.json"
            path = t / "tmp.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("案卷.pdf", b"pdf")
            digest = sal.sha256_file(path)
            path = path.rename(t / f"输入附件-{digest[:16]}.zip")
            file = {"name": path.name, "size_bytes": path.stat().st_size, "sha256": digest}
            source = "2" * 64
            archive_info = {
                **file, "format": "input-zip-v1", "source_kind": "direct_delivery_zip",
                "members": [{"name": "案卷.pdf", "size_bytes": 3, "sha256": hashlib.sha256(b"pdf").hexdigest()}],
            }
            payload = {"input_archive": archive_info, "source_manifest_sha256": source, "answers": [], "proofs": []}
            item_sha = hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            m_bytes = self._write_json(m, {
                "schema": "feishu-account-submission-manifest-v3",
                "profile_id": "Profile 6",
                "account_name": "EGW-博坤-测试",
                "account_title": "豆包账号",
                "tables": [{
                    "table_id": "B9",
                    "items": [{
                        "qid": "BGJ9xpert100",
                        "source_manifest_sha256": source,
                        "manifest_sha256": item_sha,
                        "expected_initial_status": "待返修",
                        "input_archive": archive_info,
                        "expected_input_files": [{**file, "path": str(path)}],
                    }],
                }],
            })
            m_sha = hashlib.sha256(m_bytes).hexdigest()
            self._write_json(ledger, {"records": [{"table_id": "B9", "qid": "BGJ9xpert100", "exec_status": "待提交飞书"}]})
            self._write_json(receipt, {
                "filled": {f"B9:BGJ9xpert100@{item_sha}": {"manifest_sha256": item_sha}},
                "verified_filled": {"EGW-博坤-测试": {f"B9@{m_sha}@待返修": {"manifest_sha256": m_sha, "target_status": "待返修", "profile_id": "Profile 6", "account_title": "豆包账号"}}},
            })
            self._write_json(audit_pending, {
                "tables": [{"table_id": "B9", "comparisons": [{"qid": "BGJ9xpert100", "status": "PASS", "manifest_sha256": item_sha, "expectedDone": "待返修"}]}]
            })
            rc1, s1 = sal.sync_account_ledger(m, "aud-fill", ledger_path=ledger, done_status_map={"B9": "返修完成"}, receipt_path=receipt, audit_path=audit_pending, stage="filled")
            self.assertEqual(rc1, 0)
            self.assertEqual(s1["updated"][0]["done_status"], "待返修")
            self.assertEqual(json.loads(ledger.read_text(encoding="utf-8"))["records"][0]["exec_status"], "已上传待改完成")

            # 后续获准改 返修完成 时，支持从 已上传待改完成 -> 已提交飞书
            self._write_json(receipt, {
                "marked_done": {f"B9:BGJ9xpert100@{item_sha}": {"manifest_sha256": item_sha, "target_status": "返修完成"}},
                "verified_accounts": {"EGW-博坤-测试": {f"B9@{m_sha}@返修完成": {"manifest_sha256": m_sha, "target_status": "返修完成", "profile_id": "Profile 6", "account_title": "豆包账号"}}},
            })
            self._write_json(audit_done, {
                "tables": [{"table_id": "B9", "comparisons": [{"qid": "BGJ9xpert100", "status": "PASS", "manifest_sha256": item_sha, "expectedDone": "返修完成"}]}]
            })
            rc2, s2 = sal.sync_account_ledger(m, "aud-done", ledger_path=ledger, done_status_map={"B9": "返修完成"}, receipt_path=receipt, audit_path=audit_done, stage="marked_done")
            self.assertEqual(rc2, 0)
            self.assertEqual(json.loads(ledger.read_text(encoding="utf-8"))["records"][0]["exec_status"], "已提交飞书")

    def test_v26_legacy_rejects_filled_scoped_key_and_audit_account_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            m = t / "m_v26.json"
            ledger = t / "ledger_v26.json"
            receipt = t / "state_v26.json"
            audit = t / "audit_v26.json"
            path = t / "tmp.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("案卷.pdf", b"pdf")
            digest = sal.sha256_file(path)
            path = path.rename(t / f"输入附件-{digest[:16]}.zip")
            file = {"name": path.name, "size_bytes": path.stat().st_size, "sha256": digest}
            source = "3" * 64
            archive_info = {
                **file, "format": "input-zip-v1", "source_kind": "direct_delivery_zip",
                "members": [{"name": "案卷.pdf", "size_bytes": 3, "sha256": hashlib.sha256(b"pdf").hexdigest()}],
            }
            payload = {"input_archive": archive_info, "source_manifest_sha256": source, "answers": [], "proofs": []}
            item_sha = hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            m_bytes = self._write_json(m, {
                "schema": "feishu-account-submission-manifest-v3",
                "profile_id": "Profile 3",
                "account_name": "EGW-九盈-谢德武",
                "account_title": "豆包账号",
                "tables": [{
                    "table_id": "B9",
                    "items": [{
                        "qid": "BGJ9xpert200",
                        "source_manifest_sha256": source,
                        "manifest_sha256": item_sha,
                        "expected_initial_status": "待返修",
                        "input_archive": archive_info,
                        "expected_input_files": [{**file, "path": str(path)}],
                    }],
                }],
            })
            m_sha = hashlib.sha256(m_bytes).hexdigest()
            self._write_json(ledger, {"records": [{"table_id": "B9", "qid": "BGJ9xpert200", "exec_status": "待提交飞书"}]})

            # 1) 旧台账拒绝 --stage filled
            with patch.object(sal, "DEFAULT_LEDGER", ledger):
                with self.assertRaisesRegex(ValueError, "旧台账不支持 --stage filled"):
                    sal.sync_account_ledger(m, "aud-1", ledger_path=ledger, stage="filled")

            # 2) scoped key lookup (profile_id::account_name::account_title) 无需旧 plain key
            scoped_key = "Profile 3::EGW-九盈-谢德武::豆包账号"
            self._write_json(receipt, {
                "filled": {f"B9:BGJ9xpert200@{item_sha}": {"manifest_sha256": item_sha}},
                "verified_filled": {
                    scoped_key: {f"B9@{m_sha}@待返修": {"manifest_sha256": m_sha, "target_status": "待返修", "profile_id": "Profile 3", "account_title": "豆包账号"}},
                    "EGW-九盈-谢德武": {f"B9@{m_sha}@待返修": {"manifest_sha256": m_sha, "target_status": "待返修", "profile_id": "Profile 3", "account_title": "谢德武"}},
                },
            })
            self._write_json(audit, {
                "profile_id": "Profile 3",
                "verified_account": "EGW-九盈-谢德武",
                "verified_title": "谢德武",
                "tables": [{"table_id": "B9", "comparisons": [{"qid": "BGJ9xpert200", "status": "PASS", "manifest_sha256": item_sha, "expectedDone": "待返修"}]}],
            })
            # 3) 单账号 audit 租户不匹配立即拒绝
            with self.assertRaisesRegex(ValueError, "盲审报告租户不匹配"):
                sal.sync_account_ledger(m, "aud-v26", ledger_path=ledger, done_status_map={"B9": "返修完成"}, receipt_path=receipt, audit_path=audit, stage="filled")

            self._write_json(audit, {
                "profile_id": "Profile 3",
                "verified_account": "EGW-九盈-谢德武",
                "verified_title": "豆包账号",
                "tables": [{"table_id": "B9", "comparisons": [{"qid": "BGJ9xpert200", "status": "PASS", "manifest_sha256": item_sha, "expectedDone": "待返修"}]}],
            })
            rc, summary = sal.sync_account_ledger(m, "aud-v26", ledger_path=ledger, done_status_map={"B9": "返修完成"}, receipt_path=receipt, audit_path=audit, stage="filled")
            self.assertEqual(rc, 0)
            self.assertEqual(summary["updated"][0]["done_status"], "待返修")


if __name__ == "__main__":
    unittest.main()
