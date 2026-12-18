/** 构建身份边界单元测试。只检验确定性 Dockerfile、构建参数和上下文字节绑定，不运行 Docker 或模型。 */
import {test,expect} from 'bun:test';
import {mkdtemp,writeFile,rm,chmod,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ORDER_V2_OFFICIAL_BASE,assertOrderV2OfficialDockerfile,hashOrderV2BuildContext,buildOrderV2DockerBuildArgs,preflightTask} from './order-v2-calibrate';

test('正式基础镜像固定digest，标签相同或额外stage不能绕过',()=>{
 expect(()=>assertOrderV2OfficialDockerfile(`FROM ${ORDER_V2_OFFICIAL_BASE} AS base\nFROM base`)).not.toThrow();
 for(const ref of ['ubuntu:22.04','ale-ubuntu22-local-compat:v1.1','agentslastexam/ale-ubuntu22-docker:v1.1']) expect(()=>assertOrderV2OfficialDockerfile(`FROM ${ref}`)).toThrow();
 expect(()=>assertOrderV2OfficialDockerfile(`FROM ${ORDER_V2_OFFICIAL_BASE}\nFROM ubuntu:22.04`)).toThrow();
 const args=buildOrderV2DockerBuildArgs({imageTag:'task',contextDir:'/tmp/context'});
 expect(args).toContain('linux/amd64');expect(args).toContain('--network=none');expect(args).toContain('--pull=false');
});

test('构建缓存绑定实际文件字节与可执行权限，不能只依据tag',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ale-image-input-'));
 try {
  const file=join(dir,'Dockerfile');await writeFile(file,`FROM ${ORDER_V2_OFFICIAL_BASE}`);
  const first=await hashOrderV2BuildContext(dir);expect(await hashOrderV2BuildContext(dir)).toBe(first);
  await writeFile(join(dir,'data.csv'),'a,1\n');const second=await hashOrderV2BuildContext(dir);expect(second).not.toBe(first);
  await chmod(file,0o700);expect(await hashOrderV2BuildContext(dir)).not.toBe(second);
 }finally{await rm(dir,{recursive:true,force:true});}
});


test('Docker endpoint 尊重显式 context，无60秒跨context缓存，bridge锁定创建端',async()=>{
 const {resolveActiveDockerHostAsync}=await import('./order-v2-calibrate');
 const {frozenDockerBridgeEnv}=await import('./container-mcp-bridge');
 let calls=0;
 const inspect:any=async(_:string,args:string[])=>{calls++;return {status:0,stdout:'unix:///'+args[2],stderr:''};};
 expect(await resolveActiveDockerHostAsync({DOCKER_HOST:'unix:///host'},inspect)).toBe('unix:///host');
 expect(calls).toBe(0);
 expect(await resolveActiveDockerHostAsync({DOCKER_CONTEXT:'one',DOCKER_HOST:'unix:///host'},inspect)).toBe('unix:///one');
 expect(await resolveActiveDockerHostAsync({DOCKER_CONTEXT:'two'},inspect)).toBe('unix:///two');
 expect(calls).toBe(2);
 expect(frozenDockerBridgeEnv('unix:///frozen',{DOCKER_CONTEXT:'other',DOCKER_HOST:'unix:///other'})).toEqual({DOCKER_HOST:'unix:///frozen'});
});


test('预检不以题面文件名或评分项结构作语义准入，仍拒绝物理格式损坏', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ale-preflight-boundary-'));
  try {
    await mkdir(join(dir, 'environment', 'data'), {recursive: true});
    await mkdir(join(dir, 'tests'));
    await writeFile(join(dir, 'task_card.json'), JSON.stringify({task_id: 'PHYSICAL-ONLY', inputFiles: []}));
    await writeFile(join(dir, 'tests', 'rubric.json'), JSON.stringify({criteria: [{id: 'C1', is_key_gate: true}]}));
    for (const instruction of ['按实际案卷完成任务。', '业务引用附件1.docx的标题，实际文件另名。']) {
      await writeFile(join(dir, 'instruction.md'), instruction);
      const report = await preflightTask(dir);
      expect(report.blockers).toEqual([]);
      expect(report.warnings.some(value => value.includes('is_key_gate'))).toBe(false);
    }
    await writeFile(join(dir, 'environment', 'data', 'broken.docx'), 'not a zip');
    expect((await preflightTask(dir)).blockers).toContain('输入文件格式无效：broken.docx 不是合法的 DOCX ZIP 二进制文件');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('正式容器重评失败或缺镜像均禁止宿主测试', async () => {
  const {assertOrderV2ContainerRegradeResult} = await import('./order-v2-calibrate');
  expect(() => assertOrderV2ContainerRegradeResult('sha256:image', 1, null, NaN)).toThrow('禁止宿主回退');
  expect(() => assertOrderV2ContainerRegradeResult('sha256:image', 1, {reward: 1}, 1)).toThrow();
  expect(() => assertOrderV2ContainerRegradeResult('sha256:image', 0, {reward: 1}, NaN)).toThrow();
  expect(() => assertOrderV2ContainerRegradeResult('sha256:image', 0, {reward: 0}, 0)).not.toThrow();
  expect(() => assertOrderV2ContainerRegradeResult(undefined, null, null, NaN)).toThrow('禁止宿主回退');
});

test('重评保留原作答输入，评分脚本可改，题面环境或配置改变不能继承', async () => {
  const {createOrderV2AnswerInputBinding, assertOrderV2SavedAnswerInput} = await import('./order-v2-calibrate');
  const dir = await mkdtemp(join(tmpdir(), 'ale-answer-binding-'));
  try {
    await mkdir(join(dir, 'environment'));
    await mkdir(join(dir, 'tests'));
    await writeFile(join(dir, 'instruction.md'), 'original');
    await writeFile(join(dir, 'environment', 'data.csv'), 'a,1');
    const configuration = {model: 'test-model', reasoning_effort: 'high', timeout_ms: 1000, developer_instructions: 'fixed'};
    const saved = await createOrderV2AnswerInputBinding(dir, configuration);
    await writeFile(join(dir, 'tests', 'grade.py'), 'changed grader');
    expect(await assertOrderV2SavedAnswerInput(dir, saved)).toEqual(saved);
    await writeFile(join(dir, 'instruction.md'), 'changed');
    await expect(assertOrderV2SavedAnswerInput(dir, saved)).rejects.toThrow('作答输入已改变');
    await writeFile(join(dir, 'instruction.md'), 'original');
    await writeFile(join(dir, 'environment', 'data.csv'), 'a,2');
    await expect(assertOrderV2SavedAnswerInput(dir, saved)).rejects.toThrow('作答输入已改变');
    await writeFile(join(dir, 'environment', 'data.csv'), 'a,1');
    await expect(assertOrderV2SavedAnswerInput(dir, saved, {...configuration, model: 'changed'})).rejects.toThrow('作答输入已改变');
    await expect(assertOrderV2SavedAnswerInput(dir, null)).rejects.toThrow('缺少冻结作答输入身份');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('常规作答与正式重评共用 reward.txt 权威判定，矛盾或缺失不能被 metrics 覆盖', async () => {
  const {resolveOrderV2VerifierReward} = await import('./order-v2-calibrate');
  expect(resolveOrderV2VerifierReward(0, '0\n', {reward:0, success:false, normalized_score:0.8})).toBe(0);
  expect(resolveOrderV2VerifierReward(0, '1.0\n', {reward:1, success:true, normalized_score:1})).toBe(1);
  expect(resolveOrderV2VerifierReward(0, '0', {})).toBe(0);
  expect(resolveOrderV2VerifierReward(0, '1', {})).toBe(1);
  for (const metrics of [{reward:1}, {success:true}, {reward:1,success:true,normalized_score:1}]) {
    expect(() => resolveOrderV2VerifierReward(0, '0', metrics)).toThrow('矛盾');
  }
  for (const metrics of [{reward:0}, {success:false}, {normalized_score:0.9999999}, {key_gates_passed:false}]) {
    expect(() => resolveOrderV2VerifierReward(0, '1', metrics)).toThrow('矛盾');
  }
  for (const text of ['', ' ', '1garbage', '0.9999999', '1.0000001', '2', 'null', 'true', '"1"']) {
    expect(() => resolveOrderV2VerifierReward(0, text, {reward:1,success:true})).toThrow();
  }
  expect(() => resolveOrderV2VerifierReward(1, '1', {reward:1})).toThrow('未成功退出');
  expect(() => resolveOrderV2VerifierReward(null, '1', {reward:1})).toThrow('未成功退出');
  expect(() => resolveOrderV2VerifierReward(0, '1', [])).toThrow('格式无效');
});

test('开发执行只接受执行观察独立目录，拒绝正式目录、别名逃逸及嵌套staged', async () => {
  const {assertOrderV2DevelopmentDirectory} = await import('./order-v2-calibrate');
  const {symlink} = await import('node:fs/promises');
  const observed = await mkdtemp(join(process.cwd(), '执行观察', 'dev-boundary-'));
  try {
    const allowed = join(observed, 'development_only', 'task');
    await mkdir(allowed, {recursive:true});
    await expect(assertOrderV2DevelopmentDirectory(allowed)).resolves.toBeUndefined();
    await expect(assertOrderV2DevelopmentDirectory(observed)).rejects.toThrow('仅允许');
    const forbidden = join(observed, 'development_only', 'staged', 'task');
    await mkdir(forbidden, {recursive:true});
    await expect(assertOrderV2DevelopmentDirectory(forbidden)).rejects.toThrow('禁止');
    await symlink(tmpdir(), join(allowed, 'outside'));
    await expect(assertOrderV2DevelopmentDirectory(allowed)).rejects.toThrow();
  } finally { await rm(observed, {recursive:true, force:true}); }
});

test('默认正式模式仍拒兼容镜像，开发结果显式非正式且构建断网', async () => {
  const {assertOrderV2ImageMode,orderV2ExecutionFlags} = await import('./order-v2-calibrate');
  const identity:any = {formal_eligible:false, base_ref:'compat:v1', platform:'linux/arm64'};
  expect(() => assertOrderV2ImageMode(identity)).toThrow('开发兼容镜像不能');
  expect(() => assertOrderV2ImageMode(identity,false)).not.toThrow();
  expect(orderV2ExecutionFlags()).toEqual({development_only:false,formal_eligible:true});
  expect(orderV2ExecutionFlags(true)).toEqual({development_only:true,formal_eligible:false});
  const args = buildOrderV2DockerBuildArgs({imageTag:'dev',contextDir:'/tmp',localBaseImageOverride:'compat:v1'});
  expect(args).toContain('--network=none');
  expect(args).toContain('--pull=false');
  expect(() => buildOrderV2DockerBuildArgs({imageTag:'dev',contextDir:'/tmp',localBaseImageOverride:'compat:v1',allowBuildNetwork:true})).toThrow();
});

test('开发检查失败保存非正式错误回执，取消不启动容器', async () => {
  const {executeOrderV2DevelopmentCheck} = await import('./order-v2-calibrate');
  const {readFile} = await import('node:fs/promises');
  const observed = await mkdtemp(join(process.cwd(), '执行观察', 'dev-receipt-'));
  const taskDir = join(observed, 'development_only', 'task');
  try {
    await mkdir(taskDir, {recursive:true});
    const controller = new AbortController(); controller.abort();
    await expect(executeOrderV2DevelopmentCheck({taskDir,imageTag:'unused',verifierImageTag:'unused',checkId:'cancelled',expectedReward:0,signal:controller.signal})).rejects.toThrow();
    const receipt = JSON.parse(await readFile(join(taskDir,'development-checks','cancelled','result.json'),'utf8'));
    expect(receipt).toMatchObject({development_only:true,formal_eligible:false,passed:false,cancelled:true});
  } finally {await rm(observed,{recursive:true,force:true});}
});

test('正式审计及封包拒绝开发标志，即使五次回执与全部当前SHA绑定一致', async () => {
  const {auditOrderV2RuntimeEvidence,createOrderV2EvidenceBinding,finalizeOrderV2SingleTaskPackage} = await import('./order-v2');
  const dir = await mkdtemp(join(tmpdir(),'ale-dev-finalize-'));
  try {
    await mkdir(join(dir,'environment'),{recursive:true});
    await mkdir(join(dir,'evidence'));
    await writeFile(join(dir,'instruction.md'),'task');
    await writeFile(join(dir,'task_card.json'),'{}');
    const image='sha256:'+'1'.repeat(64);
    const binding=await createOrderV2EvidenceBinding(dir,{agentImageDigest:image,verifierImageDigest:image});
    const receipts:any={
      preflight:{all_passed:true,empty_reward:0,references:[1,2,3].map(()=>({reward:1,solve_exit_code:0,grade_exit_code:0}))},
      software_gate:{all_passed:true,software_checks:[{verify_passed:true,removal_test_passed:true,restored_reference_reward:1}]},
      negative_controls:{all_passed:true,probes:[{passed:true,observed_reward:0,expected_reward:0}]},
      solvability:{reverified_by_same_version_verifier:true,proof_run_id:'run_001',reward:1},
    };
    for(const [name,value] of Object.entries(receipts)) await writeFile(join(dir,'evidence',name+'.json'),JSON.stringify({...value as object,binding}));
    for(let index=1;index<=5;index++) {
      const runDir=join(dir,'trajectories',`run_00${index}`); await mkdir(runDir,{recursive:true});
      await writeFile(join(runDir,'metadata.json'),JSON.stringify({run:index,verifier:{reward:1,binding},tool_calls:10,trajectory_tokens_cl100k_base_observable:128000,professional_calls:5}));
    }
    expect((await auditOrderV2RuntimeEvidence(dir)).passed).toBe(true);
    for (const flags of [{development_only:true},{formal_eligible:false},{verifier:{reward:1,binding,development_only:true}},{verifier:{reward:1,binding,formal_eligible:false}}]) {
      await writeFile(join(dir,'trajectories','run_001','metadata.json'),JSON.stringify({verifier:{reward:1,binding},...flags}));
      const audit=await auditOrderV2RuntimeEvidence(dir);
      expect(audit.passed).toBe(false);
      expect(audit.issues).toContain('development_only: 开发环境运行不能作为正式证据');
      await expect(finalizeOrderV2SingleTaskPackage({sourceTaskDir:dir,outputParentDir:join(dir,'output'),taskId:'DEV',createZip:false})).rejects.toThrow('禁止正式封包');
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('umask022下容器输出仍0777，0600原件只在staging副本变可读且原件不变', async () => {
  const {stageOrderV2ContainerFiles,ensureOrderV2WritableDirectory} = await import('./order-v2-calibrate');
  const {stat,readFile} = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(),'ale-permissions-'));
  const prior = process.umask(0o022);
  try {
    const src=join(dir,'source'); const dst=join(dir,'staged'); const out=join(dir,'out');
    await mkdir(join(src,'nested'),{recursive:true,mode:0o700});
    await chmod(src,0o700); await chmod(join(src,'nested'),0o700);
    await writeFile(join(src,'nested','input.txt'),'frozen',{mode:0o600});
    await writeFile(join(src,'run.sh'),'exit 0',{mode:0o700});
    await stageOrderV2ContainerFiles(src,dst);
    await ensureOrderV2WritableDirectory(out);
    expect((await stat(out)).mode & 0o777).toBe(0o777);
    expect((await stat(dst)).mode & 0o777).toBe(0o755);
    expect((await stat(join(dst,'nested'))).mode & 0o777).toBe(0o755);
    expect((await stat(join(dst,'nested','input.txt'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(dst,'run.sh'))).mode & 0o777).toBe(0o755);
    expect((await stat(src)).mode & 0o777).toBe(0o700);
    expect((await stat(join(src,'nested','input.txt'))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(dst,'nested','input.txt'),'utf8')).toBe('frozen');
  } finally {process.umask(prior);await rm(dir,{recursive:true,force:true});}
});

test('专用评分镜像保留私有 /tests 可设权，兼容镜像只能绑定只读测试副本', async () => {
  const {orderV2VerifierArgs} = await import('./order-v2');
  const args = {image:'bound-image', submissionDir:'/sub', logsDir:'/logs', dataMounts:['-v','/data:/workspace/data:ro']};
  const separate = orderV2VerifierArgs(args);
  expect(separate).toContain('/sub:/workspace/submission:ro');
  expect(separate).toContain('/logs:/logs/verifier:rw');
  expect(separate).not.toContain('/legacy:/tests:ro');
  expect(separate.some(arg => arg.includes(':/tests:'))).toBe(false);
  const legacy = orderV2VerifierArgs({...args,legacyTestsDir:'/legacy'});
  expect(legacy).toContain('/legacy:/tests:ro');
  expect(legacy).not.toContain('/legacy:/tests:rw');
});

test('v2 缺少冻结镜像时原会话重评失败，不创建宿主执行标记', async () => {
  const {regradeOrderV2SavedRun} = await import('./order-v2-calibrate');
  const {existsSync} = await import('node:fs');
  const root = await mkdtemp(join(tmpdir(),'ale-no-host-'));
  try {
    await mkdir(join(root,'trajectories/run_001/submission'),{recursive:true});
    await mkdir(join(root,'tests'));
    const marker = join(root,'incorrect-host-execution');
    await writeFile(join(root,'tests/grade.py'),`from pathlib import Path\nPath(${JSON.stringify(marker)}).touch()\n`);
    await expect(regradeOrderV2SavedRun({taskDir:root, runId:'run_001'})).rejects.toThrow('禁止宿主回退');
    expect(existsSync(marker)).toBe(false);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('pinOrderV2LocalImageId 与 buildOrderV2RemovalImage 绑定内容寻址本地标签且不把裸 sha256 写入 FROM', async () => {
  const {pinOrderV2LocalImageId} = await import('./order-v2-calibrate');
  const {buildOrderV2RemovalImage} = await import('./order-v2');
  const {readFile} = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'ale-pin-removal-'));
  try {
    const imgId = 'sha256:' + 'a'.repeat(64);
    const seen: string[][] = [];
    const mockRunner: any = async (_cmd: string, args: string[]) => {
      seen.push(args);
      if (args[0] === 'image' && args[1] === 'inspect') {
        return {status: 0, stdout: `${imgId}\n`, stderr: '', timedOut: false, aborted: false};
      }
      return {status: 0, stdout: '', stderr: '', timedOut: false, aborted: false};
    };
    const pinned = await pinOrderV2LocalImageId(imgId, undefined, mockRunner);
    expect(pinned).toBe(`127.0.0.1:1/ale-pinned:${'a'.repeat(64)}`);
    await expect(pinOrderV2LocalImageId('not-a-digest', undefined, mockRunner)).rejects.toThrow('非法镜像 ID');

    const res = await buildOrderV2RemovalImage({
      sourceImageId: imgId,
      outputTag: 'ale-removal-test',
      contextDir: dir,
      removalCommand: 'rm -f /usr/bin/sqlite3',
      runner: mockRunner,
    });
    expect(res.status).toBe(0);
    const df = await readFile(join(dir, 'Dockerfile'), 'utf8');
    expect(df).toContain(`FROM 127.0.0.1:1/ale-removal-base:${'a'.repeat(64)}`);
    expect(df).not.toContain('FROM sha256:');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
