"""Test TEXT number formats and the on-disk OOXML cache/verification boundary."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from office_lint_v2 import UnsupportedTextFormat, excel_text

SCRIPT = Path(__file__).with_name('office_lint_v2.py')
NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'


def make_formula_book(path, formulas):
    # The linter reads these standard workbook, relationship and worksheet parts.
    workbook = f'<workbook xmlns="{NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet" sheetId="1" r:id="rId1"/></sheets></workbook>'
    rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>'
    sheet = ET.Element('worksheet', xmlns=NS)
    sheet_data = ET.SubElement(sheet, 'sheetData')
    for n, formula in enumerate(formulas, 1):
        row = ET.SubElement(sheet_data, 'row', r=str(n))
        cell = ET.SubElement(row, 'c', r=f'A{n}', t='str')
        ET.SubElement(cell, 'f').text = formula
        ET.SubElement(cell, 'v').text = 'old nonempty cache'
    with ZipFile(path, 'w') as archive:
        archive.writestr('xl/workbook.xml', workbook)
        archive.writestr('xl/_rels/workbook.xml.rels', rels)
        archive.writestr('xl/worksheets/sheet1.xml', ET.tostring(sheet, encoding='utf-8'))


class ExcelTextTest(unittest.TestCase):
    def test_supported_formats(self):
        for value, fmt, expected in [
            (1627.3200000000652, '#,##0.00', '1,627.32'), (9590, '#,##0.00', '9,590.00'),
            (0, '0.00', '0.00'), (0.125, '0.00%', '12.50%'), (0.125, '0%', '13%'),
            (-1234.505, '#,##0.00;(#,##0.00);"-"', '(1,234.51)'),
            (0, '#,##0.00;(#,##0.00);"-"', '-'), (1, '0";元"', '1;元'),
            ('2017-01-06T00:00:00', 'aaaa', '星期五'), ('2017-01-06', 'aaaa', '星期五'),
            (1.20, '0.0#', '1.2'), (1000, '#,##0.##', '1,000'), (.3, '#.##', '.3'),
            (0, '#.##', ''), (-0.001, '#.##', ''), (1, '0.0#', '1.0'),
            (9590, '#,##0.00_);(#,##0.00)', '9,590.00 '), (-9590, '#,##0.00_);(#,##0.00)', '(9,590.00)'),
            (42741, 'mmm', '1月'), (42741, 'mmmm', '一月'), (42741, '[$-409]mmmm', 'January'),
            (42741, 'aaaa', '星期五'), (42741, 'dddd', '星期五'), (42741, '[$-409]dddd', 'Friday'),
            (42741, 'yyyy-mm-dd', '2017-01-06'), (42741, 'yyyy"年"m"月"d"日"', '2017年1月6日'),
        ]:
            with self.subTest(value=value, format=fmt):
                self.assertEqual(excel_text(value, fmt), expected)

    def test_verified_disk_cache_including_dependent_cell(self):
        with TemporaryDirectory() as work:
            path = Path(work) / 'fixture.xlsx'
            make_formula_book(path, ['TEXT(9590,"#,##0.00")', '"金额："&A1'])
            result = subprocess.run([sys.executable, SCRIPT, '--json', '--write-cache', path], capture_output=True, check=True)
            report = json.loads(result.stdout)[0]
            self.assertEqual(report['sheets'][0]['stale_cache_cells'], [])
            self.assertEqual(report['sheets'][0]['missing_cache_count'], 0)
            with ZipFile(path) as archive:
                sheet = ET.fromstring(archive.read('xl/worksheets/sheet1.xml'))
                self.assertEqual([v.text for v in sheet.findall('.//{*}v')], ['9,590.00', '金额：9,590.00'])

    def test_unknown_format_preserves_file_and_is_not_masked_by_iferror(self):
        with TemporaryDirectory() as work:
            path = Path(work) / 'unknown.xlsx'
            make_formula_book(path, ['TEXT(7,"0.00")', 'IFERROR(TEXT(42741,"[>10]0;0.00"),"fallback")', '"x"&A2'])
            before = path.read_bytes()
            for mode in ([], ['--write-cache']):
                result = subprocess.run([sys.executable, SCRIPT, '--json', *mode, path], capture_output=True)
                self.assertEqual(result.returncode, 2)
                report = json.loads(result.stdout)[0]
                if mode:
                    self.assertEqual(report['status'], 'UNSUPPORTED_TEXT_FORMAT')
                    self.assertIn('Sheet!A2', report['detail'])
                else:
                    self.assertEqual(report['status'], 'UNVERIFIED_FORMAT')
                    self.assertEqual(report['unverified_formula_count'], 2)
                    found = report['sheets'][0]['unverified_formula_cells']
                    self.assertEqual([f['cell'] for f in found], ['A2', 'A3'])
                    self.assertTrue(all(f['stored_value'] == 'old nonempty cache' for f in found))
                self.assertEqual(path.read_bytes(), before)
        for value, fmt in [(1, '[>10]0;0.00'), (42741, '[h]:mm:ss'), (2, '0.0E+00')]:
            with self.subTest(format=fmt), self.assertRaises(UnsupportedTextFormat):
                excel_text(value, fmt)


if __name__ == '__main__':
    unittest.main()
