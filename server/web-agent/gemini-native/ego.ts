/**
 * 步骤 4 原生 Skill 的 Ego 客户端。只通过 stdin 传任务，禁止把浏览器输出、正文、凭证带入错误或日志。
 * 入口 egoList / egoSync / egoSend / egoPoll。调用方保存会话回执，完成时只释放本次页签。
 */
import {randomUUID} from 'node:crypto';
import {link, lstat, rm, chmod} from 'node:fs/promises';
import {isAbsolute, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export interface EgoSession {url:string; space:number; page:string}
const driver = fileURLToPath(new URL('./ego-driver.mjs', import.meta.url));

async function invoke<T>(request:object, signal?:AbortSignal):Promise<T> {
  signal?.throwIfAborted();
  const src = await Bun.file(driver).text();
  const input = new Blob(['const req = ',JSON.stringify(request),';\n',src]);
  const bin = Bun.which('ego-browser');
  if (!bin) throw new Error('未找到 ego-browser，请在 Worker 运行环境中配置 PATH');
  const proc = Bun.spawn([bin,'nodejs'], {stdin:input,stdout:'pipe',stderr:'pipe'});
  const stop = () => {proc.kill()};
  const timer = setTimeout(stop,180_000);
  signal?.addEventListener('abort',stop,{once:true});
  if (signal?.aborted) stop();
  try {
    const [stdout,stderr,code] = await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
    signal?.throwIfAborted();
    const result = [stdout,stderr].join('\n').split('\n').find(s=>s.startsWith('EGO_RESULT '));
    if (!result || code) throw new Error('Ego 未返回有效回执，检查浏览器权限、接管状态与原会话，勿重复发送');
    const record = JSON.parse(result.slice('EGO_RESULT '.length));
    if (record.error) throw new Error(record.error);
    const keep = 'op' in request && (request.op==='send' ||
      (request.op==='poll' && record.value==='running' && 'session' in request &&
        (request.session as EgoSession).space===record.space));
    if (!keep && Number.isSafeInteger(record.space) && /^p\d+$/.test(record.page)) {
      const release={op:'release',space:record.space,page:record.page,url:record.url};
      const close = Bun.spawn([bin,'nodejs'],{
        stdin:new Blob(['const req = ',JSON.stringify(release),';\n',src]),
        stdout:'ignore',stderr:'ignore'
      });
      await close.exited;
    }
    return record.value as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',stop);
  }
}

async function localFile(path:string) {
  const file = resolve(path);
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size) throw new Error('需要非空常规文件');
  return file;
}
function checkName(name:string) {
  if (!/^da-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('请指定 da- 前缀的项目 Skill');
}
export function egoList():Promise<string[]> {
  return invoke({op:'list'});
}
export async function egoSync(name:string,zipPath:string,replace:boolean,expectedBasenames?:string[]):Promise<unknown> {
  checkName(name);
  const files=expectedBasenames?.filter(n=>n!=='SKILL.md').sort();
  return invoke({op:'sync',name,zip:await localFile(zipPath),replace:replace===true,files});
}
export async function egoSend(input:{skill:string;files:string[];prompt:string;signal?:AbortSignal}):Promise<EgoSession> {
  checkName(input.skill);
  if (!input.prompt.trim() || !input.files.length) throw new Error('缺少本次交办或材料');
  const files = await Promise.all(input.files.map(localFile));
  return invoke({op:'send',name:input.skill,files,prompt:input.prompt},input.signal);
}
export async function egoPoll(session:EgoSession,outputZip:string,signal?:AbortSignal):Promise<'running'|'complete'> {
  const target = new URL(session.url);
  if (target.origin!=='https://gemini.google.com' || !/^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+$/.test(target.pathname) ||
      target.username || target.password || !Number.isSafeInteger(session.space) || !/^p\d+$/.test(session.page)) {
    throw new Error('Gemini 会话回执无效');
  }
  const dest = isAbsolute(outputZip)?outputZip:resolve(outputZip);
  const tmp = dest+'.'+randomUUID()+'.part';
  try {
    const result = await invoke<'running'|'complete'>({op:'poll',session:{...session,url:target.origin+target.pathname},tmp},signal);
    if (result==='running') return result;
    if (result!=='complete' || (await Bun.file(tmp).slice(0,4).text())!=='PK\u0003\u0004') {
      throw new Error('Gemini 下载的文件不是有效 ZIP');
    }
    await chmod(tmp,0o600);
    await link(tmp,dest);
    return result;
  } finally {
    await rm(tmp,{force:true});
  }
}
