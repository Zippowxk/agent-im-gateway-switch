import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const maxOutputBytes = 8 * 1024 * 1024;
const deepSeekPatches = {
  'api-key': fileURLToPath(new URL('./dsh-api-key.yml', import.meta.url)),
  desktop: fileURLToPath(new URL('./dsh-desktop.yml', import.meta.url)),
};

export class AgentError extends Error {}

function runCommand({ command, args, cwd, input, timeoutMs, signal, describeFailure }) {
  signal.throwIfAborted();
  const env = { ...process.env };
  delete env.FEISHU_APP_ID;
  delete env.FEISHU_APP_SECRET;
  // An empty launch variable overrides the Harness profile's own .env files.
  if (!env.DEEPSEEK_API_KEY?.trim()) delete env.DEEPSEEK_API_KEY;

  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd, env, detached, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let size = 0;
    let failure;
    let killTimer;

    function kill(signalName) {
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, signalName);
        else child.kill(signalName);
      } catch (error) {
        if (error.code !== 'ESRCH') child.kill(signalName);
      }
    }

    function cancel(message) {
      if (failure) return;
      failure = new AgentError(message);
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 1000);
    }

    const abort = () => cancel('路由服务正在停止。');
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => cancel('处理超时。'), timeoutMs);

    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxOutputBytes) cancel('Agent 输出超过限制。');
        else chunks.push(chunk);
      });
    }

    child.on('error', (error) => {
      failure ??= new AgentError(error.code === 'ENOENT' ? '找不到命令，请检查本机安装和 .env 配置。' : `无法启动命令（${error.code ?? '未知错误'}）。`);
    });
    child.on('close', (code, exitSignal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', abort);
      if (failure) {
        reject(failure);
        return;
      }
      const output = {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      };
      if (code !== 0) {
        const detail = describeFailure?.(output);
        reject(new AgentError(detail ?? `运行失败（${exitSignal ?? `退出码 ${code}`}）。请在本机检查模型凭证和 Agent 配置。`));
      } else {
        resolve(output);
      }
    });

    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function readDeepSeekFinal(output) {
  for (const line of output.trimEnd().split('\n').reverse()) {
    const start = line.trimStart();
    if (!start.startsWith('{')) continue;
    try {
      const event = JSON.parse(start);
      if (event.type === 'final') return event;
    } catch {
      // 启动器可能混入普通日志，继续寻找终态事件。
    }
  }
}

function deepSeekError(code, auth) {
  switch (code) {
    case 'MISSING_CREDENTIAL':
    case 'ACCOUNT_SIGN_IN_REQUIRED':
    case 'ACCOUNT_TOKEN_INVALID':
      return auth === 'desktop'
        ? 'DeepSeek 账号未登录或登录已失效。请在 DeepSeek Harness 桌面版登录 DeepSeek 账号。'
        : '缺少 DeepSeek API 认证。请配置 DEEPSEEK_API_KEY，或设置 DEEPSEEK_AUTH=desktop 使用已登录的 DeepSeek 账号。';
    case 'AUTHENTICATION':
    case 'AUTHENTICATION_ERROR':
    case 'UNAUTHORIZED':
      return 'DeepSeek 拒绝了模型请求的凭证。请检查 API 密钥或桌面版登录状态。';
    default:
      return /^[A-Z][A-Z0-9_]{1,60}$/.test(code ?? '') ? `模型请求失败（${code}）。` : undefined;
  }
}

export function createAgents(config) {
  async function run(agent, args, signal, input, describeFailure) {
    const { command, cwd } = config[agent];
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    return runCommand({ command, args, cwd, signal, input, timeoutMs: config.timeoutMs, describeFailure });
  }

  return {
    async hermes(text, sessionId, signal) {
      const args = ['chat', '-Q', '--source', 'tool'];
      if (sessionId) args.push('--resume', sessionId);
      args.push(`--query=${text}`);
      const { stdout, stderr } = await run('hermes', args, signal);
      const sessions = [...stderr.matchAll(/^session_id:\s*([\w-]+)\s*$/gm)];
      return { text: stdout.trim(), sessionId: sessions.at(-1)?.[1] ?? sessionId };
    },

    async deepseek(text, sessionId, signal) {
      const auth = config.deepseek.auth ?? 'api-key';
      const args = ['--profile', 'headless', '--patch', deepSeekPatches[auth],
        '--json', '--permission-mode', config.deepseek.permissionMode];
      if (sessionId) args.push('--session-id', sessionId);
      const { stdout } = await run('deepseek', args, signal, text, (output) => {
        const code = readDeepSeekFinal(output.stdout)?.reason?.error?.code
          ?? /^dsh: ([A-Z][A-Z0-9_]+):/m.exec(output.stderr)?.[1];
        return deepSeekError(code, auth);
      });
      const final = readDeepSeekFinal(stdout);
      if (typeof final?.text !== 'string' || typeof final.sessionId !== 'string' || !/^[\w-]+$/.test(final.sessionId)) {
        throw new AgentError('没有收到有效的结束事件，请检查 dsh 版本和配置。');
      }
      if (final.reason?.kind !== 'completed') {
        throw new AgentError(deepSeekError(final.reason?.error?.code, auth) ?? 'DeepSeek Harness 未完成本轮。');
      }
      return { text: final.text.trim(), sessionId: final.sessionId, model: 'deepseek-flash' };
    },
  };
}
