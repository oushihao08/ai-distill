/**
 * 职责：测试 ALE 新版订单交付标准核心原语（order-v2.ts）与 formal_5 策略状态机（calibrate-8plus1.ts）。
 * 验证边界：纯本地单元与临时目录沙盒验证，不调用大模型 API，不修改项目规则或数据库。
 */
import { describe, expect, spyOn, test } from 'bun:test';
import * as calibration from './order-v2-calibrate';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAsyncCmd, sha256Hex } from './contracts';
import {
  extractGraderMappingSymbols,
  isGraderMappingPresentInGradePy,
  resolveGraderMappingSymbol,
} from './verify-task';
import {
  deliverFromWorkbench,
  extractRawTopLevelJsonMember,
  materializeAleTaskFromDraft,
  resolveAleTaskIdFromDraft,
  writeAleRightsFiles,
} from './delivery';
import {
  auditOrderV2DeliveryReadiness,
  auditOrderV2RuntimeEvidence,
  readOrderV2BucketRuns,
  createOrderV2EvidenceBinding,
  buildOrderV2BatchPackage,
  buildOrderV2TaskToml,
  buildOrderV2TestSh,
  classifyProfessionalSoftware,
  compareAsciiCodepoint,
  convertCodexEventsToV2Messages,
  countCl100kLogicalTokens,
  countProfessionalSoftwareCalls,
  ensureOrderV2TaskEvidence,
  evaluateOrderV2BuyerMetrics,
  finalizeOrderV2SingleTaskPackage,
  hasSubstantiveSolveScript,
  instruction5GramJaccard,
  normalizeOrderV2EnvironmentDockerfile,
  normalizeOrderV2TaskCard,
  normalizeOrderV2TaskToml,
  ORDER_V2_REQUIRED_EVIDENCE_FILES,
  runOrderV2ContainerSmokeCheck,
  synthesizeOrderV2TestsDockerfile,
  walkRegularFiles,
} from './order-v2';
import {
  buildLockedContainerExecArgs,
  createHeadTailCollector,
  MAX_OUTPUT_BYTES,
  truncateUtf8Buffer,
} from './container-mcp-bridge';
import {
  regradeOrderV2SavedRun,
  resolveOrderV2DeclaredSoftware,
  summarizeOrderV2TaskCardSoftware,
} from './order-v2-calibrate';
import { verifyTaskDirectory } from './verify-task';
import {
  buildAleCalibrationRepairEvaluation,
  planAleCalibrationSubRuns,
  resolveAleCalibrationPolicy,
} from '../custom-steps/calibrate-8plus1';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const BATCH_PKG_CLI = join(SCRIPTS_DIR, 'batch-package.ts');

/** Synthetic typed receipts for isolated package-consumer tests, never business execution evidence. */
async function seedMockRuntimeReceipts(taskDir: string) {
  const card = JSON.parse(await readFile(join(taskDir,'task_card.json'),'utf8'));
  const recordedImages = await readFile(join(taskDir,'images.json'),'utf8').then(raw => JSON.parse(raw)).catch(() => null);
  const recordedAgentImg = typeof recordedImages?.clean_build?.agent?.image === 'string' ? recordedImages.clean_build.agent.image : null;
  const recordedVerifierImg = typeof recordedImages?.clean_build?.verifier?.image === 'string' ? recordedImages.clean_build.verifier.image : null;
  const binding = await createOrderV2EvidenceBinding(taskDir, {
    agentImageDigest: recordedAgentImg ?? `sha256:${'a'.repeat(64)}`,
    verifierImageDigest: recordedVerifierImg ?? `sha256:${'b'.repeat(64)}`,
  });
  await mkdir(join(taskDir,'evidence'),{recursive:true});
  const write = (name: string, data: unknown) => writeFile(join(taskDir,`evidence/${name}.json`),JSON.stringify(data));
  await write('preflight',{binding,all_passed:true,empty_reward:0,references:[1,2,3].map(run => ({run,reward:1,solve_exit_code:0,grade_exit_code:0}))});
  const software = classifyProfessionalSoftware(card.software ?? card.software_and_tools ?? [],card.requiredSystemPackages);
  await write('software_gate',{binding,all_passed:true,software_checks:software.map(sw => ({name:sw.name,verify_passed:true,removal_test_passed:true,restored_reference_reward:1}))});
  await write('negative_controls',{binding,all_passed:true,probes:[{probe:'empty',expected_reward:0,observed_reward:0,passed:true}]});
  const {readdir} = await import('node:fs/promises');
  for (const entry of await readdir(join(taskDir,'trajectories'),{withFileTypes:true})) {
    if (!entry.isDirectory()) continue;
    const path=join(taskDir,'trajectories',entry.name,'metadata.json');
    const meta=JSON.parse(await readFile(path,'utf8'));
    meta.verifier={...meta.verifier,reward:meta.verifier?.reward ?? meta.reward ?? (meta.success ? 1:0),binding};
    await writeFile(path,JSON.stringify(meta));
  }
  await ensureOrderV2TaskEvidence({taskDir});
}

function buildRealisticCalibrationMessages(
  userPrompt: string,
  profCmd = 'Rscript -e "print(950000)"',
  callCount = 12,
) {
  const bigChunk = 'Exit code: 0\n' + 'row_idx=1001 audited_val=950000.00 status=verified_ok\n'.repeat(1200);
  const msgs: any[] = [
    {
      role: 'system',
      content:
        'Complete the supplied task in the ALE Linux sandbox. Run task commands only via the ale_container run_shell tool. Its work directory is /workspace. Keep every deliverable in /workspace/submission.',
      step_loss_mask: 0,
    },
    { role: 'user', content: userPrompt, step_loss_mask: 0 },
  ];
  for (let c = 1; c <= callCount; c += 1) {
    const cmd = c <= 7 ? profCmd : `python3 -c "print('step_${c}')"`;
    msgs.push({
      role: 'assistant',
      content: '',
      ...(c === 1 ? { reasoning_content: 'Inspecting readonly dataset under /workspace/data first.' } : {}),
      tool_calls: [
        {
          id: `call_${c}`,
          type: 'function',
          function: { name: 'ale_container/run_shell', arguments: JSON.stringify({ command: cmd }) },
        },
      ],
      step_loss_mask: 1,
    });
    msgs.push({
      role: 'tool',
      tool_call_id: `call_${c}`,
      content: JSON.stringify({
        content: [{ type: 'text', text: c <= 10 ? bigChunk : 'Exit code: 0\nOK\n' }],
        structured_content: null,
      }),
      step_loss_mask: 0,
    });
  }
  msgs.push({
    role: 'assistant',
    content: 'All deliverables verified and written to /workspace/submission.',
    step_loss_mask: 1,
  });
  return msgs;
}

describe('ALE Order v2 contracts & formal_5 state machine', () => {
  test('cl100k_base logical token count & Chinese/English 5-gram Jaccard', () => {
    const msgs = [
      { role: 'user' as const, content: '请使用 R 和 flowCore 完成细胞门控与线性补偿分析。', step_loss_mask: 0 as const },
      {
        role: 'assistant' as const,
        content: null,
        reasoning_content: null,
        tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'container_bash', arguments: '{"command":"Rscript run.R"}' } }],
        step_loss_mask: 1 as const,
      },
      { role: 'tool' as const, tool_call_id: 'c1', name: 'container_bash', content: 'OK done', step_loss_mask: 0 as const },
    ];
    const tok = countCl100kLogicalTokens(msgs);
    expect(tok.tokenizer).toBe('cl100k_base');
    expect(tok.total_tokens).toBeGreaterThan(20);
    expect(tok.per_role.user).toBeGreaterThan(10);

    // Legitimate >=1000-bp FASTA DNA/protein sequences must NOT be stripped, whereas valid data:image/...;base64 URIs ARE stripped!
    const fastaSeq = '>sp|P02769|ALBU_BOVIN\n' + 'ATGCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGA'.repeat(24);
    const pngDataUri = 'data:image/png;base64,iVBORw0KGgo' + 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkw'.repeat(4) + '==';
    const fastaTok = countCl100kLogicalTokens([{ role: 'tool', content: fastaSeq }]);
    const fastaPlusImgTok = countCl100kLogicalTokens([{ role: 'tool', content: `${fastaSeq}\n${pngDataUri}` }]);
    expect(fastaTok.total_tokens).toBeGreaterThan(150);
    expect(fastaTok.image_segments_excluded).toBe(0);
    expect(fastaPlusImgTok.image_segments_excluded).toBe(1);
    expect(Math.abs(fastaPlusImgTok.total_tokens - fastaTok.total_tokens)).toBeLessThanOrEqual(2);

    const a = '本任务要求使用 Bioconductor flowCore 读取流式样本并计算供体级双门配对净差与多重检验。';
    const b = '本任务要求使用 Bioconductor flowCore 读取流式样本并计算供体级双门配对净差与多重检验。';
    const c = '本案件涉及不动产多顺位最高额抵押权封顶溢出与跨案执行参与分配方案清算。';
    expect(instruction5GramJaccard(a, b)).toBeCloseTo(1.0, 5);
    expect(instruction5GramJaccard(a, c)).toBeLessThan(0.1);
  });

  test('professional software blacklist & word-boundary call counting (multi-tool single call counts once)', () => {
    const software = [
      { name: 'Python', version: '3.12' },
      { name: 'NumPy', version: '2.1' },
      { name: 'R / Bioconductor flowCore', version: '4.3', executables: ['Rscript'], module_names: ['flowCore'], native_extensions: ['.fcs'] },
      { name: 'LibreOffice', version: '7.6', executables: ['soffice'] },
    ];
    const prof = classifyProfessionalSoftware(software, ['python3', 'python3-numpy', 'r-bioc-flowcore', 'libreoffice']);
    expect(prof.map((p) => p.name)).toEqual(['R / Bioconductor flowCore', 'LibreOffice']);

    const msgs = [
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [
          { id: '1', type: 'function' as const, function: { name: 'container_bash', arguments: '{"command":"Rscript -e \\"library(flowCore)\\" && soffice --headless --convert-to pdf a.xlsx"}' } },
          { id: '2', type: 'function' as const, function: { name: 'container_bash', arguments: '{"command":"python3 -c \\"print(1)\\""}' } },
          { id: '3', type: 'function' as const, function: { name: 'container_bash', arguments: '{"command":"Rscript analyze.R data.fcs"}' } },
        ],
        step_loss_mask: 1 as const,
      },
    ];
    const stats = countProfessionalSoftwareCalls(msgs, software);
    expect(stats.allToolCalls).toBe(3);
    expect(stats.totalCalls).toBe(2); // call 1 mentions both Rscript & soffice -> counts once! call 2 python -> 0; call 3 -> 1
    expect(stats.perSoftware['R / Bioconductor flowCore']).toBe(2);
    expect(stats.perSoftware['LibreOffice']).toBe(1);

    // Verify Life-Health & Manufacturing string software declarations resolve exact Linux CLI verify_command & call counts
    const multiDomainSw = [
      'Subread 2.0.6',
      'NCBI BLAST+ 2.15.0+',
      'Scanpy 1.10.2',
      '3D Slicer 5.0.3',
      'matRad 3.2.2',
      'Yosys 0.64',
      'SymbiYosys 0.64',
      'EQY 0.64',
      'Ngspice 36',
      'FreeCAD 1.1.3',
      'CalculiX 2.23',
      'LinuxCNC RS274 2.9.10',
      'EnergyPlus 22.1.0',
      'FDS 6.10.1',
    ];
    const multiProf = classifyProfessionalSoftware(multiDomainSw);
    expect(multiProf.map((p) => p.verify_command)).toEqual([
      'command -v featureCounts',
      'command -v blastn',
      'command -v scanpy || command -v scanpy-python',
      'command -v PythonSlicer',
      'command -v octave-cli',
      'command -v yosys',
      'command -v sby',
      'command -v eqy',
      'command -v ngspice',
      'command -v freecadcmd',
      'command -v ccx',
      'command -v rs274',
      'command -v energyplus',
      'command -v fds',
    ]);
    const mfgBioMsgs = [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          { id: 'm1', type: 'function' as const, function: { name: 'ale_container/run_shell', arguments: '{"command":"featureCounts -a g.gtf -o c.tsv a.bam"}' } },
          { id: 'm2', type: 'function' as const, function: { name: 'ale_container/run_shell', arguments: '{"command":"blastp -query q.fa -db ref -outfmt 6"}' } },
          { id: 'm3', type: 'function' as const, function: { name: 'ale_container/run_shell', arguments: '{"command":"scanpy-python run_qc.py"}' } },
          { id: 'm4', type: 'function' as const, function: { name: 'ale_container/run_shell', arguments: '{"command":"ngspice -b rail.cir -o sim.log"}' } },
          { id: 'm5', type: 'function' as const, function: { name: 'ale_container/run_shell', arguments: '{"command":"freecadcmd check_step.py && rs274 -g part.ngc"}' } },
        ],
        step_loss_mask: 1 as const,
      },
    ];
    const mfgBioStats = countProfessionalSoftwareCalls(mfgBioMsgs, multiDomainSw);
    expect(mfgBioStats.totalCalls).toBe(5);
    expect(mfgBioStats.perSoftware['Subread 2.0.6']).toBe(1);
    expect(mfgBioStats.perSoftware['NCBI BLAST+ 2.15.0+']).toBe(1);
    expect(mfgBioStats.perSoftware['Scanpy 1.10.2']).toBe(1);
    expect(mfgBioStats.perSoftware['Ngspice 36']).toBe(1);
    expect(mfgBioStats.perSoftware['FreeCAD 1.1.3']).toBe(1);
    expect(mfgBioStats.perSoftware['LinuxCNC RS274 2.9.10']).toBe(1);

    const extraSw = classifyProfessionalSoftware(
      ['AmberTools 23', 'Ngspice 36', 'Connectome Workbench 2.1.0'],
      ['ambertools-23', 'ngspice=36+ds-1', 'connectome-workbench-2.1.0'],
    );
    expect(extraSw[0]?.version).toBe('23');
    expect(extraSw[1]?.version).toBe('36');
    expect(extraSw[2]?.identifiers).toEqual(['wb_command']);
  });

  test('Codex event conversion preserves system+user prompts, ale_container/run_shell, MCP transport JSON, step_loss_mask, and zero nulls', () => {
    const raw = [
      JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', id: 'm1', server: 'container_exec', tool: 'container_bash', arguments: { command: 'glpsol --lp m.lp' }, result: { content: [{ type: 'text', text: 'Exit code: 0\nOPTIMAL' }] } } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }),
    ].join('\n');
    const { messages, sandboxToolCalls, reasoningExposed } = convertCodexEventsToV2Messages({
      rawEventsJsonl: raw,
      userPrompt: 'Solve LP',
    });
    expect(reasoningExposed).toBe(false);
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.step_loss_mask).toBe(0);
    expect(messages[1]?.role).toBe('user');
    expect(messages[1]?.content).toBe('Solve LP');
    expect(messages[1]?.step_loss_mask).toBe(0);
    expect(messages[2]?.role).toBe('assistant');
    expect(messages[2]?.content).toBe('');
    expect('reasoning_content' in (messages[2] ?? {})).toBe(false);
    expect(messages[2]?.tool_calls?.[0]?.function.name).toBe('ale_container/run_shell');
    expect(messages[2]?.step_loss_mask).toBe(1);
    expect(messages[3]?.role).toBe('tool');
    expect(messages[3]?.tool_call_id).toBe('m1');
    expect(JSON.parse(messages[3]!.content)).toEqual({
      content: [{ type: 'text', text: 'Exit code: 0\nOPTIMAL' }],
      structured_content: null,
    });
    expect(messages[3]?.step_loss_mask).toBe(0);
    expect(messages[4]?.role).toBe('assistant');
    expect(messages[4]?.content).toBe('Done.');
    expect(sandboxToolCalls).toEqual([
      { id: 1, name: 'run_shell', arguments: { command: 'glpsol --lp m.lp' }, result: 'Exit code: 0\nOPTIMAL' },
    ]);
  });

  test('formal_5 policy enforces 5 runs, 1-3 passes, default medium reasoning_effort, exact reward=1.0, and >=3 timeouts -> unmeasured', () => {
    const pol = resolveAleCalibrationPolicy({ preset: 'formal_5' });
    expect(pol.calibration_runs).toBe(5);
    expect(pol.min_pass).toBe(1);
    expect(pol.max_pass).toBe(3);
    expect(pol.demo_required).toBe(0);
    expect(pol.calibration_model).toBe('gpt-6.3-astra');
    expect(pol.reasoning_effort).toBe('medium');
    expect(pol.strict_reward_one).toBe(true);
    expect(resolveAleCalibrationPolicy({ preset: 'formal_5', reasoning_effort: 'xhigh' }).reasoning_effort).toBe('xhigh');

    // Default (no args) is Order v2 formal_5 (5 slots); legacy formal_5plus1 normalizes to formal_5 unless enable_legacy_control_run=true
    expect(resolveAleCalibrationPolicy().preset).toBe('formal_5');
    expect(resolveAleCalibrationPolicy({ preset: 'formal_5plus1' }).preset).toBe('formal_5');
    expect(resolveAleCalibrationPolicy({ preset: 'formal_5plus1', enable_legacy_control_run: true }).preset).toBe('formal_5plus1');

    // Score 0.98 does NOT count as pass under formal_5 strict_reward_one!
    const d1 = planAleCalibrationSubRuns({
      options: { preset: 'formal_5' },
      sub_runs: [
        { sub_run_key: 'cal_run_01', status: 'succeeded', result: { run_success: true, normalized_score: 0.98, termination_status: 'completed' } },
        { sub_run_key: 'cal_run_02', status: 'succeeded', result: { run_success: false, normalized_score: 0.5, termination_status: 'completed' } },
        { sub_run_key: 'cal_run_03', status: 'succeeded', result: { run_success: false, normalized_score: 0.5, termination_status: 'completed' } },
        { sub_run_key: 'cal_run_04', status: 'succeeded', result: { run_success: false, normalized_score: 0.5, termination_status: 'completed' } },
        { sub_run_key: 'cal_run_05', status: 'succeeded', result: { run_success: false, normalized_score: 0.5, termination_status: 'completed' } },
      ] as any,
    });
    expect(d1.action).toBe('early_stop_failed');

    // 3 timeouts -> unmeasured!
    const d2 = planAleCalibrationSubRuns({
      options: { preset: 'formal_5' },
      sub_runs: [
        { sub_run_key: 'cal_run_01', status: 'succeeded', result: { run_success: false, normalized_score: 0, termination_status: 'timeout' } },
        { sub_run_key: 'cal_run_02', status: 'succeeded', result: { run_success: false, normalized_score: 0, termination_status: 'timeout' } },
        { sub_run_key: 'cal_run_03', status: 'succeeded', result: { run_success: false, normalized_score: 0, termination_status: 'timeout' } },
        { sub_run_key: 'cal_run_04', status: 'running', result: null },
        { sub_run_key: 'cal_run_05', status: 'waiting', result: null },
      ] as any,
    });
    expect(d2.action).toBe('early_stop_failed');
    expect((d2.summary as any)?.unmeasured).toBe(true);
  });

  test('task.toml, test.sh, and Order v2 batch packaging with 5-gram Jaccard check', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-test-'));
    try {
      const toml = buildOrderV2TaskToml({
        owner: 'ale-team',
        dataPipeline: 'ale-v2',
        tags: ['life_science', 'cytof'],
        timeoutSec: 5400,
        taskId: 'T1',
        version: '1.0.0',
      });
      expect(toml).toContain('timeout_sec = 5400.0');
      expect(toml).toContain('environment_mode = "separate"');
      expect(toml).toContain('dataset_version = "2.0"');
      expect(buildOrderV2TestSh()).toContain('/logs/verifier/reward.txt');
      expect(buildOrderV2TestSh()).toContain('ALE_ORIGINAL_VERIFIER_PAYLOAD');

      const makeTask = async (id: string, domain: string, body: string) => {
        const dir = join(tmp, 'in', id);
        await mkdir(join(dir, 'environment', 'data'), { recursive: true });
        await mkdir(join(dir, 'solution', 'reference_output'), { recursive: true });
        await mkdir(join(dir, 'tests'), { recursive: true });
        await mkdir(join(dir, 'evidence'), { recursive: true });
        await writeFile(join(dir, 'environment', 'data', 'in.txt'), 'data\n', 'utf8');
        await writeFile(
          join(dir, 'environment', 'Dockerfile'),
          'FROM agentslastexam/ale-ubuntu22-docker:v1.1\nUSER root\nUSER user\nWORKDIR /workspace\n',
          'utf8',
        );
        await writeFile(join(dir, 'environment', 'requirements.lock'), '# base pinned\n', 'utf8');
        await writeFile(join(dir, 'solution', 'solve.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
        await writeFile(join(dir, 'solution', 'reference_output', 'out.json'), '{"ok":true}\n', 'utf8');
        await writeFile(join(dir, 'tests', 'grade.py'), '#!/usr/bin/env python3\nprint("ok")\n', { mode: 0o755 });
        const instText = body.repeat(25);
        const realisticMsgs = buildRealisticCalibrationMessages(instText, 'duckdb -c "SELECT 1"');
        for (let i = 1; i <= 5; i += 1) {
          const rDir = join(dir, 'trajectories', `run_${String(i).padStart(3, '0')}`);
          await mkdir(join(rDir, 'submission'), { recursive: true });
          await writeFile(join(rDir, 'submission', 'out.json'), i === 1 ? '{"ok":true}\n' : '{"ok":false}\n');
          await writeFile(join(rDir, 'messages.json'), `${JSON.stringify(realisticMsgs)}\n`);
          await writeFile(
            join(rDir, 'metadata.json'),
            JSON.stringify({ run_id: `run_${String(i).padStart(3, '0')}`, reward: i === 1 ? 1 : 0, success: i === 1, verifier: {reward: i === 1 ? 1 : 0, metrics: {normalized_score: i === 1 ? 1 : 0}} }),
          );
        }
        await writeFile(join(dir, 'instruction.md'), instText);
        await writeFile(
          join(dir, 'task_card.json'),
          JSON.stringify({
            taskId: id,
            title: id,
            software: ['DuckDB 1.5.2'],
            requiredSystemPackages: ['duckdb'],
            agentMustDo: ['执行步骤甲核验输入', '执行步骤乙运行专业软件', '执行步骤丙输出原生文件'],
            taxonomy: { domain_code: domain, subdomain_code: 'sub1' },
          }),
        );
        for (const ev of ['preflight.json', 'software_gate.json', 'rubric_map.json', 'solvability.json', 'negative_controls.json', 'env_reproduce.json']) {
          await writeFile(join(dir, 'evidence', ev), '{"ok":true}\n');
        }
        await writeFile(
          join(dir, 'evidence', 'calibration.json'),
          JSON.stringify({ total_runs: 5, success_count: 1, qualified: true, quantitative_checks_met: true }),
        );
        await finalizeOrderV2SingleTaskPackage({sourceTaskDir:dir,outputParentDir:dirname(dir),taskId:id,createZip:false});
        await seedMockRuntimeReceipts(dir);
        return dir;
      };

      const t1 = await makeTask('T-BIO-1', 'life_science', '使用生物信息流式质谱软件核对供体单细胞荧光补偿并做统计校验。');
      const t2 = await makeTask('T-LAW-1', 'legal', '核算不动产多顺位最高额抵押封顶溢出与跨案执行参与分配方案。');
      const out = await buildOrderV2BatchPackage({
        batch_id: 'ALE-V2-TEST-BATCH',
        batch_version: '1.0.0',
        output_dir: join(tmp, 'out'),
        rights: { sources_statement: 'authorized', license_statement: 'commercial+training', closed_source_authorizations: 'none' },
        tasks: [
          { task_id: 'T-BIO-1', task_dir: t1 },
          { task_id: 'T-LAW-1', task_dir: t2 },
        ],
      });
      expect(out.session_count).toBe(2);
      expect(out.zip_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(out.pairwise_jaccard[0]?.passed).toBe(true);

      // Duplicate task_id in Order v2 batch must be explicitly rejected
      await expect(
        buildOrderV2BatchPackage({
          batch_id: 'ALE-V2-DUP-BATCH',
          batch_version: '1.0.0',
          output_dir: join(tmp, 'out-dup'),
          rights: { sources_statement: 'authorized', license_statement: 'commercial+training', closed_source_authorizations: 'none' },
          tasks: [
            { task_id: 'T-BIO-1', task_dir: t1 },
            { task_id: 'T-BIO-1', task_dir: t1 },
          ],
        }),
      ).rejects.toThrow(/重复的 task_id/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('sample_3plus1 qualification_status is sampling_qualified & runAsyncCmd StringDecoder handles split UTF-8 chunks', async () => {
    const sample3p1Done = planAleCalibrationSubRuns({
      project_key: 'ALE',
      workflow_id: 'wf-s3p1',
      source_digest: 'dig-s3p1',
      options: { preset: 'sample_3plus1' },
      sub_runs: [
        { sub_run_key: 'cal_run_01', status: 'succeeded', result: { run_success: true, normalized_score: 1.0, termination_status: 'completed' } },
        { sub_run_key: 'cal_run_02', status: 'succeeded', result: { run_success: false, normalized_score: 0.4, termination_status: 'completed' } },
        { sub_run_key: 'cal_run_03', status: 'succeeded', result: { run_success: false, normalized_score: 0.2, termination_status: 'completed' } },
        { sub_run_key: 'demo_run_01', status: 'succeeded', result: { run_success: true, normalized_score: 1.0, termination_status: 'completed' } },
      ] as any,
    });
    expect(sample3p1Done.action).toBe('succeeded');
    if (sample3p1Done.action === 'succeeded') {
      expect((sample3p1Done.summary as any)?.qualification_status).toBe('sampling_qualified');
    }

    // Emit multi-byte UTF-8 Chinese text split right inside 3-byte sequences across separate os.write calls
    const splitUtf8Res = await runAsyncCmd('python3', [
      '-B',
      '-c',
      [
        'import os, time',
        'payload = ("中文跨块完整性核验_OrderV2_" * 400).encode("utf-8")',
        'idx = 0',
        'while idx < len(payload):',
        '    step = 101', // intentionally non-multiple of 3 to split UTF-8 codepoints mid-sequence
        '    os.write(1, payload[idx:idx+step])',
        '    idx += step',
        '    time.sleep(0.001)',
      ].join('\n'),
    ]);
    expect(splitUtf8Res.status).toBe(0);
    expect(splitUtf8Res.stdout.includes('\uFFFD')).toBe(false);
    expect(splitUtf8Res.stdout).toBe('中文跨块完整性核验_OrderV2_'.repeat(400));
  });

  test('E2E Order v2 handoff: author draft -> deliverFromWorkbench -> mock API (/questions + /delivery-package/meta) -> batch-package.ts --project', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-e2e-handoff-'));
    let server: ReturnType<typeof Bun.serve> | null = null;
    const verifierSpy = spyOn(calibration, 'prepareOrderV2ArtifactVerifier').mockResolvedValue(undefined as any);
    try {
      const projectId = '11111111-2222-4333-8444-555555555555';
      const wfId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const wfUnarchived = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
      const foreignWfId = '99999999-8888-4777-8666-555555555555';
      const taskId = 'FIN-V2-HANDOFF-001';

      const inputText = '企业对账底稿：应收合同总额 1,200,000.00 元，退货折让协议核减 250,000.00 元，最终核定债权净额 950,000.00 元。\n';
      const inputSha = sha256Hex(Buffer.from(inputText, 'utf8'));

      const longInstruction = [
        '# 集团年度供应链债权清收核定与合规复核报告编制任务',
        '',
        '请查阅容器只读输入目录 `/workspace/input/附件1.txt` 中的原始销售台账与退货折让确认书，使用 R 环境及 Python 数据工具独立完成账款勾稽复核，并在 `/workspace/output/` 下提交以下两份正式交付文件：',
        '',
        '1. `/workspace/output/reconciliation_result.json`：输出 JSON 对象，包含 `gross_amount`、`discount_deduction` 与 `confirmed_net_amount` 三个数值字段（保留两位小数）。',
        '2. `/workspace/output/audit_memo.docx`：编制正式法务与财务联合复核备忘录，正文须详细阐述退货折让扣减依据、跨单据勾稽核验分析结论及清收排期建议，确保报告正文所述金额与 JSON 核算结果完全一致。',
        '',
        '【交付约束】所有计算必须基于 `/workspace/input/附件1.txt` 原始业务事实，严禁篡改只读输入文件，严禁缺漏 `.docx` 正文专业分析说明。本任务在断网隔离容器内独立评测，请确保输出路径、JSON 键名及 Word 文档正文结构完整可读。',
        '补充业务背景说明：供应链结算中心在季度末结账时发现原始发运单与补充折让备忘录存在跨期冲销情形，复核人需核实每一笔冲销单据的生效条件并形成书面留痕备查。',
      ].join('\n');
      expect(longInstruction.length).toBeGreaterThanOrEqual(500);

      const gradePy = [
        '#!/usr/bin/env python3',
        'import argparse, json, zipfile',
        'import xml.etree.ElementTree as ET',
        'from pathlib import Path',
        'def check_json_net(): return True',
        'def check_docx_prose(): return True',
        'p = argparse.ArgumentParser()',
        'p.add_argument("--artifacts-dir", required=True)',
        'p.add_argument("--output", required=True)',
        'p.add_argument("--input-dir", required=False, default="")',
        'args = p.parse_args()',
        'art = Path(args.artifacts_dir)',
        'jf = art / "output" / "reconciliation_result.json"',
        'df = art / "output" / "audit_memo.docx"',
        'if not jf.is_file() and not df.is_file():',
        '    Path(args.output).write_text(json.dumps({"normalized_score": 0.0, "reward": 0, "key_gates_passed": False, "success": False, "items": [{"criterion_id": "C01_net", "score": 0.0, "passed": False, "observed": "missing"}, {"criterion_id": "C02_prose", "score": 0.0, "passed": False, "observed": "missing"}]}))',
        '    raise SystemExit(0)',
        'c1_ok = False',
        'if jf.is_file():',
        '    try:',
        '        d = json.loads(jf.read_text("utf-8"))',
        '        c1_ok = abs(float(d.get("confirmed_net_amount", -1)) - 950000.0) <= 0.01',
        '    except Exception:',
        '        c1_ok = False',
        'c2_ok = False',
        'if df.is_file():',
        '    try:',
        '        with zipfile.ZipFile(df, "r") as z:',
        '            root = ET.fromstring(z.read("word/document.xml"))',
        '        txt = "".join(root.itertext())',
        '        c2_ok = ("950000" in txt.replace(",", "")) and ("退货折让" in txt) and (len(txt.strip()) >= 30)',
        '    except Exception:',
        '        c2_ok = False',
        'score = (0.7 if c1_ok else 0.0) + (0.3 if c2_ok else 0.0)',
        'ok = c1_ok and c2_ok and abs(score - 1.0) <= 1e-6',
        'Path(args.output).write_text(json.dumps({"normalized_score": score, "reward": 1 if ok else 0, "key_gates_passed": c1_ok, "success": ok, "items": [{"criterion_id": "C01_net", "score": 1.0 if c1_ok else 0.0, "passed": c1_ok, "observed": c1_ok}, {"criterion_id": "C02_prose", "score": 1.0 if c2_ok else 0.0, "passed": c2_ok, "observed": c2_ok}]}))',
        '',
      ].join('\n');

      const alePackage = {
        task_card: {
          task_id: taskId,
          version: '1.0.0',
          domain: 'business_finance',
          sub_domain: 'corporate_treasury',
          task_family: 'receivables_reconciliation',
          taxonomy: { domain_code: 'business_finance', subdomain_code: 'corporate_treasury' },
          canary: `ALE-CANARY-${taskId}-ABCDEF12`,
          agentMustDo: [
            '读取只读输入台账并核实退货折让冲销单据',
            '调用 Rscript 执行债权净额统计复核并写出 JSON',
            '生成包含完整扣减依据阐述的 Word 复核备忘录',
          ],
          software: [
            { name: 'Python', version: '3.10', package_id: 'python3' },
            { name: 'R Statistical Computing', version: '4.1', package_id: 'r-base-core', executables: ['Rscript'] },
          ],
          requiredSystemPackages: ['python3', 'r-base-core'],
          network: { allow_internet: false },
          inputs: [{ path: 'environment/input/附件1.txt', sha256: inputSha, required: true }],
          deliverables_contract: [
            { path: 'output/reconciliation_result.json', format: 'json', required: true },
            { path: 'output/audit_memo.docx', format: 'docx', required: true },
          ],
        },
        task_toml: buildOrderV2TaskToml({
          owner: 'ale-team',
          dataPipeline: 'ale-order-v2',
          tags: ['business_finance', 'reconciliation'],
          timeoutSec: 5400,
          taskId,
          version: '1.0.0',
        }),
        // Uses python3-openpyxl / python3-docx via apt during image build without /wheels or --find-links
        dockerfile: [
          'FROM agentslastexam/ale-ubuntu22-docker:v1.1',
          'USER root',
          'RUN apt-get update && apt-get install -y python3-openpyxl python3-docx r-base-core && rm -rf /var/lib/apt/lists/*',
          'WORKDIR /workspace',
          'COPY input/ /workspace/input/',
          'USER user',
        ].join('\n'),
        requirements_lock: 'openpyxl==3.1.5\npython-docx==1.1.2\n',
        test_sh: buildOrderV2TestSh('grade.py'),
        instruction_md: longInstruction,
        env_spec: {
          environment_id: 'env-fin-v2',
          visibility_isolation: { forbidden_in_agent_view: ['tests/', 'solution/'] },
        },
        reset_sh: '#!/usr/bin/env bash\nset -euo pipefail\nrm -rf /workspace/output/*\n',
        solve_sh: '#!/usr/bin/env bash\nset -euo pipefail\necho "solved via Rscript and python3-docx"\n',
        rubric_spec: {
          task_id: taskId,
          scale: { normalization: 'weighted_mean', pass_threshold: 0.95, reference_target: { mode: 'deterministic' } },
          criteria: [
            {
              criterion_id: 'C01_net',
              prompt_basis: 'instruction.md#1',
              source_locator: 'environment/input/附件1.txt',
              observation_locator: 'output/reconciliation_result.json',
              condition: 'confirmed_net_amount == 950000.00',
              weight: 0.7,
              tolerance: '±0.01',
              is_key_gate: true,
              grader_mapping: 'check_json_net',
            },
            {
              criterion_id: 'C02_prose',
              prompt_basis: 'instruction.md#2',
              source_locator: 'environment/input/附件1.txt',
              observation_locator: 'output/audit_memo.docx',
              condition: '正文完整阐述退货折让扣减依据且金额一致',
              weight: 0.3,
              tolerance: 'exact',
              is_key_gate: false,
              grader_mapping: 'check_docx_prose',
            },
          ],
        },
        grade_py: gradePy,
        reference_files: [
          {
            path: 'output/reconciliation_result.json',
            kind: 'json' as const,
            content: JSON.stringify({ gross_amount: 1200000, discount_deduction: 250000, confirmed_net_amount: 950000 }, null, 2),
          },
          {
            path: 'output/audit_memo.docx',
            kind: 'docx' as const,
            content: '# 债权清收联合复核备忘录\n\n经核查原始台账与退货折让协议，扣减 250000 元后最终核定净额为 950000.00 元，建议分两期排期清收。',
          },
        ],
        variant_fixtures: [
          {
            id: 'M10_shallow_decoy_trap',
            kind: 'shallow_decoy_trap',
            expect_task_fail: true,
            files: [
              {
                path: 'output/reconciliation_result.json',
                kind: 'json' as const,
                content: JSON.stringify({ gross_amount: 1200000, discount_deduction: 0, confirmed_net_amount: 1200000 }),
              },
              {
                path: 'output/audit_memo.docx',
                kind: 'docx' as const,
                content: '# 备忘录\n\n按原值 1200000 元催收。',
              },
            ],
          },
          {
            // Intentionally omit expect_pass to verify delivery.ts writes expect_pass: false into variants/manifest.json
            id: 'M05_missing_prose',
            kind: 'single_factor_fail',
            target_criterion_id: 'C02_prose',
            expect_task_fail: true,
            must_remain_passed_ids: ['C01_net'],
            files: [
              {
                path: 'output/reconciliation_result.json',
                kind: 'json' as const,
                content: JSON.stringify({ gross_amount: 1200000, discount_deduction: 250000, confirmed_net_amount: 950000 }),
              },
              {
                path: 'output/audit_memo.docx',
                kind: 'docx' as const,
                content: '略',
              },
            ],
          },
        ],
      };

      const draft = {
        question_version: 'qv1',
        rubric_version: 'rv1',
        task_name: '集团年度供应链债权清收核定',
        task_type: 'ale_task',
        question: longInstruction,
        attachment_ids: ['att-001'],
        rubric: [{ id: 'R1', points: 100, description: 'Order v2', metadata: { ale_package: alePackage } }],
        answer_approach: '扣减退货折让 25 万得 95 万',
        reference_answer: '950000.00',
      };

      // 1. Stage task + 5 calibration trajectories + 1 control trajectory (WITHOUT pre-creating evidence/*.json!)
      const stagedRoot = join(tmp, 'staged');
      const stagedBuilt = await materializeAleTaskFromDraft({
        draft,
        taskIdFallback: taskId,
        inputMaterials: [{ name: '附件1.txt', text: inputText }],
        outputParentDir: stagedRoot,
        executeDynamic: false,
      });

      // Verify auditOrderV2DeliveryReadiness passes when openpyxl/docx are installed via apt without /wheels,
      // and fails if Dockerfile explicitly references --find-links /wheels without wheel files.
      const readinessPass = await auditOrderV2DeliveryReadiness(stagedBuilt.task_dir);
      expect(readinessPass.passed).toBe(true);

      for (let i = 1; i <= 5; i += 1) {
        const rid = `cal_run_0${i}`;
        const rDir = join(stagedBuilt.task_dir, 'trajectories', rid);
        await mkdir(join(rDir, 'artifacts', 'output'), { recursive: true });
        const pass = i <= 2;
        await writeFile(
          join(rDir, 'artifacts', 'output', 'reconciliation_result.json'),
          JSON.stringify({ confirmed_net_amount: pass ? 950000 : 1200000 }),
          'utf8',
        );
        const msgs = buildRealisticCalibrationMessages(
          longInstruction,
          'Rscript -e "print(1200000-250000)"',
          11 + i,
        );
        await writeFile(join(rDir, 'messages.json'), `${JSON.stringify(msgs, null, 2)}\n`, 'utf8');
        await writeFile(
          join(rDir, 'metadata.json'),
          `${JSON.stringify(
            {
              schema_version: 'ale.order_v2.metadata.v1',
              task_id: taskId,
              task_version: '1.0.0',
              run_id: rid,
              run_index: i,
              model: 'gpt-6.3-astra',
              reasoning_effort: 'medium',
              harness: 'Codex',
              timeout_sec: 5400,
              timed_out: false,
              termination_status: 'completed',
              reward: pass ? 1 : 0,
              raw_score: pass ? 1.0 : 0.0,
              success: pass,
              tool_calls: 11 + i,
              professional_software_calls: 7,
              professional_software_breakdown: { 'R Statistical Computing 4.1': 7 },
              trajectory_tokens_cl100k: 145000,
            },
            null,
            2,
          )}\n`,
          'utf8',
        );
      }

      const ctrlDir = join(stagedBuilt.task_dir, 'control_trajectories', 'demo_run_01');
      await mkdir(join(ctrlDir, 'artifacts', 'output'), { recursive: true });
      await writeFile(join(ctrlDir, 'messages.json'), '[]\n', 'utf8');
      await writeFile(
        join(ctrlDir, 'metadata.json'),
        `${JSON.stringify(
          {
            schema_version: 'ale.order_v2.metadata.v1',
            task_id: taskId,
            task_version: '1.0.0',
            run_id: 'demo_run_01',
            run_index: 1,
            model: 'gpt-5.6-sol',
            reasoning_effort: 'xhigh',
            harness: 'Codex',
            timed_out: false,
            termination_status: 'completed',
            reward: 1,
            raw_score: 1.0,
            success: true,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );

      await seedMockRuntimeReceipts(stagedBuilt.task_dir);

      // 2. Step 8 Archive via deliverFromWorkbench into assets/out/<archive_path>
      const assetsOutRoot = join(tmp, 'assets-out');
      const archiveRelPath = '附件库/ALE/第一期/供应链清收样题/成果';
      const archiveDir = join(assetsOutRoot, archiveRelPath);
      await mkdir(archiveDir, { recursive: true });

      await deliverFromWorkbench(
        {
          version: 1,
          project_id: projectId,
          workflow_id: wfId,
          title: '供应链清收样题',
          source_digest: 'd'.repeat(64),
          delivery_digest: 'e'.repeat(64),
          question_version: 'qv1',
          rubric_version: 'rv1',
          question: draft as any,
          acceptance: { decision: 'accepted' },
          attachments: [{ id: 'att-001', name: '附件1.txt', sha256: inputSha, text: inputText }] as any,
          ale_staged: {
            task_id: taskId,
            staged_task_dir: stagedBuilt.task_dir,
            source_digest: 'd'.repeat(64),
            has_runs: false,
            has_review: false,
            has_staged_grade_py: false,
            has_trajectories: true,
            has_control_trajectories: true,
            has_evidence: false,
          },
        },
        archiveDir,
      );

      // Assert all 9 evidence/*.json files & self-contained <archiveDir>/<taskId>/ were synthesized by deliverFromWorkbench!
      expect(ORDER_V2_REQUIRED_EVIDENCE_FILES).toHaveLength(9);
      for (const evFile of ORDER_V2_REQUIRED_EVIDENCE_FILES) {
        expect(existsSync(join(archiveDir, taskId, 'evidence', evFile))).toBe(true);
      }
      expect(existsSync(join(archiveDir, `${taskId}.zip`))).toBe(true);
      const synthesizedCal = JSON.parse(
        await readFile(join(archiveDir, taskId, 'evidence', 'calibration.json'), 'utf8'),
      );
      expect(synthesizedCal.results).toHaveLength(5);
      expect(synthesizedCal.successes).toBe(2);
      expect(synthesizedCal.means.tool_calls).toBe(14);
      expect(synthesizedCal.means.professional_calls).toBe(7);
      expect(synthesizedCal.quantitative_checks_met).toBe(true);

      // 3. Start mock HTTP server matching real server/app.ts routes (/questions paginated + /delivery-package/meta)
      let seenPages: number[] = [];
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === `/api/projects/${projectId}/questions`) {
            const p = Number(u.searchParams.get('page') ?? '1');
            seenPages.push(p);
            if (p === 1) {
              return Response.json({
                project_id: projectId,
                page: 1,
                limit: 200,
                has_more: true,
                workflows: [{ id: wfUnarchived, project_id: projectId, publication_status: 'waiting' }],
              });
            }
            return Response.json({
              project_id: projectId,
              page: 2,
              limit: 200,
              has_more: false,
              workflows: [{ id: wfId, project_id: projectId, publication_status: 'succeeded' }],
            });
          }
          if (u.pathname === `/api/workflows/${wfUnarchived}/delivery-package/meta`) {
            return Response.json({
              project_key: 'ALE',
              archived: false,
              has_package: false,
              archive_path: null,
              metadata: null,
            });
          }
          if (u.pathname === `/api/workflows/${wfId}/delivery-package/meta`) {
            return Response.json({
              project_key: 'ALE',
              archived: true,
              has_package: true,
              archive_path: archiveRelPath,
              filename: `${taskId}.zip`,
              metadata: { task_id: taskId, task_version: '2.0' },
            });
          }
          if (u.pathname === `/api/workflows/${wfId}`) {
            // Simulate stepResultProjection stripping step8.result.delivery.output_path!
            return Response.json({
              id: wfId,
              project_id: projectId,
              steps: [{ ordinal: 8, status: 'succeeded', result: { published: true } }],
            });
          }
          return new Response('Not Found', { status: 404 });
        },
      });

      const cliEnv = {
        ...process.env,
        PORT: String(server.port),
        AI_DISTILL_OUT_DIR: assetsOutRoot,
      };
      delete (cliEnv as any).AI_DISTILL_API_URL;

      // 3a. Cross-project --ids UUID must fail explicitly!
      const crossProjRun = await runAsyncCmd(
        process.execPath,
        [BATCH_PKG_CLI, '--project', projectId, '--ids', foreignWfId, '--batch-id', 'BAD', '--out', join(tmp, 'bad-out')],
        { env: cliEnv, timeoutMs: 30_000 },
      );
      expect(crossProjRun.status).not.toBe(0);
      expect(crossProjRun.stderr + crossProjRun.stdout).toContain(foreignWfId);

      // 3b. Run batch-package.ts --project <UUID> --batch-id B1 --out <dir> (relying on default PORT fallback without --api)
      seenPages = [];
      const batchOutDir = join(tmp, 'buyer-batch-out');
      const batchRun = await runAsyncCmd(
        process.execPath,
        [BATCH_PKG_CLI, '--project', projectId, '--batch-id', 'B1', '--out', batchOutDir],
        { env: cliEnv, timeoutMs: 60_000 },
      );
      if (batchRun.status !== 0) {
        throw new Error(`ALE batch-package CLI failed: ${batchRun.stderr}\n${batchRun.stdout}`);
      }
      expect(batchRun.status).toBe(0);
      expect(seenPages).toEqual([1, 2]);

      const parsedCliOut = JSON.parse(batchRun.stdout.trim());
      expect(parsedCliOut.mode).toBe('order-v2');
      expect(parsedCliOut.session_count).toBe(1);
      expect(existsSync(join(batchOutDir, 'B1.zip'))).toBe(true);

      // Assert control_trajectories stays only in stagedBuilt.task_dir and is EXCLUDED from both <archiveDir>/<taskId> and buyer batch/ & B1.zip!
      expect(existsSync(join(stagedBuilt.task_dir, 'control_trajectories', 'demo_run_01'))).toBe(true);
      expect(existsSync(join(archiveDir, taskId, 'control_trajectories'))).toBe(false);
      expect(existsSync(join(batchOutDir, 'batch', 'tasks', taskId, 'control_trajectories'))).toBe(false);
      for (const evFile of ORDER_V2_REQUIRED_EVIDENCE_FILES) {
        expect(existsSync(join(batchOutDir, 'batch', 'tasks', taskId, 'evidence', evFile))).toBe(true);
      }

      // Verify manifest.json, checksums.sha256, and B1.zip entries in Python
      const pyVerifyZip = await runAsyncCmd('python3', [
        '-B',
        '-c',
        [
          'import hashlib, json, sys, zipfile',
          'from pathlib import Path',
          'batch_dir = Path(sys.argv[1])',
          'zip_path = Path(sys.argv[2])',
          'manifest = json.loads((batch_dir / "manifest.json").read_text("utf-8"))',
          'assert manifest["session_count"] == 1',
          'assert manifest["sessions"][0]["calibration_successes"] == 2',
          'for f in manifest["files"]:',
          '    p = batch_dir / f["path"]',
          '    assert p.is_file(), f"missing {p}"',
          '    assert hashlib.sha256(p.read_bytes()).hexdigest() == f["sha256"], f"hash mismatch {p}"',
          'for line in (batch_dir / "checksums.sha256").read_text("utf-8").splitlines():',
          '    sha, rel = line.split("  ", 1)',
          '    assert hashlib.sha256((batch_dir / rel).read_bytes()).hexdigest() == sha, f"checksum mismatch {rel}"',
          'with zipfile.ZipFile(zip_path, "r") as zf:',
          '    names = zf.namelist()',
          '    assert not any("control_trajectories" in n for n in names), "leaked control_trajectories into buyer zip!"',
          '    assert "batch/manifest.json" in names and "batch/checksums.sha256" in names',
          '    assert f"batch/tasks/' + taskId + '/evidence/calibration.json" in names',
          'print("OK")',
        ].join('\n'),
        join(batchOutDir, 'batch'),
        join(batchOutDir, 'B1.zip'),
      ]);
      expect(pyVerifyZip.status).toBe(0);
      expect(pyVerifyZip.stdout.trim()).toBe('OK');
    } finally {
      verifierSpy.mockRestore();
      server?.stop(true);
      await rm(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  test('container-mcp-bridge：48KiB 窗口下超 128KiB 输出完整保留环形真尾部、中文/Emoji 跨块切分零乱码与溢出日志落盘提示', () => {
    expect(MAX_OUTPUT_BYTES).toBe(48 * 1024);

    // 构造约 320KiB（远超旧版 128KiB 丢弃阈值）含 3 字节中文与 4 字节 Emoji 的输出，末尾带唯一真值标记
    const headMarker = '【HEAD_START_核查台账首行】\n';
    const middleUnit = '中间流式重算明细_流式细胞补偿与跨表勾稽🧪📊_行号核验_';
    const tailSentinel = '\n【TRUE_TAIL_END_最终核定净额=950000.00_校验通过】';
    const fullPayload = Buffer.from(headMarker + middleUnit.repeat(4500) + tailSentinel, 'utf8');
    expect(fullPayload.byteLength).toBeGreaterThan(256 * 1024);

    // 按刻意切割 UTF-8 多字节边界的质数步长（101 字节）流式推入环形收集器
    const collector = createHeadTailCollector({ maxBytes: MAX_OUTPUT_BYTES });
    for (let offset = 0; offset < fullPayload.byteLength; offset += 101) {
      collector.push(fullPayload.subarray(offset, Math.min(fullPayload.byteLength, offset + 101)));
    }

    expect(collector.isTruncated()).toBe(true);
    expect(collector.getTotalBytes()).toBe(fullPayload.byteLength);
    const spill = collector.getSpillBuffer();
    expect(spill).not.toBeNull();
    expect(Buffer.compare(spill!, fullPayload)).toBe(0);

    const withSavedLog = collector.finalize('/workspace/tmp/.ale_cmd_1_stdout.log');
    expect(withSavedLog.truncated).toBe(true);
    expect(withSavedLog.text.includes('\uFFFD')).toBe(false);
    expect(withSavedLog.text.startsWith(headMarker)).toBe(true);
    expect(withSavedLog.text.endsWith(tailSentinel)).toBe(true);
    expect(withSavedLog.text).toContain('full output saved to /workspace/tmp/.ale_cmd_1_stdout.log');

    const withoutSavedLog = truncateUtf8Buffer(fullPayload, 1024);
    expect(withoutSavedLog.includes('\uFFFD')).toBe(false);
    expect(withoutSavedLog.endsWith(tailSentinel)).toBe(true);
    expect(withoutSavedLog).toMatch(/\.\.\.\[truncated \d+ bytes\]\.\.\./);

    // 超过 maxSpillBytes 内存保护上限时自动释放完整缓冲，但头部与真实环形尾部依然零乱码保留
    const cappedCollector = createHeadTailCollector({ maxBytes: 1024, maxSpillBytes: 4096 });
    cappedCollector.push(fullPayload);
    expect(cappedCollector.getSpillBuffer()).toBeNull();
    const cappedOut = cappedCollector.finalize();
    expect(cappedOut.text.includes('\uFFFD')).toBe(false);
    expect(cappedOut.text.startsWith(headMarker)).toBe(true);
    expect(cappedOut.text.endsWith(tailSentinel)).toBe(true);
  });

  test('container-mcp-bridge CLI 入口（import.meta.main）：拒绝非法容器名并响应 JSON-RPC initialize / tools/list', async () => {
    const bridgeScript = join(SCRIPTS_DIR, 'container-mcp-bridge.ts');
    const badExit = await runAsyncCmd(process.execPath, [bridgeScript, 'not-an-ale-container'], { timeoutMs: 10_000 });
    expect(badExit.status).toBe(2);
    expect(badExit.stderr).toContain('Invalid locked container ID');

    const rpcInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    ].join('\n') + '\n';
    const goodRpc = await runAsyncCmd(process.execPath, [bridgeScript, 'ale-run-1234567890abcdef'], {
      input: rpcInput,
      timeoutMs: 10_000,
    });
    expect(goodRpc.status).toBe(0);
    const lines = goodRpc.stdout.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]?.result?.serverInfo?.name).toBe('ale_container');
    expect(lines[1]?.result?.tools?.[0]?.name).toBe('run_shell');
    expect(lines[1]?.result?.tools?.[0]?.inputSchema?.properties?.timeout_seconds).toBeDefined();
  });

  test('Order v2 verify-task 动态门禁：强制 B01 / B03 等价解 / B03_AUTO 精确 1.0，拦截 B03=0.90 脱节', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-b03-exact1-'));
    // This unit isolates CHK-05 aggregation. Real image execution and UID permissions are checked separately.
    const verifier = spyOn(calibration, 'prepareOrderV2ArtifactVerifier').mockResolvedValue({
      checkBinding: async () => {},
      grade: async (dir: string) => {
        const value = (await readFile(join(dir, 'output', 'ans.txt'), 'utf8').catch(() => '')).trim();
        const score = value.endsWith('100') ? 1 : value.endsWith('90') ? 0.9 : 0;
        return {code:0,stdout:'',stderr:'',reused:false,verifier_image:'fixture',grade:{
          normalized_score:score,reward:Number(score===1),success:score >= 0.85,key_gates_passed:score >= 0.85,items:[],
        }};
      },
    });
    try {
      const taskDir = join(tmp, 'FIN-V2-EQ-001');
      await mkdir(join(taskDir, 'environment', 'input'), { recursive: true });
      await mkdir(join(taskDir, 'solution', 'artifacts', 'output'), { recursive: true });
      await mkdir(join(taskDir, 'tests', 'reference', 'variants', 'B03_equiv', 'output'), { recursive: true });

      await writeFile(join(taskDir, 'task.toml'), '[metadata]\ntask_id = "FIN-V2-EQ-001"\n', 'utf8');
      await writeFile(join(taskDir, 'environment', 'input', '附件1.txt'), 'input\n', 'utf8');
      await writeFile(join(taskDir, 'solution', 'artifacts', 'output', 'ans.txt'), 'EXACT_REF_100\n', 'utf8');
      await writeFile(join(taskDir, 'instruction.md'), '请读取 `/workspace/input/附件1.txt` 并生成 `/workspace/output/ans.txt`。\n', 'utf8');
      await writeFile(
        join(taskDir, 'task_card.json'),
        JSON.stringify({
          task_id: 'FIN-V2-EQ-001',
          version: '1.0.0',
          domain: 'business_finance',
          sub_domain: 'audit',
          task_family: 'reconciliation',
          canary: 'ALE-CANARY-FIN-V2-EQ-001-ABCDEF00',
          network: { allow_internet: false },
          deliverables_contract: [{ path: 'output/ans.txt', format: 'txt', required: true }],
        }) + '\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'environment', 'env.json'),
        JSON.stringify({
          environment_id: 'env-eq',
          visibility_isolation: { forbidden_in_agent_view: ['tests/', 'solution/'] },
        }) + '\n',
        'utf8',
      );
      await writeFile(join(taskDir, 'environment', 'reset.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
      await writeFile(join(taskDir, 'solution', 'solve.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

      await writeFile(
        join(taskDir, 'tests', 'rubric.json'),
        JSON.stringify({
          task_id: 'FIN-V2-EQ-001',
          scale: { normalization: 'weighted_mean', pass_threshold: 0.85, reference_target: { mode: 'deterministic' } },
          criteria: [
            {
              criterion_id: 'C01',
              prompt_basis: 'instruction.md',
              source_locator: '附件1.txt',
              observation_locator: 'output/ans.txt',
              condition: 'check_c01',
              weight: 1,
              tolerance: 'exact',
              is_key_gate: true,
              grader_mapping: 'check_c01',
            },
          ],
        }) + '\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'tests', 'reference', 'variants', 'manifest.json'),
        JSON.stringify({ variants: [{ id: 'B03_equiv', kind: 'equivalent_pass' }] }) + '\n',
        'utf8',
      );

      const gradePyPath = join(taskDir, 'tests', 'grade.py');
      await writeFile(
        gradePyPath,
        [
          '#!/usr/bin/env python3',
          'import argparse, json',
          'from pathlib import Path',
          'def check_c01(): return True',
          'p = argparse.ArgumentParser()',
          'p.add_argument("--artifacts-dir", required=True)',
          'p.add_argument("--output", required=True)',
          'p.add_argument("--input-dir", required=False, default="")',
          'args = p.parse_args()',
          'f = Path(args.artifacts_dir) / "output" / "ans.txt"',
          'if not f.is_file():',
          '    Path(args.output).write_text(json.dumps({"normalized_score": 0.0, "key_gates_passed": False, "success": False, "items": []}))',
          '    raise SystemExit(0)',
          'txt = f.read_text("utf-8").strip()',
          'score = 1.0 if txt in ("EXACT_REF_100", "EQUIV_FULL_100") else (0.90 if txt == "EQUIV_PARTIAL_90" else 0.0)',
          'ok = score >= 0.85',
          'Path(args.output).write_text(json.dumps({"normalized_score": score, "key_gates_passed": ok, "success": ok, "items": []}))',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      // 1) B03 等价解仅得 0.90（虽然 success=True >= pass_threshold 0.85），Order v2 必须严格拦截！
      await writeFile(join(taskDir, 'tests', 'reference', 'variants', 'B03_equiv', 'output', 'ans.txt'), 'EQUIV_PARTIAL_90\n', 'utf8');
      const blocked90 = await verifyTaskDirectory(taskDir, { executeDynamic: true });
      const dynBlocked = blocked90.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA');
      expect(dynBlocked?.status).toBe('FAIL');
      expect(dynBlocked?.observed).toContain('Order v2 要求精确满分 1.0');

      // 2) B03 等价解达到精确 1.0（且与 B01 内容有实质差异）-> 放行 PASS！
      await writeFile(join(taskDir, 'tests', 'reference', 'variants', 'B03_equiv', 'output', 'ans.txt'), 'EQUIV_FULL_100\n', 'utf8');
      const passed100 = await verifyTaskDirectory(taskDir, { executeDynamic: true });
      const dynPassed = passed100.records.find((r) => r.check_id === 'CHK-05-DYNAMIC-QA');
      expect(dynPassed?.status).toBe('PASS');
      expect(passed100.all_required_passed).toBe(true);
    } finally {
      verifier.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('Order v2 容器冒烟并发信号量（<=2）与 calibration.json / 批次组包 5 项买方定量门控拦截', async () => {
    expect(hasSubstantiveSolveScript('#!/usr/bin/env bash\nset -euo pipefail\necho "ok"\nexit 0\n')).toBe(true);
    expect(hasSubstantiveSolveScript('  \n')).toBe(false);
    expect(hasSubstantiveSolveScript('#!/usr/bin/env bash\nset -euo pipefail\nRscript /solution/run.R\n')).toBe(true);

    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-smoke-and-metrics-'));
    try {
      const smokeTaskDir = join(tmp, 'SMOKE-001');
      await mkdir(join(smokeTaskDir, 'environment', 'input'), { recursive: true });
      await mkdir(join(smokeTaskDir, 'solution'), { recursive: true });
      await mkdir(join(smokeTaskDir, 'tests'), { recursive: true });
      await writeFile(join(smokeTaskDir, 'environment', 'input', 'a.txt'), 'x\n', 'utf8');
      await writeFile(join(smokeTaskDir, 'solution', 'solve.sh'), '#!/usr/bin/env bash\npython3 solve.py\n', 'utf8');
      await writeFile(join(smokeTaskDir, 'tests', 'test.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');

      // 验证最多 2 个并发冒烟容器信号量 + 双容器 Step A (solve.sh) -> Step B (test.sh -> /logs/verifier/reward.txt) 校验
      let inFlight = 0;
      let maxObservedInFlight = 0;
      await Promise.all(
        [1, 2, 3, 4].map(() =>
          runOrderV2ContainerSmokeCheck(smokeTaskDir, 'ale-smoke:agent', {
            verifierImageTag: 'ale-smoke:verifier',
            dockerRunner: async (args) => {
              inFlight += 1;
              maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
              await new Promise((r) => setTimeout(r, 15));
              const verifierMount = args.find((a) => a.endsWith(':/logs/verifier:rw'));
              if (verifierMount) {
                const hostVerDir = verifierMount.slice(0, -':/logs/verifier:rw'.length);
                await writeFile(join(hostVerDir, 'reward.txt'), '1.000000\n', 'utf8');
                await writeFile(
                  join(hostVerDir, 'metrics.json'),
                  JSON.stringify({ normalized_score: 1.0, reward: 1, success: true }),
                  'utf8',
                );
              }
              inFlight -= 1;
              return { status: 0, stdout: 'ALE_REWARD=1', stderr: '', timedOut: false, aborted: false } as any;
            },
          }),
        ),
      );
      expect(maxObservedInFlight).toBeLessThanOrEqual(2);

      // 若独立评分容器得到 reward=0（如 score=0.90），立即抛错阻断！
      await expect(
        runOrderV2ContainerSmokeCheck(smokeTaskDir, 'ale-smoke:bad', {
          verifierImageTag: 'ale-smoke:verifier',
          dockerRunner: async (args) => {
            const verifierMount = args.find((a) => a.endsWith(':/logs/verifier:rw'));
            if (verifierMount) {
              const hostVerDir = verifierMount.slice(0, -':/logs/verifier:rw'.length);
              await writeFile(join(hostVerDir, 'reward.txt'), '0.000000\n', 'utf8');
              await writeFile(
                join(hostVerDir, 'metrics.json'),
                JSON.stringify({ normalized_score: 0.9, reward: 0, success: false }),
                'utf8',
              );
            }
            return { status: 0, stdout: 'ALE_REWARD=0', stderr: '', timedOut: false, aborted: false } as any;
          },
        }),
      ).rejects.toThrow(/容器预检冒烟失败/);

      // 验证 ensureOrderV2TaskEvidence 与 evaluateOrderV2BuyerMetrics 在低 Token / 漏调用专业软件时将 calibration.qualified 置为 false
      const badMetricsCheck = evaluateOrderV2BuyerMetrics({
        declaredProfSoftware: ['R Statistical Computing', 'LibreOffice'],
        runs: [1, 2, 3, 4, 5].map((i) => ({
          reward_one: i === 1,
          tool_calls: 8,
          trajectory_tokens: 90_000,
          professional_software_calls: 4,
          professional_software_breakdown: { 'R Statistical Computing': 4, LibreOffice: 0 },
        })),
      });
      expect(badMetricsCheck.passed).toBe(false);
      expect(badMetricsCheck.issues.length).toBe(5);

      const evTaskDir = join(tmp, 'EV-LOW-TOK');
      await mkdir(join(evTaskDir, 'solution', 'artifacts'), { recursive: true });
      await writeFile(
        join(evTaskDir, 'task_card.json'),
        JSON.stringify({
          task_id: 'EV-LOW-TOK',
          version: '1.0.0',
          software: [{ name: 'R Statistical Computing', package_id: 'r-base-core' }],
          requiredSystemPackages: ['r-base-core'],
        }),
        'utf8',
      );
      for (let i = 1; i <= 5; i += 1) {
        const rDir = join(evTaskDir, 'trajectories', `cal_run_0${i}`);
        await mkdir(rDir, { recursive: true });
        await writeFile(join(rDir, 'messages.json'), '[]\n', 'utf8');
        await writeFile(
          join(rDir, 'metadata.json'),
          JSON.stringify({
            run_id: `cal_run_0${i}`,
            reward: i <= 2 ? 1 : 0,
            raw_score: i <= 2 ? 1.0 : 0.0,
            success: i <= 2,
            timed_out: false,
            termination_status: 'completed',
            tool_calls: 12,
            trajectory_tokens_cl100k: 85_000, // 低于 128,000 下限
            professional_software_calls: 6,
            professional_software_breakdown: { 'R Statistical Computing': 6 },
          }) + '\n',
          'utf8',
        );
      }
      await ensureOrderV2TaskEvidence({ taskDir: evTaskDir });
      const calJson = JSON.parse(await readFile(join(evTaskDir, 'evidence', 'calibration.json'), 'utf8'));
      expect(calJson.quantitative_checks_met).toBe(false);
      expect(calJson.qualified).toBe(false);
      expect(calJson.buyer_metrics_passed).toBe(false);
      expect(String(calJson.failure_reason)).toContain('128000');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('P1-2 & P1-3 回归：order-v2-calibrate 兼容 software_and_tools 字段 + 缺镜像重评拒绝及已评分轨迹派生 evidence 刷新', async () => {
    // --- Part A (P1-2): taskCard.software_and_tools 回退读取（不丢专业软件调用与环境提示） ---
    const cardOnlyTools = {
      task_id: 'BIO-TOOLS-001',
      software_and_tools: [
        { name: 'Python', version: '3.11', package_id: 'python3' },
        { name: 'R / Bioconductor DESeq2', version: '4.3', executables: ['Rscript'], module_names: ['DESeq2'] },
        { name: 'LibreOffice', version: '7.6', executables: ['soffice'] },
      ],
      requiredSystemPackages: ['python3', 'r-bioc-deseq2', 'libreoffice'],
    };
    const resolvedTools = resolveOrderV2DeclaredSoftware(cardOnlyTools);
    expect(resolvedTools).toHaveLength(3);

    const sampleMsgs = [
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [
          {
            id: 'tc1',
            type: 'function' as const,
            function: { name: 'container_bash', arguments: '{"command":"Rscript -e \\"library(DESeq2)\\""}' },
          },
          {
            id: 'tc2',
            type: 'function' as const,
            function: { name: 'container_bash', arguments: '{"command":"soffice --headless --convert-to pdf memo.docx"}' },
          },
          {
            id: 'tc3',
            type: 'function' as const,
            function: { name: 'container_bash', arguments: '{"command":"python3 -c \\"print(42)\\""}' },
          },
        ],
        step_loss_mask: 1 as const,
      },
    ];
    const swSummary = summarizeOrderV2TaskCardSoftware(cardOnlyTools, sampleMsgs);
    expect(swSummary.softwareNamesPrompt).toContain('R / Bioconductor DESeq2 (4.3)');
    expect(swSummary.softwareNamesPrompt).toContain('LibreOffice (7.6)');
    expect(swSummary.swStats.allToolCalls).toBe(3);
    expect(swSummary.swStats.totalCalls).toBe(2);
    expect(swSummary.swStats.perSoftware).toEqual({
      'R / Bioconductor DESeq2': 1,
      LibreOffice: 1,
    });
    expect(resolveOrderV2DeclaredSoftware({})).toEqual([]);

    // --- Part B (P1-3): 初始 0/5 qualified:false -> 修补 grade.py 后离线重评 -> calibration.json & solvability.json 自动刷新为 2/5 qualified:true -> 批次封包通过 ---
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-p1-regrade-refresh-'));
    try {
      const taskId = 'FIN-V2-REGRADE-001';
      const taskDir = join(tmp, 'tasks', taskId);
      await mkdir(join(taskDir, 'environment', 'input'), { recursive: true });
      await mkdir(join(taskDir, 'solution', 'artifacts', 'output'), { recursive: true });
      await mkdir(join(taskDir, 'tests', 'reference', 'variants', 'M10_trap', 'output'), { recursive: true });

      const inputContent = '原始结算单：核定应付净额 880,000.00 元。\n';
      const inputSha = sha256Hex(Buffer.from(inputContent, 'utf8'));
      await writeFile(join(taskDir, 'environment', 'input', '附件1.txt'), inputContent, 'utf8');
      await writeFile(
        join(taskDir, 'environment', 'Dockerfile'),
        'FROM agentslastexam/ale-ubuntu22-docker:v1.1\nUSER root\nWORKDIR /workspace\nCOPY input/ /workspace/input/\nUSER user\n',
        'utf8',
      );
      await writeFile(join(taskDir, 'environment', 'requirements.lock'), 'openpyxl==3.1.5\n', 'utf8');
      await writeFile(join(taskDir, 'solution', 'solve.sh'), '#!/usr/bin/env bash\nset -euo pipefail\necho ok\n', 'utf8');
      await writeFile(join(taskDir, 'solution', 'artifacts', 'output', 'ans.json'), '{"net":880000}\n', 'utf8');
      await writeFile(
        join(taskDir, 'task.toml'),
        buildOrderV2TaskToml({
          owner: 'ale-team',
          dataPipeline: 'ale-v2',
          tags: ['business_finance'],
          timeoutSec: 5400,
          taskId,
          version: '1.0.0',
        }),
        'utf8',
      );

      const longInst = (
        '请读取容器只读目录 `/workspace/input/附件1.txt` 中的原始结算底稿，使用 R 环境完成应付净额交叉核验并输出 `/workspace/output/ans.json`（键名 `net`）。' +
        '请确保所有金额计算完全基于只读原始凭证并保留精确数值，严禁硬编码或访问外部网络。'
      ).repeat(6);
      await writeFile(join(taskDir, 'instruction.md'), longInst, 'utf8');
      await writeFile(
        join(taskDir, 'task_card.json'),
        JSON.stringify(
          {
            task_id: taskId,
            version: '1.0.0',
            domain: 'business_finance',
            sub_domain: 'audit',
            taxonomy: { domain_code: 'business_finance', subdomain_code: 'audit' },
            agentMustDo: ['核验只读结算单据输入', '调用 Rscript 复算净额', '写出结构化 JSON 结果'],
            software_and_tools: [{ name: 'R Statistical Computing', version: '4.3', package_id: 'r-base-core', executables: ['Rscript'] }],
            requiredSystemPackages: ['r-base-core'],
            inputs: [{ path: 'environment/input/附件1.txt', sha256: inputSha, required: true }],
            deliverables_contract: [{ path: 'output/ans.json', format: 'json', required: true }],
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'tests', 'rubric.json'),
        JSON.stringify({
          task_id: taskId,
          scale: { normalization: 'weighted_mean', pass_threshold: 1.0 },
          criteria: [{ criterion_id: 'C01', weight: 1, is_key_gate: true, grader_mapping: 'check_net' }],
        }) + '\n',
        'utf8',
      );
      await writeFile(
        join(taskDir, 'tests', 'reference', 'variants', 'manifest.json'),
        JSON.stringify({ variants: [{ id: 'M10_trap', kind: 'shallow_decoy_trap', expect_pass: false }] }) + '\n',
        'utf8',
      );

      const writeGrader = async (expectedNet: number) => {
        await writeFile(
          join(taskDir, 'tests', 'grade.py'),
          [
            '#!/usr/bin/env python3',
            'import argparse, json',
            'from pathlib import Path',
            'def check_net(): return True',
            'p = argparse.ArgumentParser()',
            'p.add_argument("--artifacts-dir", required=True)',
            'p.add_argument("--output", required=True)',
            'p.add_argument("--input-dir", required=False, default="")',
            'args = p.parse_args()',
            'f = Path(args.artifacts_dir) / "output" / "ans.json"',
            'ok = False',
            'if f.is_file():',
            '    d = json.loads(f.read_text("utf-8"))',
            `    ok = abs(float(d.get("net", -1)) - ${expectedNet}) <= 0.01`,
            'Path(args.output).write_text(json.dumps({"normalized_score": 1.0 if ok else 0.0, "reward": 1 if ok else 0, "key_gates_passed": ok, "success": ok, "items": [{"criterion_id": "C01", "score": 1.0 if ok else 0.0, "passed": ok, "observed": ok}]}))',
            '',
          ].join('\n'),
          'utf8',
        );
      };

      // 初始写入有错的 grade.py（误写成了 999999），5 路轨迹中前 2 路其实算出了正确的 880000，但初始全部被判 reward=0！
      await writeGrader(999999);
      const realisticRegradeMsgs = buildRealisticCalibrationMessages(longInst, 'Rscript -e "print(880000)"', 12);
      for (let i = 1; i <= 5; i += 1) {
        const rid = `cal_run_0${i}`;
        const rDir = join(taskDir, 'trajectories', rid);
        await mkdir(join(rDir, 'artifacts', 'output'), { recursive: true });
        await writeFile(
          join(rDir, 'artifacts', 'output', 'ans.json'),
          JSON.stringify({ net: i <= 2 ? 880000 : 500000 }),
          'utf8',
        );
        await writeFile(join(rDir, 'messages.json'), `${JSON.stringify(realisticRegradeMsgs)}\n`, 'utf8');
        await writeFile(
          join(rDir, 'metadata.json'),
          JSON.stringify(
            {
              schema_version: 'ale.order_v2.metadata.v1',
              task_id: taskId,
              task_version: '1.0.0',
              run_id: rid,
              run_index: i,
              model: 'gpt-6.3-astra',
              reasoning_effort: 'medium',
              harness: 'Codex',
              timeout_sec: 5400,
              timed_out: false,
              termination_status: 'completed',
              reward: 0,
              raw_score: 0.0,
              success: false,
              tool_calls: 12,
              professional_software_calls: 7,
              professional_software_breakdown: { 'R Statistical Computing 4.3': 7 },
              trajectory_tokens_cl100k: 145_000,
            },
            null,
            2,
          ) + '\n',
          'utf8',
        );
      }

      // 首次生成全套 9 份证据：此时 0/5 未过线，calibration.json 处于 qualified: false，solvability.json proof_run_id 为 null
      await ensureOrderV2TaskEvidence({
        taskDir,
        summary: { records: [{ check_id: 'CHK-05-DYNAMIC-QA', status: 'PASS', observed: 'ok' }] },
      });
      const initialCal = JSON.parse(await readFile(join(taskDir, 'evidence', 'calibration.json'), 'utf8'));
      const initialSolv = JSON.parse(await readFile(join(taskDir, 'evidence', 'solvability.json'), 'utf8'));
      expect(initialCal.total_runs).toBe(5);
      expect(initialCal.successes).toBe(0);
      expect(initialCal.qualified).toBe(false);
      expect(initialSolv.proof_run_id).toBeNull();

      // 封包在 0/5 时必须拒收
      await expect(
        buildOrderV2BatchPackage({
          batch_id: 'B-FAIL-0OF5',
          batch_version: '1.0.0',
          output_dir: join(tmp, 'out-fail-0of5'),
          create_zip: false,
          rights: { sources_statement: 'ok', license_statement: 'ok', closed_source_authorizations: 'none' },
          tasks: [{ task_id: taskId, task_dir: taskDir }],
        }),
      ).rejects.toThrow(/难度校准或买方定量门控未达标|运行证据不完整/);

      await writeGrader(880000);
      await expect(regradeOrderV2SavedRun({taskDir, runId:'cal_run_01'})).rejects.toThrow(/冻结的评分镜像/);
      // Exercise the evidence reducer independently with five recorded fixture scores.
      for (let i = 1; i <= 5; i++) {
        const metaFile = join(taskDir, 'trajectories', `cal_run_0${i}`, 'metadata.json');
        const meta = JSON.parse(await readFile(metaFile, 'utf8'));
        const reward = Number(i <= 2);
        await writeFile(metaFile, JSON.stringify({...meta,reward,raw_score:reward,success:reward===1,
          verifier:{reward,metrics:{normalized_score:reward}}}));
      }
      await ensureOrderV2TaskEvidence({taskDir,onlyTrajectoryDerived:true});
      const refreshedCal = JSON.parse(await readFile(join(taskDir, 'evidence', 'calibration.json'), 'utf8'));
      const refreshedSolv = JSON.parse(await readFile(join(taskDir, 'evidence', 'solvability.json'), 'utf8'));
      expect(refreshedCal.total_runs).toBe(5);
      expect(refreshedCal.successes).toBe(2);
      expect(refreshedCal.quantitative_checks_met).toBe(true);
      expect(refreshedCal.qualified).toBe(true);
      expect(refreshedSolv.proof_run_id).toBeNull();
      expect(refreshedSolv.reward).toBeNull();
      // 非轨迹派生的 negative_controls.json 仍保持原 CHK-05 PASS 内容未被覆盖破坏
      const keptNeg = JSON.parse(await readFile(join(taskDir, 'evidence', 'negative_controls.json'), 'utf8'));
      expect(['PASS','UNRUN']).toContain(keptNeg.chk05_status);
      expect(keptNeg.all_passed).toBeNull();

      // 校验 2：即便人为将 evidence/calibration.json 写回旧版 0/5 脏缓存，buildOrderV2BatchPackage 也会在校验前按 trajectories/*/metadata.json 强制重算放行！
      await writeFile(
        join(taskDir, 'evidence', 'calibration.json'),
        JSON.stringify({ total_runs: 5, success_count: 0, qualified: false, quantitative_checks_met: false, failure_reason: 'stale' }) + '\n',
        'utf8',
      );
      await expect(buildOrderV2BatchPackage({
        batch_id: 'B-RESCUED-2OF5',
        batch_version: '1.0.0',
        output_dir: join(tmp, 'out-rescued'),
        create_zip: false,
        rights: { sources_statement: 'ok', license_statement: 'ok', closed_source_authorizations: 'none' },
        tasks: [{ task_id: taskId, task_dir: taskDir }],
      })).rejects.toThrow(/运行证据不完整/);

      // 校验 3（反例保护）：当不存在 trajectories/ 目录且已有非空 calibration.json 时，ensureOrderV2TaskEvidence 保留原文件不清空
      const emptyTrajTaskDir = join(tmp, 'tasks', 'NO-TRAJ-KEEP');
      await mkdir(join(emptyTrajTaskDir, 'evidence'), { recursive: true });
      await writeFile(
        join(emptyTrajTaskDir, 'evidence', 'calibration.json'),
        JSON.stringify({ total_runs: 5, success_count: 2, qualified: true, custom_keep: true }) + '\n',
        'utf8',
      );
      await ensureOrderV2TaskEvidence({ taskDir: emptyTrajTaskDir });
      const preservedCal = JSON.parse(await readFile(join(emptyTrajTaskDir, 'evidence', 'calibration.json'), 'utf8'));
      expect(preservedCal.custom_keep).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('Official Buyer Pre-Review Format E2E Regression: 5-run self-contained single-task package + legacy draft migration + offline recompute_metrics.py exit 0', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-buyer-prereview-reg-'));
    try {
      const csvText = 'record_id,amount,discount,status\nR001,600000.00,50000.00,CONFIRMED\nR002,400000.00,20000.00,CONFIRMED\n';
      const csvSha = sha256Hex(Buffer.from(csvText, 'utf8'));

      const instV2 = [
        '# 医疗设备采购结算数据质量审计任务',
        '',
        '请读取只读目录 `/workspace/data/附件1.csv` 中的采购结算明细表，使用 DuckDB 对确认状态记录执行净额聚合审计，并将最终审计结果写入 `/workspace/submission/audit_summary.json`（包含 `confirmed_count` 与 `net_total` 两个字段）。',
        '',
        '【执行与交付要求】所有聚合计算须基于 `/workspace/data/附件1.csv` 原始只读数据完成，严禁修改原始数据或硬编码常量。请确保输出 JSON 结构合法且数值精确到小数点后两位，在断网 Linux 容器环境内可独立复现。',
      ]
        .join('\n')
        .repeat(3);

      // Grader uses assembled ale_grader_lib (GradeReporter + verify_frozen_inputs + parse_grade_cli_args with default /workspace & --reward-file!)
      const modernGraderPy = [
        '#!/usr/bin/env python3',
        'import json',
        'from pathlib import Path',
        'from ale_grader_lib import GradeReporter, parse_grade_cli_args, verify_frozen_inputs',
        '',
        'def check_summary(): return True',
        'def check_precision(): return True',
        '',
        'def main():',
        '    args = parse_grade_cli_args()',
        '    tests_dir = Path(__file__).resolve().parent',
        `    ok_in, mismatches = verify_frozen_inputs({"附件1.csv": "${csvSha}"}, input_dir=args.input_dir, artifacts_dir=args.artifacts_dir, tests_dir=tests_dir)`,
        '    rep = GradeReporter("EMR-AUDIT-V2-001", rubric_path=tests_dir / "rubric.json", pass_threshold=0.95, run_id=args.run_id)',
        '    sub_file = Path(args.artifacts_dir) / "submission" / "audit_summary.json"',
        '    if not ok_in or not sub_file.is_file():',
        '        rep.add_item("C01_net", 0.0, 930000.0, mismatches or "missing", "submission/audit_summary.json")',
        '        rep.add_item("C02_cnt", 0.0, 2, "missing", "submission/audit_summary.json")',
        '        rep.write(args.output, force_fail_reason="tampered_input" if not ok_in else None, reward_file=args.reward_file)',
        '        return',
        '    data = json.loads(sub_file.read_text("utf-8"))',
        '    c1 = abs(float(data.get("net_total", -1)) - 930000.0) <= 0.01',
        '    c2 = int(data.get("confirmed_count", -1)) == 2',
        '    rep.add_item("C01_net", 1.0 if c1 else 0.0, 930000.0, data.get("net_total"), "submission/audit_summary.json")',
        '    rep.add_item("C02_cnt", 1.0 if c2 else 0.0, 2, data.get("confirmed_count"), "submission/audit_summary.json")',
        '    rep.write(args.output, reward_file=args.reward_file)',
        '',
        'if __name__ == "__main__":',
        '    main()',
        '',
      ].join('\n');

      // --- Subtest 1: Native Harbor v2.0 camelCase draft + 5 run_001..005 trajectories -> deliverFromWorkbench -> recompute_metrics.py ---
      const modernTaskId = 'EMR-AUDIT-V2-001';
      const modernRights = {status:'provided',sources:[{path:'附件1.csv',authorization_reference:'fixture-only'}]};
      const modernLicense = 'Fixture authorization document.\n';
      const modernPkg = {
        rights_files: [{path:'sources.json',content:JSON.stringify(modernRights)},{path:'LICENSE.txt',content:modernLicense}],
        task_card: {
          taskId: modernTaskId,
          title: '医疗设备采购结算数据质量审计任务',
          software: ['Python 3.12', 'DuckDB 1.5.2'],
          requiredSystemPackages: ['ale-base-cpython312', 'duckdb'],
          agentMustDo: [
            'Inspect readonly CSV records in /workspace/data',
            'Execute DuckDB SQL aggregation on confirmed rows',
            'Write validated audit_summary.json to /workspace/submission',
          ],
          inputFiles: [{ path: 'environment/data/附件1.csv', sha256: csvSha }],
          vm: { timeout: 3600, vcpus: 2, memory_gb: 4, platform: 'linux-amd64', network: 'disabled' },
          taxonomy: { domain_code: 'healthcare_audit', subdomain_code: 'data_quality' },
        },
        solve_sh: '#!/usr/bin/env bash\nset -euo pipefail\nduckdb -c "SELECT 930000.00"\n',
        rubric_spec: {
          task_id: modernTaskId,
          scale: { normalization: 'weighted_mean', pass_threshold: 0.95, reference_target: { mode: 'deterministic' } },
          criteria: [
            {
              criterion_id: 'C01_net',
              prompt_basis: 'instruction.md',
              source_locator: 'environment/data/附件1.csv',
              observation_locator: 'submission/audit_summary.json',
              condition: 'check_summary',
              weight: 0.7,
              tolerance: '±0.01',
              is_key_gate: true,
              grader_mapping: 'check_summary',
            },
            {
              criterion_id: 'C02_cnt',
              prompt_basis: 'instruction.md',
              source_locator: 'environment/data/附件1.csv',
              observation_locator: 'submission/audit_summary.json',
              condition: 'check_precision',
              weight: 0.3,
              tolerance: 'exact',
              is_key_gate: false,
              grader_mapping: 'check_precision',
            },
          ],
        },
        grade_py: modernGraderPy,
        reference_files: [
          {
            path: 'submission/audit_summary.json',
            kind: 'json' as const,
            content: JSON.stringify({ confirmed_count: 2, net_total: 930000.0 }, null, 2),
          },
        ],
        variant_fixtures: [
          {
            id: 'M10_shallow_decoy_trap',
            kind: 'shallow_decoy_trap',
            expect_task_fail: true,
            files: [
              {
                path: 'submission/audit_summary.json',
                kind: 'json' as const,
                content: JSON.stringify({ confirmed_count: 2, net_total: 1000000.0 }),
              },
            ],
          },
        ],
      };

      const modernDraft = {
        question_version: 'qv1',
        rubric_version: 'rv1',
        task_name: '医疗设备采购结算数据质量审计任务',
        task_type: 'ale_task',
        question: instV2,
        attachment_ids: ['att-csv'],
        rubric: [{ id: 'R1', points: 100, description: 'Order v2', metadata: { ale_package: modernPkg } }],
        answer_approach: 'DuckDB SQL aggregation',
        reference_answer: '930000.00',
      };

      const modernStagedRoot = join(tmp, 'staged-modern');
      const modernStaged = await materializeAleTaskFromDraft({
        draft: modernDraft,
        taskIdFallback: modernTaskId,
        inputMaterials: [{ name: '附件1.csv', text: csvText }],
        outputParentDir: modernStagedRoot,
        executeDynamic: true,
      });

      for (let i = 1; i <= 5; i += 1) {
        const rName = `run_00${i}`;
        const rDir = join(modernStaged.task_dir, 'trajectories', rName);
        await mkdir(join(rDir, 'submission'), { recursive: true });
        const pass = i <= 2;
        await writeFile(
          join(rDir, 'submission', 'audit_summary.json'),
          JSON.stringify({ confirmed_count: 2, net_total: pass ? 930000.0 : 1000000.0 }),
          'utf8',
        );
        const msgs = buildRealisticCalibrationMessages(
          instV2,
          'duckdb -c "SELECT sum(amount - discount) FROM read_csv_auto(\'/workspace/data/附件1.csv\')"',
          12 + i,
        );
        await writeFile(join(rDir, 'messages.json'), `${JSON.stringify(msgs, null, 2)}\n`, 'utf8');
        await writeFile(
          join(rDir, 'codex-events.jsonl'),
          `${JSON.stringify({ type: 'thread.started', cwd: '/Users/jack/secret/path' })}\n`,
          'utf8',
        );
        await writeFile(
          join(rDir, 'metadata.json'),
          JSON.stringify({
            run: i,
            run_id: rName,
            started_utc: '2026-11-30T00:00:00Z',
            elapsed_seconds: 412.5,
            timeout: false,
            codex_exit_code: 0,
            verifier: { reward: pass ? 1 : 0, metrics: { normalized_score: pass ? 1.0 : 0.3 }, stdout: 'ALE_REWARD', stderr: '' },
            success: pass,
          }) + '\n',
          'utf8',
        );
      }

      await seedMockRuntimeReceipts(modernStaged.task_dir);
      const modernOutDir = join(tmp, 'archive-modern');
      await deliverFromWorkbench(
        {
          version: 1,
          project_id: 'proj-modern',
          workflow_id: 'wf-modern',
          title: '医疗设备采购结算数据质量审计任务',
          source_digest: '1'.repeat(64),
          delivery_digest: '2'.repeat(64),
          question_version: 'qv1',
          rubric_version: 'rv1',
          question: modernDraft,
          acceptance: { decision: 'accepted' },
          attachments: [{ id: 'att-csv', name: '附件1.csv', sha256: csvSha, text: csvText }],
          ale_staged: {
            task_id: modernTaskId,
            staged_task_dir: modernStaged.task_dir,
            source_digest: '1'.repeat(64),
            has_runs: false,
            has_review: false,
            has_staged_grade_py: false,
            has_trajectories: true,
          },
        },
        modernOutDir,
      );

      const pkgRoot = join(modernOutDir, modernTaskId);
      expect(JSON.parse(await readFile(join(pkgRoot,'rights/sources.json'),'utf8'))).toEqual(modernRights);
      expect(await readFile(join(pkgRoot,'rights/LICENSE.txt'),'utf8')).toBe(modernLicense);
      expect(existsSync(join(pkgRoot, 'tests', 'Dockerfile'))).toBe(true);
      expect(existsSync(join(pkgRoot, 'environment', 'data', '附件1.csv'))).toBe(true);
      expect(existsSync(join(pkgRoot, 'solution', 'reference_output', 'audit_summary.json'))).toBe(true);
      expect(existsSync(join(pkgRoot, 'reports', 'tokenizer_cache', '9b5ad71b2ce5302211f9c61530b329a4922fc6a4'))).toBe(true);

      // Verify exact 5 items in each run_001..run_005, scrubbed codex-events.jsonl, and zero nulls in messages.json
      const { readdir: fsReaddir } = await import('node:fs/promises');
      for (let i = 1; i <= 5; i += 1) {
        const runPath = join(pkgRoot, 'trajectories', `run_00${i}`);
        const items = (await fsReaddir(runPath)).sort();
        expect(items).toEqual(['codex-events.jsonl', 'messages.json', 'metadata.json', 'sandbox-tool-calls.jsonl', 'submission']);
        const evScrubbed = await readFile(join(runPath, 'codex-events.jsonl'), 'utf8');
        expect(evScrubbed).not.toContain('/Users/jack');
        const parsedMsgs = JSON.parse(await readFile(join(runPath, 'messages.json'), 'utf8'));
        for (const m of parsedMsgs) {
          expect(typeof m.content).toBe('string');
          expect(m.reasoning_content).not.toBeNull();
        }
        const meta = JSON.parse(await readFile(join(runPath, 'metadata.json'), 'utf8'));
        expect(Array.isArray(meta.verified_duckdb_tool_call_ordinals)).toBe(true);
        expect(meta.verified_duckdb_tool_call_ordinals.length).toBe(7);
      }

      // Run python3 <pkg>/reports/recompute_metrics.py offline via reports/tokenizer_cache!
      const auditModern = await runAsyncCmd(
        'python3',
        ['-B', join(pkgRoot, 'reports', 'recompute_metrics.py')],
        {
          cwd: pkgRoot,
          env: {
            ...process.env,
            TIKTOKEN_CACHE_DIR: join(pkgRoot, 'reports', 'tokenizer_cache'),
            PYTHONDONTWRITEBYTECODE: '1',
          },
          timeoutMs: 30_000,
        },
      );
      if (auditModern.status !== 0) {
        throw new Error(`recompute_metrics.py failed on modern package: ${auditModern.stderr}\n${auditModern.stdout}`);
      }
      expect(auditModern.status).toBe(0);
      const auditModernJson = JSON.parse(auditModern.stdout);
      expect(auditModernJson.records).toHaveLength(5);
      expect(auditModernJson.average_observable_tokens).toBeGreaterThanOrEqual(128000);

      // --- Subtest 2: Legacy draft backward compatibility (snake_case task_id, /workspace/input, /workspace/output, cal_run_01..05 with null content) ---
      const legacyTaskId = 'LEGACY-MIGRATE-V2-002';
      const legacyInst = (
        '# 供应链结算历史草稿迁移兼容性测试\n\n' +
        '请读取 `/workspace/input/附件1.csv` 中的历史结算表，调用 DuckDB 核定净额并写入 `/workspace/output/legacy_net.txt`（单行输出确认净额数值）。' +
        '所有核算均须在断网沙盒中基于原始 CSV 完成，严禁硬编码或篡改输入。'
      ).repeat(4);
      const legacyGrader = [
        '#!/usr/bin/env python3',
        'import argparse, json',
        'from pathlib import Path',
        'def check_legacy(): return True',
        'def check_fmt(): return True',
        'p = argparse.ArgumentParser()',
        'p.add_argument("--artifacts-dir", required=True)',
        'p.add_argument("--output", required=True)',
        'p.add_argument("--input-dir", required=False, default="")',
        'args = p.parse_args()',
        'f = Path(args.artifacts_dir) / "output" / "legacy_net.txt"',
        'val = f.read_text("utf-8").strip() if f.is_file() else ""',
        'ok = (val == "930000.00")',
        'Path(args.output).write_text(json.dumps({"normalized_score": 1.0 if ok else 0.0, "reward": 1 if ok else 0, "key_gates_passed": ok, "success": ok, "items": [{"criterion_id": "C1", "score": 1.0 if ok else 0.0, "passed": ok, "observed": val}, {"criterion_id": "C2", "score": 1.0 if ok else 0.0, "passed": ok, "observed": val}]}))',
        '',
      ].join('\n');

      const legacyV2Pkg = {
        task_card: {
          task_id: legacyTaskId,
          version: '1.0.0',
          domain: 'business_finance',
          sub_domain: 'supply_chain',
          task_family: 'reconciliation',
          canary: 'ALE-CANARY-LEGACY-MIGRATE-002',
          agentMustDo: ['Read input CSV', 'Calculate net amount', 'Write result'],
          software_and_tools: [{ name: 'DuckDB', version: '1.5.2', package_id: 'duckdb', executables: ['duckdb'] }],
          network: { allow_internet: false },
          inputs: [{ path: 'environment/input/附件1.csv', sha256: csvSha, required: true }],
          deliverables_contract: [{ path: 'output/legacy_net.txt', format: 'txt', required: true }],
        },
        task_toml: `[metadata]\ntask_id = "${legacyTaskId}"\nowner = "local"\ndata_pipeline = "legacy"\ntags = ["finance"]\n\n[agent]\ntimeout_sec = 3600\n`,
        dockerfile: 'FROM agentslastexam/ale-ubuntu22-docker:v1.1\nUSER root\nCOPY input/ /workspace/input/\nUSER user\n',
        solve_sh: '#!/usr/bin/env bash\nset -euo pipefail\necho "930000.00" > /workspace/output/legacy_net.txt\n',
        rubric_spec: {
          task_id: legacyTaskId,
          scale: { normalization: 'weighted_mean', pass_threshold: 0.95, reference_target: { mode: 'deterministic' } },
          criteria: [
            { criterion_id: 'C1', prompt_basis: 'inst', source_locator: '附件1.csv', observation_locator: 'output/legacy_net.txt', condition: 'check_legacy', weight: 0.7, tolerance: 'exact', is_key_gate: true, grader_mapping: 'check_legacy' },
            { criterion_id: 'C2', prompt_basis: 'inst', source_locator: '附件1.csv', observation_locator: 'output/legacy_net.txt', condition: 'check_fmt', weight: 0.3, tolerance: 'exact', is_key_gate: false, grader_mapping: 'check_fmt' },
          ],
        },
        grade_py: legacyGrader,
        reference_files: [{ path: 'output/legacy_net.txt', kind: 'text' as const, content: '930000.00\n' }],
        variant_fixtures: [
          {
            id: 'M10_shallow_decoy_trap',
            kind: 'shallow_decoy_trap',
            expect_task_fail: true,
            files: [{ path: 'output/legacy_net.txt', kind: 'text' as const, content: '1000000.00\n' }],
          },
        ],
      };

      const legacyDraft = {
        question_version: 'qv1',
        rubric_version: 'rv1',
        task_name: '供应链结算历史草稿迁移测试',
        task_type: 'ale_task',
        question: legacyInst,
        attachment_ids: ['att-csv'],
        rubric: [{ id: 'R1', points: 100, description: 'Legacy V2', metadata: { ale_package: legacyV2Pkg } }],
        answer_approach: '历史草稿迁移',
        reference_answer: '930000.00',
      };

      const legacyStagedRoot = join(tmp, 'staged-legacy');
      const legacyStaged = await materializeAleTaskFromDraft({
        draft: legacyDraft,
        taskIdFallback: legacyTaskId,
        inputMaterials: [{ name: '附件1.csv', text: csvText }],
        outputParentDir: legacyStagedRoot,
        executeDynamic: true,
      });

      const bigRawToolOut = 'row=1 val=930000.00\n'.repeat(3200);
      for (let i = 1; i <= 5; i += 1) {
        const rid = `cal_run_0${i}`;
        const rDir = join(legacyStaged.task_dir, 'trajectories', rid);
        await mkdir(join(rDir, 'artifacts', 'output'), { recursive: true });
        await writeFile(join(rDir, 'artifacts', 'output', 'legacy_net.txt'), i === 1 ? '930000.00\n' : '0\n', 'utf8');
        const legacyNullMsgs: any[] = [{ role: 'user', content: legacyInst, step_loss_mask: 0 }];
        for (let c = 1; c <= 11; c += 1) {
          legacyNullMsgs.push({
            role: 'assistant',
            content: null,
            reasoning_content: null,
            tool_calls: [
              { id: `lc_${c}`, type: 'function', function: { name: 'container_bash', arguments: '{"command":"duckdb -c \\"SELECT 930000\\""}' } },
            ],
            step_loss_mask: 1,
          });
          legacyNullMsgs.push({
            role: 'tool',
            tool_call_id: `lc_${c}`,
            name: 'container_bash',
            content: bigRawToolOut,
            step_loss_mask: 0,
          });
        }
        await writeFile(join(rDir, 'messages.json'), JSON.stringify(legacyNullMsgs), 'utf8');
        await writeFile(join(rDir, 'raw_codex_events.jsonl'), '{"type":"thread.started","cwd":"/Users/jack/private"}\n', 'utf8');
        await writeFile(join(rDir, 'grade.json'), JSON.stringify({ normalized_score: i === 1 ? 1.0 : 0.0, success: i === 1 }), 'utf8');
        await writeFile(
          join(rDir, 'metadata.json'),
          JSON.stringify({
            run_id: rid,
            timed_out: false,
            reward: i === 1 ? 1 : 0,
            raw_score: i === 1 ? 1.0 : 0.0,
            success: i === 1,
            tool_calls: 11,
            professional_software_calls: 11,
            trajectory_tokens_cl100k: 999, // intentionally wrong legacy value to verify recomputation!
          }),
          'utf8',
        );
      }

      await seedMockRuntimeReceipts(legacyStaged.task_dir);
      const legacyOutDir = join(tmp, 'archive-legacy');
      await deliverFromWorkbench(
        {
          version: 1,
          project_id: 'proj-legacy',
          workflow_id: 'wf-legacy',
          title: '供应链结算历史草稿迁移测试',
          source_digest: '3'.repeat(64),
          delivery_digest: '4'.repeat(64),
          question_version: 'qv1',
          rubric_version: 'rv1',
          question: legacyDraft,
          acceptance: { decision: 'accepted' },
          attachments: [{ id: 'att-csv', name: '附件1.csv', sha256: csvSha, text: csvText }],
          ale_staged: {
            task_id: legacyTaskId,
            staged_task_dir: legacyStaged.task_dir,
            source_digest: '3'.repeat(64),
            has_runs: false,
            has_review: false,
            has_staged_grade_py: false,
            has_trajectories: true,
          },
        },
        legacyOutDir,
      );

      const migratedPkg = join(legacyOutDir, legacyTaskId);
      expect(existsSync(join(migratedPkg, 'trajectories', 'run_001', 'submission', 'legacy_net.txt'))).toBe(true);
      expect(existsSync(join(migratedPkg, 'trajectories', 'cal_run_01'))).toBe(false);
      expect(existsSync(join(migratedPkg, 'trajectories', 'run_001', 'raw_codex_events.jsonl'))).toBe(false);
      expect(existsSync(join(migratedPkg, 'trajectories', 'run_001', 'grade.json'))).toBe(false);
      expect(existsSync(join(migratedPkg, 'trajectories', 'run_001', 'artifacts'))).toBe(false);

      const auditMigrated = await runAsyncCmd(
        'python3',
        ['-B', join(migratedPkg, 'reports', 'recompute_metrics.py')],
        {
          cwd: migratedPkg,
          env: {
            ...process.env,
            TIKTOKEN_CACHE_DIR: join(migratedPkg, 'reports', 'tokenizer_cache'),
            PYTHONDONTWRITEBYTECODE: '1',
          },
          timeoutMs: 30_000,
        },
      );
      if (auditMigrated.status !== 0) {
        throw new Error(`recompute_metrics.py failed on migrated package: ${auditMigrated.stderr}\n${auditMigrated.stdout}`);
      }
      expect(auditMigrated.status).toBe(0);

      // --- Subtest 3: batch-package.ts <batch_spec.json> CLI auto-routes to Order v2 when tasks have task.toml + batch recompute_metrics.py passes ---
      const specPath = join(tmp, 'spec-v2.json');
      const specBatchOut = join(tmp, 'spec-batch-out');
      await writeFile(
        specPath,
        JSON.stringify({
          batch_id: 'SPEC-AUTO-V2',
          batch_version: '2.0.0',
          output_dir: specBatchOut,
          license_and_authorization: {
            training_use_authorized: true,
            commercial_use_authorized: true,
            statement: 'Authorized for training and commercial evaluation.',
          },
          tasks: [
            { task_id: modernTaskId, task_dir: pkgRoot, material_package_id: 'M1', environment_id: 'E1' },
            { task_id: legacyTaskId, task_dir: migratedPkg, material_package_id: 'M2', environment_id: 'E2' },
          ],
        }),
        'utf8',
      );
      const specCliRun = await runAsyncCmd(process.execPath, [BATCH_PKG_CLI, specPath], { timeoutMs: 60_000 });
      if (specCliRun.status !== 0) {
        throw new Error(`batch-package <spec.json> failed: ${specCliRun.stderr}\n${specCliRun.stdout}`);
      }
      expect(specCliRun.status).toBe(0);

      const batchRecompute = await runAsyncCmd(
        'python3',
        ['-B', join(specBatchOut, 'batch', 'reports', 'recompute_metrics.py')],
        {
          cwd: join(specBatchOut, 'batch'),
          env: {
            ...process.env,
            TIKTOKEN_CACHE_DIR: join(specBatchOut, 'batch', 'reports', 'tokenizer_cache'),
            PYTHONDONTWRITEBYTECODE: '1',
          },
          timeoutMs: 30_000,
        },
      );
      if (batchRecompute.status !== 0) {
        throw new Error(`batch recompute_metrics.py failed: ${batchRecompute.stderr}\n${batchRecompute.stdout}`);
      }
      expect(batchRecompute.status).toBe(0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('Wave-4 Closure Regression: forensic host-path/org scrubbing, strict ASCII sort & manifest self-exclusion, single-vs-batch 0-diff byte idempotency + Poppler, base64 xlsx/docx + debs/INI wheels, and missing verifier leaves stored metadata intact', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ale-v2-wave4-closure-'));
    const verifierSpy = spyOn(calibration, 'prepareOrderV2ArtifactVerifier').mockResolvedValue(undefined as any);
    try {
      // --- (b1) Strict ASCII byte order vs localeCompare ---
      const sampleNames = ['manifest.json', 'README.md', 'foo_bar.txt', 'foo-bar.txt', 'foo/bar.txt', 'a_file.txt'];
      const sortedAscii = [...sampleNames].sort(compareAsciiCodepoint);
      expect(sortedAscii).toEqual([
        'README.md',
        'a_file.txt',
        'foo-bar.txt',
        'foo/bar.txt',
        'foo_bar.txt',
        'manifest.json',
      ]);

      // --- (d1) container-mcp-bridge wraps docker exec with timeout -k 5s ---
      const bridgeExec = buildLockedContainerExecArgs({
        workdir: '/workspace',
        containerId: 'ale-run-abcdef123456',
        command: 'pdftotext "/workspace/data/a.pdf" - | head -n 5',
        timeoutSec: 45,
      });
      expect(bridgeExec.clampedSec).toBe(45);
      expect(bridgeExec.args).toContain('ale_container_exec');
      expect(bridgeExec.args.join(' ')).toContain('exec timeout -k 5s 45s bash -lc "$1"');
      expect(bridgeExec.args[bridgeExec.args.length - 1]).toBe('pdftotext "/workspace/data/a.pdf" - | head -n 5');

      // --- (a + b + c + d) Full Task Materialization -> Pre-existing Rich Evidence -> Single Finalize -> Batch Finalize 0-Diff ---
      const taskId = 'DOC-POPPLER-W4-001';
      const pdfStubBytes = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n', 'utf8');
      const pdfSha = sha256Hex(pdfStubBytes);

      const rawXlsxBinary = Buffer.from('PK\x03\x04FAKE_PREBUILT_XLSX_BINARY_PAYLOAD_0123456789', 'utf8');
      const rawDocxBinary = Buffer.from('PK\x03\x04FAKE_PREBUILT_DOCX_BINARY_PAYLOAD_9876543210', 'utf8');
      const fakeDebBinary = Buffer.from('!<arch>\ndebian-binary   0           0     0     100644  4         `\n2.0\n', 'utf8');
      const fakeWheelPy = await runAsyncCmd('python3', [
        '-B',
        '-c',
        [
          'import base64, io, zipfile',
          'buf = io.BytesIO()',
          'with zipfile.ZipFile(buf, "w") as z:',
          '    z.writestr("dummy_pkg/__init__.py", "X = 1\\n")',
          'print(base64.b64encode(buf.getvalue()).decode("ascii"))',
        ].join('\n'),
      ]);
      expect(fakeWheelPy.status).toBe(0);
      const fakeWheelB64 = fakeWheelPy.stdout.trim();

      const instText = [
        '# 跨境贸易单证 PDF 提取与结算审计任务',
        '',
        '1. 请使用 Poppler 工具链（`pdftotext` / `pdfinfo`）解析 `/workspace/data/invoice.pdf` 中的发票条款与页数元数据。',
        '2. 将核定结果写入 `/workspace/submission/summary.json`（含 `invoice_total` 字段），并同步提交 `/workspace/submission/prebuilt.xlsx` 与 `/workspace/submission/memo.docx`。',
        '',
        '【执行要求】全部核验必须在断网 Linux 沙盒中基于 `/workspace/data/invoice.pdf` 独立完成，严禁篡改只读输入或硬编码汇总结果。',
      ]
        .join('\n')
        .repeat(3);

      const gradePyWithInternalComment = [
        '#!/usr/bin/env python3',
        '"""Task grader.',
        'Includes R01 engineering fixes and R01 grader edge cases notes from internal review.',
        '"""',
        'import json',
        'from pathlib import Path',
        'from ale_grader_lib import GradeReporter, parse_grade_cli_args, verify_frozen_inputs',
        '',
        'def check_invoice_total(): return True',
        'def check_files_present(): return True',
        '',
        'def main():',
        '    args = parse_grade_cli_args()',
        '    tests_dir = Path(__file__).resolve().parent',
        `    ok_in, mismatches = verify_frozen_inputs({"invoice.pdf": "${pdfSha}"}, input_dir=args.input_dir, artifacts_dir=args.artifacts_dir, tests_dir=tests_dir)`,
        `    rep = GradeReporter("${taskId}", rubric_path=tests_dir / "rubric.json", pass_threshold=0.95, run_id=args.run_id)`,
        '    art = Path(args.artifacts_dir)',
        '    sub = art / "submission" if (art / "submission").is_dir() else art',
        '    jf = sub / "summary.json"',
        '    xf = sub / "prebuilt.xlsx"',
        '    df = sub / "memo.docx"',
        '    if not ok_in:',
        '        rep.add_item("C01_total", 0.0, 520000.0, mismatches, "submission/summary.json")',
        '        rep.add_item("C02_files", 0.0, True, False, "submission/")',
        '        rep.write(args.output, force_fail_reason="tampered_readonly_input", reward_file=args.reward_file)',
        '        return',
        '    if not jf.is_file():',
        '        rep.fail_all_missing("missing_summary_json")',
        '        rep.write(args.output, reward_file=args.reward_file)',
        '        return',
        '    d = json.loads(jf.read_text("utf-8"))',
        '    c1 = abs(float(d.get("invoice_total", -1)) - 520000.0) <= 0.01',
        '    c2 = xf.is_file() and df.is_file()',
        '    rep.add_item("C01_total", 1.0 if c1 else 0.0, 520000.0, d.get("invoice_total"), "submission/summary.json")',
        '    rep.add_item("C02_files", 1.0 if c2 else 0.0, True, c2, "submission/")',
        '    rep.write(args.output, reward_file=args.reward_file)',
        '',
        'if __name__ == "__main__":',
        '    main()',
        '',
      ].join('\n');

      const w4Pkg = {
        task_card: {
          taskId,
          title: '跨境贸易单证 PDF 提取与结算审计任务',
          software: ['Python 3.12', 'Poppler 22.02.0', 'GLPK 5.0', 'OpenBabel 3.1.1'],
          requiredSystemPackages: ['ale-base-cpython312', 'poppler-utils', 'glpk-utils', 'openbabel'],
          agentMustDo: [
            'Extract PDF metadata and text with Poppler utilities',
            'Solve linear allocation check with glpsol and OpenBabel',
            'Emit validated JSON, XLSX, and DOCX deliverables to /workspace/submission',
          ],
          inputFiles: [{ path: 'environment/data/invoice.pdf', sha256: pdfSha }],
          vm: { timeout: 3600, vcpus: 2, memory_gb: 4, platform: 'linux-amd64', network: 'disabled' },
          taxonomy: { domain_code: 'business_finance', subdomain_code: 'trade_audit' },
        },
        // Intentionally include "[verifier]" + "environment_mode = \"separate\"" WITH internal org owner="lvgou-ai-distill" to test P0-3 normalization!
        task_toml: [
          'version = "1.0"',
          '[metadata]',
          `task_id = "${taskId}"`,
          'owner = "lvgou-ai-distill"',
          'data_pipeline = "ai-distill-v2"',
          'tags = ["business_finance", "trade_audit"]',
          '[verifier]',
          'timeout_sec = 600.0',
          'environment_mode = "separate"',
          '[agent]',
          'timeout_sec = 3600.0',
        ].join('\n'),
        dockerfile: [
          'FROM agentslastexam/ale-ubuntu22-docker:v1.1',
          'USER root',
          'RUN apt-get update && apt-get install -y poppler-utils glpk-utils openbabel && rm -rf /var/lib/apt/lists/*',
          'USER user',
        ].join('\n'),
        // Non-pip INI section [python_wheels] in requirements.lock (P1-3)
        requirements_lock: '[python_wheels]\ndummy_pkg = "0.1.0"\n',
        environment_files: [
          { path: 'debs/sample_offline.deb', kind: 'base64' as const, content: fakeDebBinary.toString('base64') },
          { path: 'wheels/dummy_pkg-0.1.0-py3-none-any.whl', kind: 'base64' as const, content: fakeWheelB64 },
        ],
        solve_sh: '#!/usr/bin/env bash\nset -euo pipefail\npdftotext /workspace/data/invoice.pdf - >/dev/null\n',
        rubric_spec: {
          task_id: taskId,
          scale: { normalization: 'weighted_mean', pass_threshold: 0.95, reference_target: { mode: 'deterministic' } },
          criteria: [
            {
              criterion_id: 'C01_total',
              prompt_basis: '解析 invoice.pdf 并写入 summary.json',
              source_locator: 'environment/input/invoice.pdf',
              observation_locator: 'output/summary.json',
              condition: 'invoice_total == 520000.0',
              weight: 0.7,
              tolerance: '±0.01',
              is_key_gate: true,
              grader_mapping: 'check_invoice_total',
            },
            {
              criterion_id: 'C02_files',
              prompt_basis: '提交 prebuilt.xlsx 与 memo.docx',
              source_locator: 'environment/input/invoice.pdf',
              observation_locator: 'output/prebuilt.xlsx',
              condition: 'prebuilt.xlsx and memo.docx present',
              weight: 0.3,
              tolerance: 'exact',
              is_key_gate: false,
              grader_mapping: 'check_files_present',
            },
          ],
        },
        grade_py: gradePyWithInternalComment,
        // Test kind: "base64" on .xlsx and .docx BEFORE extension check (P1-5)!
        reference_files: [
          { path: 'submission/summary.json', kind: 'json' as const, content: '{"invoice_total": 520000.0}\n' },
          { path: 'submission/prebuilt.xlsx', kind: 'base64' as const, content: rawXlsxBinary.toString('base64') },
          { path: 'submission/memo.docx', kind: 'base64' as const, content: rawDocxBinary.toString('base64') },
        ],
        variant_fixtures: [
          {
            id: 'M07_tampered_input_in_sub',
            kind: 'single_factor_fail',
            target_criterion_id: 'C01_total',
            expect_task_fail: true,
            files: [
              { path: 'input/invoice.pdf', kind: 'text' as const, content: 'TAMPERED_PDF_BYTES' },
              { path: 'submission/summary.json', kind: 'json' as const, content: '{"invoice_total": 520000.0}\n' },
              { path: 'submission/prebuilt.xlsx', kind: 'base64' as const, content: rawXlsxBinary.toString('base64') },
              { path: 'submission/memo.docx', kind: 'base64' as const, content: rawDocxBinary.toString('base64') },
            ],
          },
          {
            id: 'M10_shallow_decoy_trap',
            kind: 'shallow_decoy_trap',
            expect_task_fail: true,
            files: [
              { path: 'submission/summary.json', kind: 'json' as const, content: '{"invoice_total": 100000.0}\n' },
              { path: 'submission/prebuilt.xlsx', kind: 'base64' as const, content: rawXlsxBinary.toString('base64') },
              { path: 'submission/memo.docx', kind: 'base64' as const, content: rawDocxBinary.toString('base64') },
            ],
          },
        ],
      };

      const stagedOut = join(tmp, 'staged');
      const staged = await materializeAleTaskFromDraft({
        draft: {
          question_version: 'qv1',
          rubric_version: 'rv1',
          task_name: '跨境贸易单证 PDF 提取与结算审计任务',
          task_type: 'ale_task',
          question: instText,
          attachment_ids: ['att-pdf'],
          rubric: [{ id: 'R1', points: 100, description: 'Order v2', metadata: { ale_package: w4Pkg } }],
          answer_approach: 'Poppler + GLPK + OpenBabel',
          reference_answer: '520000.0',
        },
        taskIdFallback: taskId,
        inputMaterials: [{ name: 'invoice.pdf', bytes: pdfStubBytes }],
        outputParentDir: stagedOut,
        executeDynamic: true,
      });

      // Verify (d): base64 .xlsx and .docx written byte-for-byte + environment_files written + M07 tampered input caught!
      expect(Buffer.compare(await readFile(join(staged.task_dir, 'solution/reference_output/prebuilt.xlsx')), rawXlsxBinary)).toBe(0);
      expect(Buffer.compare(await readFile(join(staged.task_dir, 'solution/reference_output/memo.docx')), rawDocxBinary)).toBe(0);
      expect(existsSync(join(staged.task_dir, 'tests/runtime/offline_pkgs/sample_offline.deb'))).toBe(true);
      expect(existsSync(join(staged.task_dir, 'tests/runtime/base/wheels/dummy_pkg-0.1.0-py3-none-any.whl'))).toBe(true);
      expect(staged.summary.all_required_passed).toBe(true);

      const synthVerDfText = await readFile(join(staged.task_dir, 'tests/Dockerfile'), 'utf8');
      expect(synthVerDfText).toContain('COPY runtime/offline_pkgs /tmp/ale-offline-pkgs');
      expect(synthVerDfText).toContain('COPY test.sh /tests/test.sh');
      expect(synthVerDfText).toContain('COPY *.py /tests/');
      expect(synthVerDfText).not.toContain('-r /tmp/ale-requirements.lock');
      expect(synthVerDfText).toContain('/tmp/ale-wheels/*.whl');

      const normEnvDfText = await readFile(join(staged.task_dir, 'environment/Dockerfile'), 'utf8');
      expect(normEnvDfText).toContain('COPY README.md /workspace/README.md');
      expect(normEnvDfText).toContain('touch -d @0');

      // Seed container-verified rich evidence (P1-1: software_checks & negative_controls probes) to verify preservation!
      await mkdir(join(staged.task_dir, 'evidence'), { recursive: true });
      await writeFile(
        join(staged.task_dir, 'evidence', 'software_gate.json'),
        JSON.stringify(
          {
            software_checks: [
              {
                name: 'Poppler 22.02.0',
                version: '22.02.0',
                package_id: 'poppler-utils',
                verify_command: 'pdftotext -v',
                verify_passed: true,
                verify_output: 'pdftotext version 22.02.0',
                removal_test_passed: true,
                removal_observed: 'solve_exit=127, reward=0',
                restored_reference_reward: 1,
              },
              {
                name: 'GLPK 5.0',
                version: '5.0',
                package_id: 'glpk-utils',
                verify_command: 'glpsol --version',
                verify_passed: true,
                verify_output: 'GLPSOL 5.0',
                removal_test_passed: true,
                removal_observed: 'solve_exit=127, reward=0',
                restored_reference_reward: 1,
              },
              {
                name: 'OpenBabel 3.1.1',
                version: '3.1.1',
                package_id: 'openbabel',
                verify_command: 'obabel -V',
                verify_passed: true,
                verify_output: 'Open Babel 3.1.1',
                removal_test_passed: true,
                removal_observed: 'solve_exit=127, reward=0',
                restored_reference_reward: 1,
              },
            ],
            all_passed: true,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );

      // Seed 5 calibration runs containing host paths (/Users/alice, C:\Users\bob, /opt/harbor_host, .codex/skills, lvgou, ai-distill)
      // AND skip_host_skill_discovery warning in codex-events.jsonl AND stale ALE_REWARD=0 in run_001 before regrade!
      for (let i = 1; i <= 5; i += 1) {
        const rName = `run_00${i}`;
        const rDir = join(staged.task_dir, 'trajectories', rName);
        await mkdir(join(rDir, 'submission'), { recursive: true });
        const pass = i <= 2;
        await writeFile(
          join(rDir, 'submission', 'summary.json'),
          JSON.stringify({ invoice_total: pass ? 520000.0 : 100000.0 }),
          'utf8',
        );
        await writeFile(join(rDir, 'submission', 'prebuilt.xlsx'), rawXlsxBinary);
        await writeFile(join(rDir, 'submission', 'memo.docx'), rawDocxBinary);

        const msgs = buildRealisticCalibrationMessages(
          instText,
          'pdftotext /workspace/data/invoice.pdf - && glpsol --version && obabel -V',
          12,
        );
        // Inject host paths into reasoning_content, tool_calls.arguments, and tool content!
        msgs[2].reasoning_content =
          'Checking /Users/alice/.codex/skills and C:\\Users\\bob\\lvgou\\ai-distill and /opt/harbor_host/secret.';
        msgs[2].tool_calls[0].function.arguments = JSON.stringify({
          command:
            'pdftotext /workspace/data/invoice.pdf - && glpsol --version && obabel -V # /Users/alice/lvgou/ai-distill',
        });
        msgs[3].content = JSON.stringify({
          content: [
            {
              type: 'text',
              text:
                'Exit code: 0\nLoaded from /Users/alice/.codex/skills and /opt/harbor_host/ai-distill\n' +
                'audited_line=520000.00 status=ok\n'.repeat(1600),
            },
          ],
          structured_content: null,
        });
        await writeFile(join(rDir, 'messages.json'), `${JSON.stringify(msgs, null, 2)}\n`, 'utf8');
        await writeFile(
          join(rDir, 'sandbox-tool-calls.jsonl'),
          `${JSON.stringify({
            id: 1,
            name: 'run_shell',
            arguments: { command: 'cat /Users/alice/lvgou/ai-distill/secret.txt && pdftotext /workspace/data/invoice.pdf -' },
            result: 'Exit code: 0\nC:\\Users\\bob\\.codex\\skills /opt/harbor_host',
          })}\n`,
          'utf8',
        );
        await writeFile(
          join(rDir, 'codex-events.jsonl'),
          [
            JSON.stringify({
              type: 'warning',
              message: 'Under-development features enabled: skip_host_skill_discovery',
            }),
            JSON.stringify({
              type: 'thread.started',
              thread_id: rName,
              cwd: '/Users/alice/Documents/lvgou/ai-distill',
            }),
          ].join('\n') + '\n',
          'utf8',
        );
        await writeFile(
          join(rDir, 'metadata.json'),
          JSON.stringify({
            run: i,
            run_id: rName,
            model: 'gpt-6.1-sol',
            reasoning_effort: 'high',
            started_utc: '2026-11-30T02:00:00.000Z',
            elapsed_seconds: 320.5,
            timeout: false,
            codex_exit_code: 0,
            // Run 1 starts with stale ALE_REWARD=0 before regradeOrderV2SavedRun!
            verifier: {
              reward: i === 2 ? 1 : 0,
              metrics: { normalized_score: i === 2 ? 1.0 : 0.0 },
              stdout: i === 1 ? 'ALE_REWARD=0 RAW_SCORE=0.000000\n' : 'ALE_REWARD=1 RAW_SCORE=1.000000\n',
              stderr: i === 1 ? 'old_stale_error' : '',
            },
            success: i === 2,
          }) + '\n',
          'utf8',
        );
      }

      const existingMetadata = join(staged.task_dir, 'trajectories/run_001/metadata.json');
      const originalMetadata = await readFile(existingMetadata);
      await expect(regradeOrderV2SavedRun({taskDir:staged.task_dir,runId:'run_001'})).rejects.toThrow(/冻结的评分镜像/);
      expect(await readFile(existingMetadata)).toEqual(originalMetadata);

      // Also verify buildAleCalibrationRepairEvaluation recommends 'calibration_rerun_failed' when regrade_only misses saved runs (<5 runs)
      const missingRegradeEval = buildAleCalibrationRepairEvaluation({
        sub_runs: [
          {
            id: 'sr-1',
            sub_run_key: 'cal_run_01',
            status: 'succeeded',
            config: { preset: 'formal_5', regrade_only: true },
            result: { mode: 'regrade_only', run_success: true, normalized_score: 1.0 },
            error: null,
            started_at: '2026-11-30T00:00:00Z',
            finished_at: '2026-11-30T00:00:01Z',
          },
          {
            id: 'sr-2',
            sub_run_key: 'cal_run_02',
            status: 'failed',
            config: { preset: 'formal_5', regrade_only: true },
            result: null,
            error: '未找到可供离线重评的已存产物: cal_run_02',
            started_at: '2026-11-30T00:00:00Z',
            finished_at: '2026-11-30T00:00:01Z',
          },
        ] as any,
      });
      expect(missingRegradeEval).toBeNull();

      // --- Single-Task Finalize (Pass 1) ---
      const singleOutParent = join(tmp, 'single-out');
      const singlePkg = await finalizeOrderV2SingleTaskPackage({
        sourceTaskDir: staged.task_dir,
        outputParentDir: singleOutParent,
        taskId,
        title: '跨境贸易单证 PDF 提取与结算审计任务',
        summary: staged.summary,
        createZip: false,
      });
      expect(singlePkg.status).toBe('pre_review_only');

      // Check P0-1: zero host paths / org names / skip_host_skill_discovery across ALL THREE trajectory files!
      for (const relFile of [
        'trajectories/run_001/codex-events.jsonl',
        'trajectories/run_001/messages.json',
        'trajectories/run_001/sandbox-tool-calls.jsonl',
      ]) {
        const txt = await readFile(join(singlePkg.task_dir, relFile), 'utf8');
        expect(txt).not.toMatch(/\/Users\/|[A-Za-z]:\\+Users\\+|\/opt\/harbor_host|\.codex\/skills|lvgou|ai-distill|skip_host_skill_discovery/i);
      }

      // Check P0-2: images.json & env_reproduce.json never fake Docker image digest with dockerfile_sha256!
      const imagesJson = JSON.parse(await readFile(join(singlePkg.task_dir, 'images.json'), 'utf8'));
      expect(imagesJson.clean_build.agent.image).toBeNull();
      expect(imagesJson.clean_build.agent.build_exit_code).toBeNull();
      expect(imagesJson.clean_build.agent.dockerfile_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(imagesJson.historical_calibration_images).toEqual({ agent: null, verifier: null });
      const buildAgentLog = await readFile(join(singlePkg.task_dir, 'reports/build-agent.log'), 'utf8');
      expect(buildAgentLog).toContain('build_status: pending_offline_docker_host');

      // Check P0-3: canary header & zero repo leak in tests/grade.py, tests/ale_grader_lib.py, task.toml, rights/sources.json
      const delivGrade = await readFile(join(singlePkg.task_dir, 'tests/grade.py'), 'utf8');
      const delivLib = await readFile(join(singlePkg.task_dir, 'tests/ale_grader_lib.py'), 'utf8');
      const delivToml = await readFile(join(singlePkg.task_dir, 'task.toml'), 'utf8');
      const delivSources = await readFile(join(singlePkg.task_dir, 'rights/sources.json'), 'utf8');
      expect(delivGrade).toContain('# harbor-canary GUID ');
      expect(delivLib).toContain('# harbor-canary GUID ');
      expect(delivGrade).not.toMatch(/R01 engineering fixes|R01 grader edge cases|lvgou|ai-distill/i);
      expect(delivLib).not.toMatch(/AUTO-GENERATED FILE|server\/project-cage|sync-cage-tools|lvgou|ai-distill/i);
      expect(delivToml).toContain('owner = "local"');
      expect(delivToml).toContain('data_pipeline = "ale_order_v2"');
      expect(delivToml).toContain('dataset_version = "2.0"');
      expect(delivToml).toContain('[verifier.environment]');
      expect(JSON.parse(delivSources).status).toBe('not_provided');
      expect(JSON.parse(delivSources).training_use_authorized).toBeNull();
      expect(delivSources).not.toMatch(/ai-distill|lvgou/i);

      // Check P1-1 & P1-4: preserved software_gate checks, Poppler call count, real rubric_map anchors, negative_controls probes, configuration_freeze
      const swGate = JSON.parse(await readFile(join(singlePkg.task_dir, 'evidence/software_gate.json'), 'utf8'));
      expect(swGate.all_passed).toBeNull();
      expect(swGate.software_checks).toHaveLength(0);
      expect(swGate.verified_as_image_user).toBeNull();
      expect(swGate.usage_by_run[0].per_software['Poppler 22.02.0']).toBe(7);

      const negCtrl = JSON.parse(await readFile(join(singlePkg.task_dir, 'evidence/negative_controls.json'), 'utf8'));
      expect(negCtrl.all_passed).toBeNull();
      expect(negCtrl.probes.length).toBe(0);

      const rubricMap = JSON.parse(await readFile(join(singlePkg.task_dir, 'evidence/rubric_map.json'), 'utf8'));
      for (const anchor of rubricMap.agentMustDo_instruction_anchors) {
        expect(anchor).toBeNull();
      }
      expect(rubricMap.criteria[0].source_locator).toBe('environment/data/invoice.pdf');
      expect(rubricMap.criteria[0].observation_locator).toBe('submission/summary.json');

      const cfgFreeze = JSON.parse(await readFile(join(singlePkg.task_dir, 'evidence/configuration_freeze.json'), 'utf8'));
      expect(cfgFreeze.mcp_tool).toBe('ale_container/run_shell');
      expect(cfgFreeze.developer_instructions).toContain('ale_container run_shell');

      // Check P2-1: manifest.json excludes "manifest.json" and "checksums.sha256" (N - 2 files), checksums.sha256 has N - 1 lines
      const singleWalk = await walkRegularFiles(singlePkg.task_dir);
      const singleManifest = JSON.parse(await readFile(join(singlePkg.task_dir, 'manifest.json'), 'utf8'));
      const singleChecksums = (await readFile(join(singlePkg.task_dir, 'checksums.sha256'), 'utf8'))
        .trim()
        .split('\n');
      expect(singleManifest.files).not.toContain('manifest.json');
      expect(singleManifest.files).not.toContain('checksums.sha256');
      expect(singleManifest.files.length).toBe(singleWalk.length - 2);
      expect(singleChecksums.length).toBe(singleWalk.length - 1);
      expect(singleManifest.files).toEqual([...singleManifest.files].sort(compareAsciiCodepoint));

      // --- Batch Finalize (Pass 2) on Single-Task Directory -> Assert 100% Byte Idempotency (0 diff)! ---
      const batchOutParent = join(tmp, 'batch-out');
      const batchRes = await buildOrderV2BatchPackage({
        batch_id: 'W4-IDEMPOTENT-BATCH',
        allow_pilot: true,
        batch_version: '2.0.0',
        output_dir: batchOutParent,
        create_zip: false,
        rights: {
          sources_statement: 'Authorized via ai-distill',
          license_statement: 'Authorized for model training and commercial evaluation.',
          closed_source_authorizations: 'Verified.',
        },
        tasks: [{ task_id: taskId, task_dir: singlePkg.task_dir }],
      });

      const batchSourcesText = await readFile(join(batchRes.batch_dir, 'rights/sources.json'), 'utf8');
      expect(batchSourcesText).toContain('Authorized via ai-distill');

      const batchTaskDir = join(batchRes.batch_dir, 'tasks', taskId);
      const batchTaskWalk = await walkRegularFiles(batchTaskDir);
      expect(batchTaskWalk.map((f) => `${f.rel}:${f.sha256}`)).toEqual(
        singleWalk.map((f) => `${f.rel}:${f.sha256}`),
      );

      // Run offline recompute_metrics.py on BOTH single-task package and batch package (verifies scrubbed token counts & all SHA-256s)!
      const singleAudit = await runAsyncCmd(
        'python3',
        ['-B', join(singlePkg.task_dir, 'reports/recompute_metrics.py')],
        {
          cwd: singlePkg.task_dir,
          env: {
            ...process.env,
            TIKTOKEN_CACHE_DIR: join(singlePkg.task_dir, 'reports/tokenizer_cache'),
            PYTHONDONTWRITEBYTECODE: '1',
          },
          timeoutMs: 30_000,
        },
      );
      expect(singleAudit.status).toBe(0);

      const batchAudit = await runAsyncCmd(
        'python3',
        ['-B', join(batchRes.batch_dir, 'reports/recompute_metrics.py')],
        {
          cwd: batchRes.batch_dir,
          env: {
            ...process.env,
            TIKTOKEN_CACHE_DIR: join(batchRes.batch_dir, 'reports/tokenizer_cache'),
            PYTHONDONTWRITEBYTECODE: '1',
          },
          timeoutMs: 30_000,
        },
      );
      expect(batchAudit.status).toBe(0);

      // Verify normalizeOrderV2TaskToml standalone sanitization on pre-existing [verifier] TOML
      const normTomlStandalone = normalizeOrderV2TaskToml({
        rawTaskToml: w4Pkg.task_toml,
        taskId,
        deliverablePaths: ['output/summary.json'],
      });
      expect(normTomlStandalone).toContain('owner = "local"');
      expect(normTomlStandalone).toContain('artifacts = ["/workspace/submission/summary.json"]');
      expect(synthesizeOrderV2TestsDockerfile({
        hasBaseWheels: true,
        hasBaseReqLock: true,
        reqLockContent: '[python_wheels]\na = "1.0"\n',
        hasOfflineDebs: true,
        hasDataFiles: true,
        hasRubricJson: true,
        hasReferenceDir: true,
      })).toContain('COPY reference /tests/reference');
      expect(normalizeOrderV2EnvironmentDockerfile('FROM ubuntu:22.04\nUSER root\nUSER user\n', { hasReadme: true, hasDataFiles: true })).toContain('COPY README.md /workspace/README.md');
    } finally {
      verifierSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('grader_mapping supports file-qualified and multi-symbol locators while rejecting missing symbols', () => {
    const sampleGradePy = `
def c01(): pass
def slope_table(tabs): pass
def main_profiles(): pass
def overview(): pass
for cid, fn in (("C01", c01), ("C02", overview)):
    pass
`;
    expect(extractGraderMappingSymbols('tests/grade.py / C01')).toEqual(['C01']);
    expect(resolveGraderMappingSymbol('tests/grade.py / C01')).toBe('C01');
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'tests/grade.py / C01')).toBe(true);
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'slope_table:C02')).toBe(true);
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'tests/grade.py::c01')).toBe(true);
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'slope_table / main_profiles / overview')).toBe(true);
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'slope_table(allocations.csv,scenario_summary.csv)')).toBe(true);
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'c01()')).toBe(true);
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'tests/grade.py / C99_MISSING')).toBe(false);
    expect(isGraderMappingPresentInGradePy(sampleGradePy, 'slope_table / missing_helper')).toBe(false);
  });

  test('extractRawTopLevelJsonMember preserves Python whole-number float literals (1.0 / 0.0) across JSON extraction', () => {
    const rawPkg =
      '{"task_card":{"taskId":"T1"},"reference_ground_truth":{"rows":[["PH260901",885,1.0,0.0689],"str_brace{\\"reference_ground_truth\\":2}"],"zero":0.0},"grade_py":"pass"}';
    const rawGt = extractRawTopLevelJsonMember(rawPkg, 'reference_ground_truth');
    expect(rawGt).toBe('{"rows":[["PH260901",885,1.0,0.0689],"str_brace{\\"reference_ground_truth\\":2}"],"zero":0.0}');
    expect(rawGt).toContain(',1.0,');
    expect(rawGt).toContain('"zero":0.0');
  });

  test('resolveAleTaskIdFromDraft deterministically slugifies Unicode/spaces while still rejecting path traversal', () => {
    const mkDraft = (taskId: string) => ({
      answer_approach: `<<<ALE_PACKAGE_JSON\n${JSON.stringify({ task_card: { taskId } })}\nALE_PACKAGE_JSON>>>`,
    });
    const norm = resolveAleTaskIdFromDraft(mkDraft('ALE-LIFE-PBB-B 细胞磷酸化流式复'), '3dcc1b70-19e6-4a5c-9194-40afe6ac4fd0');
    expect(norm.taskId).toMatch(/^ALE-LIFE-PBB-B-[0-9A-F]{8}$/);
    expect(() => resolveAleTaskIdFromDraft(mkDraft('../escape'), '3dcc1b70-19e6-4a5c-9194-40afe6ac4fd0')).toThrow(/task_id 格式无效/);
  });
});


describe('G2 runtime evidence honesty', () => {
  test('container variants share explicit expectations and criterion checks with verify-task', async () => {
    const { checkOrderV2VariantResult } = await import('./order-v2');
    const { checkAleVariantGrade } = await import('./verify-task');
    const wrong = {
      id: 'M02', kind: 'skeleton_or_constant', expect_pass: false, expect_task_fail: true,
      target_criterion_id: 'C01', must_remain_passed_ids: ['C02'],
    };
    const grade = {
      reward: 0, success: false, normalized_score: 0.45,
      items: [{ criterion_id: 'C01', score: 0, passed: false }, { criterion_id: 'C02', score: 1, passed: true }],
    };
    const good = { id: 'not-a-reserved-id', kind: 'custom', expect_task_fail: false };
    const positiveWithTarget = {
      id: 'B03', kind: 'equivalent', expect_pass: true, expect_task_fail: false, target_criterion_id: 'C01',
    };
    const positivePassGrade = {
      reward: 1, success: true, normalized_score: 1,
      items: [{ criterion_id: 'C01', score: 1, passed: true }, { criterion_id: 'C02', score: 1, passed: true }],
    };
    for (const [variant, metrics] of [
      [wrong, grade],
      [good, { reward: 1, success: true, normalized_score: 1 }],
      [positiveWithTarget, positivePassGrade],
      [wrong, { ...grade, items: [] }],
      [{ ...wrong, expect_task_fail: false }, grade],
    ] as const) {
      const local = checkAleVariantGrade(variant, metrics, { orderV2: true });
      const container = checkOrderV2VariantResult(variant, { exitCode: 0, reward: metrics.reward, metrics });
      expect(container.errors).toEqual(local.errors);
      expect(container.passed).toBe(local.errors.length === 0);
    }
    expect(checkOrderV2VariantResult(wrong, { exitCode: 1, reward: 0, metrics: grade }).passed).toBe(false);
    expect(checkOrderV2VariantResult(wrong, { exitCode: 0, reward: null, metrics: grade }).passed).toBe(false);
    expect(checkOrderV2VariantResult(wrong, { exitCode: 0, reward: 0, metrics: { ...grade, reward: 1 } }).passed).toBe(false);
  });

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'ale-g2-evidence-'));
    for (const dir of ['environment/data', 'tests', 'solution/reference_output', 'evidence']) await mkdir(join(root, dir), {recursive: true});
    await writeFile(join(root, 'instruction.md'), '# Task\nReturn result.json\n');
    await writeFile(join(root, 'task.toml'), 'version = "1.0"\n');
    await writeFile(join(root, 'task_card.json'), JSON.stringify({taskId: 'G2', software: ['GLPK 5.0'], requiredSystemPackages: ['glpk-utils'], agentMustDo: ['Read inputs']}));
    await writeFile(join(root, 'tests/grade.py'), 'def C01(): return True\n');
    await writeFile(join(root, 'tests/rubric.json'), JSON.stringify({criteria: [
      {criterion_id:'C01', grader_mapping:'C01', prompt_basis:'Return result.json', condition:'Return result.json'},
      {criterion_id:'C02', grader_mapping:'C01', prompt_basis:'instruction.md:2'},
    ]}));
    await writeFile(join(root, 'solution/reference_output/result.json'), '{"answer":42}');
    return root;
  }

  test('G2 reference files and CHK PASS never manufacture runtime successes or guessed anchors', async () => {
    const root = await fixture();
    try {
      await ensureOrderV2TaskEvidence({taskDir: root, summary: {records:[{check_id:'CHK-05-DYNAMIC-QA',status:'PASS'}]}});
      const read = async (name: string) => JSON.parse(await readFile(join(root, `evidence/${name}.json`),'utf8'));
      const preflight = await read('preflight');
      expect(preflight.empty_reward).toBeNull(); expect(preflight.references).toEqual([]); expect(preflight.all_passed).toBeNull();
      const software = await read('software_gate');
      expect(software.all_passed).toBeNull(); expect(software.verified_as_image_user).toBeNull(); expect(software.removal_control_same_calibration_image).toBeNull();
      const controls = await read('negative_controls');
      expect(controls.probes).toEqual([]); expect(controls.all_passed).toBeNull();
      const solvability = await read('solvability');
      expect(solvability.chk05_baseline_passed).toBeNull(); expect(solvability.reverified_by_same_version_verifier).toBeNull();
      const rubric = await read('rubric_map');
      expect(rubric.criteria[0].instruction_anchor).toBeNull();
      expect(rubric.criteria[0].source).toBe('Return result.json');
      expect(rubric.criteria[1].instruction_anchor).toBe('instruction.md:2');
      expect(rubric.agentMustDo_instruction_anchors).toEqual([null]);
      expect((await auditOrderV2RuntimeEvidence(root)).passed).toBe(false);
    } finally { await rm(root, {recursive:true, force:true}); }
  });

  test('G2 full smoke records three executed references, actual restoration, and bound control receipts', async () => {
    const root = await fixture();
    const verified: string[] = [];
    try {
      const variantRoot = join(root, 'tests/reference/variants');
      for (const id of ['M02', 'CUSTOM_PASS']) await mkdir(join(variantRoot, id), { recursive: true });
      await writeFile(join(variantRoot, 'manifest.json'), JSON.stringify({ variants: [
        { id: 'M02', kind: 'skeleton_or_constant', expect_pass: false, target_criterion_id: 'C01', must_remain_passed_ids: ['C02'] },
        { id: 'CUSTOM_PASS', kind: 'custom', expect_task_fail: false },
      ] }));
      const dockerRunner = async (args: string[]) => {
        const logMount = args.find(arg => arg.endsWith(':/logs/verifier:rw'));
        if (logMount) {
          const logs = logMount.slice(0, -':/logs/verifier:rw'.length);
          verified.push(logs);
          const wrongVariant = logs.endsWith('probe-M02');
          const reward = /empty-|removal-/.test(logs) || wrongVariant ? 0 : 1;
          await writeFile(join(logs,'reward.txt'),String(reward));
          await writeFile(join(logs,'metrics.json'),JSON.stringify({
            normalized_score: wrongVariant ? 0.45 : reward,
            success: reward === 1,
            items: wrongVariant ? [{ criterion_id: 'C01', score: 0, passed: false }, { criterion_id: 'C02', score: 1, passed: true }] : [],
          }));
        }
        return {status:0,stdout:'GLPK 5.0',stderr:'',timedOut:false,aborted:false};
      };
      const localId = 'sha256:' + 'a'.repeat(64);
      const dockerBuildRunner = async (_cmd: string, args: readonly string[]) => {
        if (args[0] === 'build') {
          expect(args).toContain('--network=none');
          expect(args).toContain('--pull=false');
          const df = await readFile(join(args.at(-1)!, 'Dockerfile'), 'utf8');
          expect(df.split('\n')[0]).toBe('FROM 127.0.0.1:1/ale-removal-base:' + localId.slice(7));
        }
        const stdout = args.includes('inspect') ? (args.includes('{{.Id}}') ? localId : localId + '|amd64|user') : '';
        return {status:0,stdout,stderr:'',timedOut:false,aborted:false};
      };
      await runOrderV2ContainerSmokeCheck(root,'fixture-agent',{verifierImageTag:'fixture-verifier',dockerRunner:dockerRunner as any,dockerBuildRunner,fullPreflightAndSoftwareGate:true});
      const preflight=JSON.parse(await readFile(join(root,'evidence/preflight.json'),'utf8'));
      expect(preflight.references).toHaveLength(3);
      expect(preflight.references.map((r:any)=>r.run)).toEqual([1,2,3]);
      expect(preflight.references.every((r:any)=>r.solve_exit_code===0 && r.grade_exit_code===0)).toBe(true);
      expect(preflight.binding.task_files_sha256).toBe((await createOrderV2EvidenceBinding(root)).task_files_sha256);
      expect(verified.filter(path=>/ref-[123]-/.test(path))).toHaveLength(3);
      expect(verified.some(path=>path.includes('restored-'))).toBe(true);
      const software=JSON.parse(await readFile(join(root,'evidence/software_gate.json'),'utf8'));
      expect(software.software_checks[0].removed_reward).toBe(0);
      expect(software.software_checks[0].restored_reference_reward).toBe(1);
      const controls = JSON.parse(await readFile(join(root, 'evidence/negative_controls.json'), 'utf8'));
      expect(controls.probes.find((probe: any) => probe.probe === 'M02')).toMatchObject({ expected_reward: 0, observed_reward: 0, passed: true });
      expect(controls.probes.find((probe: any) => probe.probe === 'CUSTOM_PASS')).toMatchObject({ expected_reward: 1, observed_reward: 1, passed: true });
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  test('G2 missing empty-submission reward cannot count as observed zero', async () => {
    const root = await fixture();
    try {
      const dockerRunner=async()=>({status:0,stdout:'',stderr:'',timedOut:false,aborted:false});
      await expect(runOrderV2ContainerSmokeCheck(root,'fixture',{dockerRunner,fullPreflightAndSoftwareGate:true})).rejects.toThrow(/空提交门禁失败/);
      expect(existsSync(join(root,'evidence/preflight.json'))).toBe(false);
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  test('G2 explicit rights documents survive byte-for-byte and unsafe rights paths are rejected', async () => {
    const root=await fixture();
    try {
      const source='{"status":"provided","sources":[{"path":"source.xlsx","authorization_reference":null}]}\n';
      const license='Rights review pending. No commercial grant supplied.\n';
      await writeAleRightsFiles(root,[{path:'sources.json',content:source},{path:'LICENSE.txt',content:license}]);
      expect(await readFile(join(root,'rights/sources.json'),'utf8')).toBe(source);
      expect(await readFile(join(root,'rights/LICENSE.txt'),'utf8')).toBe(license);
      await expect(writeAleRightsFiles(root,[{path:'../instruction.md',content:'bad'}])).rejects.toThrow(/rights_files/);
      await expect(writeAleRightsFiles(root,[{path:'sources.json',content:'[]'}])).rejects.toThrow(/JSON 对象/);
      const normalized=await normalizeOrderV2TaskCard({taskRoot:root,taskId:'G2',rawCard:{}});
      expect(normalized.agentMustDo).toEqual([]);
      expect(normalized.software).toEqual([]);
      expect((normalized.taxonomy as any).domain_code).toBe('unknown');
    } finally {await rm(root,{recursive:true,force:true});}
  });

  test('G2 same-version receipts survive, changed grader invalidates them and keeps prior receipt', async () => {
    const root = await fixture();
    try {
      const binding = await createOrderV2EvidenceBinding(root, {agentImageDigest:`sha256:${'a'.repeat(64)}`, verifierImageDigest:`sha256:${'b'.repeat(64)}`});
      const receipt = {binding, empty_reward:0, references:[1,2,3].map(run => ({run,reward:1,solve_exit_code:0,grade_exit_code:0})), all_passed:true};
      await writeFile(join(root,'evidence/preflight.json'),JSON.stringify(receipt));
      await ensureOrderV2TaskEvidence({taskDir:root});
      expect(JSON.parse(await readFile(join(root,'evidence/preflight.json'),'utf8'))).toEqual(receipt);
      await writeFile(join(root,'tests/grade.py'),'def C01(): return False\n');
      await ensureOrderV2TaskEvidence({taskDir:root});
      const stale = JSON.parse(await readFile(join(root,'evidence/preflight.json'),'utf8'));
      expect(stale.status).toBe('unrun'); expect(stale.all_passed).toBeNull(); expect(stale.previous_receipt).toEqual(receipt);
      expect((await auditOrderV2RuntimeEvidence(root)).passed).toBe(false);
    } finally { await rm(root, {recursive:true, force:true}); }
  });

  test('G2 five results without measured token telemetry cannot qualify', async () => {
    const root = await fixture();
    try {
      for (let run = 1; run <= 5; run += 1) {
        const runDir = join(root, `trajectories/run_00${run}`);
        await mkdir(runDir, { recursive: true });
        await writeFile(join(runDir, 'metadata.json'), JSON.stringify({
          run_id: `missing-telemetry-${run}`, run, verifier: { reward: run === 1 ? 1 : 0 },
          tool_calls: 20, professional_calls: 8,
        }));
      }
      await ensureOrderV2TaskEvidence({ taskDir: root });
      const calibration = JSON.parse(await readFile(join(root, 'evidence/calibration.json'), 'utf8'));
      expect(calibration.quantitative_checks_met).toBe(false);
      expect(calibration.qualified).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test('G2 independent verifier reward overrides contradictory legacy fields through finalization', async () => {
    const root = await fixture();
    const output = await mkdtemp(join(tmpdir(), 'ale-g2-reward-final-'));
    try {
      const binding = await createOrderV2EvidenceBinding(root, {agentImageDigest: `sha256:${'a'.repeat(64)}`, verifierImageDigest: `sha256:${'b'.repeat(64)}`});
      const answerBinding = { schema_version: 'fixture', files_sha256: 'answer-input-fixture' };
      const records = [
        { reward: 1, success: true, verifier: { reward: 0, binding, metrics: { normalized_score: 0 } } },
        { reward: 1, success: true },
        { reward: 0, success: false, verifier: { reward: 1, binding, metrics: { normalized_score: 1 } } },
      ];
      for (const [index, record] of records.entries()) {
        const runDir = join(root, `trajectories/run_00${index + 1}`);
        await mkdir(runDir, { recursive: true });
        await writeFile(join(runDir, 'metadata.json'), JSON.stringify({ ...record, run: index + 1, run_id: `conflict-${index + 1}`, answer_input_binding: answerBinding }));
        await writeFile(join(runDir, 'messages.json'), JSON.stringify([{role:'user',content:'Return result.json',tool_calls:[],reasoning_content:null,step_loss_mask:0}]));
      }
      const before = await readOrderV2BucketRuns(join(root, 'trajectories'), []);
      expect(before.map(run => run.reward)).toEqual([0, 0, 1]);
      expect(before[1].verifier_binding).toBeNull();
      const finalized = await finalizeOrderV2SingleTaskPackage({ sourceTaskDir: root, outputParentDir: output, taskId: 'G2', createZip: false });
      const first = JSON.parse(await readFile(join(finalized.task_dir, 'trajectories/run_001/metadata.json'), 'utf8'));
      const unknown = JSON.parse(await readFile(join(finalized.task_dir, 'trajectories/run_002/metadata.json'), 'utf8'));
      expect(first.verifier.reward).toBe(0);
      expect(first.success).toBe(false);
      expect(first.verifier.binding).toEqual(binding);
      expect(first.answer_input_binding).toEqual(answerBinding);
      expect(unknown.verifier.reward).toBeNull();
      expect(unknown.verifier.binding ?? null).toBeNull();
      const after = await readOrderV2BucketRuns(join(finalized.task_dir, 'trajectories'), []);
      expect(after.map(run => run.reward)).toEqual([0, 0, 1]);
      expect(finalized.status).toBe('pre_review_only');
      expect((await auditOrderV2RuntimeEvidence(finalized.task_dir)).passed).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); await rm(output, { recursive: true, force: true }); }
  });

  test('G2 reward-only historical metadata does not establish same-version solvability', async () => {
    const root = await fixture();
    try {
      const runDir = join(root,'trajectories/run_001'); await mkdir(runDir,{recursive:true});
      await writeFile(join(runDir,'metadata.json'),JSON.stringify({run_id:'legacy',run:1,verifier:{reward:1,metrics:{normalized_score:1}},tool_calls:12,professional_calls:6,trajectory_tokens_cl100k_base_observable:140000}));
      await ensureOrderV2TaskEvidence({taskDir:root});
      const unknown = JSON.parse(await readFile(join(root,'evidence/solvability.json'),'utf8'));
      expect(unknown.proof_run_id).toBeNull(); expect(unknown.reverified_by_same_version_verifier).toBeNull();
      const binding = await createOrderV2EvidenceBinding(root,{agentImageDigest:`sha256:${'a'.repeat(64)}`,verifierImageDigest:`sha256:${'b'.repeat(64)}`});
      const meta = JSON.parse(await readFile(join(runDir,'metadata.json'),'utf8')); meta.verifier.binding = binding;
      await writeFile(join(runDir,'metadata.json'),JSON.stringify(meta));
      await ensureOrderV2TaskEvidence({taskDir:root,onlyTrajectoryDerived:true});
      const measured = JSON.parse(await readFile(join(root,'evidence/solvability.json'),'utf8'));
      expect(measured.proof_run_id).toBe('legacy'); expect(measured.reverified_by_same_version_verifier).toBe(true);
    } finally { await rm(root, {recursive:true, force:true}); }
  });
});

describe('G6 verifier entrypoint preservation', () => {
  test('G6 materialization executes the exact supplied variable-path test.sh', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ale-g6-author-'));
    try {
      const authored = '#!/usr/bin/env bash\nset -eu\nLOG_DIR="$1"\nmkdir -p "$LOG_DIR"\nprintf "0.000000\\n" > "$LOG_DIR/reward.txt"\nprintf "author-entrypoint\\n" > "$LOG_DIR/executed"\n\n';
      const built = await materializeAleTaskFromDraft({
        draft: { question: 'Produce result.json.', ale_package: {
          task_card: { task_id: 'G6-AUTHOR' }, test_sh: authored,
          grade_py: 'def C01(): return True\n', solve_sh: '#!/bin/bash\nexit 0\n',
          rubric_spec: { criteria: [{ criterion_id: 'C01', weight: 1, is_key_gate: true, grader_mapping: 'C01', prompt_basis: 'instruction.md:1', source_locator: 'environment/data/input.txt', observation_locator: 'result.json', condition: 'result equals input', tolerance: 'exact' }] },
          reference_files: [{ path: 'result.json', kind: 'json', content: '{}' }],
        } },
        taskIdFallback: 'G6-AUTHOR', inputMaterials: [{name: 'input.txt', text: 'fixture'}], outputParentDir: root, executeDynamic: false,
      });
      expect(await readFile(join(built.task_dir, 'tests/test.sh'), 'utf8')).toBe(authored);
      const finalized = await finalizeOrderV2SingleTaskPackage({
        sourceTaskDir: built.task_dir, outputParentDir: join(root, 'final'), taskId: 'G6-AUTHOR', createZip: false,
      });
      const dedup = JSON.parse(await readFile(join(finalized.task_dir, 'reports/deduplication.json'), 'utf8'));
      expect(dedup.formal_novelty_decision).toBe('unreviewed');
      expect(dedup.comparison_results).toEqual([]);
      const script = join(finalized.task_dir, 'tests/test.sh');
      expect(await readFile(script, 'utf8')).toBe(authored);
      const logDir = join(root, 'run-logs');
      const executed = await runAsyncCmd('bash', [script, logDir], { timeoutMs: 10000 });
      expect(executed.status).toBe(0);
      expect(await readFile(join(logDir, 'executed'), 'utf8')).toBe('author-entrypoint\n');
      expect(await readFile(join(logDir, 'reward.txt'), 'utf8')).toBe('0.000000\n');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test('G6 generated verifier rejects stale, incomplete and invalid numeric receipts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ale-g6-default-'));
    try {
      const logs = join(root, 'logs');
      const output = join(root, 'metrics.json');
      const script = join(root, 'test.sh');
      // Only relocate the fixed container log path into this isolated host test directory.
      await writeFile(script, buildOrderV2TestSh().replaceAll('/logs/verifier', logs));
      await writeFile(join(root, 'rubric.json'), JSON.stringify({ criteria: [{ criterion_id: 'C01' }, { criterion_id: 'C02' }] }));
      const complete = { normalized_score: 1, success: true, key_gates_passed: true, items: [
        { criterion_id: 'C01', score: 1, passed: true }, { criterion_id: 'C02', score: 1, passed: true },
      ] };
      const cases = [
        { payload: complete, expected: 1 },
        { payload: { ...complete, key_gates_passed: undefined }, expected: 0 },
        { payload: { ...complete, items: [] }, expected: 0 },
        { payload: { ...complete, items: null }, expected: 0 },
        { payload: { ...complete, items: 1 }, expected: 0 },
        { payload: { ...complete, items: [{ ...complete.items[0], criterion_id: [] }, complete.items[1]] }, expected: 0 },
        { payload: { ...complete, items: [complete.items[0], complete.items[0]] }, expected: 0 },
        { payload: { ...complete, normalized_score: true }, expected: 0 },
        { payload: { ...complete, normalized_score: '1' }, expected: 0 },
        { payload: { ...complete, items: [{ ...complete.items[0], score: true }, complete.items[1]] }, expected: 0 },
        { payload: null, expected: 0 },
      ];
      for (const { payload, expected } of cases) {
        await writeFile(output, JSON.stringify(complete));
        const writer = payload === null ? 'pass\n' : `import sys\nfrom pathlib import Path\nPath(sys.argv[sys.argv.index('--output')+1]).write_text(${JSON.stringify(JSON.stringify(payload))})\n`;
        await writeFile(join(root, 'grade.py'), writer);
        const run = await runAsyncCmd('bash', [script, root, output, root], { timeoutMs: 10000 });
        expect(run.status).toBe(0);
        expect(JSON.parse(await readFile(output, 'utf8')).reward).toBe(expected);
        expect((await readFile(join(logs, 'reward.txt'), 'utf8')).trim()).toBe(`${expected}.000000`);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test('R 4.5.3 专业软件调用计数不误判 Python for r in / open(r) / rm -r，但保留 Rscript 与 R CLI 精确识别及双二进制移除列表', () => {
    const sw = classifyProfessionalSoftware(['R 4.5.3', 'SQLite 3.37.2'], ['r-base=4.5.3-1.2204.0', 'sqlite3=3.37.2-2ubuntu0.5']);
    expect(sw[0]!.identifiers).toContain('Rscript');
    expect(sw[0]!.identifiers).toContain('R');

    const msgs = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: {
              name: 'ale_container/run_shell',
              arguments: JSON.stringify({
                command: "rm -rf /tmp/work && python3 -c \"for r in open('a.txt', 'r'): print(r)\" && ls -ltr",
              }),
            },
          },
          {
            id: 'c2',
            type: 'function',
            function: {
              name: 'ale_container/run_shell',
              arguments: JSON.stringify({ command: 'Rscript /tmp/fit.R --seed 42' }),
            },
          },
          {
            id: 'c3',
            type: 'function',
            function: {
              name: 'ale_container/run_shell',
              arguments: JSON.stringify({ command: 'R --vanilla -q -e "summary(lm(1:5 ~ 1:5))"' }),
            },
          },
          {
            id: 'c4',
            type: 'function',
            function: {
              name: 'ale_container/run_shell',
              arguments: JSON.stringify({ command: 'sqlite3 /workspace/submission/audit.sqlite "SELECT count(*) FROM inputs;"' }),
            },
          },
        ],
      },
    ];

    const counted = countProfessionalSoftwareCalls(
      msgs as any,
      ['R 4.5.3', 'SQLite 3.37.2'],
      ['r-base=4.5.3-1.2204.0', 'sqlite3=3.37.2-2ubuntu0.5'],
    );
    expect(counted.allToolCalls).toBe(4);
    expect(counted.per_software_ordinals['R 4.5.3']).toEqual([2, 3]);
    expect(counted.per_software_ordinals['SQLite 3.37.2']).toEqual([4]);
    expect(counted.ordinals).toEqual([2, 3, 4]);
    expect(counted.totalCalls).toBe(3);
  });

  test('JSON 多行命令转义 (\\nsamtools / \\nRscript) 精确解包识别，且 SQLite / Scanpy / 3D Slicer 不因通用路径或替代库名产生假阳性', () => {
    const swList = ['SAMtools 1.13', 'R 4.5.3', 'SQLite 3.37.2', 'Scanpy 1.10.2', '3D Slicer 5.0.3'];
    const pkgList = ['samtools=1.13-4', 'r-base=4.5.3-1.2204.0', 'sqlite3=3.37.2-2ubuntu0.5', 'python3-scanpy', 'slicer'];
    const prof = classifyProfessionalSoftware(swList, pkgList);
    expect(prof.find((p) => p.name === 'SQLite 3.37.2')!.identifiers).toEqual(['sqlite3']);
    expect(prof.find((p) => p.name === 'Scanpy 1.10.2')!.identifiers).not.toContain('anndata');
    expect(prof.find((p) => p.name === '3D Slicer 5.0.3')!.identifiers).not.toContain('dcmdump');
    expect(prof.find((p) => p.name === '3D Slicer 5.0.3')!.identifiers).not.toContain('SimpleITK');

    const msgs = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'm_multiline',
            type: 'function',
            function: {
              name: 'ale_container/run_shell',
              // Multiline shell script serialized via JSON.stringify produces \nsamtools, \nRscript, \nsqlite3
              arguments: JSON.stringify({
                command: 'set -euo pipefail\nsamtools view -c -F 0x904 /workspace/data/a.bam\nRscript /tmp/model.R\nsqlite3 /workspace/submission/audit.sqlite "SELECT 1;"',
              }),
            },
          },
          {
            id: 'm_false_pos_guards',
            type: 'function',
            function: {
              name: 'ale_container/run_shell',
              // Mentions audit.sqlite path, anndata, dcmdump, SimpleITK — NONE of the declared software CLIs are invoked!
              arguments: JSON.stringify({
                command: 'python3 -c "import sqlite3_mock; p=\'/workspace/submission/audit.sqlite\'; lib=\'anndata SimpleITK\'" && dcmdump /tmp/a.dcm',
              }),
            },
          },
        ],
      },
    ];

    const counted = countProfessionalSoftwareCalls(msgs as any, swList, pkgList);
    expect(counted.allToolCalls).toBe(2);
    expect(counted.per_software_ordinals['SAMtools 1.13']).toEqual([1]);
    expect(counted.per_software_ordinals['R 4.5.3']).toEqual([1]);
    expect(counted.per_software_ordinals['SQLite 3.37.2']).toEqual([1]);
    expect(counted.per_software_ordinals['Scanpy 1.10.2']).toEqual([]);
    expect(counted.per_software_ordinals['3D Slicer 5.0.3']).toEqual([]);
    expect(counted.ordinals).toEqual([1]);
    expect(counted.totalCalls).toBe(1);
  });
});
