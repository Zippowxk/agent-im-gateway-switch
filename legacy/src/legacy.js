import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

function readOptional(path, parse) {
  try {
    return parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return;
    throw error;
  }
}

export function findLegacyFeishuEnv(appId, hermesHome = process.env.HERMES_HOME || join(homedir(), '.hermes')) {
  const envPath = resolve(hermesHome, '.env');
  const legacy = readOptional(envPath, parseEnv);
  if (legacy?.FEISHU_APP_ID?.trim() !== appId || !legacy?.FEISHU_APP_SECRET?.trim()) return;

  const gateway = readOptional(join(hermesHome, 'gateway.pid'), JSON.parse);
  const state = readOptional(join(hermesHome, 'gateway_state.json'), JSON.parse);
  const pid = gateway?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0 || state?.pid !== pid || state.platforms?.feishu?.state !== 'connected') {
    return;
  }
  if (state.start_time !== undefined && gateway.start_time !== state.start_time) return;

  try {
    process.kill(pid, 0);
    return envPath;
  } catch (error) {
    if (error.code === 'EPERM') return envPath;
  }
}

function shellArgument(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function legacyFeishuInstructions(envPath, projectDir) {
  const hermesHome = dirname(envPath);
  const hermes = hermesHome === join(homedir(), '.hermes')
    ? 'hermes'
    : 'HERMES_HOME=' + shellArgument(hermesHome) + ' hermes';

  return [
    '旧 Hermes 网关仍连接同一个飞书应用。',
    '',
    '1. 打开旧 Hermes 的配置文件',
    '   nano ' + shellArgument(envPath),
    '   在 FEISHU_APP_ID 和 FEISHU_APP_SECRET 两行开头加 #。',
    '   按 Ctrl+O、回车保存，再按 Ctrl+X 退出。',
    '',
    '2. 重启旧 Hermes 网关并查看状态',
    '   ' + hermes + ' gateway restart',
    '   ' + hermes + ' gateway status',
    '   如果旧网关是在终端手动运行的，可在原终端按 Ctrl+C，再执行 ' + hermes + ' gateway run。',
    '',
    '3. 在另一个终端启动 Switch Feishu',
    '   npm --prefix ' + shellArgument(projectDir) + ' start',
    '   飞书凭证保留在 ' + join(projectDir, '.env') + '。',
    '   看到「飞书长连接已建立」后，在飞书私聊机器人发送 /agents。',
  ].join('\n');
}
