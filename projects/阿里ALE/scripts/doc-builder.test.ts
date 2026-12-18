/**
 * Tests the three Skill document builders' file syntax, text preservation and page geometry.
 * No model calls or semantic scoring. Fixtures are temporary and never enter Skill inputs.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const builderPaths = ['legal', 'life_science', 'manufacturing'].map((domain) =>
  resolve(import.meta.dir, `../skills/${domain}/assets/ale_doc_builder.py`),
);

test('contract template CSV readers accept equivalent column order and reject duplicate headers', () => {
  const root = resolve(import.meta.dir, '../skills');
  const result = spawnSync('python3', ['-B', '-c', `
import ast, csv, tempfile
from pathlib import Path
root = Path(${JSON.stringify(root)})
cases = [
    ('legal', '法律任务包与契约模版.md', '_read_exact_csv'),
    ('life_science', '生命科学任务包与契约模版.md', '_read_delimited'),
    ('manufacturing', '制造任务包与契约模版.md', '_read_exact_csv'),
]
with tempfile.TemporaryDirectory(prefix='ale-template-columns-') as tmp:
    path = Path(tmp)/'data.csv'
    for domain, filename, function in cases:
        text = (root/domain/'assets'/filename).read_text()
        code = text.split('\x60\x60\x60python\\n')[1].split('\x60\x60\x60', 1)[0]
        tree = ast.parse(code)
        node = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == function)
        namespace = {'Path': Path, 'csv': csv}
        exec(compile(ast.Module(body=[node], type_ignores=[]), filename, 'exec'), namespace)
        path.write_text('amount,id\\n12,A\\n')
        ok, rows = namespace[function](path, ['id', 'amount'])
        assert ok and rows == [{'amount': '12', 'id': 'A'}]
        path.write_text('id,id\\nA,B\\n')
        assert namespace[function](path, ['id', 'amount'])[0] is False
`], { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

test('template parsers reject malformed rows and duplicate keys, preserving finite integer equivalence', () => {
  const root = resolve(import.meta.dir, '../skills');
  const result = spawnSync('python3', ['-B', '-c', `
import tempfile
from pathlib import Path
root = Path(${JSON.stringify(root)})
with tempfile.TemporaryDirectory(prefix='ale-parser-contract-') as tmp:
    path = Path(tmp)/'data.csv'
    for template in root.glob('*/assets/*模版.md'):
        code = template.read_text().split('\x60\x60\x60python\\n')[1].split('\x60\x60\x60', 1)[0]
        ns = {}
        exec(compile(code, str(template), 'exec'), ns)
        for reader in [ns['_read_exact_csv'], ns['_read_delimited']]:
            for malformed in ['id,value\\nA\\n', 'id,value\\nA,1,2\\n', 'id,id\\nA,B\\n', 'id,value\\n"unclosed']:
                path.write_text(malformed)
                assert reader(path, ['id', 'value'])[0] is False
        index = ns['_index_unique_rows']
        assert index([{'id':'A', 'value':'1'}], ['id'])[('A',)]['value'] == '1'
        for rows in [[{'id':'A'}, {'id':'A'}], [{'id':''}], [{'value':'1'}]]:
            try:
                index(rows, ['id'])
            except (ValueError, KeyError):
                pass
            else:
                raise AssertionError('invalid business key accepted')
        load = ns['_load_unique_json']
        assert load('{"value":15.0}')['value'] == 15
        for raw in ['{"a":1,"a":2}', '{"x":{"a":1,"a":2}}', '{"x":NaN}', '{"x":Infinity}']:
            try:
                load(raw)
            except ValueError:
                pass
            else:
                raise AssertionError('invalid JSON accepted')
        integer = ns['_finite_integer']
        for value in [15, 15.0, '15.0', ns['Decimal']('15.000')]:
            assert integer(value) == 15
        for value in [15.1, '15.01', float('nan'), float('inf'), '-Infinity', True, None]:
            try:
                integer(value)
            except ValueError:
                pass
            else:
                raise AssertionError('non-integral/non-finite value accepted')
`], { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

test('template no-argument verifier wrapper fails closed for process and report failures', () => {
  const root = resolve(import.meta.dir, '../skills');
  const result = spawnSync('python3', ['-B', '-c', `
import json, os, subprocess, tempfile
from pathlib import Path
root = Path(${JSON.stringify(root)})
with tempfile.TemporaryDirectory(prefix='ale-wrapper-contract-') as tmp:
    base = Path(tmp)
    for template in root.glob('*/assets/*模版.md'):
        work = base/template.parent.parent.name
        work.mkdir()
        shell = template.read_text().split('\x60\x60\x60bash\\n')[1].split('\x60\x60\x60', 1)[0]
        (work/'test.sh').write_text(shell)
        (work/'rubric.json').write_text(json.dumps({'criteria':[{'criterion_id':'C01'}]}))
        env = dict(os.environ, ALE_VERIFIER_LOG_DIR=str(work/'logs'), ALE_WORKSPACE_DIR=str(work/'workspace'))
        report = {'status':'GRADED', 'success':True, 'key_gates_passed':True, 'normalized_score':1.0, 'items':[{'criterion_id':'C01'}]}
        cases = [(0, report, '1.000000'), (1, report, '0.000000'), (0, dict(report, items=[]), '0.000000'), (0, dict(report, normalized_score=float('nan')), '0.000000'), (0, 'invalid-json', '0.000000'), (0, None, '0.000000')]
        for exit_code, body, expected in cases:
            source = 'import sys\\nfrom pathlib import Path\\n'
            if body is not None:
                content = body if isinstance(body, str) else json.dumps(body)
                source += 'Path(sys.argv[sys.argv.index("--output")+1]).write_text(' + repr(content) + ')\\n'
            source += 'raise SystemExit(' + str(exit_code) + ')\\n'
            (work/'grade.py').write_text(source)
            subprocess.run(['bash', str(work/'test.sh')], env=env, capture_output=True)
            assert (work/'logs/reward.txt').read_text().strip() == expected
            metrics = json.loads((work/'logs/metrics.json').read_text())
            assert metrics['reward'] == int(expected == '1.000000')
`], { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});

function runPython(builderPath: string, body: string) {
  const script = `
import importlib.util, tempfile, zipfile, re, subprocess
from pathlib import Path
from xml.etree import ElementTree as ET
spec = importlib.util.spec_from_file_location('builder', ${JSON.stringify(builderPath)})
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
with tempfile.TemporaryDirectory(prefix='ale-doc-builder-') as tmp:
    out = Path(tmp)
${body.split('\n').map((line) => `    ${line}`).join('\n')}
`;
  const result = spawnSync('python3', ['-B', '-c', script], { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
}

test('all three Skills receive identical maintained builder bytes', () => {
  expect(readFileSync(builderPaths[0])).toEqual(readFileSync(builderPaths[1]));
  expect(readFileSync(builderPaths[0])).toEqual(readFileSync(builderPaths[2]));
});

for (const builderPath of builderPaths) {
  describe(builderPath, () => {
    test('DOCX is a valid ZIP/XML package and preserves escaped paragraph text', () => {
      runPython(builderPath, `
path = builder.write_prose_docx(out/'nested'/'sample.docx', '标题 & <A>', [('章节', ['甲 < 乙 & 丙', '第二段'])])
with zipfile.ZipFile(path) as archive:
    assert archive.testzip() is None
    for name in archive.namelist():
        ET.fromstring(archive.read(name))
    document = ET.fromstring(archive.read('word/document.xml'))
    ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
    assert [node.text for node in document.findall('.//w:t', ns)] == ['标题 & <A>', '章节', '甲 < 乙 & 丙', '第二段']
`);
    });

    test('an oversized paired block paginates and preserves all source lines', () => {
      runPython(builderPath, `
left = [f'左侧记录{i:03d}完整数据' for i in range(200)]
right = [f'右侧记录{i:03d}核对资料' for i in range(170)]
path = builder.write_newspaper_two_column_pdf(out/'long.pdf', '分页核对', [('\\n'.join(left), '\\n'.join(right))])
raw = path.read_bytes().decode('latin1')
assert len(re.findall(r'/Type /Page ', raw)) == 4
positions = re.findall(r'1 0 0 1 ([0-9.]+) ([0-9.]+) Tm', raw)
assert all(36 <= float(x) <= 304 and 60 <= float(y) <= 810 for x, y in positions)
for mode in [[], ['-layout']]:
    extracted = subprocess.check_output(['pdftotext', *mode, str(path), '-'], text=True)
    compact = re.sub(r'\\s+', '', extracted)
    assert all(line in compact for line in left + right)
`);
    });

    test('wide lines wrap without loss and long titles remain inside pages', () => {
      runPython(builderPath, `
title = '标题完整性' * 90
value = '甲乙丙丁' * 90
path = builder.write_newspaper_two_column_pdf(out/'wrap.pdf', title, [(value, '')])
raw = path.read_bytes().decode('latin1')
hex_strings = re.findall(r'Tm <([0-9A-F]+)> Tj', raw)
decoded = [bytes.fromhex(value).decode('utf-16-be') for value in hex_strings]
text = ''.join(part for part in decoded if not re.fullmatch(r'第[0-9]+页', part))
assert text == title + value
assert all(float(y) >= 60 for y in re.findall(r'1 0 0 1 [0-9.]+ ([0-9.]+) Tm', raw))
ascii_lines = builder._wrap_cjk_lines('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' * 3)
assert ''.join(ascii_lines) == 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' * 3
assert all(len(line) <= 22 for line in ascii_lines)
`);
    });

    test('empty input and block-count compatibility produce valid page trees', () => {
      runPython(builderPath, `
empty = builder.write_newspaper_two_column_pdf(out/'empty.pdf', '', [])
assert b'/Count 1' in empty.read_bytes()
subprocess.check_output(['pdfinfo', str(empty)])
pairs = [('左', '右')] * 5
limited = builder.write_newspaper_two_column_pdf(out/'limited.pdf', '标题', pairs, blocks_per_page=2)
assert b'/Count 3' in limited.read_bytes()
`);
    });

    test('invalid block limits fail explicitly before writing a PDF', () => {
      runPython(builderPath, `
for limit in [0, -1, 1.5, True]:
    target = out/'invalid.pdf'
    try:
        builder.write_newspaper_two_column_pdf(target, '标题', [], blocks_per_page=limit)
    except ValueError:
        pass
    else:
        raise AssertionError(f'accepted invalid limit: {limit}')
    assert not target.exists()
`);
    });
  });
}
