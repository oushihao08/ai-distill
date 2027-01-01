// 零重渲直接交付包 -> submission-kit v3 manifest 确定性适配器。
// 职责：
//   1. 直接校验并解包已验收的 *-直接交付包.zip 与 *-AI证明材料.zip（严禁重新走 LibreOffice/PDF 渲染）；
//   2. 强制全题必带 AI证明材料 ZIP（缺证明的题目进 summary.pendingProof，绝不静默 skip）；
//   3. 对库内新版池（P8池*/P9池*）强制校验 1:1 不可变 pool_binding_plan.json 及 Office core.xml dc:creator 署名一致；
//   4. 对齐 feishu_submit.mjs / sync_account_ledger.py 的 input-zip-v1 与 orderedJsonValue 摘要契约，
//      产出独占版本化 outDir（.preflight_version.json）及按真实 (profile_id, account_name, account_title) 组织的 account_<slug>.json。
// 副作用：仅在非 --dry-run 时写入全新 --out-dir（0600/0700 普通单链接文件，禁软/硬链接）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { canonicalJson } from "../../../../shared/workflow-config.ts";
import { assertAttachmentBudget } from "../../../../server/publishing/input-archives.ts";
import {
  TABLE_COORDS,
  normalizeTableKey,
  classifyRowEligibility,
  prepareVersionedOutDir,
  writeFileVerified,
  PROOF_FIELD_LONG_NAME,
  PASS_STATUSES,
  REPAIRABLE_STATUSES,
  type TableKey,
} from "./preflight_export.ts";

const BANNED_GENERIC_TASK_TYPES = new Set([
  "法律分析与咨询",
  "文书起草与审查",
  "合规审查与风险评估",
  "案例检索与研究",
  "争议解决策略",
  "其他",
  "法务、合规与交易支持",
  "法律服务",
]);

const EXPECTED_TEXT_FIELDS = ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"] as const;
const INNER_PROOF_ZIP_DEFAULT = "AI证明材料（返修时提供对应数据原始资料截图）.zip";

const sha256 = (buf: Buffer | Uint8Array | string) =>
  crypto.createHash("sha256").update(buf).digest("hex");

const nfc = (s: string) => String(s || "").normalize("NFC");

const sanitizeSlug = (s: string) =>
  String(s || "item").replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "") || "item";

const orderedJsonValue = (value: any): any => {
  if (Array.isArray(value)) return value.map(orderedJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, orderedJsonValue(value[k])]));
  }
  return value;
};

interface ProofIndexEntry {
  outerZip: string;
  innerPath: string;
  innerName: string;
  sizeBytes: number;
  prefix: string;
}

interface PoolBindingEntry {
  pool_prefix: string;
  profile_id: string;
  account_name: string;
  account_title: string;
  ledger_account_name: string;
  real_name?: string;
  table_id: string;
  qid: string;
  record_id?: string;
  proof_zip?: string;
  done_status?: string;
}

interface IdentityEntry {
  profile_id: string;
  account_name: string;
  account_title: string;
  real_name?: string;
  ledger_account_name?: string;
  status?: number;
}

export interface PackOptions {
  deliveryZips: string[];
  proofZips: string[];
  liveRosterPath?: string;
  identityRegistryPath?: string;
  poolBindingPath?: string;
  outDir: string;
  dryRun?: boolean;
  maxCellChars?: number;
  requireLiveRoster?: boolean;
  allowEmptyProofInDryRun?: boolean;
}

function pyExec(script: string, args: string[]): any {
  const res = spawnSync("python3", ["-I", "-B", "-c", script, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Python ZIP helper failed (exit=${res.status}): ${res.stderr.slice(0, 500)}`);
  }
  return JSON.parse(res.stdout);
}

function indexProofZips(proofZips: string[]): Map<string, ProofIndexEntry> {
  const map = new Map<string, ProofIndexEntry>();
  if (!proofZips.length) return map;
  const script = `
import json, sys, zipfile, posixpath
out = []
for zp in sys.argv[1:]:
    with zipfile.ZipFile(zp, 'r') as z:
        bad = z.testzip()
        if bad is not None:
            raise SystemExit(f'CORRUPT_OUTER_PROOF_ZIP:{zp}:{bad}')
        for info in z.infolist():
            name = info.filename
            if info.is_dir() or '__MACOSX' in name or posixpath.basename(name) == '.DS_Store':
                continue
            if not name.lower().endswith('.zip'):
                continue
            parts = [p for p in name.split('/') if p]
            if len(parts) < 2:
                continue
            prefix = parts[-2]
            out.append({
                'outerZip': zp,
                'innerPath': name,
                'innerName': parts[-1],
                'sizeBytes': info.file_size,
                'prefix': prefix,
            })
print(json.dumps(out, ensure_ascii=False))
`;
  const rows: ProofIndexEntry[] = pyExec(script, proofZips);
  for (const r of rows) {
    const key = nfc(r.prefix);
    if (map.has(key)) {
      throw new Error(`DUPLICATE_PROOF_PREFIX: ${key} found in both ${map.get(key)!.outerZip} and ${r.outerZip}`);
    }
    map.set(key, r);
  }
  return map;
}

function extractProofZipVerified(entry: ProofIndexEntry, destDir: string): { name: string; path: string; size_bytes: number; sha256: string; jpg_count: number } {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const destPath = path.join(destDir, entry.innerName);
  const script = `
import hashlib, io, json, os, posixpath, sys, zipfile
outer_zip, inner_path, dest_path = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(outer_zip, 'r') as oz:
    data = oz.read(inner_path)
if not data:
    raise SystemExit('EMPTY_PROOF_ZIP')
with zipfile.ZipFile(io.BytesIO(data), 'r') as iz:
    bad = iz.testzip()
    if bad is not None:
        raise SystemExit(f'CORRUPT_INNER_PROOF_ZIP:{bad}')
    files = [i for i in iz.infolist() if not i.is_dir()]
    junk = [i.filename for i in files if '__MACOSX' in i.filename or posixpath.basename(i.filename) == '.DS_Store']
    if junk:
        raise SystemExit(f'JUNK_IN_PROOF_ZIP:{junk[:3]}')
    jpgs = [i for i in files if i.filename.lower().endswith(('.jpg', '.jpeg'))]
    if not jpgs:
        raise SystemExit('NO_JPG_IN_PROOF_ZIP')
digest = hashlib.sha256(data).hexdigest()
if os.path.exists(dest_path):
    with open(dest_path, 'rb') as f:
        if hashlib.sha256(f.read()).hexdigest() != digest:
            raise SystemExit('PROOF_DEST_DIGEST_MISMATCH')
else:
    fd = os.open(dest_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)
print(json.dumps({'size_bytes': len(data), 'sha256': digest, 'jpg_count': len(jpgs)}))
`;
  const res = pyExec(script, [entry.outerZip, entry.innerPath, destPath]);
  return { name: entry.innerName, path: destPath, size_bytes: res.size_bytes, sha256: res.sha256, jpg_count: res.jpg_count };
}

function inspectProofOnly(entry: ProofIndexEntry): { size_bytes: number; sha256: string; jpg_count: number } {
  const script = `
import hashlib, io, json, posixpath, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as oz:
    data = oz.read(sys.argv[2])
if not data:
    raise SystemExit('EMPTY_PROOF_ZIP')
with zipfile.ZipFile(io.BytesIO(data), 'r') as iz:
    bad = iz.testzip()
    if bad is not None:
        raise SystemExit(f'CORRUPT_INNER_PROOF_ZIP:{bad}')
    files = [i for i in iz.infolist() if not i.is_dir()]
    junk = [i.filename for i in files if '__MACOSX' in i.filename or posixpath.basename(i.filename) == '.DS_Store']
    if junk:
        raise SystemExit(f'JUNK_IN_PROOF_ZIP:{junk[:3]}')
    jpgs = [i for i in files if i.filename.lower().endswith(('.jpg', '.jpeg'))]
    if not jpgs:
        raise SystemExit('NO_JPG_IN_PROOF_ZIP')
print(json.dumps({'size_bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), 'jpg_count': len(jpgs)}))
`;
  return pyExec(script, [entry.outerZip, entry.innerPath]);
}

interface DeliveryZipInspect {
  prefix: string;
  fields: Record<string, string>;
  inputZipName: string;
  inputZipSize: number;
  inputZipSha256: string;
  inputMembers: Array<{ name: string; size_bytes: number; sha256: string }>;
  refs: Array<{ name: string; zipPath: string; size_bytes: number; sha256: string; creator: string; lastModifiedBy: string; pdfAuthor: string }>;
}

function inspectDeliveryZip(zipPath: string, extractRoot?: string): DeliveryZipInspect {
  const base = path.basename(zipPath);
  const suffix = "-直接交付包.zip";
  if (!base.endsWith(suffix)) {
    throw new Error(`INVALID_DELIVERY_ZIP_NAME: ${base}`);
  }
  const prefix = base.slice(0, -suffix.length);
  const script = `
import hashlib, html, io, json, os, posixpath, re, sys, zipfile
zp, extract_root = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zp, 'r') as z:
    bad = z.testzip()
    if bad is not None:
        raise SystemExit(f'CORRUPT_DELIVERY_ZIP:{bad}')
    names = z.namelist()
    fields = json.loads(z.read('飞书文本字段.json').decode('utf-8'))
    in_zips = [n for n in names if n.startswith('输入附件/') and n.lower().endswith('.zip') and not n.endswith('/')]
    if len(in_zips) != 1:
        raise SystemExit(f'EXPECTED_SINGLE_INPUT_ZIP:{in_zips}')
    in_name = posixpath.basename(in_zips[0])
    in_bytes = z.read(in_zips[0])
    in_sha = hashlib.sha256(in_bytes).hexdigest()
    expected_name = f'输入附件-{in_sha[:16]}.zip'
    if in_name != expected_name:
        raise SystemExit(f'INPUT_ZIP_SHA16_MISMATCH:{in_name}!={expected_name}')
    members = []
    with zipfile.ZipFile(io.BytesIO(in_bytes), 'r') as iz:
        ibad = iz.testzip()
        if ibad is not None:
            raise SystemExit(f'CORRUPT_INNER_INPUT_ZIP:{ibad}')
        for info in iz.infolist():
            if info.is_dir():
                continue
            mb = iz.read(info.filename)
            members.append({'name': info.filename, 'size_bytes': len(mb), 'sha256': hashlib.sha256(mb).hexdigest()})
    if not members:
        raise SystemExit('EMPTY_INPUT_ZIP_MEMBERS')
    if extract_root:
        ud = os.path.join(extract_root, 'upload')
        os.makedirs(ud, mode=0o700, exist_ok=True)
        dest = os.path.join(ud, in_name)
        if os.path.exists(dest):
            with open(dest, 'rb') as f:
                if hashlib.sha256(f.read()).hexdigest() != in_sha:
                    raise SystemExit(f'INPUT_DEST_DIGEST_MISMATCH:{dest}')
        else:
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as f:
                f.write(in_bytes)
    refs = []
    ref_entries = [n for n in names if n.startswith('标准答案-附件/') and not n.endswith('/')]
    for rn in ref_entries:
        rb = z.read(rn)
        rname = posixpath.basename(rn)
        rsha = hashlib.sha256(rb).hexdigest()
        creator = ''
        last_mod_by = ''
        pdf_author = ''
        if rname.lower().endswith(('.docx', '.xlsx')):
            try:
                with zipfile.ZipFile(io.BytesIO(rb), 'r') as oz:
                    if 'docProps/core.xml' in oz.namelist():
                        xml = oz.read('docProps/core.xml').decode('utf-8', errors='ignore')
                        m = re.search(r'<dc:creator[^>]*>(.*?)</dc:creator>', xml, re.DOTALL)
                        if m:
                            creator = html.unescape(m.group(1)).strip()
                        m2 = re.search(r'<cp:lastModifiedBy[^>]*>(.*?)</cp:lastModifiedBy>', xml, re.DOTALL)
                        if m2:
                            last_mod_by = html.unescape(m2.group(1)).strip()
            except Exception:
                pass
        elif rname.lower().endswith('.pdf'):
            try:
                from pypdf import PdfReader
                reader = PdfReader(io.BytesIO(rb))
                meta = reader.metadata
                if meta and getattr(meta, 'author', None):
                    pdf_author = str(meta.author).strip()
            except Exception:
                pass
        if extract_root:
            rd = os.path.join(extract_root, 'ref')
            os.makedirs(rd, mode=0o700, exist_ok=True)
            dest = os.path.join(rd, rname)
            if os.path.exists(dest):
                with open(dest, 'rb') as f:
                    if hashlib.sha256(f.read()).hexdigest() != rsha:
                        raise SystemExit(f'REF_DEST_DIGEST_MISMATCH:{dest}')
            else:
                fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, 'wb') as f:
                    f.write(rb)
        refs.append({'name': rname, 'zipPath': rn, 'size_bytes': len(rb), 'sha256': rsha, 'creator': creator, 'lastModifiedBy': last_mod_by, 'pdfAuthor': pdf_author})
print(json.dumps({
    'fields': fields,
    'inputZipName': in_name,
    'inputZipSize': len(in_bytes),
    'inputZipSha256': in_sha,
    'inputMembers': members,
    'refs': refs,
}, ensure_ascii=False))
`;
  const data = pyExec(script, [zipPath, extractRoot || ""]);
  return { prefix, ...data };
}

function collectDeliveryZips(dirsOrZips: string[]): string[] {
  const out: string[] = [];
  for (const p of dirsOrZips) {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) throw new Error(`Missing delivery path: ${abs}`);
    const st = fs.statSync(abs);
    if (st.isFile() && abs.endsWith("-直接交付包.zip")) {
      out.push(abs);
    } else if (st.isDirectory()) {
      const stack = [abs];
      while (stack.length) {
        const cur = stack.pop()!;
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
          const fp = path.join(cur, ent.name);
          if (ent.isDirectory()) stack.push(fp);
          else if (ent.isFile() && ent.name.endsWith("-直接交付包.zip")) out.push(fp);
        }
      }
    }
  }
  return out.sort();
}

function parseOfficialPrefix(prefix: string): { tableHint?: TableKey; qid: string; realName: string } | null {
  const m = prefix.match(/^((?:A|B|C)GJ\d+xpert\d+)-(.+)$/);
  if (!m) return null;
  const qid = m[1];
  const realName = m[2];
  let tableHint: TableKey | undefined;
  if (qid.startsWith("BGJ8")) tableHint = "B8";
  else if (qid.startsWith("BGJ9")) tableHint = "B9";
  return { tableHint, qid, realName };
}

function isPoolPrefix(prefix: string): boolean {
  return /^P[89]池\d+/.test(prefix);
}

function loadLiveRosterIndex(rosterPath: string) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(rosterPath), "utf8"));
  const entries: any[] = Array.isArray(raw) ? raw : (Array.isArray(raw?.accounts) ? raw.accounts : []);
  const byTableAndQid = new Map<string, { entry: any; row: any }>();
  for (const e of entries) {
    if (e.access_status && e.access_status !== "OK") continue;
    const tid = normalizeTableKey(e.table_id);
    if (!tid) continue;
    for (const row of (e.rows || [])) {
      const qid = String(row.qid || "").trim();
      if (!qid) continue;
      const key = `${tid}::${qid}`;
      if (byTableAndQid.has(key)) {
        // Keep only if identical login/title, else flag ambiguity downstream
        const prev = byTableAndQid.get(key)!;
        if (prev.entry.login !== e.login || prev.entry.title !== e.title) {
          throw new Error(`AMBIGUOUS_LIVE_ROSTER_QID: ${key} seen under ${prev.entry.login}|${prev.entry.title} and ${e.login}|${e.title}`);
        }
      }
      byTableAndQid.set(key, { entry: e, row });
    }
  }
  return byTableAndQid;
}

export function packDirectDeliveryManifests(opts: PackOptions) {
  const maxCellChars = opts.maxCellChars ?? 58000;
  const deliveryZips = collectDeliveryZips(opts.deliveryZips);
  const proofIndex = indexProofZips(opts.proofZips);
  const liveByTableQid = opts.liveRosterPath ? loadLiveRosterIndex(opts.liveRosterPath) : null;
  if (opts.requireLiveRoster && !liveByTableQid) {
    throw new Error("必须提供 --live-roster <live_roster_all.json>");
  }

  const identityList: IdentityEntry[] = opts.identityRegistryPath
    ? JSON.parse(fs.readFileSync(path.resolve(opts.identityRegistryPath), "utf8")).accounts || []
    : [];

  const poolBindings = new Map<string, PoolBindingEntry>();
  if (opts.poolBindingPath) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(opts.poolBindingPath), "utf8"));
    const items: PoolBindingEntry[] = Array.isArray(raw) ? raw : (raw.bindings || []);
    const seenQids = new Set<string>();
    const seenProofs = new Set<string>();
    for (const b of items) {
      const pk = nfc(b.pool_prefix);
      if (poolBindings.has(pk)) throw new Error(`DUPLICATE_POOL_BINDING_PREFIX: ${pk}`);
      if (!String(b.profile_id || "").trim() || !String(b.account_name || "").trim() || !String(b.account_title || "").trim()) {
        throw new Error(`INVALID_POOL_BINDING_IDENTITY ${pk}: profile_id/account_name/account_title 均不能为空`);
      }
      const tid = normalizeTableKey(b.table_id);
      if (!tid) throw new Error(`INVALID_POOL_BINDING_TABLE: ${b.table_id}`);
      const tk = `${tid}::${b.qid}`;
      if (seenQids.has(tk)) throw new Error(`DUPLICATE_POOL_BINDING_QID: ${tk}`);
      if (b.proof_zip) {
        const pf = nfc(b.proof_zip);
        if (seenProofs.has(pf)) throw new Error(`DUPLICATE_POOL_BINDING_PROOF: ${pf}`);
        seenProofs.add(pf);
      }
      seenQids.add(tk);
      poolBindings.set(pk, { ...b, table_id: tid });
    }
  }

  const summary = {
    schema: "direct-delivery-pack-summary-v1",
    dryRun: Boolean(opts.dryRun),
    totalDeliveryZips: deliveryZips.length,
    totalProofEntries: proofIndex.size,
    readyCount: 0,
    pendingProof: [] as string[],
    missingPoolBinding: [] as string[],
    unmatchedLiveRoster: [] as string[],
    excludedProtected: [] as Array<{ prefix: string; table_id: string; qid: string; reason: string }>,
    authorMismatches: [] as Array<{ prefix: string; target: string; creators: string[] }>,
    sameAccountSimilarCases: [] as Array<{ account_key: string; qids: [string, string]; reason: string }>,
    genericTaskTypes: [] as string[],
    anchorCheckPath: "",
    accounts: [] as Array<{
      profile_id: string;
      account_name: string;
      account_title: string;
      tables: number;
      rows: number;
      manifest_path?: string;
      manifest_sha256?: string;
    }>,
  };

  interface PreparedRow {
    prefix: string;
    zipPath: string;
    proofEntry?: ProofIndexEntry;
    profile_id: string;
    account_name: string;
    account_title: string;
    ledger_account_name: string;
    targetRealName: string;
    tableKey: TableKey;
    doneStatus: string;
    qid: string;
    recordId: string;
    expectedInitialStatus: string;
    protectedFields: Record<string, string>;
    proofFieldName: string;
    inspected: DeliveryZipInspect;
    proofMeta?: { size_bytes: number; sha256: string; jpg_count: number };
  }

  const prepared: PreparedRow[] = [];
  const usedQids = new Set<string>();
  const usedProofPrefixes = new Set<string>();

  for (const zipPath of deliveryZips) {
    const inspected = inspectDeliveryZip(zipPath);
    const prefix = nfc(inspected.prefix);

    // 1. Validate 6 text fields
    for (const fn of EXPECTED_TEXT_FIELDS) {
      const val = String(inspected.fields[fn] ?? "");
      if (!val.trim()) throw new Error(`EMPTY_FIELD ${prefix}:${fn}`);
      if (val.includes("[object Object]")) throw new Error(`SERIALIZED_OBJECT_FIELD ${prefix}:${fn}`);
      if (val.includes("\t")) throw new Error(`TAB_IN_FIELD ${prefix}:${fn}`);
      if (val.length > maxCellChars) throw new Error(`FIELD_TOO_LONG ${prefix}:${fn} (${val.length}>${maxCellChars})`);
    }
    const taskType = String(inspected.fields["任务类型"] || "").trim();
    if (BANNED_GENERIC_TASK_TYPES.has(taskType)) {
      summary.genericTaskTypes.push(`${prefix}:${taskType}`);
      continue;
    }

    // 2. Mandatory proof check (ALL questions)
    const proofEntry = proofIndex.get(prefix);
    if (!proofEntry && !opts.allowEmptyProofInDryRun) {
      summary.pendingProof.push(prefix);
      continue;
    }
    if (proofEntry) {
      if (usedProofPrefixes.has(prefix)) throw new Error(`DUPLICATE_PROOF_REUSE: ${prefix}`);
      usedProofPrefixes.add(prefix);
    }

    // 3. Resolve target table/QID/account
    let tableKey: TableKey | null = null;
    let qid = "";
    let recordId = "";
    let profileId = "";
    let accountName = "";
    let accountTitle = "";
    let ledgerAccountName = "";
    let targetRealName = "";
    let doneStatus = "";
    let expectedInitialStatus = "待返修";
    let protectedFields: Record<string, string> = { "二级行业": "", "L1职业簇": "", "L2职业": "" };
    let proofFieldName = PROOF_FIELD_LONG_NAME;

    if (isPoolPrefix(prefix)) {
      const binding = poolBindings.get(prefix);
      if (!binding) {
        summary.missingPoolBinding.push(prefix);
        continue;
      }
      tableKey = normalizeTableKey(binding.table_id);
      if (!tableKey) throw new Error(`INVALID_TABLE_IN_BINDING ${prefix}: ${binding.table_id}`);
      qid = binding.qid;
      recordId = String(binding.record_id || "");
      profileId = binding.profile_id;
      accountName = binding.account_name;
      accountTitle = binding.account_title;
      ledgerAccountName = binding.ledger_account_name || binding.account_name;
      targetRealName = binding.real_name || binding.ledger_account_name || binding.account_name;
      doneStatus = binding.done_status || TABLE_COORDS[tableKey].done_status;
    } else {
      const parsed = parseOfficialPrefix(prefix);
      if (!parsed) throw new Error(`UNRECOGNIZED_PREFIX: ${prefix}`);
      qid = parsed.qid;
      targetRealName = parsed.realName;
      ledgerAccountName = parsed.realName;
      if (parsed.tableHint) {
        tableKey = parsed.tableHint;
      } else if (liveByTableQid) {
        for (const cand of ["C8C1", "C8C2", "C9C1", "C9C2"] as TableKey[]) {
          if (liveByTableQid.has(`${cand}::${qid}`)) { tableKey = cand; break; }
        }
      }
      if (!tableKey) {
        summary.unmatchedLiveRoster.push(`${prefix} (table unknown)`);
        continue;
      }
      doneStatus = TABLE_COORDS[tableKey].done_status;
      const idMatch = identityList.find(x =>
        (x.status === undefined || x.status === 0)
        && (x.real_name === parsed.realName || x.ledger_account_name === parsed.realName || x.account_name === parsed.realName),
      );
      if (idMatch) {
        profileId = idMatch.profile_id;
        accountName = idMatch.account_name;
        accountTitle = idMatch.account_title;
      } else {
        profileId = TABLE_COORDS[tableKey].profile_id;
        accountName = parsed.realName;
        accountTitle = "豆包账号";
      }
    }

    const qidKey = `${tableKey}::${qid}`;
    if (usedQids.has(qidKey)) throw new Error(`DUPLICATE_TARGET_QID: ${qidKey}`);
    usedQids.add(qidKey);

    // 4. Cross-check against live roster if provided
    if (liveByTableQid) {
      const live = liveByTableQid.get(qidKey);
      if (!live) {
        summary.unmatchedLiveRoster.push(`${prefix} (${qidKey})`);
        continue;
      }
      const row = live.row;
      const passStatus = String(row.passStatus || "").trim();
      const doneVal = String(row.done || "").trim();
      if (PASS_STATUSES.has(passStatus)) {
        summary.excludedProtected.push({ prefix, table_id: tableKey, qid, reason: "PASSED" });
        continue;
      }
      if (passStatus.includes("申诉")) {
        summary.excludedProtected.push({ prefix, table_id: tableKey, qid, reason: "APPEAL" });
        continue;
      }
      if (doneVal !== "待返修") {
        // 仅当质检列明确处于可返修枚举时允许按真实初态写入；否则按保护行排除
        if (!REPAIRABLE_STATUSES.has(passStatus)) {
          const elig = classifyRowEligibility(row);
          summary.excludedProtected.push({ prefix, table_id: tableKey, qid, reason: elig.reason });
          continue;
        }
        expectedInitialStatus = doneVal;
      }
      recordId = String(row.recordId || recordId || "");
      if (isPoolPrefix(prefix)) {
        const liveProf = String(live.entry.profile_id || "").trim();
        const liveLogin = String(live.entry.login || "").trim();
        const liveTitle = String(live.entry.title || "").trim();
        if ((liveProf && liveProf !== profileId) || (liveLogin && liveLogin !== accountName) || (liveTitle && liveTitle !== accountTitle)) {
          throw new Error(`POOL_BINDING_LIVE_MISMATCH ${prefix} (${qidKey}): binding=${profileId}|${accountName}|${accountTitle} != live=${liveProf}|${liveLogin}|${liveTitle}`);
        }
      } else {
        profileId = String(live.entry.profile_id || profileId);
        accountName = String(live.entry.login || accountName);
        accountTitle = String(live.entry.title || accountTitle);
      }
      if (row.protectedFields && typeof row.protectedFields === "object") {
        protectedFields = {
          "二级行业": String(row.protectedFields["二级行业"] ?? ""),
          "L1职业簇": String(row.protectedFields["L1职业簇"] ?? ""),
          "L2职业": String(row.protectedFields["L2职业"] ?? ""),
        };
      }
      proofFieldName = String(row.proofFieldName || ("proof_field_name" in TABLE_COORDS[tableKey] ? (TABLE_COORDS[tableKey] as any).proof_field_name : PROOF_FIELD_LONG_NAME) || PROOF_FIELD_LONG_NAME);
    }

    // 5. Pool Office core.xml dc:creator / cp:lastModifiedBy / PDF /Author verification (P0-7 + P1-3)
    if (isPoolPrefix(prefix)) {
      const badCreators: string[] = [];
      for (const r of inspected.refs) {
        const lower = r.name.toLowerCase();
        if (lower.endsWith(".docx") || lower.endsWith(".xlsx")) {
          if (!r.creator || r.creator !== targetRealName) {
            badCreators.push(`${r.name}:dc:creator=${r.creator || "<empty>"}`);
          }
          if (!r.lastModifiedBy || r.lastModifiedBy !== targetRealName) {
            badCreators.push(`${r.name}:cp:lastModifiedBy=${r.lastModifiedBy || "<empty>"}`);
          }
        } else if (lower.endsWith(".pdf") && r.pdfAuthor && r.pdfAuthor !== targetRealName) {
          badCreators.push(`${r.name}:pdf:/Author=${r.pdfAuthor}`);
        }
      }
      if (badCreators.length > 0) {
        summary.authorMismatches.push({ prefix, target: targetRealName, creators: [...new Set(badCreators)] });
        continue;
      }
    }

    // 6. Inspect proof ZIP integrity & budget
    let proofMeta: { size_bytes: number; sha256: string; jpg_count: number } | undefined;
    if (proofEntry) {
      proofMeta = inspectProofOnly(proofEntry);
    }
    const budgetFiles = [
      { size_bytes: inspected.inputZipSize },
      ...inspected.refs.map(r => ({ size_bytes: r.size_bytes })),
      ...(proofMeta ? [{ size_bytes: proofMeta.size_bytes }] : []),
    ];
    assertAttachmentBudget(budgetFiles);

    // Check NFC case-insensitive uniqueness inside ref column
    const refNormSet = new Set<string>();
    for (const r of inspected.refs) {
      const k = nfc(r.name).toLowerCase();
      if (refNormSet.has(k)) throw new Error(`DUPLICATE_REF_NAME ${prefix}: ${r.name}`);
      refNormSet.add(k);
    }

    prepared.push({
      prefix,
      zipPath,
      proofEntry,
      profile_id: profileId,
      account_name: accountName,
      account_title: accountTitle,
      ledger_account_name: ledgerAccountName,
      targetRealName,
      tableKey,
      doneStatus,
      qid,
      recordId,
      expectedInitialStatus,
      protectedFields,
      proofFieldName,
      inspected,
      proofMeta,
    });
  }

  summary.readyCount = prepared.length;

  const bundleSha = sha256(canonicalJson({
    schema: "direct-delivery-pack-v1",
    items: prepared.map(p => ({
      table_id: p.tableKey,
      qid: p.qid,
      profile_id: p.profile_id,
      account_name: p.account_name,
      account_title: p.account_title,
      expected_initial_status: p.expectedInitialStatus,
      expected_protected_fields: p.protectedFields,
      expected_field_checksums: Object.fromEntries(
        EXPECTED_TEXT_FIELDS.map(k => {
          const v = String(p.inspected.fields[k] ?? "");
          return [k, { length: v.length, sha256: sha256(v) }];
        }),
      ),
      input_zip_sha256: p.inspected.inputZipSha256,
      ref_digests: p.inspected.refs.map(r => ({ name: r.name, size_bytes: r.size_bytes, sha256: r.sha256 })),
      proof_sha256: p.proofMeta?.sha256 || null,
    })),
  }));

  if (!opts.dryRun && prepared.length > 0) {
    prepareVersionedOutDir(opts.outDir, bundleSha);
  }

  const byAccount = new Map<string, {
    profile_id: string;
    account_name: string;
    account_title: string;
    ledger_account_name: string;
    tables: Map<TableKey, { done_status: string; items: any[] }>;
  }>();

  const anchorRows: Array<{
    qid: string;
    pool_prefix: string;
    profile_id: string;
    account_name: string;
    account_title: string;
    table_id: string;
    task_name: string;
    input_zip_name: string;
    input_size_bytes: number;
    ref_count: number;
    proof_zip_name: string;
    proof_size_bytes: number;
    proof_jpg_count: number;
  }> = [];

  for (const p of prepared) {
    anchorRows.push({
      qid: p.qid,
      pool_prefix: p.prefix,
      profile_id: p.profile_id,
      account_name: p.account_name,
      account_title: p.account_title,
      table_id: p.tableKey,
      task_name: String(p.inspected.fields["任务名称"] || ""),
      input_zip_name: p.inspected.inputZipName,
      input_size_bytes: p.inspected.inputZipSize,
      ref_count: p.inspected.refs.length,
      proof_zip_name: p.proofEntry?.innerName || "",
      proof_size_bytes: p.proofMeta?.size_bytes || 0,
      proof_jpg_count: p.proofMeta?.jpg_count || 0,
    });
    const fieldChecksums = Object.fromEntries(
      EXPECTED_TEXT_FIELDS.map(k => {
        const v = String(p.inspected.fields[k] ?? "");
        return [k, { length: v.length, sha256: sha256(v) }];
      }),
    );
    const sourceManifestSha = sha256(canonicalJson({
      table_id: p.tableKey,
      qid: p.qid,
      record_id: p.recordId,
      expected_field_checksums: fieldChecksums,
      expected_protected_fields: p.protectedFields,
      input_zip_sha256: p.inspected.inputZipSha256,
      ref_digests: p.inspected.refs.map(r => ({ name: r.name, size_bytes: r.size_bytes, sha256: r.sha256 })),
      proof_digests: p.proofMeta && p.proofEntry
        ? [{ name: p.proofEntry.innerName, size_bytes: p.proofMeta.size_bytes, sha256: p.proofMeta.sha256 }]
        : [],
    }));
    const inputArchive = {
      format: "input-zip-v1",
      source_kind: "direct_delivery_zip",
      name: p.inspected.inputZipName,
      size_bytes: p.inspected.inputZipSize,
      sha256: p.inspected.inputZipSha256,
      members: p.inspected.inputMembers,
    };
    const describe = (f: { name: string; size_bytes: number; sha256: string }) =>
      ({ name: f.name, size_bytes: f.size_bytes, sha256: f.sha256 });

    const qDir = path.join(opts.outDir, sanitizeSlug(`${p.profile_id}_${p.account_name}_${p.account_title}`), p.tableKey, sanitizeSlug(p.qid), sourceManifestSha.slice(0, 12));
    let expectedInputFiles = [{ name: inputArchive.name, path: path.join(qDir, "upload", inputArchive.name), size_bytes: inputArchive.size_bytes, sha256: inputArchive.sha256 }];
    let expectedRefFiles = p.inspected.refs.map(r => ({ name: r.name, path: path.join(qDir, "ref", r.name), size_bytes: r.size_bytes, sha256: r.sha256 }));
    let expectedProofFiles = p.proofEntry && p.proofMeta
      ? [{ name: p.proofEntry.innerName, path: path.join(qDir, "proof", p.proofEntry.innerName), size_bytes: p.proofMeta.size_bytes, sha256: p.proofMeta.sha256 }]
      : [];

    if (!opts.dryRun) {
      inspectDeliveryZip(p.zipPath, qDir);
      if (p.proofEntry) {
        const extracted = extractProofZipVerified(p.proofEntry, path.join(qDir, "proof"));
        expectedProofFiles = [{ name: extracted.name, path: extracted.path, size_bytes: extracted.size_bytes, sha256: extracted.sha256 }];
      }
      const fieldsBytes = Buffer.from(JSON.stringify(p.inspected.fields, null, 2) + "\n", "utf8");
      writeFileVerified(path.join(qDir, "fields.json"), fieldsBytes, sha256(fieldsBytes));
    }

    const manifestSha = sha256(JSON.stringify(orderedJsonValue({
      source_manifest_sha256: sourceManifestSha,
      input_archive: inputArchive,
      answers: expectedRefFiles.map(describe),
      proofs: expectedProofFiles.map(describe),
    })));

    const item = {
      qid: p.qid,
      record_id: p.recordId,
      source_type: "direct_delivery_zip",
      pool_prefix: isPoolPrefix(p.prefix) ? p.prefix : undefined,
      source_manifest_sha256: sourceManifestSha,
      manifest_sha256: manifestSha,
      input_archive: inputArchive,
      expected_fields: p.inspected.fields,
      expected_field_checksums: fieldChecksums,
      expected_input_files: expectedInputFiles,
      expected_ref_files: expectedRefFiles.length ? expectedRefFiles : null,
      expected_ref_policy: expectedRefFiles.length ? "replace" : "expect_empty",
      expected_proof_files: expectedProofFiles.length ? expectedProofFiles : null,
      expected_proof_policy: expectedProofFiles.length ? "replace" : "skip",
      proof_field_name: p.proofFieldName,
      expected_protected_fields: p.protectedFields,
      expected_initial_status: p.expectedInitialStatus,
      expected_completion_status: p.doneStatus,
    };

    const acctKey = `${p.profile_id}::${p.account_name}::${p.account_title}`;
    if (!byAccount.has(acctKey)) {
      byAccount.set(acctKey, {
        profile_id: p.profile_id,
        account_name: p.account_name,
        account_title: p.account_title,
        ledger_account_name: p.ledger_account_name,
        tables: new Map(),
      });
    }
    const accObj = byAccount.get(acctKey)!;
    if (!accObj.tables.has(p.tableKey)) {
      accObj.tables.set(p.tableKey, { done_status: p.doneStatus, items: [] });
    }
    accObj.tables.get(p.tableKey)!.items.push(item);
  }

  // 检测同账号内疑似同源纠纷（仅扫描 prompt，覆盖常见民商执破行刑仲案号尾号）
  const extractDocketTails = (text: string) => {
    const set = new Set<string>();
    const re = /(民初|民终|民再|民申|执异|执复|执保|执恢|执|破|行初|刑初|仲)\*{0,4}\d{2,6}\s*号/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) set.add(m[0].replace(/\s+/g, ""));
    return set;
  };
  const itemsByAcct = new Map<string, PreparedRow[]>();
  for (const p of prepared) {
    const k = `${p.profile_id}::${p.account_name}::${p.account_title}`;
    const arr = itemsByAcct.get(k) || [];
    arr.push(p);
    itemsByAcct.set(k, arr);
  }
  for (const [acctKey, rows] of itemsByAcct.entries()) {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i], b = rows[j];
        const da = extractDocketTails(String(a.inspected.fields["prompt"] || ""));
        const db = extractDocketTails(String(b.inspected.fields["prompt"] || ""));
        const shared = [...da].filter(x => db.has(x));
        if (shared.length > 0) {
          summary.sameAccountSimilarCases.push({
            account_key: acctKey,
            qids: [a.qid, b.qid],
            reason: `shared_docket_tail:${shared.join(",")}`,
          });
        }
      }
    }
  }

  for (const [, accObj] of [...byAccount.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh-CN"))) {
    const tables = [...accObj.tables.entries()].map(([tKey, group]) => ({
      ...TABLE_COORDS[tKey],
      profile_id: accObj.profile_id,
      done_status: group.done_status,
      items: group.items.sort((a, b) => String(a.qid).localeCompare(String(b.qid))),
    }));
    const rowTotal = tables.reduce((s, t) => s + t.items.length, 0);
    const rep: any = {
      profile_id: accObj.profile_id,
      account_name: accObj.account_name,
      account_title: accObj.account_title,
      tables: tables.length,
      rows: rowTotal,
    };
    if (!opts.dryRun) {
      const mPath = path.join(opts.outDir, `account_${sanitizeSlug(`${accObj.profile_id}_${accObj.account_name}_${accObj.account_title}`)}.json`);
      const manifest = {
        schema: "feishu-account-submission-manifest-v3",
        bundle_sha256: bundleSha,
        profile_id: accObj.profile_id,
        account_name: accObj.account_name,
        account_title: accObj.account_title,
        ledger_account_name: accObj.ledger_account_name,
        tables,
      };
      const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
      const mSha = sha256(bytes);
      writeFileVerified(mPath, bytes, mSha);
      rep.manifest_path = mPath;
      rep.manifest_sha256 = mSha;
    }
    summary.accounts.push(rep);
  }

  if (!opts.dryRun && opts.outDir && anchorRows.length > 0) {
    const anchorPath = path.join(opts.outDir, "anchor_check.json");
    const anchorBytes = Buffer.from(JSON.stringify({
      schema: "direct-delivery-anchor-check-v1",
      count: anchorRows.length,
      same_account_similar_cases: summary.sameAccountSimilarCases,
      items: anchorRows,
    }, null, 2) + "\n", "utf8");
    writeFileVerified(anchorPath, anchorBytes, sha256(anchorBytes));
    summary.anchorCheckPath = anchorPath;
  }

  return summary;
}

function parseCliArgs(argv: string[]) {
  const opts: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true };
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        opts[k] = next;
        i++;
      } else {
        opts[k] = true;
      }
    }
  }
  return opts;
}

if (import.meta.main) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法:
  bun projects/豆包高经济价值/返修数据/submission-kit/pack_direct_delivery_manifests.ts \\
    --delivery-dirs <dir1,dir2,...> \\
    --proof-zips <proof1.zip,proof2.zip,...> \\
    --out-dir <全新输出目录> \\
    [--live-roster <live_roster_all.json>] \\
    [--identity-registry <account_identity_registry.json>] \\
    [--pool-binding <pool_binding_plan.json>] \\
    [--max-cell-chars 58000] [--dry-run]`);
    process.exit(0);
  }
  const deliveryRaw = String(args["delivery-dirs"] || args["delivery-zips"] || "");
  const proofRaw = String(args["proof-zips"] || "");
  const outDir = String(args["out-dir"] || "");
  if (!deliveryRaw || (!outDir && !args["dry-run"])) {
    console.error("缺少必填参数 --delivery-dirs 与 --out-dir（或 --dry-run）");
    process.exit(1);
  }
  const summary = packDirectDeliveryManifests({
    deliveryZips: deliveryRaw.split(",").map(s => s.trim()).filter(Boolean),
    proofZips: proofRaw ? proofRaw.split(",").map(s => s.trim()).filter(Boolean) : [],
    liveRosterPath: args["live-roster"] ? String(args["live-roster"]) : undefined,
    identityRegistryPath: args["identity-registry"] ? String(args["identity-registry"]) : undefined,
    poolBindingPath: args["pool-binding"] ? String(args["pool-binding"]) : undefined,
    outDir: outDir ? path.resolve(outDir) : "",
    dryRun: Boolean(args["dry-run"]),
    maxCellChars: args["max-cell-chars"] ? Number(args["max-cell-chars"]) : 58000,
    requireLiveRoster: !args["dry-run"] && !args["no-live-roster"],
    allowEmptyProofInDryRun: Boolean(args["allow-empty-proof-dry-run"]),
  });
  console.log(JSON.stringify(summary, null, 2));
  if (
    summary.authorMismatches.length > 0
    || summary.genericTaskTypes.length > 0
    || (!args["dry-run"] && (
      summary.pendingProof.length > 0
      || summary.missingPoolBinding.length > 0
      || summary.unmatchedLiveRoster.length > 0
    ))
  ) {
    process.exit(2);
  }
}
