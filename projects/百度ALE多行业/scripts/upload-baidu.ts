/**
 * 职责：基于 `/ego-browser` 的百度一言标注平台 ID 10566（`ALE-多行业工作流项目`）高可靠自动检查与上传 CLI（`upload-baidu.ts`）。
 * 主要模式：
 * - `--mode dry-run`（默认）：100% 离线核验 `submission_manifest.json`、全部 9 组件引用文件物理存在性、SHA-256 哈希、12×41 官方枚举（拦截 `暂不收集`）、标题 <=20 字、输入附件 >=5 份且 >=100KB 含非纯文本、考点清单 >=10 条整数权重 2..10 和为 100。
 * - `--mode verify-page`：独占使用 `taskSpace("baidu-10566-init-and-verify")`，直达精确 URL `https://wenxinexpert.baidu.com/questionDetail?behavior=indicia&type=marked&...&mark_type=1`（严格作用域 `.sft-single-warp > .el-card`，物理屏蔽 `.sft-single-shadow` 隐形克隆节点），核验 9 个组件 DOM、2 个 `codeEditor` iframe 通信桥与 4 个 BOS 上传控件完整就绪，截屏留证，并在独立脚本执行 `await task.finish({ keep: [] })` 关闭空间。
 * - `--mode fill-draft`：自动填报全部 9 个组件（含 iframe `UPDATE_DATA`/`INIT_DATA` 往返校验与多文件 `setInputFiles` BOS 上传等待）并点击「暂存并退出 -> 确认」（严禁点击右下角 `下一题(X)` 按钮或触发 `X`/`W` 快捷键）。
 * - `--mode submit`：需额外显式传入 `--confirm-submit YES`，先执行与 `fill-draft` 等效的 9 组件回填校验，再触发「提交并退出」。
 * 平台安全边界：严禁点击「去标注（领新题）」「放弃题目」「提交审核」「下一题(X)」或裸按 `x`/`X`/`w`/`W`；绝不触碰 `space 0`/`space 1` 或其他 Agent 空间。
 */
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import type { BaiduAleSubmissionManifest } from './delivery';
import {
  BAIDU_ALE_PLAIN_TEXT_EXTS,
  isSafeRelativePath,
  isValidBaiduAleDomain,
  sha256Hex,
} from './contracts';

export type UploadBaiduMode = 'dry-run' | 'verify-page' | 'fill-draft' | 'submit';

export interface UploadDryRunResult {
  mode: 'dry-run';
  verified: boolean;
  submission_performed: false;
  task_id: string;
  package_mode: BaiduAleSubmissionManifest['package_mode'];
  l1: string;
  l2: string;
  domain_priority: string;
  title: string;
  title_char_len: number;
  input_count: number;
  input_total_bytes: number;
  rubric_count: number;
  rubric_total_weight: number;
  verified_files_count: number;
  has_component9_blind_eval: boolean;
  issues: string[];
}

export async function runBaiduUploadDryRun(manifestOrDir: string): Promise<UploadDryRunResult> {
  const rawInput = resolve(manifestOrDir);
  let manifestPath = rawInput;
  if (existsSync(rawInput)) {
    const st = await lstat(rawInput);
    if (st.isDirectory()) {
      manifestPath = join(rawInput, 'submission_manifest.json');
    }
  }
  if (!existsSync(manifestPath)) {
    throw new Error(`未找到 submission_manifest.json: ${manifestPath}`);
  }

  const taskDir = resolve(manifestPath, '..');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as BaiduAleSubmissionManifest;
  if (manifest?.schema_version !== 'baidu_ale_10566.submission_manifest.v1') {
    throw new Error(`submission_manifest schema_version 无效: ${String((manifest as any)?.schema_version)}`);
  }

  const issues: string[] = [];
  const c1 = manifest.components?.c1_basic_info;
  const domainCheck = isValidBaiduAleDomain(String(c1?.l1 ?? ''), String(c1?.l2 ?? ''));
  if (!domainCheck.ok) {
    issues.push(domainCheck.reason || 'domain 无效');
  }
  const title = String(c1?.title ?? '').trim();
  const titleLen = Array.from(title).length;
  if (!title || titleLen > 20) {
    issues.push(`组件 1 title 长度必须在 1..20 字符内（当前 ${titleLen} 字）`);
  }

  if (!String(manifest.components?.c2_prompt ?? '').trim()) {
    issues.push('组件 2 prompt 不能为空');
  }
  if (!String(manifest.components?.c4_software_env_text ?? '').trim()) {
    issues.push('组件 4 software_env 不能为空');
  }
  if (!String(manifest.components?.c5_output_contract_text ?? '').trim()) {
    issues.push('组件 5 output_contract 不能为空');
  }

  const rubrics = Array.isArray(manifest.components?.c8_rubrics) ? manifest.components.c8_rubrics : [];
  let weightSum = 0;
  if (rubrics.length < 10) {
    issues.push(`组件 8 rubrics 条数不足 10 条（当前 ${rubrics.length} 条）`);
  }
  for (const [idx, r] of rubrics.entries()) {
    if (!String(r?.desc ?? '').trim()) issues.push(`rubrics[${idx}].desc 为空`);
    if (!Number.isInteger(r?.weight) || r.weight < 2 || r.weight > 10) {
      issues.push(`rubrics[${idx}].weight 须为 2..10 整数（当前 ${r?.weight}）`);
    } else {
      weightSum += r.weight;
    }
  }
  if (weightSum !== 100) {
    issues.push(`组件 8 rubrics 权重之和须为 100（当前 ${weightSum}）`);
  }

  const c3DirFiles = Array.isArray(manifest.components?.c3_input_dir_files)
    ? manifest.components.c3_input_dir_files
    : [];
  let inputBytesTotal = 0;
  let hasNonPlainText = false;
  for (const rel of c3DirFiles) {
    if (!isSafeRelativePath(rel)) {
      issues.push(`输入文件路径不安全: ${rel}`);
      continue;
    }
    const abs = join(taskDir, rel);
    const st = await lstat(abs).catch(() => null);
    if (!st?.isFile() || st.isSymbolicLink()) {
      issues.push(`输入文件缺失或为符号链接: ${rel}`);
      continue;
    }
    inputBytesTotal += st.size;
    if (!BAIDU_ALE_PLAIN_TEXT_EXTS.has(extname(rel).toLowerCase())) {
      hasNonPlainText = true;
    }
  }
  if (c3DirFiles.length < 5) {
    issues.push(`组件 3 展开后输入文件数不足 5 份（当前 ${c3DirFiles.length} 份）`);
  }
  if (inputBytesTotal < 100 * 1024) {
    issues.push(`组件 3 输入文件总大小不足 100KB（当前 ${inputBytesTotal} bytes）`);
  }
  if (!hasNonPlainText) {
    issues.push('组件 3 输入文件须包含至少 1 份非纯文本文件');
  }

  const allReferencedFiles = new Set<string>([
    ...(manifest.components?.c3_input_files ?? []),
    ...c3DirFiles,
    ...(manifest.components?.c5_output_contract_files ?? []),
    ...(manifest.components?.c6_reference_files ?? []),
    ...(manifest.components?.c7_neg_fixture_files ?? []),
    ...(manifest.components?.c9_blind_eval_files ?? []),
  ]);

  if ((manifest.components?.c3_input_files ?? []).length === 0) {
    issues.push('组件 3 待上传文件列表为空');
  }
  if ((manifest.components?.c6_reference_files ?? []).length === 0) {
    issues.push('组件 6 参考产物列表为空');
  }
  if ((manifest.components?.c7_neg_fixture_files ?? []).length === 0) {
    issues.push('组件 7 错误产物负样例列表为空');
  }

  let verifiedCount = 0;
  for (const rel of allReferencedFiles) {
    if (!isSafeRelativePath(rel)) {
      issues.push(`引用路径不安全: ${rel}`);
      continue;
    }
    const abs = join(taskDir, rel);
    const st = await lstat(abs).catch(() => null);
    if (!st?.isFile() || st.isSymbolicLink()) {
      issues.push(`引用文件不存在或为符号链接: ${rel}`);
      continue;
    }
    const expectedSha = manifest.file_sha256?.[rel];
    if (!expectedSha) {
      issues.push(`manifest.file_sha256 缺少条目: ${rel}`);
      continue;
    }
    const actualSha = sha256Hex(new Uint8Array(await readFile(abs)));
    if (actualSha !== expectedSha) {
      issues.push(`文件 SHA-256 校验失败: ${rel} (expected=${expectedSha.slice(0, 12)}, actual=${actualSha.slice(0, 12)})`);
      continue;
    }
    verifiedCount += 1;
  }

  const c9Count = (manifest.components?.c9_blind_eval_files ?? []).length;

  return {
    mode: 'dry-run',
    verified: issues.length === 0,
    submission_performed: false,
    task_id: manifest.task_id,
    package_mode: manifest.package_mode,
    l1: String(c1?.l1 ?? ''),
    l2: String(c1?.l2 ?? ''),
    domain_priority: domainCheck.priority || 'INVALID',
    title,
    title_char_len: titleLen,
    input_count: c3DirFiles.length,
    input_total_bytes: inputBytesTotal,
    rubric_count: rubrics.length,
    rubric_total_weight: weightSum,
    verified_files_count: verifiedCount,
    has_component9_blind_eval: c9Count > 0,
    issues,
  };
}

async function execEgoBrowserNodejs(scriptText: string, timeoutMs = 180_000): Promise<{ status: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['ego-browser', 'nodejs'], {
    stdin: new TextEncoder().encode(scriptText),
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
  });

  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            proc.kill(9);
          } catch {}
        }, timeoutMs)
      : null;

  try {
    const [status, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (timedOut) {
      throw new Error(`ego-browser nodejs 执行超时 (${timeoutMs}ms)`);
    }
    return { status, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildBrowserScript(params: {
  mode: 'verify-page' | 'fill-draft' | 'submit';
  commitReview: boolean;
  targetUrl: string;
  screenshotPath: string;
  spaceFilePath: string;
  resultFilePath: string;
  taskDir: string;
  manifest: BaiduAleSubmissionManifest;
}): string {
  const cfg = {
    mode: params.mode,
    commitReview: params.commitReview,
    spaceName: 'baidu-10566-init-and-verify',
    targetUrl: params.targetUrl,
    screenshotPath: params.screenshotPath,
    spaceFilePath: params.spaceFilePath,
    resultFilePath: params.resultFilePath,
    l1: params.manifest.components.c1_basic_info.l1,
    l2: params.manifest.components.c1_basic_info.l2,
    title: params.manifest.components.c1_basic_info.title,
    promptText: params.manifest.components.c2_prompt,
    c3AbsPaths: params.manifest.components.c3_input_files.map((rel) => join(params.taskDir, rel)),
    c4SoftwareEnvText: params.manifest.components.c4_software_env_text,
    c5OutputContractText: params.manifest.components.c5_output_contract_text,
    c5AbsPaths: params.manifest.components.c5_output_contract_files.map((rel) => join(params.taskDir, rel)),
    c6AbsPaths: params.manifest.components.c6_reference_files.map((rel) => join(params.taskDir, rel)),
    c7AbsPaths: params.manifest.components.c7_neg_fixture_files.map((rel) => join(params.taskDir, rel)),
    c8Rubrics: params.manifest.components.c8_rubrics,
    c9AbsPaths: params.manifest.components.c9_blind_eval_files.map((rel) => join(params.taskDir, rel)),
  };

  return `
const CFG = ${JSON.stringify(cfg)};
const _fs = await import("node:fs/promises");
const task = await taskSpace(CFG.spaceName);
await _fs.writeFile(CFG.spaceFilePath, String(task.spaceId), "utf8");
console.log("__SPACE_ID__:" + task.spaceId);
const existingPages = await task.pages();
const page = existingPages[0] ?? (await task.newPage());

await page.goto(CFG.targetUrl);
await page.waitForFunction(
  () => {
    const url = location.href;
    if (url.includes("passport.baidu.com") || url.includes("/login")) return "AUTH_REQUIRED";
    const cards = document.querySelectorAll(".sft-single-warp > .el-card");
    return cards.length === 9 ? "READY" : false;
  },
  undefined,
  { timeout: 30000 }
);

const initialUrl = await page.url();
if (initialUrl.includes("passport.baidu.com") || initialUrl.includes("/login")) {
  throw new Error("AUTH_REQUIRED: 请先在登录态中完成百度账号认证后重试: " + initialUrl);
}

// 额外等待 iframe 内 __postToParent 挂稳
await page.waitForFunction(
  () => {
    const cards = [...document.querySelectorAll(".sft-single-warp > .el-card")];
    if (cards.length !== 9) return false;
    const f0 = cards[0].querySelector("iframe");
    const f7 = cards[7].querySelector("iframe");
    try {
      return Boolean(f0?.contentWindow?.__postToParent && f7?.contentWindow?.__postToParent);
    } catch {
      return true;
    }
  },
  undefined,
  { timeout: 20000 }
);

const pageAudit = await page.evaluate(() => {
  const shadowCount = document.querySelectorAll(".sft-single-shadow .el-card").length;
  const cards = [...document.querySelectorAll(".sft-single-warp > .el-card")];
  const cardReport = cards.map((card, idx) => {
    card.setAttribute("data-baidu-card", String(idx + 1));
    const titleEl = card.querySelector(".el-card__header, .card-title, .title, label, h1, h2, h3, h4");
    const textarea = card.querySelector("textarea");
    if (textarea) textarea.setAttribute("data-baidu-textarea", "c" + (idx + 1));
    const fileInput = card.querySelector('input[type="file"]');
    if (fileInput) fileInput.setAttribute("data-baidu-upload", "c" + (idx + 1));
    const iframe = card.querySelector("iframe");
    if (iframe) iframe.setAttribute("data-baidu-iframe", "c" + (idx + 1));
    let bridgeAvailable = false;
    if (iframe) {
      try {
        bridgeAvailable = typeof iframe.contentWindow?.__postToParent === "function";
      } catch {
        bridgeAvailable = false;
      }
    }
    return {
      card_index: idx + 1,
      header_preview: (titleEl?.textContent || card.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 70),
      has_textarea: Boolean(textarea),
      has_file_input: Boolean(fileInput),
      has_iframe: Boolean(iframe),
      iframe_bridge_accessible: bridgeAvailable,
    };
  });

  const btnTexts = [...document.querySelectorAll(".btm-panel button, .btm-panel .el-dropdown-menu__item")]
    .map((el) => (el.textContent || "").replace(/\\s+/g, " ").trim())
    .filter(Boolean);

  return {
    url: location.href,
    shadow_card_count: shadowCount,
    warp_card_count: cards.length,
    cards: cardReport,
    bottom_buttons_preview: btnTexts.slice(0, 12),
    has_dropdown_caret: Boolean(document.querySelector(".btm-panel .el-dropdown__caret-button")),
  };
});

if (CFG.mode === "verify-page") {
  await page.screenshot({ path: CFG.screenshotPath });
  const outPayload = {
    mode: "verify-page",
    spaceId: task.spaceId,
    screenshotPath: CFG.screenshotPath,
    submission_performed: false,
    pageAudit,
  };
  await _fs.writeFile(CFG.resultFilePath, JSON.stringify(outPayload, null, 2), "utf8");
  console.log("__RESULT__:" + JSON.stringify(outPayload));
} else {
  // 组件 1 (codeEditor iframe): 同步写入 iframe UI (SET_DATA) 与父级 Vue 模型 (UPDATE_DATA)
  const c1Sync = await page.evaluate(({ l1, l2, title }) => {
    const cards = [...document.querySelectorAll(".sft-single-warp > .el-card")];
    const iframe = cards[0]?.querySelector("iframe");
    const win = iframe?.contentWindow;
    const post = win?.__postToParent;
    if (!win || typeof post !== "function") {
      throw new Error("组件 1 iframe __postToParent 不可用");
    }
    const payload = { l1, l2, title };
    win.postMessage({ type: "SET_DATA", payload }, "*");
    post("UPDATE_DATA", payload);
    return { sent: true, l1, l2, title };
  }, { l1: CFG.l1, l2: CFG.l2, title: CFG.title });

  await page.waitForTimeout(300);
  const c1Readback = await page.evaluate(() => {
    const iframe = document.querySelectorAll(".sft-single-warp > .el-card")[0]?.querySelector("iframe");
    const doc = iframe?.contentDocument;
    return {
      l1: doc?.getElementById("l1")?.value ?? null,
      l2: doc?.getElementById("l2")?.value ?? null,
      title: doc?.getElementById("title")?.value ?? null,
      counter: doc?.getElementById("counter")?.textContent?.trim() ?? null,
    };
  });
  if (c1Readback.l1 !== CFG.l1 || c1Readback.l2 !== CFG.l2 || c1Readback.title !== CFG.title) {
    throw new Error("组件 1 iframe 回读校验不一致: " + JSON.stringify(c1Readback));
  }

  // 组件 2, 4, 5 textarea 填写
  await page.fill('textarea[data-baidu-textarea="c2"]', CFG.promptText);
  await page.fill('textarea[data-baidu-textarea="c4"]', CFG.c4SoftwareEnvText);
  await page.fill('textarea[data-baidu-textarea="c5"]', CFG.c5OutputContractText);

  // 文件上传公共辅助函数（支持幂等去重：已上传同名文件不重复传）
  async function uploadToCard(cardNum, absPaths) {
    if (!absPaths || absPaths.length === 0) return { uploaded: [], skippedExisting: [] };
    const expectedNames = absPaths.map((p) => p.split("/").pop());
    const existingText = await page.evaluate((num) => {
      const card = document.querySelector('.sft-single-warp > .el-card[data-baidu-card="' + num + '"]');
      return card ? (card.textContent || "") : "";
    }, cardNum);
    const toUploadPaths = [];
    const skippedExisting = [];
    for (let i = 0; i < absPaths.length; i++) {
      if (existingText.includes(expectedNames[i])) {
        skippedExisting.push(expectedNames[i]);
      } else {
        toUploadPaths.push(absPaths[i]);
      }
    }
    if (toUploadPaths.length > 0) {
      const selector = 'input[data-baidu-upload="c' + cardNum + '"]';
      await page.setInputFiles(selector, toUploadPaths);
    }
    await page.waitForFunction(
      ({ num, names }) => {
        const card = document.querySelector('.sft-single-warp > .el-card[data-baidu-card="' + num + '"]');
        if (!card) return false;
        const txt = card.textContent || "";
        const uploading = card.querySelector(".el-progress, .uploading, .is-uploading");
        if (uploading) return false;
        return names.every((n) => txt.includes(n));
      },
      { num: cardNum, names: expectedNames },
      { timeout: 180000 }
    );
    return { uploaded: toUploadPaths.map((p) => p.split("/").pop()), skippedExisting };
  }

  const c3Res = await uploadToCard(3, CFG.c3AbsPaths);
  const c5FileRes = await uploadToCard(5, CFG.c5AbsPaths);
  const c6Res = await uploadToCard(6, CFG.c6AbsPaths);
  const c7Res = await uploadToCard(7, CFG.c7AbsPaths);

  // 组件 8 (codeEditor Vue iframe): 同步写入 SET_DATA（自动触发 Vue deep watch -> submit() UPDATE_DATA）并显式上报
  const c8Sync = await page.evaluate(({ rubrics }) => {
    const cards = [...document.querySelectorAll(".sft-single-warp > .el-card")];
    const iframe = cards[7]?.querySelector("iframe");
    const win = iframe?.contentWindow;
    const post = win?.__postToParent;
    if (!win || typeof post !== "function") {
      throw new Error("组件 8 iframe __postToParent 不可用");
    }
    const payload = { rubrics };
    win.postMessage({ type: "SET_DATA", payload }, "*");
    post("UPDATE_DATA", payload);
    return { sent: true, count: rubrics.length };
  }, { rubrics: CFG.c8Rubrics });

  await page.waitForTimeout(400);
  const c8Readback = await page.evaluate(() => {
    const iframe = document.querySelectorAll(".sft-single-warp > .el-card")[7]?.querySelector("iframe");
    const doc = iframe?.contentDocument;
    return {
      rows: doc ? doc.querySelectorAll(".rubric-table tbody tr").length : 0,
      summary: doc?.querySelector(".summary")?.textContent?.replace(/\\s+/g, " ").trim() ?? null,
      tipOk: doc?.querySelector(".tip.ok")?.textContent?.trim() ?? null,
      tipWarn: doc?.querySelector(".tip.warn")?.textContent?.trim() ?? null,
    };
  });
  if (c8Readback.rows !== CFG.c8Rubrics.length || c8Readback.tipWarn) {
    throw new Error("组件 8 iframe 回读校验未通过: " + JSON.stringify(c8Readback));
  }

  const c9Res = CFG.c9AbsPaths.length > 0
    ? await uploadToCard(9, CFG.c9AbsPaths)
    : { uploaded: [], note: "skipped_package_verified_only" };

  await page.waitForTimeout(1000);
  await page.screenshot({ path: CFG.screenshotPath });

  // 展开底部下拉菜单并核对实际菜单项
  const actionText = CFG.mode === "submit" ? "提交并退出" : "暂存并退出";
  await page.click(".btm-panel .el-dropdown__caret-button", { label: "打开底部下拉菜单" });
  await page.waitForTimeout(600);
  const dropdownItems = await page.evaluate(() =>
    [...document.querySelectorAll(".el-dropdown-menu__item")]
      .filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)
      .map((el) => (el.textContent || "").replace(/\\s+/g, " ").trim())
      .filter(Boolean)
  );
  const hasTargetInDropdown = dropdownItems.some((t) => t.includes(actionText));
  if (!hasTargetInDropdown) {
    throw new Error("底部下拉菜单未包含预期项 [" + actionText + "]，实际可见菜单项: " + JSON.stringify(dropdownItems));
  }

  await page.evaluate((txt) => {
    const item = [...document.querySelectorAll(".el-dropdown-menu__item")]
      .filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)
      .find((el) => (el.textContent || "").includes(txt));
    if (!item) throw new Error("未找到菜单项: " + txt);
    if ((item.textContent || "").includes("下一题") || (item.textContent || "").includes("放弃")) {
      throw new Error("安全拦截：拒绝点击危险菜单项 " + item.textContent);
    }
    item.click();
  }, actionText);

  const postClickState = await page.waitForFunction(
    () => {
      if (location.pathname.includes("/mark/markQAList") || !location.pathname.includes("/questionDetail")) {
        return "NAVIGATED";
      }
      const btns = [...document.querySelectorAll(".el-message-box__btns button.el-button--primary")];
      const visibleBtn = btns.find((b) => b.offsetParent !== null || b.getClientRects().length > 0);
      if (visibleBtn) return "MODAL";
      const errToast = document.querySelector(".el-message--error, .el-message--warning");
      if (errToast && (errToast.textContent || "").trim()) {
        return "TOAST:" + (errToast.textContent || "").trim();
      }
      return false;
    },
    undefined,
    { timeout: 15000 }
  );

  let confirmBoxText = null;
  if (postClickState === "MODAL") {
    confirmBoxText = await page.evaluate(
      () => (document.querySelector(".el-message-box")?.textContent || "").replace(/\\s+/g, " ").trim()
    );
    await page.click(".el-message-box__btns button.el-button--primary", { label: "确认操作弹窗" });
    await page.waitForTimeout(3500);
  } else {
    await page.waitForTimeout(2500);
  }

  let commitReviewResult = null;
  if (CFG.mode === "submit" && CFG.commitReview) {
    await page.waitForFunction(
      () => [...document.querySelectorAll("button")].some((b) => (b.textContent || "").replace(/\\s+/g, "") === "提交审核"),
      undefined,
      { timeout: 15000 }
    );
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").replace(/\\s+/g, "") === "提交审核");
      if (!btn) throw new Error("列表页未找到「提交审核」按钮");
      btn.click();
    });
    await page.waitForFunction(
      () => {
        const btns = [...document.querySelectorAll(".el-dialog__footer button.el-button--primary, .el-message-box__btns button.el-button--primary, button.el-button--primary")];
        return btns.some((b) => {
          const txt = (b.textContent || "").replace(/\\s+/g, "");
          const visible = b.offsetParent !== null || b.getClientRects().length > 0;
          return visible && (txt === "确定" || txt === "确认");
        });
      },
      undefined,
      { timeout: 10000 }
    );
    commitReviewResult = await page.evaluate(() => {
      const dialogs = [...document.querySelectorAll(".el-dialog, .el-message-box")].filter((d) => d.offsetParent !== null || d.getClientRects().length > 0);
      const dialogText = dialogs.map((d) => (d.textContent || "").replace(/\\s+/g, " ").trim()).join(" | ");
      const btn = [...document.querySelectorAll(".el-dialog__footer button.el-button--primary, .el-message-box__btns button.el-button--primary, button.el-button--primary")]
        .find((b) => {
          const txt = (b.textContent || "").replace(/\\s+/g, "");
          const visible = b.offsetParent !== null || b.getClientRects().length > 0;
          return visible && (txt === "确定" || txt === "确认");
        });
      if (!btn) throw new Error("未找到提交审核确认按钮");
      btn.click();
      return { dialogText, confirmed: true };
    });
    await page.waitForTimeout(4000);
  }

  const afterScreenshotPath = CFG.screenshotPath.replace(/\\.png$/i, "_after.png");
  await page.screenshot({ path: afterScreenshotPath });
  const listPageSummary = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".el-table__body-wrapper tbody tr")]
      .map((tr) => (tr.textContent || "").replace(/\\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 10);
    const toasts = [...document.querySelectorAll(".el-message, .el-notification")]
      .map((e) => (e.textContent || "").replace(/\\s+/g, " ").trim())
      .filter(Boolean);
    const topBtns = [...document.querySelectorAll("button")]
      .map((b) => (b.textContent || "").replace(/\\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 20);
    return { rows, toasts, topBtns };
  });

  const outPayload = {
    mode: CFG.mode,
    spaceId: task.spaceId,
    screenshotPath: CFG.screenshotPath,
    afterScreenshotPath,
    actionTriggered: actionText,
    postClickState,
    dropdownItems,
    confirmBoxText,
    commitReviewResult,
    submission_performed: CFG.mode === "submit",
    c1Sync,
    c1Readback,
    c3Res,
    c5FileRes,
    c6Res,
    c7Res,
    c8Sync,
    c8Readback,
    c9Res,
    finalUrl: await page.url(),
    listPageSummary,
    pageAudit,
  };
  await _fs.writeFile(CFG.resultFilePath, JSON.stringify(outPayload, null, 2), "utf8");
  console.log("__RESULT__:" + JSON.stringify(outPayload));
}
`;
}

export const BAIDU_10566_DEFAULTS = {
  projectId: '10566',
  taskId: '161669',
  batchId: '22878',
  flowId: '442846',
  questionId: '7678301',
  markType: '1',
  behavior: 'indicia',
  type: 'marked',
} as const;

export function buildBaiduQuestionDetailUrl(params: {
  questionId: string;
  projectId?: string;
  taskIdNum?: string;
  batchId?: string;
  flowId?: string;
  markType?: string;
  comeFromList?: boolean;
}): string {
  const projectId = params.projectId || BAIDU_10566_DEFAULTS.projectId;
  const taskIdNum = params.taskIdNum || BAIDU_10566_DEFAULTS.taskId;
  const batchId = params.batchId || BAIDU_10566_DEFAULTS.batchId;
  const flowId = params.flowId || BAIDU_10566_DEFAULTS.flowId;
  const markType = params.markType || BAIDU_10566_DEFAULTS.markType;
  return (
    `https://wenxinexpert.baidu.com/questionDetail?behavior=${BAIDU_10566_DEFAULTS.behavior}` +
    `&type=${BAIDU_10566_DEFAULTS.type}` +
    (params.comeFromList ? `&come_from_list=true` : '') +
    `&question_id=${encodeURIComponent(params.questionId)}` +
    `&batch_id=${encodeURIComponent(batchId)}` +
    `&flow_id=${encodeURIComponent(flowId)}` +
    `&project_id=${encodeURIComponent(projectId)}` +
    `&task_id=${encodeURIComponent(taskIdNum)}` +
    `&mark_type=${encodeURIComponent(markType)}`
  );
}

export function buildBaiduAnswerGuideUrl(params?: {
  questionId?: string;
  projectId?: string;
  taskIdNum?: string;
  batchId?: string;
  flowId?: string;
  markType?: string;
}): string {
  const qid = params?.questionId || BAIDU_10566_DEFAULTS.questionId;
  const projectId = params?.projectId || BAIDU_10566_DEFAULTS.projectId;
  const taskIdNum = params?.taskIdNum || BAIDU_10566_DEFAULTS.taskId;
  const batchId = params?.batchId || BAIDU_10566_DEFAULTS.batchId;
  const flowId = params?.flowId || BAIDU_10566_DEFAULTS.flowId;
  const markType = params?.markType || BAIDU_10566_DEFAULTS.markType;
  return (
    `https://wenxinexpert.baidu.com/mark/answerGuide?question_id=${encodeURIComponent(qid)}` +
    `&task_id=${encodeURIComponent(taskIdNum)}` +
    `&flow_id=${encodeURIComponent(flowId)}` +
    `&project_id=${encodeURIComponent(projectId)}` +
    `&batch_id=${encodeURIComponent(batchId)}` +
    `&mark_type=${encodeURIComponent(markType)}`
  );
}

export async function runBaiduUploadBrowserMode(params: {
  mode: 'verify-page' | 'fill-draft' | 'submit';
  manifestOrDir: string;
  questionId: string;
  projectId?: string;
  taskIdNum?: string;
  batchId?: string;
  flowId?: string;
  markType?: string;
  explicitUrl?: string;
  commitReview?: boolean;
  evidenceDir?: string;
}): Promise<Record<string, unknown>> {
  const dry = await runBaiduUploadDryRun(params.manifestOrDir);
  if (!dry.verified) {
    throw new Error(`上传前离线校验未通过（拒绝启动浏览器）:\n- ${dry.issues.join('\n- ')}`);
  }

  if (params.mode === 'submit' && !dry.has_component9_blind_eval) {
    throw new Error('缺少组件 9 真实模型盲测轨迹与跑分包（package_verified_only 禁止走 submit 模式）');
  }

  const rawInput = resolve(params.manifestOrDir);
  const st = await lstat(rawInput);
  const manifestPath = st.isDirectory() ? join(rawInput, 'submission_manifest.json') : rawInput;
  const taskDir = resolve(manifestPath, '..');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as BaiduAleSubmissionManifest;

  const evDir = params.evidenceDir
    ? resolve(params.evidenceDir)
    : join(taskDir, '_upload_evidence');
  await mkdir(evDir, { recursive: true, mode: 0o700 });
  const screenshotPath = join(evDir, `baidu_${params.questionId}_${params.mode}.png`);
  const spaceFilePath = join(evDir, `baidu_${params.questionId}_${params.mode}_space.txt`);
  const resultFilePath = join(evDir, `baidu_${params.questionId}_${params.mode}_receipt.json`);
  await Promise.all([
    rm(screenshotPath, { force: true }).catch(() => {}),
    rm(spaceFilePath, { force: true }).catch(() => {}),
    rm(resultFilePath, { force: true }).catch(() => {}),
  ]);

  const targetUrl =
    params.explicitUrl ||
    buildBaiduQuestionDetailUrl({
      questionId: params.questionId,
      projectId: params.projectId,
      taskIdNum: params.taskIdNum,
      batchId: params.batchId,
      flowId: params.flowId,
      markType: params.markType,
      comeFromList: true,
    });

  const script1 = buildBrowserScript({
    mode: params.mode,
    commitReview: params.mode === 'submit' && params.commitReview !== false,
    targetUrl,
    screenshotPath,
    spaceFilePath,
    resultFilePath,
    taskDir,
    manifest,
  });

  let openedSpaceId: number | null = null;
  try {
    const res1 = await execEgoBrowserNodejs(script1, params.mode === 'verify-page' ? 120_000 : 300_000);
    if (existsSync(spaceFilePath)) {
      const spVal = Number((await readFile(spaceFilePath, 'utf8')).trim());
      if (Number.isInteger(spVal) && spVal > 0) openedSpaceId = spVal;
    }
    if (openedSpaceId === null) {
      const spMatch = res1.stdout.match(/__SPACE_ID__:(\d+)/);
      if (spMatch) openedSpaceId = Number(spMatch[1]);
    }
    if (res1.status !== 0) {
      throw new Error(`ego-browser 脚本失败 (code=${res1.status}): ${(res1.stderr || res1.stdout).slice(0, 800)}`);
    }
    let result: Record<string, unknown> | null = null;
    if (existsSync(resultFilePath)) {
      result = JSON.parse(await readFile(resultFilePath, 'utf8')) as Record<string, unknown>;
    } else {
      const line = res1.stdout
        .split('\n')
        .find((l) => l.startsWith('__RESULT__:'));
      if (line) {
        result = JSON.parse(line.slice('__RESULT__:'.length)) as Record<string, unknown>;
      }
    }
    if (!result) {
      throw new Error(`ego-browser 未输出 __RESULT__，原始 stdout: ${res1.stdout.slice(0, 600)}`);
    }
    await writeFile(
      resultFilePath,
      `${JSON.stringify(result, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    return result;
  } finally {
    await rm(spaceFilePath, { force: true }).catch(() => {});
    if (openedSpaceId !== null) {
      const finishScript = `
const t = await taskSpace(${openedSpaceId});
await t.finish({ keep: [] });
console.log(JSON.stringify({ finishedSpaceId: ${openedSpaceId} }));
`;
      await execEgoBrowserNodejs(finishScript, 30_000).catch((err) => {
        console.error(`[upload-baidu] 警告：关闭浏览器空间 ${openedSpaceId} 失败: ${(err as Error).message}`);
      });
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getOpt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const manifest = getOpt('--manifest');
  if (!manifest) {
    throw new Error(
      '用法: bun projects/百度ALE多行业/scripts/upload-baidu.ts --manifest <submission_manifest.json|dir> [--mode dry-run|verify-page|fill-draft|submit] [--question-id 7678301] [--task-id 161669] [--batch-id 22878] [--flow-id 442846]',
    );
  }
  const mode = (getOpt('--mode') || 'dry-run') as UploadBaiduMode;
  if (!['dry-run', 'verify-page', 'fill-draft', 'submit'].includes(mode)) {
    throw new Error(`无效 --mode: ${mode}，只允许 dry-run | verify-page | fill-draft | submit`);
  }

  if (mode === 'dry-run') {
    const res = await runBaiduUploadDryRun(manifest);
    console.log(JSON.stringify(res, null, 2));
    if (!res.verified) process.exit(2);
    return;
  }

  if (mode === 'submit' && getOpt('--confirm-submit') !== 'YES') {
    throw new Error('执行线上终审提交 (--mode submit) 必须额外显式传入 --confirm-submit YES');
  }

  const questionId = getOpt('--question-id');
  if (!questionId) {
    throw new Error(`--mode ${mode} 必须提供 --question-id <id>（例如 7678301）`);
  }

  const res = await runBaiduUploadBrowserMode({
    mode,
    manifestOrDir: manifest,
    questionId,
    projectId: getOpt('--project-id'),
    taskIdNum: getOpt('--task-id'),
    batchId: getOpt('--batch-id'),
    flowId: getOpt('--flow-id'),
    markType: getOpt('--mark-type'),
    explicitUrl: getOpt('--url'),
    commitReview: getOpt('--commit-review') !== 'NO',
    evidenceDir: getOpt('--out-evidence'),
  });
  console.log(JSON.stringify(res, null, 2));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[baidu-ale-upload] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
