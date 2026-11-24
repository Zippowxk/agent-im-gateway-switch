import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { deepseekConfig, hermesConfig, readOptional } from '../src/native-config.js';
import { executePlan } from '../src/switch.js';

const appId = 'cli_shared';
const secret = 'fixture-secret';
const sharedBot = { id: 'bot_main', appId, secretRef: 'ALPHA', ownerOpenIds: ['ou_owner'] };
const otherBot = { id: 'bot_other', appId: 'cli_other', secretRef: 'BETA' };
const originalJson = JSON.stringify({ version: 2, bots: [sharedBot, otherBot] });

test('Hermes restores saved credentials after removing them from the switch configuration', () => {
  const path = 'hermes.env';
  const source = '# keep comments\r\nOTHER=value\r\n';
  const [enable] = hermesConfig(path, source, appId, secret).plan(true);
  const [disable] = hermesConfig(path, enable.after, appId).plan(false);
  assert.equal(parseEnv(disable.after).FEISHU_APP_ID, '');
  assert.equal(parseEnv(disable.after).FEISHU_APP_SECRET, '');
  assert.equal(parseEnv(disable.after).OTHER, 'value');
  assert(disable.after.startsWith(source));
  assert.match(disable.after, /# switch-feishu begin/);
  const [restore] = hermesConfig(path, disable.after, appId).plan(true);
  assert.equal(restore.after, enable.after);
});

test('DeepSeek pauses only the matching bot and retains the credential reference', () => {
  const [pause, remove] = deepseekConfig('config', originalJson, 'paused', null, appId).plan(false);
  assert.deepEqual(JSON.parse(pause.after), sharedBot);
  assert.deepEqual(JSON.parse(remove.after).bots, [otherBot]);
  const [restore, cleanup] = deepseekConfig('config', remove.after, 'paused', pause.after, appId).plan(true);
  assert.deepEqual(JSON.parse(restore.after).bots, [otherBot, sharedBot]);
  assert.equal(cleanup.after, null);
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-im-gateway-switch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envPath = join(directory, 'hermes.env');
  const configPath = join(directory, 'config.json');
  const pausedPath = join(directory, 'paused.json');
  const env = `FEISHU_APP_ID=${appId}\nFEISHU_APP_SECRET=${secret}\n`;
  const hermes = hermesConfig(envPath, env, appId);
  const initialEnv = hermes.plan(false)[0].after;
  await Promise.all([writeFile(envPath, initialEnv), writeFile(configPath, originalJson)]);
  return { envPath, configPath, pausedPath, initialEnv };
}

test('switch closes the DeepSeek connection before starting Hermes', async (t) => {
  const { envPath, configPath, pausedPath, initialEnv } = await fixture(t);
  const calls = [];
  await executePlan([
    { agent: 'deepseek', enabled: false, runtime: { pid: 22 },
      files: deepseekConfig(configPath, originalJson, pausedPath, null, appId).plan(false),
      gateway: {
        preflight: async () => {},
        stop: async () => { calls.push('desktop-stop'); assert.equal(await readFile(configPath, 'utf8'), originalJson); },
        start: async () => { calls.push('desktop-start'); assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).bots, [otherBot]); },
      } },
    { agent: 'hermes', enabled: true, previousEnabled: false, runtime: { pid: 33 },
      files: hermesConfig(envPath, initialEnv, appId).plan(true),
      gateway: { preflight: async () => {}, restart: async (enabled) => {
        calls.push('hermes-restart');
        assert.equal(enabled, true);
        assert.equal(parseEnv(await readFile(envPath, 'utf8')).FEISHU_APP_ID, appId);
      } }, },
  ], { log: () => {} });
  assert.deepEqual(calls, ['desktop-stop', 'desktop-start', 'hermes-restart']);
});

test('a failed target restart rolls back before reconnecting the previous recipient', async (t) => {
  const { envPath, configPath, pausedPath, initialEnv } = await fixture(t);
  const calls = [];
  const plan = [
    { agent: 'deepseek', enabled: false, runtime: { pid: 22 },
      files: deepseekConfig(configPath, originalJson, pausedPath, null, appId).plan(false),
      gateway: {
        preflight: async () => {}, stop: async () => { calls.push('desktop-stop'); },
        start: async () => { calls.push(JSON.parse(await readFile(configPath, 'utf8')).bots.length); },
      } },
    { agent: 'hermes', enabled: true, previousEnabled: false, runtime: { pid: 33 },
      files: hermesConfig(envPath, initialEnv, appId).plan(true),
      gateway: { preflight: async () => {}, restart: async (enabled) => {
        calls.push(enabled ? 'hermes-on' : 'hermes-off');
        if (enabled) throw new Error('测试连接失败。');
        assert.equal(await readFile(envPath, 'utf8'), initialEnv);
      } } },
  ];
  await assert.rejects(executePlan(plan, { log: () => {} }), /已恢复切换前的配置/);
  assert.deepEqual(calls, ['desktop-stop', 1, 'hermes-on', 'hermes-off', 'desktop-stop', 2]);
  assert.equal(await readFile(configPath, 'utf8'), originalJson);
  assert.equal(await readOptional(pausedPath), null);
});

test('CLI uses the user configuration and lock from another working directory', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agent-im-gateway-switch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configDirectory = join(home, '.config', 'agent-im-gateway-switch');
  const hermesHome = join(home, '.hermes');
  const cwd = join(home, 'elsewhere');
  await Promise.all([configDirectory, hermesHome, cwd].map((path) => mkdir(path, { recursive: true })));
  await Promise.all([
    writeFile(join(configDirectory, '.env'), `FEISHU_APP_ID=${appId}\n`),
    writeFile(join(hermesHome, '.env'), `FEISHU_APP_ID=${appId}\nFEISHU_APP_SECRET=${secret}\n`),
    writeFile(join(cwd, '.env'), 'FEISHU_APP_ID=cli_other\n'),
  ]);

  const cli = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const preview = spawnSync(process.execPath, [cli, 'disable', 'hermes', '--dry-run'], {
    cwd, env: { HOME: home }, encoding: 'utf8', timeout: 3000,
  });
  assert.ifError(preview.error);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Hermes 关闭飞书接入/);

  const lock = join(configDirectory, 'switch.lock');
  assert.equal(await readOptional(lock), null);
  await writeFile(lock, '123\n');
  const blocked = spawnSync(process.execPath, [cli, 'disable', 'hermes'], {
    cwd, env: { HOME: home }, encoding: 'utf8', timeout: 3000,
  });
  assert.ifError(blocked.error);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /已有切换命令在运行/);
  assert.equal(await readOptional(lock), '123\n');
});
