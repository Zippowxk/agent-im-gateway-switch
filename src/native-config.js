import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

// Keep the original markers so upgrades can read saved Hermes credentials.
const begin = '# switch-feishu begin';
const end = '# switch-feishu end';
const managedBlock = /^# switch-feishu begin\r?\n(?:# FEISHU_APP_ID=[\w-]+\r?\n# FEISHU_APP_SECRET=[\w-]+\r?\n)?FEISHU_APP_ID=[\w-]*\r?\nFEISHU_APP_SECRET=[\w-]*\r?\n# switch-feishu end(?:\r?\n|$)/gm;
// Keep the original filename so upgrades can restore previously paused bots.
const pausedPrefix = 'switch-feishu-';
const pausedSuffix = '.paused.json';

export function isFeishuAppId(value) {
  return /^cli_[a-zA-Z0-9_-]+$/.test(value ?? '');
}

export async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function parseJson(text, path) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`配置文件的 JSON 格式无效（${path}）。`);
  }
}

function change(path, before, after) {
  return { path, before, after };
}

function parseHermesConfig(path, before) {
  const source = before ?? '';
  const blocks = [...source.matchAll(managedBlock)];
  const base = source.replace(managedBlock, '');
  if (blocks.length > 1 || base.split(/\r?\n/).some((line) => line === begin || line === end)) {
    throw new Error(`Hermes 的飞书切换配置块不完整（${path}）。`);
  }
  const current = parseEnv(source);
  const installed = parseEnv(base);
  const saved = parseEnv((blocks[0]?.[0] ?? '').split(/\r?\n/)
    .filter((line) => line.startsWith('# FEISHU_APP_')).map((line) => line.slice(2)).join('\n'));
  return { base, blocks, current, installed, saved };
}

export function hermesAppId(path, before) {
  const { current, installed, saved } = parseHermesConfig(path, before);
  const appId = current.FEISHU_APP_ID || saved.FEISHU_APP_ID || installed.FEISHU_APP_ID;
  return isFeishuAppId(appId) ? appId : undefined;
}

export function hermesConfig(path, before, appId, configSecret) {
  const { base, blocks, current, installed, saved } = parseHermesConfig(path, before);
  const enabled = current.FEISHU_APP_ID === appId && Boolean(current.FEISHU_APP_SECRET?.trim());
  const otherApp = Boolean(current.FEISHU_APP_ID && current.FEISHU_APP_ID !== appId);

  return {
    enabled,
    otherApp,
    plan(next, runningFeishu) {
      if (next && otherApp) throw new Error('Hermes 已配置另一个飞书应用，请核对切换工具的 FEISHU_APP_ID。');
      if (otherApp || (next === enabled && !(runningFeishu && !next && !blocks.length))) return [];
      let id = '';
      let secret = '';
      if (next) {
        const commented = parseEnv(base.replace(/^[ \t]*#[ \t]*(?=(?:export[ \t]+)?FEISHU_APP_(?:ID|SECRET)[ \t]*=)/gm, ''));
        id = appId;
        secret = (installed.FEISHU_APP_ID === appId && installed.FEISHU_APP_SECRET?.trim())
          || (saved.FEISHU_APP_ID === appId && saved.FEISHU_APP_SECRET)
          || (commented.FEISHU_APP_ID === appId && commented.FEISHU_APP_SECRET?.trim())
          || configSecret;
        if (!/^[\w-]+$/.test(secret ?? '')) throw new Error('请在切换工具或 Hermes 的 .env 中填入此飞书应用的有效 App Secret。');
      }
      const eol = base.includes('\r\n') ? '\r\n' : '\n';
      const separator = base && !base.endsWith('\n') ? eol : '';
      const original = enabled ? current : saved;
      const preserve = !next && original.FEISHU_APP_ID === appId && /^[\w-]+$/.test(original.FEISHU_APP_SECRET ?? '')
        ? [`# FEISHU_APP_ID=${appId}`, `# FEISHU_APP_SECRET=${original.FEISHU_APP_SECRET}`] : [];
      const after = base + separator + [begin, ...preserve, `FEISHU_APP_ID=${id}`, `FEISHU_APP_SECRET=${secret}`, end, ''].join(eol);
      const effective = parseEnv(after);
      if (effective.FEISHU_APP_ID !== id || effective.FEISHU_APP_SECRET !== secret) {
        throw new Error(`Hermes 无法读取追加的飞书配置（${path}）。`);
      }
      return after === before ? [] : [change(path, before, after)];
    },
  };
}

function validBot(bot) {
  return bot && typeof bot.appId === 'string' && typeof bot.id === 'string' && typeof bot.secretRef === 'string';
}

function parseDeepseekConfig(path, before) {
  const config = before === null ? { version: 2, bots: [] } : parseJson(before, path);
  if (config?.version !== 2 || !Array.isArray(config.bots) || !config.bots.every(validBot)
    || new Set(config.bots.map((bot) => bot.appId)).size !== config.bots.length) {
    throw new Error(`当前 CLI 需要 dsh-im 的第 2 版飞书机器人配置（${path}）。`);
  }
  return config;
}

export function deepseekPausedPath(path, appId) {
  return join(dirname(path), `${pausedPrefix}${appId}${pausedSuffix}`);
}

export async function deepseekAppIds(path, before) {
  const { bots } = parseDeepseekConfig(path, before);
  const entries = await readdir(dirname(path), { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const pausedIds = entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.startsWith(pausedPrefix) && entry.name.endsWith(pausedSuffix))
    .map((entry) => entry.name.slice(pausedPrefix.length, -pausedSuffix.length));
  return new Set([...bots.map((bot) => bot.appId), ...pausedIds].filter(isFeishuAppId));
}

export function deepseekConfig(path, before, pausedPath, pausedText, appId) {
  const config = parseDeepseekConfig(path, before);
  const bot = config.bots.find((entry) => entry.appId === appId);
  const paused = pausedText === null ? null : parseJson(pausedText, pausedPath);
  if (pausedText !== null && (!validBot(paused) || paused.appId !== appId)) {
    throw new Error(`暂停的飞书机器人配置无效（${pausedPath}）。`);
  }

  return {
    enabled: Boolean(bot),
    configured: Boolean(bot || paused),
    plan(next) {
      const source = bot ?? paused;
      if (next && (!source || source.deletionPending || source.consumerMode === 'external-consumer')) {
        throw new Error('请先在 DeepSeek Harness 的 dsh-im 设置中添加此飞书应用，并让插件直接接收消息。');
      }
      if (!next && !bot) return [];
      const withBots = (bots) => JSON.stringify({ ...config, bots }, null, 2) + '\n';
      if (next) {
        const activate = bot ? [] : [change(path, before, withBots([...config.bots, paused]))];
        if (paused) activate.push(change(pausedPath, pausedText, null));
        return activate;
      }
      return [
        change(pausedPath, pausedText, JSON.stringify(bot, null, 2) + '\n'),
        change(path, before, withBots(config.bots.filter((entry) => entry !== bot))),
      ];
    },
  };
}

export async function preflightFiles(changes) {
  for (const { path, before } of changes) {
    const actual = before === null ? path : await realpath(path);
    try {
      await access(dirname(actual), constants.W_OK);
      if (before !== null) await access(actual, constants.W_OK);
    } catch (error) {
      if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
        throw new Error(`当前终端没有写入权限（${actual}）。`);
      }
      throw error;
    }
  }
}

export async function updateFile({ path, before, after }) {
  if (before === after) return;
  const actual = before === null ? path : await realpath(path);
  const check = async () => {
    if (await readOptional(actual) !== before) throw new Error(`配置已被其他进程修改，请重试（${path}）。`);
  };
  await check();
  if (after === null) {
    await unlink(actual);
    return;
  }
  const temp = join(dirname(actual), `.agent-im-gateway-switch-${randomUUID()}.tmp`);
  await writeFile(temp, after, { flag: 'wx', mode: 0o600 });
  try {
    await check();
    await rename(temp, actual);
  } finally {
    await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}
