#!/usr/bin/env node
// Persistent background daemon for T3 Code threads on agent-bridge.
//
// T3 Code tears down provider MCP servers when threads go idle (e.g. Codex runs with
// thread_unload_delay_secs=0 and closes mcp.mjs after 2 minutes idle), and Antigravity/Claude/
// OpenCode in T3 Code don't share standalone apps' wake mechanisms. This single lightweight
// process keeps active T3 threads online & listening on the hub and wakes them cleanly via
// `t3 thread send` (guarding against pending human questions and retiring archived/settled/
// snoozed threads automatically).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HOME, loadConfig, localAdminToken, createApi, processAlive } from './lib.mjs';
import {
  T3_WAKE_NOTICE, t3ThreadsDir, t3ThreadFile, t3WokeFile, t3DaemonLockFile, t3DaemonLogFile,
  readT3ThreadRecord, writeT3ThreadRecord, removeT3ThreadRecord, markT3Woke, t3ServerAlive, showT3Thread, sendT3Thread,
  isRetiredThread, isWaitingForHuman, isBusyThread, readDaemonLock, daemonScriptMtime, sameScript,
} from './t3.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const MTIME = daemonScriptMtime(SCRIPT);
const TOKEN = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
const POLL_WAIT_S = Math.max(1, Math.min(60, Number(process.env.AGENT_BRIDGE_T3_WAIT_SECONDS || 25)));
const BUSY_DELAY_MS = Math.max(200, Number(process.env.AGENT_BRIDGE_T3_POLL_MS || 10_000));
const WAKE_COOLDOWN_MS = Math.max(250, Number(process.env.AGENT_BRIDGE_T3_COOLDOWN_MS || 15_000));
const IDLE_EXIT_MS = Math.max(5000, Number(process.env.AGENT_BRIDGE_T3_IDLE_EXIT_MS || 60_000));
const IDLE_RETIRE_MS = Math.max(1000, Number(process.env.AGENT_BRIDGE_T3_IDLE_RETIRE_MS || 24 * 3_600_000));

function trace(scope, msg) {
  try {
    const file = t3DaemonLogFile();
    if (fs.statSync(file, { throwIfNoEntry: false })?.size > 256_000) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${String(scope).slice(0, 8)} ${process.pid} t3-daemon: ${msg}\n`);
  } catch { /* never break the daemon */ }
}

function ownsLock() {
  const lock = readDaemonLock();
  return lock?.token === TOKEN;
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

function claimLock() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const lockPath = t3DaemonLockFile();
  const payload = JSON.stringify({ pid: process.pid, token: TOKEN, script: SCRIPT, mtime: MTIME, started: Date.now() }) + '\n';
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, payload); } finally { fs.closeSync(fd); }
      return ownsLock();
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    // Lock exists: wait briefly if a concurrent starter just created it and hasn't flushed JSON yet.
    let prev = readDaemonLock();
    for (let r = 0; !prev && r < 3; r++) {
      sleepSync(50);
      prev = readDaemonLock();
    }
    if (prev?.pid && prev.pid !== process.pid && processAlive(prev.pid)) {
      if (sameScript(prev.script, SCRIPT) && prev.mtime === MTIME) {
        // Another identical daemon already holds the exclusive lock.
        return false;
      }
      // An older version of the daemon is running; replace it atomically and verify ownership.
      try { process.kill(prev.pid, 'SIGTERM'); } catch {}
      const tmp = `${lockPath}.tmp-${process.pid}-${attempt}`;
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, lockPath);
      return ownsLock();
    }
    // Stale or truncated lock: remove it and race fairly on O_EXCL on the next iteration.
    try { fs.rmSync(lockPath, { force: true }); } catch {}
  }
  return false;
}

function releaseLock() {
  if (ownsLock()) {
    try { fs.rmSync(t3DaemonLockFile(), { force: true }); } catch {}
  }
}

function getApi(signal) {
  const cfg = loadConfig();
  if (!cfg.paired) return null;
  if (!cfg.token && cfg.local) cfg.token = localAdminToken();
  return createApi(cfg, signal);
}

const watchers = new Map(); // threadId -> { ac, done }
let emptySince = null;
let shuttingDown = false;

function activityFor(thread) {
  if (isBusyThread(thread)) return { state: 'working', detail: 'working in T3 Code' };
  if (isWaitingForHuman(thread)) return { state: 'idle', detail: 'waiting for user input' };
  return { state: 'idle', detail: 'finished its turn' };
}

async function unregisterQuiet(api, peerId) {
  if (!api || !peerId) return;
  await api('POST', '/unregister', { id: peerId }, 3000).catch(() => {});
}

async function watchThread(threadId, signal) {
  let rec = readT3ThreadRecord(threadId);
  if (!rec?.sessionId || !rec?.peerId) {
    removeT3ThreadRecord(threadId);
    return;
  }
  trace(threadId, `watching ${rec.sessionId} (peer ${rec.peerId.slice(0, 8)}, kind=${rec.kind || '?'})`);

  let lastSeenRunCount = null;
  let wokeFromRunCount = null;
  let wokeAt = 0;
  let missingPeerSince = 0;
  let consecutiveCliErrors = 0;
  let lastActivityKey = '';
  let lastActiveAt = Number(rec.lastActiveAt || rec.updatedAt || Date.now());

  const refreshRecord = () => {
    const latest = readT3ThreadRecord(threadId);
    if (latest?.peerId) {
      const latestAt = Math.max(Number(latest.lastActiveAt) || 0, Number(latest.updatedAt) || 0);
      if (latestAt > lastActiveAt) lastActiveAt = latestAt;
      rec = latest;
    }
    return latest;
  };

  while (!signal.aborted && !shuttingDown && ownsLock()) {
    if (!refreshRecord()) {
      trace(threadId, 'thread record removed; stopping watcher');
      return;
    }

    const api = getApi(signal);
    if (!api) {
      await sleep(5000, undefined, { signal }).catch(() => {});
      continue;
    }

    // 1. Check T3 server & thread lifecycle.
    if (!t3ServerAlive(rec.baseDir)) {
      trace(threadId, 'T3 Code server not running; unregistering and stopping');
      await unregisterQuiet(api, rec.peerId);
      removeT3ThreadRecord(threadId);
      return;
    }

    const shown = await showT3Thread(threadId, { cli: rec.cli, baseDir: rec.baseDir, signal }).catch(err => {
      if (signal.aborted) return null;
      return { ok: false, gone: false, error: err.message };
    });
    if (!shown || signal.aborted) return;

    if (!shown.ok) {
      if (shown.gone) {
        trace(threadId, `thread gone (${shown.error}); unregistering`);
        await unregisterQuiet(api, rec.peerId);
        removeT3ThreadRecord(threadId);
        return;
      }
      consecutiveCliErrors++;
      if (consecutiveCliErrors === 1 || consecutiveCliErrors % 10 === 0) {
        trace(threadId, `t3 thread show error (${consecutiveCliErrors}): ${shown.error}`);
      }
      await sleep(5000, undefined, { signal }).catch(() => {});
      continue;
    }
    consecutiveCliErrors = 0;

    const thread = shown.thread;
    if (isRetiredThread(thread)) {
      trace(threadId, `thread retired (archived=${thread.archived} settled=${thread.settled} snoozed=${thread.snoozed}); unregistering`);
      await unregisterQuiet(api, rec.peerId);
      removeT3ThreadRecord(threadId);
      return;
    }

    // Detect turns so auto_rounds resets on human turns and idle retirement tracks real run activity.
    const curRuns = typeof thread.runCount === 'number' ? thread.runCount : null;
    if (curRuns !== null && lastSeenRunCount !== null && curRuns > lastSeenRunCount) {
      lastActiveAt = Date.now();
      rec = { ...rec, lastActiveAt };
      try { writeT3ThreadRecord(rec); } catch {}
      const fromOurWake = wokeFromRunCount !== null && curRuns === wokeFromRunCount + 1 && Date.now() - wokeAt < 180_000;
      if (!fromOurWake) {
        await api('POST', '/rounds', { session_id: rec.sessionId, reset: true }).catch(() => {});
        wokeFromRunCount = null;
        wokeAt = 0;
        trace(threadId, `detected new non-wake turn (runCount ${lastSeenRunCount} -> ${curRuns}); reset rounds`);
      }
    }
    if (curRuns !== null) lastSeenRunCount = curRuns;
    if (isBusyThread(thread) || isWaitingForHuman(thread)) lastActiveAt = Date.now();
    if (thread.updatedAt) {
      const parsed = Date.parse(thread.updatedAt);
      if (Number.isFinite(parsed) && parsed > lastActiveAt && parsed <= Date.now() + 60_000) lastActiveAt = parsed;
    }

    // 2. Heartbeat by peerId to maintain online presence + real T3 activity.
    const act = activityFor(thread);
    const actKey = `${act.state}:${act.detail}`;
    const hbBody = actKey !== lastActivityKey ? { id: rec.peerId, activity: act } : { id: rec.peerId };
    let st;
    try {
      st = await api('POST', '/heartbeat', hbBody);
      lastActivityKey = actKey;
      missingPeerSince = 0;
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 410) {
        trace(threadId, 'removed by operator (410); stopping watcher');
        removeT3ThreadRecord(threadId);
        return;
      }
      if (err.status === 404) {
        // A freshly started mcp.mjs may have taken over this session with a new peerId.
        refreshRecord();
        const recovered = await api('POST', '/heartbeat', { session_id: rec.sessionId }).catch(() => null);
        if (recovered?.id) {
          rec = { ...rec, peerId: recovered.id };
          try { fs.writeFileSync(t3ThreadFile(threadId), JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 }); } catch {}
          st = await api('POST', '/heartbeat', { id: rec.peerId, activity: act }).catch(() => null);
          if (st) { lastActivityKey = actKey; missingPeerSince = 0; }
        }
        if (!st) {
          missingPeerSince ||= Date.now();
          if (Date.now() - missingPeerSince > 60_000) {
            trace(threadId, 'peer gone from hub for >60s; removing stale record');
            removeT3ThreadRecord(threadId);
            return;
          }
          await sleep(3000, undefined, { signal }).catch(() => {});
          continue;
        }
      } else {
        trace(threadId, `heartbeat failed (${err.message}); retrying`);
        await sleep(5000, undefined, { signal }).catch(() => {});
        continue;
      }
    }

    const urgent = st.urgent ?? st.unread ?? 0;
    const unreadTotal = Math.max(Number(st.unread) || 0, Number(urgent) || 0);
    const busy = isBusyThread(thread);
    const waitingHuman = isWaitingForHuman(thread);

    // Retire threads that have had no new runs for ~24h and have nothing unread; their next turn brings them back.
    if (!busy && !waitingHuman && unreadTotal === 0 && Date.now() - lastActiveAt >= IDLE_RETIRE_MS) {
      trace(threadId, `thread idle for ${Math.round((Date.now() - lastActiveAt) / 60_000)}m with no new run and nothing unread; retiring`);
      await unregisterQuiet(api, rec.peerId);
      removeT3ThreadRecord(threadId);
      return;
    }

    const listening = (st.listen_until || 0) > Date.now();
    const underCap = (st.auto_rounds || 0) < (st.max_auto_rounds || 20);
    if (!listening || !underCap) {
      await sleep(POLL_WAIT_S * 1000, undefined, { signal }).catch(() => {});
      continue;
    }

    // 3. Decide whether to long-poll, wait out busy/human-input/cooldown, or wake.
    const waitingForWakeStart = wokeFromRunCount !== null && curRuns !== null && curRuns <= wokeFromRunCount && Date.now() - wokeAt < 30_000;
    const inWakeCooldown = wokeAt > 0 && Date.now() - wokeAt < WAKE_COOLDOWN_MS;

    if (busy || waitingHuman || (urgent > 0 && (waitingForWakeStart || inWakeCooldown))) {
      // Avoid tight-polling /inbox (or spawning `t3 thread show` too often) while busy or awaiting human input.
      await sleep(BUSY_DELAY_MS, undefined, { signal }).catch(() => {});
      continue;
    }

    let pending = urgent;
    let didPoll = false;
    if (!pending) {
      didPoll = true;
      // Session-addressed peek long-poll marks this peer as `waiting: true` on the hub/console
      // without consuming or leasing any messages.
      try {
        const res = await api('POST', '/inbox', { session_id: rec.sessionId, wait_seconds: POLL_WAIT_S, peek: true }, (POLL_WAIT_S + 15) * 1000);
        pending = res.pending || 0;
      } catch (err) {
        if (signal.aborted) return;
        if (err.status === 409 || err.status === 404) {
          // Peer went slightly stale or peerId rotated; next loop re-heartbeats / recovers.
          await sleep(1000, undefined, { signal }).catch(() => {});
          continue;
        }
        trace(threadId, `inbox poll failed (${err.message}); retrying`);
        await sleep(5000, undefined, { signal }).catch(() => {});
        continue;
      }
    }

    if (!pending || signal.aborted || !ownsLock()) continue;

    // 4. After waiting in a long-poll, re-verify live T3 state AND hub state right before waking
    //    (prevents answering a human question or waking after listening was turned off during the poll).
    let cur = thread;
    let freshSt = st;
    if (didPoll) {
      const fresh = await showT3Thread(threadId, { cli: rec.cli, baseDir: rec.baseDir, signal }).catch(() => null);
      if (!fresh?.ok) {
        if (fresh?.gone) {
          await unregisterQuiet(api, rec.peerId);
          removeT3ThreadRecord(threadId);
          return;
        }
        await sleep(BUSY_DELAY_MS, undefined, { signal }).catch(() => {});
        continue;
      }
      cur = fresh.thread;
      if (isRetiredThread(cur)) {
        trace(threadId, 'thread retired before wake; unregistering');
        await unregisterQuiet(api, rec.peerId);
        removeT3ThreadRecord(threadId);
        return;
      }
      if (isBusyThread(cur) || isWaitingForHuman(cur)) {
        trace(threadId, `deferring wake (status=${cur.status}, pendingRequestCount=${cur.pendingRequestCount || 0}, waitingForInput=${Boolean(cur.waitingForInput)})`);
        await sleep(BUSY_DELAY_MS, undefined, { signal }).catch(() => {});
        continue;
      }

      freshSt = await api('POST', '/heartbeat', { id: rec.peerId }).catch(() => null);
      if (!freshSt) continue;
    }
    const freshUrgent = freshSt.urgent ?? freshSt.unread ?? 0;
    if (!((freshSt.listen_until || 0) > Date.now()) || (freshSt.auto_rounds || 0) >= (freshSt.max_auto_rounds || 20) || freshUrgent <= 0) {
      continue;
    }

    // 5. Wake the T3 thread with a fixed notice (peer text stays unread until check_inbox/hooks).
    const preRunCount = typeof cur.runCount === 'number' ? cur.runCount : lastSeenRunCount;
    markT3Woke(threadId, preRunCount);
    try {
      await sendT3Thread(threadId, T3_WAKE_NOTICE, { cli: rec.cli, baseDir: rec.baseDir, signal });
      await api('POST', '/rounds', { session_id: rec.sessionId }).catch(() => {});
      wokeFromRunCount = preRunCount;
      wokeAt = Date.now();
      lastActiveAt = wokeAt;
      lastSeenRunCount = preRunCount;
      trace(threadId, `woke T3 thread (urgent=${freshUrgent}, runCount=${preRunCount ?? '?'})`);
    } catch (err) {
      try { fs.rmSync(t3WokeFile(threadId), { force: true }); } catch {}
      if (!signal.aborted) {
        trace(threadId, `wake failed (${err.message}); mail left unread`);
        await sleep(5000, undefined, { signal }).catch(() => {});
      }
    }
  }
}

function scanThreads() {
  if (shuttingDown || !ownsLock()) return;
  let files = [];
  try { files = fs.readdirSync(t3ThreadsDir()).filter(f => f.endsWith('.json')); } catch { files = []; }
  const activeIds = new Set(files.map(f => f.slice(0, -5)));

  for (const id of activeIds) {
    if (watchers.has(id)) continue;
    const ac = new AbortController();
    const done = watchThread(id, ac.signal)
      .catch(err => { if (!ac.signal.aborted) trace(id, `watcher error: ${err.message}`); })
      .finally(() => { watchers.delete(id); });
    watchers.set(id, { ac, done });
  }

  for (const [id, w] of watchers) {
    if (!activeIds.has(id)) {
      w.ac.abort();
      watchers.delete(id);
    }
  }

  if (watchers.size === 0) {
    emptySince ||= Date.now();
    if (Date.now() - emptySince >= IDLE_EXIT_MS) {
      trace('-', 'no active T3 threads; exiting cleanly');
      shutdown(0);
    }
  } else {
    emptySince = null;
  }
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const w of watchers.values()) w.ac.abort();
  await Promise.allSettled([...watchers.values()].map(w => w.done));
  releaseLock();
  process.exit(code);
}

if (!claimLock()) process.exit(0);
trace('-', `t3-daemon started (poll=${POLL_WAIT_S}s)`);

fs.mkdirSync(t3ThreadsDir(), { recursive: true, mode: 0o700 });
try { fs.watch(t3ThreadsDir(), () => scanThreads()); } catch { /* interval below covers it */ }
scanThreads();
setInterval(() => {
  if (!ownsLock()) {
    trace('-', 'lock replaced by newer daemon; exiting');
    shutdown(0);
    return;
  }
  scanThreads();
}, 5000).unref();

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
