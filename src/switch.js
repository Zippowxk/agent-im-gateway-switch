import { createHash } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { desktopGateway, hermesGateway } from './gateways.js';
import {
  deepseekAppIds, deepseekConfig, deepseekPausedPath, hermesAppId, hermesConfig,
  isFeishuAppId, preflightFiles, readOptional, updateFile,
} from './native-config.js';

const name = 'agent-im-gateway-switch';
const alias = 'imsw';
const projectEnvPath = fileURLToPath(new URL('../.env', import.meta.url));
const labels = { hermes: 'Hermes', deepseek: 'DeepSeek Harness' };
const agents = Object.keys(labels);

export const help = `用法
  ${name} status                         查看本机飞书配置和网关状态
  ${name} switch hermes                  让 Hermes 接收飞书消息
  ${name} switch deepseek                让 DeepSeek Harness 接收飞书消息
  ${name} enable <Agent>                 等同于 switch，自动关闭另一端
  ${name} disable <Agent|all>            关闭指定接入，或两端都关闭
  ${name} switch <Agent> --dry-run       预览配置变更和重启动作

也可用简称 ${alias} 执行任意子命令，例如 ${alias} switch hermes。
Agent 可填 hermes 或 deepseek。飞书应用 ID 默认从两端的配置自动识别。
可在 ~/.config/${name}/.env 中通过 FEISHU_APP_ID 指定应用。`;

function parseArguments(args) {
  if (args.length === 0 || (args.length === 1 && ['help', '-h', '--help'].includes(args[0]))) return { action: 'help' };
  const dryRun = args.at(-1) === '--dry-run';
  const [action, agent, ...extra] = dryRun ? args.slice(0, -1) : args;
  if (action === 'status' && args.length === 1) return { action };
  if (extra.length || !['enable', 'disable', 'switch'].includes(action)
    || !(agents.includes(agent) || (action === 'disable' && agent === 'all'))) {
    throw new Error(`命令参数无效。请运行 ${alias} --help 或 ${name} --help。`);
  }
  const other = agents.find((name) => name !== agent);
  const requests = action === 'disable'
    ? (agent === 'all' ? agents : [agent]).map((name) => [name, false])
    : [[other, false], [agent, true]];
  return { action, dryRun, requests };
}

function hermesLaunchAgent(home, hermesHome, label) {
  const defaultHome = join(home, '.hermes');
  const profile = /^profiles\/([a-z0-9][a-z0-9_-]{0,63})$/.exec(hermesHome.slice(defaultHome.length + 1))?.[1];
  const identifier = (hermesHome.startsWith(defaultHome + '/') && profile)
    || createHash('sha256').update(hermesHome).digest('hex').slice(0, 8);
  const suffix = hermesHome === defaultHome ? '' : `-${identifier}`;
  return join(home, 'Library', 'LaunchAgents', `${label ?? `ai.hermes.gateway${suffix}`}.plist`);
}

function detectAppId(hermesId, deepseekIds, configPath) {
  if (hermesId && (!deepseekIds.size || deepseekIds.has(hermesId))) return hermesId;
  if (!hermesId && deepseekIds.size === 1) return deepseekIds.values().next().value;
  const specify = `请在 ${configPath} 中指定 FEISHU_APP_ID。`;
  if (hermesId) throw new Error(`Hermes 和 DeepSeek Harness 配置了不同的飞书应用。${specify}`);
  if (deepseekIds.size) throw new Error(`DeepSeek Harness 配置了多个飞书应用。${specify}`);
  throw new Error(`未识别到飞书应用。请先在 Hermes 或 DeepSeek Harness 中配置飞书，或在 ${configPath} 中指定 FEISHU_APP_ID。`);
}

async function localAgents(home, configDirectory) {
  const configPath = join(configDirectory, '.env');
  const configText = await readOptional(configPath) ?? await readOptional(projectEnvPath);
  const env = { ...parseEnv(configText ?? ''), ...process.env };
  let appId = env.FEISHU_APP_ID?.trim();
  if (appId && !isFeishuAppId(appId)) {
    throw new Error(`FEISHU_APP_ID 格式无效。请检查终端环境变量和 ${configPath}，或清空该值以自动识别。`);
  }
  const hermesHome = resolve(env.HERMES_HOME || join(home, '.hermes'));
  const deepseekHome = resolve(env.DSH_HOME || join(home, '.dsh'));
  const hermesPath = join(hermesHome, '.env');
  const deepseekPath = join(deepseekHome, 'integrations', 'dsh-feishu', 'config.json');
  let hermesText;
  let deepseekText;
  if (!appId) {
    [hermesText, deepseekText] = await Promise.all([readOptional(hermesPath), readOptional(deepseekPath)]);
    appId = detectAppId(hermesAppId(hermesPath, hermesText), await deepseekAppIds(deepseekPath, deepseekText), configPath);
  }
  const pausedPath = deepseekPausedPath(deepseekPath, appId);
  const hermes = hermesGateway({ hermesHome, command: env.HERMES_COMMAND || 'hermes',
    launchAgent: hermesLaunchAgent(home, hermesHome, env.HERMES_LAUNCHD_LABEL), env: process.env });
  const deepseek = desktopGateway({ bundleId: env.DSH_BUNDLE_ID, appPath: env.DSH_APP_PATH,
    dshHome: env.DSH_HOME ? deepseekHome : undefined });
  return {
    async hermes() {
      const [text, runtime] = await Promise.all([
        hermesText === undefined ? readOptional(hermesPath) : hermesText, hermes.status(),
      ]);
      return { ...hermesConfig(hermesPath, text, appId, env.FEISHU_APP_SECRET?.trim()), runtime, gateway: hermes };
    },
    async deepseek() {
      const [text, paused, runtime] = await Promise.all([
        deepseekText === undefined ? readOptional(deepseekPath) : deepseekText,
        readOptional(pausedPath), deepseek.status(),
      ]);
      return { ...deepseekConfig(deepseekPath, text, pausedPath, paused, appId), runtime, gateway: deepseek };
    },
  };
}

function buildPlan(requests, specs) {
  return requests.flatMap(([agent, enabled], index) => {
    const spec = specs[index];
    const { runtime } = spec;
    const feishuActive = Boolean(runtime.feishu && runtime.feishu !== 'disconnected');
    const files = spec.plan(enabled, feishuActive);
    const needsRuntimeChange = agent === 'hermes'
      ? (enabled ? runtime.feishu !== 'connected' || runtime.state !== 'running' : feishuActive && !spec.otherApp)
      : enabled && !runtime.ready;
    if (files.length === 0 && !needsRuntimeChange) return [];
    return [{ agent, enabled, files, runtime, gateway: spec.gateway, previousEnabled: spec.enabled }];
  });
}

export async function executePlan(plan, { log = console.log, checkInterrupted = () => {} } = {}) {
  await preflightFiles(plan.flatMap((step) => step.files));
  for (const { gateway, agent, enabled, runtime } of plan) {
    if (agent === 'hermes' || enabled || runtime.pid) await gateway.preflight();
  }

  const pendingUndo = [];
  try {
    for (const step of plan) {
      checkInterrupted();
      const { agent, enabled, files, runtime, gateway } = step;
      const desktop = agent === 'deepseek';
      let stopped = false;
      let restarted = false;
      const written = [];
      pendingUndo.push(async () => {
        if (desktop && restarted) await gateway.stop();
        for (const file of written.reverse()) {
          await updateFile({ ...file, before: file.after, after: file.before });
        }
        if (desktop && stopped && runtime.pid) await gateway.start();
        if (!desktop && restarted) {
          if (runtime.pid) await gateway.restart(step.previousEnabled);
          else await gateway.stop();
        }
      });

      log(`${labels[agent]} 正在${enabled ? '开启' : '关闭'}飞书接入。`);
      if (desktop) {
        await gateway.stop();
        stopped = true;
      }
      for (const file of files) {
        checkInterrupted();
        await updateFile(file);
        if (file.before !== file.after) written.push(file);
      }
      checkInterrupted();
      if (!desktop || enabled || runtime.pid) {
        restarted = true;
        if (desktop) await gateway.start();
        else await gateway.restart(enabled);
      }
      checkInterrupted();
    }
  } catch (error) {
    try {
      for (const undo of pendingUndo.reverse()) await undo();
    } catch (recovery) {
      throw new Error(`${error.message} 自动恢复中断。${recovery.message} 请运行 status 检查两个网关。`);
    }
    throw new Error(`${error.message} 已恢复切换前的配置。`);
  }
}

async function lockWhile(configDirectory, action) {
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const lockPath = join(configDirectory, 'switch.lock');
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`已有切换命令在运行。如果此前命令被强制终止，确认结束后可移除 ${lockPath} 再重试。`);
  }
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    await lock.writeFile(`${process.pid}\n`);
    await action(() => { if (interrupted) throw new Error('切换已取消。'); });
  } finally {
    try {
      try { await lock.close(); } finally { await unlink(lockPath); }
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
}

function showStatus(agent, spec) {
  const { runtime } = spec;
  const config = spec.otherApp ? '配置了其他应用'
    : spec.enabled ? '已开启' : spec.configured === false ? '未配置本应用' : '已关闭';
  if (agent === 'hermes') {
    const connection = runtime.feishu === 'connected' ? '飞书已连接'
      : !runtime.pid ? '网关未运行' : !runtime.feishu || runtime.feishu === 'disconnected' ? '飞书未连接' : '飞书尚未就绪';
    console.log(`Hermes  飞书配置${config} · ${connection}`);
  } else {
    const processStatus = runtime.ready ? '桌面版运行中' : runtime.pid ? '桌面版启动中' : '桌面版未运行';
    console.log(`DeepSeek Harness  飞书配置${config} · ${processStatus}`);
  }
}

export async function main(args) {
  const { action, dryRun, requests } = parseArguments(args);
  if (action === 'help') { console.log(help); return; }
  if (process.platform !== 'darwin') throw new Error('当前版本支持 macOS 上的 Hermes 网关和 DeepSeek Harness 桌面版。');
  const home = homedir();
  const configDirectory = join(home, '.config', name);
  if (action === 'status') {
    const local = await localAgents(home, configDirectory);
    const specs = await Promise.all(agents.map((agent) => local[agent]()));
    agents.forEach((agent, index) => showStatus(agent, specs[index]));
    return;
  }

  async function perform(checkInterrupted) {
    const local = await localAgents(home, configDirectory);
    const specs = await Promise.all(requests.map(([agent]) => local[agent]()));
    const plan = buildPlan(requests, specs);
    if (!plan.length) { console.log('飞书接入已是目标状态。'); return; }
    if (dryRun) {
      for (const { agent, enabled, runtime } of plan) {
        const operation = agent === 'hermes' ? '重启网关'
          : runtime.pid ? '重启桌面版及其网关' : enabled ? '启动桌面版及其网关' : '桌面版当前已退出';
        console.log(`${labels[agent]} ${enabled ? '开启' : '关闭'}飞书接入，${operation}。`);
      }
      return;
    }
    await executePlan(plan, { checkInterrupted });
    console.log('飞书接入设置已更新。');
  }
  if (dryRun) await perform();
  else await lockWhile(configDirectory, perform);
}
