import { constants, accessSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

const desktopDsh = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';

export const agentLabels = Object.freeze({
  hermes: 'Hermes Agent',
  deepseek: 'DeepSeek Harness',
});

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function dshCommand(pathValue) {
  const inPath = (pathValue ?? '').split(delimiter).some((directory) =>
    executable(resolve(directory, 'dsh')),
  );
  if (!inPath && process.platform === 'darwin' && executable(desktopDsh)) return desktopDsh;
  return 'dsh';
}

function numberSetting(env, name, fallback, min, max) {
  const value = Number(env[name]?.trim() || fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 需要是 ${min} 到 ${max} 之间的整数。`);
  }
  return value;
}

function openId(value) {
  return /^ou_[\w-]+$/.test(value);
}

export function readConfig(env = process.env) {
  const appId = env.FEISHU_APP_ID?.trim();
  const appSecret = env.FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret) throw new Error('请在 .env 中填写 FEISHU_APP_ID 和 FEISHU_APP_SECRET。');
  if (!/^cli_[\da-fA-F]{16}$/.test(appId)) throw new Error('FEISHU_APP_ID 格式不正确。');

  const defaultAgent = env.DEFAULT_AGENT?.trim().toLowerCase() || 'hermes';
  if (!Object.hasOwn(agentLabels, defaultAgent)) throw new Error('DEFAULT_AGENT 可填 hermes 或 deepseek。');

  const allowedUsers = new Set((env.FEISHU_ALLOWED_OPEN_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
  if (![...allowedUsers].every(openId)) throw new Error('FEISHU_ALLOWED_OPEN_IDS 需要填飞书用户的 open_id。');

  const groups = env.FEISHU_ENABLE_GROUPS?.trim().toLowerCase() || 'false';
  if (groups !== 'true' && groups !== 'false') throw new Error('FEISHU_ENABLE_GROUPS 可填 true 或 false。');
  const botOpenId = env.FEISHU_BOT_OPEN_ID?.trim();
  if (botOpenId && !openId(botOpenId)) throw new Error('FEISHU_BOT_OPEN_ID 需要填机器人的 open_id。');

  const deepseekAuth = env.DEEPSEEK_AUTH?.trim().toLowerCase() || 'api-key';
  if (deepseekAuth !== 'api-key' && deepseekAuth !== 'desktop') {
    throw new Error('DEEPSEEK_AUTH 可填 api-key 或 desktop。');
  }

  const dataDir = resolve(env.DATA_DIR?.trim() || 'data');
  return {
    appId,
    appSecret,
    allowedUsers,
    enableGroups: groups === 'true',
    botOpenId,
    defaultAgent,
    dataDir,
    timeoutMs: numberSetting(env, 'AGENT_TIMEOUT_MS', 300000, 1000, 3600000),
    concurrency: numberSetting(env, 'MAX_CONCURRENT_JOBS', 2, 1, 16),
    hermes: {
      command: env.HERMES_COMMAND?.trim() || 'hermes',
      cwd: resolve(env.HERMES_WORKDIR?.trim() || resolve(dataDir, 'workspaces/hermes')),
    },
    deepseek: {
      command: env.DEEPSEEK_COMMAND?.trim() || dshCommand(env.PATH),
      cwd: resolve(env.DEEPSEEK_WORKDIR?.trim() || resolve(dataDir, 'workspaces/deepseek')),
      permissionMode: env.DEEPSEEK_PERMISSION_MODE?.trim() || 'read-only',
      auth: deepseekAuth,
    },
  };
}
