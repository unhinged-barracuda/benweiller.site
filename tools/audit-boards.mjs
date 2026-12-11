// Clean-code audit for the boards the site uses. It serves an intention (Ben, Nov 24), not the other way round: the most
// efficient, cleanest, most effective code possible, every change replacing the original instead of fixing or updating on
// top of it, so the code always reads as if it had been written that way from the start. Passing this audit doesn't mean
// the intention is met; every change, rule and check (this file included) is measured against the intention itself.
// It helps by catching the families of ways code piles up, not one spelling of each:
//
//   force    a value forced over another: !important anywhere (CSS, inline styles, script)
//   outside  an element changed from outside by matching its inline style ([style*=…], [style^=…], [style~=…] …)
//   repeat   the same thing written twice: a selector twice in one context (each @media block is its own context), a
//            property twice in one rule, @keyframes twice, or an inline style that sets a property its own class sets
//   dead     code that does nothing: CSS for classes the board doesn't use, @keyframes nothing runs, empty rules, and
//            values the script hands to the markup (renderVals) that the markup never uses, and state nothing reads
//
//   node tools/audit-boards.mjs            the table and every finding by name; exit 1 if anything got worse
//   node tools/audit-boards.mjs --lower    after a cleanup: lower tools/audit-baseline.json (it never goes up)
// The build runs it and stops if any board is worse than the baseline, or if the site's own code forces a value or matches
// inline styles. Every board is at zero, so the baseline is the rule: zero.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTES } from './routes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = path.join(ROOT, 'tools/audit-baseline.json');
export const KEYS = ['force', 'outside', 'repeat', 'dead'];
export const SITE_FILES = ['tools/build.mjs', 'src/dc-lite.js', 'src/fastblob.js'];

const KF = /@keyframes\s+([\w-]+)\s*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g;
const MEDIA = /(@media[^{]*)\{((?:[^{}]*\{[^}]*\})*[^}]*)\}/g;
const RULES = /(?<=^|[{};])\s*([^{};@][^{};]*?)\s*\{([^{}]*)\}/g;
const props = (decls) => decls.split(/;(?![^(]*\))/).map((d) => d.split(':')[0].trim().toLowerCase()).filter(Boolean);
const count = (a) => a.reduce((o, k) => ((o[k] = (o[k] || 0) + 1), o), {});
const twice = (o) => Object.keys(o).filter((k) => o[k] > 1);

// the top-level entries [key, value text] of the object literal that starts at index `open` (the { itself)
function objectEntries(script, open) {
  const out = [];
  let depth = 0, start = true, key = null, from = 0;
  const close = (i) => { if (key) out.push([key, script.slice(from, i).trim()]); key = null; };
  for (let i = open; i < script.length; i++) {
    const ch = script[i];
    if (ch === '/' && script[i + 1] === '/') { i = script.indexOf('\n', i); continue; }
    if (ch === '/' && script[i + 1] === '*') { i = script.indexOf('*/', i) + 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { for (i++; i < script.length && script[i] !== ch; i++) if (script[i] === '\\') i++; start = false; continue; }
    if ('{[('.includes(ch)) { depth++; if (depth === 1) start = true; continue; }
    if ('}])'.includes(ch)) { depth--; if (depth === 0) { close(i); break; } continue; }
    if (depth !== 1) continue;
    if (ch === ',') { close(i); start = true; continue; }
    if (start && /\s/.test(ch)) continue;
    if (start) {
      const m = script.slice(i).match(/^([A-Za-z_$][\w$]*)\s*(:|,|\})/);
      if (m) { key = m[1]; from = m[2] === ':' ? i + m[0].length : i; if (m[2] !== ':') { out.push([key, key]); key = null; } }
      start = false;
    }
  }
  return out;
}
const objectKeys = (script, open) => objectEntries(script, open).map((e) => e[0]);

// state the script sets up but never reads (this.state.x / state.x)
function unreadState(script) {
  const code = script.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
  const m = code.match(/this\.state = \{/);
  if (!m) return [];
  return objectKeys(code, m.index + m[0].length - 1).filter((k) => !new RegExp('state\\.' + k.replace(/\$/g, '\\$') + '(?![\\w$])').test(code));
}

// the index just past a string or comment that starts at i (or i itself when none does)
function skip(s, i) {
  const ch = s[i];
  if (ch === '/' && s[i + 1] === '/') { const e = s.indexOf('\n', i); return e < 0 ? s.length : e; }
  if (ch === '/' && s[i + 1] === '*') return s.indexOf('*/', i) + 2;
  if (ch === "'" || ch === '"' || ch === '`') { for (i++; i < s.length && s[i] !== ch; i++) if (s[i] === '\\') i++; return i + 1; }
  return i;
}
// the index of the bracket that closes the one at `open`
function closeOf(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const j = skip(s, i); if (j !== i) { i = j - 1; continue; }
    if ('{[('.includes(s[i])) depth++;
    else if ('}])'.includes(s[i]) && --depth === 0) return i;
  }
  return s.length;
}

// every value the script hands the markup: the keys of each object a renderVals method returns, directly
// (return { … }), through Object.assign(…, { … }), or from a helper method whose result it passes on
// (const o = this.renderVals0(); return Object.assign(o, { … })), so a value built anywhere on the way is checked
function returnedEntries(script, name = 'renderVals', seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const def = script.match(new RegExp('\\n  ' + name + '\\(\\) \\{'));
  if (!def) return [];
  const open = def.index + def[0].length - 1, end = closeOf(script, open), body = script.slice(open, end);
  const keys = [];
  // the method's own return statements (one level in), not ones inside callbacks
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const j = skip(body, i); if (j !== i) { i = j - 1; continue; }
    const ch = body[i];
    if ('{[('.includes(ch)) { depth++; continue; }
    if ('}])'.includes(ch)) { depth--; continue; }
    if (depth !== 1 || !/^return\b/.test(body.slice(i, i + 7)) || /[\w$]/.test(body[i - 1])) continue;
    const expr = body.slice(i + 6).trimStart(), at = open + i + 6 + (body.length - i - 6 - expr.length);
    if (expr[0] === '{') keys.push(...objectEntries(script, at));
    const asg = expr.match(/^Object\.assign\(\s*([A-Za-z_$][\w$]*)\s*,\s*\{/);
    if (asg) {
      keys.push(...objectEntries(script, at + asg[0].length - 1));
      const from = body.match(new RegExp('\\b(?:const|let|var)\\s+' + asg[1] + '\\s*=\\s*this\\.([A-Za-z_$][\\w$]*)\\(\\)'));
      if (from) keys.push(...returnedEntries(script, from[1], seen));
    }
  }
  return keys;
}

export function auditBoard(src) {
  const css = [...src.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const scriptAt = src.indexOf('<script type="text/x-dc"');
  const script = scriptAt < 0 ? '' : src.slice(scriptAt);
  const markup = (scriptAt < 0 ? src : src.slice(0, scriptAt)).replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const rest = src.replace(/<style>[\s\S]*?<\/style>/g, '');
  const f = { force: [], outside: [], repeat: [], dead: [] };

  // force
  const imp = (src.match(/!\s*important/g) || []).length;
  if (imp) f.force.push(imp + '× !important');

  // outside
  for (const m of css.matchAll(/[^{};]*\[style[^\]]*\][^{]*\{/g)) f.outside.push(m[0].replace(/\s+/g, ' ').trim().slice(0, 90));

  // repeat
  const noKf = css.replace(KF, '');
  const ctx = { '': noKf.replace(MEDIA, '') };
  for (const m of noKf.matchAll(MEDIA)) ctx[m[1].trim()] = (ctx[m[1].trim()] || '') + m[2];
  const top = [];
  for (const [c, body] of Object.entries(ctx)) {
    const rules = [...body.matchAll(RULES)].map((m) => [m[1].trim().replace(/\s+/g, ' '), m[2]]);
    if (!c) top.push(...rules);
    twice(count(rules.map((r) => r[0]))).forEach((s) => f.repeat.push('selector twice: ' + (c ? c + ' ' : '') + s));
    rules.forEach(([s, b]) => twice(count(props(b))).forEach((p) => f.repeat.push('property twice: ' + s + ' { ' + p + ' }')));
    rules.filter(([, b]) => !b.trim()).forEach(([s]) => f.dead.push('empty rule: ' + s));
  }
  const kfs = [...css.matchAll(KF)].map((m) => m[1]);
  twice(count(kfs)).forEach((k) => f.repeat.push('@keyframes twice: ' + k));
  const classProps = {};
  top.forEach(([s, b]) => { const m = s.match(/^\.([\w-]+)$/); if (m) classProps[m[1]] = new Set([...(classProps[m[1]] || []), ...props(b)]); });
  for (const tag of markup.matchAll(/<[a-z][\w-]*\s[^>]*>/g)) {
    const cls = (tag[0].match(/\sclass="([^"]*)"/) || [])[1], st = (tag[0].match(/\sstyle="([^"]*)"/) || [])[1];
    if (!cls || !st) continue;
    const inl = new Set(props(st));
    cls.replace(/\{\{.*?\}\}/g, '').split(/\s+/).filter((c) => classProps[c]).forEach((c) =>
      [...classProps[c]].filter((p) => inl.has(p)).forEach((p) => f.repeat.push('inline over class: .' + c + ' { ' + p + ' }')));
  }

  // dead
  const classes = [...new Set([...noKf.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]))];
  const used = (c) => new RegExp('(^|[^\\w-])' + c.replace(/-/g, '\\-') + '($|[^\\w-])').test(rest);
  classes.filter((c) => !used(c)).forEach((c) => f.dead.push('unused class: .' + c));
  [...new Set(kfs)].filter((k) => !new RegExp('animation(-name)?\\s*:[^;}]*\\b' + k + '\\b').test(noKf) && !new RegExp('\\b' + k + '\\b').test(rest))
    .forEach((k) => f.dead.push('@keyframes nothing runs: ' + k));
  unreadState(script).forEach((k) => f.dead.push('state nothing reads: ' + k));
  const handed = returnedEntries(script);
  handed.map((e) => e[0]).filter((k) => !new RegExp('\\{\\{\\s*' + k.replace(/\$/g, '\\$') + '\\b').test(markup))
    .forEach((k) => f.dead.push('value the markup never uses: ' + k));
  // hidden features that still get built: a list the markup loops over that is always empty, or a block whose switch is
  // always off (sc-for / sc-if on a value fixed at [] / false / null / '' / 0), so the markup and the code behind it never show
  handed.filter(([k, v]) => /^(\[\s*\]|false|null|undefined|0|''|"")$/.test(v) && new RegExp('<sc-(for|if)\\s+(list|value)="\\{\\{\\s*' + k + '\\b').test(markup))
    .forEach(([k, v]) => f.dead.push('hidden for good (' + k + ' is always ' + v + '): its markup and the code that builds it never show'));
  // markup hidden with a fixed style or attribute (display: none, visibility: hidden, hidden) that nothing ever shows; the
  // scroll-paging links (a[data-next]) are hidden on purpose, the engine reads them
  [...markup.matchAll(/<([a-z][\w-]*)\b([^>]*)>/g)]
    .filter(([, , at]) => !/\bdata-next=/.test(at) && (/\shidden(\s|=|$)/.test(at.replace(/"[^"]*"/g, '""')) || /style="[^"]*(display:\s*none|visibility:\s*hidden)[^"]*"/.test(at)) && !/style="[^"]*(display|visibility):\s*\{\{/.test(at))
    .forEach(([el, tag]) => f.dead.push('markup hidden for good: <' + tag + '> ' + el.slice(0, 60)));
  // methods nothing calls (React's own lifecycle methods aside), wherever they sit, even on the end of another line
  const LIFE = new Set(['constructor', 'render', 'renderVals', 'componentDidMount', 'componentDidUpdate', 'componentWillUnmount']);
  [...new Set([...script.matchAll(/(?:\n|\}) +([A-Za-z_$][\w$]*)\([^()]*\) \{/g)].map((m) => m[1]))]
    .filter((m) => !LIFE.has(m) && !new RegExp('this\\.' + m.replace(/\$/g, '\\$') + '(?![\\w$])').test(script))
    .forEach((m) => f.dead.push('method nothing calls: ' + m));
  // handlers and methods with nothing in them (an empty () => {} wired to the markup, an empty method)
  [...script.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*\([\w$, ]*\)\s*=>\s*\{\s*\}|(?:\n|\}) +([A-Za-z_$][\w$]*)\([^()]*\)\s*\{\s*\}/g)]
    .forEach((m) => f.dead.push('does nothing: ' + (m[1] || m[2])));
  // svg definitions nothing points to (filters, masks, clip paths, gradients, patterns, symbols); skipped when the board picks one by name at runtime
  if (!/#\{\{/.test(rest)) {
    [...rest.matchAll(/<(?:filter|mask|clipPath|linearGradient|radialGradient|pattern|symbol)\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1])
      .filter((id) => !new RegExp('url\\(#' + id + '\\)|href="#' + id + '"').test(rest))
      .forEach((id) => f.dead.push('svg definition nothing uses: #' + id));
  }

  const out = Object.fromEntries(KEYS.map((k) => [k, f[k].length]));
  out.findings = f;
  return out;
}

export function auditAll() {
  const boards = [...new Set(ROUTES.flatMap((r) => [r.desktop, r.mobile]).filter(Boolean))];
  const out = {};
  for (const b of boards) out[b] = auditBoard(fs.readFileSync(path.join(ROOT, 'design/boards', b + '.dc.html'), 'utf8'));
  return out;
}

// the site's own code: nothing forced, nothing matched by its inline style
export function auditSite() {
  const out = [];
  for (const p of SITE_FILES) {
    const file = path.join(ROOT, p);
    if (!fs.existsSync(file)) continue;
    const code = fs.readFileSync(file, 'utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
    if (/!\s*important\s*[;}"'`]/.test(code)) out.push(p + ': !important in CSS it writes');
    if (/\[style[*^$~|]?=/.test(code)) out.push(p + ': CSS that matches inline styles ([style…])');
  }
  return out;
}

// compare with the baseline: the boards / counts that got worse
export function worse(res, base) {
  const bad = [];
  for (const [b, r] of Object.entries(res)) for (const k of KEYS) {
    const was = base[b] && base[b][k] !== undefined ? base[b][k] : 0; // a board not in the baseline must be clean
    if (r[k] > was) bad.push(b + ' ' + k + ' ' + was + ' → ' + r[k] + ':  ' + r.findings[k].join(' | '));
  }
  return bad;
}

export function table(res) {
  const pad = (s, n) => String(s).padStart(n);
  const lines = ['board'.padEnd(24) + KEYS.map((k) => pad(k, 9)).join('')];
  const tot = Object.fromEntries(KEYS.map((k) => [k, 0]));
  for (const [b, r] of Object.entries(res)) { lines.push(b.padEnd(24) + KEYS.map((k) => pad(r[k], 9)).join('')); KEYS.forEach((k) => (tot[k] += r[k])); }
  lines.push('TOTAL'.padEnd(24) + KEYS.map((k) => pad(tot[k], 9)).join(''));
  return lines.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const res = auditAll();
  const base = fs.existsSync(BASE) ? JSON.parse(fs.readFileSync(BASE, 'utf8')) : null;
  console.log(table(res));
  for (const [b, r] of Object.entries(res)) for (const k of KEYS) r.findings[k].forEach((x) => console.log('  ' + b + ' · ' + k + ' · ' + x));
  const site = auditSite();
  site.forEach((x) => console.log('  site · ' + x));
  if (process.argv.includes('--lower') || !base) {
    const next = {};
    for (const [b, r] of Object.entries(res)) next[b] = Object.fromEntries(KEYS.map((k) => [k, base && base[b] && base[b][k] !== undefined ? Math.min(base[b][k], r[k]) : r[k]]));
    fs.writeFileSync(BASE, JSON.stringify(next, null, 1) + '\n');
    console.log('baseline written: ' + path.relative(ROOT, BASE));
  }
  const bad = (base ? worse(res, base) : []).concat(site);
  if (bad.length) { console.error('\nWORSE than the baseline (fix the board, do not raise the baseline):\n  ' + bad.join('\n  ')); process.exit(1); }
}
