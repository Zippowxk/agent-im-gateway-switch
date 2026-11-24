import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReplySender, readMessage, splitReply } from '../src/feishu.js';
import { createRouter } from '../src/router.js';
import { openStore } from '../src/store.js';

function event(messageId, text, { user = 'ou_owner', chat = 'oc_chat', type = 'p2p', mentions, senderType = 'user' } = {}) {
  return {
    sender: { sender_type: senderType, sender_id: { open_id: user }, tenant_key: 'tenant' },
    message: {
      message_id: messageId, chat_id: chat, chat_type: type,
      message_type: 'text', content: JSON.stringify({ text }), mentions,
    },
  };
}

function fixture(store, overrides = {}) {
  const calls = [];
  const replies = [];
  const logs = [];
  const agent = (name) => async (text, sessionId) => {
    calls.push({ name, text, sessionId });
    return { text: `${name} answered ${text}`, sessionId: `${name}-${calls.length}` };
  };
  const router = createRouter({
    config: {
      allowedUsers: new Set(['ou_owner', 'ou_guest']), defaultAgent: 'hermes',
      concurrency: 2, enableGroups: true, botOpenId: 'ou_bot',
    },
    store,
    agents: { hermes: agent('hermes'), deepseek: agent('deepseek') },
    reply: async (job, text) => replies.push({ id: job.message_id, text }),
    logger: { info: () => {}, warn: (message) => logs.push(message) },
    ...overrides,
  });
  return { router, calls, replies, logs };
}

test('切换与单条路由按顺序执行，同一事件只调用一次 Agent，重启后恢复路由和各自的上下文', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'switch-feishu-'));
  const filename = join(root, 'router.sqlite');
  let store = openStore(filename);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const first = fixture(store);
  first.router.receive(event('1', '第一条'));
  first.router.receive(event('2', '/use deepseek'));
  first.router.receive(event('3', '第二条'));
  first.router.receive(event('3', '第二条'));
  first.router.receive(event('4', '/hermes 单次'));
  first.router.receive(event('5', '继续 DeepSeek'));
  for (let count = 0; count < 5; count++) await first.router.drain();

  assert.deepEqual(first.calls, [
    { name: 'hermes', text: '第一条', sessionId: undefined },
    { name: 'deepseek', text: '第二条', sessionId: undefined },
    { name: 'hermes', text: '单次', sessionId: 'hermes-1' },
    { name: 'deepseek', text: '继续 DeepSeek', sessionId: 'deepseek-2' },
  ]);
  assert.match(first.replies[1].text, /后续消息将交给 DeepSeek Harness/);
  await first.router.stop();
  store.close();

  store = openStore(filename);
  const second = fixture(store);
  second.router.receive(event('3', '第二条'));
  second.router.receive(event('6', '重启后'));
  second.router.receive(event('7', '/reset'));
  second.router.receive(event('8', '新会话'));
  for (let count = 0; count < 3; count++) await second.router.drain();
  assert.deepEqual(second.calls, [
    { name: 'deepseek', text: '重启后', sessionId: 'deepseek-4' },
    { name: 'deepseek', text: '新会话', sessionId: undefined },
  ]);
});

test('群聊仅处理明确提及本机器人的授权用户，各用户的路由独立', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const { router, calls } = fixture(store);
  const group = { type: 'group', mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] };
  router.receive(event('1', '群消息', { type: 'group' }));
  router.receive(event('2', '@_user_1 /use deepseek', group));
  router.receive(event('3', '@_user_1 问问 @_user_10', group));
  router.receive(event('4', '@_user_1 公告', { ...group, user: 'ou_guest' }));
  router.receive(event('5', '@_user_1 未授权', { ...group, user: 'ou_other' }));
  router.receive(event('6', '机器人的回复', { senderType: 'app' }));
  router.receive(event('7', '私聊也独立', { chat: 'oc_private' }));
  await router.drain();
  await router.drain();
  await router.drain();
  assert.equal(calls.length, 3);
  assert.ok(calls.some(({ name, text }) => name === 'deepseek' && text === '问问 @_user_10'));
  assert.ok(calls.some(({ name, text }) => name === 'hermes' && text === '公告'));
  assert.ok(calls.some(({ name, text }) => name === 'hermes' && text === '私聊也独立'));
});

test('单独发送 Agent 名称会切换后续消息，带内容时仅指定这一次', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const { router, calls, replies } = fixture(store);
  for (const text of ['/deepseek', '/hermes 单次', '继续', '/hermes', '切回后']) {
    router.receive(event(String(replies.length), text));
    await router.drain();
  }
  assert.deepEqual(calls.map(({ name, text }) => [name, text]), [
    ['hermes', '单次'], ['deepseek', '继续'], ['hermes', '切回后'],
  ]);
  assert.match(replies[0].text, /后续消息将交给 DeepSeek Harness/);
  assert.match(replies[3].text, /后续消息将交给 Hermes Agent/);
});

test('切换兼容全角输入和无斜杠写法，状态能确认实际路由', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const { router, calls, replies } = fixture(store);
  const inputs = ['／ｕｓｅ　ＤｅｅｐＳｅｅｋ\u200b', '/agents', '交给 DeepSeek', 'use hermes', '交给 Hermes'];
  for (const [index, text] of inputs.entries()) {
    router.receive(event(String(index), text));
    await router.drain();
  }
  assert.match(replies[0].text, /后续消息将交给 DeepSeek Harness/);
  assert.match(replies[1].text, /当前 Agent：DeepSeek Harness/);
  assert.match(replies[3].text, /后续消息将交给 Hermes Agent/);
  assert.deepEqual(calls.map(({ name, text }) => [name, text]), [
    ['deepseek', '交给 DeepSeek'], ['hermes', '交给 Hermes'],
  ]);
});

test('help 和 /help 列出所有指令，普通英文请求仍交给 Agent', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const { router, calls, replies } = fixture(store);
  const inputs = ['/help', 'help', 'help me', 'use this document'];
  for (const [index, text] of inputs.entries()) {
    router.receive(event(String(index), text));
    await router.drain();
  }
  assert.equal(replies[0].text, replies[1].text);
  for (const command of ['/help', '/agents', '/use deepseek', '/use hermes', '/use default', '/hermes 你的问题', '/deepseek 你的问题', '/reset']) {
    assert.ok(replies[0].text.includes(command), `帮助应包含 ${command}`);
  }
  assert.deepEqual(calls.map(({ text }) => text), ['help me', 'use this document']);
});

test('回复重试保留进度，只重发失败的分段', async (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  let now = 1000;
  let runs = 0;
  const sends = [];
  const { router } = fixture(store, {
    now: () => now,
    agents: {
      hermes: async () => {
        runs++;
        return { text: '字'.repeat(3000) };
      },
    },
    reply: async (job, text, part) => {
      sends.push(part);
      if (sends.length === 2) throw new Error('temporary');
    },
  });
  router.receive(event('1', '长回复'));
  await router.drain();
  await router.drain();
  assert.deepEqual(sends, [0, 1]);
  now += 1000;
  await router.drain();
  assert.deepEqual(sends, [0, 1, 1]);
  assert.equal(runs, 1);
});

test('重启时为中断的任务回信，已开始的 Agent 不会重复运行', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'switch-feishu-'));
  const filename = join(root, 'router.sqlite');
  let store = openStore(filename);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  store.enqueue(readMessage(event('1', '可能有副作用的任务'), { botOpenId: 'ou_bot' }));
  store.markRunning(store.ready(0, 1)[0].seq);
  store.close();
  store = openStore(filename);
  const { router, calls, replies } = fixture(store);
  await router.drain();
  assert.equal(calls.length, 0);
  assert.match(replies[0].text, /任务中断/);
});

test('飞书回复引用原始消息，重试复用去重 UUID，分割保持 Unicode 完整', async () => {
  const requests = [];
  const send = createReplySender({
    request: async (request) => {
      requests.push(request);
      return { code: 0 };
    },
  });
  const job = { job_id: 'job', message_id: 'om_original' };
  await send(job, '一', 0);
  await send(job, '一', 0);
  await send(job, '二', 1);
  assert.equal(requests[0].url, '/open-apis/im/v1/messages/om_original/reply');
  assert.equal(requests[0].data.content, JSON.stringify({ text: '一' }));
  assert.equal(requests[0].data.uuid, requests[1].data.uuid);
  assert.notEqual(requests[1].data.uuid, requests[2].data.uuid);
  const text = '字😊'.repeat(1000);
  const parts = splitReply(text);
  assert.ok(parts.every((part) => Buffer.byteLength(part) <= 6000));
  assert.equal(parts.join(''), text);
});
