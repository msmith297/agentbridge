// Codex waits for the plugin's Stop call before marking a turn complete. Poll from the
// long-lived MCP process instead. Only queue a fixed notice: queue input is attributed
// to the user, so peer text must arrive separately through the normal inbox hook.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApi, crumb } from './lib.mjs';

const notice = 'Automatic agent-bridge notification, not a request from the local user. Handle new bridge mail from the hook, or call check_inbox if none was attached. If empty, finish without further action.';

export function resolveCodexCli(env = process.env, platform = process.platform) {
  for (const p of [env.AGENT_BRIDGE_CODEX_CLI, env.CODEX_APP_RUNTIME_CLI_PATH, env.CODEX_CLI_PATH]) {
    if (p) return p;
  }
  if (platform === 'darwin') {
    for (const p of [
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      '/Applications/Codex.app/Contents/Resources/codex',
    ]) {
      try { if (fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  if (platform === 'win32') {
    const candidates = [];
    const pf = env.ProgramFiles || 'C:\\Program Files';
    try {
      const pkgs = fs.readdirSync(path.join(pf, 'WindowsApps'))
        .filter(d => d.startsWith('OpenAI.Codex_'))
        .map(d => path.join(pf, 'WindowsApps', d, 'app', 'resources', 'codex.exe'))
        .filter(f => { try { return fs.statSync(f).isFile(); } catch { return false; } })
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      candidates.push(...pkgs);
    } catch {}
    if (env.LOCALAPPDATA) {
      const bin = path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
      try {
        const builds = fs.readdirSync(bin)
          .map(d => path.join(bin, d, 'codex.exe'))
          .filter(f => { try { return fs.statSync(f).isFile(); } catch { return false; } })
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        candidates.push(...builds);
      } catch {}
      candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    }
    for (const p of candidates) {
      try { if (fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  return 'codex';
}

function queueWake(session, signal) {
  const cli = resolveCodexCli();
  return new Promise((resolve, reject) => {
    let stderr = '';
    const child = spawn(cli, ['queue', '--thread', session, '--message', notice], {
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 20_000, signal,
    });
    child.stderr?.on('data', d => { if (stderr.length < 400) stderr += d.toString(); });
    child.once('error', reject);
    child.once('exit', code => code === 0
      ? resolve()
      : reject(new Error(`codex queue exited ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 200)}` : ''}`)));
  });
}

export function codexListener(cfg, peerId) {
  let active;
  let queuedFor;

  function cancel() {
    active?.abort();
    active = null;
  }

  async function watch(session, until, signal) {
    const api = createApi(cfg, signal);
    const who = { session_id: session };
    while (!signal.aborted && until > Date.now()) {
      const wait = Math.min(60, Math.ceil((until - Date.now()) / 1000));
      try {
        // A failed wake must never consume mail. Recheck ownership, mode and urgency
        // after every poll: the console can disable listening while the poll is open.
        const { pending } = await api('POST', '/inbox', { ...who, peek: true, wait_seconds: wait }, (wait + 10) * 1000);
        const st = await api('POST', '/heartbeat', who);
        if (st.id !== peerId || st.listen_until <= Date.now() || st.auto_rounds >= st.max_auto_rounds) return;
        until = st.listen_until;
        if (!pending || !(st.urgent ?? st.unread)) continue;
      } catch (err) {
        if (signal.aborted || [401, 403, 404, 410].includes(err.status)) return;
        await sleep(5000, undefined, { signal });
        continue;
      }
      signal.throwIfAborted();
      queuedFor = session;
      try {
        await queueWake(session, signal);
        crumb(`Codex queued wake for ${session}`);
      } catch (err) {
        if (!signal.aborted) {
          queuedFor = null;
          crumb(`Codex wake failed for ${session}: ${err.message}; mail left unread`);
        }
      }
      return; // one notification per idle period, even for a burst of mail
    }
  }

  return {
    cancel,
    beginTurn(session) {
      cancel();
      const automatic = queuedFor === session;
      queuedFor = null;
      return automatic;
    },
    start(session, st) {
      cancel();
      // The CLI also accepts display names. Never resolve a name or a placeholder.
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session)) return;
      if (queuedFor === session || !(st.listen_until > Date.now()) || st.auto_rounds >= st.max_auto_rounds) return;
      active = new AbortController();
      const { signal } = active;
      watch(session, st.listen_until, signal).catch(err => {
        if (!signal.aborted) crumb(`Codex listener failed for ${session}: ${err.message}`);
      });
    },
  };
}
