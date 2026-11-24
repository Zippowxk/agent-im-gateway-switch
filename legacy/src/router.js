import { AgentError } from './agents.js';
import { agentLabels } from './config.js';
import { readMessage, splitReply } from './feishu.js';

const usage = [
  '可用指令',
  '/help 或 help 查看完整指令列表',
  '/agents 查看当前 Agent 和可选项',
  '/use deepseek 或 /deepseek 切到 DeepSeek Harness',
  '/use hermes 或 /hermes 切到 Hermes Agent',
  '/use default 恢复默认 Agent',
  '/hermes 你的问题 或 /deepseek 你的问题 仅指定这一条',
  '/reset 开启当前 Agent 的新会话',
  '也可以发送 use deepseek、use hermes 或 use default。',
].join('\n');

function switchTo(agent) {
  return { route: agent, reply: `后续消息将交给 ${agentLabels[agent]}。` };
}

function normalizeCommand(value) {
  return value.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim().toLowerCase();
}

function parse(text, current, defaultAgent) {
  if (text === null) return { reply: '目前支持文字消息。' };
  if (!text) return { reply: usage };
  if (Buffer.byteLength(text) > 32000) return { reply: '消息过长，请分成几条发送。' };
  const [prefix] = text.split(/\s+/, 1);
  const command = normalizeCommand(prefix);
  const rest = text.slice(prefix.length).trimStart();

  switch (command) {
    case 'help':
      return rest ? { agent: current, text } : { reply: usage };
    case '/help':
      return { reply: usage };
    case '/agents':
      return { reply: `当前 Agent：${agentLabels[current]}\n可用 Agent：${Object.values(agentLabels).join('、')}\n\n${usage}` };
    case 'use':
    case '/use': {
      const name = normalizeCommand(rest);
      if (name === 'default') {
        return { route: null, reply: `已恢复默认，后续消息将交给 ${agentLabels[defaultAgent]}。` };
      }
      if (Object.hasOwn(agentLabels, name)) return switchTo(name);
      if (command === 'use') return { agent: current, text };
      return { reply: '用法：/use hermes、/use deepseek 或 /use default。发送 /help 查看全部指令。' };
    }
    case '/reset':
      return { agent: current, reset: true, reply: `下条消息将开启 ${agentLabels[current]} 的新会话。` };
    case '/hermes':
    case '/deepseek': {
      const agent = command.slice(1);
      return rest ? { agent, text: rest } : switchTo(agent);
    }
    default:
      return { agent: current, text };
  }
}

export function createRouter({ config, store, agents, reply, logger = console, now = Date.now }) {
  const abort = new AbortController();
  const active = new Map();
  let timer;

  function receive(event) {
    if (abort.signal.aborted) throw new Error('路由服务正在停止。');
    const message = readMessage(event, { botOpenId: config.enableGroups && config.botOpenId });
    if (!message) return;
    if (!config.allowedUsers.has(message.user)) {
      if (config.allowedUsers.size === 0) logger.info(`配置向导：发送者 open_id 为 ${message.user}`);
      return;
    }
    store.enqueue({ ...message, text: message.text ?? null });
  }

  async function dispatch(job) {
    const current = store.route(job.scope) ?? config.defaultAgent;
    const route = parse(job.text, current, config.defaultAgent);
    if (route.reply) {
      store.save(job, [route.reply], route);
      return [route.reply];
    }

    const { agent, text } = route;
    const session = store.session(job.scope, agent);
    store.markRunning(job.seq);
    let result;
    try {
      result = await agents[agent](text, session, abort.signal);
    } catch (error) {
      const detail = error instanceof AgentError ? error.message : '运行失败，请检查本机的 Agent 配置。';
      logger.warn(`[${agent}] ${job.message_id} ${detail}`);
      const replies = [`【${agentLabels[agent]}】\n${detail}`];
      store.save(job, replies);
      return replies;
    }

    const label = result.model ? `${agentLabels[agent]} · ${result.model}` : agentLabels[agent];
    const replies = splitReply(`【${label}】\n${result.text || 'Agent 没有返回文字。'}`);
    store.save(job, replies, { agent, sessionId: result.sessionId });
    return replies;
  }

  async function handle(job) {
    const replies = job.state === 'reply' ? JSON.parse(job.replies) : await dispatch(job);
    for (let part = job.sent; part < replies.length; part++) {
      if (abort.signal.aborted) return;
      try {
        await reply(job, replies[part], part);
      } catch (error) {
        logger.warn(`飞书回复失败 ${job.message_id}（第 ${job.attempts + 1} 次，${error.code ?? '请求失败'}）`);
        if (job.attempts >= 4) store.finish(job.seq, now());
        else store.retry(job.seq, now() + 1000 * 2 ** job.attempts);
        return;
      }
      store.advanceReply(job.seq);
    }
    store.finish(job.seq, now());
  }

  async function drain() {
    const capacity = config.concurrency - active.size;
    if (abort.signal.aborted || capacity <= 0) return;
    const jobs = store.ready(now(), config.concurrency).filter((job) => !active.has(job.scope)).slice(0, capacity);
    await Promise.all(jobs.map((job) => {
      const task = handle(job).finally(() => active.delete(job.scope));
      active.set(job.scope, task);
      return task;
    }));
  }

  function start(onError) {
    let nextPrune = 0;
    const tick = () => {
      if (now() >= nextPrune) {
        store.prune(now());
        nextPrune = now() + 3600000;
      }
      return drain();
    };
    const poll = () => Promise.resolve().then(tick).catch(onError);
    timer = setInterval(poll, 250);
    poll();
  }

  async function stop() {
    clearInterval(timer);
    abort.abort();
    await Promise.allSettled(active.values());
  }

  return { receive, drain, start, stop };
}
