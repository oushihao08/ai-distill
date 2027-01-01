// 飞书多维表返修预检导出。两种来源均留存分件、按题封装一个输入 ZIP，标答和证明各自独立。
// 职责：
//   1. --approved-manifests 模式（九期及核准包主路径，禁与 --skip-pdf 混用）：直接复用 cli/feishu-local-pack.ts 核验同一核准版的
//      全部 6 项正文、rubric、原生 inputs（.pdf/.docx/.xlsx/.png/.jpg/.jpeg，<=15MB）、answers 与可选 proofs（隔离在 公开/ 外），
//      绝不从 DB 步骤 4 混拼旧文本，纯人工包不虚造步骤 4；核准后超格/改名一律拦截。
//   2. 传统台账模式（六/七期兼容，支持 --ledger 覆盖）：移除非六期默认落 B7/C7 的猜测逻辑，精确枚举匹配 1226题目状态 / 1219质检状态，
//      禁止跨表按标题猜行，B9 核准待返修行目标为 "返修完成"。
//   3. 强制独占版本化 outDir（.preflight_version.json + SHA-256 绑定），拒绝静默复用旧目录或无版本残留文件。
// 副作用：写 --out-dir，显式 --review-dir 时另写隔离的私有附件复核库。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { buildDocx, preparedTextDocument } from "../../../../server/document-generation/docx.ts";
import { renderReferenceFiles } from "../../../../server/document-generation/reference-files.ts";
import { boundDelivery, renderBoundReferences, type BoundDelivery } from "../../../../server/document-generation/office-delivery.ts";
import { verifyOfficeCore } from "../../../../server/document-generation/office-evidence.ts";
import { nextOfficeVersion, officeContentHash, OFFICE_PROPERTIES_VERSION } from "../../../../server/document-generation/office-properties.ts";
import { formatDoubaoRubric } from "../../../../server/lifecycle/projects/doubao-projection.ts";
import { assertAttachmentBudget, packInputArchive } from "../../../../server/publishing/input-archives.ts";
import { loadLocalQuestion, MAX_NATIVE_INPUT_BYTES } from "../../../../cli/feishu-local-pack.ts";
import { canonicalJson } from "../../../../shared/workflow-config.ts";

const ROOT = "/Users/jack/Documents/codes/lvgou/ai-distill";
const DEFAULT_LEDGER_PATH = path.join(ROOT, "projects/豆包高经济价值/返修数据/返修材料包执行台账.json");
const API_BASE = "http://127.0.0.1:3700";
const COMPANION_NAME = "完整标准答案文本.docx";
const VERSION_MARKER = ".preflight_version.json";
const INPUT_PACKAGING = "input-zip-v1";
export const PROOF_FIELD_LONG_NAME = "AI证明材料（返修时可提供对应数据原始资料截图）";
export const PROOF_FIELD_COMPAT_NAMES = [PROOF_FIELD_LONG_NAME, "AI证明材料"] as const;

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

export const PASS_STATUSES = new Set(["题目通过", "一次通过", "通过"]);
export const REPAIRABLE_STATUSES = new Set([
  "AI率不通过",
  "难度不通过",
  "完备性不通过",
  "完备性和AI率都不通过",
  "AI率和完备性都不通过",
  "AI率不通过（需返修）",
  "AI率不通过（待返修）",
  "难度不通过（需返修）",
  "完备不通过（需返修）",
  "难度不合格需返修",
  "难度不足待返修",
  "完备性不通过（待返修）",
  "FDE完备不通过（待返修）",
]);

export interface TableCoord {
  table_id: string;
  track: "B" | "C";
  phase: "6" | "7" | "8" | "9";
  profile_id: string;
  base_token?: string;
  bitable_table_id?: string;
  view_id?: string;
  target_url: string;
  sidebar_table_name: string;
  locate_mode: "drawer_scan" | "search_jump";
  done_status: string;
  allowed_done_statuses: readonly string[];
  proof_field_name?: string;
  proof_field_id?: string;
}

export const TABLE_COORDS = {
  C6C1: {
    table_id: "C6C1",
    track: "C",
    phase: "6",
    profile_id: "Profile 1",
    target_url: "https://bytedance.larkoffice.com/base/ZM7ubVmoLadwUpsoZr9ccpJbnOe?table=tblSPcVVWXWIASY6&view=vewGp3Hg7f",
    sidebar_table_name: "1219质检结果",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成"],
  },
  C7C1: {
    table_id: "C7C1",
    track: "C",
    phase: "7",
    profile_id: "Profile 1",
    target_url: "https://bytedance.larkoffice.com/base/M0yfbV9vXad52psxS8GcuLUrngY?table=tblr6wfSTn92c9hT&view=vewgflIgSb",
    sidebar_table_name: "1219一次质检结果表",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成"],
  },
  C7C2: {
    table_id: "C7C2",
    track: "C",
    phase: "7",
    profile_id: "Profile 1",
    target_url: "https://bytedance.larkoffice.com/base/EWnLbm2quaFJbzs1iZYcCgWpnhO?table=tblJISnloMCApJbB&view=vewgflIgSb",
    sidebar_table_name: "1219第一次质检结果",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成"],
  },
  C8C1: {
    table_id: "C8C1",
    track: "C",
    phase: "8",
    profile_id: "Profile 1",
    base_token: "FzedbFHhQaUqrVsK084c3BVpnqe",
    bitable_table_id: "tbl0DnIxWB64hSx6",
    view_id: "vewgflIgSb",
    target_url: "https://bytedance.larkoffice.com/base/FzedbFHhQaUqrVsK084c3BVpnqe?table=tbl0DnIxWB64hSx6&view=vewgflIgSb",
    sidebar_table_name: "1216一次质检结果表",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成", "放弃返修"],
    proof_field_name: PROOF_FIELD_LONG_NAME,
  },
  C8C2: {
    table_id: "C8C2",
    track: "C",
    phase: "8",
    profile_id: "Profile 1",
    base_token: "BHjAb6XnGaN8E1sR2ahcw6fJnUc",
    bitable_table_id: "tblT4meB61Cqh1ox",
    view_id: "vewgflIgSb",
    target_url: "https://bytedance.larkoffice.com/base/BHjAb6XnGaN8E1sR2ahcw6fJnUc?table=tblT4meB61Cqh1ox&view=vewgflIgSb",
    sidebar_table_name: "1226一次质检结果表",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成", "放弃返修"],
    proof_field_name: PROOF_FIELD_LONG_NAME,
  },
  B6: {
    table_id: "B6",
    track: "B",
    phase: "6",
    profile_id: "Profile 3",
    target_url: "https://bytedance.larkoffice.com/base/XQQrby4nNaD8IusCyjOcV920nWb?table=tblTQmffBokxPSBt&view=vewerxGufK",
    sidebar_table_name: "1219质检结果",
    locate_mode: "search_jump",
    done_status: "", // B6 dropdown has NO 返修完成 option; explicitly pass job.doneStatus (e.g. "已完成")
    allowed_done_statuses: ["未完成", "已完成", "待返修", "废弃", "放弃返修"],
  },
  B7: {
    table_id: "B7",
    track: "B",
    phase: "7",
    profile_id: "Profile 3",
    target_url: "https://bytedance.larkoffice.com/base/ZPdMbKnh3aM2BZsiJGlc4bm2nIf?table=tblE4PRKwj4nnLuz&view=vewgflIgSb",
    sidebar_table_name: "第一次质检结果",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成", "修改中"],
  },
  B8: {
    table_id: "B8",
    track: "B",
    phase: "8",
    profile_id: "Profile 3",
    base_token: "XPKxbZ2o2aidWesCWf7cAuuOnHh",
    bitable_table_id: "tblnmosQGIls2pCm",
    view_id: "vewgflIgSb",
    target_url: "https://bytedance.larkoffice.com/base/XPKxbZ2o2aidWesCWf7cAuuOnHh?table=tblnmosQGIls2pCm&view=vewgflIgSb",
    sidebar_table_name: "1226一次质检结果表",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成", "放弃返修"],
    proof_field_name: PROOF_FIELD_LONG_NAME,
  },
  B9: {
    table_id: "B9",
    track: "B",
    phase: "9",
    profile_id: "Profile 3",
    base_token: "JVsNbPbOCaH458sQMS7cWw6anih",
    bitable_table_id: "tbl3BE5WVTTqIeDT",
    view_id: "vewgflIgSb",
    target_url: "https://bytedance.larkoffice.com/base/JVsNbPbOCaH458sQMS7cWw6anih?table=tbl3BE5WVTTqIeDT&view=vewgflIgSb",
    sidebar_table_name: "1226一次质检结果表",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成"],
    proof_field_name: PROOF_FIELD_LONG_NAME,
    proof_field_id: "fld7vOsGx3",
  },
  C9C1: {
    table_id: "C9C1",
    track: "C",
    phase: "9",
    profile_id: "Profile 1",
    base_token: "AtinbATzGaq2CMs3swicBUK3nQc",
    bitable_table_id: "tblSzrRIaZ8ruBDQ",
    view_id: "vewgflIgSb",
    target_url: "https://bytedance.larkoffice.com/base/AtinbATzGaq2CMs3swicBUK3nQc?table=tblSzrRIaZ8ruBDQ&view=vewgflIgSb",
    sidebar_table_name: "C1高经九出题表",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成"],
    proof_field_name: PROOF_FIELD_LONG_NAME,
    proof_field_id: "fldqZq4Uc3",
  },
  C9C2: {
    table_id: "C9C2",
    track: "C",
    phase: "9",
    profile_id: "Profile 1",
    base_token: "MXyxbnGBZawZBqs6vh0c6Wxvnnf",
    bitable_table_id: "tblXDBeWz9CjXQ3F",
    view_id: "vewgflIgSb",
    target_url: "https://bytedance.larkoffice.com/base/MXyxbnGBZawZBqs6vh0c6Wxvnnf?table=tblXDBeWz9CjXQ3F&view=vewgflIgSb",
    sidebar_table_name: "1226一次质检结果表",
    locate_mode: "drawer_scan",
    done_status: "返修完成",
    allowed_done_statuses: ["未完成", "已完成", "待返修", "返修完成"],
    proof_field_name: PROOF_FIELD_LONG_NAME,
    proof_field_id: "fldGTx9gox",
  },
} satisfies Record<string, TableCoord>;

export type TableKey = keyof typeof TABLE_COORDS;

const TABLE_ALIAS: Record<string, TableKey> = {
  B6: "B6",
  B7: "B7",
  B8: "B8",
  B9: "B9",
  C6C1: "C6C1",
  C7C1: "C7C1",
  C7C2: "C7C2",
  C8C1: "C8C1",
  C8C2: "C8C2",
  C8_1: "C8C1",
  C8_2: "C8C2",
  C9C1: "C9C1",
  C9C2: "C9C2",
  C9_1: "C9C1",
  C9_2: "C9C2",
};

const B_ACCOUNT_MAP: Record<string, { name: string; title: string }> = {
  "杨梦然": { name: "然也", title: "豆包账号" },
  "EGW-九盈-杨梦然": { name: "然也", title: "豆包账号" },
  "黄途": { name: "途途show", title: "豆包账号" },
  "EGW-九盈-黄途": { name: "途途show", title: "豆包账号" },
  "唐桂英": { name: "九盈-唐桂英", title: "豆包账号" },
  "EGW-九赢-唐桂英": { name: "九盈-唐桂英", title: "豆包账号" },
  "梁丽婷": { name: "EGW-九盈-梁丽婷", title: "豆包账号" },
  "唐龙": { name: "EGW-九盈-唐龙", title: "用户845197的组织" },
  "唐纯长": { name: "EGW-九盈-唐纯长", title: "飞书用户1782RB的组织" },
};

const C_ACCOUNT_MAP: Record<string, { name: string; title: string }> = {
  "杨政": { name: "杨政律师", title: "豆包账号" },
  "张静": { name: "张静律师", title: "豆包账号" },
  "李娜": { name: "85后李律师在重庆", title: "豆包账号" },
  "陈媛媛 内部": { name: "陈媛媛", title: "豆包账号" },
};

export function resolveFeishuLogin(track: string, ledgerAcct: string): { name: string; title: string } {
  if (track === "B") {
    return B_ACCOUNT_MAP[ledgerAcct] || { name: ledgerAcct.startsWith("EGW-") || ledgerAcct.startsWith("九盈-") ? ledgerAcct : `EGW-九盈-${ledgerAcct}`, title: "豆包账号" };
  }
  return C_ACCOUNT_MAP[ledgerAcct] || { name: ledgerAcct, title: "豆包账号" };
}

export function normalizeTableKey(raw: unknown): TableKey | null {
  const key = String(raw || "").trim().toUpperCase();
  return TABLE_ALIAS[key] || null;
}

export function validateTargetDoneStatus(tableKey: TableKey, requestedDoneStatus: string): string {
  const coord = TABLE_COORDS[tableKey];
  if (!coord) throw new Error(`未知目标表: ${String(tableKey)}`);
  const status = String(requestedDoneStatus || "").trim();
  if (!status) return "";
  if (!(coord.allowed_done_statuses as readonly string[]).includes(status)) {
    throw new Error(`目标表 ${tableKey} 不允许状态 "${status}"（实表允许：${coord.allowed_done_statuses.join(" / ")}）`);
  }
  return status;
}

/** 显式映射目标表；严禁把未知/非六期默认猜为 B7 或 C7。 */
export function inferTableKey(rec: any): TableKey | null {
  const end = String(rec?.static?.["归属端"] || "").trim();
  const explicit = normalizeTableKey(rec?.table_id || rec?.static?.["目标表"]);
  if (explicit) {
    const coord = TABLE_COORDS[explicit];
    if (end && coord.track !== (end === "B端" ? "B" : end === "C端" ? "C" : "")) return null;
    return explicit;
  }
  const ph = String(rec?.static?.["所属期次"] || "");
  const src = String(rec?.static?.["飞书来源表"] || "");
  if (end === "B端") {
    if (ph.includes("六")) return "B6";
    if (ph.includes("七")) return "B7";
    if (ph.includes("八")) return "B8";
    if (ph.includes("九")) return "B9";
    return null;
  }
  if (end === "C端") {
    if (ph.includes("六")) return "C6C1";
    if (ph.includes("七")) {
      if (src.includes("C2") || rec?.static?.["飞书表账号"] === "谭禅" || rec?.static?.["飞书表账号"] === "黄良川") return "C7C2";
      if (src.includes("C1") || src.includes("tblu18QtZqY9xoSF")) return "C7C1";
      return null;
    }
    if (ph.includes("八")) {
      if (src.includes("C8C2") || src.includes("C8_2") || src.includes("C2") || src.includes("tblT4meB61Cqh1ox")) return "C8C2";
      if (src.includes("C8C1") || src.includes("C8_1") || src.includes("C1") || src.includes("tbl0DnIxWB64hSx6")) return "C8C1";
      return null;
    }
    if (ph.includes("九")) {
      if (src.includes("C9C2") || src.includes("C9_2") || src.includes("C2") || src.includes("tblXDBeWz9CjXQ3F")) return "C9C2";
      if (src.includes("C9C1") || src.includes("C9_1") || src.includes("C1") || src.includes("tblSzrRIaZ8ruBDQ")) return "C9C1";
      return null;
    }
    return null;
  }
  return null;
}

/** 精确枚举判定行是否具备可写返修资格；修复 includes("通过") 误杀 "AI率不通过" 的致命缺陷。 */
export function classifyRowEligibility(liveRow: any): { eligible: boolean; reason: string } {
  if (!liveRow) return { eligible: false, reason: "UNMATCHED" };
  if (liveRow.found === false) return { eligible: false, reason: "NOT_FOUND" };
  if (liveRow.authorized === false) return { eligible: false, reason: "UNAUTHORIZED" };
  const lDone = String(liveRow.done || "").trim();
  if (!lDone) return { eligible: false, reason: "EMPTY_DONE" };
  if (lDone !== "待返修") return { eligible: false, reason: `DONE_${lDone}` };
  const lPass = String(liveRow.passStatus || "").trim();
  if (PASS_STATUSES.has(lPass)) return { eligible: false, reason: "PASSED" };
  if (lPass.includes("申诉")) return { eligible: false, reason: "APPEAL" };
  if (!lPass) return { eligible: false, reason: "EMPTY_PASS_STATUS" };
  if (!REPAIRABLE_STATUSES.has(lPass)) return { eligible: false, reason: `UNMATCHED_PASS_${lPass}` };
  return { eligible: true, reason: "ELIGIBLE" };
}

function printHelp(): void {
  console.log(`用法:
  # 两种模式均保留原分件，输入附件按题打一个 ZIP。标答和证明单列。请用新输出目录。
  # 可选 --review-dir <私有复核库> 隔离记录附件版本，不进入上传清单。
  # 核准版单源模式（推荐，九期主路径；禁止与 --skip-pdf 混用）:
  bun projects/豆包高经济价值/返修数据/submission-kit/preflight_export.ts \\
    --track <C|B> --approved-manifests <核准索引.json> --out-dir <全新输出目录> \\
    [--live-roster path1[,path2]] [--max-cell-chars 58000] [--max-input-bytes 15000000] [--verify-api] [--dry-run]

  # 传统六/七期台账模式（默认按脱敏分类逐份导出 <文书名>.pdf，无分册；--combined 合并为单文件 案卷材料.pdf；image 分册已废弃）:
  bun projects/豆包高经济价值/返修数据/submission-kit/preflight_export.ts \\
    --track <C|B> --out-dir <全新输出目录> [--ledger <台账.json>] [--accounts 账号1,账号2] \\
    [--live-roster path1[,path2]] [--concurrency 4] [--max-cell-chars 58000] [--skip-pdf|--combined] [--dry-run] [--include-unassigned]`);
}

function parseArgs(argv: string[]) {
  const opts: Record<string, string | boolean> = {};
  const valueFlags = new Set(["track", "approved-manifests", "out-dir", "review-dir", "ledger", "accounts", "live-roster", "concurrency", "max-cell-chars", "max-input-bytes"]);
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
        if (valueFlags.has(k)) throw new Error(`参数缺值: --${k}`);
        opts[k] = true;
      }
    }
  }
  return opts;
}

function parsePositiveIntArg(raw: string | boolean | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new Error(`参数 --${name} 须为正整数，当前: ${String(raw)}`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`参数 --${name} 须为正整数，当前: ${raw}`);
  return n;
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
  const notice = `\n\n【完整文本附件说明】因飞书单格字符上限，本单元格仅展示前段内容至段落边界；100% 未删减的完整标准答案原文已完整保存于「标准答案-附件」中的《${COMPANION_NAME}》及对应交付附件。`;
  const noTab = fullText.replace(/\r\n/g, "\n").replace(/\t/g, " ");
  const budget = targetMax - notice.length;
  let cut = noTab.lastIndexOf("\n", budget);
  if (cut < budget * 0.6) cut = budget;
  return { text: noTab.slice(0, cut).trimEnd() + notice, strategy: "paragraph-boundary-cut", rowsRemoved: -1 };
}

function normTitle(s: string): string {
  return String(s || "")
    .toLowerCase()
    .replace(/[\s，。、；：！？“”‘’"'（）()《》<>【】\[\]·\-—_:;,./?!]/g, "");
}

export function inferRosterTable(entry: any, filePath: string): TableKey | "" {
  const explicit = normalizeTableKey(entry?.table_id);
  if (explicit) return explicit;
  const sampleQid = String(entry?.rows?.[0]?.qid || "");
  if (sampleQid.startsWith("BGJ9")) return "B9";
  if (sampleQid.startsWith("BGJ8")) return "B8";
  if (sampleQid.startsWith("BGJ7")) return "B7";
  if (sampleQid.startsWith("BGJ6")) return "B6";
  if (sampleQid.startsWith("AGJ6") || sampleQid.startsWith("CGJ6")) return "C6C1";
  const base = path.basename(filePath).toLowerCase();
  if (base.includes("c8c1") || base.includes("c8_1")) return "C8C1";
  if (base.includes("c8c2") || base.includes("c8_2")) return "C8C2";
  if (base.includes("c9c1") || base.includes("c9_1")) return "C9C1";
  if (base.includes("c9c2") || base.includes("c9_2")) return "C9C2";
  if (base.includes("b9")) return "B9";
  if (base.includes("b8")) return "B8";
  if (base.includes("b7")) return "B7";
  if (base.includes("b6")) return "B6";
  if (base.includes("c6c1") || base.includes("c6_1")) return "C6C1";
  if (base.includes("c7c1") || base.includes("c7_1")) return "C7C1";
  if (base.includes("c7c2") || base.includes("c7_2")) return "C7C2";
  return "";
}

export function loadLiveRosters(pathsCsv: string) {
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
      if (!tId) throw new Error(`实扫清单缺少明确目标表标识（禁止跨表猜行）: ${fp}`);
      const keys = [...new Set([e.real, e.login, e.ledger_account_name].map(x => String(x || "").trim()).filter(Boolean))];
      for (const k of keys) seenAcctTables.add(`${tId}::${k}`);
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
          if (rq) byAcctAndQid.set(`${tId}::${k}::${rq}`, row);
          if (nt) {
            const tk = `${tId}::${k}::${nt}`;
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

/** 强制版本化独占 outDir：目录已存在时仅允许同 bundle_sha256 恢复，严禁复用无版本或不同版本的旧件。 */
export function prepareVersionedOutDir(outDir: string, bundleSha256: string): { resumed: boolean } {
  const markerPath = path.join(outDir, VERSION_MARKER);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(markerPath, JSON.stringify({ schema: "preflight-out-version-v1", bundle_sha256: bundleSha256 }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return { resumed: false };
  }
  const existing = fs.readdirSync(outDir).filter(f => f !== ".DS_Store");
  if (!existing.length) {
    fs.writeFileSync(markerPath, JSON.stringify({ schema: "preflight-out-version-v1", bundle_sha256: bundleSha256 }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return { resumed: false };
  }
  if (!fs.existsSync(markerPath)) {
    throw new Error(`拒绝复用非空且无版本标记的旧输出目录：${outDir}（请指定全新 --out-dir）`);
  }
  const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  if (marker?.bundle_sha256 !== bundleSha256) {
    throw new Error(`拒绝复用不同版本的旧输出目录：${outDir}（existing=${marker?.bundle_sha256}, current=${bundleSha256}）`);
  }
  return { resumed: true };
}

export function writeFileVerified(destPath: string, bytes: Uint8Array, expectedSha256: string): void {
  if (fs.existsSync(destPath)) {
    const existing = fs.readFileSync(destPath);
    if (sha256(existing) !== expectedSha256) {
      throw new Error(`拒绝复用摘要不一致的旧文件：${destPath}`);
    }
    return;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(destPath, bytes, { mode: 0o600, flag: "wx" });
  const written = fs.readFileSync(destPath);
  if (sha256(written) !== expectedSha256) {
    throw new Error(`拷贝校验失败（SHA-256 不一致）：${destPath}`);
  }
}

// 恢复历史题版会刷新步骤投影时间。只采用与成功尝试一致的完成时间。
export function referenceSourceTime(step: {finished_at?: string | null}, attempts: {ordinal:number; status:string; finished_at?:string | null}[]) {
  const stamp = step.finished_at;
  if (!stamp || !attempts.some(a => a.ordinal === 4 && a.status === "succeeded" && a.finished_at === stamp)) return;
  return new Date(stamp).toISOString();
}

export function materialPdfArgs(wf: string, inDir: string | undefined, combined = false) {
  const layout = combined ? ["--mode", "hybrid", "--combined"] : ["--mode", "hybrid"];
  return ["run", "ai-distill", "workflow", "material-pdf", "generate", "--workflow", wf, ...layout, ...(inDir ? ["--out-dir", inDir] : []), "--json"];
}

type CachedFile = { name: string; path: string; size_bytes: number; sha256: string };

/** 输入仅取核准或导出回执中有序列出的文件，不扫描题目录。源清单与实交版本分别留存。 */
export function buildInputDelivery(
  qDir: string,
  sourceKind: "approved_inputs" | "workflow_pdf",
  item: {
    manifest_sha256: string;
    expected_ref_files?: CachedFile[] | null;
    expected_proof_files?: CachedFile[] | null;
  },
  files: CachedFile[],
) {
  const sourceManifestSha = item.manifest_sha256;
  const inputs = files.map(({ name, path: filePath, size_bytes, sha256: expected }) => {
    const bytes = fs.readFileSync(filePath);
    if (bytes.length !== size_bytes || sha256(bytes) !== expected) {
      throw new Error(`打包前输入分件已变化：${name}`);
    }
    return { name, bytes };
  });
  const zip = packInputArchive(inputs);
  const refs = item.expected_ref_files ?? [];
  const proofs = item.expected_proof_files ?? [];
  assertAttachmentBudget([zip, ...refs, ...proofs]);
  const describe = ({ name, size_bytes, sha256 }: CachedFile) => ({ name, size_bytes, sha256 });
  const file = { name: zip.name, size_bytes: zip.bytes.length, sha256: sha256(zip.bytes) };
  const archive = {
    format: INPUT_PACKAGING,
    source_kind: sourceKind,
    members: files.map(describe),
    ...file,
  };
  const dest = path.join(qDir, "upload", zip.name);
  writeFileVerified(dest, zip.bytes, archive.sha256);
  return {
    source_manifest_sha256: sourceManifestSha,
    input_archive: archive,
    expected_input_files: [{ ...file, path: dest }],
    manifest_sha256: sha256(canonicalJson({
      source_manifest_sha256: sourceManifestSha,
      input_archive: archive,
      answers: refs.map(describe),
      proofs: proofs.map(describe),
    })),
  };
}

function verifiedFile(dir: string, name: string, expected: string, check?: (bytes: Buffer) => void): CachedFile {
  if (!name || path.basename(name)!==name || name.includes("\\") || !fs.lstatSync(dir).isDirectory()) {
    throw new Error("导出件路径无效");
  }
  const dest = path.join(dir, name);
  if (!fs.lstatSync(dest).isFile()) throw new Error("导出件必须为普通文件");
  const bytes = fs.readFileSync(dest);
  if (!bytes.length || sha256(bytes)!==expected) throw new Error(`导出件校验失败：${name}`);
  check?.(bytes);
  return {name,path:dest,size_bytes:bytes.length,sha256:expected};
}

/** 私有回执随本题版本保存在 ref/ 外，防止中断后重封装改变 Office 字节。 */
export function resumeReferences(dir:string, version:string, names:string[], sourceFinishedAt?:string):CachedFile[]|undefined {
  const receipt=path.join(dir,".reference-files.json");
  if (!fs.existsSync(receipt)) return;
  if (!fs.lstatSync(receipt).isFile()) throw new Error("标答分件回执必须为普通文件");
  const saved=JSON.parse(fs.readFileSync(receipt,"utf8"));
  if (saved.version!==version || !Array.isArray(saved.files) || names.length!==saved.files.length) {
    throw new Error("标答分件版本或件数变化");
  }
  if (saved.schema !== undefined && (saved.schema !== "reference-export-v2" ||
      saved.office_properties_version !== OFFICE_PROPERTIES_VERSION ||
      saved.source_finished_at !== (sourceFinishedAt ?? null))) {
    throw new Error("标答回执格式或来源版本变化");
  }
  return names.map((name,i)=>{
    const file=saved.files[i];
    if (file.name!==name) throw new Error("标答分件清单变化");
    return verifiedFile(path.join(dir,"ref"),name,file.sha256, bytes => {
      // 历史回执只记录分件摘要，不能补推生成履历。
      if (!saved.schema) return;
      if (name.endsWith(".pdf")) {
        const parent = saved.files[i-1];
        if (!parent?.office || parent.name.slice(0,-5)+".pdf" !== name ||
            file.derived_from?.name !== parent.name || file.derived_from?.sha256 !== parent.sha256) {
          throw new Error("标答 PDF 与来源文件不一致");
        }
      } else if (!file.office || file.office.source_finished_at !== sourceFinishedAt ||
                 !verifyOfficeCore(bytes, file.office, saved.office_properties_version)) {
        throw new Error("标答 Office 属性与回执不一致");
      }
    });
  });
}

/** 从已冻结题版生成标答。逐件来源仅存私有回执，交付清单仍只返回文件描述。 */
export async function exportReferences(
  dir: string, version: string, answer: string, files: {name:string; pdf:boolean}[],
  needSplit: boolean, sourceFinishedAt?: string, author?: BoundDelivery,
): Promise<CachedFile[]> {
  const specs = files.map(file => ({ ...file, name: sanitizeFileName(file.name || "attachment") }));
  const names = specs.flatMap(file => file.pdf ? [file.name, file.name.slice(0,-5)+".pdf"] : [file.name]);
  if (needSplit) names.push(COMPANION_NAME);
  if (new Set(names.map(n => n.normalize("NFC").toLowerCase())).size !== names.length) {
    throw new Error("标答附件或完整文本补件重名");
  }
  if(author && (await boundDelivery(author.workflow,author.store))?.fingerprint!==author.fingerprint){
    throw new Error("作者绑定已变化，请重新预检");
  }
  const prior = resumeReferences(dir, version, names, sourceFinishedAt);
  if (prior) return prior;
  const rendered = author
    ? await renderBoundReferences(author,answer,needSplit?[...specs,{name:COMPANION_NAME,pdf:false,paragraphs:[]}]:specs,sourceFinishedAt)
    : await renderReferenceFiles(answer, specs, undefined, sourceFinishedAt);
  if (needSplit && !author) {
    const source = preparedTextDocument(answer, "reference");
    const office = nextOfficeVersion(officeContentHash(source), undefined, sourceFinishedAt);
    const bytes = await buildDocx(source, {
      attachment: {name: COMPANION_NAME, role: "标准答案-附件", version: office},
    });
    rendered.push({name: COMPANION_NAME, bytes, office});
  }
  if (!rendered.length) return [];
  const outputs = rendered.map(({name, bytes}) => ({
    name, path: path.join(dir, "ref", name), size_bytes: bytes.length, sha256: sha256(bytes),
  }));
  const records = outputs.map(({name, sha256}, index) => {
    const {office, bytes} = rendered[index];
    if (office) {
      if (!verifyOfficeCore(Buffer.from(bytes), office)) throw new Error("标答生成属性核对失败");
      return {name, sha256, office};
    }
    const parent = outputs[index-1];
    if (!rendered[index-1]?.office || parent.name.slice(0,-5)+".pdf" !== name) {
      throw new Error("标答 PDF 缺少来源 Office 文件");
    }
    return {name, sha256, derived_from: {name: parent.name, sha256: parent.sha256}};
  });
  outputs.forEach((file, index) => writeFileVerified(file.path, rendered[index].bytes, file.sha256));
  const receipt = Buffer.from(JSON.stringify({
    schema: "reference-export-v2", version, office_properties_version: OFFICE_PROPERTIES_VERSION,
    source_finished_at: sourceFinishedAt ?? null, files: records,
  }));
  writeFileVerified(path.join(dir, ".reference-files.json"), receipt, sha256(receipt));
  return outputs;
}

/** CLI 的 artifacts 保留冻结顺序，不能依文件名重排同卷文书。 */
export function orderedPdfs(files: {filename:string;sha256:string}[], inDir: string): CachedFile[] {
  if (!Array.isArray(files) || !files.length) throw new Error("导出回执缺少输入 PDF");
  const remaining = new Set(fs.readdirSync(inDir).filter(name => name.toLowerCase().endsWith(".pdf")));
  const checked = files.map(file => {
    const name = file?.filename;
    if (!remaining.delete(name)) throw new Error("导出回执与目录中的 PDF 不一致");
    return verifiedFile(inDir,name,file.sha256);
  });
  if (remaining.size) throw new Error("导出目录含回执外 PDF");
  return checked;
}

type PdfExportResult = {ok:true; files:CachedFile[]} | {ok:false; code:number|null; stderr:string};

function runPdfExport(wf: string, inDir: string, combined: boolean): Promise<PdfExportResult> {
  return new Promise((resolve) => {
    const resume=fs.existsSync(inDir);
    if (resume && !fs.lstatSync(inDir).isDirectory()) throw new Error("输入路径必须为真实目录");
    // 重试仍从当前工作流取有序摘要。已有目录仅核对，不覆盖。
    const args=materialPdfArgs(wf,resume ? undefined : inDir,combined);
    const child = spawn(
      "bun",
      args,
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += String(d); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ ok: false, code: -1, stderr: `TIMEOUT after 300s\n${stderr}` });
    }, 300_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve({ok:false, code, stderr});
      try {
        const artifacts=JSON.parse(stdout).data.artifacts;
        resolve({ok:true, files:orderedPdfs(artifacts,inDir)});
      } catch (error) {
        resolve({ok:false, code, stderr:String(error)});
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stderr: String(err) });
    });
  });
}

function assertCleanExpectedFields(label: string, expectedFields: Record<string, string>) {
  for (const [fn, fv] of Object.entries(expectedFields)) {
    if (!fv.trim()) throw new Error(`空字段拦截: ${label} ${fn} 为空`);
    if (fv.includes("[object Object]")) throw new Error(`序列化错误拦截: ${label} ${fn} 含 [object Object]`);
  }
}

function normalizeProtectedFields(raw: any, label: string): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`缺少 protected_fields 对象: ${label}`);
  }
  const out: Record<string, string> = {};
  for (const key of ["二级行业", "L1职业簇", "L2职业"] as const) {
    if (!Object.prototype.hasOwnProperty.call(raw, key) || typeof raw[key] !== "string") {
      throw new Error(`protected_fields 缺少明确字符串字段 ${key}（允许空字符串 ""，禁止缺失）: ${label}`);
    }
    out[key] = raw[key];
  }
  return out;
}

export interface ApprovedManifestRunOptions {
  track: "B" | "C";
  approvedManifestsPath: string;
  outDir: string;
  reviewDir?: string;
  dryRun: boolean;
  maxCellChars: number;
  maxInputBytes?: number;
  liveRosterArg?: string;
  verifyApi?: boolean;
  apiBase?: string;
  fetcher?: typeof fetch;
}

export async function runApprovedManifestsMode(opts: ApprovedManifestRunOptions) {
  const indexRaw = JSON.parse(fs.readFileSync(path.resolve(opts.approvedManifestsPath), "utf8"));
  if (!indexRaw || indexRaw.schema !== "feishu-approved-manifests-v1" || !Array.isArray(indexRaw.entries) || !indexRaw.entries.length) {
    throw new Error("approved-manifests 索引须含 schema='feishu-approved-manifests-v1' 与非空 entries 数组");
  }
  const roster = opts.liveRosterArg ? loadLiveRosters(opts.liveRosterArg) : null;
  const maxInputBytes = opts.maxInputBytes ?? MAX_NATIVE_INPUT_BYTES;
  const fetcher = opts.fetcher ?? fetch;
  const apiBase = opts.apiBase ?? API_BASE;

  const summary = {
    mode: "approved_manifests",
    track: opts.track,
    dryRun: opts.dryRun,
    totalEntries: indexRaw.entries.length,
    excludedUnauthorized: [] as Array<{ table: string; qid: string; record_id: string }>,
    excludedProtected: [] as Array<{ table: string; qid: string; reason: string; done: string; passStatus: string }>,
    unmatchedInRoster: [] as Array<{ table: string; qid: string; acct: string }>,
    rosterBlockers: [] as Array<{ account_name: string; table_id: string; reason: string }>,
    genericTaskTypes: [] as string[],
    maxCellLen: 0,
    maxRefCount: 0,
    accounts: [] as Array<{ account_name: string; ledger_account_name: string; tables: number; rows: number; manifest_path?: string; manifest_sha256?: string }>,
  };

  const seenQids = new Set<string>();
  const seenRecords = new Set<string>();
  const recordedBlockers = new Set<string>();
  const prepared: Array<{
    acctKey: string;
    loginName: string;
    loginTitle: string;
    ledgerAcct: string;
    tableKey: TableKey;
    targetDoneStatus: string;
    item: any;
    loaded: Awaited<ReturnType<typeof loadLocalQuestion>>;
  }> = [];

  for (const entry of indexRaw.entries) {
    const entryTrack = String(entry?.track || "").trim().toUpperCase();
    if (entryTrack !== "B" && entryTrack !== "C") throw new Error(`核准条目缺少有效 track: ${JSON.stringify(entry?.qid || "")}`);
    if (entryTrack !== opts.track) continue;

    const tableKey = normalizeTableKey(entry?.table_id);
    if (!tableKey) throw new Error(`未知目标表 table_id=${String(entry?.table_id || "")}（严禁默认落表）`);
    const coord = TABLE_COORDS[tableKey];
    if (coord.track !== opts.track) throw new Error(`目标表 ${tableKey} 与 --track ${opts.track} 冲突`);

    const qid = String(entry?.qid || "").trim();
    const recordId = String(entry?.record_id || "").trim();
    if (!qid || !recordId) throw new Error(`核准条目必须同时绑定 qid 与 record_id: table=${tableKey}`);
    if (seenQids.has(`${tableKey}::${qid}`)) throw new Error(`重复核准条目 (table,qid): ${tableKey}::${qid}`);
    if (seenRecords.has(`${tableKey}::${recordId}`)) throw new Error(`重复核准条目 (table,record_id): ${tableKey}::${recordId}`);
    seenQids.add(`${tableKey}::${qid}`);
    seenRecords.add(`${tableKey}::${recordId}`);

    if (entry.authorized !== true) {
      summary.excludedUnauthorized.push({ table: tableKey, qid, record_id: recordId });
      continue;
    }

    const sourceType = String(entry?.source_type || "").trim();
    if (sourceType !== "system" && sourceType !== "manual") {
      throw new Error(`核准条目 source_type 须为 "system" 或 "manual": ${tableKey}::${qid}`);
    }
    const manifestPath = path.resolve(String(entry?.manifest_path || ""));
    const manifestSha = String(entry?.manifest_sha256 || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(manifestSha)) {
      throw new Error(`核准条目缺少 64 位 manifest_sha256: ${tableKey}::${qid}`);
    }

    const requestedDone = entry.done_status !== undefined ? String(entry.done_status).trim() : coord.done_status;
    const targetDoneStatus = validateTargetDoneStatus(tableKey, requestedDone);

    const ledgerAcct = String(entry?.ledger_account_name || entry?.account_name || "").trim();
    const loginName = String(entry?.account_name || resolveFeishuLogin(opts.track, ledgerAcct).name).trim();
    const loginTitle = String(entry?.account_title || resolveFeishuLogin(opts.track, ledgerAcct).title).trim();
    if (!loginName) throw new Error(`核准条目缺少飞书账号 account_name: ${tableKey}::${qid}`);

    if (roster) {
      const acctKeys = [...new Set([loginName, ledgerAcct].filter(Boolean))];
      let blocker: { account_name: string; table_id: string; reason: string } | undefined;
      for (const k of acctKeys) {
        blocker = roster.blockers.get(`${tableKey}::${k}`);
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
      for (const k of acctKeys) {
        liveRow = roster.byAcctAndQid.get(`${tableKey}::${k}::${qid}`);
        if (liveRow) break;
      }
      if (!liveRow) {
        summary.unmatchedInRoster.push({ table: tableKey, qid, acct: loginName });
        continue;
      }
      const elig = classifyRowEligibility(liveRow);
      if (!elig.eligible) {
        summary.excludedProtected.push({
          table: tableKey,
          qid,
          reason: elig.reason,
          done: String(liveRow.done || ""),
          passStatus: String(liveRow.passStatus || ""),
        });
        continue;
      }
    }

    const loaded = await loadLocalQuestion(manifestPath, manifestSha, { maxInputBytes });
    if (loaded.answer_mode === "public_only" || !("reference_answer" in loaded.question) || !("rubric" in loaded.question)) {
      throw new Error(`public_only 试答包不可用于飞书正式返修提交: ${tableKey}::${qid}`);
    }
    if (!loaded.inputs.length) {
      throw new Error(`拒绝空输入附件: ${tableKey}::${qid}`);
    }
    if (sourceType === "system") {
      if (entry.approved_attempt_id && String(entry.approved_attempt_id).toLowerCase() !== loaded.attempt_id.toLowerCase()) {
        throw new Error(`系统核准 attempt_id 不一致: ${tableKey}::${qid}`);
      }
      if (opts.verifyApi) {
        const resp = await fetcher(`${apiBase}/api/workflows/${loaded.workflow_id}`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} for system workflow ${loaded.workflow_id}`);
        const w: any = await resp.json();
        const s4 = (w.steps ?? []).find((x: any) => x.ordinal === 4);
        const s4Result = s4?.result;
        const succeededAttempts = (Array.isArray(w.attempts) ? w.attempts : []).filter((a: any) => a?.ordinal === 4 && a?.status === "succeeded");
        const matchedAttempt = succeededAttempts.find((a: any) => String(a?.id || "").toLowerCase() === loaded.attempt_id.toLowerCase());
        const qAny: any = loaded.question;
        if (!s4 || s4.status !== "succeeded" || !s4Result) {
          throw new Error(`系统步骤 4 未处于成功状态: ${tableKey}::${qid}`);
        }
        if (String(s4Result.question_version || "") !== String(qAny.question_version || "") || String(s4Result.rubric_version || "") !== String(qAny.rubric_version || "")) {
          throw new Error(`系统步骤 4 当前版本(question_version/rubric_version)与核准包不一致: ${tableKey}::${qid}`);
        }
        if (!matchedAttempt) {
          throw new Error(`系统步骤 4 成功尝试列表中未找到核准 attempt(${loaded.attempt_id}): ${tableKey}::${qid}`);
        }
      }
    }

    const q: any = loaded.question;
    const taskType = String(q.task_type || "").trim();
    if (!taskType || BANNED_GENERIC_TASK_TYPES.has(taskType)) {
      summary.genericTaskTypes.push(`${qid}:${taskType}`);
    }

    const refAns = String(q.reference_answer || "");
    if (refAns.length > opts.maxCellChars) {
      throw new Error(`核准版标准答案超单格上限(${refAns.length} > ${opts.maxCellChars})，须在核准前完成拆分/补全文 DOCX 并重新核准: ${tableKey}::${qid}`);
    }
    if (refAns.length > summary.maxCellLen) summary.maxCellLen = refAns.length;
    if (loaded.answers.length > summary.maxRefCount) summary.maxRefCount = loaded.answers.length;

    const expectedFields: Record<string, string> = {
      "任务名称": String(q.task_name ?? "").trim(),
      "任务类型": taskType,
      "prompt": String(q.question ?? ""),
      "考点rubric": formatDoubaoRubric(q.rubric),
      "作答思路": String(q.answer_approach ?? ""),
      "标准答案-文本": refAns,
    };
    assertCleanExpectedFields(`${tableKey}:${qid}`, expectedFields);
    const protectedFields = normalizeProtectedFields(entry.protected_fields, `${tableKey}:${qid}`);
    const checksums = Object.fromEntries(
      Object.entries(expectedFields).map(([k, v]) => [k, { length: v.length, sha256: sha256(v) }])
    );

    const expectedRefEmpty = entry.expected_ref_empty === true;
    const expectedProofPolicy: "replace" | "expect_empty" | "skip" =
      loaded.proofs.length > 0 ? "replace" : (entry.expected_proof_empty === true ? "expect_empty" : "skip");

    const item = {
      qid,
      record_id: recordId,
      source_type: sourceType,
      workflow_id: loaded.workflow_id,
      attempt_id: loaded.attempt_id,
      manifest_path: manifestPath,
      manifest_sha256: manifestSha,
      approved_bundle: true,
      expected_fields: expectedFields,
      expected_field_checksums: checksums,
      expected_input_files: [] as any[],
      expected_ref_files: loaded.answers.length > 0 ? ([] as any[]) : (expectedRefEmpty ? ([] as any[]) : null),
      expected_ref_policy: loaded.answers.length > 0 ? "replace" : (expectedRefEmpty ? "expect_empty" : "skip"),
      expected_proof_files: loaded.proofs.length > 0 ? ([] as any[]) : (expectedProofPolicy === "expect_empty" ? ([] as any[]) : null),
      expected_proof_policy: expectedProofPolicy,
      proof_field_name: "proof_field_name" in coord ? coord.proof_field_name : "",
      expected_protected_fields: protectedFields,
      expected_completion_status: "待返修",
    };

    prepared.push({ acctKey: loginName, loginName, loginTitle, ledgerAcct, tableKey, targetDoneStatus, item, loaded });
  }

  const bundleSha = sha256(canonicalJson({
    schema: "feishu-approved-export-v1",
    input_packaging: INPUT_PACKAGING,
    track: opts.track,
    items: prepared.map(p => ({
      table: p.tableKey,
      account_name: p.loginName,
      account_title: p.loginTitle,
      ledger_account_name: p.ledgerAcct,
      source_type: p.item.source_type,
      qid: p.item.qid,
      record_id: p.item.record_id,
      manifest_sha256: p.item.manifest_sha256,
      done_status: p.targetDoneStatus,
      ref_policy: p.item.expected_ref_policy,
      proof_policy: p.item.expected_proof_policy,
      protected_fields: p.item.expected_protected_fields,
    })),
  }));

  if (!opts.dryRun && prepared.length > 0) {
    prepareVersionedOutDir(opts.outDir, bundleSha);
    if (opts.reviewDir) {
      // 在第一题落库前同时排除本批次的其他核准目录。
      const {prepareReviewRoot} = await import("../../../../server/document-generation/attachment-review");
      await prepareReviewRoot(opts.reviewDir, [opts.outDir, ...prepared.map(p => path.dirname(p.item.manifest_path))]);
    }
  }

  const byAccount = new Map<string, { loginName: string; loginTitle: string; ledgerAcct: string; tables: Map<TableKey, { doneStatus: string; items: any[] }> }>();
  for (const p of prepared) {
    if (!opts.dryRun) {
      const qDir = path.join(opts.outDir, safeSlug(p.acctKey), p.tableKey, safeSlug(p.item.qid), p.item.manifest_sha256.slice(0, 12));
      const inDir = path.join(qDir, "input");
      const refDir = path.join(qDir, "ref");
      const proofDir = path.join(qDir, "proof");
      const fieldsPath = path.join(qDir, "fields.json");
      const fieldsBytes = Buffer.from(JSON.stringify(p.item.expected_fields, null, 2) + "\n", "utf8");
      writeFileVerified(fieldsPath, fieldsBytes, sha256(fieldsBytes));

      const inputFiles: CachedFile[] = [];
      for (const f of p.loaded.inputs) {
        const dest = path.join(inDir, f.name);
        const expectedDigest = sha256(f.bytes);
        writeFileVerified(dest, f.bytes, expectedDigest);
        inputFiles.push({ name: f.name, path: dest, size_bytes: f.bytes.length, sha256: expectedDigest });
      }
      if (p.loaded.answers.length > 0) {
        for (const f of p.loaded.answers) {
          const dest = path.join(refDir, f.name);
          const expectedDigest = sha256(f.bytes);
          writeFileVerified(dest, f.bytes, expectedDigest);
          p.item.expected_ref_files.push({ name: f.name, path: dest, size_bytes: f.bytes.length, sha256: expectedDigest });
        }
      }
      if (p.loaded.proofs.length > 0) {
        for (const f of p.loaded.proofs) {
          const dest = path.join(proofDir, f.name);
          const expectedDigest = sha256(f.bytes);
          writeFileVerified(dest, f.bytes, expectedDigest);
          p.item.expected_proof_files.push({ name: f.name, path: dest, size_bytes: f.bytes.length, sha256: expectedDigest });
        }
      }
      Object.assign(p.item, buildInputDelivery(qDir, "approved_inputs", p.item, inputFiles));
      if (opts.reviewDir) {
        const {reviewAttachments} = await import("../../../../server/document-generation/attachment-review");
        await reviewAttachments({
          root: opts.reviewDir, workflow: p.loaded.workflow_id, version: p.item.source_manifest_sha256,
          inputs: p.loaded.inputs, answers: p.loaded.answers,
          excludeDirs: [opts.outDir, path.dirname(p.item.manifest_path)],
        });
      }
    }
    if (!byAccount.has(p.acctKey)) {
      byAccount.set(p.acctKey, { loginName: p.loginName, loginTitle: p.loginTitle, ledgerAcct: p.ledgerAcct, tables: new Map() });
    }
    const accObj = byAccount.get(p.acctKey)!;
    if (!accObj.tables.has(p.tableKey)) accObj.tables.set(p.tableKey, { doneStatus: p.targetDoneStatus, items: [] });
    accObj.tables.get(p.tableKey)!.items.push(p.item);
  }

  for (const [, accObj] of [...byAccount.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh-CN"))) {
    const tables = [...accObj.tables.entries()].map(([tKey, group]) => ({
      ...TABLE_COORDS[tKey],
      done_status: group.doneStatus,
      items: group.items,
    }));
    const rowTotal = tables.reduce((s, t) => s + t.items.length, 0);
    const report: any = { account_name: accObj.loginName, ledger_account_name: accObj.ledgerAcct, tables: tables.length, rows: rowTotal };
    if (!opts.dryRun) {
      const manifestPath = path.join(opts.outDir, `account_${safeSlug(accObj.loginName)}.json`);
      const manifest = {
        schema: "feishu-account-submission-manifest-v3",
        bundle_sha256: bundleSha,
        profile_id: opts.track === "C" ? "Profile 1" : "Profile 3",
        account_name: accObj.loginName,
        account_title: accObj.loginTitle,
        ledger_account_name: accObj.ledgerAcct,
        tables,
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
      const manifestDigest = sha256(manifestBytes);
      writeFileVerified(manifestPath, manifestBytes, manifestDigest);
      report.manifest_path = manifestPath;
      report.manifest_sha256 = manifestDigest;
    }
    summary.accounts.push(report);
  }
  return summary;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help || !args.track || (!args["out-dir"] && !args["dry-run"])) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  const track = String(args.track).toUpperCase();
  if (track !== "C" && track !== "B") {
    throw new Error("--track 必须为 C 或 B");
  }
  const dryRun = Boolean(args["dry-run"]);
  const skipPdf = Boolean(args["skip-pdf"]);
  const combined = args.combined === true;
  if (args.combined !== undefined && (!combined || skipPdf || args["approved-manifests"])) {
    throw new Error("--combined 仅适用于传统台账导出 PDF，不接受参数值");
  }
  const includeUnassigned = Boolean(args["include-unassigned"]);
  const maxCellChars = parsePositiveIntArg(args["max-cell-chars"], 58000, "max-cell-chars");
  const maxInputBytes = parsePositiveIntArg(args["max-input-bytes"], MAX_NATIVE_INPUT_BYTES, "max-input-bytes");
  const concurrency = parsePositiveIntArg(args["concurrency"], 4, "concurrency");
  const outDir = args["out-dir"] ? path.resolve(String(args["out-dir"])) : "";
  const reviewDir = args["review-dir"] ? path.resolve(String(args["review-dir"])) : undefined;
  if (reviewDir && skipPdf) throw new Error("附件复核需要完整输入，不能与 --skip-pdf 混用");
  const liveRosterArg = args["live-roster"] ? String(args["live-roster"]) : "";

  if (args["approved-manifests"]) {
    if (skipPdf) throw new Error("--approved-manifests 核准模式禁止与 --skip-pdf 混用");
    const summary = await runApprovedManifestsMode({
      track,
      approvedManifestsPath: String(args["approved-manifests"]),
      outDir,
      reviewDir,
      dryRun,
      maxCellChars,
      maxInputBytes,
      liveRosterArg,
      verifyApi: Boolean(args["verify-api"]),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.genericTaskTypes.length > 0 || summary.unmatchedInRoster.length > 0 || summary.rosterBlockers.length > 0) {
      process.exit(2);
    }
    return;
  }

  const ledgerPath = args.ledger ? path.resolve(String(args.ledger)) : DEFAULT_LEDGER_PATH;
  const roster = liveRosterArg ? loadLiveRosters(liveRosterArg) : null;
  const accountFilter = args.accounts
    ? new Set(String(args.accounts).split(",").map(s => s.trim()).filter(Boolean))
    : null;

  const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
  const candidates = ledger.records.filter((r: any) => {
    if (r.static["归属端"] !== (track === "C" ? "C端" : "B端")) return false;
    if (r.exec_status !== "已重出待提交") return false;
    const acct = String(r.static["飞书表账号"] || "").trim();
    if (!includeUnassigned && (!acct || acct.includes("未分配"))) return false;
    if (accountFilter && !accountFilter.has(acct) && !accountFilter.has(String(r.static["出题人_真实姓名"] || ""))) return false;
    return true;
  });

  const summary = {
    mode: "legacy_ledger",
    track,
    dryRun,
    concurrency,
    totalCandidates: candidates.length,
    missingWorkflow: 0,
    unknownTable: 0,
    step4NotSucceeded: 0,
    genericTaskTypes: [] as string[],
    companionDocxItems: [] as Array<{ qid: string; acct: string; orig_len: number; condensed_len: number; strategy: string }>,
    missingQids: [] as Array<{ idx: number; acct: string; table: string }>,
    autoBoundQidsCount: 0,
    autoBoundQids: [] as Array<{ idx: number; acct: string; table: string; qid: string }>,
    excludedProtected: [] as Array<{ idx: number; acct: string; table: string; qid: string; reason: string; done: string; passStatus: string }>,
    notFoundInTable: [] as Array<{ idx: number; acct: string; table: string; qid: string }>,
    rosterBlockers: [] as Array<{ account_name: string; table_id: string; reason: string }>,
    unmatchedInRoster: [] as Array<{ idx: number; acct: string; table: string; title: string }>,
    maxCellLenAfterCompact: 0,
    maxRefCount: 0,
    accounts: [] as Array<{ account_name: string; tables: number; rows: number; manifest_path?: string }>,
  };
  const recordedBlockers = new Set<string>();
  const pdfJobs: Array<{ item: any; wf: string; inDir: string; label: string }> = [];
  const byAccount = new Map<string, Map<TableKey, any[]>>();

  const pendingExports: Array<{ author?:BoundDelivery; sourceFinishedAt?:string; qDir: string; inDir: string; fieldsBytes: Buffer; rawRefAns: string; needSplit: boolean; q: any; qid: string; globalIdx: number; item: any }> = [];

  for (const r of candidates) {
    const wf = String(r.exec_new_workflow_id || "").trim();
    let qid = String(r.static["平台题目ID"] || "").trim();
    const acct = String(r.static["飞书表账号"] || r.static["出题人_真实姓名"] || "").trim();
    const realName = String(r.static["出题人_真实姓名"] || "").trim();
    const tableKey = inferTableKey(r);
    if (!tableKey) {
      summary.unknownTable++;
      continue;
    }
    if (!wf) {
      summary.missingWorkflow++;
      continue;
    }
    validateTargetDoneStatus(tableKey, TABLE_COORDS[tableKey].done_status);

    if (roster) {
      const acctKeys = [...new Set([acct, realName, resolveFeishuLogin(track, acct).name].filter(Boolean))];
      let blocker: { account_name: string; table_id: string; reason: string } | undefined;
      for (const k of acctKeys) {
        blocker = roster.blockers.get(`${tableKey}::${k}`);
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
          liveRow = roster.byAcctAndQid.get(`${tableKey}::${k}::${qid}`);
          if (liveRow) break;
        }
      }
      // 九期严禁按标题猜行；仅六/七期历史未绑定题号记录允许同表同账号唯一标题匹配
      if (!liveRow && TABLE_COORDS[tableKey].phase !== "9") {
        const candidateTitles = [r.static["飞书任务名称"], r.static["飞书旧任务名称"]].map(normTitle).filter(Boolean);
        const matched = new Map<string, any>();
        for (const nt of candidateTitles) {
          for (const k of acctKeys) {
            for (const row of (roster.byAcctTableAndTitle.get(`${tableKey}::${k}::${nt}`) || [])) {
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
        const elig = classifyRowEligibility(liveRow);
        if (!elig.eligible) {
          summary.excludedProtected.push({
            idx: r.global_idx,
            acct,
            table: tableKey,
            qid: String(liveRow.qid || qid),
            reason: elig.reason,
            done: String(liveRow.done || ""),
            passStatus: String(liveRow.passStatus || ""),
          });
          continue;
        }
        if (!qid && liveRow.qid) {
          qid = String(liveRow.qid).trim();
          summary.autoBoundQids.push({ idx: r.global_idx, acct, table: tableKey, qid });
        }
      } else if (acctKeys.some(k => roster.seenAcctTables.has(`${tableKey}::${k}`))) {
        summary.unmatchedInRoster.push({ idx: r.global_idx, acct, table: tableKey, title: String(r.static["飞书任务名称"] || "") });
        continue;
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

    const sourceFinishedAt = referenceSourceTime(s4, w.attempts ?? []);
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
    assertCleanExpectedFields(String(qid || r.global_idx), expectedFields);

    const checksums = Object.fromEntries(
      Object.entries(expectedFields).map(([k, v]) => [k, { length: v.length, sha256: sha256(v) }])
    );
    const item: any = {
      global_idx: r.global_idx,
      qid,
      workflow_id: wf,
      record_id: String(r.static["飞书record_id"] || ""),
      question_material_origin: w.question_material_origin ?? null,
      expected_fields: expectedFields,
      expected_field_checksums: checksums,
      expected_input_files: [] as any[],
      expected_ref_files: null as any[] | null,
      expected_ref_policy: refCount > 0 ? "replace" : "skip",
      expected_proof_files: null,
      expected_proof_policy: "skip",
      expected_protected_fields: {
        "二级行业": String(r.static["二级行业"] || ""),
        "L1职业簇": String(r.static["L1职业簇"] || ""),
        "L2职业": String(r.static["L2职业"] || ""),
      },
      expected_completion_status: "待返修",
      split_note: splitMeta,
    };
    const author = refCount ? await boundDelivery(wf) : undefined;
    item.manifest_sha256 = sha256(canonicalJson({
      ...(author ? { author_binding: author.fingerprint } : {}),
      table: tableKey,
      qid,
      workflow_id: wf,
      record_id: item.record_id,
      question_material_origin: item.question_material_origin,
      expected_field_checksums: checksums,
      input_layout: skipPdf ? "none" : combined ? "hybrid-combined" : "hybrid-classified",
      reference_files: q.reference_files ?? [],
      reference_sha256: sha256(rawRefAns),
      office_properties_version: OFFICE_PROPERTIES_VERSION,
      source_finished_at: sourceFinishedAt ?? null,
      expected_protected_fields: item.expected_protected_fields,
    }));

    if (!dryRun) {
      const qDir = path.join(outDir, safeSlug(acct), tableKey, qid || `idx_${r.global_idx}`, item.manifest_sha256.slice(0, 12));
      const inDir = path.join(qDir, "input");
      const fieldsBytes = Buffer.from(JSON.stringify({ ...expectedFields, _orig_reference_answer_len: rawRefAns.length }, null, 2) + "\n", "utf8");
      pendingExports.push({ author, sourceFinishedAt, qDir, inDir, fieldsBytes, rawRefAns, needSplit, q, qid, globalIdx: r.global_idx, item });
    }

    if (!byAccount.has(acct)) byAccount.set(acct, new Map());
    const tMap = byAccount.get(acct)!;
    if (!tMap.has(tableKey)) tMap.set(tableKey, []);
    tMap.get(tableKey)!.push(item);
  }

  if (!dryRun && pendingExports.length > 0) {
    const legacyBundleSha = sha256(canonicalJson({
      input_packaging: skipPdf ? "none" : INPUT_PACKAGING,
      items: pendingExports.map(e => e.item.manifest_sha256),
    }));
    prepareVersionedOutDir(outDir, legacyBundleSha);

    for (const exp of pendingExports) {
      fs.mkdirSync(exp.qDir, { recursive: true, mode: 0o700 });
      writeFileVerified(path.join(exp.qDir, "fields.json"), exp.fieldsBytes, sha256(exp.fieldsBytes));
      if (exp.needSplit) {
        const fullBytes = Buffer.from(exp.rawRefAns, "utf8");
        writeFileVerified(path.join(exp.qDir, "reference_answer_full.txt"), fullBytes, sha256(fullBytes));
      }
      if (!skipPdf) {
        pdfJobs.push({ item: exp.item, wf: exp.item.workflow_id, inDir: exp.inDir, label: `${exp.qid || exp.globalIdx}` });
      }
      const rendered = await exportReferences(
        exp.qDir, exp.item.manifest_sha256, exp.rawRefAns, exp.q.reference_files ?? [],
        exp.needSplit, exp.sourceFinishedAt, exp.author,
      );
      exp.item.expected_ref_files = rendered.length > 0 ? rendered : null;
      exp.item.expected_ref_policy = rendered.length > 0 ? "replace" : "skip";
    }
  }

  if (!dryRun && pdfJobs.length > 0) {
    let cursor = 0;
    const failures: string[] = [];
    const workers = Array.from({ length: Math.min(concurrency, pdfJobs.length) }, async () => {
      while (cursor < pdfJobs.length) {
        const idx = cursor++;
        const job = pdfJobs[idx];
        const res = await runPdfExport(job.wf, job.inDir, combined);
        if (!res.ok) {
          failures.push(`${job.label} (${job.wf}): exit=${res.code} ${res.stderr.slice(0, 200)}`);
          continue;
        }
        try {
          const delivery = buildInputDelivery(path.dirname(job.inDir), "workflow_pdf", job.item, res.files);
          Object.assign(job.item, delivery);
          if (reviewDir) {
            const {reviewAttachments} = await import("../../../../server/document-generation/attachment-review");
            const readPart = (file: CachedFile) => {
              const bytes = fs.readFileSync(file.path);
              if (sha256(bytes) !== file.sha256) throw new Error("复核分件已变化");
              return {name: file.name, bytes};
            };
            await reviewAttachments({
              root: reviewDir, workflow: job.wf, version: delivery.manifest_sha256,
              inputs: res.files.map(readPart), answers: (job.item.expected_ref_files ?? []).map(readPart),
              excludeDirs: [outDir],
            });
          }
        } catch (error) {
          failures.push(`${job.label} (${job.wf}): ${String(error)}`);
        }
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
      ...TABLE_COORDS[tKey],
      items,
    }));
    const rowTotal = tables.reduce((s, t) => s + t.items.length, 0);
    const entry: any = { account_name: acct, tables: tables.length, rows: rowTotal };
    const login = resolveFeishuLogin(track, acct);
    if (!dryRun) {
      const manifestPath = path.join(outDir, `account_${safeSlug(acct)}.json`);
      const manifest = {
        schema: "feishu-account-submission-manifest-v2",
        profile_id: track === "C" ? "Profile 1" : "Profile 3",
        account_name: login.name,
        account_title: login.title,
        ledger_account_name: acct,
        tables,
      };
      const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
      writeFileVerified(manifestPath, bytes, sha256(bytes));
      entry.manifest_path = manifestPath;
    }
    entry.feishu_login_name = login.name;
    entry.feishu_login_title = login.title;
    summary.accounts.push(entry);
  }

  console.log(JSON.stringify(summary, null, 2));
  if (summary.genericTaskTypes.length > 0 || summary.step4NotSucceeded > 0 || summary.missingWorkflow > 0 || summary.unknownTable > 0) {
    process.exit(2);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
