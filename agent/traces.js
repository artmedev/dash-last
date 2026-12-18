// Deletes what Claude Code keeps on disk for agent runs (transcripts, file history, todos...).
// No side effects on import, so it can be tested without starting the agent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Claude Code keeps per-project transcripts under a folder named after the working directory. */
export const projectDirFor = (home, cwd) => path.join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
export const claudeHome = () => path.join(os.homedir(), '.claude');

const rm = (target, log) => {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch (e) { log(`cannot delete ${target}: ${e.message}`); }
};
const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };

/** Paths Claude Code keeps for one session: transcript, file history, env, todos, shell snapshots. */
export function wipeSession(home, projectDir, sessionId, log = () => {}) {
  if (!sessionId || /[\\/]|\.\./.test(sessionId)) return;
  for (const t of [
    path.join(projectDir, `${sessionId}.jsonl`),
    path.join(projectDir, sessionId),
    path.join(home, 'file-history', sessionId),
    path.join(home, 'session-env', sessionId),
  ]) rm(t, log);
  // These folders are shared by all Claude sessions: match only a real (UUID-like) session id
  if (!/^[0-9a-f-]{16,}$/i.test(sessionId)) return;
  for (const dir of ['todos', 'shell-snapshots']) {
    for (const name of list(path.join(home, dir))) {
      if (name.includes(sessionId)) rm(path.join(home, dir, name), log);
    }
  }
}

/**
 * Start-up cleanup after a crash: deletes run files (`run-<id>.*`) of runs that are no longer active,
 * and the transcripts in the agent's Claude project folder that belong to no active run.
 * Returns what was removed (run ids and session ids), for the log.
 */
export function wipeStale(home, runsDir, activeRunIds, activeSessions, log = () => {}) {
  const runs = new Set(activeRunIds.map(Number));
  const keep = new Set(activeSessions.filter(Boolean));
  const removedRuns = new Set();
  for (const name of list(runsDir)) {
    const m = name.match(/^run-(\d+)\./);
    if (m && !runs.has(Number(m[1]))) {
      rm(path.join(runsDir, name), log);
      removedRuns.add(Number(m[1]));
    }
  }
  const projectDir = projectDirFor(home, runsDir);
  const removedSessions = new Set();
  for (const name of list(projectDir)) {
    const sessionId = name.replace(/\.jsonl$/, '');
    if (keep.has(sessionId)) continue;
    wipeSession(home, projectDir, sessionId, log);
    removedSessions.add(sessionId);
  }
  return { runs: [...removedRuns], sessions: [...removedSessions] };
}
