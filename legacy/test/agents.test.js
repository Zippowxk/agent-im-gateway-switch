import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import * as lark from '@larksuiteoapi/node-sdk';
import { AgentError, createAgents } from '../src/agents.js';
import { createReplySender } from '../src/feishu.js';
import { createRouter } from '../src/router.js';
import { openStore } from '../src/store.js';

async function commands(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'switch-feishu-cli-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = join(cwd, 'fake-agent');
  await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FEISHU_APP_SECRET || process.env.FEISHU_APP_ID) process.exit(3);
if (args[0] === 'chat') {
  process.stdout.write(JSON.stringify(args));
  process.stderr.write('session_id: hermes-abcdef\\n');
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  if (prompt === '等待') {
    setInterval(() => {}, 1000);
  } else if (prompt === '无模型凭证') {
    console.log(JSON.stringify({ type: 'final', reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL' } } }));
    process.exitCode = 1;
  } else {
    const keyState = Object.hasOwn(process.env, 'DEEPSEEK_API_KEY') ? 'provided' : 'unset';
    console.log(JSON.stringify({ type: 'thinking', text: '内部推理' }));
    console.log(JSON.stringify({ type: 'final', sessionId: 'session-abcdef',
      reason: { kind: 'completed' }, text: JSON.stringify({ args, prompt, keyState }) }));
  }
}
`, { mode: 0o700 });
  return { cwd, command };
}

test('两个适配器调用 CLI、恢复各自会话，并保留用户原始文字', async (t) => {
  const options = await commands(t);
  const previousSecret = process.env.FEISHU_APP_SECRET;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.FEISHU_APP_SECRET = 'test-secret';
  process.env.DEEPSEEK_API_KEY = '';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FEISHU_APP_SECRET;
    else process.env.FEISHU_APP_SECRET = previousSecret;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  });
  const agents = createAgents({ hermes: options, deepseek: { ...options, permissionMode: 'read-only' }, timeoutMs: 3000 });
  const { signal } = new AbortController();
  const text = '--flag\n中文 "$(不会执行)"';
  const hermes = await agents.hermes(text, 'previous-hermes', signal);
  assert.equal(hermes.sessionId, 'hermes-abcdef');
  assert.deepEqual(JSON.parse(hermes.text), ['chat', '-Q', '--source', 'tool', '--resume', 'previous-hermes', `--query=${text}`]);
  const deepseek = await agents.deepseek(text, 'previous-dsh', signal);
  assert.equal(deepseek.sessionId, 'session-abcdef');
  assert.equal(deepseek.model, 'deepseek-flash');
  const { args, prompt, keyState } = JSON.parse(deepseek.text);
  assert.deepEqual(args.slice(0, 3), ['--profile', 'headless', '--patch']);
  assert.equal(basename(args[3]), 'dsh-api-key.yml');
  assert.deepEqual(args.slice(4), ['--json', '--permission-mode', 'read-only', '--session-id', 'previous-dsh']);
  assert.equal(prompt, text);
  assert.equal(keyState, 'unset');
  process.env.DEEPSEEK_API_KEY = 'test-key';
  const configured = await agents.deepseek(text, undefined, signal);
  assert.equal(JSON.parse(configured.text).keyState, 'provided');
});

test('隔离服务通过飞书 SDK 分发切换指令、执行 Agent 并回复原消息', async (t) => {
  const options = await commands(t);
  const store = openStore(':memory:');
  const sent = new Map();
  let workerError;
  const api = new lark.Client({
    appId: 'cli_0123456789abcdef',
    appSecret: 'isolated-test',
    loggerLevel: lark.LoggerLevel.warn,
    httpInstance: {
      post: async () => ({ code: 0, tenant_access_token: 'local-token', expire: 3600 }),
      request: async ({ url, data }) => {
        const message = /\/messages\/(om_\d+)\/reply$/.exec(url)?.[1];
        sent.set(message, JSON.parse(data.content).text);
        return { code: 0 };
      },
    },
  });
  const router = createRouter({
    config: { allowedUsers: new Set(['ou_test']), defaultAgent: 'hermes', concurrency: 2 },
    store,
    agents: createAgents({ hermes: options, deepseek: { ...options, permissionMode: 'read-only' }, timeoutMs: 1500 }),
    reply: createReplySender(api),
    logger: { warn: () => {} },
  });
  t.after(async () => {
    await router.stop();
    store.close();
  });
  router.start((error) => { workerError = error; });
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.warn }).register({
    'im.message.receive_v1': async (data) => router.receive(data),
  });
  const inputs = ['/help', '/deepseek 你好？', '/agents', '/use deepseek', '无模型凭证', '/use hermes', '你好 Hermes'];
  for (const [index, text] of inputs.entries()) {
    await dispatcher.invoke({
      schema: '2.0', header: { event_type: 'im.message.receive_v1', event_id: `event-${index}`, tenant_key: 'local-tenant' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_test' } },
        message: { message_id: `om_${index}`, chat_id: 'oc_test', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) },
      },
    }, { needCheck: false });
  }

  const deadline = Date.now() + 6000;
  while (sent.size < inputs.length && !workerError && Date.now() < deadline) await delay(25);
  assert.ifError(workerError);
  assert.equal(sent.size, inputs.length);
  assert.match(sent.get('om_0'), /\/use deepseek/);
  const [label, wireReply] = sent.get('om_1').split('\n', 2);
  assert.equal(label, '【DeepSeek Harness · deepseek-flash】');
  assert.equal(JSON.parse(wireReply).prompt, '你好？');
  assert.match(sent.get('om_2'), /当前 Agent：Hermes Agent/);
  assert.match(sent.get('om_3'), /后续消息将交给 DeepSeek Harness/);
  assert.match(sent.get('om_4'), /【DeepSeek Harness】\n缺少 DeepSeek API 认证/);
  assert.match(sent.get('om_5'), /后续消息将交给 Hermes Agent/);
  assert.match(sent.get('om_6'), /^【Hermes Agent】\n/);
});

test('超时的 Agent 进程会被终止', async (t) => {
  const options = await commands(t);
  const agents = createAgents({ deepseek: { ...options, permissionMode: 'read-only' }, timeoutMs: 150 });
  await assert.rejects(agents.deepseek('等待', undefined, new AbortController().signal),
    (error) => error instanceof AgentError && error.message === '处理超时。');
});
