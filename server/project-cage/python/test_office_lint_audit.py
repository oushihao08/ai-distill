"""Unit tests for office_lint.py docProps scrubbing, input fanout/constant-branch audit, cell perturbation, and GB 32100/11643 code verification."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

import openpyxl
import docx

SCRIPT = Path(__file__).with_name("office_lint.py")


class OfficeLintAuditTest(unittest.TestCase):
    def test_scrub_docprops_cleans_openpyxl_wps_and_python_docx_template(self):
        with TemporaryDirectory() as tmp:
            xlsx_path = Path(tmp) / "book.xlsx"
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "核算表"
            ws["A1"] = 100
            ws["A2"] = "=A1*2"
            wb.save(xlsx_path)

            # Inject WPS Office Application tag to verify open-source LibreOffice alignment
            with ZipFile(xlsx_path, "r") as zin:
                raw_map = {n: zin.read(n) for n in zin.namelist()}
            raw_map["docProps/app.xml"] = (
                b'<?xml version="1.0" encoding="UTF-8"?>'
                b'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
                b"<Application>WPS Office</Application><AppVersion>3.1</AppVersion></Properties>"
            )
            with ZipFile(xlsx_path, "w") as zout:
                for n, data in raw_map.items():
                    zout.writestr(n, data)

            docx_path = Path(tmp) / "memo.docx"
            d = docx.Document()
            d.add_paragraph("核定意见正文。")
            d.save(docx_path)

            # Before scrub: warnings present on python-docx default file
            pre = subprocess.run(
                [sys.executable, "-B", str(SCRIPT), "--json", str(xlsx_path), str(docx_path)],
                capture_output=True,
                text=True,
                check=True,
            )
            pre_reports = json.loads(pre.stdout)
            self.assertTrue(len(pre_reports[1]["docprops"]["generator_warnings"]) > 0)

            # Run --write-cache --scrub-docprops
            scrub = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(SCRIPT),
                    "--write-cache",
                    "--scrub-docprops",
                    "--json",
                    str(xlsx_path),
                    str(docx_path),
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            post_reports = json.loads(scrub.stdout)
            for rep in post_reports:
                self.assertEqual(rep["docprops"]["application"], "LibreOffice/24.8")
                self.assertEqual(rep["docprops"]["generator_warnings"], [])
                self.assertNotEqual(rep["docprops"].get("created"), "2013-12-23T23:15:00Z")

    def test_audit_inputs_and_perturb_detect_dead_blue_inputs_constant_if_and_negative_reserve(self):
        with TemporaryDirectory() as tmp:
            xlsx_path = Path(tmp) / "model.xlsx"
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "参数总览"
            blue_font = openpyxl.styles.Font(color="0000FF")

            ws["C4"] = 500
            ws["C5"] = 200
            ws["C5"].font = blue_font  # active input
            ws["C12"] = 0.05
            ws["C12"].font = blue_font  # dead 0-fanout styled input!
            ws["C20"] = "=C4-C5"
            ws["C23"] = "=IF(C5>C4,0,0)"  # constant branch dummy formula!
            wb.save(xlsx_path)

            res = subprocess.run(
                [sys.executable, "-B", str(SCRIPT), "--write-cache", "--audit-inputs", "--json", str(xlsx_path)],
                capture_output=True,
                text=True,
                check=True,
            )
            report = json.loads(res.stdout)[0]
            audit = report["input_audit"]
            dead_refs = [f"{x['sheet']}!{x['cell']}" for x in audit["zero_fanout_styled_inputs"]]
            self.assertIn("参数总览!C12", dead_refs)
            self.assertNotIn("参数总览!C5", dead_refs)
            const_refs = [f"{x['sheet']}!{x['cell']}" for x in audit["constant_branch_formulas"]]
            self.assertIn("参数总览!C23", const_refs)

            # Perturb C5=800 -> C20 flips from +300 to -300
            pert = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(SCRIPT),
                    "--perturb",
                    "参数总览!C5=800",
                    "--json",
                    str(xlsx_path),
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            pert_report = json.loads(pert.stdout)[0]["perturbations"]
            self.assertEqual(pert_report["changed_formula_count"], 1)
            neg_refs = [f"{x['sheet']}!{x['cell']}" for x in pert_report["newly_negative_cells"]]
            self.assertIn("参数总览!C20", neg_refs)

    def test_verify_cn_codes_checks_gb32100_and_gb11643_and_skips_masked(self):
        with TemporaryDirectory() as tmp:
            md_path = Path(tmp) / "card.md"
            # Compute one valid GB 32100-2015 code and one valid GB 11643-1999 ID deterministically
            charset = "0123456789ABCDEFGHJKLMNPQRTUWXY"
            weights_uscc = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28]
            prefix17 = "91500105MA5U12345"
            total = sum(charset.index(ch) * w for ch, w in zip(prefix17, weights_uscc))
            valid_uscc = prefix17 + charset[(31 - (total % 31)) % 31]

            weights_id = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
            map_id = "10X98765432"
            id17 = "50010319831104282"
            valid_id = id17 + map_id[sum(int(c) * w for c, w in zip(id17, weights_id)) % 11]

            md_path.write_text(
                "\n".join(
                    [
                        f"合法信用代码：{valid_uscc}",
                        f"合法身份证号：{valid_id}",
                        "已脱敏掩码：91500105****872130 与 5001031983****2826",
                        "错位信用代码：915001056608872130",
                        "错位身份证号：500103198311042826",
                    ]
                ),
                encoding="utf-8",
            )
            res = subprocess.run(
                [sys.executable, "-B", str(SCRIPT), "--verify-cn-codes", "--json", str(md_path)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 1)
            rep = json.loads(res.stdout)[0]["cn_code_verification"]
            self.assertEqual(rep["valid_count"], 2)
            self.assertEqual(rep["invalid_count"], 2)
            invalid_codes = {x["code"] for x in rep["invalid_codes"]}
            self.assertEqual(invalid_codes, {"915001056608872130", "500103198311042826"})


if __name__ == "__main__":
    unittest.main()
