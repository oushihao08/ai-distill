/**
 * 职责：验证 `server/agent/` 参数化上下文沙箱（`cleanroom`/`direct`）、多垂类 `skill_dirs` 子树只读隔离、附加文件/二进制挂载、
 *       单次 MCP 注入、独立 `CODEX_HOME` 原生会话遥测与路径脱敏、`artifacts` 防软链回收、`observe` 观测模式进程组强杀及上下游调用方集成。
 * 验证边界：全部使用本地临时替身子进程脚本，零远端大模型调用、零数据库写入。
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent, type ArtifactsOutputPayload } from './index';
import { runCodex } from '../codex/client';
import { runAgy } from '../antigravity/client';
import { runAuthoring } from '../authoring/executor';
import { createAnswerClient } from '../answer-models/dispatch';

setDefaultTimeout(20000);

describe('parameterized Agent cleanroom, skill_dirs, mounts, MCP, and rollout telemetry', () => {
  test('cleanroom physically isolates selected vertical skill_dirs + mounts on both Codex and AGY, and cleans up readonly staging', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-cleanroom-skills-'));
    try {
      // 模拟类似 projects/ALE 的多垂类项目结构：同时含根 skill/、skills/legal、skills/life_science、materials/ 与 执行观察/
      const fakeProject = join(root, 'projects', 'ALE');
      await mkdir(join(fakeProject, 'skill'), { recursive: true });
      await writeFile(join(fakeProject, 'skill', 'SKILL.md'), '---\nname: ale-root\ndescription: root\n---\n# Root Skill');

      const legalSkillDir = join(fakeProject, 'skills', 'legal');
      await mkdir(join(legalSkillDir, 'references'), { recursive: true });
      await mkdir(join(legalSkillDir, 'assets'), { recursive: true });
      await writeFile(
        join(legalSkillDir, 'SKILL.md'),
        '---\nname: ale-legal\ndescription: legal\n---\n# Legal Skill\nSee [law](references/law.md) and [lib](assets/lib.py).',
      );
      await writeFile(join(legalSkillDir, 'references', 'law.md'), '民法典执行分配规则');
      await writeFile(join(legalSkillDir, 'assets', 'lib.py'), 'LEGAL_VERIFIER = True\n');

      const bioSkillDir = join(fakeProject, 'skills', 'life_science');
      await mkdir(bioSkillDir, { recursive: true });
      await writeFile(join(bioSkillDir, 'SKILL.md'), '---\nname: ale-bio\ndescription: bio\n---\n# Bio Skill');

      const refDoc = join(fakeProject, 'ALE数据交付标准.md');
      await writeFile(refDoc, '正式订单5次标定标准');
      await mkdir(join(fakeProject, '执行观察'), { recursive: true });
      await writeFile(join(fakeProject, '执行观察', 'history.md'), '内部复盘严禁暴露');
      await writeFile(join(root, 'AGENTS.md'), '宿主大仓库根规则不应被串读');

      const rawBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x99]);

      // 1) Codex cleanroom 替身检验
      const codexTaskDir = join(root, 'codex-attempt');
      await mkdir(codexTaskDir, { recursive: true });
      const fakeCodex = join(root, 'fake-codex');
      await writeFile(
        fakeCodex,
        `#!${process.execPath}
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'login') {
  console.error('Logged in using ChatGPT');
  process.exit(0);
}
const outFile = args[args.indexOf('--output-last-message') + 1];
const stdinPrompt = await Bun.stdin.text();
const cwd = process.cwd();
const legalEntry = existsSync(join(cwd, 'skills/legal/SKILL.md'));
const legalRef = existsSync(join(cwd, 'skills/legal/references/law.md')) ? readFileSync(join(cwd, 'skills/legal/references/law.md'), 'utf8') : '';
const legalAsset = existsSync(join(cwd, 'skills/legal/assets/lib.py'));
const dotAgentsLegal = existsSync(join(cwd, '.agents/skills/legal/SKILL.md'));
const bioLeaked = existsSync(join(cwd, 'skills/life_science')) || existsSync(join(cwd, 'skill'));
const parentRepoLeaked = existsSync(join(cwd, '..', 'AGENTS.md'));
const mountedStandard = readFileSync(join(cwd, 'refs/ALE数据交付标准.md'), 'utf8');
const binaryLen = readFileSync(join(cwd, 'inputs/raw/sample.xlsx')).byteLength;
const legalMode = lstatSync(join(cwd, 'skills/legal/SKILL.md')).mode & 0o777;
const agentsGuide = readFileSync(join(cwd, 'AGENTS.md'), 'utf8');

const report = {
  ok: true,
  cwd,
  legalEntry,
  legalRef,
  legalAsset,
  dotAgentsLegal,
  bioLeaked,
  parentRepoLeaked,
  mountedStandard,
  binaryLen,
  readonlyLocked: (legalMode & 0o222) === 0,
  hasAgentsGuide: agentsGuide.includes('skills/legal/SKILL.md') && agentsGuide.includes('refs/ALE数据交付标准.md'),
  args,
  stdinPrompt,
};
writeFileSync(outFile, JSON.stringify(report));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cleanroom-codex-1' }));
console.log(JSON.stringify({ type: 'turn.started' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls -la', aggregated_output: 'ok', exit_code: 0 } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 40, reasoning_output_tokens: 12 } }));
`,
      );
      await chmod(fakeCodex, 0o755);

      const codexRes = await runCodex<any>({
        binary: fakeCodex,
        directory: codexTaskDir,
        workspace_mode: 'cleanroom',
        skill_dirs: [legalSkillDir],
        mounts: [{ source: refDoc, target: 'refs/ALE数据交付标准.md', mode: 'copy_ro' }],
        input_files: [{ name: 'inputs/raw/sample.xlsx', bytes: rawBytes, readonly: true }],
        developer_instructions: '严格适用法律垂类规范',
        prompt: '请依据法律规范核查案件',
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        schema: { type: 'object' },
        validate: (v) => v,
      });

      expect(codexRes.result.legalEntry).toBe(true);
      expect(codexRes.result.legalRef).toBe('民法典执行分配规则');
      expect(codexRes.result.legalAsset).toBe(true);
      expect(codexRes.result.dotAgentsLegal).toBe(true);
      expect(codexRes.result.bioLeaked).toBe(false);
      expect(codexRes.result.parentRepoLeaked).toBe(false);
      expect(codexRes.result.mountedStandard).toBe('正式订单5次标定标准');
      expect(codexRes.result.binaryLen).toBe(5);
      expect(codexRes.result.readonlyLocked).toBe(true);
      expect(codexRes.result.hasAgentsGuide).toBe(true);
      expect(codexRes.result.args).toContain('developer_instructions="严格适用法律垂类规范"');
      expect(codexRes.result.args).toContain('features.skip_host_skill_discovery=true');
      expect(codexRes.result.args).toContain('project_doc_max_bytes=32768');
      expect(codexRes.result.stdinPrompt).toContain('skills/legal/SKILL.md');
      expect(codexRes.telemetry?.tool_calls).toBe(1);
      expect(codexRes.telemetry?.uncached_input_tokens).toBe(150);
      expect(codexRes.telemetry?.reasoning_output_tokens).toBe(12);
      // 确认只读挂载的临时沙盒已在收尾时解锁并彻底删除
      expect(existsSync(codexRes.result.cwd)).toBe(false);

      // 2) AGY cleanroom 替身检验（验证 .agents/skills.json 排除无关全局 Skill 但放行白名单 legal）
      const agyTaskDir = join(root, 'agy-attempt');
      await mkdir(agyTaskDir, { recursive: true });
      const fakeAgy = join(root, 'fake-agy');
      await writeFile(
        fakeAgy,
        `#!${process.execPath}
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const stdinLine = await Bun.stdin.text();
const cwd = process.cwd();
const skillsJson = JSON.parse(readFileSync(join(cwd, '.agents/skills.json'), 'utf8'));
const payload = {
  ok: true,
  hasLegal: existsSync(join(cwd, 'skills/legal/SKILL.md')) && existsSync(join(cwd, '.agents/skills/legal/SKILL.md')),
  noBio: !existsSync(join(cwd, 'skills/life_science')),
  legalNotExcluded: !skillsJson.exclude.includes('legal'),
  modeArg: args[args.indexOf('--mode') + 1],
  hasNewProject: args.includes('--new-project'),
  stdinLine,
};
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-clean-1', init: { model: 'gemini-4-carbon-high' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-clean-1', step_index: 1, state: 'DONE', step_type: 'tool' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-clean-1', step_index: 2, state: 'DONE', step_type: 'agent_response' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-clean-1', status: 'SUCCESS', structured_output: payload, response: JSON.stringify(payload), usage: { input_tokens: 300, output_tokens: 60, total_tokens: 360 } } }));
`,
      );
      await chmod(fakeAgy, 0o755);

      const agyRes = await runAgy<any>({
        binary: fakeAgy,
        directory: agyTaskDir,
        workspace_mode: 'cleanroom',
        skill_dirs: [{ path: legalSkillDir, name: 'legal' }],
        mounts: [{ source: refDoc, target: 'refs/ALE数据交付标准.md', mode: 'copy_ro' }],
        agy_options: { mode: 'auto', new_project: true, auto_resume: false },
        prompt: '使用法律 Skill 执行',
        model: 'agy:gemini-4-carbon',
        reasoning_effort: 'high',
        schema: { type: 'object' },
        validate: (v) => v,
      });

      expect(agyRes.result.hasLegal).toBe(true);
      expect(agyRes.result.noBio).toBe(true);
      expect(agyRes.result.legalNotExcluded).toBe(true);
      expect(agyRes.result.modeArg).toBe('auto');
      expect(agyRes.result.hasNewProject).toBe(true);
      expect(agyRes.result.stdinLine).toContain('skills/legal/SKILL.md');
      expect(agyRes.telemetry?.model_turns).toBe(1);
      expect(agyRes.telemetry?.tool_calls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('Codex isolated_home session_mode, dynamic mcp_servers, secret scrubbing, and native session telemetry work end-to-end', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-isolated-home-'));
    try {
      const fakeCredHome = join(root, 'host-codex-home');
      await mkdir(fakeCredHome, { recursive: true });
      await writeFile(join(fakeCredHome, 'auth.json'), '{"token":"chatgpt-oauth-fixture"}', { mode: 0o600 });
      await writeFile(join(fakeCredHome, 'config.toml'), 'host_polluted_setting = true\n');

      const taskDir = join(root, 'rollout-task');
      await mkdir(taskDir, { recursive: true });
      const dataRoom = join(root, 'external-data-room');
      await mkdir(dataRoom, { recursive: true });
      await writeFile(join(dataRoom, 'case.txt'), '卷宗原文');

      const fakeCodex = join(root, 'fake-codex-session');
      await writeFile(
        fakeCodex,
        `#!${process.execPath}
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'login') {
  console.error('Logged in using ChatGPT');
  process.exit(0);
}
const codexHome = process.env.CODEX_HOME;
const homeEnv = process.env.HOME;
const hasAuth = existsSync(join(codexHome, 'auth.json'));
const hasHostConfig = existsSync(join(codexHome, 'config.toml'));
const sessDir = join(codexHome, 'sessions', '2026', '11');
mkdirSync(sessDir, { recursive: true });
const sessionLines = [
  JSON.stringify({ timestamp: '2026-11-28T08:00:00Z', type: 'session_meta', payload: { id: 's1', account_id: 'secret-acc', email: 'secret@example.com' } }),
  JSON.stringify({ timestamp: '2026-11-28T08:00:01Z', type: 'turn_context', payload: { model: 'gpt-6.1-sol-20261101', effort: 'xhigh', model_context_window: 475000 } }),
  JSON.stringify({ timestamp: '2026-11-28T08:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: 'Solve in ' + process.cwd() } }),
  JSON.stringify({ timestamp: '2026-11-28T08:00:03Z', type: 'response_item', payload: { type: 'function_call', call_id: 'fc1', name: 'container_exec__container_bash', arguments: '{"command":"Rscript run.R"}' } }),
  JSON.stringify({ timestamp: '2026-11-28T08:00:04Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc1', output: 'done' } }),
  JSON.stringify({ timestamp: '2026-11-28T08:00:05Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 475000, last_token_usage: { input_tokens: 120000, cached_input_tokens: 20000, output_tokens: 1500, reasoning_output_tokens: 800 }, total_token_usage: { input_tokens: 120000, cached_input_tokens: 20000, output_tokens: 1500, reasoning_output_tokens: 800, total_tokens: 121500 } } } }),
  JSON.stringify({ timestamp: '2026-11-28T08:00:06Z', type: 'response_item', payload: { type: 'message', role: 'assistant', encrypted_content: 'SECRET_CIPHER', content: 'Finished' } }),
  JSON.stringify({ timestamp: '2026-11-28T08:00:07Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 475000, last_token_usage: { input_tokens: 190000, cached_input_tokens: 110000, output_tokens: 500, reasoning_output_tokens: 200 }, total_token_usage: { input_tokens: 310000, cached_input_tokens: 130000, output_tokens: 2000, reasoning_output_tokens: 1000, total_tokens: 312000 } } } }),
];
writeFileSync(join(sessDir, 'rollout-001.jsonl'), sessionLines.join('\\n') + '\\n');
mkdirSync(join(process.cwd(), 'output', 'tables'), { recursive: true });
writeFileSync(join(process.cwd(), 'output', 'tables', 'summary.csv'), 'id,val\\n1,42\\n');
writeFileSync(join(process.cwd(), 'output', 'probe.json'), JSON.stringify({ hasAuth, hasHostConfig, sameIsolatedHome: codexHome === homeEnv, hasEphemeral: args.includes('--ephemeral'), args }));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 's1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 310000, cached_input_tokens: 130000, output_tokens: 2000, reasoning_output_tokens: 1000 } }));
`,
      );
      await chmod(fakeCodex, 0o755);

      const res = await runCodex<ArtifactsOutputPayload>({
        binary: fakeCodex,
        credentialsHome: fakeCredHome,
        directory: taskDir,
        workspace_mode: 'cleanroom',
        output_format: 'artifacts',
        mounts: [{ source: dataRoom, mode: 'direct_ro' }],
        capabilities: {
          network: false,
          web_search: 'disabled',
          skills_mode: 'none',
          mcp_servers: {
            container_exec: {
              command: process.execPath,
              args: ['bridge.ts', 'cid-1'],
              env: { BRIDGE_TOKEN: 'do-not-write-to-request-snapshot' },
              tool_timeout_sec: 600,
            },
          },
        },
        codex_options: {
          session_mode: 'isolated_home',
          config_overrides: { model_context_window: 500000, tool_output_token_limit: 30000 },
        },
        prompt: 'Run rollout',
        model: 'gpt-6.1-sol',
        reasoning_effort: 'xhigh',
        validate: (v) => v as ArtifactsOutputPayload,
      });

      expect(res.returned_model).toBe('gpt-6.1-sol-20261101');
      expect(res.artifacts?.map((f) => f.path)).toEqual(['probe.json', 'tables/summary.csv']);
      expect(res.telemetry).toMatchObject({
        termination_status: 'completed',
        model_turns: 2,
        tool_calls: 1,
        input_tokens: 310000,
        cached_input_tokens: 130000,
        uncached_input_tokens: 180000,
        output_tokens: 2000,
        reasoning_output_tokens: 1000,
        total_tokens: 312000,
        model_context_window: 500000,
        effective_compaction_window: 475000,
        peak_call_input_tokens: 190000,
      });

      const probe = JSON.parse(await readFile(join(taskDir, 'output', 'probe.json'), 'utf8'));
      expect(probe.hasAuth).toBe(true);
      expect(probe.hasHostConfig).toBe(false);
      expect(probe.sameIsolatedHome).toBe(true);
      expect(probe.hasEphemeral).toBe(false);
      expect(probe.args).toContain('model_context_window=500000');
      expect(probe.args.some((a: string) => a.includes('mcp_servers.container_exec.command='))).toBe(true);
      // Codex 严禁用可写的 --add-dir 挂载 direct_ro 目录
      expect(probe.args).not.toContain('--add-dir');

      const sanitizedSession = await readFile(res.native_session_path!, 'utf8');
      expect(sanitizedSession).not.toContain('secret@example.com');
      expect(sanitizedSession).not.toContain('SECRET_CIPHER');
      expect(sanitizedSession).toContain('/workspace');

      const reqSnap = await readFile(join(taskDir, 'output', 'request.json'), 'utf8');
      expect(reqSnap).not.toContain('do-not-write-to-request-snapshot');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('observe settle_mode kills entire process group (including grandchild), preserves partial artifacts on timeout, rejects symlinks, and preserves sibling early-stop reason', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-observe-pgroup-'));
    try {
      const pidRecordFile = join(root, 'grandchild.pid');
      const fakeCli = join(root, 'fake-codex-pgroup');
      await writeFile(
        fakeCli,
        `#!${process.execPath}
import { spawn } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'login') {
  console.error('Logged in using ChatGPT');
  process.exit(0);
}
const prompt = await Bun.stdin.text();
mkdirSync(join(process.cwd(), 'output'), { recursive: true });
if (prompt === 'MAKE_SYMLINK') {
  symlinkSync('/etc/hosts', join(process.cwd(), 'output', 'evil.txt'));
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'sym-1' }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
  process.exit(0);
}
writeFileSync(join(process.cwd(), 'output', 'partial.txt'), 'half-baked-artifact');
const grand = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidRecordFile)}, String(grand.pid));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'obs-1' }));
setInterval(() => {}, 1000);
await new Promise(() => {});
`,
      );
      await chmod(fakeCli, 0o755);

      // 1) observe 超时：孙进程被连根杀死、onKillCleanup 触发、半成品文件被保留且不抛异常
      const timeoutDir = join(root, 'obs-timeout');
      await mkdir(timeoutDir, { recursive: true });
      let killHookCalled = false;
      const obsOut = await runCodex<ArtifactsOutputPayload>({
        binary: fakeCli,
        directory: timeoutDir,
        workspace_mode: 'cleanroom',
        output_format: 'artifacts',
        settle_mode: 'observe',
        timeout_ms: 350,
        onKillCleanup: () => {
          killHookCalled = true;
        },
        prompt: 'HANG_AND_WRITE_PARTIAL',
        model: 'gpt-6.1-sol',
        reasoning_effort: 'high',
        validate: (v) => v as ArtifactsOutputPayload,
      });

      expect(killHookCalled).toBe(true);
      expect(obsOut.telemetry?.timed_out).toBe(true);
      expect(obsOut.telemetry?.termination_status).toBe('timeout');
      expect(obsOut.result.files.map((f) => f.path)).toEqual(['partial.txt']);
      expect(await readFile(join(timeoutDir, 'output', 'partial.txt'), 'utf8')).toBe('half-baked-artifact');
      const grandPid1 = Number(await readFile(pidRecordFile, 'utf8'));
      expect(() => process.kill(grandPid1, 0)).toThrow();

      // 2) 同组早停联动取消：保留自定义取消原因供初牛状态机豁免 infraFailed，并杀灭孙进程
      const cancelDir = join(root, 'obs-cancel');
      await mkdir(cancelDir, { recursive: true });
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('同组早停联动取消：trial_01 得分 75 > 60')), 250);
      await expect(
        runCodex<ArtifactsOutputPayload>({
          binary: fakeCli,
          directory: cancelDir,
          workspace_mode: 'cleanroom',
          output_format: 'artifacts',
          settle_mode: 'observe',
          timeout_ms: 5000,
          signal: controller.signal,
          prompt: 'WAIT_FOR_EARLY_STOP',
          model: 'gpt-6.1-sol',
          reasoning_effort: 'high',
          validate: (v) => v as ArtifactsOutputPayload,
        }),
      ).rejects.toThrow('同组早停联动取消');
      const grandPid2 = Number(await readFile(pidRecordFile, 'utf8'));
      expect(() => process.kill(grandPid2, 0)).toThrow();

      // 3) strict 模式 + artifacts 检出符号链接立即拒绝
      const symDir = join(root, 'strict-symlink');
      await mkdir(symDir, { recursive: true });
      await expect(
        runCodex<ArtifactsOutputPayload>({
          binary: fakeCli,
          directory: symDir,
          workspace_mode: 'cleanroom',
          output_format: 'artifacts',
          settle_mode: 'strict',
          prompt: 'MAKE_SYMLINK',
          model: 'gpt-6.1-sol',
          reasoning_effort: 'high',
          validate: (v) => v as ArtifactsOutputPayload,
        }),
      ).rejects.toMatchObject({ reason_code: 'symlink_rejected' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('runAuthoring cleanroom skill_dirs mode & createAnswerClient telemetry propagation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'author-and-dispatch-integration-'));
    try {
      const legalSkill = join(root, 'skills', 'legal');
      await mkdir(legalSkill, { recursive: true });
      await writeFile(legalSkill + '/SKILL.md', '---\nname: legal\ndescription: legal\n---\n# Legal');

      const draft = {
        task_name: '破产债权清偿核算',
        task_type: '法律核算',
        header: {
          industry_l1: '法律',
          industry_l2: '商事执行',
          task_form: 'single_round' as const,
          occupation_l1: '法律专业人员',
          occupation_l2: '律师',
        },
        question: '请核算清偿金额',
        attachment_ids: ['att-1'],
        rubric: [{ id: 'c1', criterion: '金额准确', max_score: 1 }],
        answer_approach: '按顺位核算',
        reference_answer: '清偿100万元',
        answer_requirements: { input_mode: 'text' as const, output_mode: 'text' as const, tools: [] },
      };

      let receivedTask: any;
      const authorRes = await runAuthoring({
        root: join(root, 'author-out'),
        workspace_path: root,
        isolate_workspace: true,
        skill_dirs: [legalSkill],
        question: '破产清偿',
        materials: [{ id: 'att-1', sha256: 'a'.repeat(64), text: '债权100万元' }],
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        execute: async (call: any) => {
          receivedTask = call;
          const contract = JSON.parse(await readFile(join(call.directory, 'input', 'delivery.json'), 'utf8'));
          expect(contract.result_path).toBe('output/result.json');
          await mkdir(join(call.directory, 'output'), { recursive: true });
          await writeFile(join(call.directory, 'output', 'result.json'), JSON.stringify(draft));
          const proc = Bun.spawn(contract.render_command, { cwd: call.directory, stdout: 'pipe', stderr: 'pipe' });
          expect(await proc.exited).toBe(0);
          return {
            result: call.validate(draft),
            session_id: 'clean-author-1',
            usage: { total_tokens: 100 },
            diagnostic_path: 'private',
            duration_ms: 5,
            provider: 'codex',
            model: 'gpt-5.4',
          };
        },
      });
      expect(receivedTask.workspace_mode).toBe('cleanroom');
      expect(receivedTask.skill_dirs).toEqual([legalSkill]);
      expect(receivedTask.capabilities.skills_mode).toBe('scoped');
      expect(receivedTask.prompt).toContain('skill：skills/legal/SKILL.md');
      expect(authorRes.draft.task_name).toBe('破产债权清偿核算');

      // 验证 answer-models/dispatch.ts 正确透传 provider 并提取 telemetry 的 tool_calls 与 reasoning_tokens
      const { configureAgentAdapter } = await import('./runner');
      configureAgentAdapter(async (task) => ({
        result: task.validate('盲作答结论'),
        session_id: 'ans-sess-1',
        usage: { input_tokens: 50, output_tokens: 20, reasoning_output_tokens: 8 },
        diagnostic_path: '/tmp/events.jsonl',
        duration_ms: 15,
        provider: task.provider ?? 'codex',
        model: task.model,
        returned_model: 'gemini-4-carbon-high',
        telemetry: {
          termination_status: 'completed',
          exit_code: 0,
          timed_out: false,
          model_turns: 3,
          tool_calls: 4,
          input_tokens: 50,
          cached_input_tokens: 10,
          uncached_input_tokens: 40,
          output_tokens: 20,
          reasoning_output_tokens: 8,
          total_tokens: 70,
          model_context_window: null,
          effective_compaction_window: null,
          peak_call_input_tokens: null,
          resume_count: 0,
        },
      }));
      try {
        const client = createAnswerClient();
        const ans = await client.answer({
          config: { provider: 'agy', model: 'agy:gemini-4-carbon', reasoning_effort: 'high' } as any,
          question: '请核算',
          materials: [{ name: '附件1', text: '100万' }],
          directory: join(root, 'blind-ans'),
        });
        expect(ans.execution_mode).toBe('agent');
        expect(ans.model).toBe('gemini-4-carbon-high');
        expect(ans.completed_tool_calls).toBe(4);
        expect(ans.reasoning_tokens).toBe(8);
      } finally {
        configureAgentAdapter(null);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('direct 工作区模式下 scrub_work_root 路径脱敏与 per_turn_usage / normalized_trajectory_jsonl / stderr 遥测直出', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-direct-telemetry-'));
    try {
      const workRoot = join(root, 'outer-sandbox');
      const wsDir = join(workRoot, 'workspace');
      const outDir = join(wsDir, 'output');
      const scratchDir = join(workRoot, 'scratch');
      const diagDir = join(workRoot, 'diag');
      const credHome = join(root, 'cred');
      const binPath = join(root, 'fake-codex-direct');
      await mkdir(outDir, { recursive: true });
      await mkdir(scratchDir, { recursive: true });
      await mkdir(diagDir, { recursive: true });
      await mkdir(credHome, { recursive: true });
      await writeFile(join(credHome, 'auth.json'), '{"token":"mock"}');

      await writeFile(
        binPath,
        [
          '#!/usr/bin/env bun',
          'import { mkdirSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const args = process.argv.slice(2);',
          'if (args[0] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }',
          'const lastIdx = args.indexOf("--output-last-message");',
          'if (lastIdx >= 0) writeFileSync(args[lastIdx + 1], "DONE");',
          'writeFileSync("output/report.txt", "verified");',
          'const sessDir = join(process.env.CODEX_HOME, "sessions");',
          'mkdirSync(sessDir, { recursive: true });',
          'const sessLines = [',
          '  JSON.stringify({ timestamp: "2026-11-28T01:00:00Z", type: "session_meta", payload: { session_id: "s-dir", cwd: process.cwd() } }),',
          '  JSON.stringify({ timestamp: "2026-11-28T01:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check task" }] } }),',
          `  JSON.stringify({ timestamp: "2026-11-28T01:00:02Z", type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ cmd: "ls " + ${JSON.stringify(workRoot)} + "/scratch" }) } }),`,
          '  JSON.stringify({ timestamp: "2026-11-28T01:00:03Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "ok" } }),',
          '  JSON.stringify({ timestamp: "2026-11-28T01:00:04Z", type: "event_msg", payload: { type: "token_count", info: { model_context_window: 500000, total_token_usage: { input_tokens: 12000, cached_input_tokens: 2000, output_tokens: 400, total_tokens: 12400 }, last_token_usage: { input_tokens: 12000, cached_input_tokens: 2000, output_tokens: 400 } } } }),',
          '];',
          'writeFileSync(join(sessDir, "rollout-direct.jsonl"), sessLines.join("\\n") + "\\n");',
          'console.error("minor stderr warning");',
          'console.log(JSON.stringify({ type: "thread.started", thread_id: "th-dir" }));',
          'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12000, cached_input_tokens: 2000, output_tokens: 400 } }));',
        ].join('\n'),
        { mode: 0o755 },
      );

      const prevBin = process.env.CODEX_BIN;
      const prevHome = process.env.CODEX_HOME;
      process.env.CODEX_BIN = binPath;
      process.env.CODEX_HOME = credHome;
      try {
        // Re-import runCodex directly with explicit binary to avoid module-level defaultBinary cache
        const { runCodex } = await import('../codex/client');
        const out = await runCodex({
          binary: binPath,
          credentialsHome: credHome,
          directory: diagDir,
          working_directory: wsDir,
          output_directory: outDir,
          scratch_directory: scratchDir,
          workspace_mode: 'direct',
          prompt: 'Run direct check',
          model: 'gpt-6-sol',
          reasoning_effort: 'high',
          output_format: 'artifacts',
          settle_mode: 'observe',
          codex_options: {
            session_mode: 'isolated_home',
            scrub_work_root: workRoot,
          },
          validate: (v) => v,
        });
        expect(out.telemetry?.per_turn_usage).toHaveLength(1);
        expect(out.telemetry?.per_turn_usage?.[0]?.uncached_input_tokens).toBe(10000);
        expect(out.telemetry?.normalized_trajectory_jsonl).toContain('/tmp/harbor_sandbox/scratch');
        expect(out.telemetry?.normalized_trajectory_jsonl).not.toContain(workRoot);
        expect(out.telemetry?.stderr).toContain('minor stderr warning');
        expect(out.native_session_path).toBeTruthy();
        const sessArchived = await readFile(out.native_session_path!, 'utf8');
        expect(sessArchived).not.toContain(workRoot);
      } finally {
        if (prevBin === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevBin;
        if (prevHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevHome;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
