"""被测对象：sync_account_ledger.py（E3-5 防误写六/七期旧台账、显式 --ledger、分表状态校验与逐行回执核对）。"""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

KIT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(KIT_DIR))
import sync_account_ledger as sal  # noqa: E402


class SyncAccountLedgerTest(unittest.TestCase):
    def _write_json(self, path: Path, obj: dict) -> bytes:
        raw = (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        path.write_bytes(raw)
        return raw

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
                sal.sync_account_ledger(m, "aud-1", ledger_path=ledger, done_status_map={"B9": "返修完成"}, receipt_path=receipt)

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
                    m_b9_lower, "aud-1", ledger_path=ledger, done_status_map={"b9": "返修完成"}, receipt_path=receipt
                )


if __name__ == "__main__":
    unittest.main()
