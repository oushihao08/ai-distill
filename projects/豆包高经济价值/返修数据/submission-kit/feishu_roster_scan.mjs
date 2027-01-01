// 严格只读的飞书多维表全员在线状态摸底脚本（供 ego-browser nodejs 运行）。
// 职责：读取 FEISHU_SCAN_CONFIG 或默认 submission-kit/.active_scan.json，在同一 TaskSpace 内顺序切号校验，
//       支持 locate_mode="drawer_scan"（全视图遍历采集，适合 B7/C6/C7）与
//       locate_mode="search_jump"（按账号 target_qids 逐题只读采集，含相邻行抽屉快通道与 0/0 快速标缺，适合 B6 混表）。
// 副作用：仅写 cfg.outPath（逐账号增量落盘，支持中途续扫）；绝不修改飞书任何单元格、附件、状态或筛选器；finally 必关自身 TaskSpace。
const fs = await import("node:fs");
const path = await import("node:path");

const PROOF_FIELD_LONG_NAME = "AI证明材料（返修时可提供对应数据原始资料截图）";
const PROOF_FIELD_NAMES = [PROOF_FIELD_LONG_NAME, "AI证明材料"];
const PASS_FIELD_NAMES = ["1226题目通过状态", "1226题目状态", "1226质检结果", "题目通过状态", "1226一次质检结果", "是否通过质检", "1219质检状态", "质检状态", "题目状态", "审核结果"];
const NO_PERMISSION_PATTERNS = ["没有权限访问", "暂无权限", "无权限访问", "申请权限", "没有查看权限"];

const DEFAULT_CFG = "/Users/jack/Documents/codes/lvgou/ai-distill/projects/豆包高经济价值/返修数据/submission-kit/.active_scan.json";
const cfgPath = process.env.FEISHU_SCAN_CONFIG || DEFAULT_CFG;
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const outPath = path.resolve(cfg.outPath);
let results = (cfg.resume && fs.existsSync(outPath))
  ? JSON.parse(fs.readFileSync(outPath, "utf8"))
  : [];

const saveOut = () => {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(results, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, outPath);
};

const doneKey = (acc, tblId = "") => `${acc.profile_id || cfg.profile_id || ""}:${tblId || acc.table_id || cfg.table_id || ""}:${acc.real || acc.login}:${acc.login || acc.real}:${acc.title || "豆包账号"}`;
const completedKeys = new Set(results.filter(r => !cfg.retryErrors || (!r.err && r.sw?.ok)).map(r => doneKey(r)));

const task = await createTaskSpace(cfg.spaceName || "roster-scan", { profileId: cfg.profile_id });
const page = task.page("p1");

try {
  async function openAvatarMenuAndRead() {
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
    const already = await readPopIdentity();
    if (already) return already;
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

  async function ensureAccount(targetUrl, targetName, targetTitle = "豆包账号") {
    await page.goto(targetUrl);
    await sleep(4200);
    let cur = await openAvatarMenuAndRead();
    if (cur.name === targetName && (!targetTitle || cur.title === targetTitle)) {
      await page.keyboard.press("Escape"); // safe: outside drawer
      await sleep(250);
      return { ok: true, verified: cur.name, verified_title: cur.title, picked: `${cur.name}|${cur.title || "already"}` };
    }
    let clicked = null;
    for (let swTry = 0; swTry < 3; swTry++) {
      if (swTry > 0) {
        await page.keyboard.press("Escape"); // safe: outside drawer
        await sleep(450);
        await openAvatarMenuAndRead();
      }
      const sw = await page.evaluate(() => {
        const els = [...document.querySelectorAll("*")].filter(el => el.childElementCount === 0 && (el.textContent || "").trim() === "切换账号" && el.getBoundingClientRect().width > 0);
        if (!els.length) return null;
        const r = els[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!sw) {
        if (swTry < 2) continue;
        return { ok: false, err: "Switch menu item missing" };
      }
      await page.mouse.move(sw.x, sw.y);
      let listReady = false;
      for (let wi = 0; wi < 14; wi++) {
        await sleep(400);
        if (await page.evaluate(() => document.querySelectorAll("._pp-tenant-list-wrapper ._pp-select-item").length > 0)) {
          listReady = true;
          break;
        }
        if (wi === 3 || wi === 6 || wi === 10) {
          await page.mouse.move(sw.x - 16, sw.y + (wi % 2 === 0 ? 2 : -2));
          await sleep(140);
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
        clicked = { ok: false, err: "empty items timeout" };
        if (swTry < 2) continue;
        break;
      }
      clicked = await page.evaluate(({ tName, tTitle }) => {
        const wrap = document.querySelector("._pp-tenant-list-wrapper");
        if (!wrap) return { ok: false, err: "no wrap" };
        const items = [...wrap.querySelectorAll("._pp-select-item")];
        const el0 = items[0];
        if (!el0) return { ok: false, err: "empty items" };
        const key = Object.keys(el0).find(k => k.startsWith("__reactFiber$") || k.startsWith("__reactProps$"));
        let node = el0[key], optList = null;
        for (let d = 0; d < 10 && node; d++) {
          if (node.memoizedProps && Array.isArray(node.memoizedProps.optionList)) { optList = node.memoizedProps.optionList; break; }
          node = node.return;
        }
        if (!optList) return { ok: false, err: "optionList missing" };
        const flat = [];
        for (const g of optList) for (const o of (g.options || [])) flat.push(o);
        const isUsable = o => o && (o.status === undefined || o.status === 0);
        // 严格精确匹配 name + title + status===0，严禁降级到同名其他租户
        const idx = flat.findIndex(o => o.name === tName && o.title === tTitle && isUsable(o));
        if (idx < 0 || !items[idx]) {
          const sameName = flat.filter(o => o.name === tName).map(o => ({ name: o.name, title: o.title, status: o.status }));
          return { ok: false, err: sameName.length ? "tenant_or_status_mismatch" : "account not found", tName, tTitle, sameName };
        }
        items[idx].click();
        return { ok: true, picked: `${flat[idx].name}|${flat[idx].title}` };
      }, { tName: targetName, tTitle: targetTitle });
      if (clicked.ok) break;
      if (clicked.err === "account not found" || clicked.err === "tenant_or_status_mismatch") break;
    }
    if (!clicked || !clicked.ok) {
      await page.keyboard.press("Escape"); // safe: outside drawer
      return { ok: false, err: clicked?.err || "switch failed", detail: clicked };
    }
    await sleep(4800);
    await page.goto(targetUrl);
    await sleep(4200);
    cur = await openAvatarMenuAndRead();
    await page.keyboard.press("Escape"); // safe: outside drawer
    await sleep(250);
    if (cur.name !== targetName || (targetTitle && cur.title !== targetTitle)) {
      return { ok: false, err: `verify mismatch: got ${cur.name}|${cur.title}, want ${targetName}|${targetTitle}`, picked: clicked.picked };
    }
    return { ok: true, verified: cur.name, verified_title: cur.title, picked: clicked.picked };
  }

  async function detectNoPermission() {
    return page.evaluate((patterns) => {
      const txt = (document.body.innerText || "").slice(0, 2000);
      const hit = patterns.find(p => txt.includes(p));
      return hit || "";
    }, NO_PERMISSION_PATTERNS);
  }

  async function readSidebarActiveTable() {
    return page.evaluate(() => {
      const active = [...document.querySelectorAll("[class*=sidebar] [class*=active], [class*=table-list] [class*=active], [aria-selected=true]")]
        .map(el => (el.innerText || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      return active[0] || "";
    });
  }

  async function expandDrawerAttachments() {
    return page.evaluate((proofNames) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return 0;
      let clicked = 0;
      for (const row of d.querySelectorAll(".base_record_card_field_editor_wrapper")) {
        const name = (row.querySelector(".bitable-card-field-label__name")?.innerText || "").trim();
        if (!["输入附件", "标准答案-附件", ...proofNames].includes(name)) continue;
        const btn = [...row.querySelectorAll("button, a, span, div")].find(el => {
          const t = (el.innerText || "").trim();
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && el.childElementCount <= 2 && /^(展开|更多|查看全部|\+\d+)$/.test(t);
        });
        if (btn) { btn.click(); clicked++; }
      }
      return clicked;
    }, PROOF_FIELD_NAMES);
  }

  async function readDrawerDoneOptions() {
    const info = await page.evaluate(() => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return null;
      const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目是否完成");
      if (!row) return null;
      row.scrollIntoView({ block: "center" });
      const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
      const lb = row.querySelector(".bitable-card-field-label__name");
      if (!ed || !lb) return null;
      const er = ed.getBoundingClientRect();
      const lr = lb.getBoundingClientRect();
      return { tx: Math.round(er.right - Math.min(24, er.width / 4)), ty: Math.round(er.top + er.height / 2), lx: Math.round(lr.left + lr.width / 2), ly: Math.round(lr.top + lr.height / 2) };
    });
    if (!info) return [];
    await page.mouse.click(info.tx, info.ty);
    await sleep(300);
    const opts = await page.evaluate(() => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      const row = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")].find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目是否完成");
      return [...(row?.querySelectorAll(".b-select-option") || [])].map(o => (o.innerText || "").trim()).filter(Boolean);
    });
    await page.mouse.click(info.lx, info.ly);
    await sleep(200);
    return opts;
  }

  async function readDrawerRow() {
    const expanded = await expandDrawerAttachments();
    if (expanded > 0) await sleep(220);
    return page.evaluate(({ proofNames, passNames }) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return null;
      const getText = (row) => (row?.querySelector(".zone-container")?.innerText || row?.querySelector("input")?.value || "").trim();
      const getSelect = (row, name) => {
        if (!row) return "";
        const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
        const val = ((ed ? ed.innerText : row.innerText.replace(name, "")) || "").trim().split("\n")[0].trim();
        return val === "请选择选项" ? "" : val;
      };
      const rows = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")];
      const byName = name => rows.find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === name);
      const fieldNames = rows.map(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim()).filter(Boolean);

      const qRow = byName("题目ID");
      const fromRow = qRow ? (qRow.querySelector("input")?.value || qRow.innerText || "").replace("题目ID", "").trim() : "";
      let qid = /^(A|B|C)GJ\d+xpert\d+$/.test(fromRow) ? fromRow : "";
      if (!qid) {
        const m = (d.innerText || "").slice(0, 220).match(/\b(?:A|B|C)GJ\d+xpert\d+\b/);
        qid = m ? m[0] : fromRow;
      }
      const title = getText(byName("任务名称")).replace(/\s+/g, " ").trim();
      const done = getSelect(byName("题目是否完成"), "题目是否完成");
      const passField = passNames.find(n => !!byName(n));
      const passStatus = passField ? getSelect(byName(passField), passField) : "";
      const acctRow = byName("飞书账号");
      const feishuAcct = acctRow ? getSelect(acctRow, "飞书账号") : "";
      const protectedFields = {
        "二级行业": getSelect(byName("二级行业"), "二级行业"),
        "L1职业簇": getSelect(byName("L1职业簇"), "L1职业簇"),
        "L2职业": getSelect(byName("L2职业"), "L2职业"),
      };
      const matchedProof = proofNames.filter(n => fieldNames.includes(n));
      const proofFieldName = matchedProof.length === 1 ? matchedProof[0] : "";
      const proofRow = proofFieldName ? byName(proofFieldName) : null;
      const existingProofFiles = proofRow
        ? [...proofRow.querySelectorAll(".attach-item-title")].map(e => (e.getAttribute("title") || e.innerText || "").trim()).filter(Boolean)
        : [];
      const refRow = byName("标准答案-附件");
      const existingRefCount = refRow ? refRow.querySelectorAll(".attach-item-title").length : 0;
      const inRow = byName("输入附件");
      const existingInputFiles = inRow
        ? [...inRow.querySelectorAll(".attach-item-title")].map(e => (e.getAttribute("title") || e.innerText || "").trim()).filter(Boolean)
        : [];
      const recordId = d.getAttribute("data-record-id") || d.querySelector("[data-record-id]")?.getAttribute("data-record-id") || "";
      return {
        qid,
        recordId,
        title,
        done,
        passStatus,
        passField: passField || "",
        feishuAcct,
        protectedFields,
        fieldNames,
        proofFieldName,
        proofColumnAmbiguous: matchedProof.length > 1 ? matchedProof : null,
        existingProofFiles,
        existingInputFiles,
        existingRefCount,
        found: true,
      };
    }, { proofNames: PROOF_FIELD_NAMES, passNames: PASS_FIELD_NAMES });
  }

  async function closeDrawerSafely() {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await page.evaluate(() => !!document.querySelector(".ud__drawer__content__wrapper")))) return;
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
      await sleep(450);
    }
    if (await page.evaluate(() => !!document.querySelector(".ud__drawer__content__wrapper"))) {
      await page.reload();
      await sleep(4000);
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

  async function clickHeaderNav(direction, prevQid = "") {
    const info = await page.evaluate((dir) => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return { ok: false };
      const dr = d.getBoundingClientRect();
      const btns = [...d.querySelectorAll("button")].filter(b => {
        const r = b.getBoundingClientRect();
        return (r.top - dr.top) < 80 && (r.left - dr.left) < 160 && r.width >= 18 && r.width <= 40;
      }).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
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
        const snap = await readDrawerRow();
        if (snap && snap.qid && snap.qid !== prevQid) return true;
      }
      return true;
    }
    await sleep(500);
    return true;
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

  async function searchJumpReadRow(targetQid) {
    const cur = await readDrawerRow();
    if (cur && cur.qid === targetQid) return cur;
    if (cur && cur.qid) {
      const a = parseQidParts(cur.qid);
      const b = parseQidParts(targetQid);
      if (a && b && a.prefix === b.prefix) {
        const delta = b.num - a.num;
        if (Math.abs(delta) >= 1 && Math.abs(delta) <= 5) {
          const dir = delta > 0 ? "next" : "prev";
          const maxSteps = Math.min(7, Math.abs(delta) + 2);
          let probe = cur;
          for (let st = 0; st < maxSteps; st++) {
            if (!(await clickHeaderNav(dir, probe.qid))) break;
            const nxt = await readDrawerRow();
            if (!nxt || !nxt.qid || nxt.qid === probe.qid) break;
            probe = nxt;
            if (probe.qid === targetQid) return probe;
          }
        }
      }
    }
    await closeDrawerSafely();
    const g = await largestCanvasRect();
    if (!g) return { qid: targetQid, found: false, err: "NO_CANVAS" };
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
    if (!inpReady) return { qid: targetQid, found: false, err: "FIND_INPUT_MISSING" };
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(targetQid);
    await sleep(180);
    await page.keyboard.press("Enter");
    const tFind = Date.now();
    let zeroStreak = 0;
    for (let wi = 0; wi < 45; wi++) {
      await sleep(150);
      const cntText = await page.evaluate(() => [...document.querySelectorAll("[class*=findpanel]")].map(e => (e.innerText || "").replace(/\n/g, " ").trim()).filter(Boolean).join(" | "));
      if (/\b[1-9]\d*\s*\/\s*[1-9]\d*\b/.test(cntText)) break;
      if (cntText.includes("0 / 0") && Date.now() - tFind >= 3800) {
        zeroStreak++;
        if (zeroStreak >= 6) {
          await page.keyboard.press("Escape"); // safe: outside drawer
          return { qid: targetQid, title: "", done: "", passStatus: "", feishuAcct: "", found: false };
        }
      } else {
        zeroStreak = 0;
      }
    }
    await page.keyboard.press("Enter");
    let hit = { found: false };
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
    if (!hit.found) {
      await page.keyboard.press("Escape"); // safe: outside drawer
      return { qid: targetQid, title: "", done: "", passStatus: "", feishuAcct: "", found: false, err: hit.reason || "NO_BLUE_BAND" };
    }
    await page.keyboard.press("Escape"); // safe: outside drawer
    await sleep(220);
    await page.mouse.click(hit.cx, hit.cy, { button: "right" });
    let hasDetail = false;
    for (let wi = 0; wi < 12; wi++) {
      await sleep(120);
      hasDetail = await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0));
      if (hasDetail) break;
    }
    if (!hasDetail) return { qid: targetQid, found: false, err: "NO_DETAIL_MENU" };
    await page.click('text="查看详情"');
    let snap = null;
    for (let wi = 0; wi < 15; wi++) {
      await sleep(150);
      snap = await readDrawerRow();
      if (snap && snap.qid) break;
    }
    await waitDrawerFieldsReady();
    snap = await readDrawerRow();
    if (snap && snap.qid !== targetQid) {
      for (const dir of ["next", "prev"]) {
        for (let st = 0; st < 3 && snap && snap.qid !== targetQid; st++) {
          if (!(await clickHeaderNav(dir, snap.qid))) break;
          await waitDrawerFieldsReady();
          snap = await readDrawerRow();
        }
        if (snap && snap.qid === targetQid) break;
      }
    }
    if (!snap || snap.qid !== targetQid) {
      return { qid: targetQid, found: false, err: `WRONG_QID:${snap?.qid || ""}` };
    }
    return snap;
  }

  const maxDrawerRows = Number(cfg.maxDrawerRows || 100);
  const inspectedSchemaTables = new Set();

  for (const acc of (cfg.accounts || [])) {
    const loginName = acc.login || acc.real;
    const loginTitle = acc.title || "豆包账号";
    const tables = Array.isArray(acc.tables) && acc.tables.length > 0
      ? acc.tables
      : [{ table_id: cfg.table_id || "", target_url: cfg.target_url, locate_mode: cfg.locate_mode || "drawer_scan", target_qids: acc.target_qids || [] }];
    const pendingTables = tables.filter(t => !cfg.resume || !completedKeys.has(doneKey(acc, t.table_id)));
    if (!pendingTables.length) {
      console.log(`[SKIP] ${acc.real || loginName}`);
      continue;
    }

    let sw = null;
    for (let ti = 0; ti < pendingTables.length; ti++) {
      const tbl = pendingTables[ti];
      const tableId = tbl.table_id || cfg.table_id || "";
      const targetUrl = tbl.target_url || cfg.target_url;
      const locateMode = tbl.locate_mode || cfg.locate_mode || "drawer_scan";
      const key = doneKey(acc, tableId);
      console.log(`[SCAN] ${acc.real || loginName} -> ${loginName}(${loginTitle}) table=${tableId} mode=${locateMode}`);
      if (ti === 0) {
        sw = await ensureAccount(targetUrl, loginName, loginTitle);
      } else if (sw?.ok) {
        await page.goto(targetUrl);
        await sleep(3800);
        const checkId = await openAvatarMenuAndRead();
        await page.keyboard.press("Escape");
        await sleep(200);
        if (checkId.name !== loginName || (loginTitle && checkId.title !== loginTitle)) {
          sw = { ok: false, err: `session drift: got ${checkId.name}|${checkId.title}, want ${loginName}|${loginTitle}` };
        }
      }
      const entry = {
        profile_id: cfg.profile_id || "",
        table_id: tableId,
        real: acc.real || loginName,
        login: loginName,
        title: loginTitle,
        sw,
        access_status: "OK",
        sidebar_table: "",
        done_options: [],
        rows: [],
      };
      if (!sw?.ok) {
        entry.access_status = "SWITCH_FAILED";
        entry.err = sw?.err || "SWITCH_FAILED";
      } else {
        const noPerm = await detectNoPermission();
        if (noPerm) {
          entry.access_status = "NO_PERMISSION";
          entry.err = `NO_PERMISSION:${noPerm}`;
        } else {
          entry.sidebar_table = await readSidebarActiveTable();
          if (locateMode === "search_jump") {
            for (const qid of (tbl.target_qids || acc.target_qids || [])) {
              entry.rows.push(await searchJumpReadRow(qid));
            }
            if (!entry.rows.some(r => r.found)) {
              entry.access_status = "EMPTY_TABLE";
              entry.err = "NO_ROWS";
            }
          } else {
            const g = await largestCanvasRect();
            let opened = false;
            if (g) {
              for (const dy of [48, 92, 118]) {
                await page.mouse.click(g.x + 400, g.y + 500);
                await sleep(220);
                await page.mouse.click(g.x + 220, g.y + dy, { button: "right" });
                for (let wi = 0; wi < 10; wi++) {
                  await sleep(120);
                  if (await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0))) {
                    await page.click('text="查看详情"');
                    for (let di = 0; di < 12; di++) {
                      await sleep(150);
                      if (await readDrawerRow()) { opened = true; break; }
                    }
                    break;
                  }
                }
                if (opened) break;
              }
            }
            if (!opened) {
              const noPerm2 = await detectNoPermission();
              if (noPerm2) {
                entry.access_status = "NO_PERMISSION";
                entry.err = `NO_PERMISSION:${noPerm2}`;
              } else {
                entry.access_status = "EMPTY_TABLE";
                entry.err = "NO_ROWS";
              }
            } else {
              for (let i = 0; i < 30; i++) {
                const b = (await readDrawerRow())?.qid;
                if (!(await clickHeaderNav("prev", b))) break;
                if ((await readDrawerRow())?.qid === b) break;
              }
              if (cfg.inspectSchema && !inspectedSchemaTables.has(tableId)) {
                entry.done_options = await readDrawerDoneOptions();
                inspectedSchemaTables.add(tableId);
              }
              const seen = new Set();
              let truncated = false;
              for (let i = 0; i < maxDrawerRows; i++) {
                const row = await readDrawerRow();
                if (!row || !row.qid || seen.has(row.qid)) break;
                seen.add(row.qid);
                entry.rows.push(row);
                const moved = await clickHeaderNav("next", row.qid);
                if (!moved) break;
                if (i === maxDrawerRows - 1) truncated = true;
              }
              if (truncated) {
                entry.access_status = "TRUNCATED";
                entry.err = `DRAWER_SCAN_TRUNCATED:${maxDrawerRows}`;
              }
            }
          }
        }
      }
      const existingIdx = results.findIndex(r => doneKey(r) === key);
      if (existingIdx >= 0) results[existingIdx] = entry;
      else results.push(entry);
      saveOut();
      console.log(`[DONE] ${entry.real}|${tableId}: access=${entry.access_status} rows=${entry.rows.length} found=${entry.rows.filter(r => r.found !== false).length} err=${entry.err || ""}`);
    }
  }
  // 退出时始终清理当前 TaskSpace，绝不遗留僵尸标签页
} finally {
  await task.finish({ keep: [] });
}
