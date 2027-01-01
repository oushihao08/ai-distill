// 飞书多维表返修提交执行器（ego-browser nodejs）。新清单每题仅上传一个输入 ZIP，旧清单按原分件续跑。
// 职责：支持单账号（accountManifestPath）与多账号单空间顺序批跑（accountManifestPaths），
//       支持 mode="fill_and_selfcheck"、"mark_done" 及高速一体化 "fill_and_mark"（填完当场改状态 + 每账号 1 次 reload 全量校验）；
//       支持 fastMode=true（去掉 2s/列人工死等，保留每列逐字核对、附件精确文件名匹配、reload 落盘校验与 qid 升序排列）；
//       B6 混表支持 search_jump（同前缀相邻行 |delta|<=5 抽屉翻页快通道 + DOM/Canvas 轮询蓝框定位，0/0 快速失败）。
// 硬红线：禁止删行删列；遇非 待返修 保护行拒绝编辑；严禁修改共享筛选器；抽屉内禁按 Escape；仅关闭 Agent 自身 TaskSpace。
const fs = await import("node:fs");
const path = await import("node:path");
const crypto = await import("node:crypto");

const PROOF_FIELD_LONG_NAME = "AI证明材料（返修时可提供对应数据原始资料截图）";
const PROOF_FIELD_NAMES = [PROOF_FIELD_LONG_NAME, "AI证明材料"];
const PASS_FIELD_NAMES = ["1226题目通过状态", "1226题目状态", "1226质检结果", "题目通过状态", "1226一次质检结果", "是否通过质检", "1219质检状态", "质检状态", "题目状态", "审核结果"];
const PASS_STATUSES = new Set(["题目通过", "一次通过", "通过"]);
const REPAIRABLE_STATUSES = new Set([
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
const ALLOWED_DONE_STATUS_BY_TABLE = {
  B6: ["未完成", "已完成", "待返修", "废弃", "放弃返修"],
  B7: ["未完成", "已完成", "待返修", "返修完成", "修改中"],
  B8: ["未完成", "已完成", "待返修", "返修完成", "放弃返修"],
  B9: ["未完成", "已完成", "待返修", "返修完成"],
  C6C1: ["未完成", "已完成", "待返修", "返修完成"],
  C7C1: ["未完成", "已完成", "待返修", "返修完成"],
  C7C2: ["未完成", "已完成", "待返修", "返修完成"],
  C8C1: ["未完成", "已完成", "待返修", "返修完成", "放弃返修"],
  C8C2: ["未完成", "已完成", "待返修", "返修完成", "放弃返修"],
  C9C1: ["未完成", "已完成", "待返修", "返修完成"],
  C9C2: ["未完成", "已完成", "待返修", "返修完成"],
};
const VERIFICATION_SCOPE_NOTE = "browser_attachment_names_only_not_remote_bytes_sha256";
const nfc = s => String(s ?? "").normalize("NFC");
const sha256Hex = buf => crypto.createHash("sha256").update(buf).digest("hex");
const getExpectedInitialStatus = (it, jobCfg) => {
  const fromItem = String(it?.expected_initial_status || "").trim();
  if (fromItem) return fromItem;
  if (Array.isArray(jobCfg?.expectedCurrentStatus) && jobCfg.expectedCurrentStatus.length > 0) {
    return String(jobCfg.expectedCurrentStatus[0] || "待返修").trim();
  }
  return String(jobCfg?.expectedCurrentStatus || "待返修").trim();
};
const getAllowedInitialStatuses = (it, jobCfg) => {
  // 仅在显式开启 allowRevertStatus=true 或单题无 expected_initial_status 时才采用 job.expectedCurrentStatus 覆盖
  const fromItem = String(it?.expected_initial_status || "").trim();
  const useJobOverride = jobCfg?.allowRevertStatus === true || !fromItem;
  if (useJobOverride) {
    if (Array.isArray(jobCfg?.expectedCurrentStatus) && jobCfg.expectedCurrentStatus.length > 0) {
      return jobCfg.expectedCurrentStatus.map(x => String(x || "").trim()).filter(Boolean);
    }
    if (typeof jobCfg?.expectedCurrentStatus === "string" && jobCfg.expectedCurrentStatus.trim()) {
      return [jobCfg.expectedCurrentStatus.trim()];
    }
  }
  if (fromItem) return [fromItem];
  return ["待返修"];
};
const getScopedAcctKey = (acc) => `${acc.profile_id || ""}::${acc.account_name}::${acc.account_title || ""}`;
const isIdentityMatch = (cur, targetName, targetTitle) => {
  const isObj = cur && typeof cur === "object";
  const curName = isObj ? cur.name : cur;
  const curTitle = isObj ? cur.title : "";
  if (curName !== targetName) return false;
  if (isObj && targetTitle) return curTitle === targetTitle;
  return !curTitle || curTitle === targetTitle;
};
const isEntryCompatibleWithAccount = (entry, acc) => {
  if (!entry || typeof entry !== "object") return false;
  if (entry.profile_id && acc.profile_id && String(entry.profile_id) !== String(acc.profile_id)) return false;
  if (entry.account_title && acc.account_title && String(entry.account_title) !== String(acc.account_title)) return false;
  return true;
};
const getVerifiedEntry = (bucket, acc, tableKey) => {
  const scopedKey = getScopedAcctKey(acc);
  const scoped = bucket?.[scopedKey]?.[tableKey];
  if (scoped !== undefined) return scoped;
  const legacy = bucket?.[acc.account_name]?.[tableKey];
  return isEntryCompatibleWithAccount(legacy, acc) ? legacy : undefined;
};
const setVerifiedEntry = (bucket, acc, tableKey, entry) => {
  const scopedKey = getScopedAcctKey(acc);
  if (!bucket[scopedKey]) bucket[scopedKey] = {};
  bucket[scopedKey][tableKey] = entry;
  const existingPlain = bucket[acc.account_name]?.[tableKey];
  const hasConflict = existingPlain && typeof existingPlain === "object" && !isEntryCompatibleWithAccount(existingPlain, acc);
  if (!hasConflict) {
    if (!bucket[acc.account_name]) bucket[acc.account_name] = {};
    bucket[acc.account_name][tableKey] = entry;
  }
};
const deleteMatchingVerifiedEntries = (bucket, acc, tableVersion) => {
  let changed = false;
  const scopedKey = getScopedAcctKey(acc);
  for (const key of Object.keys(bucket?.[scopedKey] ?? {})) {
    if (key === tableVersion || key.startsWith(tableVersion + "@")) {
      delete bucket[scopedKey][key];
      changed = true;
    }
  }
  for (const key of Object.keys(bucket?.[acc.account_name] ?? {})) {
    if ((key === tableVersion || key.startsWith(tableVersion + "@")) && isEntryCompatibleWithAccount(bucket[acc.account_name][key], acc)) {
      delete bucket[acc.account_name][key];
      changed = true;
    }
  }
  return changed;
};
const assertQualityColumnAllowsEdit = (snap, qid, expectedInitial) => {
  const passStatus = String(snap?.passStatus || "").trim();
  if (!passStatus) {
    if (expectedInitial !== "待返修" && snap?.passField) {
      throw new Error(`PRE_WRITE_EMPTY_QUALITY_STATUS ${qid}: initial=${expectedInitial} requires non-empty repairable ${snap.passField}`);
    }
    return;
  }
  if (PASS_STATUSES.has(passStatus)) {
    throw new Error(`REFUSE TO EDIT PASSED ROW ${qid}: ${snap.passField || "质检状态"}=${passStatus}`);
  }
  if (passStatus.includes("申诉")) {
    throw new Error(`REFUSE TO EDIT APPEAL ROW ${qid}: ${snap.passField || "质检状态"}=${passStatus}`);
  }
  if (expectedInitial !== "待返修" && !REPAIRABLE_STATUSES.has(passStatus)) {
    throw new Error(`REFUSE TO EDIT NON_REPAIRABLE ROW ${qid}: initial=${expectedInitial} ${snap.passField || "质检状态"}=${passStatus}`);
  }
};

const resolveProofFieldName = (fieldNames, preferredName = "") => {
  const list = Array.isArray(fieldNames) ? fieldNames : [];
  if (preferredName && list.includes(preferredName)) return preferredName;
  const matched = PROOF_FIELD_NAMES.filter(n => list.includes(n));
  if (matched.length > 1) throw new Error(`Ambiguous proof attachment columns: ${JSON.stringify(matched)}`);
  return matched[0] || "";
};

const checkProtectedFields = (actualSelects, expectedProtected, sqFn) => {
  const bad = [];
  if (!expectedProtected || typeof expectedProtected !== "object") return bad;
  const normEmpty = (v) => {
    const s = sqFn(v ?? "");
    return s === "请选择选项" ? "" : s;
  };
  for (const [pk, pv] of Object.entries(expectedProtected)) {
    const act = normEmpty(actualSelects?.[pk]);
    const exp = normEmpty(pv);
    if (act !== exp) bad.push(`${pk}(${JSON.stringify(act)}!=${JSON.stringify(exp)})`);
  }
  return bad;
};

const validateLocalAttachmentFiles = (entries, label) => {
  if (!Array.isArray(entries) || !entries.length) throw new Error(`Refuse empty attachment list for ${label}`);
  const checked = [];
  for (const entry of entries) {
    const fp = typeof entry === "string" ? entry : String(entry?.path || "");
    const expectedSha = (typeof entry === "object" && entry?.sha256) ? String(entry.sha256).toLowerCase() : "";
    if (!fp) throw new Error(`Missing local path for ${label}`);
    const st = fs.lstatSync(fp);
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0) {
      throw new Error(`Invalid local attachment (must be non-empty regular single-link file): ${fp}`);
    }
    fs.accessSync(fp, fs.constants.R_OK);
    if (expectedSha) {
      const actualSha = sha256Hex(fs.readFileSync(fp));
      if (actualSha !== expectedSha) {
        throw new Error(`Local attachment SHA-256 mismatch for ${label}: ${fp}`);
      }
    }
    checked.push({ path: fp, sha256: expectedSha });
  }
  return checked;
};

// 与 preflight_export.ts 的 buildInputDelivery 同一摘要契约。按键排序，保持成员与附件顺序。
const orderedJsonValue = value => {
  if (Array.isArray(value)) return value.map(orderedJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, orderedJsonValue(value[key])]));
  }
  return value;
};

// 旧分件清单沿用原键。新 ZIP 在使用续跑记录之前核对附件及交付版本。
const validateInputArchive = (item) => {
  const archive = item.input_archive;
  const files = item.expected_input_files;
  const hasZip = files?.some(f => /\.zip$/i.test(f?.name) || /\.zip$/i.test(f?.path ?? f));
  if (!hasZip && archive === undefined && item.source_manifest_sha256 === undefined) return;
  const zip = files?.[0];
  if (archive?.format !== "input-zip-v1" || !Array.isArray(archive.members) || !archive.members.length
    || !Array.isArray(files) || files.length !== 1 || !zip?.path
    || !/^[a-f0-9]{64}$/.test(zip.sha256) || archive.sha256 !== zip.sha256
    || archive.size_bytes !== zip.size_bytes || archive.name !== zip.name || path.basename(zip.path) !== zip.name
    || zip.name !== `输入附件-${zip.sha256.slice(0, 16)}.zip`
    || !/^[a-f0-9]{64}$/.test(item.source_manifest_sha256)) {
    throw new Error(`INVALID_INPUT_ARCHIVE ${item.qid}: 输入 ZIP 与交付清单不符`);
  }
  const refs = item.expected_ref_files ?? [];
  const proofs = item.expected_proof_files ?? [];
  const describe = ({name, size_bytes, sha256}) => ({name, size_bytes, sha256});
  const digest = sha256Hex(JSON.stringify(orderedJsonValue({
    source_manifest_sha256: item.source_manifest_sha256,
    input_archive: archive,
    answers: refs.map(describe),
    proofs: proofs.map(describe),
  })));
  if (item.manifest_sha256 !== digest) {
    throw new Error(`INVALID_INPUT_ARCHIVE ${item.qid}: 交付摘要不符`);
  }
  const attachments = [zip, ...refs, ...proofs];
  for (const file of attachments) {
    if (path.basename(file.path) !== file.name || !/^[a-f0-9]{64}$/.test(file.sha256)
      || fs.lstatSync(file.path).size !== file.size_bytes) {
      throw new Error(`INVALID_INPUT_ARCHIVE ${item.qid}: 本地附件名、大小或摘要无效`);
    }
  }
  validateLocalAttachmentFiles(attachments, item.qid);
};

const getItemResumeKey = (tableId, it, manifestSha) => `${tableId}:${it.qid}@${it.manifest_sha256 || manifestSha}`;
const getTableResumeKey = (tableId, manifestSha, targetStatus = "") => targetStatus ? `${tableId}@${manifestSha}@${targetStatus}` : `${tableId}@${manifestSha}`;
const assertAllowedDoneStatus = (tbl, targetStatus) => {
  const allowed = Array.isArray(tbl.allowed_done_statuses) && tbl.allowed_done_statuses.length > 0
    ? tbl.allowed_done_statuses
    : ALLOWED_DONE_STATUS_BY_TABLE[tbl.table_id];
  if (allowed && !allowed.includes(targetStatus)) {
    throw new Error(`Table ${tbl.table_id} forbids done_status="${targetStatus}" (allowed=${JSON.stringify(allowed)})`);
  }
};
const isStateDoneForManifest = (entry, itemSha, expectedTargetStatus = "") => {
  if (!entry || typeof entry !== "object" || entry.manifest_sha256 !== itemSha) return false;
  if (expectedTargetStatus && entry.target_status !== expectedTargetStatus) return false;
  return true;
};

const DEFAULT_CFG = "/Users/jack/Documents/codes/lvgou/ai-distill/projects/豆包高经济价值/返修数据/submission-kit/.active_submit.json";
const cfgPath = process.env.FEISHU_SUBMIT_CONFIG || DEFAULT_CFG;
const job = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const manifestPaths = Array.isArray(job.accountManifestPaths) && job.accountManifestPaths.length > 0
  ? job.accountManifestPaths
  : [job.accountManifestPath || job.manifestPath];

const distinctProfiles = [...new Set(manifestPaths.map(mp => String(JSON.parse(fs.readFileSync(mp, "utf8")).profile_id || "").trim()).filter(Boolean))];
if (distinctProfiles.length > 1) {
  throw new Error(`CROSS_PROFILE_FORBIDDEN: submit manifests span multiple profiles: ${JSON.stringify(distinctProfiles)}`);
}

const normalizeAccount = (rawManifest) => ({
  profile_id: rawManifest.profile_id,
  account_name: rawManifest.account_name,
  account_title: rawManifest.account_title || "豆包账号",
  ledger_account_name: rawManifest.ledger_account_name || rawManifest.account_name,
  tables: (rawManifest.tables || [{
    table_id: rawManifest.batch_id || "single",
    target_url: rawManifest.target_url,
    sidebar_table_name: rawManifest.sidebar_table_name,
    locate_mode: rawManifest.locate_mode || "drawer_scan",
    done_status: rawManifest.done_status || "",
    items: rawManifest.items || [],
  }]).map(t => ({
    ...t,
    items: [...(t.items || [])].sort((a, b) => String(a.qid || "").localeCompare(String(b.qid || ""))),
  })),
});

let account = normalizeAccount(JSON.parse(fs.readFileSync(manifestPaths[0], "utf8")));

const FAST_MODE = Boolean(job.fastMode);
const CHUNK_SIZE = Number(job.chunkSize || (FAST_MODE ? 12000 : 3200));
const MIN_POST_MS = Number(job.minPostMs || (FAST_MODE ? 160 : 500));
const ACCOUNT_COOLDOWN_MS = Number(job.accountCooldownMs || 0);
const FINISH_SPACE = job.finishSpace !== false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitRemainingPacing = async (t0, minPostMs = MIN_POST_MS) => {
  if (FAST_MODE) {
    await sleep(Math.max(120, minPostMs));
    return;
  }
  const targetTotal = 2150 + Math.floor(Math.random() * 750); // strictly >= 2.15s total per column
  await sleep(Math.max(minPostMs, targetTotal - (Date.now() - t0)));
};
const sq = s => (s || "").replace(/\u200b/g, "").replace(/\r\n/g, "\n").replace(/\t/g, " ").replace(/ +/g, " ").replace(/\n+/g, "\n").trim();

const statePath = job.statePath || "";
const state = (statePath && fs.existsSync(statePath))
  ? JSON.parse(fs.readFileSync(statePath, "utf8"))
  : { filled: {}, marked_done: {}, verified_accounts: {}, verified_filled: {}, recovery: {} };
if (!state.filled) state.filled = {};
if (!state.marked_done) state.marked_done = {};
if (!state.verified_accounts) state.verified_accounts = {};
if (!state.verified_filled) state.verified_filled = {};
if (!state.recovery) state.recovery = {};
const saveState = () => {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, statePath);
};

if (job.logPath) {
  fs.mkdirSync(path.dirname(job.logPath), { recursive: true });
}
const logLines = [];
const log = (msg) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  console.log(line);
  logLines.push(line);
  if (job.logPath) {
    fs.appendFileSync(job.logPath, line + "\n", "utf8");
  }
};

let task = job.createSpace
  ? await createTaskSpace(job.spaceName, { profileId: account.profile_id })
  : await useTaskSpace(job.spaceName);
const page = task.page("p1");

async function openAvatarMenuAndReadAccount() {
  const readPopIdentity = () => page.evaluate(() => {
    const pop = [...document.querySelectorAll("[class*=popover], [class*=dropdown], [role=menu]")].find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 120 && r.height > 100 && (el.innerText || "").includes("切换账号");
    });
    if (!pop) return null;
    const nameEl = pop.querySelector("._pp-panel-name");
    const tenantEl = pop.querySelector("._pp-panel-tenant-name");
    const lines = (pop.innerText || "").split("\n").map(s => s.trim()).filter(Boolean);
    const name = (nameEl?.textContent || lines[0] || "").trim();
    const title = (tenantEl?.textContent || "").trim();
    return name ? { name, title } : null;
  });
  const alreadyOpen = await readPopIdentity();
  if (alreadyOpen) return alreadyOpen;
  for (let retry = 0; retry < 10; retry++) {
    const avatarBox = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll("._pp-header-avatar, ._pp-header-avatar-box, img")].filter(el => {
        const r = el.getBoundingClientRect();
        return r.x > window.innerWidth - 120 && r.y < 70 && r.width >= 20 && r.height >= 20;
      });
      imgs.sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x);
      if (!imgs.length) return null;
      const r = imgs[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!avatarBox) {
      if (retry < 9) { await sleep(800); continue; }
      throw new Error("Avatar not found");
    }
    await page.mouse.click(avatarBox.x, avatarBox.y);
    for (let wi = 0; wi < 8; wi++) {
      await sleep(250);
      const id = await readPopIdentity();
      if (id) return id;
    }
    if (retry < 2) {
      await page.keyboard.press("Escape"); // safe: outside drawer
      await sleep(450);
    }
  }
  return { name: "", title: "" };
}

async function ensureAccountAndTable(targetUrl, sidebarTableName, verifyAccount = true) {
  await page.goto(targetUrl);
  await sleep(4500);
  if (verifyAccount) {
    let cur = await openAvatarMenuAndReadAccount();
    let curName = typeof cur === "string" ? cur : cur.name;
    let curTitle = typeof cur === "string" ? "" : cur.title;
    log(`ACCOUNT_CHECK initial=${curName}|${curTitle} target=${account.account_name}(${account.account_title}) table=${sidebarTableName}`);
    if (!isIdentityMatch(cur, account.account_name, account.account_title)) {
      let clicked = null;
      for (let swTry = 0; swTry < 5; swTry++) {
        if (swTry >= 2) {
          await page.reload();
          await sleep(4500);
          await openAvatarMenuAndReadAccount();
        } else if (swTry > 0) {
          await page.keyboard.press("Escape"); // safe: outside drawer
          await sleep(500);
          await openAvatarMenuAndReadAccount();
        }
        const sw = await page.evaluate(() => {
          const els = [...document.querySelectorAll("*")].filter(el => el.childElementCount === 0 && (el.textContent || "").trim() === "切换账号" && el.getBoundingClientRect().width > 0);
          if (!els.length) return null;
          const r = els[0].getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        if (!sw) {
          if (swTry < 4) continue;
          throw new Error("Switch menu item missing");
        }
        await page.mouse.move(sw.x, sw.y);
        let listReady = false;
        for (let wi = 0; wi < 14; wi++) {
          await sleep(400);
          if (await page.evaluate(() => document.querySelectorAll("._pp-tenant-list-wrapper ._pp-select-item").length > 0)) {
            listReady = true;
            break;
          }
          if (wi === 3 || wi === 7 || wi === 11) {
            await page.mouse.move(sw.x, Math.max(20, sw.y - 36));
            await sleep(150);
            await page.mouse.move(sw.x, sw.y);
            await page.evaluate(() => {
              const el = [...document.querySelectorAll("*")].find(e => e.childElementCount === 0 && (e.textContent || "").trim() === "切换账号" && e.getBoundingClientRect().width > 0);
              if (el) {
                for (const t of ["pointerenter", "mouseenter", "mouseover", "mousemove"]) {
                  el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true }));
                }
              }
            });
          }
        }
        if (!listReady) {
          clicked = { err: "empty items timeout" };
          if (swTry < 4) continue;
          break;
        }
        clicked = await page.evaluate(({ targetName, targetTitle }) => {
          const wrap = document.querySelector("._pp-tenant-list-wrapper");
          if (!wrap) return { err: "no wrap" };
          const items = [...wrap.querySelectorAll("._pp-select-item")];
          const el0 = items[0];
          if (!el0) return { err: "empty items" };
          const key = Object.keys(el0).find(k => k.startsWith("__reactFiber$") || k.startsWith("__reactProps$"));
          let node = el0[key], optList = null;
          for (let d = 0; d < 10 && node; d++) {
            if (node.memoizedProps && Array.isArray(node.memoizedProps.optionList)) { optList = node.memoizedProps.optionList; break; }
            node = node.return;
          }
          if (!optList) return { err: "optionList missing" };
          const flat = [];
          for (const g of optList) for (const o of (g.options || [])) flat.push(o);
          const isUsable = o => o && (o.status === undefined || o.status === 0);
          // 严格精确匹配 name + title + status===0，严禁降级到同名其他租户
          const idx = flat.findIndex(o => o.name === targetName && o.title === targetTitle && isUsable(o));
          if (idx < 0 || !items[idx]) {
            const sameName = flat.filter(o => o.name === targetName).map(o => ({ name: o.name, title: o.title, status: o.status }));
            return { err: sameName.length ? "tenant_or_status_mismatch" : "account not found", targetName, targetTitle, sameName };
          }
          items[idx].click();
          return { ok: true, idx, name: flat[idx].name, title: flat[idx].title };
        }, { targetName: account.account_name, targetTitle: account.account_title });
        if (clicked.ok) break;
        if (clicked.err === "account not found" || clicked.err === "tenant_or_status_mismatch") break;
      }
      if (!clicked || !clicked.ok) throw new Error("Switch failed: " + JSON.stringify(clicked));
      log(`ACCOUNT_SWITCHED ${JSON.stringify(clicked)}`);
      await sleep(5000);
      await page.goto(targetUrl);
      await sleep(4500);
      cur = await openAvatarMenuAndReadAccount();
      curName = typeof cur === "string" ? cur : cur.name;
      curTitle = typeof cur === "string" ? "" : cur.title;
      if (!isIdentityMatch(cur, account.account_name, account.account_title)) {
        throw new Error(`Account verify mismatch: got ${curName}|${curTitle}, want ${account.account_name}|${account.account_title}`);
      }
      log(`ACCOUNT_VERIFIED ${curName}|${curTitle}`);
    }
    await page.keyboard.press("Escape"); // safe: outside drawer
    await sleep(350);
  }
  const hasTable = await page.evaluate((tName) => (document.body.innerText || "").includes(tName), sidebarTableName);
  if (!hasTable) log(`WARN sidebar table text not detected: ${sidebarTableName}`);
}

async function getDrawerQid() {
  return page.evaluate(() => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    if (!d) return "";
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目ID");
    const fromRow = row ? (row.querySelector("input")?.value || row.innerText || "").replace("题目ID", "").trim() : "";
    if (fromRow && /^(A|B|C)GJ\d+xpert\d+$/.test(fromRow)) return fromRow;
    const titleEl = d.querySelector("h1, h2, [class*=title], [class*=header] input");
    const fromTitle = titleEl ? (titleEl.value || titleEl.innerText || "").trim() : "";
    if (fromTitle && /^(A|B|C)GJ\d+xpert\d+$/.test(fromTitle)) return fromTitle;
    const m = (d.innerText || "").slice(0, 200).match(/\b(?:A|B|C)GJ\d+xpert\d+\b/);
    return m ? m[0] : (fromRow || fromTitle);
  });
}

async function getRowSelectValue(fieldName) {
  return page.evaluate((fname) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    if (!d) return "";
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
    if (!row) return "";
    const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
    const raw = ed ? ed.innerText : row.innerText.replace(fname, "");
    return (raw || "").trim().split("\n")[0].trim();
  }, fieldName);
}

async function closeDrawerSafely() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const isOpen = await page.evaluate(() => !!document.querySelector(".ud__drawer__content__wrapper"));
    if (!isOpen) return;
    await page.evaluate(() => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return;
      const closeIcon = d.querySelector("[class*=close], button[aria-label*=关闭], button[aria-label*=Close]");
      if (closeIcon) { closeIcon.click(); return; }
      const dr = d.getBoundingClientRect();
      const btns = [...d.querySelectorAll("button")].filter(b => {
        const r = b.getBoundingClientRect();
        return (r.top - dr.top) < 80 && (dr.right - r.right) < 80 && r.width >= 18 && r.width <= 44;
      }).sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x);
      if (btns.length) btns[0].click();
    });
    await sleep(500);
  }
  if (await getDrawerQid()) {
    await page.reload();
    await sleep(4200);
  }
}

async function largestCanvasRect() {
  return page.evaluate(() => {
    const cvs = [...document.querySelectorAll("canvas")].map(c => {
      const r = c.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    });
    return cvs.sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
  });
}

async function openRow1IfClosed() {
  if (await getDrawerQid()) return;
  const g = await largestCanvasRect();
  for (const dy of [48, 92, 118]) {
    await page.mouse.click(g.x + 400, g.y + 500);
    await sleep(220);
    await page.mouse.click(g.x + 220, g.y + dy, { button: "right" });
    await sleep(650);
    const hasDetail = await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0));
    if (hasDetail) {
      await page.click('text="查看详情"');
      await sleep(1050);
      const qid = await getDrawerQid();
      if (qid) { log(`DRAWER_OPENED dy=${dy} row1=${qid}`); return; }
    }
  }
  throw new Error("Failed to open row 1 drawer after trying dy=[48,92,118]");
}

function parseQidParts(qid) {
  const m = String(qid || "").match(/^(.*?)(\d+)$/);
  return m ? { prefix: m[1], num: Number(m[2]) } : null;
}

async function stepDrawerHeaderNav(direction, prevQid) {
  const btn = await page.evaluate((dir) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    if (!d) return null;
    const dr = d.getBoundingClientRect();
    const btns = [...d.querySelectorAll("button")].filter(b => {
      const r = b.getBoundingClientRect();
      return (r.top - dr.top) < 80 && (r.left - dr.left) < 160 && r.width >= 18 && r.width <= 40 && !b.disabled;
    }).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
    const t = dir === "next" ? btns[btns.length - 1] : btns[0];
    if (!t) return null;
    const r = t.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, direction);
  if (!btn) return null;
  await page.mouse.click(btn.x, btn.y);
  for (let wi = 0; wi < 8; wi++) {
    await sleep(150);
    const now = await getDrawerQid();
    if (now && now !== prevQid) return now;
  }
  return await getDrawerQid();
}

// Verified zero-mutation locator for mixed B6 table (2,224 rows):
// Fast-path: if drawer open on same-prefix adjacent row (1<=|delta|<=5), step drawer header directly (~0.6s).
// Fallback: Cmd+F -> targetQid -> Enter (0/0 fast fail) -> 2nd Enter -> canvas blue band -> Escape (outside drawer) -> right-click -> 查看详情.
async function waitDrawerFieldsReady() {
  const t0 = Date.now();
  for (let wi = 0; wi < 16; wi++) {
    const st = await page.evaluate(() => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return { rows: 0, doneVal: "" };
      const rows = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")];
      const dRow = rows.find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目是否完成");
      const ed = dRow?.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
      const doneVal = dRow ? (((ed ? ed.innerText : dRow.innerText.replace("题目是否完成", "")) || "").trim().split("\n")[0].trim()) : "";
      return { rows: rows.length, doneVal };
    });
    if (st.rows >= 6 && (st.doneVal !== "" || Date.now() - t0 >= 1200)) return;
    await sleep(150);
  }
}

async function searchJumpToDrawer(targetQid) {
  const curOpen = await getDrawerQid();
  if (curOpen === targetQid) return;
  if (curOpen) {
    const a = parseQidParts(curOpen);
    const b = parseQidParts(targetQid);
    if (a && b && a.prefix === b.prefix) {
      const delta = b.num - a.num;
      if (Math.abs(delta) >= 1 && Math.abs(delta) <= 5) {
        const dir = delta > 0 ? "next" : "prev";
        const maxSteps = Math.min(7, Math.abs(delta) + 2);
        let probe = curOpen;
        for (let st = 0; st < maxSteps; st++) {
          const next = await stepDrawerHeaderNav(dir, probe);
          if (!next || next === probe) break;
          probe = next;
          if (probe === targetQid) {
            await waitDrawerFieldsReady();
            log(`  [FAST-NAV] ${curOpen} -> ${targetQid} (${dir} ${st + 1} steps)`);
            return;
          }
        }
      }
    }
  }
  await closeDrawerSafely();
  if (await getDrawerQid()) {
    await page.reload();
    await sleep(4000);
  }
  const g = await largestCanvasRect();
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.mouse.click(g.x + 300, g.y + 300);
    await sleep(220);
    await page.keyboard.down("Meta");
    await page.keyboard.press("f");
    await page.keyboard.up("Meta");
    let inpReady = false;
    for (let wi = 0; wi < 20; wi++) {
      await sleep(100);
      inpReady = await page.evaluate(() => {
        const inp = document.querySelector(".bitable-findpanel__find-input");
        if (inp) { inp.focus(); inp.select(); return true; }
        return false;
      });
      if (inpReady) break;
    }
    if (!inpReady) throw new Error(`Find panel input missing for ${targetQid}`);
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(targetQid);
    await sleep(180);
    await page.keyboard.press("Enter");
    const tFind = Date.now();
    let zeroStreak = 0;
    let notFound = false;
    for (let wi = 0; wi < 45; wi++) {
      await sleep(150);
      const cntText = await page.evaluate(() => [...document.querySelectorAll("[class*=findpanel]")].map(e => (e.innerText || "").replace(/\n/g, " ").trim()).filter(Boolean).join(" | "));
      if (/\b[1-9]\d*\s*\/\s*[1-9]\d*\b/.test(cntText)) break;
      if (cntText.includes("0 / 0") && Date.now() - tFind >= 3800) {
        zeroStreak++;
        if (zeroStreak >= 6) {
          notFound = true;
          break;
        }
      } else {
        zeroStreak = 0;
      }
    }
    if (!notFound) break;
    await page.keyboard.press("Escape"); // safe: outside drawer
    if (attempt === 1) {
      log(`  [SEARCH-RETRY] ${targetQid} 0/0 on attempt 1, waiting 4s for index...`);
      await sleep(4000);
      continue;
    }
    throw new Error(`QID_NOT_FOUND_IN_TABLE: ${targetQid}`);
  }
  await page.keyboard.press("Enter"); // 2nd Enter jumps viewport to the matched cell
  let hit = { found: false, reason: "init", cntText: "" };
  for (let bi = 0; bi < 15; bi++) {
    await sleep(180);
    hit = await page.evaluate(() => {
      const cntText = [...document.querySelectorAll("[class*=findpanel]")].map(e => (e.innerText || "").replace(/\n/g, " ").trim()).filter(Boolean).join(" | ");
      if (cntText.includes("0 / 0")) return { found: false, reason: "0/0", cntText };
      const cvs = [...document.querySelectorAll("canvas")].sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
      const r = cvs.getBoundingClientRect();
      const ctx = cvs.getContext("2d");
      const dpr = cvs.width / r.width;
      const scanW = Math.min(cvs.width, Math.round(500 * dpr));
      const data = ctx.getImageData(0, 0, scanW, cvs.height).data;
      const rowCounts = new Int32Array(cvs.height);
      const rowMinX = new Int32Array(cvs.height).fill(scanW);
      const rowMaxX = new Int32Array(cvs.height).fill(-1);
      for (let y = Math.round(40 * dpr); y < cvs.height - Math.round(20 * dpr); y++) {
        for (let x = Math.round(40 * dpr); x < scanW; x++) {
          const idx = (y * scanW + x) * 4;
          if (data[idx + 2] > 180 && (data[idx + 2] - data[idx]) > 18) {
            rowCounts[y]++;
            if (x < rowMinX[y]) rowMinX[y] = x;
            if (x > rowMaxX[y]) rowMaxX[y] = x;
          }
        }
      }
      const hits = [];
      for (let y = 0; y < cvs.height; y++) {
        if (rowCounts[y] >= Math.round(120 * dpr)) {
          hits.push({ y: Math.round(y / dpr), minX: Math.round(rowMinX[y] / dpr), maxX: Math.round(rowMaxX[y] / dpr) });
        }
      }
      const bands = [];
      for (const h of hits) {
        if (!bands.length || h.y - bands[bands.length - 1].end > 5) bands.push({ start: h.y, end: h.y, minX: h.minX, maxX: h.maxX, count: 1 });
        else { const b = bands[bands.length - 1]; b.end = h.y; b.minX = Math.min(b.minX, h.minX); b.maxX = Math.max(b.maxX, h.maxX); b.count++; }
      }
      const best = bands.sort((a, b) => b.count - a.count)[0];
      if (!best) return { found: false, reason: "no-blue-band", cntText };
      return { found: true, cx: Math.round(r.x + (best.minX + best.maxX) / 2), cy: Math.round(r.y + (best.start + best.end) / 2), cntText };
    });
    if (hit.found) break;
  }

  if (!hit.found) throw new Error(`search_jump failed for ${targetQid}: ${JSON.stringify(hit)}`);
  await page.keyboard.press("Escape"); // close findbar (outside drawer)
  await sleep(220);
  await page.mouse.click(hit.cx, hit.cy, { button: "right" });
  let hasDetail = false;
  for (let wi = 0; wi < 12; wi++) {
    await sleep(120);
    hasDetail = await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0));
    if (hasDetail) break;
  }
  if (!hasDetail) throw new Error(`查看详情 menu missing after right-click for ${targetQid} at (${hit.cx},${hit.cy})`);
  await page.click('text="查看详情"');
  let opened = "";
  for (let wi = 0; wi < 15; wi++) {
    await sleep(150);
    opened = await getDrawerQid();
    if (opened) break;
  }
  if (opened !== targetQid) {
    // Fallback for adjacent rows during canvas repaint lag: probe ±3 drawer steps
    for (const dir of ["next", "prev"]) {
      for (let st = 0; st < 3 && opened !== targetQid; st++) {
        const next = await stepDrawerHeaderNav(dir, opened);
        if (!next || next === opened) break;
        opened = next;
      }
      if (opened === targetQid) break;
    }
  }
  if (opened !== targetQid) throw new Error(`search_jump opened wrong QID: got ${opened}, want ${targetQid}`);
  await waitDrawerFieldsReady();
}

async function navigateDrawerTo(targetQid, locateMode) {
  if (locateMode === "search_jump") return searchJumpToDrawer(targetQid);
  await openRow1IfClosed();
  await waitDrawerFieldsReady();
  let cur = await getDrawerQid();
  if (cur === targetQid) return;
  const maxSteps = Number(job.maxDrawerSteps || 100);
  for (const dir of ["next", "prev"]) {
    let hitCap = false;
    for (let step = 0; step < maxSteps; step++) {
      const btn = await page.evaluate((direction) => {
        const d = document.querySelector(".ud__drawer__content__wrapper");
        if (!d) return null;
        const dr = d.getBoundingClientRect();
        const btns = [...d.querySelectorAll("button")].filter(b => {
          const r = b.getBoundingClientRect();
          return (r.top - dr.top) < 80 && (r.left - dr.left) < 160 && r.width >= 18 && r.width <= 40 && !b.disabled;
        });
        btns.sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
        const t = direction === "next" ? btns[btns.length - 1] : btns[0];
        if (!t) return null;
        const r = t.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }, dir);
      if (!btn) break;
      await page.mouse.click(btn.x, btn.y);
      await sleep(550);
      const now = await getDrawerQid();
      if (now === targetQid) { await waitDrawerFieldsReady(); return; }
      if (now === cur) break;
      cur = now;
      if (step === maxSteps - 1) hitCap = true;
    }
    if (hitCap) throw new Error(`DRAWER_SCAN_TRUNCATED while searching ${targetQid} (dir=${dir}, cap=${maxSteps}, at=${cur})`);
  }
  throw new Error(`Could not navigate drawer to ${targetQid}, currently at ${cur}`);
}

async function focusAndClearField(fieldName) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.evaluate((fname) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
      if (!row) throw new Error("Missing field: " + fname);
      row.scrollIntoView({ block: "start" });
      const scroller = d.querySelector(".base_record_card_body, [class*=card-body], [class*=drawer__body]") || row.parentElement;
      if (scroller && scroller.scrollTop > 120) scroller.scrollTop = Math.max(0, scroller.scrollTop - 110);
    }, fieldName);
    await sleep(220);

    const pos = await page.evaluate((fname) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
      const ed = row.querySelector(".zone-container");
      const lb = row.querySelector(".bitable-card-field-label__name");
      const er = ed.getBoundingClientRect();
      const lr = lb.getBoundingClientRect();
      const visTop = Math.max(er.top, 180);
      const visBot = Math.min(er.bottom, window.innerHeight - 90);
      const ey = visBot > visTop ? Math.round((visTop + visBot) / 2) : Math.round(Math.max(190, Math.min(window.innerHeight - 100, er.top + 20)));
      const ex = Math.round(er.left + Math.min(100, Math.max(24, er.width / 2)));
      const lx = Math.round(lr.left + lr.width / 2);
      const ly = Math.round(Math.max(160, Math.min(window.innerHeight - 80, lr.top + lr.height / 2)));
      return { ex, ey, lx, ly };
    }, fieldName);

    await page.mouse.click(pos.ex, pos.ey);
    await sleep(200);
    const focused = await page.evaluate((fname) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
      const ed = row.querySelector(".zone-container");
      const ok = document.activeElement === ed || ed.contains(document.activeElement);
      if (!ok) ed.focus();
      return ok;
    }, fieldName);
    if (!focused) {
      await sleep(150);
      await page.mouse.click(pos.ex, pos.ey);
      await sleep(200);
    }

    for (let cpass = 0; cpass < 2; cpass++) {
      await page.keyboard.down("Meta");
      await page.keyboard.press("a");
      await page.keyboard.up("Meta");
      await sleep(120);
      await page.keyboard.press("Backspace");
      await sleep(180);
      const rem = await page.evaluate((fname) => {
        const d = document.querySelector(".ud__drawer__content__wrapper");
        const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
        return (row.querySelector(".zone-container")?.innerText || "").replace(/\u200b/g, "").trim();
      }, fieldName);
      if (rem === "") return pos;
    }
  }
  throw new Error(`Failed to focus & clear ${fieldName}`);
}

function safeChunks(text, maxSize = CHUNK_SIZE) {
  if (text.length <= maxSize) return [text];
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    if (start + maxSize >= text.length) {
      chunks.push(text.slice(start));
      break;
    }
    const cut = start + maxSize;
    let found = -1;
    for (let d = 0; d <= 300; d++) {
      const b = cut - d;
      if (b > start + 200 && text[b - 1] !== "\n" && text[b] !== "\n") { found = b; break; }
      const f = cut + d;
      if (f < text.length - 1 && text[f - 1] !== "\n" && text[f] !== "\n") { found = f; break; }
    }
    if (found < 0) found = cut;
    chunks.push(text.slice(start, found));
    start = found;
  }
  return chunks;
}

async function fillTextField(fieldName, targetText) {
  const cleanText = String(targetText || "").replace(/\t/g, " ");
  if (!cleanText.trim()) throw new Error(`Refuse to write empty text to ${fieldName}`);
  if (cleanText.includes("[object Object]")) throw new Error(`Refuse to write [object Object] to ${fieldName}`);
  const t0 = Date.now();
  const pos = await focusAndClearField(fieldName);
  const chunks = safeChunks(cleanText, CHUNK_SIZE);
  for (let i = 0; i < chunks.length; i++) {
    await page.keyboard.insertText(chunks[i]);
    if (chunks.length > 1) await sleep(FAST_MODE ? 35 : 90);
  }
  await sleep(FAST_MODE ? 140 : 320);
  await page.mouse.click(pos.lx, pos.ly);
  await waitRemainingPacing(t0, MIN_POST_MS);
  const actual = await page.evaluate((fname) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
    return row?.querySelector(".zone-container")?.innerText || "";
  }, fieldName);
  const aNorm = sq(actual), tNorm = sq(targetText);
  const ok = aNorm === tNorm;
  const elapsed = Date.now() - t0;
  if (!FAST_MODE && elapsed < 2000) throw new Error(`Pacing violation on ${fieldName}: ${elapsed}ms`);
  log(`  [TEXT] ${fieldName} ok=${ok} len=${aNorm.length}/${tNorm.length} chunks=${chunks.length} elapsedMs=${elapsed}`);
  if (!ok) {
    let firstDiff = 0;
    while (firstDiff < aNorm.length && firstDiff < tNorm.length && aNorm[firstDiff] === tNorm[firstDiff]) firstDiff++;
    log(`    [DIFF] pos=${firstDiff} exp=${JSON.stringify(tNorm.slice(Math.max(0, firstDiff - 20), firstDiff + 40))} act=${JSON.stringify(aNorm.slice(Math.max(0, firstDiff - 20), firstDiff + 40))}`);
    throw new Error(`Text mismatch on ${fieldName}: ${aNorm.length}/${tNorm.length} pos=${firstDiff}`);
  }
}

async function blurLabel(fieldName) {
  const pos = await page.evaluate((fname) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
    const lb = row?.querySelector(".bitable-card-field-label__name");
    if (!lb) return null;
    const r = lb.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(Math.max(150, Math.min(window.innerHeight - 80, r.top + r.height / 2))) };
  }, fieldName);
  if (pos) await page.mouse.click(pos.x, pos.y);
}

async function expandAttachmentRowIfFolded(fieldName) {
  const clicked = await page.evaluate((fname) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    if (!d) return false;
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
    if (!row) return false;
    const btn = [...row.querySelectorAll("button, a, span, div")].find(el => {
      const t = (el.innerText || "").trim();
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.childElementCount <= 2 && /^(展开|更多|查看全部|\+\d+)$/.test(t);
    });
    if (btn) { btn.click(); return true; }
    return false;
  }, fieldName);
  if (clicked) await sleep(FAST_MODE ? 150 : 250);
  return clicked;
}

async function readDrawerAuditSnapshot(preferredProofField = "") {
  for (const fn of ["输入附件", "标准答案-附件", ...PROOF_FIELD_NAMES]) {
    await expandAttachmentRowIfFolded(fn);
  }
  const raw = await page.evaluate(({ proofNames, passNames }) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    if (!d) return null;
    const fieldNames = [];
    const texts = {};
    const atts = {};
    const attOverflow = {};
    const selects = {};
    let passField = "";
    let passStatus = "";
    for (const row of d.querySelectorAll(".base_record_card_field_editor_wrapper")) {
      const name = (row.querySelector(".bitable-card-field-label__name")?.innerText || "").trim();
      if (name) fieldNames.push(name);
      if (["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"].includes(name)) {
        texts[name] = row.querySelector(".zone-container")?.innerText || "";
      } else if (["输入附件", "标准答案-附件", ...proofNames].includes(name)) {
        atts[name] = [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
        attOverflow[name] = [...row.querySelectorAll("button, a, span, div")].some(el => {
          if (el.closest(".attach-item-title")) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && el.childElementCount <= 2 && /^(展开|更多|查看全部|\+\d+)$/.test((el.innerText || "").trim());
        });
      } else if (["二级行业", "L1职业簇", "L2职业", "题目是否完成"].includes(name)) {
        const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
        selects[name] = ((ed ? ed.innerText : row.innerText.replace(name, "")) || "").trim().split("\n")[0].trim();
      }
      if (!passField && passNames.includes(name)) {
        passField = name;
        const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
        const rawPass = ((ed ? ed.innerText : row.innerText.replace(name, "")) || "").trim().split("\n")[0].trim();
        passStatus = rawPass === "请选择选项" ? "" : rawPass;
      }
    }
    return { fieldNames, texts, atts, attOverflow, selects, passField, passStatus };
  }, { proofNames: PROOF_FIELD_NAMES, passNames: PASS_FIELD_NAMES });
  if (!raw) return null;
  const proofFieldName = resolveProofFieldName(raw.fieldNames, preferredProofField);
  return { ...raw, proofFieldName };
}

function evaluateItemDiffs(snap, tbl, it, expectedCompletion, checkContent) {
  const bad = [];
  if (checkContent) {
    for (const fn of ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"]) {
      if (sq(snap.texts[fn]) !== sq(it.expected_fields[fn])) {
        bad.push(`${fn}(${sq(snap.texts[fn]).length}/${sq(it.expected_fields[fn]).length})`);
      }
    }
    const expIn = (it.expected_input_files || []).map(x => nfc(x.name)).sort();
    const actIn = [...(snap.atts["输入附件"] || [])].map(nfc).sort();
    if (!expIn.length) bad.push("输入附件(EMPTY_EXPECTED)");
    else if (JSON.stringify(expIn) !== JSON.stringify(actIn)) bad.push(`输入附件(${actIn.length}/${expIn.length})`);
    if (snap.attOverflow?.["输入附件"]) bad.push("输入附件(OVERFLOW_TRUNCATED)");

    const refPolicy = it.expected_ref_policy || (it.expected_ref_files && it.expected_ref_files.length > 0 ? "replace" : (Array.isArray(it.expected_ref_files) ? "expect_empty" : "skip"));
    const actRef = [...(snap.atts["标准答案-附件"] || [])].map(nfc).sort();
    if (refPolicy === "replace") {
      const expRef = (it.expected_ref_files || []).map(x => nfc(x.name)).sort();
      if (JSON.stringify(expRef) !== JSON.stringify(actRef)) bad.push(`标准答案-附件(${actRef.length}/${expRef.length})`);
      if (snap.attOverflow?.["标准答案-附件"]) bad.push("标准答案-附件(OVERFLOW_TRUNCATED)");
    } else if (refPolicy === "expect_empty" && actRef.length > 0) {
      bad.push(`标准答案-附件(UNEXPECTED:${actRef.length})`);
    }

    const proofPolicy = it.expected_proof_policy || (it.expected_proof_files && it.expected_proof_files.length > 0 ? "replace" : (Array.isArray(it.expected_proof_files) ? "expect_empty" : "skip"));
    const proofField = snap.proofFieldName || "";
    const actProof = proofField ? [...(snap.atts[proofField] || [])].map(nfc).sort() : [];
    if (proofPolicy === "replace") {
      if (!proofField) bad.push("AI证明材料(COLUMN_MISSING)");
      else {
        const expProof = (it.expected_proof_files || []).map(x => nfc(x.name)).sort();
        if (JSON.stringify(expProof) !== JSON.stringify(actProof)) bad.push(`AI证明材料(${actProof.length}/${expProof.length})`);
        if (snap.attOverflow?.[proofField]) bad.push("AI证明材料(OVERFLOW_TRUNCATED)");
      }
    } else if (proofPolicy === "expect_empty" && actProof.length > 0) {
      bad.push(`AI证明材料(UNEXPECTED:${actProof.length})`);
    }
  }
  bad.push(...checkProtectedFields(snap.selects, it.expected_protected_fields, sq));
  if (snap.selects["题目是否完成"] !== expectedCompletion) {
    bad.push(`题目是否完成(${snap.selects["题目是否完成"]}!=${expectedCompletion})`);
  }
  return bad;
}

async function replaceAttachments(fieldName, fileEntries, recoveryCtx = null) {
  const checkedEntries = validateLocalAttachmentFiles(fileEntries, fieldName);
  const checkedPaths = checkedEntries.map(e => e.path);
  const t0 = Date.now();
  await expandAttachmentRowIfFolded(fieldName);
  const preExisting = await page.evaluate((fname) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
    if (!row) throw new Error("Missing attach field: " + fname);
    return [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
  }, fieldName);

  if (recoveryCtx) {
    if (!state.recovery[recoveryCtx.resumeKey]) {
      state.recovery[recoveryCtx.resumeKey] = {
        qid: recoveryCtx.qid,
        table_id: recoveryCtx.tableId,
        manifest_sha256: recoveryCtx.itemSha,
        original_pre_existing_attachments: {},
        attachments: {},
        attempts: [],
      };
    }
    const rec = state.recovery[recoveryCtx.resumeKey];
    if (!rec.attachments) rec.attachments = {};
    if (!rec.attempts) rec.attempts = [];
    if (!rec.attachments[fieldName]) {
      rec.attachments[fieldName] = {
        pre_existing_names: preExisting,
        intended_paths: checkedPaths,
        verification_scope: VERIFICATION_SCOPE_NOTE,
        status: "deleting",
        at: new Date().toISOString(),
      };
    } else {
      // 保留首次删前远端附件名，不因失败重试而覆盖丢失
      rec.attachments[fieldName].latest_pre_existing_names = preExisting;
      rec.attachments[fieldName].intended_paths = checkedPaths;
      rec.attachments[fieldName].status = "deleting";
      rec.attachments[fieldName].retried_at = new Date().toISOString();
    }
    rec.attempts.push({ field: fieldName, phase: "deleting", pre_existing_names: preExisting, at: new Date().toISOString() });
    saveState();
  }

  try {
    for (let guard = 0; guard < 40; guard++) {
      const card = await page.evaluate((fname) => {
        const d = document.querySelector(".ud__drawer__content__wrapper");
        const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
        if (!row) throw new Error("Missing attach field: " + fname);
        row.scrollIntoView({ block: "center" });
        const t = row.querySelector(".attach-item-title");
        if (!t) return null;
        const r = t.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + Math.min(20, r.height / 2)) };
      }, fieldName);
      if (!card) {
        if (await expandAttachmentRowIfFolded(fieldName)) continue;
        break;
      }
      await page.mouse.move(card.x, card.y);
      await sleep(FAST_MODE ? 140 : 250);
      await page.evaluate((fname) => {
        const d = document.querySelector(".ud__drawer__content__wrapper");
        const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
        row.querySelector(".delete-img")?.click();
      }, fieldName);
      await sleep(FAST_MODE ? 220 : 500);
      const conf = await page.evaluate(() => {
        return [...document.querySelectorAll("button")].filter(b => {
          const t = (b.innerText || "").trim();
          const r = b.getBoundingClientRect();
          return (t === "删除" || t === "确定") && r.width > 0 && r.height > 0;
        }).map(b => { const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; });
      });
      if (conf.length) {
        await page.mouse.click(conf[conf.length - 1].x, conf[conf.length - 1].y);
        await sleep(FAST_MODE ? 220 : 500);
      }
    }
    await expandAttachmentRowIfFolded(fieldName);
    const remainingAfterDelete = await page.evaluate((fname) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
      return [...(row?.querySelectorAll(".attach-item-title") || [])].map(e => e.getAttribute("title") || e.innerText.trim());
    }, fieldName);
    if (remainingAfterDelete.length > 0) {
      throw new Error(`DELETE_ATTACHMENTS_INCOMPLETE on ${fieldName}: ${JSON.stringify(remainingAfterDelete)}`);
    }
    await sleep(FAST_MODE ? 180 : 400);

    const batchSize = FAST_MODE ? 12 : (checkedPaths.length > 10 ? 8 : checkedPaths.length);
    let expectedCount = 0;
    for (let start = 0; start < checkedPaths.length; start += batchSize) {
      const chunk = checkedPaths.slice(start, start + batchSize);
      expectedCount += chunk.length;
      await page.evaluate((fname) => {
        const d = document.querySelector(".ud__drawer__content__wrapper");
        const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
        row.scrollIntoView({ block: "center" });
      }, fieldName);
      await sleep(FAST_MODE ? 150 : 300);
      const addBtn = await page.evaluate((fname) => {
        const d = document.querySelector(".ud__drawer__content__wrapper");
        const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
        const explicit = row.querySelector(".b-collapsed-attach-editor__plus, .b-collapsed-attach-editor__btn");
        const b = explicit || [...row.querySelectorAll("button")].find(bt => !/^(展开|收起|更多|查看全部|\+\d+|下载)$/.test((bt.innerText || "").trim())) || row.querySelector("button");
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }, fieldName);
      if (!addBtn) throw new Error(`Add button missing for ${fieldName}`);
      await page.mouse.click(addBtn.x, addBtn.y);
      await sleep(FAST_MODE ? 350 : 650);
      await page.setInputFiles("css=#attachment-upload", chunk);

      let lastState = { titles: [], loading: -1 };
      // 大卷 ZIP 单次上传可能超过原分件的 84 秒窗口。大小写不敏感匹配 .zip，仅延长等待不重发。
      const pollMs = FAST_MODE ? 350 : 1400;
      const timeoutMs = chunk.some(file => /\.zip$/i.test(file)) ? 600_000 : 84_000;
      const maxPolls = Math.ceil(timeoutMs / pollMs);
      for (let i = 0; i < maxPolls; i++) {
        await sleep(pollMs);
        lastState = await page.evaluate((fname) => {
          const d = document.querySelector(".ud__drawer__content__wrapper");
          const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
          const titles = [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
          const loading = [...row.querySelectorAll("[class*=loading], [class*=progress], [class*=spin]")].filter(el => {
            const rc = el.getBoundingClientRect();
            return rc.width > 0 && rc.height > 0;
          }).length;
          return { titles, loading };
        }, fieldName);
        if (lastState.titles.length >= expectedCount && lastState.loading === 0) break;
      }
      if (lastState.titles.length < expectedCount || lastState.loading !== 0) {
        throw new Error(`Upload stalled on ${fieldName}: ${lastState.titles.length}/${expectedCount} loading=${lastState.loading}`);
      }
      if (start + batchSize < checkedPaths.length) await sleep(FAST_MODE ? 300 : 800);
    }

    await blurLabel(fieldName);
    await waitRemainingPacing(t0, MIN_POST_MS);
    await expandAttachmentRowIfFolded(fieldName);
    const finalTitles = await page.evaluate((fname) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
      return [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
    }, fieldName);
    const expNames = checkedPaths.map(p => nfc(path.basename(p))).sort();
    const actNames = [...finalTitles].map(nfc).sort();
    const ok = JSON.stringify(expNames) === JSON.stringify(actNames);
    const elapsed = Date.now() - t0;
    if (!FAST_MODE && elapsed < 2000) throw new Error(`Pacing violation on ${fieldName}: ${elapsed}ms`);
    log(`  [ATT] ${fieldName} ok=${ok} count=${finalTitles.length}/${checkedPaths.length} scope=${VERIFICATION_SCOPE_NOTE} elapsedMs=${elapsed}`);
    if (!ok) throw new Error(`Attachment mismatch on ${fieldName}`);
    if (recoveryCtx) {
      state.recovery[recoveryCtx.resumeKey].attachments[fieldName].status = "uploaded";
      state.recovery[recoveryCtx.resumeKey].attachments[fieldName].uploaded_names = actNames;
      saveState();
    }
  } catch (err) {
    if (recoveryCtx) {
      state.recovery[recoveryCtx.resumeKey].attachments[fieldName].status = "failed";
      state.recovery[recoveryCtx.resumeKey].attachments[fieldName].error = err instanceof Error ? err.message : String(err);
      saveState();
    }
    throw err;
  }
}

async function selfCheckTable(tbl, expectedCompletion, checkContent = true, resolveExpectedCompletion = null) {
  const scopeLabel = resolveExpectedCompletion ? "per-item" : expectedCompletion;
  log(`=== RELOAD & SELF-CHECK (${account.account_name}/${tbl.table_id}) expect_done=${scopeLabel} checkContent=${checkContent} scope=${VERIFICATION_SCOPE_NOTE} ===`);
  await page.goto(tbl.target_url);
  await sleep(tbl.locate_mode === "search_jump" ? 5500 : (FAST_MODE ? 3200 : 4500));
  let allPass = true;
  for (const it of tbl.items) {
    if (job.skipQids && job.skipQids.includes(it.qid)) continue;
    const itemExpectedDone = resolveExpectedCompletion ? resolveExpectedCompletion(it) : expectedCompletion;
    await navigateDrawerTo(it.qid, tbl.locate_mode);
    const snap = await readDrawerAuditSnapshot(tbl.proof_field_name || it.proof_field_name || "");
    const bad = evaluateItemDiffs(snap, tbl, it, itemExpectedDone, checkContent);
    if (bad.length) allPass = false;
    log(`  [SELF-CHECK] ${it.qid} ${bad.length === 0 ? "PASS" : "FAIL: " + bad.join(", ")} | done=${snap.selects["题目是否完成"]} | in=${(snap.atts["输入附件"] || []).length} | ref=${(snap.atts["标准答案-附件"] || []).length} | proof=${snap.proofFieldName ? (snap.atts[snap.proofFieldName] || []).length : "N/A"}`);
  }
  log(`=== SELF-CHECK RESULT (${account.account_name}/${tbl.table_id}): ${allPass ? "ALL PASS" : "HAS FAIL"} ===`);
  if (!allPass) throw new Error(`Self-check failed on ${account.account_name}/${tbl.table_id}`);
}

async function markDoneCurrentDrawer(qid, targetStatus = "返修完成", allowedBeforeOverride = null) {
  const t0 = Date.now();
  const val = await getRowSelectValue("题目是否完成");
  if (val === targetStatus) { log(`  [SKIP] ${qid} already ${targetStatus}`); return; }
  const allowedBeforeList = Array.isArray(allowedBeforeOverride) && allowedBeforeOverride.length > 0
    ? allowedBeforeOverride.map(x => String(x || "").trim())
    : Array.isArray(job.expectedCurrentStatus)
      ? job.expectedCurrentStatus.map(x => String(x || "").trim())
      : [String(job.expectedCurrentStatus || "待返修").trim()];
  if (!allowedBeforeList.includes(val)) throw new Error(`Protected/unexpected status on ${qid}: ${val} (allowed=${JSON.stringify(allowedBeforeList)})`);
  const info = await page.evaluate(() => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目是否完成");
    row.scrollIntoView({ block: "center" });
    const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
    const er = ed.getBoundingClientRect();
    const lb = row.querySelector(".bitable-card-field-label__name").getBoundingClientRect();
    return { tx: Math.round(er.right - Math.min(24, er.width / 4)), ty: Math.round(er.top + er.height / 2), lx: Math.round(lb.left + lb.width / 2), ly: Math.round(lb.top + lb.height / 2) };
  });
  await page.mouse.click(info.tx, info.ty);
  await sleep(FAST_MODE ? 200 : 350);
  const opts = await page.evaluate(() => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目是否完成");
    return [...row.querySelectorAll(".b-select-option")].map(o => {
      const r = o.getBoundingClientRect();
      return { text: (o.innerText || "").trim(), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), vis: r.width > 0 && r.height > 0 };
    });
  });
  const target = opts.find(o => o.text === targetStatus && o.vis);
  if (!target) throw new Error(`Option ${targetStatus} missing on ${qid}; available=${JSON.stringify(opts.map(o => o.text))}`);
  await page.mouse.click(target.x, target.y);
  await sleep(FAST_MODE ? 200 : 350);
  await page.mouse.click(info.lx, info.ly);
  await waitRemainingPacing(t0, MIN_POST_MS);
  const after = await getRowSelectValue("题目是否完成");
  const elapsed = Date.now() - t0;
  if (!FAST_MODE && elapsed < 2000) throw new Error(`Pacing violation on ${qid}: ${elapsed}ms`);
  log(`  [MARK] ${qid} target=${targetStatus} after=${after} elapsedMs=${elapsed}`);
  if (after !== targetStatus) throw new Error(`Set ${targetStatus} failed on ${qid}: got ${after}`);
}

async function markDoneOne(qid, locateMode, targetStatus = "返修完成") {
  await navigateDrawerTo(qid, locateMode);
  await markDoneCurrentDrawer(qid, targetStatus);
}

try {
  for (let mi = 0; mi < manifestPaths.length; mi++) {
    const rawManifestBytes = fs.readFileSync(manifestPaths[mi]);
    const manifestSha = sha256Hex(rawManifestBytes);
    account = normalizeAccount(JSON.parse(rawManifestBytes.toString("utf8")));
    const activeTables = job.tableIds
      ? account.tables.filter(t => job.tableIds.includes(t.table_id))
      : account.tables;
    const tAccStart = Date.now();
    let accountVerified = false;
    for (let ti = 0; ti < activeTables.length; ti++) {
      const tbl = activeTables[ti];
      const acctKey = getScopedAcctKey(account);
      const configuredTargetStatus = job.mode === "fill_and_selfcheck"
        ? "待返修"
        : String(job.doneStatusByTable?.[tbl.table_id] || job.doneStatus || tbl.done_status || "").trim();
      const tableResumeKey = getTableResumeKey(tbl.table_id, manifestSha, configuredTargetStatus);
      const hasSkippedRows = Array.isArray(job.skipQids) && tbl.items.some(it => job.skipQids.includes(it.qid));
      if (job.mode === "fill_and_mark" && job.resume && !hasSkippedRows && isStateDoneForManifest(getVerifiedEntry(state.verified_accounts, account, tableResumeKey), manifestSha, configuredTargetStatus)) {
        log(`=== SKIP VERIFIED ACCOUNT ${acctKey}/${tableResumeKey} ===`);
        continue;
      }
      if (job.mode === "fill_and_selfcheck" && job.resume && !hasSkippedRows) {
        const filledTargets = [...new Set(tbl.items.map(it => getExpectedInitialStatus(it, job)))];
        if (filledTargets.length > 0 && filledTargets.every(ft => isStateDoneForManifest(getVerifiedEntry(state.verified_filled, account, getTableResumeKey(tbl.table_id, manifestSha, ft)), manifestSha, ft))) {
          log(`=== SKIP VERIFIED FILLED ${acctKey}/${tbl.table_id}@${manifestSha.slice(0, 12)} (${filledTargets.join(",")}) ===`);
          continue;
        }
      }
      for (const item of tbl.items) validateInputArchive(item);
      // 实际重入同一版表即撤销旧终核：fill_and_selfcheck 仅清 verified_filled，mark_done 仅清 verified_accounts，fill_and_mark 清两者。
      const tableVersion = getTableResumeKey(tbl.table_id, manifestSha);
      let clearedAny = false;
      if (job.mode === "mark_done" || job.mode === "fill_and_mark") {
        clearedAny = deleteMatchingVerifiedEntries(state.verified_accounts, account, tableVersion) || clearedAny;
      }
      if (job.mode === "fill_and_selfcheck" || job.mode === "fill_and_mark") {
        clearedAny = deleteMatchingVerifiedEntries(state.verified_filled, account, tableVersion) || clearedAny;
      }
      if (clearedAny) saveState();
      log(`=== ACCOUNT ${mi + 1}/${manifestPaths.length}: ${acctKey} (${tbl.table_id}, ${tbl.items.length} rows, mode=${job.mode}, fast=${FAST_MODE}, manifest=${manifestSha.slice(0, 12)}) ===`);
      await ensureAccountAndTable(tbl.target_url, tbl.sidebar_table_name, !accountVerified);
      if (accountVerified) {
        const recheck = await openAvatarMenuAndReadAccount();
        const rName = typeof recheck === "string" ? recheck : recheck.name;
        const rTitle = typeof recheck === "string" ? "" : recheck.title;
        await page.keyboard.press("Escape"); // safe: outside drawer
        await sleep(200);
        if (!isIdentityMatch(recheck, account.account_name, account.account_title)) {
          throw new Error(`SESSION_DRIFT ${account.account_name}/${tbl.table_id}: got ${rName}|${rTitle}, want ${account.account_name}|${account.account_title}`);
        }
      }
      accountVerified = true;
      const isSameVersionColUploaded = (resumeKey, itemSha, colName, remoteNames, expectedFiles) => {
        if (!job.resume || !expectedFiles?.length) return false;
        const rec = state.recovery[resumeKey];
        if (!rec || rec.manifest_sha256 !== itemSha || rec.attachments?.[colName]?.status !== "uploaded") return false;
        const exp = expectedFiles.map(x => nfc(x.name)).sort();
        const act = [...(remoteNames || [])].map(nfc).sort();
        return JSON.stringify(exp) === JSON.stringify(act);
      };
      if (job.mode === "fill_and_selfcheck" || job.mode === "fill_and_mark") {
        const targetStatus = configuredTargetStatus;
        if (job.mode === "fill_and_mark") {
          if (!targetStatus) throw new Error(`Missing doneStatus for table ${tbl.table_id}`);
          assertAllowedDoneStatus(tbl, targetStatus);
        }
        const newlyFilledKeys = [];
        for (const it of tbl.items) {
          const itemSha = it.manifest_sha256 || manifestSha;
          const resumeKey = getItemResumeKey(tbl.table_id, it, manifestSha);
          const expectedInitial = getExpectedInitialStatus(it, job);
          if (job.skipQids && job.skipQids.includes(it.qid)) { log(`=== SKIP ${resumeKey} (skipQids) ===`); continue; }
          if (job.mode === "fill_and_selfcheck" && job.resume && isStateDoneForManifest(state.filled[resumeKey], itemSha)) { log(`=== SKIP ${resumeKey} (filled same manifest) ===`); continue; }
          if (job.mode === "fill_and_mark" && job.resume && isStateDoneForManifest(state.marked_done[resumeKey], itemSha, targetStatus)) { log(`=== SKIP ${resumeKey} (marked_done same manifest & target) ===`); continue; }
          log(`=== START ${resumeKey} (mode=${tbl.locate_mode}, init=${expectedInitial}) ===`);
          await navigateDrawerTo(it.qid, tbl.locate_mode);
          const lockedQid = await getDrawerQid();
          if (lockedQid !== it.qid) throw new Error(`PRE_WRITE_QID_MISMATCH: drawer=${lockedQid}, expected=${it.qid}`);
          const preSnap = await readDrawerAuditSnapshot(tbl.proof_field_name || it.proof_field_name || "");
          const curDone = preSnap.selects["题目是否完成"] || "";
          if (job.mode === "fill_and_mark" && curDone === targetStatus && isStateDoneForManifest(state.filled[resumeKey], itemSha)) {
            state.marked_done[resumeKey] = { at: new Date().toISOString(), manifest_sha256: itemSha, target_status: targetStatus, verification_scope: VERIFICATION_SCOPE_NOTE };
            saveState();
            log(`  [SKIP] ${resumeKey} already filled (same manifest) & ${targetStatus}`);
            continue;
          }
          if (curDone !== expectedInitial) throw new Error(`REFUSE TO EDIT PROTECTED ROW ${it.qid}: status=${curDone} (expected=${expectedInitial})`);
          assertQualityColumnAllowsEdit(preSnap, it.qid, expectedInitial);
          // 写第一格之前先校验保护字段（含空值相等检查）
          const preProtectedBad = checkProtectedFields(preSnap.selects, it.expected_protected_fields, sq);
          if (preProtectedBad.length > 0) {
            throw new Error(`PRE_WRITE_PROTECTED_FIELD_MISMATCH ${it.qid}: ${preProtectedBad.join(", ")}`);
          }
          // 写第一格之前预检全部本地附件路径/非空/权限/SHA-256 及既有远端冲突
          const proofFieldName = preSnap.proofFieldName || "";
          const fields = (job.startFieldsByQid && job.startFieldsByQid[it.qid]) || ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本", "输入附件", "标准答案-附件", "AI证明材料"];
          const wantsProof = fields.includes("AI证明材料") || (proofFieldName && fields.includes(proofFieldName));
          const inputEntries = fields.includes("输入附件") ? validateLocalAttachmentFiles(it.expected_input_files, "输入附件") : [];
          const refPolicy = it.expected_ref_policy || (it.expected_ref_files && it.expected_ref_files.length > 0 ? "replace" : (Array.isArray(it.expected_ref_files) ? "expect_empty" : "skip"));
          const refEntries = (fields.includes("标准答案-附件") && refPolicy === "replace")
            ? validateLocalAttachmentFiles(it.expected_ref_files, "标准答案-附件")
            : [];
          if (fields.includes("标准答案-附件") && refPolicy === "expect_empty" && (preSnap.atts["标准答案-附件"] || []).length > 0) {
            throw new Error(`PRE_WRITE_REF_ATTACHMENT_CONFLICT ${it.qid}: expected empty, remote has ${(preSnap.atts["标准答案-附件"] || []).length}`);
          }
          const proofPolicy = it.expected_proof_policy || (it.expected_proof_files && it.expected_proof_files.length > 0 ? "replace" : (Array.isArray(it.expected_proof_files) ? "expect_empty" : "skip"));
          let proofEntries = [];
          let skipProofUploadThisRow = false;
          if (wantsProof && proofPolicy === "replace") {
            if (!proofFieldName) throw new Error(`PRE_WRITE_PROOF_COLUMN_MISSING ${it.qid}: 未找到 ${PROOF_FIELD_LONG_NAME} 或 AI证明材料`);
            proofEntries = validateLocalAttachmentFiles(it.expected_proof_files, proofFieldName);
            const remoteProofs = preSnap.atts[proofFieldName] || [];
            const sameVersionProofAlreadyUploaded = isSameVersionColUploaded(resumeKey, itemSha, proofFieldName, remoteProofs, it.expected_proof_files);
            if (remoteProofs.length > 0 && !job.allowOverwriteProof) {
              if (sameVersionProofAlreadyUploaded) {
                skipProofUploadThisRow = true;
              } else {
                throw new Error(`PRE_WRITE_PROOF_OVERWRITE_REFUSED ${it.qid}: 远端已有证明附件 ${JSON.stringify(remoteProofs)}，默认禁止覆盖（若是同版重试请人工核对后处置）`);
              }
            }
          } else if (wantsProof && proofPolicy === "expect_empty" && proofFieldName && (preSnap.atts[proofFieldName] || []).length > 0) {
            throw new Error(`PRE_WRITE_PROOF_CONFLICT ${it.qid}: expected empty, remote has ${(preSnap.atts[proofFieldName] || []).length}`);
          }
          const skipInputUploadThisRow = fields.includes("输入附件") && isSameVersionColUploaded(resumeKey, itemSha, "输入附件", preSnap.atts["输入附件"], it.expected_input_files);
          const skipRefUploadThisRow = fields.includes("标准答案-附件") && refPolicy === "replace" && isSameVersionColUploaded(resumeKey, itemSha, "标准答案-附件", preSnap.atts["标准答案-附件"], it.expected_ref_files);

          if (!state.recovery[resumeKey]) {
            state.recovery[resumeKey] = {
              qid: it.qid,
              table_id: tbl.table_id,
              manifest_sha256: itemSha,
              status: "pre_write_snapshot",
              original_pre_existing_attachments: {
                "输入附件": [...(preSnap.atts["输入附件"] || [])],
                "标准答案-附件": [...(preSnap.atts["标准答案-附件"] || [])],
                ...(proofFieldName ? { [proofFieldName]: [...(preSnap.atts[proofFieldName] || [])] } : {}),
              },
              attachments: {},
              attempts: [],
              verification_scope: VERIFICATION_SCOPE_NOTE,
              at: new Date().toISOString(),
            };
          } else {
            state.recovery[resumeKey].status = "retrying";
            state.recovery[resumeKey].retried_at = new Date().toISOString();
          }
          saveState();

          for (const fn of ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"]) {
            if (fields.includes(fn)) await fillTextField(fn, it.expected_fields[fn]);
          }
          const recCtx = { resumeKey, qid: it.qid, tableId: tbl.table_id, itemSha };
          if (fields.includes("输入附件")) {
            if (skipInputUploadThisRow) log(`  [ATT] 输入附件 SKIPPED (same-manifest already uploaded)`);
            else await replaceAttachments("输入附件", inputEntries, recCtx);
          }
          if (fields.includes("标准答案-附件")) {
            if (skipRefUploadThisRow) log(`  [ATT] 标准答案-附件 SKIPPED (same-manifest already uploaded)`);
            else if (refPolicy === "replace") await replaceAttachments("标准答案-附件", refEntries, recCtx);
            else log(`  [ATT] 标准答案-附件 ${refPolicy}`);
          }
          if (wantsProof) {
            if (skipProofUploadThisRow) log(`  [ATT] AI证明材料 SKIPPED (same-manifest already uploaded)`);
            else if (proofPolicy === "replace") await replaceAttachments(proofFieldName, proofEntries, recCtx);
            else log(`  [ATT] AI证明材料 ${proofPolicy}`);
          }
          state.recovery[resumeKey].status = "filled";
          newlyFilledKeys.push({ resumeKey, itemSha });
          saveState();
          log(`=== FILLED ${resumeKey} (kept ${expectedInitial} pending reload self-check) ===`);
          await sleep(FAST_MODE ? 150 : 600);
        }

        if (job.mode === "fill_and_selfcheck") {
          // 严守“先同版完整回读 + 保护字段复核，再落 filled 与 verified_filled”
          await selfCheckTable(tbl, "待返修", true, it => getExpectedInitialStatus(it, job));
          for (const rec of newlyFilledKeys) {
            state.filled[rec.resumeKey] = { at: new Date().toISOString(), manifest_sha256: rec.itemSha, verification_scope: VERIFICATION_SCOPE_NOTE };
          }
          if (!hasSkippedRows) {
            const filledTargets = [...new Set(tbl.items.map(it => getExpectedInitialStatus(it, job)))];
            for (const ft of filledTargets) {
              const filledResumeKey = getTableResumeKey(tbl.table_id, manifestSha, ft);
              setVerifiedEntry(state.verified_filled, account, filledResumeKey, {
                at: new Date().toISOString(),
                manifest_sha256: manifestSha,
                target_status: ft,
                profile_id: account.profile_id || "",
                account_title: account.account_title || "",
                verification_scope: VERIFICATION_SCOPE_NOTE,
              });
            }
          }
          saveState();
        } else {
          // fill_and_mark 最优解：1 次重载内「逐题全量核对通过 -> 当场改目标态」+ 改态后第 2 次重载全量终核
          log(`=== RELOAD & VERIFY-THEN-MARK (${account.account_name}/${tbl.table_id}) target=${targetStatus} ===`);
          await page.goto(tbl.target_url);
          await sleep(tbl.locate_mode === "search_jump" ? 5500 : (FAST_MODE ? 3200 : 4500));
          for (const it of tbl.items) {
            if (job.skipQids && job.skipQids.includes(it.qid)) continue;
            const itemSha = it.manifest_sha256 || manifestSha;
            const resumeKey = getItemResumeKey(tbl.table_id, it, manifestSha);
            const expectedInitial = getExpectedInitialStatus(it, job);
            const alreadyMarked = job.resume && isStateDoneForManifest(state.marked_done[resumeKey], itemSha, targetStatus);
            await navigateDrawerTo(it.qid, tbl.locate_mode);
            const snap = await readDrawerAuditSnapshot(tbl.proof_field_name || it.proof_field_name || "");
            const expectBefore = alreadyMarked ? targetStatus : expectedInitial;
            const bad = evaluateItemDiffs(snap, tbl, it, expectBefore, true);
            if (bad.length) {
              throw new Error(`Self-check failed on ${account.account_name}/${tbl.table_id} ${it.qid}: ${bad.join(", ")}`);
            }
            if (!alreadyMarked) {
              assertQualityColumnAllowsEdit(snap, it.qid, expectedInitial);
              state.filled[resumeKey] = { at: new Date().toISOString(), manifest_sha256: itemSha, verification_scope: VERIFICATION_SCOPE_NOTE };
              saveState();
              await markDoneCurrentDrawer(it.qid, targetStatus, getAllowedInitialStatuses(it, job));
              state.marked_done[resumeKey] = { at: new Date().toISOString(), manifest_sha256: itemSha, target_status: targetStatus, verification_scope: VERIFICATION_SCOPE_NOTE };
              saveState();
            }
          }
          await selfCheckTable(tbl, targetStatus, true);
          if (!hasSkippedRows) {
            setVerifiedEntry(state.verified_accounts, account, tableResumeKey, {
              at: new Date().toISOString(),
              manifest_sha256: manifestSha,
              target_status: targetStatus,
              profile_id: account.profile_id || "",
              account_title: account.account_title || "",
              verification_scope: VERIFICATION_SCOPE_NOTE,
            });
            saveState();
          }
        }
      } else if (job.mode === "mark_done") {
        const targetStatus = configuredTargetStatus;
        if (!targetStatus) throw new Error(`Missing doneStatus for table ${tbl.table_id}: explicitly set job.doneStatus`);
        assertAllowedDoneStatus(tbl, targetStatus);
        log(`=== MARKING DONE (${tbl.table_id}, ${tbl.items.length} rows, target=${targetStatus}, verifyContentBeforeMark=true) ===`);
        for (const it of tbl.items) {
          if (job.skipQids && job.skipQids.includes(it.qid)) { log(`=== SKIP ${tbl.table_id}:${it.qid} (skipQids) ===`); continue; }
          const itemSha = it.manifest_sha256 || manifestSha;
          const resumeKey = getItemResumeKey(tbl.table_id, it, manifestSha);
          const expectedInitial = getExpectedInitialStatus(it, job);
          await navigateDrawerTo(it.qid, tbl.locate_mode);
          const curSnap = await readDrawerAuditSnapshot(tbl.proof_field_name || it.proof_field_name || "");
          if (curSnap.selects["题目是否完成"] === targetStatus && isStateDoneForManifest(state.marked_done[resumeKey], itemSha, targetStatus)) {
            log(`  [SKIP] ${resumeKey} already ${targetStatus} (same manifest & target)`);
            continue;
          }
          // 改状态前必须完整核对同版 6 文本 + 附件 + 保护字段 + 质检状态列
          const allowedBeforeList = getAllowedInitialStatuses(it, job);
          const curDoneVal = sq(curSnap.selects["题目是否完成"] ?? "");
          const expectedBefore = allowedBeforeList.includes(curDoneVal) ? curDoneVal : allowedBeforeList[0];
          const preBad = evaluateItemDiffs(curSnap, tbl, it, expectedBefore, true);
          if (preBad.length > 0) {
            throw new Error(`PRE_MARK_CONTENT_MISMATCH ${it.qid}: ${preBad.join(", ")}`);
          }
          assertQualityColumnAllowsEdit(curSnap, it.qid, expectedInitial);
          await markDoneCurrentDrawer(it.qid, targetStatus, allowedBeforeList);
          state.marked_done[resumeKey] = { at: new Date().toISOString(), manifest_sha256: itemSha, target_status: targetStatus, verification_scope: VERIFICATION_SCOPE_NOTE };
          saveState();
        }
        await selfCheckTable(tbl, targetStatus, true);
        if (!hasSkippedRows) {
          setVerifiedEntry(state.verified_accounts, account, tableResumeKey, {
            at: new Date().toISOString(),
            manifest_sha256: manifestSha,
            target_status: targetStatus,
            profile_id: account.profile_id || "",
            account_title: account.account_title || "",
            verification_scope: VERIFICATION_SCOPE_NOTE,
          });
          saveState();
        }
      } else {
        throw new Error("Unknown mode: " + job.mode);
      }
    }
    log(`=== ACCOUNT FINISHED ${account.account_name} elapsedSec=${Math.round((Date.now() - tAccStart) / 1000)} ===`);
    if (ACCOUNT_COOLDOWN_MS > 0 && mi < manifestPaths.length - 1) {
      await sleep(ACCOUNT_COOLDOWN_MS);
    }
  }
} catch (err) {
  log(`FATAL_ERROR ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  throw err;
} finally {
  if (job.logPath && !fs.existsSync(job.logPath)) {
    fs.mkdirSync(path.dirname(job.logPath), { recursive: true });
    fs.writeFileSync(job.logPath, logLines.join("\n") + "\n", "utf8");
  }
  if (FINISH_SPACE) {
    await task.finish({ keep: [] });
    log(`SPACE_FINISHED ${job.spaceName}`);
  }
}
