/**
 * 文件职责：注册项目加载全局材料包的读取、加载、选版、排序、软移除及指定本地路径直通建题接口。
 * 关键入口：`registerProjectLibraryRoutes()` 在 app 创建时调用；引用写请求交由 projects.ts；数据库包建题、本地目录/文件直通建题（`POST /api/projects/:id/direct-raw-questions`，同时支持 JSON `source_dir`/`file_paths` 与 multipart 上传）、使用账和旧材料导入分别调用 questions.ts、direct-raw-question.ts、uses.ts、legacy-import.ts。
 * 使用场景：项目材料页与 CLI 建题入口，统一遵守主项目跨期永久材料使用账。
 */
import type {Hono} from 'hono';
import type {Pool} from 'pg';
import {HTTPException} from 'hono/http-exception';
import {uuid} from '../validation';
import {loadLibraryPackage,readLoadedLibraryPackages,readLoadedLibrarySummary,removeLoadedLibraryPackage,restoreLoadedLibraryPackage,updateLoadedLibraryPackage} from './projects';
import {readLibraryPackages} from './service';
import {readLegacyMaterialInventory,importLegacyMaterial,activateLegacyImports} from './legacy-import';
import {createLibraryQuestion} from './questions';
import {createDirectRawQuestion} from './direct-raw-question';
import {readPhaseMaterialUseEvents,readPhaseMaterialUses,updateMaterialUse} from './uses';
import {readProjectMaterialProcessingMode} from './processing-policy';
import {readProjectMaterialLoadPolicy,resetProjectMaterialLoadPolicy,saveProjectMaterialLoadPolicy} from './load-policy';
import {createLibraryBundleQuestion,loadLibraryBundle,readLoadedLibraryBundles,removeLoadedLibraryBundle,restoreLoadedLibraryBundle} from './bundles';
import {materialProcessingSourceMode} from '../../shared/material-library';

async function jsonBody(c:any){try{return await c.req.json();}catch{throw new HTTPException(400,{message:'请求必须是有效JSON'});}}
function versionHeader(value:string|undefined){
 if(!value)throw new HTTPException(428,{message:'缺少 If-Match 加载关系版本'});
 const parsed=Number(value.replace(/^W\//,'').replace(/^"|"$/g,''));
 if(!Number.isSafeInteger(parsed)||parsed<1)throw new HTTPException(400,{message:'If-Match 加载关系版本无效'});
 return parsed;
}

export function registerProjectLibraryRoutes(app:Hono,pool:Pool,storageRoot:string){
 app.get('/api/projects/:id/material-processing',async c=>{
  const projectId=uuid(c.req.param('id'));
  const mode=await readProjectMaterialProcessingMode(pool,projectId);
  let policy:unknown;try{policy=await readProjectMaterialLoadPolicy(pool,projectId);}catch{}
  return c.json({material_processing_mode:mode,material_source_mode:materialProcessingSourceMode(mode),...(policy?{material_load_policy:policy}:{})});
 });
 app.get('/api/projects/:id/material-load-policy',async c=>c.json(await readProjectMaterialLoadPolicy(pool,uuid(c.req.param('id')))));
 app.put('/api/projects/:id/material-load-policy',async c=>c.json(await saveProjectMaterialLoadPolicy(pool,uuid(c.req.param('id')),await jsonBody(c))));
 app.delete('/api/projects/:id/material-load-policy',async c=>c.json(await resetProjectMaterialLoadPolicy(pool,uuid(c.req.param('id')))));
 app.get('/api/projects/:id/legacy-materials',async c=>c.json({items:await readLegacyMaterialInventory(pool,uuid(c.req.param('id')))}));
 app.post('/api/projects/:id/legacy-material-imports',async c=>c.json(await importLegacyMaterial(pool,storageRoot,uuid(c.req.param('id')),await jsonBody(c))));
 app.post('/api/projects/:id/legacy-material-imports/:importId/activate',async c=>c.json(await activateLegacyImports(pool,uuid(c.req.param('id')),uuid(c.req.param('importId')))));
 app.get('/api/workflows/:id/library-history',async c=>{
  const result=await pool.query(`SELECT i.id,i.package_id,i.revision_id,i.use_id,p.name AS package_name,i.source_digest,i.created_at
   FROM ai_distill.workflows w JOIN ai_distill.legacy_material_imports i ON i.source_phase_id=w.project_id
    AND i.source_workflow_id=COALESCE(w.source_workflow_id,w.id)
   JOIN ai_distill.library_packages p ON p.id=i.package_id WHERE w.id=$1 ORDER BY i.created_at,i.id`,[uuid(c.req.param('id'))]);
  return c.json({items:result.rows});
 });
 app.get('/api/projects/:id/material-candidates',async c=>{
  const phaseId=uuid(c.req.param('id'));
  const query=c.req.query('q')??'',page=Number(c.req.query('page')??1),pageSize=Number(c.req.query('page_size')??30);
  const sourceMode=c.req.query('source_mode')??'any';if(!['any','redacted','original'].includes(sourceMode))throw new HTTPException(400,{message:'材料来源模式无效'});
  const preparationState=c.req.query('preparation_state')??'all';if(!['all','ready','not_ready'].includes(preparationState))throw new HTTPException(400,{message:'整理状态无效'});
  const [phaseResult,catalog]=await Promise.all([
   pool.query('SELECT project_group_id FROM ai_distill.projects WHERE id=$1 AND deleted_at IS NULL',[phaseId]),
   readLibraryPackages(pool,{q:query,page,page_size:pageSize,usage_project_id:phaseId,source_mode:sourceMode as 'any'|'redacted'|'original',preparation_state:preparationState}),
  ]);
  const phase=phaseResult.rows[0];
  if(!phase)throw new HTTPException(404,{message:'期次不存在'});
  return c.json({...catalog,items:catalog.items.map(item=>{
   const {usage_status,used_phase_name,...candidate}=item as typeof item&{usage_status:string|null;used_phase_name:string|null};
   return{...candidate,used_in_project:!!usage_status,...(usage_status?{usage_status}:{}),...(used_phase_name?{used_phase_name}:{})};
  })});
 });
 app.get('/api/projects/:id/material-uses',async c=>{
  const rawPage=c.req.query('page'),rawSize=c.req.query('page_size'),paged=rawPage!==undefined||rawSize!==undefined;
  const page=rawPage===undefined?1:Number(rawPage),pageSize=rawSize===undefined?100:Number(rawSize);
  const rows=await readPhaseMaterialUses(pool,uuid(c.req.param('id')),paged?{page,page_size:pageSize}:{});
  return c.json({items:paged?rows.slice(0,pageSize):rows,...(paged?{page,page_size:pageSize,has_more:rows.length>pageSize}:{})});
 });
 app.get('/api/projects/:id/material-uses/:useId/events',async c=>{
  const rawPage=c.req.query('page'),rawSize=c.req.query('page_size'),paged=rawPage!==undefined||rawSize!==undefined;
  const page=rawPage===undefined?1:Number(rawPage),pageSize=rawSize===undefined?100:Number(rawSize);
  const rows=await readPhaseMaterialUseEvents(pool,uuid(c.req.param('id')),uuid(c.req.param('useId')),paged?{page,page_size:pageSize}:{});
  return c.json({items:paged?rows.slice(0,pageSize):rows,...(paged?{page,page_size:pageSize,has_more:rows.length>pageSize}:{})});
 });
 app.patch('/api/projects/:id/material-uses/:useId',async c=>c.json(await updateMaterialUse(pool,
  uuid(c.req.param('id')),uuid(c.req.param('useId')),versionHeader(c.req.header('If-Match')),await jsonBody(c))));
 app.get('/api/projects/:id/loaded-materials/summary',async c=>{
  const mode=c.req.query('processing_mode');
  if(mode!=='original'&&mode!=='aliases'&&mode!=='mask')throw new HTTPException(400,{message:'材料处理模式无效'});
  return c.json(await readLoadedLibrarySummary(pool,uuid(c.req.param('id')),mode));
 });
 app.get('/api/projects/:id/loaded-materials',async c=>{
  const rawPage=c.req.query('page'),rawSize=c.req.query('page_size'),paged=rawPage!==undefined||rawSize!==undefined;
  const page=rawPage===undefined?1:Number(rawPage),pageSize=rawSize===undefined?100:Number(rawSize);
  const rows=await readLoadedLibraryPackages(pool,uuid(c.req.param('id')),{includeRemoved:c.req.query('include_removed')==='true',...(paged?{page,page_size:pageSize}:{})});
  return c.json({items:paged?rows.slice(0,pageSize):rows,...(paged?{page,page_size:pageSize,has_more:rows.length>pageSize}:{})});
 });
 app.post('/api/projects/:id/loaded-materials',async c=>{
  const projectId=uuid(c.req.param('id')),body=await jsonBody(c);
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['package_id','redaction_id','revision_id','reuse_source_workflow_id','reuse_direction','allow_short'].includes(key))||typeof body.package_id!=='string'||('redaction_id'in body&&'revision_id'in body))throw new HTTPException(400,{message:'加载材料包参数无效'});
  if(body.redaction_id!==undefined&&typeof body.redaction_id!=='string')throw new HTTPException(400,{message:'脱敏结果标识无效'});
  if(body.revision_id!==undefined&&typeof body.revision_id!=='string')throw new HTTPException(400,{message:'提取版本标识无效'});
  if(body.allow_short!==undefined&&typeof body.allow_short!=='boolean')throw new HTTPException(400,{message:'allow_short须为布尔值'});
  if((body.reuse_source_workflow_id===undefined)!==(body.reuse_direction===undefined))throw new HTTPException(400,{message:'跨期复用须同时指定原题和新出题方向'});
  if(body.reuse_direction!==undefined&&(typeof body.reuse_direction!=='string'||!body.reuse_direction.trim()||body.reuse_direction.length>10000))throw new HTTPException(400,{message:'跨期复用出题方向无效'});
  const result=await loadLibraryPackage(pool,projectId,uuid(body.package_id),body.redaction_id===undefined?undefined:body.redaction_id,body.revision_id===undefined?undefined:uuid(body.revision_id),body.reuse_source_workflow_id===undefined?undefined:{source_workflow_id:uuid(body.reuse_source_workflow_id),direction:body.reuse_direction.trim()},body.allow_short===true?{allow_short:true}:undefined);
  return c.json(result,result.reused?200:201);
 });
 app.patch('/api/projects/:id/loaded-materials/:linkId',async c=>c.json(await updateLoadedLibraryPackage(
  pool,uuid(c.req.param('id')),uuid(c.req.param('linkId')),versionHeader(c.req.header('If-Match')),await jsonBody(c))));
 app.delete('/api/projects/:id/loaded-materials/:linkId',async c=>c.json(await removeLoadedLibraryPackage(
  pool,uuid(c.req.param('id')),uuid(c.req.param('linkId')),versionHeader(c.req.header('If-Match')))));
 app.post('/api/projects/:id/loaded-materials/:linkId/restore',async c=>c.json(await restoreLoadedLibraryPackage(
  pool,uuid(c.req.param('id')),uuid(c.req.param('linkId')),versionHeader(c.req.header('If-Match')))));
 app.post('/api/projects/:id/loaded-materials/:linkId/questions',async c=>{
  const result=await createLibraryQuestion(pool,storageRoot,uuid(c.req.param('id')),uuid(c.req.param('linkId')),await jsonBody(c));
  return c.json(result,result.reused?200:201);
 });
 app.get('/api/projects/:id/loaded-bundles',async c=>c.json({items:await readLoadedLibraryBundles(pool,uuid(c.req.param('id')),{includeRemoved:c.req.query('include_removed')==='true'})}));
 app.post('/api/projects/:id/loaded-bundles',async c=>{
  const projectId=uuid(c.req.param('id')),body=await jsonBody(c);
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>k!=='bundle_id')||typeof body.bundle_id!=='string')throw new HTTPException(400,{message:'加载材料包组合参数无效'});
  const result=await loadLibraryBundle(pool,projectId,uuid(body.bundle_id));
  return c.json(result,result.reused?200:201);
 });
 app.delete('/api/projects/:id/loaded-bundles/:bundleLinkId',async c=>c.json(await removeLoadedLibraryBundle(pool,uuid(c.req.param('id')),uuid(c.req.param('bundleLinkId')),versionHeader(c.req.header('If-Match')))));
 app.post('/api/projects/:id/loaded-bundles/:bundleLinkId/restore',async c=>c.json(await restoreLoadedLibraryBundle(pool,uuid(c.req.param('id')),uuid(c.req.param('bundleLinkId')),versionHeader(c.req.header('If-Match')))));
 app.post('/api/projects/:id/loaded-bundles/:bundleLinkId/questions',async c=>{
  const result=await createLibraryBundleQuestion(pool,storageRoot,uuid(c.req.param('id')),uuid(c.req.param('bundleLinkId')),await jsonBody(c));
  return c.json(result,result.reused?200:201);
 });
 app.post('/api/projects/:id/direct-raw-questions',async c=>{
  const projectId=uuid(c.req.param('id'));
  const contentType=(c.req.header('content-type')??'').toLowerCase();
  if(contentType.includes('application/json')){
   const body=await jsonBody(c);
   if(!body||typeof body!=='object'||Array.isArray(body))throw new HTTPException(400,{message:'请求体须为有效 JSON 对象'});
   const allowed=['request_key','title','package_name','scenario','role_perspective','target_level','authoring_direction','question_tags','auto_author','skill_path','source_dir','file_paths'];
   if(Object.keys(body).some(k=>!allowed.includes(k)))throw new HTTPException(400,{message:'包含未知建题参数'});
   if(typeof body.request_key!=='string'||typeof body.title!=='string')throw new HTTPException(400,{message:'缺少 request_key 或题目标题'});
   if(body.target_level!==undefined&&!['L2','L3','L4','L5'].includes(body.target_level))throw new HTTPException(400,{message:'题目难度等级无效'});
   if(body.question_tags!==undefined&&(!Array.isArray(body.question_tags)||body.question_tags.some((t:unknown)=>typeof t!=='string')))throw new HTTPException(400,{message:'question_tags 格式无效'});
   if(body.file_paths!==undefined&&(!Array.isArray(body.file_paths)||body.file_paths.some((p:unknown)=>typeof p!=='string')))throw new HTTPException(400,{message:'file_paths 格式无效'});
   const result=await createDirectRawQuestion(pool,storageRoot,projectId,{
    request_key:body.request_key,
    title:body.title,
    package_name:typeof body.package_name==='string'?body.package_name:undefined,
    scenario:typeof body.scenario==='string'?body.scenario:undefined,
    role_perspective:typeof body.role_perspective==='string'?body.role_perspective:undefined,
    authoring_direction:typeof body.authoring_direction==='string'?body.authoring_direction:undefined,
    target_level:body.target_level,
    question_tags:body.question_tags,
    auto_author:body.auto_author===true,
    skill_path:typeof body.skill_path==='string'?body.skill_path:undefined,
    source_dir:typeof body.source_dir==='string'?body.source_dir:undefined,
    file_paths:body.file_paths,
   });
   return c.json(result,result.reused?200:201);
  }
  let form:FormData;try{form=await c.req.formData();}catch{throw new HTTPException(400,{message:'原件包建题须为 multipart/form-data 或 application/json'});}
  const requestKey=form.get('request_key'),title=form.get('title');
  if(typeof requestKey!=='string'||typeof title!=='string')throw new HTTPException(400,{message:'缺少 request_key 或题目标题'});
  const uploads=form.getAll('files').filter((f):f is File=>f instanceof File);
  if(!uploads.length||uploads.length>100)throw new HTTPException(400,{message:'请选择 1 至 100 份原件文件'});
  let tags:string[]=[];
  const rawTags=form.get('question_tags');
  if(typeof rawTags==='string'&&rawTags.trim()){
   try{const parsed=JSON.parse(rawTags);if(!Array.isArray(parsed)||parsed.some(t=>typeof t!=='string'))throw new Error('bad tags');tags=parsed;}
   catch{throw new HTTPException(400,{message:'question_tags 格式无效'});}
  }
  const strField=(name:string)=>{const v=form.get(name);return typeof v==='string'&&v.trim()?v.trim():undefined;};
  const levelVal=strField('target_level');
  if(levelVal!==undefined&&!['L2','L3','L4','L5'].includes(levelVal))throw new HTTPException(400,{message:'题目难度等级无效'});
  const files=await Promise.all(uploads.map(async file=>({original_name:(file as File&{webkitRelativePath?:string}).webkitRelativePath||file.name,bytes:new Uint8Array(await file.arrayBuffer())})));
  const result=await createDirectRawQuestion(pool,storageRoot,projectId,{
   request_key:requestKey,
   title,
   package_name:strField('package_name'),
   scenario:strField('scenario'),
   role_perspective:strField('role_perspective'),
   authoring_direction:strField('authoring_direction'),
   target_level:levelVal as 'L2'|'L3'|'L4'|'L5'|undefined,
   question_tags:tags,
   auto_author:form.get('auto_author')==='true',
   skill_path:strField('skill_path'),
   files,
  });
  return c.json(result,result.reused?200:201);
 });
}
