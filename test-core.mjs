#!/usr/bin/env node
// Concurrency regression test — reproduces today's clobber: N parallel writers.
// Clones the target tracker to a throwaway dir with a LOCAL bare "remote" so
// pushes never touch GitHub. Asserts every entry lands, ids are unique, the file
// stays valid JSON, the right number of commits exist, all are pushed, and no
// lock leaks. Run: `npm test` (or `node test-core.mjs`).

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dir, 'bin', 'puffer.mjs');
const SRC = process.env.PUFFER_DIR || join(homedir(), 'Developer', 'puffer-tracker');
const N = 8;
const RUN = 'T' + Date.now().toString(36);

const sh = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let pass = 0, failN = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { failN++; console.log('  ✗ ' + m); } };

const base = mkdtempSync(join(tmpdir(), 'puffer-test-'));
const bare = join(base, 'origin.git');
const work = join(base, 'work');
try {
  console.log(`Setting up throwaway clone of ${SRC} ...`);
  execFileSync('git', ['clone', '--bare', '--quiet', SRC, bare], { stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['clone', '--quiet', bare, work], { stdio: ['ignore', 'pipe', 'pipe'] });
  sh(['config', 'user.email', 'test@puffer.local'], work);
  sh(['config', 'user.name', 'puffer-test'], work);
  sh(['symbolic-ref', 'HEAD', 'refs/heads/main'], work);
  try { sh(['checkout', 'main'], work); } catch {}

  const doc0 = JSON.parse(readFileSync(join(work, 'data.json'), 'utf8'));
  const project = Object.keys(doc0.projects)[0];
  const baseCommits = parseInt(sh(['rev-list', '--count', 'HEAD'], work).trim(), 10);
  const baseLog = doc0.log.length;

  console.log(`Firing ${N} parallel writers (project=${project}) ...`);
  const env = { ...process.env, PUFFER_DIR: work };
  const runs = Array.from({ length: N }, (_, i) => new Promise((res) => {
    const p = spawn('node', [CLI, 'log', project, `${RUN} parallel writer number ${i}`, '--mins', '1'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', (code) => res({ i, code, out: out.trim(), err: err.trim() }));
  }));
  const results = await Promise.all(runs);
  const exited0 = results.filter(r => r.code === 0).length;
  ok(exited0 === N, `all ${N} writers exited 0 (got ${exited0})`);
  results.filter(r => r.code !== 0).forEach(r => console.log(`    writer ${r.i}: ${r.err || r.out}`));

  // pull bare's truth into a fresh read
  sh(['fetch', 'origin', 'main'], work);
  sh(['reset', '--hard', 'origin/main'], work);
  const doc1 = JSON.parse(readFileSync(join(work, 'data.json'), 'utf8'));

  const mine = doc1.log.filter(l => typeof l.title === 'string' && l.title.startsWith(RUN));
  ok(mine.length === N, `all ${N} entries present in pushed data.json (got ${mine.length})`);
  const ids = doc1.log.map(l => l.id);
  ok(new Set(ids).size === ids.length, 'all log ids unique');
  ok(doc1.log.length === baseLog + N, `log grew by exactly ${N} (${baseLog} → ${doc1.log.length})`);

  const commits = parseInt(sh(['rev-list', '--count', 'HEAD'], work).trim(), 10);
  ok(commits === baseCommits + N, `exactly ${N} new commits on the remote (${baseCommits} → ${commits})`);

  ok(!existsSync(join(work, '.git', 'puffer-feed.lock')), 'no leftover lock file');

  // every pushed commit touches data.json ONLY (no stray -A sweeps)
  const lastN = sh(['log', `-${N}`, '--name-only', '--pretty=format:'], work).split('\n').map(s => s.trim()).filter(Boolean);
  ok(lastN.every(f => f === 'data.json'), 'every feed commit changed data.json ONLY');

  // --- leak regression: a pre-staged unrelated file must NOT be swept into the feed commit/push ---
  const gitOk = (args) => { try { execFileSync('git', args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] }); return true; } catch { return false; } };
  writeFileSync(join(work, 'leak.env'), 'API_KEY=sk-THIS_SHOULD_NEVER_BE_PUSHED_0123456789');
  sh(['add', '--', 'leak.env'], work);
  const leak = await new Promise((res) => {
    const p = spawn('node', [CLI, 'log', project, `${RUN} leak guard check entry`, '--mins', '1'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', d => out += d); p.on('close', (code) => res({ code, out: out.trim() }));
  });
  ok(leak.code === 0, 'log still succeeds with an unrelated file staged');
  const leakFiles = sh(['show', '--name-only', '--pretty=format:', 'HEAD'], work).split('\n').map(s => s.trim()).filter(Boolean);
  ok(leakFiles.length === 1 && leakFiles[0] === 'data.json', `feed commit is data.json ONLY (got: ${leakFiles.join(',') || 'none'})`);
  ok(!gitOk(['cat-file', '-e', 'HEAD:leak.env']), 'pre-staged leak.env was NOT committed/pushed');
  ok(sh(['status', '--porcelain', '--', 'leak.env'], work).trim().length > 0, 'leak.env left staged, untouched (not lost)');

  console.log(`\n${failN ? '✗ FAIL' : '✓ PASS'} — ${pass} ok, ${failN} failed`);
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
process.exit(failN ? 1 : 0);
