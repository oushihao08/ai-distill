// 飞书多维表返修提交全量预检与导出工具（v2.1，单一来源：返修材料包执行台账.json + 本机 HTTP API + 可选 --live-roster）。
// 职责：开跑前一次性完成 step4 状态校验、task_type 非泛化检查、--live-roster 实扫联动（自动排除已通过/申诉/缺行/异常账号、自动绑定 B7 题号）、
//       有界并发 hybrid 合并 PDF 导出（--concurrency 默认 4）、reference_files 渲染（仅清洗导出副本非法文件名字符）、
//       制表符归一与超长文本无损拆附件（完整原文导出 ref/完整标准答案文本.docx，格内保留全部法律正文与超长明细表首尾样本行），
//       并按「单个飞书账号」输出纯客观中性基准 manifest JSON（不含任何执行结论或通过暗示）。
// 副作用：仅写 --out-dir 目录；绝不修改 PostgreSQL 数据库、SQLite 或原始材料包。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { buildDocx, preparedTextDocument } from "../../../../server/document-generation/docx.ts";
import { renderReferenceFiles } from "../../../../server/document-generation/reference-files.ts";
import { formatDoubaoRubric } from "../../../../server/lifecycle/projects/doubao-projection.ts";

const ROOT = "/Users/jack/Documents/codes/lvgou/ai-distill";
const LEDGER_PATH = path.join(ROOT, "projects/豆包高经济价值/返修数据/返修材料包执行台账.json");
const API_BASE = "http://127.0.0.1:3700";
const COMPANION_NAME = "完整标准答案文本.docx";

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

const TABLE_COORDS = {
  C6C1: {
    table_id: "C6C1",
    profile_id: "Profile 1",
    target_url: "https://bytedance.larkoffice.com/base/ZM7ubVmoLadwUpsoZr9ccpJbnOe?table=tblSPcVVWXWIASY6&view=vewGp3Hg7f",
    sidebar_table_name: "1219质检结果",
    locate_mode: "drawer_scan" as const,
    done_status: "返修完成",
  },
  C7C1: {
    table_id: "C7C1",
    profile_id: "Profile 1",
    target_url: "https://bytedance.larkoffice.com/base/M0yfbV9vXad52psxS8GcuLUrngY?table=tblr6wfSTn92c9hT&view=vewgflIgSb",
    sidebar_table_name: "1219一次质检结果表",
    locate_mode: "drawer_scan" as const,
    done_status: "返修完成",
  },
  C7C2: {
    table_id: "C7C2",
    profile_id: "Profile 1",
    target_url: "https://bytedance.larkoffice.com/base/EWnLbm2quaFJbzs1iZYcCgWpnhO?table=tblJISnloMCApJbB&view=vewgflIgSb",
    sidebar_table_name: "1219第一次质检结果",
    locate_mode: "drawer_scan" as const,
    done_status: "返修完成",
  },
  B6: {
    table_id: "B6",
    profile_id: "Profile 3",
    target_url: "https://bytedance.larkoffice.com/base/XQQrby4nNaD8IusCyjOcV920nWb?table=tblTQmffBokxPSBt&view=vewerxGufK",
    sidebar_table_name: "1219质检结果",
    locate_mode: "search_jump" as const,
    done_status: "", // B6 dropdown has NO 返修完成 option; explicitly pass job.doneStatus (e.g. "已完成") after confirmation
  },
  B7: {
    table_id: "B7",
    profile_id: "Profile 3",
    target_url: "https://bytedance.larkoffice.com/base/ZPdMbKnh3aM2BZsiJGlc4bm2nIf?table=tblE4PRKwj4nnLuz&view=vewgflIgSb",
    sidebar_table_name: "第一次质检结果",
    locate_mode: "drawer_scan" as const,
    done_status: "返修完成",
  },
};

const B_ACCOUNT_MAP: Record<string, { name: string; title: string }> = {
  "杨梦然": { name: "然也", title: "豆包账号" },
  "黄途": { name: "途途show", title: "豆包账号" },
  "唐桂英": { name: "九盈-唐桂英", title: "豆包账号" },
  "梁丽婷": { name: "EGW-九盈-梁丽婷", title: "豆包账号" },
  "唐龙": { name: "EGW-九盈-唐龙", title: "用户845197的组织" },
  "唐纯长": { name: "EGW-九盈-唐纯长", title: "飞书用户1782RB的组织" },
};

const C_ACCOUNT_MAP: Record<string, { name: string; title: string }> = {
  "杨政": { name: "杨政律师", title: "豆包账号" },
  "陈媛媛 内部": { name: "陈媛媛", title: "豆包账号" },
};

function resolveFeishuLogin(track: string, ledgerAcct: string): { name: string; title: string } {
  if (track === "B") {
    return B_ACCOUNT_MAP[ledgerAcct] || { name: ledgerAcct.startsWith("EGW-") || ledgerAcct.startsWith("九盈-") ? ledgerAcct : `EGW-九盈-${ledgerAcct}`, title: "豆包账号" };
  }
  return C_ACCOUNT_MAP[ledgerAcct] || { name: ledgerAcct, title: "豆包账号" };
}

function printHelp(): void {
  console.log(`用法:
  bun projects/豆包高经济价值/返修数据/submission-kit/preflight_export.ts \\
    --track <C|B> --out-dir <输出目录> [--accounts 账号1,账号2] \\
    [--live-roster path1[,path2]] [--concurrency 4] \\
    [--max-cell-chars 58000] [--skip-pdf] [--dry-run] [--include-unassigned]

说明:
  - 默认仅处理台账中 exec_status="已重出待提交" 且具备飞书账号与平台题目ID的记录。
  - --live-roster 可传入一个或多个 feishu_roster_scan.mjs / b7_live_roster.json 输出，自动排除已通过/申诉/缺行/异常账号，并为无题号记录（B7）唯一绑定 题目ID。
  - --concurrency 控制 hybrid PDF 导出异步有界并发数（默认 4）。
  - --dry-run 只做 API 预检与超长/泛化/附件/实扫联动统计，不写 PDF/DOCX 文件。
  - 输出按单个飞书账号聚合为 account_<slug>.json（纯客观中性清单）。`);
}

function parseArgs(argv: string[]) {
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

function sha256(buf: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sanitizeFileName(name: string): string {
  return String(name || "file").replace(/[\\/:*?"<>|]/g, "_").trim() || "file";
}

function safeSlug(name: string): string {
  return sanitizeFileName(name).replace(/\s+/g, "_");
}

function isTabRow(line: string): boolean {
  return (line.match(/\t/g) || []).length >= 2;
}

function condenseTabBlocks(
  fullText: string,
  allowSingleBlankGap: boolean,
  minDataRows = 12
): { text: string; blocksCondensed: number; rowsRemoved: number } {
  const lines = fullText.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  let blocksCondensed = 0;
  let rowsRemoved = 0;

  while (i < lines.length) {
    if (!isTabRow(lines[i])) {
      out.push(lines[i]);
      i++;
      continue;
    }
    const tabIndices: number[] = [];
    let j = i;
    while (j < lines.length) {
      if (isTabRow(lines[j])) {
        tabIndices.push(j);
        j++;
      } else if (allowSingleBlankGap && lines[j].trim() === "" && j + 1 < lines.length && isTabRow(lines[j + 1])) {
        j++;
      } else {
        break;
      }
    }
    if (tabIndices.length >= minDataRows) {
      const keepHead = Math.min(6, tabIndices.length);
      const keepTail = 3;
      const hiddenCount = tabIndices.length - keepHead - keepTail;
      if (hiddenCount > 0) {
        blocksCondensed++;
        rowsRemoved += hiddenCount;
        for (let k = 0; k < keepHead; k++) out.push(lines[tabIndices[k]].replace(/\t/g, " "));
        out.push(
          `[本表共 ${tabIndices.length} 行（含表头），因飞书单格字数上限仅展示首 ${keepHead} 行与尾 ${keepTail} 行，中间省略 ${hiddenCount} 行；100% 完整逐行明细已完整保存于「标准答案-附件」中的《${COMPANION_NAME}》及对应交付附件]`
        );
        for (let k = tabIndices.length - keepTail; k < tabIndices.length; k++) out.push(lines[tabIndices[k]].replace(/\t/g, " "));
        i = j;
        continue;
      }
    }
    for (let k = i; k < j; k++) out.push(lines[k].replace(/\t/g, " "));
    i = j;
  }
  return { text: out.join("\n"), blocksCondensed, rowsRemoved };
}

function buildCondensedReferenceText(fullText: string, targetMax = 52000): { text: string; strategy: string; rowsRemoved: number } {
  for (const [allowGap, minRows, label] of [
    [false, 12, "strict-contiguous-ge12"],
    [true, 12, "single-blank-gap-ge12"],
    [true, 6, "single-blank-gap-ge6"],
  ] as const) {
    const res = condenseTabBlocks(fullText, allowGap, minRows);
    const cleaned = (
      res.text +
      `\n\n【完整文本附件说明】因飞书单格字符上限，本单元格仅对超长多行明细表保留首尾样本行（全部法律分析、结论、风险提示与章节均完整保留）；100% 未删减的完整标准答案原文见「标准答案-附件」中的《${COMPANION_NAME}》及对应交付附件。`
    ).replace(/\t/g, " ");
    if (cleaned.length <= targetMax) {
      return { text: cleaned, strategy: label, rowsRemoved: res.rowsRemoved };
    }
  }
  // Last-resort clean paragraph-boundary cut preserving intact prose and pointing to full companion docx
  const notice = `\n\n【完整文本附件说明】因飞书单格字符上限，本单元格仅展示前段内容至段落边界；100% 未删减的完整标准答案原文已完整保存于「标准答案-附件」中的《${COMPANION_NAME}》及对应交付附件。`;
  const noTab = fullText.replace(/\r\n/g, "\n").replace(/\t/g, " ");
  const budget = targetMax - notice.length;
  let cut = noTab.lastIndexOf("\n", budget);
  if (cut < budget * 0.6) cut = budget;
  return { text: noTab.slice(0, cut).trimEnd() + notice, strategy: "paragraph-boundary-cut", rowsRemoved: -1 };
}

function inferTableKey(rec: any): keyof typeof TABLE_COORDS | null {
  const end = rec.static["归属端"];
  const ph = String(rec.static["所属期次"] || "");
  const src = String(rec.static["飞书来源表"] || "");
  if (end === "B端") return ph.includes("六") ? "B6" : "B7";
  if (end === "C端") {
    if (ph.includes("六")) return "C6C1";
    if (src.includes("C2") || rec.static["飞书表账号"] === "谭禅" || rec.static["飞书表账号"] === "黄良川") return "C7C2";
    return "C7C1";
  }
  return null;
}

function normTitle(s: string): string {
  return String(s || "")
    .toLowerCase()
    .replace(/[\s，。、；：！？“”‘’"'（）()《》<>【】\[\]·\-—_:;,./?!]/g, "");
}

function inferRosterTable(entry: any, filePath: string): string {
  if (entry?.table_id) return String(entry.table_id);
  const sampleQid = String(entry?.rows?.[0]?.qid || "");
  if (sampleQid.startsWith("BGJ7")) return "B7";
  if (sampleQid.startsWith("BGJ6")) return "B6";
  if (sampleQid.startsWith("AGJ6") || sampleQid.startsWith("CGJ6")) return "C6C1";
  const base = path.basename(filePath).toLowerCase();
  if (base.includes("b7")) return "B7";
  if (base.includes("b6")) return "B6";
  return "";
}

function loadLiveRosters(pathsCsv: string) {
  const blockers = new Map<string, { account_name: string; table_id: string; reason: string }>();
  const byAcctAndQid = new Map<string, any>();
  const byAcctTableAndTitle = new Map<string, any[]>();
  const seenAcctTables = new Set<string>();
  const files = pathsCsv.split(",").map(s => s.trim()).filter(Boolean);
  for (const fp of files) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(fp), "utf8"));
    const entries: any[] = Array.isArray(raw) ? raw : (Array.isArray(raw?.accounts) ? raw.accounts : []);
    for (const e of entries) {
      const tId = inferRosterTable(e, fp);
      const keys = [...new Set([e.real, e.login, e.ledger_account_name].map(x => String(x || "").trim()).filter(Boolean))];
      for (const k of keys) {
        if (tId) seenAcctTables.add(`${tId}::${k}`);
      }
      const loginBad = e.sw?.ok === false || e.login_ok === false;
      if (e.err === "NO_ROWS" || loginBad) {
        const reason = String(e.err || e.sw?.err || "LOGIN_FAILED");
        for (const k of keys) {
          blockers.set(`${tId}::${k}`, { account_name: String(e.real || e.login || k), table_id: tId, reason });
        }
      }
      for (const row of (e.rows || [])) {
        const rq = String(row.qid || "").trim();
        const nt = normTitle(row.title || "");
        for (const k of keys) {
          if (rq) {
            if (tId) byAcctAndQid.set(`${tId}::${k}::${rq}`, row);
            byAcctAndQid.set(`*::${k}::${rq}`, row);
          }
          if (nt) {
            const tk = `${tId || "*"}::${k}::${nt}`;
            const arr = byAcctTableAndTitle.get(tk) || [];
            arr.push(row);
            byAcctTableAndTitle.set(tk, arr);
          }
        }
      }
    }
  }
  return { blockers, byAcctAndQid, byAcctTableAndTitle, seenAcctTables };
}

function runPdfExport(wf: string, inDir: string): Promise<{ ok: boolean; code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      "bun",
      ["run", "ai-distill", "workflow", "material-pdf", "generate", "--workflow", wf, "--mode", "hybrid", "--combined", "--out-dir", inDir, "--json"],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
    );
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += String(d); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ ok: false, code: -1, stderr: `TIMEOUT after 300s\n${stderr}` });
    }, 300_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stderr: String(err) });
    });
  });
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.track || (!args["out-dir"] && !args["dry-run"])) {
  printHelp();
  process.exit(args.help ? 0 : 1);
}

const track = String(args.track).toUpperCase();
if (track !== "C" && track !== "B") {
  console.error("错误: --track 必须为 C 或 B");
  process.exit(1);
}
const dryRun = Boolean(args["dry-run"]);
const skipPdf = Boolean(args["skip-pdf"]);
const includeUnassigned = Boolean(args["include-unassigned"]);
const maxCellChars = Number(args["max-cell-chars"] || 58000);
const concurrency = Math.max(1, Number(args["concurrency"] || 4));
const outDir = args["out-dir"] ? path.resolve(String(args["out-dir"])) : "";
const liveRosterArg = args["live-roster"] ? String(args["live-roster"]) : "";
const roster = liveRosterArg ? loadLiveRosters(liveRosterArg) : null;
const accountFilter = args.accounts
  ? new Set(String(args.accounts).split(",").map(s => s.trim()).filter(Boolean))
  : null;

const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, "utf8"));
const candidates = ledger.records.filter((r: any) => {
  if (r.static["归属端"] !== (track === "C" ? "C端" : "B端")) return false;
  if (r.exec_status !== "已重出待提交") return false;
  const acct = String(r.static["飞书表账号"] || "").trim();
  if (!includeUnassigned && (!acct || acct.includes("未分配"))) return false;
  if (accountFilter && !accountFilter.has(acct) && !accountFilter.has(String(r.static["出题人_真实姓名"] || ""))) return false;
  return true;
});

const summary = {
  track,
  dryRun,
  concurrency,
  totalCandidates: candidates.length,
  missingWorkflow: 0,
  step4NotSucceeded: 0,
  genericTaskTypes: [] as string[],
  companionDocxItems: [] as Array<{ qid: string; acct: string; orig_len: number; condensed_len: number; strategy: string }>,
  missingQids: [] as Array<{ idx: number; acct: string; table: string }>,
  autoBoundQidsCount: 0,
  autoBoundQids: [] as Array<{ idx: number; acct: string; table: string; qid: string }>,
  excludedProtected: [] as Array<{ idx: number; acct: string; table: string; qid: string; done: string; passStatus: string }>,
  notFoundInTable: [] as Array<{ idx: number; acct: string; table: string; qid: string }>,
  rosterBlockers: [] as Array<{ account_name: string; table_id: string; reason: string }>,
  unmatchedInRoster: [] as Array<{ idx: number; acct: string; table: string; title: string }>,
  maxCellLenAfterCompact: 0,
  maxRefCount: 0,
  accounts: [] as Array<{ account_name: string; tables: number; rows: number; manifest_path?: string }>,
};
const recordedBlockers = new Set<string>();
const pdfJobs: Array<{ item: any; wf: string; inDir: string; label: string }> = [];

const byAccount = new Map<string, Map<string, any[]>>();

for (const r of candidates) {
  const wf = String(r.exec_new_workflow_id || "").trim();
  let qid = String(r.static["平台题目ID"] || "").trim();
  const acct = String(r.static["飞书表账号"] || r.static["出题人_真实姓名"] || "").trim();
  const realName = String(r.static["出题人_真实姓名"] || "").trim();
  const tableKey = inferTableKey(r);
  if (!wf || !tableKey) {
    summary.missingWorkflow++;
    continue;
  }

  if (roster) {
    const acctKeys = [...new Set([acct, realName, resolveFeishuLogin(track, acct).name].filter(Boolean))];
    let blocker: { account_name: string; table_id: string; reason: string } | undefined;
    for (const k of acctKeys) {
      blocker = roster.blockers.get(`${tableKey}::${k}`) || roster.blockers.get(`::${k}`);
      if (blocker) break;
    }
    if (blocker) {
      const bKey = `${blocker.table_id}::${blocker.account_name}`;
      if (!recordedBlockers.has(bKey)) {
        recordedBlockers.add(bKey);
        summary.rosterBlockers.push(blocker);
      }
      continue;
    }

    let liveRow: any = null;
    if (qid) {
      for (const k of acctKeys) {
        liveRow = roster.byAcctAndQid.get(`${tableKey}::${k}::${qid}`) || roster.byAcctAndQid.get(`*::${k}::${qid}`);
        if (liveRow) break;
      }
    }
    if (!liveRow) {
      const candidateTitles = [r.static["飞书任务名称"], r.static["飞书旧任务名称"]].map(normTitle).filter(Boolean);
      const matched = new Map<string, any>();
      for (const nt of candidateTitles) {
        for (const k of acctKeys) {
          for (const row of (roster.byAcctTableAndTitle.get(`${tableKey}::${k}::${nt}`) || roster.byAcctTableAndTitle.get(`*::${k}::${nt}`) || [])) {
            matched.set(String(row.qid || nt), row);
          }
        }
      }
      if (matched.size === 1) liveRow = [...matched.values()][0];
    }

    if (liveRow) {
      if (liveRow.found === false) {
        summary.notFoundInTable.push({ idx: r.global_idx, acct, table: tableKey, qid: qid || String(liveRow.qid || "") });
        continue;
      }
      const lDone = String(liveRow.done || "").trim();
      const lPass = String(liveRow.passStatus || "").trim();
      if ((lDone && lDone !== "待返修") || lPass.includes("通过") || lPass.includes("申诉")) {
        summary.excludedProtected.push({ idx: r.global_idx, acct, table: tableKey, qid: String(liveRow.qid || qid), done: lDone, passStatus: lPass });
        continue;
      }
      if (!qid && liveRow.qid) {
        qid = String(liveRow.qid).trim();
        summary.autoBoundQids.push({ idx: r.global_idx, acct, table: tableKey, qid });
      }
    } else if (acctKeys.some(k => roster.seenAcctTables.has(`${tableKey}::${k}`))) {
      summary.unmatchedInRoster.push({ idx: r.global_idx, acct, table: tableKey, title: String(r.static["飞书任务名称"] || "") });
    }
  }

  if (!qid) {
    summary.missingQids.push({ idx: r.global_idx, acct, table: tableKey });
  }

  const resp = await fetch(`${API_BASE}/api/workflows/${wf}`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for wf=${wf} idx=${r.global_idx}`);
  const w: any = await resp.json();
  const s4 = (w.steps ?? []).find((x: any) => x.ordinal === 4);
  const q = s4?.result;
  if (!q || s4.status !== "succeeded") {
    summary.step4NotSucceeded++;
    continue;
  }

  const taskType = String(q.task_type || "").trim();
  if (!taskType || BANNED_GENERIC_TASK_TYPES.has(taskType)) {
    summary.genericTaskTypes.push(`${qid || r.global_idx}:${taskType}`);
  }

  const rawRefAns = String(q.reference_answer || "");
  const cleanRefAns = rawRefAns.replace(/\t/g, " ");
  const needSplit = cleanRefAns.length > maxCellChars;
  let finalRefAns = cleanRefAns;
  let splitMeta: { strategy: string; rowsRemoved: number } | null = null;
  if (needSplit) {
    const condensed = buildCondensedReferenceText(rawRefAns, Math.min(52000, maxCellChars - 2000));
    finalRefAns = condensed.text;
    splitMeta = { strategy: condensed.strategy, rowsRemoved: condensed.rowsRemoved };
    summary.companionDocxItems.push({
      qid: qid || `idx_${r.global_idx}`,
      acct,
      orig_len: rawRefAns.length,
      condensed_len: finalRefAns.length,
      strategy: condensed.strategy,
    });
  }
  if (finalRefAns.length > summary.maxCellLenAfterCompact) summary.maxCellLenAfterCompact = finalRefAns.length;

  const refCount = (Array.isArray(q.reference_files) ? q.reference_files.length : 0) + (needSplit ? 1 : 0);
  if (refCount > summary.maxRefCount) summary.maxRefCount = refCount;

  const expectedFields: Record<string, string> = {
    "任务名称": String(q.task_name ?? "").trim(),
    "任务类型": taskType,
    "prompt": String(q.question ?? ""),
    "考点rubric": formatDoubaoRubric(q.rubric),
    "作答思路": String(q.answer_approach ?? ""),
    "标准答案-文本": finalRefAns,
  };
  for (const [fn, fv] of Object.entries(expectedFields)) {
    if (!fv.trim()) throw new Error(`空字段拦截: ${qid || r.global_idx} ${fn} 为空`);
    if (fv.includes("[object Object]")) throw new Error(`序列化错误拦截: ${qid || r.global_idx} ${fn} 含 [object Object]`);
  }

  const checksums = Object.fromEntries(
    Object.entries(expectedFields).map(([k, v]) => [k, { length: v.length, sha256: sha256(v) }])
  );
  const item = {
    global_idx: r.global_idx,
    qid,
    workflow_id: wf,
    record_id: String(r.static["飞书record_id"] || ""),
    expected_fields: expectedFields,
    expected_field_checksums: checksums,
    expected_input_files: [] as any[],
    expected_ref_files: null as any[] | null,
    expected_protected_fields: {
      "二级行业": String(r.static["二级行业"] || ""),
      "L1职业簇": String(r.static["L1职业簇"] || ""),
      "L2职业": String(r.static["L2职业"] || ""),
    },
    expected_completion_status: "待返修",
    split_note: splitMeta,
  };

  if (!dryRun) {
    const qDir = path.join(outDir, safeSlug(acct), tableKey, qid || `idx_${r.global_idx}`);
    const inDir = path.join(qDir, "input");
    const refDir = path.join(qDir, "ref");
    fs.mkdirSync(qDir, { recursive: true });
    fs.writeFileSync(path.join(qDir, "fields.json"), JSON.stringify({ ...expectedFields, _orig_reference_answer_len: rawRefAns.length }, null, 2) + "\n", "utf8");
    if (needSplit) fs.writeFileSync(path.join(qDir, "reference_answer_full.txt"), rawRefAns, "utf8");

    if (!skipPdf) {
      pdfJobs.push({ item, wf, inDir, label: `${qid || r.global_idx}` });
    }

    const rendered: any[] = [];
    if (Array.isArray(q.reference_files) && q.reference_files.length > 0) {
      fs.mkdirSync(refDir, { recursive: true });
      const sanitized = q.reference_files.map((item: any) => ({
        ...item,
        name: sanitizeFileName(item.name || "attachment"),
      }));
      if (fs.readdirSync(refDir).filter(f => !f.startsWith(".") && f !== COMPANION_NAME).length === 0) {
        const renderedFiles = await renderReferenceFiles(rawRefAns, sanitized);
        for (const rf of renderedFiles) {
          fs.writeFileSync(path.join(refDir, sanitizeFileName(rf.name)), rf.bytes);
        }
      }
      for (const name of fs.readdirSync(refDir).filter(f => !f.startsWith(".") && f !== COMPANION_NAME).sort()) {
        const p = path.join(refDir, name);
        const buf = fs.readFileSync(p);
        rendered.push({ name, path: p, size_bytes: buf.length, sha256: sha256(buf) });
      }
    }

    if (needSplit) {
      fs.mkdirSync(refDir, { recursive: true });
      const docxPath = path.join(refDir, COMPANION_NAME);
      if (!fs.existsSync(docxPath)) {
        const bytes = await buildDocx(preparedTextDocument(rawRefAns, qid || `idx_${r.global_idx}`));
        fs.writeFileSync(docxPath, bytes);
      }
      const buf = fs.readFileSync(docxPath);
      rendered.push({ name: COMPANION_NAME, path: docxPath, size_bytes: buf.length, sha256: sha256(buf) });
    }
    item.expected_ref_files = rendered.length > 0 ? rendered : null;
  }

  if (!byAccount.has(acct)) byAccount.set(acct, new Map());
  const tMap = byAccount.get(acct)!;
  if (!tMap.has(tableKey)) tMap.set(tableKey, []);
  tMap.get(tableKey)!.push(item);
}

if (!dryRun && pdfJobs.length > 0) {
  let cursor = 0;
  const failures: string[] = [];
  const workers = Array.from({ length: Math.min(concurrency, pdfJobs.length) }, async () => {
    while (cursor < pdfJobs.length) {
      const idx = cursor++;
      const job = pdfJobs[idx];
      if (!fs.existsSync(job.inDir) || fs.readdirSync(job.inDir).filter(f => f.toLowerCase().endsWith(".pdf")).length === 0) {
        const res = await runPdfExport(job.wf, job.inDir);
        if (!res.ok) {
          failures.push(`${job.label} (${job.wf}): exit=${res.code} ${res.stderr.slice(0, 200)}`);
          continue;
        }
      }
      job.item.expected_input_files = fs.readdirSync(job.inDir)
        .filter(f => !f.startsWith(".") && f.toLowerCase().endsWith(".pdf"))
        .sort()
        .map(name => {
          const p = path.join(job.inDir, name);
          const buf = fs.readFileSync(p);
          return { name, path: p, size_bytes: buf.length, sha256: sha256(buf) };
        });
    }
  });
  await Promise.all(workers);
  if (failures.length > 0) {
    throw new Error(`material-pdf 批量导出失败 (${failures.length} 项):\n${failures.join("\n")}`);
  }
}

summary.autoBoundQidsCount = summary.autoBoundQids.length;

for (const [acct, tMap] of [...byAccount.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh-CN"))) {
  const tables = [...tMap.entries()].map(([tKey, items]) => ({
    ...TABLE_COORDS[tKey as keyof typeof TABLE_COORDS],
    items,
  }));
  const rowTotal = tables.reduce((s, t) => s + t.items.length, 0);
  const entry: any = { account_name: acct, tables: tables.length, rows: rowTotal };
  if (!dryRun) {
    fs.mkdirSync(outDir, { recursive: true });
    const manifestPath = path.join(outDir, `account_${safeSlug(acct)}.json`);
    const login = resolveFeishuLogin(track, acct);
    const manifest = {
      schema: "feishu-account-submission-manifest-v2",
      profile_id: track === "C" ? "Profile 1" : "Profile 3",
      account_name: login.name,
      account_title: login.title,
      ledger_account_name: acct,
      tables,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    entry.manifest_path = manifestPath;
  }
  const login = resolveFeishuLogin(track, acct);
  entry.feishu_login_name = login.name;
  entry.feishu_login_title = login.title;
  summary.accounts.push(entry);
}

console.log(JSON.stringify(summary, null, 2));
if (summary.genericTaskTypes.length > 0 || summary.step4NotSucceeded > 0 || summary.missingWorkflow > 0) {
  process.exit(2);
}
