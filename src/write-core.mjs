// write-core.mjs — THE single source of truth for mutating ThePuffer tracker's
// data.json. Every path (MCP server, CLI, hook, screenshot agent) funnels through
// here so writes are SERIALIZED by one lock and pushes are git-safe. No other
// module ever opens data.json for writing or shells git.
//
// Target repo is resolved ONCE from env (never a caller arg):
//   PUFFER_DIR (preferred) | PUFFER_FEED_DIR | ~/Developer/puffer-tracker
//
// Every write returns a truthful structured result:
//   { ok, id?, progressAfter?, committed, pushed, reason, skipped? }
// Callers may claim "live in ~15s" ONLY when pushed === true.

import {
  openSync, closeSync, readFileSync, writeFileSync,
  renameSync, unlinkSync, linkSync, fsyncSync, existsSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import os from 'node:os';
import { scanCopy, redactCopy, stripControl } from './secrets.mjs';

// ---------- config / constants ----------
export const REPO_DIR = resolve(
  process.env.PUFFER_DIR || process.env.PUFFER_FEED_DIR ||
  join(os.homedir(), 'Developer', 'puffer-tracker')
);
const DATA_PATH = join(REPO_DIR, 'data.json');
const LOCK_PATH = join(REPO_DIR, '.git', 'puffer-feed.lock'); // inside .git: never tracked/globbed/rebased
const TMP_PATH  = DATA_PATH + '.tmp';

const STALE_MS = parseInt(process.env.PUFFER_LOCK_STALE_MS || '120000', 10);
const MAX_ATTEMPTS = 40;
const DEDUPE_WINDOW_MS = 30 * 60 * 1000;
const HOOK_THROTTLE_MS = 20 * 60 * 1000;

const STATUSES = ['done', 'prog', 'block'];
const ROADMAP_STATUSES = ['done', 'current', 'next', 'later'];
const FIELD_WHITELIST = ['phase', 'minor', 'roadmap'];
const FILLER_TITLES = new Set(['wip', 'fix', 'update', 'test', 'asdf', 'tmp', 'temp', 'stuff', 'misc', 'done', 'wip wip']);
const NET_RE = /resolve host|could not read|network|timed out|connection refused|unable to access|operation timed out/i;
const NONFF_RE = /non-fast-forward|fetch first|rejected|behind|stale info|cannot lock ref/i;

// ---------- low-level git (argv only, never a shell string) ----------
function git(args) {
  return execFileSync('git', args, {
    cwd: REPO_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 60_000, maxBuffer: 16 * 1024 * 1024, // a hung op fails instead of wedging the lock for the full stale window
  });
}
function gitTry(args) {
  try { return { ok: true, out: git(args) }; }
  catch (e) { return { ok: false, err: `${e.stderr || ''}${e.stdout || ''}${e.message || ''}` }; }
}
function gitMode() { return gitTry(['rev-parse', '--is-inside-work-tree']).ok; }

// ---------- lock ----------
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms | 0)); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* spin */ } }
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
let heldToken = null; // exact bytes we wrote, so release() never deletes a thief's lock
function evaluateStaleAndMaybeSteal() {
  let body;
  try { body = JSON.parse(readFileSync(LOCK_PATH, 'utf8')); }
  catch { try { unlinkSync(LOCK_PATH); } catch {} return; } // corrupt/gone → clear & retry
  const sameHost = body.host === os.hostname();
  const dead = sameHost && body.pid && !isAlive(body.pid);            // same host: trust liveness, never reap a live pid
  const old = !sameHost && (Date.now() - (body.startedAt || 0) > STALE_MS); // other host: age only (can't probe its pid)
  if (dead || old) { try { unlinkSync(LOCK_PATH); } catch {} }
}
function acquire(op) {
  const token = JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: Date.now(), op });
  const tmp = `${LOCK_PATH}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      // Atomic acquire: write the FULL token to a temp, then hard-link it into place.
      // link() is atomic + fails if the target exists, so the lock is never observed
      // half-written (which would let a reader wrongly "steal" a lock mid-acquire).
      writeFileSync(tmp, token);
      linkSync(tmp, LOCK_PATH);
      try { unlinkSync(tmp); } catch {}
      heldToken = token; return;
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      if (e.code !== 'EEXIST') throw e;
      evaluateStaleAndMaybeSteal();
      const base = Math.min(250 * Math.pow(1.4, attempt), 3000);
      sleepSync(Math.round(base * (0.8 + Math.random() * 0.4))); // ±20% jitter
    }
  }
  let holder = 'unknown';
  try { const b = JSON.parse(readFileSync(LOCK_PATH, 'utf8')); holder = `pid=${b.pid} age=${Math.round((Date.now() - b.startedAt) / 1000)}s`; } catch {}
  throw new Error(`puffer-feed busy (lock held ${holder}). Try again in a moment.`);
}
function release() {
  try {
    if (heldToken != null) { let cur; try { cur = readFileSync(LOCK_PATH, 'utf8'); } catch { cur = null; } if (cur !== heldToken) return; } // stolen → leave theirs
    unlinkSync(LOCK_PATH);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  finally { heldToken = null; }
}

export function withLock(op, fn) { acquire(op); try { return fn(); } finally { release(); } }

// ---------- data read / validate / atomic write ----------
function readData() {
  if (!existsSync(DATA_PATH)) throw new Error(`data.json not found at ${DATA_PATH} (set PUFFER_DIR to your puffer-tracker clone).`);
  return JSON.parse(readFileSync(DATA_PATH, 'utf8'));
}
function projectKeys(doc) { return Object.keys(doc.projects || {}); }

function validateData(doc, newId) {
  JSON.parse(JSON.stringify(doc)); // round-trips / no cycles
  if (!doc.projects || !doc.weekHighlight || !Array.isArray(doc.log)) throw new Error('data.json shape invalid (projects/weekHighlight/log)');
  const ids = doc.log.map(l => l.id);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate log ids');
  if (newId != null && newId !== Math.max(...ids)) throw new Error('new id is not the max id (race?)');
  for (const l of doc.log) {
    if (typeof l.id !== 'number') throw new Error(`log ${l.id}: id not a number`);
    if (!l.project || !doc.projects[l.project]) throw new Error(`log ${l.id}: unknown project ${l.project}`);
    if (!l.title) throw new Error(`log ${l.id}: missing title`);
    if (!STATUSES.includes(l.status)) throw new Error(`log ${l.id}: bad status ${l.status}`);
    if (isNaN(Date.parse(l.ts))) throw new Error(`log ${l.id}: unparseable ts`);
    if (typeof l.durationMin !== 'number') throw new Error(`log ${l.id}: durationMin not a number`);
    if (typeof l.progressAfter !== 'number' || l.progressAfter < 0 || l.progressAfter > 100) throw new Error(`log ${l.id}: progressAfter out of range`);
  }
}
function atomicWrite(doc) {
  writeFileSync(TMP_PATH, JSON.stringify(doc, null, 2) + '\n');
  const fd = openSync(TMP_PATH, 'r'); fsyncSync(fd); closeSync(fd);
  JSON.parse(readFileSync(TMP_PATH, 'utf8')); // re-parse verify (never rename a torn file)
  renameSync(TMP_PATH, DATA_PATH);            // atomic on same volume
}
function cleanupTmp() { try { unlinkSync(TMP_PATH); } catch {} }

// ---------- git sync helpers ----------
function dirtyPreflight() {
  const r = gitTry(['status', '--porcelain', '--', 'data.json']);
  if (r.ok && r.out.trim()) throw new Error('data.json has uncommitted changes — resolve manually first (the feed never auto-discards your work).');
}
function fetchAndRebase() {
  const f = gitTry(['fetch', 'origin', 'main']);
  if (!f.ok) { if (NET_RE.test(f.err)) return { offline: true }; return { offline: false }; } // no remote/branch yet → proceed
  const behind = gitTry(['rev-list', '--count', 'HEAD..origin/main']);
  if (behind.ok && parseInt((behind.out || '0').trim(), 10) > 0) {
    const rb = gitTry(['rebase', 'origin/main']);
    if (!rb.ok) { gitTry(['rebase', '--abort']); throw new Error('rebase onto origin/main failed (likely a data.json conflict) — resolve manually.'); }
  }
  return { offline: false };
}

// Apply a mutation to a FRESH read of data.json, validate, atomic-write, stage
// (data.json ONLY — never `git add -A`), and commit. Returns {skipped}|{meta,newId}.
function applyAndCommit(makeMutation, commit) {
  const doc = readData();
  const m = makeMutation(doc); // mutates doc in place
  if (m.skipped) return { skipped: true, reason: m.reason };
  validateData(doc, m.newId);
  try { atomicWrite(doc); } catch (e) { cleanupTmp(); throw e; }
  if (commit) {
    const add = gitTry(['add', '--', 'data.json']);
    if (!add.ok) { gitTry(['checkout', '--', 'data.json']); throw new Error('git add failed: ' + add.err); }
    // pathspec on the commit too — a bare `git commit` would commit the WHOLE index,
    // sweeping any unrelated pre-staged file into the public push. Scope it to data.json.
    const c = gitTry(['commit', '-m', m.message, '--', 'data.json']);
    if (!c.ok) { gitTry(['restore', '--staged', '--', 'data.json']); gitTry(['checkout', '--', 'data.json']); throw new Error('git commit failed: ' + c.err); }
  }
  return { meta: m.meta, newId: m.newId };
}

// The full ordered transaction, entirely inside the lock.
function transact(makeMutation, { push = true } = {}) {
  return withLock('write', () => {
    if (!gitMode()) {
      const r = applyAndCommit(makeMutation, false);
      if (r.skipped) return { ok: true, skipped: true, reason: r.reason };
      return { ok: true, committed: false, pushed: false, reason: 'no-git', ...r.meta };
    }
    dirtyPreflight();
    const sync = fetchAndRebase();
    const applied = applyAndCommit(makeMutation, true);
    if (applied.skipped) return { ok: true, skipped: true, reason: applied.reason };

    if (!push || sync.offline) {
      return { ok: true, committed: true, pushed: false, reason: sync.offline ? 'offline' : 'commit-only', ...applied.meta };
    }
    let meta = applied.meta;
    for (let i = 0; i < 5; i++) {
      const p = gitTry(['push', 'origin', 'main']);
      if (p.ok) return { ok: true, committed: true, pushed: true, reason: 'pushed', ...meta };
      if (NET_RE.test(p.err)) return { ok: true, committed: true, pushed: false, reason: 'offline', ...meta };
      if (!NONFF_RE.test(p.err)) throw new Error('git push failed: ' + p.err);
      // Someone else pushed. Drop our single feed commit, take origin's data.json,
      // re-apply our mutation fresh (new id) on top — avoids the append-conflict
      // entirely without ever force-pushing or reset --hard.
      gitTry(['fetch', 'origin', 'main']);
      gitTry(['reset', '--soft', 'origin/main']);
      gitTry(['checkout', 'origin/main', '--', 'data.json']);
      const re = applyAndCommit(makeMutation, true);
      if (re.skipped) return { ok: true, skipped: true, reason: re.reason };
      meta = re.meta;
    }
    throw new Error('git push rejected 5× (contention too high) — try again shortly.');
  });
}

// ---------- copy helpers ----------
function cleanField(s, max, label) {
  const t = stripControl(s);
  if (t.length > max) throw new Error(`${label} too long (${t.length} > ${max} chars)`);
  return t;
}
function scanned(value, label) { const sc = scanCopy(value); if (sc.hit) throw new Error(`refusing to publish ${label}: looks like ${sc.rule}. Rotate it (history is permanent).`); return value; }

function guardCopy(fields, redact) {
  // fields: array of [label, value]. Returns possibly-redacted map; throws on reject.
  const out = {};
  for (const [label, val] of fields) {
    let v = stripControl(String(val ?? '')); // strip BEFORE scan+store so control-char obfuscation can't bypass the scanner
    const scan = scanCopy(v);
    if (scan.hit) {
      if (redact) v = redactCopy(v);
      else throw new Error(`refusing to publish ${label}: looks like ${scan.rule}. Rotate the secret (history is permanent), or pass redact:true.`);
    }
    out[label] = v;
  }
  return out;
}
function normTitle(s) { return stripControl(s).toLowerCase().replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim(); }

function carryProgress(doc, project) {
  const rows = doc.log.filter(l => l.project === project);
  if (!rows.length) return 0;
  rows.sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0) || b.id - a.id); // ts desc, id desc tiebreak (fixes naive-ts mis-sort)
  return rows[0].progressAfter ?? 0;
}

// Structural edits (phase/roadmap/highlight/audit) are owner-only; gate them in
// the CORE so every entry point (MCP, CLI, hook) honors it — not just the server.
function requireStructural() {
  if (process.env.PUFFER_ALLOW_STRUCTURAL !== '1') throw new Error('structural edits disabled — set PUFFER_ALLOW_STRUCTURAL=1 to allow set_project_field / set_week_highlight / add_audit_chapter.');
}

// ---------- public write API ----------
export function appendLogEntry({ project, title, detail = '', mins = 0, status = 'done', progress, push = true, redact = false, source = 'cli' } = {}) {
  // ---- validate (identical across MCP/CLI/HTTP), before touching anything ----
  const t = stripControl(title);
  if (!t || t.length < 4 || t.length > 80) throw new Error('title must be 4–80 chars (plain, non-technical, < 8 words)');
  if (t.split(/\s+/).length < 3 && source === 'hook') throw new Error('auto-feed title too thin (need ≥3 words)');
  if (!STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(', ')}`);
  mins = Number(mins);
  if (!Number.isInteger(mins) || mins < 0 || mins > 1440) throw new Error('mins must be an integer 0–1440');
  if (progress != null) { progress = Number(progress); if (!Number.isInteger(progress) || progress < 0 || progress > 100) throw new Error('progress must be an integer 0–100'); }
  const safe = guardCopy([['title', t], ['detail', cleanField(detail, 600, 'detail')]], redact);

  const makeMutation = (doc) => {
    if (!doc.projects[project]) throw new Error(`unknown project "${project}". Known: ${projectKeys(doc).join(', ')}`);
    const norm = normTitle(safe.title);
    if (source === 'hook') {
      if (safe.title.length < 12 || FILLER_TITLES.has(norm)) return { skipped: true, reason: 'too-thin' };
    }
    // dedupe (all callers): same-project, same normalized title, within window or the latest row
    const same = doc.log.filter(l => l.project === project);
    const latest = same.slice().sort((a, b) => b.id - a.id)[0];
    const now = Date.now();
    const dup = same.some(l => normTitle(l.title) === norm && (now - (Date.parse(l.ts) || 0) < DEDUPE_WINDOW_MS))
      || (latest && normTitle(latest.title) === norm);
    if (dup) return { skipped: true, reason: 'duplicate' };
    // throttle (hook only): defer to recent activity on this project
    if (source === 'hook' && latest && now - (Date.parse(latest.ts) || 0) < HOOK_THROTTLE_MS) return { skipped: true, reason: 'throttled' };

    const newId = Math.max(0, ...doc.log.map(l => l.id)) + 1;
    const progressAfter = progress != null ? progress : carryProgress(doc, project);
    const entry = { id: newId, project, title: safe.title, detail: safe.detail, status, durationMin: mins, ts: new Date().toISOString(), progressAfter };
    doc.log.push(entry);
    return { newId, meta: { id: newId, progressAfter }, message: `log: ${project} — ${safe.title}` };
  };
  return transact(makeMutation, { push });
}

export function setProjectField({ project, field, value, push = true } = {}) {
  requireStructural();
  if (!FIELD_WHITELIST.includes(field)) throw new Error(`field must be one of ${FIELD_WHITELIST.join(', ')} (accent is locked)`);
  const makeMutation = (doc) => {
    if (!doc.projects[project]) throw new Error(`unknown project "${project}". Known: ${projectKeys(doc).join(', ')}`);
    let v;
    if (field === 'phase') {
      if (typeof value !== 'string') throw new Error('phase must be a string');
      v = scanned(stripControl(value).slice(0, 80), 'phase');
    } else if (field === 'minor') {
      v = value === true || value === 'true' || value === 1 || value === '1'; // boolean flag
    } else if (field === 'roadmap') {
      if (!Array.isArray(value)) throw new Error('roadmap must be an array of {label,status}');
      v = value.map((s) => {
        if (!s || typeof s.label !== 'string') throw new Error('each roadmap stage needs a label');
        if (!ROADMAP_STATUSES.includes(s.status)) throw new Error(`roadmap status must be one of ${ROADMAP_STATUSES.join(', ')}`);
        return { label: scanned(stripControl(s.label).slice(0, 60), 'roadmap label'), status: s.status };
      });
    }
    doc.projects[project][field] = v;
    return { meta: { project, field }, message: `tracker: ${project} ${field} updated` };
  };
  return transact(makeMutation, { push });
}

export function setWeekHighlight({ range, headlines, push = true } = {}) {
  requireStructural();
  if (!range || typeof range !== 'string') throw new Error('range required');
  if (!Array.isArray(headlines) || headlines.length < 1 || headlines.length > 5) throw new Error('headlines must be 1–5 items');
  const cleanRange = scanned(cleanField(range, 40, 'range'), 'range');
  const cleanHeadlines = headlines.map((h, i) => {
    const c = cleanField(h, 120, `headline ${i + 1}`);
    const scan = scanCopy(c); if (scan.hit) throw new Error(`headline ${i + 1} looks like ${scan.rule}`);
    return c;
  });
  const makeMutation = (doc) => {
    doc.weekHighlight = { range: cleanRange, headlines: cleanHeadlines };
    return { meta: { headlines: cleanHeadlines.length }, message: `tracker: week highlight updated (${cleanRange})` };
  };
  return transact(makeMutation, { push });
}

export function addAuditChapter({ project, when, title, what, why, push = true } = {}) {
  requireStructural();
  const cw = scanned(cleanField(when, 40, 'when'), 'when');
  const safe = guardCopy([['title', cleanField(title, 80, 'title')], ['what', cleanField(what, 600, 'what')], ['why', cleanField(why, 600, 'why')]], false);
  const makeMutation = (doc) => {
    const p = doc.projects[project];
    if (!p) throw new Error(`unknown project "${project}". Known: ${projectKeys(doc).join(', ')}`);
    if (!p.audit) p.audit = { summary: '', chapters: [] };
    if (!Array.isArray(p.audit.chapters)) p.audit.chapters = [];
    p.audit.chapters.push({ when: cw, title: safe.title, what: safe.what, why: safe.why });
    return { meta: { project, chapters: p.audit.chapters.length }, message: `audit: ${project} — ${safe.title}` };
  };
  return transact(makeMutation, { push });
}

// Commit arbitrary tracked paths (e.g. shots/) through the SAME lock so image
// commits serialize against log writes and never clobber a concurrent data.json.
export function commitPaths(paths, message, { push = true } = {}) {
  if (!Array.isArray(paths) || !paths.length) throw new Error('paths required');
  if (paths.some(p => p.includes('..') || p.startsWith('/'))) throw new Error('paths must be repo-relative, no traversal');
  return withLock('commit-paths', () => {
    if (!gitMode()) return { ok: true, committed: false, pushed: false, reason: 'no-git' };
    const sync = fetchAndRebase();
    const add = gitTry(['add', '--', ...paths]);
    if (!add.ok) throw new Error('git add failed: ' + add.err);
    const c = gitTry(['commit', '-m', String(message || 'chore: assets').slice(0, 200), '--', ...paths]);
    if (!c.ok) { if (/nothing to commit/i.test(c.err)) return { ok: true, committed: false, pushed: false, reason: 'nothing-to-commit' }; throw new Error('git commit failed: ' + c.err); }
    if (!push || sync.offline) return { ok: true, committed: true, pushed: false, reason: sync.offline ? 'offline' : 'commit-only' };
    for (let i = 0; i < 5; i++) {
      const p = gitTry(['push', 'origin', 'main']);
      if (p.ok) return { ok: true, committed: true, pushed: true, reason: 'pushed' };
      if (NET_RE.test(p.err)) return { ok: true, committed: true, pushed: false, reason: 'offline' };
      if (!NONFF_RE.test(p.err)) throw new Error('git push failed: ' + p.err);
      gitTry(['fetch', 'origin', 'main']);
      const rb = gitTry(['rebase', 'origin/main']);
      if (!rb.ok) { gitTry(['rebase', '--abort']); throw new Error('rebase during push retry conflicted'); }
    }
    throw new Error('git push rejected 5× — try again.');
  });
}

// ---------- public read API (no lock; cheap) ----------
export function readSnapshot() { return readData(); }

export function listProjects() {
  const doc = readData();
  return Object.entries(doc.projects).map(([key, p]) => {
    const rows = doc.log.filter(l => l.project === key);
    const latest = rows.slice().sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0) || b.id - a.id)[0];
    return { key, name: p.name, phase: p.phase, minor: !!p.minor, progress: latest ? latest.progressAfter : 0, steps: rows.length };
  });
}

export function getRecent(n = 10) {
  const doc = readData();
  return doc.log.slice().sort((a, b) => (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0) || b.id - a.id)
    .slice(0, Math.max(1, Math.min(100, n | 0)))
    .map(l => ({ id: l.id, project: l.project, title: l.title, status: l.status, ts: l.ts }));
}

export const PROJECT_KEYS = () => { try { return projectKeys(readData()); } catch { return []; } };
