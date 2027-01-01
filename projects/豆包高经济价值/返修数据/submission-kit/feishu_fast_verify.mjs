// 严格只读的飞书多维表跨期通用「3 字段」极速浏览器终验引擎（供 ego-browser nodejs 运行）。
// 职责：读取 FEISHU_FAST_VERIFY_CONFIG 或默认 submission-kit/.active_fast_verify.json，
//       统一支持「混表免切号连扫（shared_tables，qid 升序 + FAST-NAV 相邻行快通道）」与
//       「按人隔离表切一次扫多表（isolated_accounts，drawer_scan）」，
//       仅采集 { qid, feishuAcct, title, done } 核心核验字段，增量落盘支持断点续扫。
// 硬红线：零写入、零删除、不改筛选器或排序、抽屉内禁按 Escape、绝不关闭用户 (user) 标签页、finally 必关自身 TaskSpace。
const fs = await import("node:fs");
const path = await import("node:path");

const DEFAULT_CFG = "/Users/jack/Documents/codes/lvgou/ai-distill/projects/豆包高经济价值/返修数据/submission-kit/.active_fast_verify.json";
const cfgPath = process.env.FEISHU_FAST_VERIFY_CONFIG || DEFAULT_CFG;
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!cfg.profile_id || !cfg.outPath) {
  throw new Error("Config requires profile_id and outPath");
}
const outPath = path.resolve(cfg.outPath);
const resume = cfg.resume !== false;
const results = (resume && fs.existsSync(outPath))
  ? JSON.parse(fs.readFileSync(outPath, "utf8"))
  : { shared: {}, isolated: {} };
if (!results.shared) results.shared = {};
if (!results.isolated) results.isolated = {};

const save = () => {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2) + "\n", "utf8");
};

const spaceName = cfg.spaceName || `fast-verify-${String(cfg.profile_id).replace(/\s+/g, "-").toLowerCase()}`;
const task = await createTaskSpace(spaceName, { profileId: cfg.profile_id });
const page = task.page("p1");

async function readPopName() {
  return page.evaluate(() => {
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
}

async function openAvatar() {
  const already = await readPopName();
  if (already) return already;
  for (let i = 0; i < 10; i++) {
    const box = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll("._pp-header-avatar, ._pp-header-avatar-box, img")].filter(el => {
        const r = el.getBoundingClientRect();
        return r.x > window.innerWidth - 120 && r.y < 70 && r.width >= 20 && r.height >= 20;
      });
      imgs.sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x);
      if (!imgs.length) return null;
      const r = imgs[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!box) { await sleep(700); continue; }
    await page.mouse.click(box.x, box.y);
    for (let wi = 0; wi < 8; wi++) {
      await sleep(220);
      const nm = await readPopName();
      if (nm) return nm;
    }
    await page.keyboard.press("Escape"); // safe: outside drawer
    await sleep(350);
  }
  return { name: "", title: "" };
}

async function switchTo(targetName, targetTitle, url) {
  await page.goto(url);
  await sleep(4500);
  let cur = await openAvatar();
  let curName = typeof cur === "string" ? cur : cur.name;
  let curTitle = typeof cur === "string" ? "" : cur.title;
  if (curName === targetName && (!targetTitle || !curTitle || curTitle === targetTitle)) {
    await page.keyboard.press("Escape"); await sleep(200); return curName;
  }
  let clicked = null;
  for (let swTry = 0; swTry < 3; swTry++) {
    if (swTry > 0) { await page.keyboard.press("Escape"); await sleep(400); await openAvatar(); }
    const sw = await page.evaluate(() => {
      const els = [...document.querySelectorAll("*")].filter(el => el.childElementCount === 0 && (el.textContent || "").trim() === "切换账号" && el.getBoundingClientRect().width > 0);
      if (!els.length) return null;
      const r = els[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!sw) continue;
    await page.mouse.move(sw.x, sw.y);
    let ready = false;
    for (let wi = 0; wi < 14; wi++) {
      await sleep(350);
      if (await page.evaluate(() => document.querySelectorAll("._pp-tenant-list-wrapper ._pp-select-item").length > 0)) { ready = true; break; }
      if (wi === 4 || wi === 8) { await page.mouse.move(sw.x - 10, sw.y); await sleep(150); await page.mouse.move(sw.x, sw.y); }
      if (wi === 6) {
        // Only dispatch synthetic hover events; NEVER click "切换账号" (click may collapse menu)
        await page.evaluate(() => {
          const el = [...document.querySelectorAll("*")].find(e => e.childElementCount === 0 && (e.textContent || "").trim() === "切换账号" && e.getBoundingClientRect().width > 0);
          if (el) {
            el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
            el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          }
        });
      }
    }
    if (!ready) { clicked = { err: "empty items timeout" }; continue; }
    clicked = await page.evaluate(({ tName, tTitle }) => {
      const wrap = document.querySelector("._pp-tenant-list-wrapper");
      const items = [...wrap.querySelectorAll("._pp-select-item")];
      const el0 = items[0];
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
      const idx = flat.findIndex(o => o.name === tName && o.title === tTitle && isUsable(o));
      if (idx < 0 || !items[idx]) return { err: "exact tenant not found", tName, tTitle, listCount: flat.length };
      items[idx].click();
      return { ok: true, idx, name: flat[idx].name, title: flat[idx].title };
    }, { tName: targetName, tTitle: targetTitle || "" });
    if (clicked.ok) break;
    if (clicked.err === "exact tenant not found") break;
  }
  if (!clicked?.ok) throw new Error(`Switch failed ${targetName}: ${JSON.stringify(clicked)}`);
  await sleep(4200);
  await page.goto(url);
  await sleep(3800);
  cur = await openAvatar();
  curName = typeof cur === "string" ? cur : cur.name;
  curTitle = typeof cur === "string" ? "" : cur.title;
  await page.keyboard.press("Escape"); // safe: outside drawer
  await sleep(200);
  if (curName !== targetName || (targetTitle && curTitle && curTitle !== targetTitle)) {
    throw new Error(`Verify mismatch: got=${curName}|${curTitle} want=${targetName}|${targetTitle}`);
  }
  return curName;
}

async function waitDrawerReady() {
  const t0 = Date.now();
  for (let i = 0; i < 14; i++) {
    const ok = await page.evaluate(() => {
      const d = document.querySelector(".ud__drawer__content__wrapper");
      if (!d) return false;
      const rows = [...d.querySelectorAll(".base_record_card_field_editor_wrapper")];
      const dRow = rows.find(r => (r.querySelector(".bitable-card-field-label__name")?.innerText || "").trim() === "题目是否完成");
      const ed = dRow?.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
      const doneVal = dRow ? (((ed ? ed.innerText : dRow.innerText.replace("题目是否完成", "")) || "").trim().split("\n")[0].trim()) : "";
      return rows.length >= 4 && doneVal !== "";
    });
    if (ok || Date.now() - t0 >= 1200) return;
    await sleep(120);
  }
}

async function readBrief() {
  return page.evaluate(() => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    if (!d) return null;
    const out = { qid: "", feishuAcct: "", title: "", done: "" };
    for (const row of d.querySelectorAll(".base_record_card_field_editor_wrapper")) {
      const name = (row.querySelector(".bitable-card-field-label__name")?.innerText || "").trim();
      if (name === "题目ID") out.qid = (row.querySelector("input")?.value || row.innerText || "").replace("题目ID", "").trim();
      else if (name === "飞书账号") out.feishuAcct = row.innerText.replace("飞书账号", "").replace(/\s+/g, " ").trim();
      else if (name === "任务名称") out.title = (row.querySelector(".zone-container")?.innerText || "").replace(/\u200b/g, "").trim();
      else if (name === "题目是否完成") {
        const ed = row.querySelector(".bitable-card-edit-cell-editor-SingleSelect");
        out.done = ((ed ? ed.innerText : row.innerText.replace(name, "")) || "").trim().split("\n")[0].trim();
      }
    }
    if (!out.qid) {
      const m = (d.innerText || "").slice(0, 200).match(/\b(?:A|B|C)GJ\d+xpert\d+\b/);
      if (m) out.qid = m[0];
    }
    return out;
  });
}

async function clickHeaderNav(dir, prevQid) {
  const info = await page.evaluate((direction) => {
    const d = document.querySelector(".ud__drawer__content__wrapper");
    if (!d) return { ok: false };
    const dr = d.getBoundingClientRect();
    const btns = [...d.querySelectorAll("button")].filter(b => {
      const r = b.getBoundingClientRect();
      return (r.top - dr.top) < 80 && (r.left - dr.left) < 160 && r.width >= 18 && r.width <= 40;
    }).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
    const t = direction === "next" ? btns[btns.length - 1] : btns[0];
    if (!t || t.disabled) return { ok: false };
    const r = t.getBoundingClientRect();
    return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, dir);
  if (!info.ok) return false;
  await page.mouse.click(info.x, info.y);
  for (let i = 0; i < 8; i++) {
    await sleep(120);
    const s = await readBrief();
    if (s && s.qid && s.qid !== prevQid) return true;
  }
  return false;
}

async function closeDrawerSafely() {
  for (let a = 0; a < 2; a++) {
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
    await sleep(400);
  }
}

function parseQid(q) {
  const m = String(q || "").match(/^(.*?)(\d+)$/);
  return m ? { prefix: m[1], num: Number(m[2]) } : null;
}

async function searchJumpRead(targetQid) {
  const cur = await readBrief();
  if (cur && cur.qid === targetQid) { await waitDrawerReady(); return readBrief(); }
  if (cur && cur.qid) {
    const a = parseQid(cur.qid), b = parseQid(targetQid);
    if (a && b && a.prefix === b.prefix && Math.abs(b.num - a.num) >= 1 && Math.abs(b.num - a.num) <= 10) {
      const dir = b.num > a.num ? "next" : "prev";
      let probe = cur.qid;
      for (let st = 0; st < Math.abs(b.num - a.num) + 3; st++) {
        if (!(await clickHeaderNav(dir, probe))) break;
        await waitDrawerReady();
        const s = await readBrief();
        if (!s || !s.qid || s.qid === probe) break;
        probe = s.qid;
        if (probe === targetQid) return s;
      }
    }
  }
  await closeDrawerSafely();
  const g = await page.evaluate(() => {
    const cvs = [...document.querySelectorAll("canvas")].map(c => { const r = c.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; });
    return cvs.sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.mouse.click(g.x + 300, g.y + 300);
    await sleep(200);
    await page.keyboard.down("Meta"); await page.keyboard.press("f"); await page.keyboard.up("Meta");
    let ready = false;
    for (let wi = 0; wi < 20; wi++) {
      await sleep(100);
      ready = await page.evaluate(() => {
        const inp = document.querySelector(".bitable-findpanel__find-input");
        if (inp) { inp.focus(); inp.select(); return true; }
        return false;
      });
      if (ready) break;
    }
    if (!ready) return null;
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(targetQid);
    await sleep(180);
    await page.keyboard.press("Enter");
    const tFind = Date.now();
    let zeroStreak = 0, notFound = false;
    for (let wi = 0; wi < 45; wi++) {
      await sleep(140);
      const cnt = await page.evaluate(() => [...document.querySelectorAll("[class*=findpanel]")].map(e => (e.innerText || "").replace(/\n/g, " ").trim()).filter(Boolean).join(" | "));
      if (/\b[1-9]\d*\s*\/\s*[1-9]\d*\b/.test(cnt)) break;
      if (cnt.includes("0 / 0") && Date.now() - tFind >= 3800) {
        if (++zeroStreak >= 6) { notFound = true; break; }
      } else zeroStreak = 0;
    }
    if (!notFound) break;
    await page.keyboard.press("Escape"); // safe: outside drawer
    if (attempt === 1) { await sleep(4000); continue; }
    return null;
  }
  await page.keyboard.press("Enter");
  let hit = null;
  for (let bi = 0; bi < 15; bi++) {
    await sleep(160);
    hit = await page.evaluate(() => {
      const cnt = [...document.querySelectorAll("[class*=findpanel]")].map(e => (e.innerText || "").replace(/\n/g, " ").trim()).filter(Boolean).join(" | ");
      if (cnt.includes("0 / 0")) return null;
      const cvs = [...document.querySelectorAll("canvas")].sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
      const r = cvs.getBoundingClientRect();
      const ctx = cvs.getContext("2d");
      const dpr = cvs.width / r.width;
      const scanW = Math.min(cvs.width, Math.round(500 * dpr));
      const data = ctx.getImageData(0, 0, scanW, cvs.height).data;
      const rc = new Int32Array(cvs.height), mn = new Int32Array(cvs.height).fill(scanW), mx = new Int32Array(cvs.height).fill(-1);
      for (let y = Math.round(40 * dpr); y < cvs.height - Math.round(20 * dpr); y++) {
        for (let x = Math.round(40 * dpr); x < scanW; x++) {
          const i = (y * scanW + x) * 4;
          if (data[i + 2] > 180 && (data[i + 2] - data[i]) > 18) { rc[y]++; if (x < mn[y]) mn[y] = x; if (x > mx[y]) mx[y] = x; }
        }
      }
      const bands = [];
      for (let y = 0; y < cvs.height; y++) {
        if (rc[y] >= Math.round(120 * dpr)) {
          const yy = Math.round(y / dpr), lx = Math.round(mn[y] / dpr), rx = Math.round(mx[y] / dpr);
          if (!bands.length || yy - bands[bands.length - 1].end > 5) bands.push({ start: yy, end: yy, minX: lx, maxX: rx, count: 1 });
          else { const b = bands[bands.length - 1]; b.end = yy; b.minX = Math.min(b.minX, lx); b.maxX = Math.max(b.maxX, rx); b.count++; }
        }
      }
      const best = bands.sort((a, b) => b.count - a.count)[0];
      return best ? { cx: Math.round(r.x + (best.minX + best.maxX) / 2), cy: Math.round(r.y + (best.start + best.end) / 2) } : null;
    });
    if (hit) break;
  }
  if (!hit) return null;
  await page.keyboard.press("Escape"); // close findbar (outside drawer)
  await sleep(180);
  await page.mouse.click(hit.cx, hit.cy, { button: "right" });
  for (let wi = 0; wi < 12; wi++) {
    await sleep(110);
    if (await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0))) {
      await page.click('text="查看详情"');
      break;
    }
  }
  for (let wi = 0; wi < 14; wi++) {
    await sleep(140);
    const s = await readBrief();
    if (s && s.qid) { await waitDrawerReady(); return readBrief(); }
  }
  return null;
}

async function scanIsolatedDrawer() {
  const g = await page.evaluate(() => {
    const cvs = [...document.querySelectorAll("canvas")].map(c => { const r = c.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; });
    return cvs.sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
  });
  let opened = false;
  for (const dy of [48, 92, 118]) {
    await page.mouse.click(g.x + 400, g.y + 500); await sleep(180);
    await page.mouse.click(g.x + 220, g.y + dy, { button: "right" }); await sleep(500);
    if (await page.evaluate(() => [...document.querySelectorAll("[role=menuitem], li, div")].some(el => (el.innerText || "").trim() === "查看详情" && el.getBoundingClientRect().width > 0))) {
      await page.click('text="查看详情"'); await sleep(800);
      if (await readBrief()) { opened = true; break; }
    }
  }
  if (!opened) return [];
  for (let i = 0; i < 20; i++) {
    const b = (await readBrief())?.qid;
    if (!b || !(await clickHeaderNav("prev", b))) break;
  }
  const rows = [];
  const seen = new Set();
  const maxRows = Number(cfg.maxDrawerRows || 100);
  let truncated = false;
  for (let i = 0; i < maxRows; i++) {
    await waitDrawerReady();
    const s = await readBrief();
    if (!s || !s.qid || seen.has(s.qid)) break;
    seen.add(s.qid);
    rows.push(s);
    if (!(await clickHeaderNav("next", s.qid))) break;
    if (i === maxRows - 1) truncated = true;
  }
  if (truncated) throw new Error(`DRAWER_SCAN_TRUNCATED (cap=${maxRows})`);
  return rows;
}

try {
  // 1) Shared mixed tables: open once, no per-person switching, sorted QIDs for FAST-NAV hits
  for (const tbl of (cfg.shared_tables || [])) {
    if (!results.shared[tbl.table_id]) results.shared[tbl.table_id] = {};
    const bucket = results.shared[tbl.table_id];
    const sortedQids = [...(tbl.target_qids || [])].sort((a, b) => String(a).localeCompare(String(b)));
    const todo = sortedQids.filter(q => !resume || !bucket[q] || bucket[q].missing);
    if (!todo.length) { console.log(`[SKIP] shared:${tbl.table_id}`); continue; }
    await page.goto(tbl.target_url);
    await sleep(5500);
    for (const q of todo) {
      const s = await searchJumpRead(q);
      if (s && s.qid === q) {
        bucket[q] = s;
      } else {
        bucket[q] = { qid: q, missing: true, got: s?.qid || "" };
        console.log(`[MISS] ${tbl.table_id}:${q} got=${s?.qid || ""}`);
      }
      save();
    }
    console.log(`[SHARED] ${tbl.table_id} scanned=${Object.keys(bucket).length}/${sortedQids.length}`);
  }

  // 2) Account-isolated tables: switch ONCE per account, visit all tables in sequence
  for (const acc of (cfg.isolated_accounts || [])) {
    const needTables = (acc.tables || []).filter(t => {
      const k = `${t.table_id}:${acc.real}`;
      return !resume || !results.isolated[k];
    });
    if (!needTables.length) { console.log(`[SKIP] isolated:${acc.real}`); continue; }
    let okSw = false, lastErr = null;
    for (let rTry = 0; rTry < 3; rTry++) {
      try {
        await switchTo(acc.login, acc.title || "豆包账号", needTables[0].target_url);
        okSw = true;
        break;
      } catch (e) {
        lastErr = e;
        console.log(`[RETRY-SW] ${acc.real} try=${rTry + 1} err=${e.message}`);
        if (String(e.message).includes("not found")) break;
        await sleep(2500);
      }
    }
    if (!okSw) throw lastErr;
    for (let ti = 0; ti < needTables.length; ti++) {
      const t = needTables[ti];
      if (ti > 0) {
        await page.goto(t.target_url);
        await sleep(3600);
      }
      const rows = await scanIsolatedDrawer();
      results.isolated[`${t.table_id}:${acc.real}`] = { table_id: t.table_id, real: acc.real, login: acc.login, rows };
      save();
      console.log(`[ISOLATED] ${t.table_id}:${acc.real} (${acc.login}) rows=${rows.length} dones=${JSON.stringify(rows.map(r => r.done))}`);
    }
  }
} finally {
  await task.finish({ keep: [] });
  console.log(`[DONE] ${spaceName} closed`);
}
