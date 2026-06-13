#!/usr/bin/env node
// puffer — one-line CLI over the locked write-core, for non-MCP callers
// (CI, cron, git hooks, shell). Truthful output: "live in ~15s" ONLY when pushed.
//
//   puffer log <project> <title> [--detail "..."] [--mins N] [--status done|prog|block] [--progress N] [--no-push] [--redact]
//   puffer recent [n]
//   puffer projects
//   puffer set-field <project> <phase|minor|roadmap> <value-as-json-or-string>
//   puffer week <range> <headline> [<headline> ...]
//   puffer audit <project> <when> <title> <what> <why>

import { appendLogEntry, getRecent, listProjects, setProjectField, setWeekHighlight, addAuditChapter, REPO_DIR } from '../src/write-core.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];

function flag(name) { const i = argv.indexOf(name); if (i < 0) return undefined; const v = argv[i + 1]; return (v == null || v.startsWith('--')) ? undefined : v; } // a following --flag means value omitted
function has(name) { return argv.includes(name); }
function positional() { // args that aren't flags or flag-values
  const out = []; const valueFlags = new Set(['--detail', '--mins', '--status', '--progress']);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { if (valueFlags.has(a)) i++; continue; }
    if (i > 0 && valueFlags.has(argv[i - 1])) continue;
    out.push(a);
  }
  return out;
}

function reportWrite(r, noun = 'logged') {
  if (r.skipped) { console.log(`• skipped (${r.reason}) — nothing ${noun}.`); process.exit(0); }
  const idPart = r.id != null ? ` #${r.id}` : '';
  const prog = r.progressAfter != null ? ` (${r.progressAfter}%)` : '';
  if (r.pushed) console.log(`✓ ${noun}${idPart}${prog} — live in ~15s.`);
  else console.log(`✓ ${noun}${idPart}${prog} — committed but NOT yet live (${r.reason}).`);
}

function fail(msg) { console.error('✗ ' + msg); process.exit(1); }

try {
  if (cmd === 'log') {
    const pos = positional();
    const project = pos[0], title = pos[1];
    if (!project || !title) fail('usage: puffer log <project> "<title>" [--detail .. --mins N --status done|prog|block --progress N --no-push --redact]');
    const r = appendLogEntry({
      project, title,
      detail: flag('--detail') || '',
      mins: flag('--mins') != null ? parseInt(flag('--mins'), 10) : 0,
      status: flag('--status') || 'done',
      progress: flag('--progress') != null ? parseInt(flag('--progress'), 10) : undefined,
      push: !has('--no-push'),
      redact: has('--redact'),
      source: 'cli',
    });
    reportWrite(r);
  } else if (cmd === 'recent') {
    const n = parseInt(argv[1] || '10', 10);
    for (const e of getRecent(n)) console.log(`#${e.id}  ${e.project.padEnd(14)} [${e.status}]  ${e.title}`);
  } else if (cmd === 'projects') {
    for (const p of listProjects()) console.log(`${p.key.padEnd(16)} ${String(p.progress).padStart(3)}%  ${p.steps} steps  — ${p.phase}`);
  } else if (cmd === 'set-field') {
    const [, project, field, ...rest] = argv;
    if (!project || !field) fail('usage: puffer set-field <project> <phase|minor|roadmap> <value>');
    let value = rest.join(' ');
    if (field === 'roadmap') { try { value = JSON.parse(value); } catch { fail('roadmap value must be JSON array of {label,status}'); } }
    reportWrite(setProjectField({ project, field, value }), 'updated');
  } else if (cmd === 'week') {
    const [, range, ...headlines] = argv;
    if (!range || !headlines.length) fail('usage: puffer week "<range>" "<headline>" [more...]');
    reportWrite(setWeekHighlight({ range, headlines }), 'updated');
  } else if (cmd === 'audit') {
    const [, project, when, title, what, why] = argv;
    if (!project || !when || !title || !what || !why) fail('usage: puffer audit <project> "<when>" "<title>" "<what>" "<why>"');
    reportWrite(addAuditChapter({ project, when, title, what, why }), 'added chapter');
  } else {
    console.log(`puffer — feed ThePuffer build tracker (target: ${REPO_DIR})

  puffer log <project> "<title>" [--detail "..."] [--mins N] [--status done|prog|block] [--progress N] [--no-push] [--redact]
  puffer recent [n]
  puffer projects
  puffer set-field <project> <phase|minor|roadmap> <value>
  puffer week "<range>" "<headline>" [more...]
  puffer audit <project> "<when>" "<title>" "<what>" "<why>"`);
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  fail(e.message);
}
