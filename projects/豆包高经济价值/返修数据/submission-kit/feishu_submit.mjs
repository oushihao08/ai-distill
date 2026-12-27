// 飞书多维表返修提交统一执行器（供 ego-browser nodejs 运行，v2.2）。
// 职责：支持单账号（accountManifestPath）与多账号单空间顺序批跑（accountManifestPaths），
//       支持 mode="fill_and_selfcheck"、"mark_done" 及高速一体化 "fill_and_mark"（填完当场改状态 + 每账号 1 次 reload 全量校验）；
//       支持 fastMode=true（去掉 2s/列人工死等，保留每列逐字核对、附件精确文件名匹配、reload 落盘校验与 qid 升序排列）；
//       B6 混表支持 search_jump（同前缀相邻行 |delta|<=5 抽屉翻页快通道 + DOM/Canvas 轮询蓝框定位，0/0 快速失败）。
// 硬红线：禁止删行删列；遇非 待返修 保护行拒绝编辑；严禁修改共享筛选器；抽屉内禁按 Escape；仅关闭 Agent 自身 TaskSpace。
const fs = await import("node:fs");
const path = await import("node:path");

const DEFAULT_CFG = "/Users/jack/Documents/codes/lvgou/ai-distill/projects/豆包高经济价值/返修数据/submission-kit/.active_submit.json";
const cfgPath = process.env.FEISHU_SUBMIT_CONFIG || DEFAULT_CFG;
const job = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const manifestPaths = Array.isArray(job.accountManifestPaths) && job.accountManifestPaths.length > 0
  ? job.accountManifestPaths
  : [job.accountManifestPath || job.manifestPath];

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
const CHUNK_SIZE = Number(job.chunkSize || (FAST_MODE ? 6000 : 3200));
const MIN_POST_MS = Number(job.minPostMs || (FAST_MODE ? 160 : 500));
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
  : { filled: {}, marked_done: {}, verified_accounts: {} };
if (!state.filled) state.filled = {};
if (!state.marked_done) state.marked_done = {};
if (!state.verified_accounts) state.verified_accounts = {};
const saveState = () => {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
};

const logLines = [];
const log = (msg) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  console.log(line);
  logLines.push(line);
};

let task = job.createSpace
  ? await createTaskSpace(job.spaceName, { profileId: account.profile_id })
  : await useTaskSpace(job.spaceName);
const page = task.page("p1");

async function openAvatarMenuAndReadAccount() {
  const readPopName = () => page.evaluate(() => {
    const pop = [...document.querySelectorAll("[class*=popover], [class*=dropdown], [role=menu]")].find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 120 && r.height > 100 && (el.innerText || "").includes("切换账号");
    });
    return pop ? (pop.innerText || "").split("\n")[0].trim() : "";
  });
  const alreadyOpen = await readPopName();
  if (alreadyOpen) return alreadyOpen;
  for (let retry = 0; retry < 3; retry++) {
    const avatarBox = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll("img")].filter(el => {
        const r = el.getBoundingClientRect();
        return r.x > window.innerWidth - 100 && r.y < 70 && r.width >= 20 && r.height >= 20;
      });
      imgs.sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x);
      if (!imgs.length) return null;
      const r = imgs[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!avatarBox) {
      if (retry < 2) { await sleep(700); continue; }
      throw new Error("Avatar not found");
    }
    await page.mouse.click(avatarBox.x, avatarBox.y);
    for (let wi = 0; wi < 8; wi++) {
      await sleep(250);
      const name = await readPopName();
      if (name) return name;
    }
    if (retry < 2) {
      await page.keyboard.press("Escape"); // safe: outside drawer
      await sleep(450);
    }
  }
  return "";
}

async function ensureAccountAndTable(targetUrl, sidebarTableName, verifyAccount = true) {
  await page.goto(targetUrl);
  await sleep(4500);
  if (verifyAccount) {
    let cur = await openAvatarMenuAndReadAccount();
    log(`ACCOUNT_CHECK initial=${cur} target=${account.account_name}(${account.account_title}) table=${sidebarTableName}`);
    if (cur !== account.account_name) {
      let clicked = null;
      for (let swTry = 0; swTry < 3; swTry++) {
        if (swTry > 0) {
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
          if (swTry < 2) continue;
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
          if (wi === 4 || wi === 8) {
            await page.mouse.move(sw.x - 10, sw.y);
            await sleep(120);
            await page.mouse.move(sw.x, sw.y);
          }
        }
        if (!listReady) {
          clicked = { err: "empty items timeout" };
          if (swTry < 2) continue;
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
          let idx = flat.findIndex(o => o.name === targetName && o.title === targetTitle);
          if (idx < 0) idx = flat.findIndex(o => o.name === targetName && o.title === "豆包账号");
          if (idx < 0) idx = flat.findIndex(o => o.name === targetName);
          if (idx < 0 || !items[idx]) return { err: "account not found", targetName, targetTitle };
          items[idx].click();
          return { ok: true, idx, name: flat[idx].name, title: flat[idx].title };
        }, { targetName: account.account_name, targetTitle: account.account_title });
        if (clicked.ok) break;
        if (clicked.err === "account not found") break;
      }
      if (!clicked || !clicked.ok) throw new Error("Switch failed: " + JSON.stringify(clicked));
      log(`ACCOUNT_SWITCHED ${JSON.stringify(clicked)}`);
      await sleep(5000);
      await page.goto(targetUrl);
      await sleep(4500);
      cur = await openAvatarMenuAndReadAccount();
      if (cur !== account.account_name) throw new Error(`Account verify mismatch: got ${cur}, want ${account.account_name}`);
      log(`ACCOUNT_VERIFIED ${cur}`);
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
  for (const dir of ["next", "prev"]) {
    for (let step = 0; step < 30; step++) {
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
    }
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

async function replaceAttachments(fieldName, filePaths) {
  const t0 = Date.now();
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
    if (!card) break;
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
  await sleep(FAST_MODE ? 180 : 400);

  const batchSize = FAST_MODE ? 12 : (filePaths.length > 10 ? 8 : filePaths.length);
  let expectedCount = 0;
  for (let start = 0; start < filePaths.length; start += batchSize) {
    const chunk = filePaths.slice(start, start + batchSize);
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
      const b = row.querySelector("button");
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, fieldName);
    if (!addBtn) throw new Error(`Add button missing for ${fieldName}`);
    await page.mouse.click(addBtn.x, addBtn.y);
    await sleep(FAST_MODE ? 350 : 650);
    await page.setInputFiles("css=#attachment-upload", chunk);

    let lastState = { titles: [], loading: -1 };
    const maxPolls = FAST_MODE ? 240 : 60;
    for (let i = 0; i < maxPolls; i++) {
      await sleep(FAST_MODE ? 350 : 1400);
      lastState = await page.evaluate((fname) => {
        const d = document.querySelector(".ud__drawer__content__wrapper");
        const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
        const titles = [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
        const loading = row.querySelectorAll("[class*=loading], [class*=progress], [class*=spin]").length;
        return { titles, loading };
      }, fieldName);
      if (lastState.titles.length >= expectedCount && lastState.loading === 0) break;
    }
    if (lastState.titles.length < expectedCount || lastState.loading !== 0) {
      throw new Error(`Upload stalled on ${fieldName}: ${lastState.titles.length}/${expectedCount} loading=${lastState.loading}`);
    }
    if (start + batchSize < filePaths.length) await sleep(FAST_MODE ? 300 : 800);
  }

  await blurLabel(fieldName);
  await waitRemainingPacing(t0, MIN_POST_MS);
  const finalTitles = await page.evaluate((fname) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === fname);
    return [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
  }, fieldName);
  const expNames = filePaths.map(p => p.split("/").pop()).sort();
  const actNames = [...finalTitles].sort();
  const ok = JSON.stringify(expNames) === JSON.stringify(actNames);
  const elapsed = Date.now() - t0;
  if (!FAST_MODE && elapsed < 2000) throw new Error(`Pacing violation on ${fieldName}: ${elapsed}ms`);
  log(`  [ATT] ${fieldName} ok=${ok} count=${finalTitles.length}/${filePaths.length} elapsedMs=${elapsed}`);
  if (!ok) throw new Error(`Attachment mismatch on ${fieldName}`);
}

async function selfCheckTable(tbl, expectedCompletion, checkContent = (job.mode === "fill_and_selfcheck" || job.mode === "fill_and_mark")) {
  log(`=== RELOAD & SELF-CHECK (${account.account_name}/${tbl.table_id}) expect_done=${expectedCompletion} checkContent=${checkContent} ===`);
  await page.goto(tbl.target_url);
  await sleep(tbl.locate_mode === "search_jump" ? 5500 : (FAST_MODE ? 3200 : 4500));
  let allPass = true;
  for (const it of tbl.items) {
    await navigateDrawerTo(it.qid, tbl.locate_mode);
    const snap = await page.evaluate(() => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      const out = { texts: {}, atts: {}, selects: {} };
      for (const row of d.querySelectorAll(".base_record_card_field_editor_wrapper")) {
        const name = (row.querySelector(".bitable-card-field-label__name")?.innerText || "").trim();
        if (["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"].includes(name)) {
          out.texts[name] = row.querySelector(".zone-container")?.innerText || "";
        } else if (["输入附件", "标准答案-附件"].includes(name)) {
          out.atts[name] = [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
        } else if (["二级行业", "L1职业簇", "L2职业", "题目是否完成"].includes(name)) {
          const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
          out.selects[name] = ((ed ? ed.innerText : row.innerText.replace(name, "")) || "").trim().split("\n")[0].trim();
        }
      }
      return out;
    });
    const bad = [];
    if (checkContent) {
      for (const fn of ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"]) {
        if (sq(snap.texts[fn]) !== sq(it.expected_fields[fn])) bad.push(`${fn}(${sq(snap.texts[fn]).length}/${sq(it.expected_fields[fn]).length})`);
      }
      const expIn = it.expected_input_files.map(x => x.name).sort();
      const actIn = [...(snap.atts["输入附件"] || [])].sort();
      if (JSON.stringify(expIn) !== JSON.stringify(actIn)) bad.push(`输入附件(${actIn.length}/${expIn.length})`);
      if (it.expected_ref_files && it.expected_ref_files.length > 0) {
        const expRef = it.expected_ref_files.map(x => x.name).sort();
        const actRef = [...(snap.atts["标准答案-附件"] || [])].sort();
        if (JSON.stringify(expRef) !== JSON.stringify(actRef)) bad.push(`标准答案-附件(${actRef.length}/${expRef.length})`);
      }
    }
    for (const [pk, pv] of Object.entries(it.expected_protected_fields)) {
      if (pv && snap.selects[pk] !== pv) bad.push(`${pk}(${snap.selects[pk]}!=${pv})`);
    }
    if (snap.selects["题目是否完成"] !== expectedCompletion) bad.push(`题目是否完成(${snap.selects["题目是否完成"]}!=${expectedCompletion})`);
    if (bad.length) allPass = false;
    log(`  [SELF-CHECK] ${it.qid} ${bad.length === 0 ? "PASS" : "FAIL: " + bad.join(", ")} | done=${snap.selects["题目是否完成"]} | in=${(snap.atts["输入附件"] || []).length} | ref=${(snap.atts["标准答案-附件"] || []).length}`);
  }
  log(`=== SELF-CHECK RESULT (${account.account_name}/${tbl.table_id}): ${allPass ? "ALL PASS" : "HAS FAIL"} ===`);
  if (!allPass) throw new Error(`Self-check failed on ${account.account_name}/${tbl.table_id}`);
}

async function markDoneCurrentDrawer(qid, targetStatus = "返修完成") {
  const t0 = Date.now();
  const val = await getRowSelectValue("题目是否完成");
  if (val === targetStatus) { log(`  [SKIP] ${qid} already ${targetStatus}`); return; }
  if (val !== "待返修") throw new Error(`Protected/unexpected status on ${qid}: ${val}`);
  const info = await page.evaluate(() => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目是否完成");
    row.scrollIntoView({ block: "center" });
    const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
    const er = ed.getBoundingClientRect();
    const lb = row.querySelector(".bitable-card-field-label__name").getBoundingClientRect();
    return { tx: Math.round(er.left + Math.min(80, er.width / 2)), ty: Math.round(er.top + er.height / 2), lx: Math.round(lb.left + lb.width / 2), ly: Math.round(lb.top + lb.height / 2) };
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
    account = normalizeAccount(JSON.parse(fs.readFileSync(manifestPaths[mi], "utf8")));
    const activeTables = job.tableIds
      ? account.tables.filter(t => job.tableIds.includes(t.table_id))
      : account.tables;
    const tAccStart = Date.now();
    for (let ti = 0; ti < activeTables.length; ti++) {
      const tbl = activeTables[ti];
      const acctKey = `${account.account_name}`;
      if (job.mode === "fill_and_mark" && job.resume && state.verified_accounts?.[acctKey]?.[tbl.table_id]) {
        log(`=== SKIP VERIFIED ACCOUNT ${acctKey}/${tbl.table_id} ===`);
        continue;
      }
      log(`=== ACCOUNT ${mi + 1}/${manifestPaths.length}: ${acctKey} (${tbl.table_id}, ${tbl.items.length} rows, mode=${job.mode}, fast=${FAST_MODE}) ===`);
      await ensureAccountAndTable(tbl.target_url, tbl.sidebar_table_name, ti === 0);
      if (job.mode === "fill_and_selfcheck" || job.mode === "fill_and_mark") {
        const targetStatus = job.mode === "fill_and_mark"
          ? String(job.doneStatusByTable?.[tbl.table_id] || job.doneStatus || tbl.done_status || "").trim()
          : "待返修";
        if (job.mode === "fill_and_mark" && !targetStatus) {
          throw new Error(`Missing doneStatus for table ${tbl.table_id}`);
        }
        for (const it of tbl.items) {
          const key = `${tbl.table_id}:${it.qid}`;
          if (job.skipQids && job.skipQids.includes(it.qid)) { log(`=== SKIP ${key} (skipQids) ===`); continue; }
          if (job.mode === "fill_and_selfcheck" && job.resume && state.filled[key]) { log(`=== SKIP ${key} (filled) ===`); continue; }
          if (job.mode === "fill_and_mark" && job.resume && state.marked_done[key]) { log(`=== SKIP ${key} (marked_done) ===`); continue; }
          log(`=== START ${key} (idx=${it.global_idx}, mode=${tbl.locate_mode}) ===`);
          await navigateDrawerTo(it.qid, tbl.locate_mode);
          const curDone = await getRowSelectValue("题目是否完成");
          if (job.mode === "fill_and_mark" && curDone === targetStatus && state.filled[key]) {
            state.marked_done[key] = new Date().toISOString();
            saveState();
            log(`  [SKIP] ${key} already filled & ${targetStatus}`);
            continue;
          }
          if (curDone !== "待返修") throw new Error(`REFUSE TO EDIT PROTECTED ROW ${it.qid}: status=${curDone}`);
          const lockedQid = await getDrawerQid();
          if (lockedQid !== it.qid) throw new Error(`PRE_WRITE_QID_MISMATCH: drawer=${lockedQid}, expected=${it.qid}`);
          const fields = (job.startFieldsByQid && job.startFieldsByQid[it.qid]) || ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本", "输入附件", "标准答案-附件"];
          for (const fn of ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"]) {
            if (fields.includes(fn)) await fillTextField(fn, it.expected_fields[fn]);
          }
          if (fields.includes("输入附件")) {
            await replaceAttachments("输入附件", it.expected_input_files.map(x => x.path));
          }
          if (fields.includes("标准答案-附件")) {
            if (it.expected_ref_files && it.expected_ref_files.length > 0) {
              await replaceAttachments("标准答案-附件", it.expected_ref_files.map(x => x.path));
            } else {
              log(`  [ATT] 标准答案-附件 SKIPPED (none)`);
            }
          }
          state.filled[key] = new Date().toISOString();
          if (job.mode === "fill_and_mark") {
            await markDoneCurrentDrawer(it.qid, targetStatus);
            state.marked_done[key] = new Date().toISOString();
          }
          saveState();
          log(`=== DONE ${key} ===`);
          await sleep(FAST_MODE ? 150 : 600);
        }
        await selfCheckTable(tbl, targetStatus, true);
        if (job.mode === "fill_and_mark") {
          if (!state.verified_accounts[acctKey]) state.verified_accounts[acctKey] = {};
          state.verified_accounts[acctKey][tbl.table_id] = new Date().toISOString();
          saveState();
        }
      } else if (job.mode === "mark_done") {
        const targetStatus = String(job.doneStatusByTable?.[tbl.table_id] || job.doneStatus || tbl.done_status || "").trim();
        if (!targetStatus) throw new Error(`Missing doneStatus for table ${tbl.table_id}: explicitly set job.doneStatus (e.g. "返修完成" or "已完成")`);
        log(`=== MARKING DONE (${tbl.table_id}, ${tbl.items.length} rows, target=${targetStatus}) ===`);
        for (const it of tbl.items) {
          const key = `${tbl.table_id}:${it.qid}`;
          await markDoneOne(it.qid, tbl.locate_mode, targetStatus);
          state.marked_done[key] = new Date().toISOString();
          saveState();
        }
        await selfCheckTable(tbl, targetStatus, false);
      } else {
        throw new Error("Unknown mode: " + job.mode);
      }
    }
    log(`=== ACCOUNT FINISHED ${account.account_name} elapsedSec=${Math.round((Date.now() - tAccStart) / 1000)} ===`);
  }
} finally {
  if (job.logPath) {
    fs.mkdirSync(path.dirname(job.logPath), { recursive: true });
    fs.writeFileSync(job.logPath, logLines.join("\n") + "\n", "utf8");
  }
  if (job.finishSpace) {
    await task.finish({ keep: [] });
    log(`SPACE_FINISHED ${job.spaceName}`);
  }
}
