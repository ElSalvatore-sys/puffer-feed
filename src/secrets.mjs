// secrets.mjs — scan partner-facing copy for secrets / internal infra before it
// hits a public URL (~15s) AND immutable git history. Default REJECT (name the
// rule, never the value); redact:true substitutes instead. Rotate, don't "edit",
// if something leaks — history keeps it.

const RULES = [
  ['OpenAI-style key',          /sk-[A-Za-z0-9_-]{20,}/],
  ['Stripe key',                /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/],
  ['Slack token',               /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['Google API key',            /\bAIza[0-9A-Za-z_\-]{30,}/],
  ['SendGrid key',              /\bSG\.[A-Za-z0-9_\-]{16,}\.[A-Za-z0-9_\-]{16,}/],
  ['GitHub token',              /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['AWS access key id',         /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/],
  ['JWT',                       /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/],
  ['Private key block',         /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ['Authorization / bearer token', /\b(?:authorization|bearer)\s+[A-Za-z0-9._\-]{20,}/i],
  ['Credentials in URL',        /\b[a-z][a-z0-9+.\-]*:\/\/[^/\s:@]+:[^/\s@]+@\S+/i],
  ['Inline secret assignment',  /\b(?:api[_-]?key|secret|token|password|passwd|pwd)\s*[=:]\s*['"]?[^\s'"]{8,}/i],
];

// Owner-specific internal hosts / IPs to keep off the partner-facing board.
// Configured at RUNTIME (never committed) so this public repo ships with zero
// infrastructure details:  PUFFER_INFRA_HOSTS="10.0.0.5,api.internal.example,db.internal.example"
const INFRA = (process.env.PUFFER_INFRA_HOSTS || '')
  .split(',').map(s => s.trim()).filter(Boolean)
  .map(h => ['internal host/IP', new RegExp('\\b' + h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i')]);

const ALL = [...RULES, ...INFRA];

/** Strip ANSI + control chars and collapse newlines to single spaces. */
export function stripControl(s) {
  return String(s ?? '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Returns {hit:boolean, rule?:string}. Never returns the matched value. */
export function scanCopy(text) {
  const t = String(text ?? '');
  for (const [rule, re] of ALL) if (re.test(t)) return { hit: true, rule };
  return { hit: false };
}

/** Replace any matches with a neutral placeholder. */
export function redactCopy(text) {
  let t = String(text ?? '');
  for (const [, re] of ALL) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    t = t.replace(g, '[redacted]');
  }
  return t;
}
