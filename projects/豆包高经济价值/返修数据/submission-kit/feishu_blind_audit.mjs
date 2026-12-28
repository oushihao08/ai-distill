// 严格只读的飞书多维表独立盲审引擎（供零心智 feishu-blind-auditor 审阅后直跑，v2.3）。
// 职责：支持单账号（accountManifestPath）与多账号单空间批量盲审（accountManifestPaths），
//       核验当前登录账号、激活子表、6 个文本字段（sq 规整）、输入/标答附件名精确匹配与无折叠、
//       保护列与 题目是否完成 状态（支持 cfg.expectedCompletionByTable / cfg.expectedCompletion 覆盖）；
//       支持 drawer_scan（全视图遍历含非清单保护行）与 search_jump（B6 混表相邻行快通道 + 蓝框直达 + 0/0 快速返回）。
// 硬红线：禁止任何编辑、删除、上传、选项点击、筛选器修改或抽屉内按 Escape；finally 必关自身 TaskSpace。
const fs = await import("node:fs");
const path = await import("node:path");
const crypto = await import("node:crypto");

const PROOF_FIELD_LONG_NAME = "AI证明材料（返修时可提供对应数据原始资料截图）";
const PROOF_FIELD_NAMES = [PROOF_FIELD_LONG_NAME, "AI证明材料"];
const VERIFICATION_SCOPE_NOTE = "browser_attachment_names_only_not_remote_bytes_sha256";
const sha256Hex = buf => crypto.createHash("sha256").update(buf).digest("hex");

const DEFAULT_CFG = "/Users/jack/Documents/codes/lvgou/ai-distill/projects/豆包高经济价值/返修数据/submission-kit/.active_audit.json";
const cfgPath = process.env.FEISHU_AUDIT_CONFIG || DEFAULT_CFG;
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const isMultiAccount = Array.isArray(cfg.accountManifestPaths) && cfg.accountManifestPaths.length > 0;
const manifestPaths = isMultiAccount
  ? cfg.accountManifestPaths
  : [cfg.accountManifestPath || cfg.manifestPath];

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
    items: rawManifest.items || [],
  }]).map(t => ({
    ...t,
    items: [...(t.items || [])].sort((a, b) => String(a.qid || "").localeCompare(String(b.qid || ""))),
  })),
});

let account = normalizeAccount(JSON.parse(fs.readFileSync(manifestPaths[0], "utf8")));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sq = s => (s || "").replace(/\u200b/g, "").replace(/\r\n/g, "\n").replace(/\t/g, " ").replace(/ +/g, " ").replace(/\n+/g, "\n").trim();

const task = await createTaskSpace(cfg.spaceName, { profileId: account.profile_id });
const page = task.page("p1");

try {
  async function openAvatarMenuAndRead() {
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

  async function ensureAccount(targetUrl) {
    await page.goto(targetUrl);
    await sleep(4500);
    let accountName = await openAvatarMenuAndRead();
    let switched = false;
    if (accountName !== account.account_name) {
      const sw = await page.evaluate(() => {
        const els = [...document.querySelectorAll("*")].filter(el => el.childElementCount === 0 && (el.textContent || "").trim() === "切换账号" && el.getBoundingClientRect().width > 0);
        if (!els.length) return null;
        const r = els[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!sw) throw new Error("Switch menu item missing");
      await page.mouse.move(sw.x, sw.y);
      for (let wi = 0; wi < 14; wi++) {
        await sleep(400);
        if (await page.evaluate(() => document.querySelectorAll("._pp-tenant-list-wrapper ._pp-select-item").length > 0)) break;
        if (wi === 4 || wi === 8) {
          await page.mouse.move(sw.x - 10, sw.y);
          await sleep(120);
          await page.mouse.move(sw.x, sw.y);
        }
      }
      const clicked = await page.evaluate(({ targetName, targetTitle }) => {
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
        const flat = [];
        for (const g of optList) for (const o of (g.options || [])) flat.push(o);
        let idx = flat.findIndex(o => o.name === targetName && o.title === targetTitle);
        if (idx < 0) idx = flat.findIndex(o => o.name === targetName && o.title === "豆包账号");
        if (idx < 0) idx = flat.findIndex(o => o.name === targetName);
        if (idx < 0 || !items[idx]) return { err: "not found", targetName, targetTitle };
        items[idx].click();
        return { ok: true, name: flat[idx].name, title: flat[idx].title };
      }, { targetName: account.account_name, targetTitle: account.account_title });
      if (!clicked.ok) throw new Error("Switch failed: " + JSON.stringify(clicked));
      switched = true;
      await sleep(5000);
      await page.goto(targetUrl);
      await sleep(4500);
      accountName = await openAvatarMenuAndRead();
      if (accountName !== account.account_name) throw new Error(`Account mismatch: got ${accountName}, want ${account.account_name}`);
    }
    await page.keyboard.press("Escape"); // safe: outside drawer
    await sleep(300);
    return { accountName, switched };
  }

  async function readDrawerSnapshot() {
    return page.evaluate(() => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return null;
      const rowQ = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目ID");
      const fromRow = rowQ ? (rowQ.querySelector("input")?.value || rowQ.innerText || "").replace("题目ID", "").trim() : "";
      let qid = /^(A|B|C)GJ\d+xpert\d+$/.test(fromRow) ? fromRow : "";
      if (!qid) {
        const titleEl = d.querySelector("h1, h2, [class*=title], [class*=header] input");
        const fromTitle = titleEl ? (titleEl.value || titleEl.innerText || "").trim() : "";
        if (/^(A|B|C)GJ\d+xpert\d+$/.test(fromTitle)) qid = fromTitle;
      }
      if (!qid) {
        const m = (d.innerText || "").slice(0, 200).match(/\b(?:A|B|C)GJ\d+xpert\d+\b/);
        qid = m ? m[0] : fromRow;
      }
      const texts = {}, atts = {}, selects = {}, attOverflow = {};
      const fieldNames = [];
      for (const row of d.querySelectorAll(".base_record_card_field_editor_wrapper")) {
        const name = (row.querySelector(".bitable-card-field-label__name")?.innerText || "").trim();
        if (name) fieldNames.push(name);
        if (["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"].includes(name)) {
          texts[name] = row.querySelector(".zone-container")?.innerText || "";
        } else if (["输入附件", "标准答案-附件", "AI证明材料（返修时可提供对应数据原始资料截图）", "AI证明材料"].includes(name)) {
          atts[name] = [...row.querySelectorAll(".attach-item-title")].map(e => e.getAttribute("title") || e.innerText.trim());
          attOverflow[name] = /(?:展开|更多|\+\d+)/.test((row.innerText || "").replace(/\s+/g, " "));
        } else if (["二级行业", "L1职业簇", "L2职业", "题目是否完成", "飞书账号"].includes(name)) {
          const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
          selects[name] = ((ed ? ed.innerText : row.innerText.replace(name, "")) || "").trim().split("\n")[0].trim();
        }
      }
      return { qid, fieldNames, texts, atts, attOverflow, selects };
    });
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
    if (await page.evaluate(() => !!document.querySelector(".ud__drawer__content__wrapper"))) {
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

  function parseQidParts(qid) {
    const m = String(qid || "").match(/^(.*?)(\d+)$/);
    return m ? { prefix: m[1], num: Number(m[2]) } : null;
  }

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

  async function searchJumpReadOnly(targetQid) {
    const curSnap = await readDrawerSnapshot();
    if (curSnap && curSnap.qid === targetQid) return curSnap;
    if (curSnap && curSnap.qid) {
      const a = parseQidParts(curSnap.qid);
      const b = parseQidParts(targetQid);
      if (a && b && a.prefix === b.prefix) {
        const delta = b.num - a.num;
        if (Math.abs(delta) >= 1 && Math.abs(delta) <= 5) {
          const dir = delta > 0 ? "next" : "prev";
          const maxSteps = Math.min(7, Math.abs(delta) + 2);
          let probe = curSnap;
          for (let st = 0; st < maxSteps; st++) {
            if (!(await clickHeaderNav(dir, probe.qid))) break;
            await waitDrawerFieldsReady();
            const nxt = await readDrawerSnapshot();
            if (!nxt || !nxt.qid || nxt.qid === probe.qid) break;
            probe = nxt;
            if (probe.qid === targetQid) return probe;
          }
        }
      }
    }
    await closeDrawerSafely();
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
      if (!inpReady) return null;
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
        await sleep(4000);
        continue;
      }
      return null;
    }
    await page.keyboard.press("Enter"); // 2nd Enter jumps viewport to the matched cell
    let hit = { found: false, reason: "init" };
    for (let bi = 0; bi < 15; bi++) {
      await sleep(180);
      hit = await page.evaluate(() => {
        const cntText = [...document.querySelectorAll("[class*=findpanel]")].map(e => (e.innerText || "").replace(/\n/g, " ").trim()).filter(Boolean).join(" | ");
        if (cntText.includes("0 / 0")) return { found: false, reason: "0/0" };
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
        if (!best) return { found: false, reason: "no-blue-band" };
        return { found: true, cx: Math.round(r.x + (best.minX + best.maxX) / 2), cy: Math.round(r.y + (best.start + best.end) / 2) };
      });
      if (hit.found) break;
    }
    if (!hit.found) return null;
    await page.keyboard.press("Escape"); // safe: outside drawer
    await sleep(220);
    await page.mouse.click(hit.cx, hit.cy, { button: "right" });
    let hasDetail = false;
    for (let wi = 0; wi < 12; wi++) {
      await sleep(120);
      hasDetail = await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0));
      if (hasDetail) break;
    }
    if (!hasDetail) return null;
    await page.click('text="查看详情"');
    let snap = null;
    for (let wi = 0; wi < 15; wi++) {
      await sleep(150);
      snap = await readDrawerSnapshot();
      if (snap && snap.qid) break;
    }
    await waitDrawerFieldsReady();
    snap = await readDrawerSnapshot();
    if (snap && snap.qid !== targetQid) {
      for (const dir of ["next", "prev"]) {
        for (let st = 0; st < 3 && snap && snap.qid !== targetQid; st++) {
          if (!(await clickHeaderNav(dir, snap.qid))) break;
          await waitDrawerFieldsReady();
          snap = await readDrawerSnapshot();
        }
        if (snap && snap.qid === targetQid) break;
      }
    }
    return snap;
  }

  async function clickHeaderNav(direction, prevQid = "") {
    const info = await page.evaluate((dir) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return { ok: false };
      const dr = d.getBoundingClientRect();
      const btns = [...d.querySelectorAll("button")].filter(b => {
        const r = b.getBoundingClientRect();
        return (r.top - dr.top) < 80 && (r.left - dr.left) < 160 && r.width >= 18 && r.width <= 40;
      });
      btns.sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
      const t = dir === "next" ? btns[btns.length - 1] : btns[0];
      if (!t || t.disabled) return { ok: false };
      const r = t.getBoundingClientRect();
      return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, direction);
    if (!info.ok) return false;
    await page.mouse.click(info.x, info.y);
    if (prevQid) {
      for (let wi = 0; wi < 8; wi++) {
        await sleep(150);
        const snap = await readDrawerSnapshot();
        if (snap && snap.qid && snap.qid !== prevQid) return true;
      }
      return true;
    }
    await sleep(550);
    return true;
  }

  const accountReports = [];
  for (let mi = 0; mi < manifestPaths.length; mi++) {
    const rawManifestBytes = fs.readFileSync(manifestPaths[mi]);
    const manifestSha = sha256Hex(rawManifestBytes);
    account = normalizeAccount(JSON.parse(rawManifestBytes.toString("utf8")));
    const activeTables = cfg.tableIds
      ? account.tables.filter(t => cfg.tableIds.includes(t.table_id))
      : account.tables;
    const tableReports = [];
    let accountInfo = null;
    for (let ti = 0; ti < activeTables.length; ti++) {
      const tbl = activeTables[ti];
      if (ti === 0) {
        accountInfo = await ensureAccount(tbl.target_url);
        if (tbl.locate_mode === "search_jump") await sleep(2000);
      } else {
        await page.goto(tbl.target_url);
        await sleep(tbl.locate_mode === "search_jump" ? 5500 : 3600);
      }
      const sidebarOk = await page.evaluate((tName) => (document.body.innerText || "").includes(tName), tbl.sidebar_table_name);
      const liveByQid = {};
      const liveOrder = [];

      if (tbl.locate_mode === "search_jump") {
        for (const it of tbl.items) {
          const snap = await searchJumpReadOnly(it.qid);
          if (snap && snap.qid === it.qid) {
            liveByQid[snap.qid] = snap;
            liveOrder.push(snap.qid);
          }
        }
      } else {
        const g = await largestCanvasRect();
        let opened = false;
        for (const dy of [48, 92, 118]) {
          await page.mouse.click(g.x + 400, g.y + 500);
          await sleep(220);
          await page.mouse.click(g.x + 220, g.y + dy, { button: "right" });
          await sleep(550);
          if (await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0))) {
            await page.click('text="查看详情"');
            await sleep(850);
            if (await readDrawerSnapshot()) { opened = true; break; }
          }
        }
        if (!opened) throw new Error(`Failed to open drawer on ${account.account_name}/${tbl.table_id}`);
        for (let i = 0; i < 30; i++) {
          const b = (await readDrawerSnapshot())?.qid;
          if (!(await clickHeaderNav("prev", b))) break;
          if ((await readDrawerSnapshot())?.qid === b) break;
        }
        for (let i = 0; i < 50; i++) {
          await waitDrawerFieldsReady();
          const snap = await readDrawerSnapshot();
          if (!snap || !snap.qid || liveByQid[snap.qid]) break;
          liveByQid[snap.qid] = snap;
          liveOrder.push(snap.qid);
          if (!(await clickHeaderNav("next", snap.qid))) break;
        }
      }

      const manifestQids = new Set(tbl.items.map(it => it.qid));
      const comparisons = [];
      for (const it of tbl.items) {
        const live = liveByQid[it.qid];
        if (!live) { comparisons.push({ qid: it.qid, status: "MISSING", diffs: ["ROW_MISSING"] }); continue; }
        const diffs = [];
        const fieldLens = {};
        for (const fn of ["任务名称", "任务类型", "prompt", "考点rubric", "作答思路", "标准答案-文本"]) {
          const e = sq(it.expected_fields[fn]), a = sq(live.texts[fn]);
          fieldLens[fn] = `${a.length}/${e.length}`;
          if (e !== a) {
            let p = 0;
            while (p < e.length && p < a.length && e[p] === a[p]) p++;
            diffs.push(`${fn}(${a.length}/${e.length}@${p})`);
          }
        }
        const expIn = (it.expected_input_files || []).map(x => x.name).sort();
        const actIn = [...(live.atts["输入附件"] || [])].sort();
        if (!expIn.length || JSON.stringify(expIn) !== JSON.stringify(actIn)) diffs.push(`输入附件(${actIn.length}/${expIn.length})`);

        // 区分“预期为空(expect_empty)”与“本次不改(skip)”；冲突旧附件必须计入 diffs
        const refPolicy = it.expected_ref_policy || (it.expected_ref_files && it.expected_ref_files.length > 0 ? "replace" : (Array.isArray(it.expected_ref_files) ? "expect_empty" : "skip"));
        const actRef = [...(live.atts["标准答案-附件"] || [])].sort();
        let refStatus = "SKIPPED (not_modified)";
        if (refPolicy === "replace") {
          const expRef = (it.expected_ref_files || []).map(x => x.name).sort();
          refStatus = `${actRef.length}/${expRef.length}`;
          if (JSON.stringify(expRef) !== JSON.stringify(actRef)) diffs.push(`标准答案-附件(${refStatus})`);
        } else if (refPolicy === "expect_empty") {
          if (actRef.length > 0) {
            refStatus = `UNEXPECTED(${actRef.length})`;
            diffs.push(`标准答案-附件(UNEXPECTED:${actRef.length})`);
          } else {
            refStatus = "EMPTY_OK";
          }
        } else if (actRef.length > 0) {
          refStatus = `SKIPPED (not_modified, remote=${actRef.length})`;
        }

        const fieldNames = Array.isArray(live.fieldNames) ? live.fieldNames : Object.keys(live.atts || {});
        const preferredProof = tbl.proof_field_name || it.proof_field_name || "";
        const matchedProofCols = (preferredProof && fieldNames.includes(preferredProof))
          ? [preferredProof]
          : PROOF_FIELD_NAMES.filter(n => fieldNames.includes(n));
        const proofCol = matchedProofCols.length === 1 ? matchedProofCols[0] : "";
        const proofPolicy = it.expected_proof_policy || (it.expected_proof_files && it.expected_proof_files.length > 0 ? "replace" : (Array.isArray(it.expected_proof_files) ? "expect_empty" : "skip"));
        const actProof = proofCol ? [...(live.atts[proofCol] || [])].sort() : [];
        let proofStatus = "SKIPPED (not_modified)";
        if (matchedProofCols.length > 1 && proofPolicy !== "skip") {
          proofStatus = "AMBIGUOUS_COLUMN";
          diffs.push(`AI证明材料(AMBIGUOUS:${matchedProofCols.join("/")})`);
        } else if (proofPolicy === "replace") {
          if (!proofCol) {
            proofStatus = "COLUMN_MISSING";
            diffs.push("AI证明材料(COLUMN_MISSING)");
          } else {
            const expProof = (it.expected_proof_files || []).map(x => x.name).sort();
            proofStatus = `${actProof.length}/${expProof.length}`;
            if (JSON.stringify(expProof) !== JSON.stringify(actProof)) diffs.push(`AI证明材料(${proofStatus})`);
          }
        } else if (proofPolicy === "expect_empty") {
          if (actProof.length > 0) {
            proofStatus = `UNEXPECTED(${actProof.length})`;
            diffs.push(`AI证明材料(UNEXPECTED:${actProof.length})`);
          } else {
            proofStatus = "EMPTY_OK";
          }
        } else if (actProof.length > 0) {
          proofStatus = `SKIPPED (not_modified, remote=${actProof.length})`;
        }

        for (const [pk, pv] of Object.entries(it.expected_protected_fields || {})) {
          const rawAct = sq(live.selects[pk] ?? "");
          const act = rawAct === "请选择选项" ? "" : rawAct;
          const rawExp = sq(pv ?? "");
          const exp = rawExp === "请选择选项" ? "" : rawExp;
          if (act !== exp) diffs.push(`${pk}(${JSON.stringify(act)}!=${JSON.stringify(exp)})`);
        }
        const expectedDone = String(cfg.expectedCompletionByTable?.[tbl.table_id] || cfg.expectedCompletion || tbl.expected_completion || it.expected_completion_status || "待返修").trim();
        if (expectedDone && live.selects["题目是否完成"] !== expectedDone) {
          diffs.push(`题目是否完成(${live.selects["题目是否完成"]}!=${expectedDone})`);
        }
        comparisons.push({
          qid: it.qid,
          manifest_sha256: it.manifest_sha256 || manifestSha,
          status: diffs.length === 0 ? "PASS" : "FAIL",
          diffs,
          fieldLens,
          inCount: `${actIn.length}/${expIn.length}`,
          refStatus,
          proofStatus,
          proofField: proofCol || null,
          verification_scope: VERIFICATION_SCOPE_NOTE,
          attOverflow: live.attOverflow,
          protected: Object.fromEntries(Object.keys(it.expected_protected_fields || {}).map(k => [k, live.selects[k]])),
          done: live.selects["题目是否完成"],
          expectedDone,
        });
      }
      const nonManifest = liveOrder.filter(q => !manifestQids.has(q)).map(q => ({
        qid: q,
        done: liveByQid[q].selects["题目是否完成"],
        taskName: sq(liveByQid[q].texts["任务名称"]),
      }));
      tableReports.push({
        table_id: tbl.table_id,
        locate_mode: tbl.locate_mode,
        sidebar_table_found: sidebarOk,
        total_rows_traversed: liveOrder.length,
        manifest_count: tbl.items.length,
        pass_count: comparisons.filter(c => c.status === "PASS").length,
        comparisons,
        non_manifest: nonManifest,
      });
    }
    const accRep = {
      profile_id: account.profile_id,
      ledger_account_name: account.ledger_account_name,
      verified_account: accountInfo?.accountName || "",
      manifest_sha256: manifestSha,
      verification_scope: VERIFICATION_SCOPE_NOTE,
      switched: accountInfo?.switched || false,
      tables: tableReports,
      total_manifest: tableReports.reduce((s, t) => s + t.manifest_count, 0),
      total_pass: tableReports.reduce((s, t) => s + t.pass_count, 0),
    };
    accountReports.push(accRep);
    console.log(`[AUDIT] ${accRep.ledger_account_name} (${accRep.verified_account}): ${accRep.total_pass}/${accRep.total_manifest}`);
  }

  const output = isMultiAccount
    ? {
        profile_id: accountReports[0]?.profile_id || "",
        accounts: accountReports,
        grand_total_manifest: accountReports.reduce((s, a) => s + a.total_manifest, 0),
        grand_total_pass: accountReports.reduce((s, a) => s + a.total_pass, 0),
      }
    : accountReports[0];
  fs.mkdirSync(path.dirname(cfg.outPath), { recursive: true });
  fs.writeFileSync(cfg.outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ grand_total_pass: output.grand_total_pass ?? output.total_pass, grand_total_manifest: output.grand_total_manifest ?? output.total_manifest, outPath: cfg.outPath }));
} finally {
  await task.finish({ keep: [] });
}
