/**
 * 步骤 4 Gemini 云端题包接收。只读本地 ZIP，逐件核对冻结输入并还原项目草稿。
 * 仅由项目子进程工具暂存并清理输出，不展开 ZIP 或执行包内代码。调用方继续执行 Schema 和 validateDraft。
 */
import {isDeepStrictEqual} from 'node:util';
import {
  type AleExpertBinaryFileSpec, compareTopRubric, extractAleExpertPackage, isSafeRelativePath, sha256Hex,
  runSubprocessCmd, stripLeadingOutputDir, stripLeadingStarterDir, validateAleExpertPackageShell,
} from '../../../projects/ALE专家出题/scripts/contracts';
import {parseReferenceFiles} from '../../../shared/reference-files';

type Material = {id:string; name:string; sha256:string};
type Archive = {hashes:Record<string,string>; json:Record<string,string>};
const aleResult = '04_package_manifest/ale_expert_package.json';

// 只返回文件摘要和白名单 JSON 文本，逐块解压、校验 CRC。
const inspectZip = String.raw`
import hashlib, json, os, stat, sys, unicodedata, zipfile
os.fchmod(sys.stdout.fileno(), 0o600)
os.fchmod(sys.stderr.fileno(), 0o600)

def require(ok, reason):
    if not ok:
        raise ValueError(reason)

limit = 128 * 1024 * 1024
wanted = set(sys.argv[2:])
hashes, payload, seen = {}, {}, set()
with os.fdopen(os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
    st = os.fstat(source.fileno())
    require(stat.S_ISREG(st.st_mode) and st.st_size <= limit, 'invalid ZIP or over 128 MiB')
    with zipfile.ZipFile(source) as archive:
        entries = archive.infolist()
        require(len(entries) <= 512 and sum(e.file_size for e in entries) <= limit, 'ZIP limits exceeded')
        for entry in entries:
            name = entry.filename
            path = name[:-1] if entry.is_dir() else name
            require(name == entry.orig_filename and '\\' not in path and ':' not in path and
                    not any(ord(c) < 32 or ord(c) == 127 for c in path) and
                    all(p not in ('', '.', '..') for p in path.split('/')), 'unsafe ZIP path')
            key = unicodedata.normalize('NFC', path).casefold()
            require(key not in seen, 'duplicate ZIP path')
            seen.add(key)
            kind = stat.S_IFMT(entry.external_attr >> 16)
            require(kind in (0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG), 'unsafe ZIP entry')
            require(not entry.flag_bits & 1 and entry.compress_type in (0, 8), 'unsupported ZIP compression')
            if entry.is_dir():
                require(not entry.file_size, 'invalid ZIP directory')
                continue
            digest = hashlib.sha256()
            data = bytearray()
            with archive.open(entry) as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(chunk)
                    if name in wanted:
                        data.extend(chunk)
            hashes[name] = digest.hexdigest()
            if name in wanted:
                payload[name] = data.decode('utf-8-sig')
print(json.dumps(dict(hashes=hashes, json=payload), ensure_ascii=False))
`;

async function inspect(zipPath:string):Promise<Archive> {
  const files = [aleResult, 'result.json', 'input_material_manifest.json',
    '01_public_task/input_material_manifest.json', '03_rubric/rubric_8col.json'];
  // Bun 测试进程在 macOS 上可能丢失子进程管道输出。沿用 ALE 的文件式 stdio 与超时清理。
  // runSubprocessCmd 识别 -B -c 后使用文件式 stdio，避免 Bun 管道丢失大包输出。
  const {status,stdout,stderr} = await runSubprocessCmd('python3', ['-B','-c',inspectZip,zipPath,...files],{
    cwd:'/',env:{PATH:process.env.PATH,PYTHONNOUSERSITE:'1',PYTHONUTF8:'1'}
  });
  if (status !== 0 || !stdout) {
    const message = stderr.trim().split('\n').at(-1);
    throw new Error('Gemini 题包 ZIP 读取失败：' + (message?.slice(0,150) || '文件、容量或 Python 3 环境异常'));
  }
  return JSON.parse(stdout);
}

function checkManifest(value:unknown, materials:Material[]) {
  if (!Array.isArray(value) || value.length !== materials.length ||
      materials.some(({id,name,sha256},i) => value[i]?.filename !== name || value[i]?.sha256 !== sha256 ||
        (value[i].id !== undefined && value[i].id !== id))) {
    throw new Error('Gemini 输入清单与冻结材料 ID、文件名、顺序或 SHA-256 不一致');
  }
}

function checkCopies(archive:Archive, prefix:string, expected:Map<string,string>, required:boolean) {
  const entries = Object.keys(archive.hashes).filter(path => path.startsWith(prefix));
  if (!required && !entries.length) return;
  if (entries.length !== expected.size ||
      entries.some(path => expected.get(path.slice(prefix.length)) !== archive.hashes[path])) {
    throw new Error('Gemini 题包文件集合或 SHA-256 不一致：' + prefix);
  }
}

function embeddedHashes(files:AleExpertBinaryFileSpec[], relative:(path:string)=>string) {
  const hashes = new Map<string,string>();
  for (const file of files) {
    const path = relative(file.path);
    if (!isSafeRelativePath(file.path) || file.path.includes(':') || file.path !== file.path.trim() ||
        !isSafeRelativePath(path) || hashes.has(path)) {
      throw new Error('ALE 内嵌文件路径无效或重复');
    }
    const bytes = Buffer.from(file.content_base64,'base64');
    const hash = sha256Hex(bytes);
    if (!bytes.length || bytes.toString('base64') !== file.content_base64 || file.sha256 !== hash) {
      throw new Error('ALE 内嵌文件与声明的 Base64 或 SHA-256 不一致');
    }
    hashes.set(path,hash);
  }
  return hashes;
}

function normalizeAle(draft:Record<string,any>, archive:Archive, materials:Material[], split:boolean) {
  if (draft.ale_expert_package !== undefined || draft.rubric?.[0]?.metadata?.ale_expert_package !== undefined) {
    throw new Error('ALE 项目载荷须仅放在 answer_approach');
  }
  const {pkg} = extractAleExpertPackage({answer_approach:draft.answer_approach});
  const shell = validateAleExpertPackageShell(pkg);
  if (!shell.passed || pkg.schema_version !== 'ale_expert_v1' || pkg.domain_l1 !== '法律') {
    throw new Error('Gemini 返回的 ALE 法律契约不符：' + (shell.issues[0]?.split(':')[0] ?? '版本或领域错误'));
  }
  checkManifest(pkg.input_material_manifest, materials);
  const rubric = archive.json['03_rubric/rubric_8col.json'];
  if (!compareTopRubric(draft.rubric, pkg).consistent ||
      (rubric !== undefined && !isDeepStrictEqual(JSON.parse(rubric),pkg.rubric_items))) {
    throw new Error('ALE 评分表与内嵌评分项不一致');
  }
  const refs = embeddedHashes(pkg.reference_files, stripLeadingOutputDir);
  const starters = embeddedHashes(pkg.starter_project_files ?? [], stripLeadingStarterDir);
  checkCopies(archive, '02_reference_answer/reference_files/', refs, split);
  checkCopies(archive, '01_public_task/starter_project_files/', starters, false);
  if (archive.hashes['02_reference_answer/reference_answer.md'] &&
      sha256Hex(draft.reference_answer) !== archive.hashes['02_reference_answer/reference_answer.md']) {
    throw new Error('ALE 标答正文与交回文件不一致');
  }
  if (typeof draft.question !== 'string') {
    const question = draft.question;
    if (question?.['任务说明'] !== pkg.task_overview || question?.['具体要求'] !== pkg.detailed_requirements) {
      throw new Error('ALE 题面字段与内嵌载荷不一致');
    }
    draft.question = '任务说明\n' + pkg.task_overview + '\n\n具体要求\n' + pkg.detailed_requirements;
  }
}

export async function readGeminiPackage(zipPath:string, project:string, materials:Material[]):Promise<Record<string,any>> {
  const ale = project === 'ALE专家出题';
  if (!ale && project !== '豆包高经济价值') throw new Error('未登记该项目的 Gemini 收件格式');
  const expected = new Map(materials.map(m => [m.name,m.sha256]));
  if (!materials.length || expected.size !== materials.length ||
      materials.some(m => !m.id || !isSafeRelativePath(m.name) || m.name.includes('/') || !/^[a-f0-9]{64}$/.test(m.sha256))) {
    throw new Error('Gemini 冻结材料标识、文件名或 SHA-256 无效');
  }
  const archive = await inspect(zipPath);
  const split = archive.json[aleResult] !== undefined;
  if (split && (!ale || archive.json['result.json'] !== undefined)) throw new Error('Gemini 项目不符或存在多个题包入口');
  const raw = archive.json[split ? aleResult : 'result.json'];
  if (!raw) throw new Error('Gemini 题包缺少项目 result.json');
  const draft = JSON.parse(raw);
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('Gemini 草稿须为 JSON 对象');

  const manifest = archive.json['input_material_manifest.json'];
  const publicManifest = archive.json['01_public_task/input_material_manifest.json'];
  if (manifest !== undefined) checkManifest(JSON.parse(manifest),materials);
  if (publicManifest !== undefined) checkManifest(JSON.parse(publicManifest),materials);
  checkCopies(archive,'01_public_task/input/',expected,split);
  checkCopies(archive,'input/',expected,!ale && manifest === undefined);

  const ids = [...new Set(materials.map(m => m.id))];
  for (const provided of [draft.attachment_ids, draft.question?.attachment_ids]) {
    if (provided !== undefined && !isDeepStrictEqual(provided,ids) && !isDeepStrictEqual(provided,[...expected.keys()])) {
      throw new Error('Gemini 草稿附件与冻结清单不符');
    }
  }
  if (ale) normalizeAle(draft,archive,materials,split);
  else if (draft.reference_files !== undefined) parseReferenceFiles(draft.reference_files, draft.reference_answer);
  if (draft.task_form !== undefined) {
    if (draft.task_form !== 'single_round' || !draft.header ||
        (draft.header.task_form !== undefined && draft.header.task_form !== draft.task_form)) {
      throw new Error('Gemini 任务形式与表头不一致');
    }
    draft.header.task_form = draft.task_form;
    delete draft.task_form;
  }
  draft.attachment_ids = ids;
  return draft;
}
