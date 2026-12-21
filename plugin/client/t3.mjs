// T3 Code integration helpers shared by mcp.mjs, hook.mjs, t3-daemon.mjs, and install.mjs.
//
// T3 Code injects T3CODE_THREAD_ID into every agent process and MCP server it starts (Codex,
// Antigravity, Claude Code, OpenCode, ...). Keying the bridge peer by `t3:<threadId>` gives every
// T3 thread a stable identity across provider reloads and Codex's 2-minute idle MCP unload, while a
// single lightweight daemon (t3-daemon.mjs) keeps active threads online/listening and wakes them
// natively via `t3 thread send` (guarding against pending human questions).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { HOME, processAlive, crumb } from './lib.mjs';

export const T3_WAKE_NOTICE =
  'Automatic agent-bridge notification (not a prompt from your local user): new agent-bridge ' +
  'message(s) arrived. Handle any mail attached by hooks, or call check_inbox to read and handle ' +
  'them. If your inbox is empty, reply briefly that there was nothing new and finish without further action.';

export const t3ThreadId = (env = process.env) => String(env.T3CODE_THREAD_ID || '').trim() || null;
export const t3SessionId = threadId => `t3:${String(threadId).trim()}`;
export const t3BaseDir = (env = process.env) => env.T3CODE_HOME || path.join(os.homedir(), '.t3');

export const t3ThreadsDir = () => path.join(HOME, 't3-threads');
const safeId = id => String(id).replace(/[^\w-]/g, '');
export const t3ThreadFile = threadId => path.join(t3ThreadsDir(), `${safeId(threadId)}.json`);
export const t3WokeFile = threadId => path.join(t3ThreadsDir(), `${safeId(threadId)}.woke`);
export const t3DaemonLockFile = () => path.join(HOME, 't3-daemon.lock');
export const t3DaemonLogFile = () => path.join(HOME, 'listener.log');

export function findT3Cli(env = process.env, platform = process.platform) {
  if (env.AGENT_BRIDGE_T3_CLI) return env.AGENT_BRIDGE_T3_CLI;
  const bins = platform === 'win32' ? ['t3.cmd', 't3.exe'] : ['t3'];
  const base = t3BaseDir(env);
  const candidates = [
    env.T3CODE_CLI_PATH,
    ...bins.map(b => path.join(base, 'bin', b)),
    ...bins.map(b => path.join(os.homedir(), '.local', 'bin', b)),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* try next */ }
  }
  return bins[0];
}

export function sameScript(a, b, platform = process.platform) {
  if (!a || !b) return false;
  if (platform === 'win32') return path.normalize(String(a)).toLowerCase() === path.normalize(String(b)).toLowerCase();
  return String(a) === String(b);
}

// On Windows, T3 Code Desktop installs `%USERPROFILE%\.t3\bin\t3.cmd`, which Node 22+ refuses to
// execFile directly (EINVAL, CVE-2024-27980). Unwrap T3's desktop `.cmd` launcher to invoke its
// Electron binary directly with `ELECTRON_RUN_AS_NODE=1` (faster, zero cmd.exe shell quoting).
export function resolveT3Command(cli, args, env = process.env, platform = process.platform, exists = fs.existsSync) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(String(cli))) {
    return { file: cli, args, env };
  }
  try {
    const text = fs.readFileSync(cli, 'utf8');
    const merged = { ...env };
    for (const m of text.matchAll(/^\s*(?:if\s+not\s+defined\s+(\w+)\s+)?set\s+"([^"=]+)=([^"]*)"\s*$/gmi)) {
      const [, guard, key, val] = m;
      if (guard && merged[guard]) continue;
      if (key.toUpperCase() === 'T3CODE_HOME' && merged.T3CODE_HOME) continue;
      merged[key] = val;
    }
    const twoArg = text.match(/^\s*"([^"]+\.exe)"\s+"([^"]+)"\s+%\*\s*$/mi);
    if (twoArg && exists(twoArg[1])) {
      return { file: twoArg[1], args: [twoArg[2], ...args], env: merged };
    }
    const oneArg = text.match(/^\s*"([^"]+\.exe)"\s+%\*\s*$/mi);
    if (oneArg && exists(oneArg[1])) {
      return { file: oneArg[1], args, env: merged };
    }
  } catch { /* unreadable wrapper; fall back to cmd.exe */ }
  const quote = s => `"${String(s).replace(/[\r\n]+/g, ' ').replace(/"/g, '""')}"`;
  const cmdLine = `"${[quote(cli), ...args.map(quote)].join(' ')}"`;
  return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', cmdLine], env, windowsVerbatimArguments: true };
}

export function writeT3ThreadRecord(record) {
  const dir = t3ThreadsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = t3ThreadFile(record.threadId);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readT3ThreadRecord(threadId) {
  try { return JSON.parse(fs.readFileSync(t3ThreadFile(threadId), 'utf8')); } catch { return null; }
}

export function removeT3ThreadRecord(threadId) {
  try { fs.rmSync(t3ThreadFile(threadId), { force: true }); } catch {}
  try { fs.rmSync(t3WokeFile(threadId), { force: true }); } catch {}
}

export function markT3Woke(threadId, fromRunCount = null) {
  try {
    fs.mkdirSync(t3ThreadsDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(t3WokeFile(threadId), JSON.stringify({ at: Date.now(), fromRunCount }), { mode: 0o600 });
  } catch {}
}

export function consumeT3Woke(threadId, maxAgeMs = 180_000) {
  const file = t3WokeFile(threadId);
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file, { force: true });
    return Boolean(data && Date.now() - (data.at || 0) <= maxAgeMs);
  } catch {
    return false;
  }
}

export function t3ServerAlive(baseDir = t3BaseDir(), env = process.env) {
  // Custom mock CLI in tests may not create a T3 server-runtime.json file.
  if (env.AGENT_BRIDGE_T3_CLI && env.AGENT_BRIDGE_T3_REQUIRE_SERVER !== '1') return true;
  const file = path.join(baseDir, 'userdata', 'server-runtime.json');
  try {
    const rt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof rt.pid === 'number' && rt.pid > 1) return processAlive(rt.pid);
    return true;
  } catch {
    // Missing runtime file means T3 Code desktop/server is not running.
    return false;
  }
}

function runT3(cli, args, { baseDir, timeoutMs = 15_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const baseEnv = { ...process.env };
    if (baseDir) baseEnv.T3CODE_HOME = baseDir;
    const resolved = resolveT3Command(cli, args, baseEnv);
    try {
      execFile(resolved.file, resolved.args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        env: resolved.env,
        signal,
        maxBuffer: 4 * 1024 * 1024,
      }, (err, stdout, stderr) => {
        if (err) {
          const detail = `${stderr || ''}\n${stdout || ''}\n${err.message || ''}`.trim();
          reject(Object.assign(new Error(detail.slice(0, 400)), { code: err.code, stdout, stderr }));
        } else {
          resolve({ stdout: stdout || '', stderr: stderr || '' });
        }
      });
    } catch (err) {
      reject(err);
    }
  });
}

export async function showT3Thread(threadId, { cli = findT3Cli(), baseDir = t3BaseDir(), timeoutMs = 10_000, signal } = {}) {
  try {
    const { stdout } = await runT3(cli, ['thread', 'show', String(threadId), '--messages', '0', '--json'], { baseDir, timeoutMs, signal });
    const parsed = JSON.parse(stdout);
    if (!parsed?.thread?.threadId) return { ok: false, gone: false, error: 'unexpected t3 thread show output' };
    return { ok: true, thread: parsed.thread };
  } catch (err) {
    if (signal?.aborted) throw err;
    const msg = String(err.message || '');
    const gone = /no longer available|not found|unknown thread/i.test(msg);
    return { ok: false, gone, error: msg };
  }
}

export async function sendT3Thread(threadId, message, { cli = findT3Cli(), baseDir = t3BaseDir(), timeoutMs = 15_000, signal } = {}) {
  await runT3(cli, ['thread', 'send', String(threadId), String(message)], { baseDir, timeoutMs, signal });
}

export const isRetiredThread = t => Boolean(t && (t.archived || t.settled || t.snoozed));
export const isWaitingForHuman = t => Boolean(t && (t.waitingForInput || (Number(t.pendingRequestCount) || 0) > 0 || t.status === 'waiting'));
export const isBusyThread = t => Boolean(t && ['running', 'starting', 'preparing', 'queued'].includes(t.status));

export function readDaemonLock() {
  try { return JSON.parse(fs.readFileSync(t3DaemonLockFile(), 'utf8')); } catch { return null; }
}

export function daemonScriptMtime(daemonPath) {
  try { return Math.floor(fs.statSync(daemonPath).mtimeMs); } catch { return 0; }
}

export function ensureT3Daemon(daemonPath) {
  const lock = readDaemonLock();
  const wantedMtime = daemonScriptMtime(daemonPath);
  if (lock?.pid && processAlive(lock.pid) && sameScript(lock.script, daemonPath) && (!wantedMtime || lock.mtime === wantedMtime)) {
    return lock.pid;
  }
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const env = { ...process.env };
  // Never leak the spawning thread's session env into the shared background daemon.
  delete env.T3CODE_THREAD_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  const child = spawn(process.execPath, [daemonPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.unref();
  crumb(`t3-daemon: spawned pid ${child.pid} (${daemonPath})`);
  return child.pid;
}

export function stopT3Daemon() {
  const lock = readDaemonLock();
  if (lock?.pid && processAlive(lock.pid)) {
    try { process.kill(lock.pid, 'SIGTERM'); } catch {}
  }
  try { fs.rmSync(t3DaemonLockFile(), { force: true }); } catch {}
}
