#!/usr/bin/env node
// puffer-tracker MCP server (stdio). Thin adapters over the locked write-core.
// Add ONE entry to any MCP client's config and that client can feed the tracker.
//
// CRITICAL: the core captures all git output (stdio:'pipe'); nothing writes to
// this process's stdout except the MCP SDK's JSON-RPC, so the stream can't corrupt.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as core from './src/write-core.mjs';

const keys = core.PROJECT_KEYS();
const projectDesc = keys.length ? `Project key — one of: ${keys.join(', ')}` : 'Project key (an existing key in data.json)';
const allowStructural = process.env.PUFFER_ALLOW_STRUCTURAL === '1';

const server = new McpServer({ name: 'puffer-tracker', version: '1.0.0' });

function fmtWrite(r, noun = 'Logged') {
  if (r.skipped) return `Skipped (${r.reason}) — nothing was logged.`;
  const id = r.id != null ? ` #${r.id}` : '';
  const prog = r.progressAfter != null ? ` — now ${r.progressAfter}%` : '';
  return r.pushed
    ? `${noun}${id}${prog}. Live on the tracker in ~15s.`
    : `${noun}${id}${prog}. Committed locally but NOT yet live (${r.reason}).`;
}
const text = (s) => ({ content: [{ type: 'text', text: s }] });
const errText = (e) => ({ content: [{ type: 'text', text: '✗ ' + (e?.message || String(e)) }], isError: true });
const wrap = (fn) => async (args) => { try { return fn(args); } catch (e) { return errText(e); } };

// ---- writes ----
server.tool(
  'log_step',
  'Append ONE plain-language entry for a BIG completed step (a feature wired end-to-end, a phase finished, or a blocker hit). Title MUST be short (<8 words) and NON-technical — a business partner reads this, not engineers. Do NOT log small commits, WIP, or speculative work. Call get_recent first if unsure it is already logged. Logging publishes to the live tracker (~15s).',
  {
    project: z.string().describe(projectDesc),
    title: z.string().describe('Short, plain, non-technical headline (< 8 words).'),
    detail: z.string().max(600).optional().describe('What actually changed, in plain language (≤600 chars).'),
    status: z.enum(['done', 'prog', 'block']).optional().describe('default done'),
    mins: z.number().int().min(0).max(1440).optional().describe('Minutes spent; omit/0 if unknown — do NOT fabricate.'),
    progress: z.number().int().min(0).max(100).optional().describe('Project completeness after this step; omit to carry forward.'),
    push: z.boolean().optional().describe('default true — logging IS publishing.'),
    redact: z.boolean().optional().describe('default false — if true, secret-scan matches are masked instead of rejected.'),
  },
  wrap((args) => text(fmtWrite(core.appendLogEntry({ ...args, source: 'mcp' }))))
);

server.tool(
  'set_project_field',
  'Set ONE whitelisted field on a project: phase (string), minor (string), or roadmap (array of {label,status:done|current|next|later}). Replaces the field. Use sparingly — far rarer than logging a step.',
  {
    project: z.string().describe(projectDesc),
    field: z.enum(['phase', 'minor', 'roadmap']),
    value: z.any().describe('string for phase/minor; array of {label,status} for roadmap'),
    push: z.boolean().optional(),
  },
  wrap((args) => {
    if (!allowStructural) throw new Error('structural edits disabled (set PUFFER_ALLOW_STRUCTURAL=1 to enable set_project_field/set_week_highlight/add_audit_chapter).');
    return text(fmtWrite(core.setProjectField(args), 'Updated'));
  })
);

server.tool(
  'set_week_highlight',
  'Replace the top-of-page "This week" banner. Keep headlines plain and partner-facing.',
  {
    range: z.string().describe("e.g. 'Jun 9-13'"),
    headlines: z.array(z.string()).min(1).max(5),
    push: z.boolean().optional(),
  },
  wrap((args) => {
    if (!allowStructural) throw new Error('structural edits disabled (set PUFFER_ALLOW_STRUCTURAL=1).');
    return text(fmtWrite(core.setWeekHighlight(args), 'Updated'));
  })
);

server.tool(
  'add_audit_chapter',
  "Append ONE narrative chapter (what/why) to a project's audit. Rare — for milestone write-ups, not routine steps.",
  {
    project: z.string().describe(projectDesc),
    when: z.string(), title: z.string(), what: z.string(), why: z.string(),
    push: z.boolean().optional(),
  },
  wrap((args) => {
    if (!allowStructural) throw new Error('structural edits disabled (set PUFFER_ALLOW_STRUCTURAL=1).');
    return text(fmtWrite(core.addAuditChapter(args), 'Added chapter'));
  })
);

// ---- reads ----
server.tool('list_projects', 'Read-only. Each project key + name + phase + last progress + step count.', {},
  wrap(() => text(core.listProjects().map(p => `${p.key} — ${p.name} — ${p.progress}% — ${p.steps} steps — ${p.phase}`).join('\n')))
);

server.tool('get_recent', 'Read-only PRE-FLIGHT CHECK. Last n log entries (id, project, title, status, ts). Call BEFORE log_step to avoid duplicates.',
  { n: z.number().int().min(1).max(100).optional() },
  wrap((args) => text(core.getRecent(args?.n ?? 10).map(e => `#${e.id} ${e.project} [${e.status}] ${e.title} (${e.ts})`).join('\n')))
);

const transport = new StdioServerTransport();
await server.connect(transport);
