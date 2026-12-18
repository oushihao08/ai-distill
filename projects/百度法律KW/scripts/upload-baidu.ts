/**
 * 职责：基于 `ego-browser` 封装百度一言标注平台（ID 10553 / 模板 tpl_id=23181）的高可靠自动化上传与
 * 页面契约只读校验 CLI。严格默认运行 `--mode dry-run`，严禁未经授权触碰用户已有浏览器空间或擅自向
 * 未经 PMO 确认的线上题目写入/提交数据。
 *
 * 关键入口：`buildUploadPlan()`、`runEgoBrowserMode()`、`main()`。
 * 支持模式：
 *   - `dry-run`（默认）：本地完整核对 manifest、ZIP、参考成品与 6 组件映射预览，零浏览器启动；
 *   - `verify-page`：在专属空间 `baidu-10553-init-and-verify` 内只读打开目标详情页，校验全部 6 个表单组件与上传控件契约，零写入且收尾 `task.finish({ keep: [] })`；
 *   - `fill-draft`：通过 iframe `SET_DATA` 消息桥接与真实 `<input type="file">` 自动填报全 6 组件（不点最终提交）；
 *   - `submit`：填报完成后仅当显式传入 `--confirm-submit` 且全部页面复检通过后触发提交。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  BAIDU_PLATFORM_PROJECT_ID,
  BAIDU_PLATFORM_TEMPLATE_ID,
  countNonWhitespaceChars,
  validateBaiduLegalKwPackageContract,
  type SubmissionManifest,
} from './contracts';

export type UploadMode = 'dry-run' | 'verify-page' | 'fill-draft' | 'submit';

export const DEFAULT_EGO_SPACE = 'baidu-10553-init-and-verify';
export const DEFAULT_VERIFY_TARGET = {
  questionId: '7677956',
  batchId: '22871',
  flowId: '442920',
  taskId: '161707',
  markType: '1',
};

export interface UploadCliOptions {
  manifestPath: string;
  mode: UploadMode;
  questionId: string;
  batchId: string;
  flowId: string;
  platformTaskId: string;
  markType: string;
  behavior: 'indicia' | 'view';
  spaceName: string;
  screenshotPath?: string;
  confirmSubmit: boolean;
  json: boolean;
}

export interface UploadDryRunPlan {
  mode: UploadMode;
  platform_project_id: string;
  tpl_id: string;
  target_url: string;
  ego_space: string;
  question_id: string;
  task_id: string;
  read_only: boolean;
  checks_passed: boolean;
  component_1_meta: SubmissionManifest['meta'];
  component_2_prompt_non_ws_chars: number;
  component_3_manifest_lines: number;
  component_4_env_zip: {
    abs_path: string;
    size_bytes: number;
    file_count: number;
    sha256: string;
  };
  component_5_reference_files: Array<{
    filename: string;
    abs_path: string;
    size_bytes: number;
    sha256: string;
  }>;
  component_6_answer_points: {
    count: number;
    weight_sum: number;
    core_basis_count: number;
  };
}

export function buildQuestionDetailUrl(opts: {
  questionId: string;
  batchId?: string;
  flowId?: string;
  platformTaskId?: string;
  markType?: string;
  behavior?: 'indicia' | 'view';
}): string {
  const params = new URLSearchParams({
    behavior: opts.behavior ?? 'indicia',
    type: 'marked',
    question_id: opts.questionId,
    ...(opts.batchId ? { batch_id: opts.batchId } : {}),
    ...(opts.flowId ? { flow_id: opts.flowId } : {}),
    project_id: BAIDU_PLATFORM_PROJECT_ID,
    ...(opts.platformTaskId ? { task_id: opts.platformTaskId } : {}),
    mark_type: opts.markType ?? DEFAULT_VERIFY_TARGET.markType,
  });
  return `https://wenxinexpert.baidu.com/questionDetail?${params.toString()}`;
}

export function buildAnswerGuideUrl(opts: {
  questionId: string;
  platformTaskId?: string;
  flowId?: string;
  batchId?: string;
  markType?: string;
}): string {
  const params = new URLSearchParams({
    question_id: opts.questionId,
    ...(opts.platformTaskId ? { task_id: opts.platformTaskId } : {}),
    ...(opts.flowId ? { flow_id: opts.flowId } : {}),
    project_id: BAIDU_PLATFORM_PROJECT_ID,
    ...(opts.batchId ? { batch_id: opts.batchId } : {}),
    mark_type: opts.markType ?? DEFAULT_VERIFY_TARGET.markType,
  });
  return `https://wenxinexpert.baidu.com/mark/answerGuide?${params.toString()}`;
}

export function loadAndValidateSubmissionManifest(manifestPath: string): {
  manifest: SubmissionManifest;
  taskDir: string;
  envZipAbs: string;
  refFilesAbs: Array<{ filename: string; absPath: string; sizeBytes: number; sha256: string }>;
} {
  const absManifest = resolve(manifestPath);
  if (!existsSync(absManifest)) {
    throw new Error(`找不到 submission_manifest.json: ${absManifest}`);
  }
  const manifest = JSON.parse(readFileSync(absManifest, 'utf8')) as SubmissionManifest;
  if (!manifest.checks_passed) {
    throw new Error('manifest.checks_passed 不为 true，禁止上传未通过本地校验的题包');
  }
  const taskDir = dirname(absManifest);
  const envZipAbs = resolve(taskDir, manifest.environment_zip_relative_path);
  if (!existsSync(envZipAbs)) {
    throw new Error(`找不到组件4环境压缩包: ${envZipAbs}`);
  }

  const refFilesAbs = manifest.reference_files.map((item) => {
    const absPath = resolve(taskDir, item.relative_path);
    if (!existsSync(absPath)) {
      throw new Error(`找不到组件5参考成品文件: ${absPath}`);
    }
    return {
      filename: item.filename,
      absPath,
      sizeBytes: item.size_bytes,
      sha256: item.sha256,
    };
  });

  // 复用 contracts.ts 确定性硬校验，保证任何手工篡改都被挡回
  validateBaiduLegalKwPackageContract({
    meta: manifest.meta,
    prompt: manifest.prompt,
    explanation: manifest.explanation_text,
    reference_files: refFilesAbs.map((item) => ({
      filename: item.filename,
      encoding: 'base64',
      content_base64: readFileSync(item.absPath).toString('base64'),
    })),
    answer_points: manifest.answer_points,
  });

  return { manifest, taskDir, envZipAbs, refFilesAbs };
}

export function buildUploadDryRunPlan(opts: UploadCliOptions): {
  plan: UploadDryRunPlan;
  envZipAbs: string;
  refFilesAbs: Array<{ filename: string; absPath: string; sizeBytes: number; sha256: string }>;
  manifest: SubmissionManifest;
} {
  const { manifest, envZipAbs, refFilesAbs } = loadAndValidateSubmissionManifest(opts.manifestPath);
  const targetUrl = buildQuestionDetailUrl({
    questionId: opts.questionId,
    batchId: opts.batchId,
    flowId: opts.flowId,
    platformTaskId: opts.platformTaskId,
    markType: opts.markType,
    behavior: opts.behavior,
  });

  const plan: UploadDryRunPlan = {
    mode: opts.mode,
    platform_project_id: BAIDU_PLATFORM_PROJECT_ID,
    tpl_id: BAIDU_PLATFORM_TEMPLATE_ID,
    target_url: targetUrl,
    ego_space: opts.spaceName,
    question_id: opts.questionId,
    task_id: manifest.task_id,
    read_only: opts.mode === 'dry-run' || opts.mode === 'verify-page',
    checks_passed: manifest.checks_passed,
    component_1_meta: manifest.meta,
    component_2_prompt_non_ws_chars: countNonWhitespaceChars(manifest.prompt),
    component_3_manifest_lines: manifest.attachment_manifest_text.split(/\r?\n/).length,
    component_4_env_zip: {
      abs_path: envZipAbs,
      size_bytes: manifest.environment_zip_size_bytes,
      file_count: manifest.environment_file_count,
      sha256: manifest.environment_zip_sha256,
    },
    component_5_reference_files: refFilesAbs.map((f) => ({
      filename: f.filename,
      abs_path: f.absPath,
      size_bytes: f.sizeBytes,
      sha256: f.sha256,
    })),
    component_6_answer_points: {
      count: manifest.answer_points.length,
      weight_sum: manifest.answer_points.reduce((a, b) => a + b.weight, 0),
      core_basis_count: manifest.answer_points.filter((p) => p.type === '答复的核心依据').length,
    },
  };

  return { plan, envZipAbs, refFilesAbs, manifest };
}

function buildEgoVerifyPageScript(config: {
  spaceName: string;
  targetUrl: string;
  questionId: string;
  screenshotPath?: string;
}): string {
  return `
const cfg = ${JSON.stringify(config)};
let task = null;
let page = null;
try {
  task = await taskSpace(cfg.spaceName);
  page = (await task.pages())[0] ?? (await task.newPage());
  await page.goto(cfg.targetUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => {
      const txt = document.body?.innerText || '';
      if (!txt.includes('填写题目基本信息') || !txt.includes('填写答复要点')) return false;
      const visible = Array.from(document.querySelectorAll('iframe')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 10 && r.height > 10;
      });
      if (visible.length < 3) return false;
      const ids = visible
        .map((el) => {
          try {
            return Number(el.contentWindow?.__COMPONENT_ID);
          } catch {
            return 0;
          }
        })
        .filter(Boolean);
      return ids.includes(62) && ids.includes(63) && ids.includes(64);
    },
    undefined,
    { timeout: 25000 },
  );
  await page.waitForTimeout(800);
  const finalUrl = await page.url();
  if (/passport\\.baidu\\.com|login/i.test(finalUrl)) {
    throw new Error('EGO_NOT_LOGGED_IN: 页面跳转到登录页 ' + finalUrl);
  }
  const inspection = await page.evaluate(() => {
    const bodyText = (document.body?.innerText || '').trim();
    const labels = [
      '填写题目基本信息',
      '构建题目',
      '任务附件',
      '上传任务附件',
      '标准答案与文字说明',
      '填写答复要点',
    ];
    const labelPresence = Object.fromEntries(labels.map((lbl) => [lbl, bodyText.includes(lbl)]));
    const iframes = Array.from(document.querySelectorAll('iframe')).map((el, idx) => {
      const rect = el.getBoundingClientRect();
      let componentId = null;
      let textPreview = '';
      try {
        componentId = el.contentWindow?.__COMPONENT_ID ?? null;
        textPreview = (el.contentDocument?.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
      } catch (e) {
        textPreview = 'cross-origin:' + String(e);
      }
      return {
        index: idx,
        className: el.className,
        visible: rect.width > 10 && rect.height > 10,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        componentId,
        textPreview,
      };
    });
    const textareas = Array.from(document.querySelectorAll('textarea')).map((el, idx) => {
      const rect = el.getBoundingClientRect();
      const parentBox = el.closest('.el-form-item, .sft-textarea-view, [class*="component"]');
      return {
        index: idx,
        visible: rect.width > 10 && rect.height > 10,
        placeholder: el.placeholder || '',
        readOnly: el.readOnly,
        disabled: el.disabled,
        contextSlice: (parentBox?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      };
    });
    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]')).map((el, idx) => {
      const container = el.closest('.el-form-item, .sft-file-upload-view, .sft-textarea-view, [class*="upload"]');
      const rect = (container || el).getBoundingClientRect();
      return {
        index: idx,
        visibleContainer: rect.width > 10 && rect.height > 10,
        accept: el.accept || '',
        multiple: Boolean(el.multiple),
        disabled: Boolean(el.disabled),
        acceptsZip: (el.accept || '').includes('.zip'),
        contextSlice: (container?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 100),
      };
    });
    const actionButtons = Array.from(document.querySelectorAll('button'))
      .map((btn) => (btn.innerText || '').replace(/\\s+/g, ' ').trim())
      .filter((t) => /提交|保存|暂存|上一题|下一题|批注|答题指南/.test(t));
    const liveRoot = document.querySelector('.sft-single-list');
    const activeUploadedFiles = {
      comp4EnvFiles: liveRoot
        ? Array.from(
            liveRoot.querySelectorAll('.sft-file-upload-view .file-list:not(.is-history) .file-card .name-text'),
          ).map((el) => (el.textContent || '').trim())
        : [],
      comp5RefFiles: liveRoot
        ? Array.from(
            liveRoot.querySelectorAll('.sft-textarea-input.real-input-container .file-card .name-text'),
          ).map((el) => (el.textContent || '').trim())
        : [],
    };
    const liveIframes = liveRoot
      ? Array.from(liveRoot.querySelectorAll('iframe')).filter((el) => !el.closest('.sft-single-shadow'))
      : [];
    const liveFormSnapshot = {};
    for (const ifr of liveIframes) {
      try {
        const cid = Number(ifr.contentWindow?.__COMPONENT_ID);
        const doc = ifr.contentDocument;
        if (!cid || !doc) continue;
        if (cid === 62) {
          const inputs = Array.from(doc.querySelectorAll('input')).map((inp) => ({
            id: inp.id || '',
            placeholder: inp.placeholder || '',
            value: inp.value || '',
          }));
          liveFormSnapshot[62] = {
            text: (doc.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
            inputs,
          };
        } else if (cid === 63) {
          const taVal = doc.querySelector('textarea')?.value || '';
          liveFormSnapshot[63] = {
            nonWsChars: taVal.replace(/\\s+/g, '').length,
            preview: taVal.replace(/\\s+/g, ' ').trim().slice(0, 120),
          };
        } else if (cid === 64) {
          const txt = (doc.body?.innerText || '').replace(/\\s+/g, ' ').trim();
          liveFormSnapshot[64] = {
            headerSlice: txt.slice(0, 140),
            hasPendingWarn: txt.includes('待完善'),
          };
        }
      } catch {}
    }
    const liveTextareas = liveRoot
      ? Array.from(liveRoot.querySelectorAll('textarea'))
          .filter((el) => !el.closest('.sft-single-shadow'))
          .map((el) => ({ length: (el.value || '').length, preview: (el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 100) }))
      : [];
    return {
      title: document.title,
      labelPresence,
      iframeCount: iframes.length,
      iframes,
      textareaCount: textareas.length,
      textareas,
      fileInputCount: fileInputs.length,
      fileInputs,
      actionButtons,
      activeUploadedFiles,
      liveFormSnapshot,
      liveTextareas,
    };
  });
  let screenshotSaved = null;
  if (cfg.screenshotPath) {
    screenshotSaved = await page.screenshot({ path: cfg.screenshotPath });
  }
  console.log('BAIDU_EGO_RESULT_JSON:' + JSON.stringify({
    ok: true,
    mode: 'verify-page',
    read_only: true,
    space: cfg.spaceName,
    url: finalUrl,
    question_id: cfg.questionId,
    screenshot: screenshotSaved,
    inspection,
  }));
} finally {
  if (task) {
    await task.finish({ keep: [] });
  }
}
`;
}

function buildEgoFillScript(config: {
  spaceName: string;
  targetUrl: string;
  mode: 'fill-draft' | 'submit';
  confirmSubmit: boolean;
  meta: SubmissionManifest['meta'];
  prompt: string;
  attachmentManifestText: string;
  envZipAbs: string;
  explanationText: string;
  refFilePaths: string[];
  answerPoints: SubmissionManifest['answer_points'];
  screenshotPath?: string;
}): string {
  return `
const cfg = ${JSON.stringify(config)};
let task = null;
let page = null;
try {
  task = await taskSpace(cfg.spaceName);
  page = (await task.pages())[0] ?? (await task.newPage());
  await page.goto(cfg.targetUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => {
      const txt = document.body?.innerText || '';
      if (!txt.includes('填写题目基本信息') || !txt.includes('填写答复要点')) return false;
      const visible = Array.from(document.querySelectorAll('iframe')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 10 && r.height > 10;
      });
      if (visible.length < 3) return false;
      const ids = visible
        .map((el) => {
          try {
            return Number(el.contentWindow?.__COMPONENT_ID);
          } catch {
            return 0;
          }
        })
        .filter(Boolean);
      return ids.includes(62) && ids.includes(63) && ids.includes(64);
    },
    undefined,
    { timeout: 25000 },
  );
  await page.waitForTimeout(800);
  const finalUrl = await page.url();
  if (/passport\\.baidu\\.com|login/i.test(finalUrl)) {
    throw new Error('EGO_NOT_LOGGED_IN: 请先在当前账号登录百度一言平台');
  }

  // 1) 仅锁定真实活动表单容器 .sft-single-list（排除虚拟滚动高度测量克隆层 .sft-single-shadow）
  const targets = await page.evaluate((payload) => {
    const inLiveList = (el) => Boolean(el.closest('.sft-single-list')) && !el.closest('.sft-single-shadow');
    const iframes = Array.from(document.querySelectorAll('iframe')).filter(inLiveList);
    const byCompId = new Map();
    for (const ifr of iframes) {
      try {
        const cid = Number(ifr.contentWindow?.__COMPONENT_ID);
        if (cid) byCompId.set(cid, ifr);
      } catch {}
    }
    const postTo = (cid, data) => {
      const ifr = byCompId.get(cid);
      if (!ifr || !ifr.contentWindow) {
        throw new Error('未在 .sft-single-list 找到组件 iframe __COMPONENT_ID=' + cid);
      }
      ifr.contentWindow.postMessage({ type: 'SET_DATA', payload: data }, '*');
      return true;
    };
    postTo(62, payload.meta);
    postTo(63, { prompt: payload.prompt });
    postTo(64, { points: payload.answerPoints });

    const allTextareas = Array.from(document.querySelectorAll('textarea'));
    let ta60Idx = -1;
    let ta61Idx = -1;
    allTextareas.forEach((el, idx) => {
      if (!inLiveList(el) || el.disabled || el.readOnly) return;
      const cardText = (el.closest('.sft-single-warp, .sft-textarea-view, .el-card')?.innerText || '');
      if (ta60Idx < 0 && (cardText.includes('任务附件清单') || cardText.includes('附件的清单'))) {
        ta60Idx = idx;
      } else if (ta61Idx < 0 && (cardText.includes('标准答案') || cardText.includes('文字说明'))) {
        ta61Idx = idx;
      }
    });
    if (ta60Idx < 0 || ta61Idx < 0) {
      throw new Error('未在 .sft-single-list 定位到两个必填 textarea: ta60Idx=' + ta60Idx + ', ta61Idx=' + ta61Idx);
    }

    const allFileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    let envFileIdx = -1;
    let refFileIdx = -1;
    allFileInputs.forEach((el, idx) => {
      if (!inLiveList(el)) return;
      const accept = el.accept || '';
      const cardText = (el.closest('.sft-single-warp, .sft-file-upload-view, .sft-textarea-view, .el-card')?.innerText || '');
      if (envFileIdx < 0 && el.closest('.sft-file-upload-view') && accept.includes('.zip')) {
        envFileIdx = idx;
      } else if (
        refFileIdx < 0 &&
        !accept.includes('.zip') &&
        (accept.includes('.docx') || accept.includes('.xlsx')) &&
        cardText.includes('标准答案')
      ) {
        refFileIdx = idx;
      }
    });
    if (envFileIdx < 0 || refFileIdx < 0) {
      throw new Error('未在 .sft-single-list 定位到组件4/组件5上传控件: envFileIdx=' + envFileIdx + ', refFileIdx=' + refFileIdx);
    }

    return { injected: [62, 63, 64], ta60Idx, ta61Idx, envFileIdx, refFileIdx };
  }, {
    meta: cfg.meta,
    prompt: cfg.prompt,
    answerPoints: cfg.answerPoints,
  });

  // 使用 ego-browser 原生 page.fill 填写组件 #60 与组件 #61 文本框，确保触发完整输入事件更新 Vue v-model
  await page.fill('css=textarea >> nth=' + targets.ta60Idx, cfg.attachmentManifestText);
  await page.fill('css=textarea >> nth=' + targets.ta61Idx, cfg.explanationText);
  await page.waitForTimeout(800);

  // 2) 若当前题号已有旧附件（例如通过「修改」覆盖旧稿），先逐个清空活动区已有附件，严防新旧附件混装
  const removedExistingFiles = [];
  for (let guard = 0; guard < 24; guard += 1) {
    const clickedName = await page.evaluate(() => {
      const root = document.querySelector('.sft-single-list');
      if (!root) return null;
      const cards = [
        ...Array.from(root.querySelectorAll('.sft-file-upload-view .file-list:not(.is-history) .file-card')),
        ...Array.from(root.querySelectorAll('.sft-textarea-input.real-input-container .file-card')),
      ];
      for (const card of cards) {
        const del = card.querySelector('.delete-btn');
        if (del) {
          const name = (card.querySelector('.name-text')?.textContent || card.innerText || '').replace(/\\s+/g, ' ').trim();
          del.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return name || 'unnamed';
        }
      }
      return null;
    });
    if (!clickedName) break;
    removedExistingFiles.push(clickedName);
    await page.waitForTimeout(450);
    await page.evaluate(() => {
      const boxes = Array.from(document.querySelectorAll('.el-message-box, .el-dialog, .el-popconfirm')).filter((el) => {
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 10 && r.height > 10;
      });
      for (const box of boxes) {
        const btn = Array.from(box.querySelectorAll('button')).find((b) =>
          /^(确定|确认|删除|是)$/.test((b.innerText || '').replace(/\\s+/g, '').trim()),
        );
        if (btn && !btn.disabled) btn.click();
      }
    });
    await page.waitForTimeout(450);
  }

  const remainingBeforeUpload = await page.evaluate(() => {
    const root = document.querySelector('.sft-single-list');
    if (!root) return -1;
    return (
      root.querySelectorAll('.sft-file-upload-view .file-list:not(.is-history) .file-card').length +
      root.querySelectorAll('.sft-textarea-input.real-input-container .file-card').length
    );
  });
  if (remainingBeforeUpload !== 0) {
    throw new Error('清空旧附件未彻底完成，剩余活动附件卡片数=' + remainingBeforeUpload);
  }

  // 使用 ego-browser 原生 page.setInputFiles 上传组件4环境压缩包（accept 包含 .zip）与组件5参考文件（accept 不含 .zip）
  await page.setInputFiles('css=input[type="file"] >> nth=' + targets.envFileIdx, [cfg.envZipAbs]);
  await page.waitForTimeout(1000);
  await page.setInputFiles('css=input[type="file"] >> nth=' + targets.refFileIdx, cfg.refFilePaths);
  await page.waitForTimeout(1500);

  // 等待 BOS 上传队列完成且全部文件名均精确出现在活动文件列表（严格排除 .is-history 历史折叠层，最长 120s）
  const expectedEnvName = cfg.envZipAbs.split('/').pop() || '';
  const expectedRefNames = cfg.refFilePaths.map((p) => p.split('/').pop() || '').filter(Boolean);

  for (let i = 0; i < 60; i += 1) {
    const status = await page.evaluate((exp) => {
      const root = document.querySelector('.sft-single-list');
      const busy = root ? root.querySelectorAll('.upload-task, .el-progress, .is-uploading').length : 0;
      const activeEnv = root
        ? Array.from(root.querySelectorAll('.sft-file-upload-view .file-list:not(.is-history) .file-card .name-text')).map((el) =>
            (el.textContent || '').trim(),
          )
        : [];
      const activeRefs = root
        ? Array.from(root.querySelectorAll('.sft-textarea-input.real-input-container .file-card .name-text')).map((el) =>
            (el.textContent || '').trim(),
          )
        : [];
      const missingEnv = activeEnv.includes(exp.env) ? [] : [exp.env];
      const missingRefs = exp.refs.filter((n) => !activeRefs.includes(n));
      return { busy, activeEnv, activeRefs, missingEnv, missingRefs };
    }, { env: expectedEnvName, refs: expectedRefNames });
    if (status.busy === 0 && status.missingEnv.length === 0 && status.missingRefs.length === 0) break;
    if (i === 59) {
      throw new Error('BOS 附件上传等待超时: ' + JSON.stringify(status));
    }
    await page.waitForTimeout(2000);
  }
  await page.waitForTimeout(1200);

  // 提交前全量读回校验（确认 3 个 iframe + 2 个 textarea + 活动文件列表精确匹配无残留旧件，且组件6零「待完善」）
  const readback = await page.evaluate((idxs) => {
    const inLiveList = (el) => Boolean(el.closest('.sft-single-list')) && !el.closest('.sft-single-shadow');
    const iframeTexts = {};
    let comp63NonWsLen = 0;
    for (const ifr of Array.from(document.querySelectorAll('iframe')).filter(inLiveList)) {
      try {
        const cid = Number(ifr.contentWindow?.__COMPONENT_ID);
        if (cid) {
          iframeTexts[cid] = (ifr.contentDocument?.body?.innerText || '').replace(/\\s+/g, ' ').trim();
          if (cid === 63) {
            const v = ifr.contentDocument?.querySelector('textarea')?.value || '';
            comp63NonWsLen = v.replace(/\\s+/g, '').length;
          }
        }
      } catch {}
    }
    const tas = Array.from(document.querySelectorAll('textarea'));
    const ta60Len = (tas[idxs.ta60Idx]?.value || '').length;
    const ta61Len = (tas[idxs.ta61Idx]?.value || '').length;
    const root = document.querySelector('.sft-single-list');
    const activeEnvNames = root
      ? Array.from(root.querySelectorAll('.sft-file-upload-view .file-list:not(.is-history) .file-card .name-text')).map((el) =>
          (el.textContent || '').trim(),
        )
      : [];
    const activeRefNames = root
      ? Array.from(root.querySelectorAll('.sft-textarea-input.real-input-container .file-card .name-text')).map((el) =>
          (el.textContent || '').trim(),
        )
      : [];
    const unexpectedEnvNames = activeEnvNames.filter((n) => n !== idxs.envName);
    const unexpectedRefNames = activeRefNames.filter((n) => !idxs.refNames.includes(n));
    return {
      comp62Preview: (iframeTexts[62] || '').slice(0, 160),
      comp63Preview: (iframeTexts[63] || '').slice(0, 160),
      comp64Preview: (iframeTexts[64] || '').slice(0, 200),
      comp64HasPendingWarn: (iframeTexts[64] || '').includes('待完善'),
      comp63HasZeroCount: comp63NonWsLen < 300,
      comp63NonWsLen,
      ta60Len,
      ta61Len,
      activeEnvNames,
      activeRefNames,
      hasEnvZipName: activeEnvNames.length === 1 && activeEnvNames[0] === idxs.envName,
      missingRefNames: idxs.refNames.filter((n) => !activeRefNames.includes(n)),
      unexpectedEnvNames,
      unexpectedRefNames,
      progressBadgeBefore: (document.body?.innerText || '').match(/个人今日标注[^\\n]{0,40}/)?.[0] || '',
    };
  }, {
    ta60Idx: targets.ta60Idx,
    ta61Idx: targets.ta61Idx,
    envName: expectedEnvName,
    refNames: expectedRefNames,
  });

  if (
    readback.comp64HasPendingWarn ||
    readback.comp63HasZeroCount ||
    readback.ta60Len === 0 ||
    readback.ta61Len === 0 ||
    !readback.hasEnvZipName ||
    readback.missingRefNames.length > 0 ||
    readback.unexpectedEnvNames.length > 0 ||
    readback.unexpectedRefNames.length > 0
  ) {
    throw new Error('提交前表单回读自检未通过，已拦截提交: ' + JSON.stringify(readback));
  }

  // 3) 安全防误触：verify-page 与 fill-draft 严禁点击「下一题(X)」或发送裸快捷键 x/w；仅当 submit + --confirm-submit 时才触发提交
  let submitted = false;
  let postSubmitState = null;
  if (cfg.mode === 'submit') {
    if (!cfg.confirmSubmit) {
      throw new Error('安全拦截：submit 模式必须显式传 --confirm-submit 才允许触发「下一题(X)」/提交');
    }
    // 严格触发下拉菜单中的「提交并退出」（save_flag=1 且不触发 randoNext 新领下一题），严禁回退点击「下一题(X)」导致多领空白题
    const hasCaret = await page.evaluate(() => Boolean(document.querySelector('button.el-dropdown__caret-button')));
    if (hasCaret) {
      await page.hover('button.el-dropdown__caret-button', { label: 'open submit exit menu' });
      await page.waitForTimeout(600);
    }
    const clicked = await page.evaluate(() => {
      const submitAndQuit = Array.from(document.querySelectorAll('.el-dropdown-menu__item')).find(
        (li) =>
          (li.textContent || '').replace(/\\s+/g, '').trim() === '提交并退出' &&
          !li.classList.contains('is-disabled') &&
          li.getAttribute('aria-disabled') !== 'true',
      );
      if (submitAndQuit instanceof HTMLElement) {
        submitAndQuit.click();
        return '提交并退出';
      }
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        /^(提交|确认提交)$/.test((b.innerText || '').replace(/\\s+/g, '').trim()),
      );
      if (!btn || btn.disabled) return false;
      btn.click();
      return (btn.innerText || '').replace(/\\s+/g, ' ').trim();
    });
    if (!clicked) throw new Error('未找到可用的「提交并退出」菜单项（已禁止回退点击下一题以防多领题）');

    // 检查是否弹出二次确认框（如 el-message-box），若有则点击确认按钮，并收集提交后提示与计数变化
    await page.waitForTimeout(1500);
    const confirmClicked = await page.evaluate(() => {
      const boxes = Array.from(document.querySelectorAll('.el-message-box, .el-dialog')).filter((el) => {
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 10 && r.height > 10;
      });
      for (const box of boxes) {
        const btn = Array.from(box.querySelectorAll('button')).find((b) =>
          /^(确定|确认|提交|确认提交|是)$/.test((b.innerText || '').replace(/\\s+/g, '').trim()),
        );
        if (btn && !btn.disabled) {
          btn.click();
          return (btn.innerText || '').trim();
        }
      }
      return null;
    });
    await page.waitForTimeout(4000);
    postSubmitState = await page.evaluate(() => {
      const toasts = Array.from(document.querySelectorAll('.el-message, .el-notification, .el-message-box'))
        .map((el) => (el.innerText || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      const badge = (document.body?.innerText || '').match(/个人今日标注[^\\n]{0,40}/)?.[0] || '';
      const qidMatch = (document.body?.innerText || '').match(/题目ID\\s*(\\d+)/)?.[1] || '';
      return {
        afterUrl: location.href,
        toasts,
        progressBadgeAfter: badge,
        displayedQuestionIdAfter: qidMatch,
      };
    });
    postSubmitState.confirmClicked = confirmClicked;
    submitted = true;
  }

  let screenshotSaved = null;
  if (cfg.screenshotPath) {
    screenshotSaved = await page.screenshot({ path: cfg.screenshotPath });
  }

  console.log('BAIDU_EGO_RESULT_JSON:' + JSON.stringify({
    ok: true,
    mode: cfg.mode,
    submitted,
    url: finalUrl,
    targets,
    removedExistingFiles,
    readback,
    postSubmitState,
    envUploaded: true,
    refUploadedCount: cfg.refFilePaths.length,
    screenshot: screenshotSaved,
  }));
} finally {
  if (task) {
    await task.finish({ keep: cfg.mode === 'fill-draft' && page ? [page.label] : [] });
  }
}
`;
}

function parseCliArgs(argv: string[]): UploadCliOptions {
  let manifestPath = '';
  let mode: UploadMode = 'dry-run';
  let questionId = DEFAULT_VERIFY_TARGET.questionId;
  let batchId = DEFAULT_VERIFY_TARGET.batchId;
  let flowId = DEFAULT_VERIFY_TARGET.flowId;
  let platformTaskId = DEFAULT_VERIFY_TARGET.taskId;
  let markType = DEFAULT_VERIFY_TARGET.markType;
  let behavior: 'indicia' | 'view' = 'indicia';
  let spaceName = DEFAULT_EGO_SPACE;
  let screenshotPath: string | undefined;
  let confirmSubmit = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === '--json') {
      json = true;
      continue;
    }
    if (tok === '--confirm-submit') {
      confirmSubmit = true;
      continue;
    }
    if (tok === '--help' || tok === '-h') {
      process.stdout.write(
        [
          '用法: bun projects/百度法律KW/scripts/upload-baidu.ts --manifest <submission_manifest.json> [--question-id <ID>] [--mark-type <1>] [--mode dry-run|verify-page|fill-draft|submit] [--behavior indicia|view] [--space <name>] [--screenshot <png>] [--confirm-submit] [--json]',
          '安全默认: 未显式传 --mode 时默认执行 --mode dry-run；--mode verify-page 只读检查页面不写入；fill-draft 严禁触碰「下一题(X)」及快捷键 x/w；--mode submit 须显式配 --confirm-submit。',
          '',
        ].join('\n'),
      );
      process.exit(0);
    }
    const val = argv[i + 1];
    if (!val || val.startsWith('--')) {
      throw new Error(`参数 ${tok} 缺少取值`);
    }
    i += 1;
    switch (tok) {
      case '--manifest':
        manifestPath = val;
        break;
      case '--mode':
        if (!['dry-run', 'verify-page', 'fill-draft', 'submit'].includes(val)) {
          throw new Error(`非法 --mode: ${val}`);
        }
        mode = val as UploadMode;
        break;
      case '--question-id':
        questionId = val;
        break;
      case '--batch-id':
        batchId = val;
        break;
      case '--flow-id':
        flowId = val;
        break;
      case '--task-id':
        platformTaskId = val;
        break;
      case '--mark-type':
        markType = val;
        break;
      case '--behavior':
        if (val !== 'indicia' && val !== 'view') {
          throw new Error(`非法 --behavior: ${val}`);
        }
        behavior = val;
        break;
      case '--space':
        spaceName = val;
        break;
      case '--screenshot':
        screenshotPath = resolve(val);
        break;
      default:
        throw new Error(`未知参数: ${tok}`);
    }
  }

  if (!manifestPath) {
    throw new Error('必须提供 --manifest <submission_manifest.json>');
  }

  return {
    manifestPath,
    mode,
    questionId,
    batchId,
    flowId,
    platformTaskId,
    markType,
    behavior,
    spaceName,
    ...(screenshotPath ? { screenshotPath } : {}),
    confirmSubmit,
    json,
  };
}

export async function runUploadCli(argv: string[]): Promise<unknown> {
  const opts = parseCliArgs(argv);
  const { plan, envZipAbs, refFilesAbs, manifest } = buildUploadDryRunPlan(opts);

  if (opts.mode === 'dry-run') {
    return plan;
  }

  if (opts.screenshotPath) {
    mkdirSync(dirname(opts.screenshotPath), { recursive: true, mode: 0o700 });
  }

  const scriptText =
    opts.mode === 'verify-page'
      ? buildEgoVerifyPageScript({
          spaceName: opts.spaceName,
          targetUrl: plan.target_url,
          questionId: opts.questionId,
          ...(opts.screenshotPath ? { screenshotPath: opts.screenshotPath } : {}),
        })
      : buildEgoFillScript({
          spaceName: opts.spaceName,
          targetUrl: plan.target_url,
          mode: opts.mode,
          confirmSubmit: opts.confirmSubmit,
          meta: manifest.meta,
          prompt: manifest.prompt,
          attachmentManifestText: manifest.attachment_manifest_text,
          envZipAbs,
          explanationText: manifest.explanation_text,
          refFilePaths: refFilesAbs.map((f) => f.absPath),
          answerPoints: manifest.answer_points,
          ...(opts.screenshotPath ? { screenshotPath: opts.screenshotPath } : {}),
        });

  const proc = Bun.spawnSync(['ego-browser', 'nodejs'], {
    stdin: Buffer.from(scriptText, 'utf8'),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const combinedOut = `${proc.stdout.toString('utf8')}\n${proc.stderr.toString('utf8')}`.trim();
  if (proc.exitCode !== 0) {
    throw new Error(`ego-browser ${opts.mode} 失败 (exit=${proc.exitCode}): ${combinedOut}`);
  }
  const marker = 'BAIDU_EGO_RESULT_JSON:';
  const markerIdx = combinedOut.lastIndexOf(marker);
  if (markerIdx >= 0) {
    return JSON.parse(combinedOut.slice(markerIdx + marker.length).trim());
  }
  const jsonStart = combinedOut.indexOf('{');
  if (jsonStart < 0) {
    return { raw_output: combinedOut };
  }
  return JSON.parse(combinedOut.slice(jsonStart));
}

if (import.meta.main) {
  runUploadCli(process.argv.slice(2))
    .then((output) => {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`upload-baidu 失败: ${(err as Error).message}\n`);
      process.exitCode = 1;
    });
}
