#!/usr/bin/env node
// Opt-in Claude Code Stop hook. No-op unless PUFFER_AUTOFEED=1.
// Even when enabled it NEVER fires per-turn — only when the session explicitly
// staged a step via a sentinel, so logging stays an intentional act:
//   - a .puffer-pending JSON file in the tracker repo:
//       {"project":"bloghead","title":"...","detail":"...","status":"done"}
//   - or env PUFFER_LOG="project|title|detail"
// The core then applies stricter dedupe + throttle (source:'hook'). Malformed or
// absent sentinel => silent exit 0. A throttled/duplicate entry is a soft success.

import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { appendLogEntry, REPO_DIR } from '../src/write-core.mjs';

function quietExit(code = 0) { process.exit(code); }

if (process.env.PUFFER_AUTOFEED !== '1') quietExit(0);

let payload = null;
const pendingPath = join(REPO_DIR, '.puffer-pending');

try {
  if (existsSync(pendingPath)) {
    payload = JSON.parse(readFileSync(pendingPath, 'utf8'));
  } else if (process.env.PUFFER_LOG) {
    const [project, title, detail] = String(process.env.PUFFER_LOG).split('|');
    payload = { project, title, detail };
  }
} catch { quietExit(0); } // malformed sentinel → silent

if (!payload || !payload.project || !payload.title) quietExit(0);

try {
  const r = appendLogEntry({
    project: payload.project,
    title: payload.title,
    detail: payload.detail || '',
    status: payload.status || 'done',
    mins: payload.mins || 0,
    progress: payload.progress,
    source: 'hook',
  });
  // Clear the sentinel whether logged or soft-skipped, so it can't fire again.
  try { if (existsSync(pendingPath)) unlinkSync(pendingPath); } catch {}
  if (r.skipped) { console.error(`[puffer-autofeed] skipped (${r.reason})`); quietExit(0); }
  console.error(`[puffer-autofeed] logged #${r.id}${r.pushed ? ' (live ~15s)' : ' (not pushed: ' + r.reason + ')'}`);
} catch (e) {
  console.error('[puffer-autofeed] ' + e.message); // never block the session Stop
  quietExit(0);
}
