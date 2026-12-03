#!/usr/bin/env node
// atdd-crew installer.
//   node bin/atdd-crew.mjs init [target-dir] [--force] [--dry-run]
//   node bin/atdd-crew.mjs doctor [target-dir]
//   node bin/atdd-crew.mjs check [target-dir]                      the guard from this package, not the repo's copy (for CI)
//   node bin/atdd-crew.mjs verify-commits [target-dir] --base <ref>  protected changes since <ref> carry a trusted signature
// Node built-ins only.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json';
const SETTINGS = '.claude/settings.json';
const MEMORY_DIR = '.claude/agent-memory/';
const MANIFEST = '.claude/atdd/approved.json';
const SIGNERS = '.claude/atdd/allowed_signers';
const STORIES_README = 'docs/stories/README.md';
const WORKFLOW = '.github/workflows/atdd.yml';
const SEAT_HOOK = { matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/atdd/scripts/seat-hook.mjs"', timeout: 10 }] };
const PRECOMPACT_COMMAND =
  'echo "When compacting, keep: current story and criterion status; branch and uncommitted changes; the user\'s decisions and approvals (quoted, with who gave them); open gates and failing tests with their error output; the next step. Drop: file contents, tool logs and exploration that led nowhere. Cite repo files by path."';

const posix = (p) => p.split(sep).join('/');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function targetDir(arg) {
  const dir = resolve(arg ?? process.cwd());
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`atdd-crew: target directory does not exist: ${dir}`);
    process.exit(1);
  }
  return dir;
}

/** Adds the deny rules, the seat hook and the PreCompact hook to a settings object without duplicating or dropping anything. */
function mergeSettings(settings) {
  const out = { ...settings };
  const deny = [`Edit(${MANIFEST})`, `Write(${MANIFEST})`];
  out.permissions = { ...out.permissions };
  const have = Array.isArray(out.permissions.deny) ? out.permissions.deny : [];
  out.permissions.deny = [...have, ...deny.filter((d) => !have.includes(d))];
  out.hooks = { ...out.hooks };
  const tool = Array.isArray(out.hooks.PreToolUse) ? out.hooks.PreToolUse : [];
  const hooked = tool.some((g) => g?.hooks?.some((h) => h?.command === SEAT_HOOK.hooks[0].command));
  out.hooks.PreToolUse = hooked ? tool : [...tool, SEAT_HOOK];
  const pre = Array.isArray(out.hooks.PreCompact) ? out.hooks.PreCompact : [];
  const present = pre.some((g) => g?.hooks?.some((h) => h?.command === PRECOMPACT_COMMAND));
  out.hooks.PreCompact = present ? pre : [...pre, { hooks: [{ type: 'command', command: PRECOMPACT_COMMAND, timeout: 10 }] }];
  return out;
}

function init(args) {
  const force = args.includes('--force');
  const dry = args.includes('--dry-run');
  const target = targetDir(args.find((a) => !a.startsWith('--')));
  const tag = dry ? '[dry-run] ' : '';
  const copied = [], skipped = [];
  const settingsFile = join(target, SETTINGS);
  let current = {};
  if (existsSync(settingsFile)) {
    try {
      current = readJson(settingsFile);
    } catch (err) {
      // Checked before copying so a bad settings file leaves the target untouched.
      console.error(`atdd-crew: ${SETTINGS} is not valid JSON (${err.message}); fix it and rerun. Nothing was changed.`);
      return 1;
    }
  }

  for (const src of walk(TEMPLATE)) {
    const rel = posix(relative(TEMPLATE, src));
    const dest = join(target, rel);
    // Never replaced, even with --force: the user's settings, the seat holder, the story board and what the operator agent learned.
    const isConfig = rel === CONFIG || rel === SEAT || rel === STORIES_README || rel.startsWith(MEMORY_DIR);
    const exists = existsSync(dest);
    if (exists && (isConfig || !force)) {
      skipped.push(rel);
      continue;
    }
    if (exists && readFileSync(dest).equals(readFileSync(src))) continue;
    copied.push(rel);
    if (!dry) {
      mkdirSync(dirname(dest), { recursive: true });
      if (exists) copyFileSync(dest, `${dest}.orig`); // --force keeps the user's version beside the new one
      copyFileSync(src, dest);
    }
  }

  const merged = mergeSettings(current);
  const settingsChanged = JSON.stringify(merged) !== JSON.stringify(current);
  if (settingsChanged && !dry) {
    mkdirSync(dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, `${JSON.stringify(merged, null, 2)}\n`);
  }

  for (const f of copied) console.log(`${tag}${existsSync(join(target, `${f}.orig`)) ? `wrote   ${f} (old version kept as ${f}.orig)` : `copied  ${f}`}`);
  for (const f of skipped) console.log(`${tag}skipped ${f} (exists${f === CONFIG ? '; never overwritten' : '; use --force to overwrite'})`);
  console.log(`${tag}${settingsChanged ? 'merged ' : 'settings unchanged: '}${SETTINGS}`);
  console.log(`\n${tag}${copied.length} file(s) copied, ${skipped.length} skipped.`);
  console.log(`
Next steps:
  1. Edit ${CONFIG}: project name, paths, commands.
  2. Make your test runner exclude <acceptanceTests>/pending.json (see the README for a Vitest and a Jest snippet).
  3. Write a first story in the stories folder (paths.stories), with an "## Acceptance criteria" section.
  4. In Claude Code, run /acceptance-tdd-batch <story id>.
  Check the setup any time with: node ${posix(relative(process.cwd(), fileURLToPath(import.meta.url))) || 'bin/atdd-crew.mjs'} doctor ${args.find((a) => !a.startsWith('--')) ?? ''}`.trimEnd());
  return 0;
}

function doctor(args) {
  const target = targetDir(args.find((a) => !a.startsWith('--')));
  const problems = [];
  let cfg;
  try {
    cfg = readJson(join(target, CONFIG));
  } catch (err) {
    problems.push(`${CONFIG}: ${err.code === 'ENOENT' ? 'missing (run init)' : `not valid JSON (${err.message})`}`);
  }
  if (cfg) {
    const p = cfg.paths ?? {};
    const need = (key, value) => {
      if (typeof value !== 'string' || !value) problems.push(`config paths.${key}: not set`);
      else if (!existsSync(join(target, value))) problems.push(`config paths.${key}: ${value} does not exist`);
    };
    for (const k of ['stories', 'requirements', 'conventions', 'acceptanceTests', 'dsl']) need(k, p[k]);
    if (p.criteria) need('criteria', p.criteria);
    for (const k of ['oracle', 'frozen']) {
      if (p[k] !== undefined && !Array.isArray(p[k])) problems.push(`config paths.${k}: expected a list`);
      else for (const e of p[k] ?? []) need(`${k} entry`, e);
    }
    for (const k of ['test', 'acceptance', 'guard', 'approve']) {
      if (typeof cfg.commands?.[k] !== 'string' || !cfg.commands[k].trim()) problems.push(`config commands.${k}: not set`);
    }
    for (const k of ['testFile', 'codeFile']) {
      try { new RegExp(cfg.guard?.[k] ?? ''); } catch { problems.push(`config guard.${k}: not a valid regular expression`); }
    }
    if (cfg.guard?.defaultTimeoutMs !== undefined && !(Number(cfg.guard.defaultTimeoutMs) > 0)) problems.push('config guard.defaultTimeoutMs: expected a positive number');
    if (cfg.guard?.scanDirs !== undefined && !Array.isArray(cfg.guard.scanDirs)) problems.push('config guard.scanDirs: expected a list');
  }
  try {
    const seat = readJson(join(target, SEAT));
    if (seat?.holder !== 'human' && seat?.holder !== 'agent') problems.push(`${SEAT}: holder must be "human" or "agent"`);
    else if (seat.holder === 'agent' && (typeof seat.agent !== 'string' || !seat.agent)) problems.push(`${SEAT}: holder "agent" needs an "agent" name`);
  } catch (err) {
    problems.push(`${SEAT}: ${err.code === 'ENOENT' ? 'missing (run init)' : `not valid JSON (${err.message})`}`);
  }
  for (const s of ['verify-guard.mjs', 'seat-hook.mjs']) {
    if (!existsSync(join(target, `.claude/atdd/scripts/${s}`))) problems.push(`.claude/atdd/scripts/${s}: missing (run init)`);
  }
  try {
    const hooks = readJson(join(target, SETTINGS)).hooks?.PreToolUse ?? [];
    if (!hooks.some((g) => g?.hooks?.some((h) => String(h?.command).includes('seat-hook.mjs')))) problems.push(`${SETTINGS}: the seat hook is not installed (run init)`);
  } catch {
    problems.push(`${SETTINGS}: missing or not valid JSON (run init)`);
  }
  for (const p of problems) console.log(`problem: ${p}`);
  if (problems.length === 0) console.log('atdd-crew doctor: ok');
  return problems.length ? 1 : 0;
}

/** Runs this package's own verify-guard on the target, so a repo cannot weaken the check by editing its copy. */
function check(args) {
  const target = targetDir(args[0]);
  const r = spawnSync(process.execPath, [join(TEMPLATE, '.claude/atdd/scripts/verify-guard.mjs'), 'check', target], { stdio: 'inherit' });
  return r.status ?? 1;
}

/** Paths whose changes need a trusted signature: .claude/** (bar agent memory), the CI workflow, the tests, DSL, oracle, frozen files, waivers. */
function protectedPaths(target) {
  let p = {};
  try {
    p = readJson(join(target, CONFIG)).paths ?? {};
  } catch {}
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((x) => typeof x === 'string' && x);
  return ['.claude', WORKFLOW, ...list(p.acceptanceTests ?? 'tests/acceptance'), ...list(p.dsl ?? 'tests/acceptance/dsl'), ...list(p.oracle), ...list(p.frozen), ...list(p.waivers ?? 'tests/waivers.json')];
}

/** Every commit in <base>..HEAD that touches a protected path must be signed by a key in the base commit's allowed_signers. */
function verifyCommits(args) {
  const at = args.indexOf('--base');
  const base = at >= 0 ? args[at + 1] : undefined;
  if (!base) {
    console.error('usage: atdd-crew verify-commits [target-dir] --base <ref>');
    return 2;
  }
  const target = targetDir(args.filter((a, i) => i !== at && i !== at + 1)[0]);
  const git = (...a) => spawnSync('git', ['-C', target, ...a], { encoding: 'utf8' });
  // Read from the base commit, so a branch cannot trust a key it added itself.
  const signers = git('show', `${base}:${SIGNERS}`);
  if (signers.status !== 0) {
    console.log(`atdd-crew verify-commits: no ${SIGNERS} at ${base}; signatures not enforced. Commit one (signed) to turn this on.`);
    return 0;
  }
  const dir = mkdtempSync(join(tmpdir(), 'atdd-signers-'));
  try {
    writeFileSync(join(dir, 'allowed_signers'), signers.stdout);
    const log = git('-c', `gpg.ssh.allowedSignersFile=${join(dir, 'allowed_signers')}`, 'log', '--format=%H %G? %s', `${base}..HEAD`, '--', ...protectedPaths(target), ':(exclude).claude/agent-memory');
    if (log.status !== 0) {
      console.error(`atdd-crew verify-commits: git log failed: ${log.stderr.trim()}`);
      return 1;
    }
    const bad = log.stdout.split('\n').filter(Boolean).filter((line) => line.split(' ')[1] !== 'G');
    for (const line of bad) console.error(`atdd-crew verify-commits: ${line.slice(0, 12)} changes a protected path without a trusted signature: ${line.slice(43)}`);
    if (bad.length === 0) console.log('atdd-crew verify-commits: ok');
    return bad.length ? 1 : 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const FLAGS = { init: ['--force', '--dry-run'], 'verify-commits': ['--base'] };
const badFlag = rest.find((a) => a.startsWith('-') && !(FLAGS[cmd] ?? []).includes(a));
if (badFlag) {
  console.error(`atdd-crew: unknown option ${badFlag}`);
  process.exitCode = 2;
} else if (cmd === 'init') process.exitCode = init(rest);
else if (cmd === 'doctor') process.exitCode = doctor(rest);
else if (cmd === 'check') process.exitCode = check(rest);
else if (cmd === 'verify-commits') process.exitCode = verifyCommits(rest);
else {
  console.error('usage: atdd-crew <init|doctor|check|verify-commits> [target-dir] [--force] [--dry-run] [--base <ref>]');
  process.exitCode = 2;
}
