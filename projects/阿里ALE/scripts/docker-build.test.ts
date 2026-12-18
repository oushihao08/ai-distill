/** ALE 构建传输回归：模拟 Docker/Colima 命令边界、daemon 身份、共享目录、原样 argv 与取消。无真实模型或 Docker 写入。 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveActiveDockerHostAsync, runAleDockerBuild } from './docker-build';
import type { AsyncCmdOptions, AsyncCmdResult } from './contracts';

const ok = (stdout = '', status = 0): AsyncCmdResult => ({ status, stdout, stderr: '', timedOut: false, aborted: false });
const endpoint = 'unix://' + join(homedir(), '.colima', 'example-1', 'docker.sock');
let context: string;
beforeAll(async () => { context = await mkdtemp(join(homedir(), '.ale build-fixture-')); });
afterAll(async () => { if (context) await rm(context, { recursive: true, force: true }); });

function fake(settings: { hostPlugin?: boolean; guestId?: string; guestPlugin?: boolean; hidden?: boolean } = {}) {
  const calls: {cmd: string; argv: readonly string[]; opts: AsyncCmdOptions}[] = [];
  async function run(cmd: string, argv: readonly string[], opts: AsyncCmdOptions = {}) {
    calls.push({cmd, argv, opts});
    if (argv.includes('inspect')) return ok(endpoint);
    if (argv.includes('version')) return ok('', (cmd === 'docker' ? settings.hostPlugin : settings.guestPlugin !== false) ? 0 : 1);
    if (argv.includes('info')) return ok(cmd === 'docker' ? 'engine-1' : settings.guestId ?? 'engine-1');
    if (argv.includes('test')) return ok('', settings.hidden ? 1 : 0);
    return ok('build-result');
  }
  return {run, calls};
}

test('endpoint resolution prefers context, then host, then active context', async () => {
  const {run, calls} = fake();
  expect(await resolveActiveDockerHostAsync({ DOCKER_CONTEXT: 'ci', DOCKER_HOST: 'tcp://remote' }, run)).toBe(endpoint);
  expect(calls[0].argv).toEqual(['context', 'inspect', 'ci', '--format', '{{.Endpoints.docker.Host}}']);
  expect(await resolveActiveDockerHostAsync({ DOCKER_HOST: 'tcp://remote' }, run)).toBe('tcp://remote');
  expect(calls).toHaveLength(1);
  expect(await resolveActiveDockerHostAsync({}, run)).toBe(endpoint);
  expect(calls[1].argv).toEqual(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
});

test('same-engine fallback retains literal argv, root context, signal and budget', async () => {
  const {run, calls} = fake(); const signal = new AbortController().signal;
  const flags = ['--label', "example=a b '$HOME", '--platform', 'linux/amd64', '--pull=false', '--network=none', '-t', 'fixture-1'];
  const result = await runAleDockerBuild('docker', ['build', ...flags, '.'], { cwd: context, timeoutMs: 12000,
    env: { DOCKER_HOST: endpoint }, signal }, run, 'darwin');
  expect(result.stdout).toBe('build-result');
  expect(calls.at(-1)?.argv).toEqual(['ssh', '--profile', 'example-1', '--', 'docker', '--host', 'unix:///var/run/docker.sock',
    'buildx', 'build', '--builder', 'default', '--load', ...flags, context]);
  for (const call of calls) {
    expect(call.opts.signal).toBe(signal);
    expect(call.opts.timeoutMs).toBeGreaterThan(0); expect(call.opts.timeoutMs).toBeLessThanOrEqual(12000);
  }
});

test('daemon mismatch, unknown ID, absent VM plugin, unsupported and invisible paths do not build', async () => {
  for (const variant of [
    { settings: { guestId: 'other' }, path: context }, { settings: { guestId: '' }, path: context },
    { settings: { guestPlugin: false }, path: context }, { settings: { hidden: true }, path: context },
    { settings: {}, path: '/' },
  ]) {
    const {run, calls} = fake(variant.settings);
    await expect(runAleDockerBuild('docker', ['build', variant.path], {env: {DOCKER_HOST: endpoint}}, run, 'darwin')).rejects.toThrow();
    expect(calls.some(c => c.argv.includes('build'))).toBe(false);
  }
});

test('non-Colima, Linux and usable host plugin preserve original Docker path', async () => {
  for (const [platform, hostPlugin, host] of [['linux', false, endpoint], ['darwin', true, endpoint], ['darwin', false, 'tcp://elsewhere']] as const) {
    const {run, calls} = fake({hostPlugin});
    const args = ['build', '-t', 'fixture', context];
    await runAleDockerBuild('docker', args, {env: {DOCKER_HOST: host}}, run, platform);
    expect(calls.at(-1)?.argv).toEqual(args); expect(calls.every(c => c.cmd === 'docker')).toBe(true);
  }
});

test('pre-cancelled request does not probe or start a build', async () => {
  const {run,calls} = fake();
  const result = await runAleDockerBuild('docker', ['build',context], {signal: AbortSignal.abort()},run,'darwin');
  expect(result.aborted).toBe(true); expect(calls).toHaveLength(0);
});

test('endpoint discovery propagates timeout/abort without a second build path', async () => {
  for (const reason of ['aborted', 'timedOut'] as const) {
    const calls: string[] = [];
    const stop = { ...ok('', 124), [reason]: true };
    const result = await runAleDockerBuild('docker', ['build', context], {env: {}}, async (_, args) => {
      calls.push(args.join(' '));
      return args.includes('inspect') ? stop : ok('', 1);
    }, 'darwin');
    expect(result).toEqual(stop); expect(calls).toHaveLength(2);
  }
});
