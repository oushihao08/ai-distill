/**
 * 由 ego.ts 经 ego-browser nodejs 传入 req。共用一个 jac 窗口，按会话分配和回收页签。
 * 一次调用最多点一次发送。接管、账号不符、附件歧义或结果未明均保留现场。
 */
const {parse} = await import('node:path');
const {mkdir,rmdir} = await import('node:fs/promises');
const {tmpdir} = await import('node:os');
const {setTimeout:delay} = await import('node:timers/promises');
const origin = 'https://gemini.google.com';
const title = 'AI Distill Gemini ';
const sharedName = title+'jac';
let space, page, stage='连接 Ego';
const click = selector=>page.click(selector);
const wait = (predicate,arg,timeout=20000)=>page.waitForFunction(predicate,arg,{timeout});
const selector = text=>page.waitForSelector(text,{state:'visible',timeout:25000});
const account = async()=>page.evaluate(()=>[...document.querySelectorAll('[aria-label^="Google Account:"]')]
  .some(e=>e.ariaLabel.replace(/\s+/g,' ').startsWith('Google Account: jac (')));
async function requireJac() {
  stage='请检查 jac 登录状态';
  if (new URL(await page.url()).origin!==origin || !(await account())) {
    await space.handOff();
    throw Error();
  }
}
// 多个 CLI / Worker 进程只在增删页签时互斥。网络等待和生成并行。
async function changeTabs(action) {
  const lock=tmpdir()+'/ai-distill-gemini-tabs.lock';
  const deadline=Date.now()+12000;
  for (;;) {
    try {
      await mkdir(lock,{mode:0o700});
      break;
    } catch (error) {
      if (error.code!=='EEXIST' || Date.now()>=deadline) throw error;
      await delay(100);
    }
  }
  try { return await action(); }
  finally { await rmdir(lock); }
}
async function releasePage() {
  const entry=(await listTaskSpaces()).find(s=>s.id===req.space);
  if (!entry || entry.ownership!=='agent' || !entry.name.startsWith(title)) return;
  const task=await useTaskSpace(entry.name);
  const tabs=await task.tabs();
  const tab=tabs.find(t=>t.label===req.page && t.openedBy==='agent');
  if (!tab || tab.url!==req.url) return;
  if (tabs.length===1) await task.finish({keep:[]});
  else await tab.page.close();
}
async function allocatePage() {
  const entry=(await listTaskSpaces()).find(s=>s.name===sharedName);
  if (!entry) {
    space=await createTaskSpace(sharedName);
    page=space.page('p1');
    return;
  }
  stage='共享窗口处于用户控制，请先核对';
  if (entry.ownership!=='agent') throw Error();
  space=await useTaskSpace(sharedName);
  stage='共享窗口已打开五页，请先回收完成页';
  if ((await space.tabs()).length>=5) throw Error();
  stage='分配独立页签';
  page=await space.newPage();
}
async function openPage() {
  const saved = req.session;
  const entry = saved && (await listTaskSpaces()).find(s=>s.id===saved.space);
  if (entry) {
    stage='原空间已交由用户控制或身份不符，请先人工确认';
    if (entry.ownership!=='agent' || !entry.name?.startsWith(title)) throw Error();
    space=await useTaskSpace(entry.name);
    page=space.page(saved.page);
    if (new URL(await page.url()).pathname!==new URL(saved.url).pathname) throw Error();
    await requireJac();
    return;
  }
  const management=req.op==='list'||req.op==='sync';
  stage='分配共享窗口页签';
  await changeTabs(allocatePage);
  const route=management?'/customize':'/app';
  stage='加载 Gemini';
  await page.goto(saved?.url??origin+'/u/1'+route,{waitUntil:'domcontentloaded',timeout:45000});
  await wait(()=>[...document.querySelectorAll('[aria-label^="Google Account:"]')].some(e=>!!e.ariaLabel));
  // 本机 jac 的 Google 帐号序号随登录顺序变化，只尝试已验证的两个入口。
  if (!(await account())) {
    const current=new URL(await page.url());
    const next=current.pathname.startsWith('/u/1/')?0:1;
    const path=saved?new URL(saved.url).pathname.replace(/^\/u\/\d+\//,'/'):route;
    await page.goto(origin+'/u/'+next+path,{waitUntil:'domcontentloaded'});
    await wait(()=>[...document.querySelectorAll('[aria-label^="Google Account:"]')].some(e=>!!e.ariaLabel));
  }
  await requireJac();
}
async function choose(selector,files) {
  const pending=page.waitForFileChooser({timeout:10000});
  const [chooser]=await Promise.all([pending,click(selector)]);
  await chooser.setFiles(files);
}
async function installed() {
  stage='读取已安装的 Skills';
  const tab='loc=role:tab[name="Skills"]';
  await selector(tab);
  await click(tab);
  await wait(()=>document.querySelector('customize-card button[data-card-id]') && document.body.innerText.includes('All ('));
  return page.evaluate(()=>[...document.querySelectorAll('customize-card')]
    .filter(card=>card.querySelector('button[aria-label="More options"]'))
    .map(card=>card.innerText.split('\n')[0].trim()));
}
async function sync(names) {
  const present=names.includes(req.name);
  stage='同名 Skill 已安装，需明确 replace 授权';
  if (present && !req.replace) throw Error();
  stage='打开 Skill 上传窗口';
  if (present) {
    await click('customize-card:has(button[aria-label^="'+req.name+',"]) button[aria-label="More options"]');
    await click('text="Replace skill"');
  } else {
    await click('loc=role:button[name="Create"]');
    await click('text="Upload"');
  }
  const files='loc=role:button[name="files"]';
  await selector(files);
  await requireJac();
  stage='预览 Skill 文件包';
  await choose(files,[req.zip]);
  const save='button[aria-label="Save skill"]';
  await selector(save);
  stage='上传后 Skill 名称不一致，未确认保存';
  const actual=await page.evaluate(()=>document.querySelector('input[placeholder^="Name your skill"]')?.value);
  if (actual!==req.name) throw Error();
  if (req.files) {
    stage='Skill 上传预览缺失文件或名称不一致，未确认保存';
    await wait(expected=>{
      const shown=[...document.querySelectorAll('button[aria-label^="Remove "]')]
        .map(e=>e.ariaLabel.slice('Remove '.length)).sort();
      return shown.length===expected.length && expected.every((n,i)=>shown[i]===n);
    },req.files);
  }
  await requireJac();
  stage='保存后核对已安装条目，需人工确认结果';
  await click(save);
  await wait(name=>!document.querySelector('[aria-label="Save skill"]') &&
    [...document.querySelectorAll('customize-card')].some(e=>e.innerText.split('\n')[0].trim()===name &&
    e.querySelector('button[aria-label="More options"]')),req.name);
  return {name:req.name,account:'jac',replaced:present,installed:true};
}
async function send() {
  stage='非空会话或存在未保存草稿';
  const box='loc=role:textbox[name="Enter a prompt for Gemini"]';
  await selector(box);
  const empty=()=>page.evaluate(()=>!document.querySelector('user-query,uploader-file-preview') &&
    document.querySelector('[contenteditable=true]')?.innerText.trim()==='');
  if (!(await empty())) throw Error();
  stage='选择 Task 4 Neon';
  const taskButton='loc=role:button[name="Task"]';
  const picker='button[aria-label^="Open mode picker"]';
  await click(taskButton);
  await wait(()=>[...document.querySelectorAll('button[aria-pressed=true]')].some(e=>e.innerText.trim()==='Task'));
  await click(picker);
  const neon='text="4 Neon"';
  await selector(neon);
  const selected=await page.evaluate(()=>[...document.querySelectorAll('[role=menuitemradio]')].some(e=>
    e.ariaChecked==='true' && e.innerText.split('\n').includes('4 Neon')));
  if (selected) await page.keyboard.press('Escape');
  else await click(neon);
  await selector('button[aria-label="Open mode picker, currently Neon"]');
  if (!(await empty())) throw Error();
  stage='选择指定原生 Skill';
  await click(box);
  await page.keyboard.type('@'+req.name);
  const choice='[role=menuitem][aria-label^="'+req.name+',"]';
  await selector(choice);
  await click(choice);
  await wait(name=>document.querySelector('[contenteditable=true]')?.innerText.includes(name) &&
    !document.querySelector('[role=menuitem]'),req.name);
  await requireJac();
  stage='上传并核对冻结附件';
  await click('button[aria-label="Upload and tools"]');
  await choose('loc=role:menuitem[name="Upload files. Documents, data, code files"]',req.files);
  const names=req.files.map(path=>parse(path).name).sort();
  await wait(expected=>{
    const files=[...document.querySelectorAll('uploader-file-preview')].map(e=>e.innerText.trim().split('\n').at(-1)).sort();
    return !document.querySelector('[aria-label="Loading attachment"]') &&
      files.length===expected.length && files.every((v,i)=>v===expected[i]);
  },names,60000);
  await click(box);
  await page.keyboard.insertText(' '+req.prompt);
  await requireJac();
  stage='发送前回读 Task、模型、Skill、交办及附件';
  const valid=await page.evaluate(({name,prompt,count})=>{
    const text=document.querySelector('[contenteditable=true]')?.innerText.replace(/\uFEFF/g,'').trim();
    // 编辑器会在段落边界增补换行，核对本次交办时只归一文本框中的换行差异。
    const editorText=s=>s.trim().replace(/[\r\n]+/g,'\n');
    return text?.startsWith(name) && editorText(text.slice(name.length))===editorText(prompt) &&
      !document.querySelector('user-query,[aria-label="Loading attachment"]') &&
      document.querySelectorAll('uploader-file-preview').length===count &&
      [...document.querySelectorAll('button[aria-pressed=true]')].some(e=>e.innerText.trim()==='Task') &&
      !!document.querySelector('button[aria-label="Open mode picker, currently Neon"]');
  },{name:req.name,prompt:req.prompt,count:names.length});
  if (!valid) throw Error();
  stage='发送结果待核，禁止自动重发';
  await click('button[aria-label="Send message"]');
  await wait(()=>/\/app\/[a-zA-Z0-9_-]+$/.test(location.pathname) && document.querySelectorAll('user-query').length===1,undefined,40000);
  const url=new URL(await page.url());
  if (url.origin!==origin) throw Error();
  return {url:origin+url.pathname,space:space.spaceId,page:page.label};
}

async function poll() {
  stage='原会话内容未就绪或会话身份不符';
  await selector('user-query');
  if (new URL(await page.url()).pathname.split('/').at(-1)!==new URL(req.session.url).pathname.split('/').at(-1)) throw Error();
  const state=await page.evaluate(()=>({
    turns:document.querySelectorAll('user-query').length,
    stopped:!!document.querySelector('[aria-label="Stop response"]'),
    complete:[...document.querySelectorAll('button')].some(e=>e.innerText.trim()==='Complete'),
    files:[...document.querySelectorAll('button[aria-label^="Download "]')].map(e=>e.ariaLabel.slice(9))
  }));
  if (state.turns!==1) throw Error();
  if (state.stopped || !state.complete) return 'running';
  stage='会话已完成但无唯一题包，请核对下载文件';
  const name=state.files.includes('result')?'result':state.files.length===1?state.files[0]:null;
  if (!name || !await page.evaluate(name=>[...document.querySelectorAll('[aria-label]')]
      .some(e=>e.ariaLabel===name+'.zip'),name)) throw Error();
  await requireJac();
  stage='下载 ZIP，若浏览器请求权限请由用户处理后再恢复';
  // Gemini 的下载按钮打开瞬时弹窗；仅将指定的 Google 下载链接在当前页提交，便于 Ego 捕捉下载。
  await page.evaluate(()=>{
    const original=window.open;
    window.restoreGeminiDownload=()=>{window.open=original;delete window.restoreGeminiDownload};
    window.open=function(url,...rest) {
      const dest=new URL(url,location.href);
      if (dest.origin!=='https://contribution.usercontent.google.com' || dest.pathname!=='/download') {
        return original.call(window,url,...rest);
      }
      window.restoreGeminiDownload();
      const link=document.createElement('a');
      link.href=dest.href;
      link.target='_self';
      link.click();
      return null;
    };
  });
  const dl=page.waitForEvent('download',{timeout:45000});
  try {
    const [download]=await Promise.all([dl,click('loc=role:button[name='+JSON.stringify('Download '+name)+']')]);
    await download.saveAs(req.tmp);
    if (await download.failure()) throw Error();
  } finally {
    await page.evaluate(()=>window.restoreGeminiDownload?.());
  }
  return 'complete';
}
async function execute() {
  await openPage();
  if (req.op==='poll') return poll();
  if (req.op==='send') return send();
  const skills=await installed();
  if (req.op==='list') return skills;
  return sync(skills);
}
try {
  if (req.op==='release') {
    await changeTabs(releasePage);
  } else {
    const value=await execute();
    console.log('EGO_RESULT '+JSON.stringify({value,space:space.spaceId,page:page.label,url:await page.url()}));
  }
} catch {
  console.log('EGO_RESULT '+JSON.stringify({error:'Gemini Web：'+stage+'（Ego '+(space?.spaceId??req.session?.space??'未分配')+'）'}));
}
