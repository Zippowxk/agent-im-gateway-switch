import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findLegacyFeishuEnv } from '../src/legacy.js';

test('同一个应用已由本机 Hermes 连接时，拒绝再开第二条连接', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'switch-feishu-legacy-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const appId = 'cli_0123456789abcdef';
  const state = { pid: process.pid, start_time: 10, platforms: { feishu: { state: 'connected' } } };
  await Promise.all([
    writeFile(join(home, '.env'), `FEISHU_APP_ID=${appId}\nFEISHU_APP_SECRET=example`),
    writeFile(join(home, 'gateway.pid'), JSON.stringify({ pid: process.pid, start_time: 10 })),
    writeFile(join(home, 'gateway_state.json'), JSON.stringify(state)),
  ]);
  assert.equal(findLegacyFeishuEnv(appId, home), join(home, '.env'));
  assert.equal(findLegacyFeishuEnv('cli_0000000000000000', home), undefined);

  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url))], {
    env: { ...process.env, HERMES_HOME: home, FEISHU_APP_ID: appId, FEISHU_APP_SECRET: 'example' },
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(join(home, '.env')));
  assert.match(result.stderr, /hermes gateway restart/);
  assert.match(result.stderr, /hermes gateway status/);
  assert.match(result.stderr, /hermes gateway run/);
  assert.match(result.stderr, /npm --prefix/);
  assert.doesNotMatch(result.stderr, /ExperimentalWarning|example/);

  await writeFile(join(home, 'gateway_state.json'), JSON.stringify({ ...state, start_time: 11 }));
  assert.equal(findLegacyFeishuEnv(appId, home), undefined);
});
