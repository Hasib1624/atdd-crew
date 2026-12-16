#!/usr/bin/env node
// Token usage of a story: node .claude/atdd/scripts/usage.mjs <NNN> [--summary] [--root <dir>]
//   Reads Claude Code's own transcripts on this machine, prints tokens and their cost by agent, phase and step (--summary
//   leaves out the steps), and saves one row per agent run in features/<story>/usage.jsonl (artifacts.mjs): numbers
//   and labels, no prompt text.
//   A rerun updates the rows and keeps those whose transcript is gone.
// An agent run belongs to the story named by its label, "<story> <batch or criterion> <phase> <step>" (shared.md §8), else
// by the first story path in its prompt. The main session has no label: its requests count for the last agent called.
// `root` defaults to the nearest directory (from the cwd upwards) holding .claude/atdd/config.json. Node built-ins only.
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { artifacts, createArtifacts } from './artifacts.mjs';

const CONFIG = '.claude/atdd/config.json';
const LABEL = /^(\d{3}) (\S+) ([0A-D]) (\S.*)$/;
const PHASES = { 0: '0 criteria', A: 'A tests', B: 'B plan', C: 'C code', D: 'D verify', '?': '? no label' };
const TOKENS = { input: 'input_tokens', cacheWrite: 'cache_creation_input_tokens', cacheRead: 'cache_read_input_tokens', output: 'output_tokens' };
// Claude API list prices, USD per million tokens: [input, cache read, output]. A 5-minute cache write costs 1.25x input, a
// 1-hour one 2x. shortcut: copied by hand on 2026-12-16 from https://platform.claude.com/docs/en/about-claude/pricing,
// update when a price changes or a model is added.
const PRICES = {
  'claude-fable-5-2': [8, 0.2, 40], 'claude-mythos-5-2': [8, 0.2, 40],
  'claude-fable-5-1': [10, 0.25, 50], 'claude-mythos-5-1': [10, 0.25, 50],
  'claude-fable-5': [10, 1, 50], 'claude-mythos-5': [10, 1, 50],
  'claude-opus-5-5': [4, 0.2, 20], 'claude-opus-5': [5, 0.5, 25],
  'claude-opus-4-8': [5, 0.5, 25], 'claude-opus-4-7': [5, 0.5, 25], 'claude-opus-4-6': [5, 0.5, 25], 'claude-opus-4-5': [5, 0.5, 25],
  'claude-sonnet-5-5': [2, 0.1, 10], 'claude-sonnet-5': [2, 0.2, 10],
  'claude-sonnet-4-6': [3, 0.3, 15], 'claude-sonnet-4-5': [3, 0.3, 15],
  'claude-haiku-5-5': [0.1, 0.01, 0.5], 'claude-haiku-4-5': [1, 0.1, 5],
};

const argv = process.argv.slice(2);
const ri = argv.indexOf('--root');
const rootArg = ri >= 0 ? argv.splice(ri, 2)[1] : undefined;
const summary = argv.includes('--summary');
const [arg, ...extra] = argv.filter((a) => a !== '--summary');
if (!/^\d{1,3}$/.test(arg ?? '') || extra.length) fail('usage: usage.mjs <NNN> [--summary] [--root <dir>]', 2);
const story = arg.padStart(3, '0');

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}
function findRoot(from) {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG))) return d;
    if (dirname(d) === d) return resolve(from);
  }
}
const root = realpathSync(rootArg ? resolve(rootArg) : findRoot(process.cwd()));
let storiesPath = 'docs/stories';
try {
  if (existsSync(join(root, CONFIG))) storiesPath = JSON.parse(readFileSync(join(root, CONFIG), 'utf8')).paths?.stories ?? storiesPath;
} catch (err) {
  fail(`${CONFIG}: ${err.message}`, 2);
}
const storiesDir = join(root, storiesPath);
const storyFile = existsSync(storiesDir) && readdirSync(storiesDir).find((f) => f.startsWith(`${story}-`) && f.endsWith('.md'));
if (!storyFile) fail(`no story ${story} in ${storiesPath}`);

const STORY_PATH = new RegExp(`${storiesPath.replace(/^\.\/|\/+$/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(\\d{3})-`);
/** The story, batch, phase and step of an agent call, or null when it names no story. */
function place(label, prompt) {
  const m = label.match(LABEL);
  if (m) return { story: m[1], batch: m[2], phase: m[3], step: m[4] };
  const id = JSON.stringify(prompt ?? '').replace(/\\+/g, '/').match(STORY_PATH)?.[1];
  return id ? { story: id, batch: '', phase: '?', step: label } : null;
}

/** The parsed lines of a transcript. A session still running may have a half-written last line. */
function* entries(text) {
  for (const line of text.split('\n')) {
    let d = null;
    try { d = JSON.parse(line); } catch { /* blank or half-written */ }
    if (d) yield d;
  }
}

/** What a request costs at API list prices, or null for a model without a price. */
function dollars(model, usage) {
  const price = PRICES[model?.replace(/-\d{8}$/, '')];
  if (!price) return null;
  const [input, read, output] = price;
  const t = Object.fromEntries(Object.entries(TOKENS).map(([k, field]) => [k, usage[field] ?? 0]));
  const hour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  let usd = (t.input * input + (t.cacheWrite - hour) * input * 1.25 + hour * input * 2 + t.cacheRead * read + t.output * output) / 1e6;
  if (model.startsWith('claude-haiku-5-5') && t.input + t.cacheWrite + t.cacheRead > 100_000) usd *= 5; // the long-prompt rate
  if (usage.speed === 'fast') usd *= 2;
  if (usage.inference_geo === 'us') usd *= 1.1;
  return usd + (usage.server_tool_use?.web_search_requests ?? 0) * 0.01;
}

const rows = new Map();
const seen = new Set(); // request ids: one request spans several lines, and a forked session copies whole transcripts
function count(id, at, d) {
  const { id: request, usage, model } = d.message ?? {};
  if (d.type !== 'assistant' || !usage || model === '<synthetic>' || seen.has(request)) return;
  seen.add(request);
  if (!rows.has(id)) rows.set(id, { id, ...at, models: [], requests: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, usd: 0, unpriced: 0, at: d.timestamp });
  const row = rows.get(id);
  row.requests++;
  if (!row.models.includes(model)) row.models.push(model);
  for (const [k, field] of Object.entries(TOKENS)) row[k] += usage[field] ?? 0;
  const usd = dollars(model, usage);
  if (usd === null) row.unpriced++;
  else row.usd += usd;
}

// Claude Code keeps a project's transcripts in a folder named after its path. A story may have run in this checkout, in
// the main one, or in a sibling worktree under .claude/worktrees/.
const bases = [...new Set([root, root.split(`${sep}.claude${sep}worktrees${sep}`)[0]])];
const slug = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
const folders = existsSync(projects) ? readdirSync(projects).filter((p) => bases.some((b) => p === slug(b) || p.startsWith(`${slug(b)}-`))) : [];

let runs = 0;
const sessions = new Set();
for (const folder of folders) {
  for (const session of readdirSync(join(projects, folder))) {
    const dir = join(projects, folder, session, 'subagents');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => /^agent-.*\.jsonl$/.test(f))) {
      const text = readFileSync(join(dir, file), 'utf8');
      const first = entries(text.slice(0, text.indexOf('\n') + 1)).next().value;
      // The folder name is ambiguous (my-app and my/app), so the recorded directory decides.
      if (!first || !bases.some((b) => first.cwd === b || first.cwd?.startsWith(b + sep))) continue;
      const metaFile = join(dir, file.replace(/\.jsonl$/, '.meta.json'));
      const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {};
      const at = place(meta.description ?? '', first.message?.content);
      if (at?.story !== story) continue;
      runs++;
      sessions.add(join(projects, folder, `${session}.jsonl`));
      const agent = meta.agentType ?? text.match(/"attributionAgent":"([^"]+)"/)?.[1] ?? 'unknown';
      for (const d of entries(text)) count(file.slice(0, -'.jsonl'.length), { agent, ...at }, d);
    }
  }
}
if (runs && !rows.size) fail(`found ${runs} agent runs for story ${story} but no token counts in them: Claude Code's transcript format may have changed. Nothing was saved.`);

for (const file of sessions) {
  if (!existsSync(file)) continue;
  let current = null, start = null;
  const waiting = []; // requests before the first agent call belong to that call
  const charge = (d) => {
    if (current.story === story) count(`main-${start}-${current.phase}`, { agent: 'orchestrator', story, batch: '', phase: current.phase, step: '' }, d);
  };
  for (const d of entries(readFileSync(file, 'utf8'))) {
    if (d.type !== 'assistant' || d.isSidechain) continue;
    start ??= d.message?.id; // the same in every fork of a session
    if (current) charge(d);
    else waiting.push(d);
    for (const b of Array.isArray(d.message?.content) ? d.message.content : []) {
      const next = b.type === 'tool_use' && /^(?:Agent|Task)$/.test(b.name) ? place(b.input?.description ?? '', b.input?.prompt) : null;
      if (!next) continue;
      current = next;
      waiting.splice(0).forEach(charge);
    }
  }
}
if (runs && ![...rows.values()].some((r) => r.agent === 'orchestrator')) console.error('warn  no tokens found for the main session; the totals cover the agents only');

const { dir: savedDir } = artifacts(root, storyFile);
const saved = join(savedDir, 'usage.jsonl');
if (existsSync(saved)) {
  readFileSync(saved, 'utf8').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let old;
    try { old = JSON.parse(line); } catch (err) { fail(`${saved}:${i + 1}: ${err.message}. Nothing was saved.`); }
    if (!(rows.get(old.id)?.requests >= old.requests)) rows.set(old.id, old);
  });
}
if (!rows.size) fail(`no agent runs found for story ${story} (looked in ${projects} for sessions started in ${bases.join(' or ')})`);
const all = [...rows.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)));
if (runs) {
  createArtifacts(savedDir);
  writeFileSync(saved, all.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

function table(title, name) {
  const groups = new Map();
  for (const r of all) {
    const key = name(r);
    const g = groups.get(key) ?? { runs: 0, requests: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, usd: 0, unpriced: 0, models: new Set() };
    groups.set(key, g);
    if (r.agent !== 'orchestrator') g.runs++;
    for (const k of ['requests', ...Object.keys(TOKENS), 'usd', 'unpriced']) g[k] += r[k];
    r.models.forEach((m) => g.models.add(m));
  }
  console.log(`\n| ${title} | Runs | Requests | Input | Cache write | Cache read | Output | Cost | Model |\n|---|---|---|---|---|---|---|---|---|`);
  for (const [key, g] of groups) {
    const cells = [g.runs || '', ...['requests', ...Object.keys(TOKENS)].map((k) => g[k].toLocaleString('en-US')), `$${g.usd.toFixed(3)}${g.unpriced ? ' + ?' : ''}`, [...g.models].join(', ')];
    console.log(`| ${key} | ${cells.join(' | ')} |`);
  }
}
console.log(`Story ${story} tokens (${runs ? `saved in ${saved}` : `from ${saved}; no transcripts left on this machine`})\nCost is at Claude API list prices; a subscription plan does not bill this way.`);
if (all.some((r) => r.unpriced)) console.error('warn  some requests used a model without a known price (shown as "+ ?"); add it to PRICES in usage.mjs');
table('Agent', (r) => r.agent);
table('Phase', (r) => PHASES[r.phase]);
if (!summary) table('Step', (r) => [r.batch, r.phase, r.step, r.agent].filter(Boolean).join(' ').replaceAll('|', '/'));
table('Total', () => 'all');
