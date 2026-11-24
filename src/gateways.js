import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readOptional } from './native-config.js';

const exec = promisify(execFile);

async function run(command, args, label, options = {}) {
  try {
    const { stdout } = await exec(command, args, { timeout: 15_000, ...options });
    return stdout.trim();
  } catch (error) {
    // Native commands may include credentials or private request details in their logs.
    const reason = error.killed ? '超时' : `错误 ${error.code ?? '未知'}`;
    throw new Error(`${label}失败（${reason}）。`);
  }
}

async function waitFor(check, timeout, failure) {
  const until = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(350);
  } while (Date.now() < until);
  throw new Error(failure);
}

async function runtimeFile(path) {
  const text = await readOptional(path);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function hermesGateway({ hermesHome, command, launchAgent, env }) {
  const childEnv = { ...env, HERMES_HOME: hermesHome };
  delete childEnv.FEISHU_APP_ID;
  delete childEnv.FEISHU_APP_SECRET;

  async function status() {
    const [record, state] = await Promise.all([
      runtimeFile(join(hermesHome, 'gateway.pid')),
      runtimeFile(join(hermesHome, 'gateway_state.json')),
    ]);
    const pid = alive(record?.pid) ? record.pid : null;
    const valid = pid !== null && state?.pid === pid && state.start_time === record.start_time;
    return { pid, state: valid ? state.gateway_state : undefined, feishu: valid ? state.platforms?.feishu?.state : undefined };
  }

  return {
    status,
    async preflight() {
      try { await access(launchAgent, constants.R_OK); } catch {
        throw new Error('请先运行 hermes gateway install，将 Hermes 网关安装为 macOS 服务。');
      }
      const paths = command.includes('/') ? [command] : (env.PATH ?? '').split(delimiter).map((dir) => resolve(dir, command));
      const checks = await Promise.allSettled(paths.map((path) => access(path, constants.X_OK)));
      if (!checks.some((entry) => entry.status === 'fulfilled')) throw new Error('找不到 Hermes 命令，请检查 PATH 或 HERMES_COMMAND。');
    },
    async restart(enabled) {
      const previous = await status();
      await run(command, ['gateway', 'restart'], '重启 Hermes 网关', { env: childEnv, timeout: 120_000 });
      await waitFor(async () => {
        const current = await status();
        if (!current.pid || current.pid === previous.pid || current.state !== 'running') return false;
        if (enabled) return current.feishu === 'connected';
        return !current.feishu || current.feishu === 'disconnected';
      }, 60_000, enabled ? 'Hermes 网关未确认飞书已连接，请检查 Hermes 网关日志。'
        : 'Hermes 网关未确认飞书已断开，请检查 Hermes 网关日志。');
    },
    async stop() {
      await run(command, ['gateway', 'stop'], '停止 Hermes 网关', { env: childEnv, timeout: 45_000 });
      await waitFor(async () => !(await status()).pid, 15_000, 'Hermes 网关退出超时。');
    },
  };
}

const appQuery = `
  ObjC.import('AppKit');
  function run(argv) {
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]);
    const count = Number(apps.count);
    if (count > 1) return 'multiple';
    if (count === 0) return '0 0';
    const app = apps.objectAtIndex(0);
    const pid = Number(app.processIdentifier);
    const ready = app.finishedLaunching;
    // JXA evaluates Objective-C selectors without arguments as property access.
    if (argv[1] === 'quit' && !app.terminate) return 'refused';
    return pid + ' ' + (ready ? '1' : '0');
  }
`;

export function desktopGateway({
  bundleId = 'com.deepseek.dsh', appPath = '/Applications/DeepSeek Harness.app', dshHome,
} = {}) {
  async function query(action = 'status') {
    const output = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', appQuery, bundleId, action], '查询 DeepSeek Harness 桌面进程');
    if (output === 'multiple') throw new Error('检测到多个 DeepSeek Harness 桌面进程，请退出重复运行的实例。');
    if (output === 'refused') throw new Error('DeepSeek Harness 拒绝了退出请求。');
    if (!/^\d+ [01]$/.test(output)) throw new Error('无法识别 DeepSeek Harness 桌面进程状态。');
    const [pid, ready] = output.split(' ').map(Number);
    return { pid: pid || null, ready: ready === 1 };
  }

  return {
    status: () => query(),
    async preflight() {
      const plist = join(appPath, 'Contents', 'Info.plist');
      const actualId = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist],
        '读取 DeepSeek Harness 桌面版信息');
      if (actualId !== bundleId) throw new Error('DeepSeek Harness 桌面版的应用标识与 DSH_BUNDLE_ID 不一致。');
    },
    async stop() {
      if (!(await query('quit')).pid) return;
      await waitFor(async () => !(await query()).pid, 35_000, 'DeepSeek Harness 退出超时，请确认桌面版的退出提示后重试。');
    },
    async start() {
      const args = ['-g', '-a', appPath];
      if (dshHome) args.push('--env', `DSH_HOME=${dshHome}`);
      await run('/usr/bin/open', args, '启动 DeepSeek Harness 桌面版');
      const started = await waitFor(async () => {
        const current = await query();
        return current.ready && current;
      }, 40_000, 'DeepSeek Harness 桌面版启动超时。');
      await delay(1000);
      if ((await query()).pid !== started.pid) throw new Error('DeepSeek Harness 桌面版启动后意外退出。');
    },
  };
}
