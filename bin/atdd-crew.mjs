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
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json';
const SETTINGS = '.claude/settings.json';
const MEMORY_DIR = '.claude/agent-memory/';
const MANIFEST = '.claude/atdd/approved.json';
const SIGNERS = '.claude/atdd/allowed_signers'; // human keys
const AGENT_SIGNERS = '.claude/atdd/agent_signers'; // the seat agent's key, trusted only while an agent holds the seat
const STORIES_README = 'docs/stories/README.md';
const WORKFLOWS = '.github/workflows/'; // every workflow: one added by a PR could fake the trust check's name
const WORKFLOW_FILES = ['.github/workflows/atdd.yml', '.github/workflows/atdd-trust.yml'];
// `|| exit 2`: if node cannot start or the script is gone, block (exit 2) instead of failing open (exit 1 is non-blocking).
const SEAT_HOOK = { matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/atdd/scripts/seat-hook.mjs" || exit 2', timeout: 10 }] };
// The same script after each Bash call (done or failed): reports a human-only file the command changed by any route.
const AFTER_BASH = { matcher: 'Bash', hooks: SEAT_HOOK.hooks };
const AFTER_EVENTS = ['PostToolUse', 'PostToolUseFailure'];
// Test runner config files at the repo root (doctor warns; CI's strict check fails). Kept in step with verify-guard.mjs.
const RUNNER_CONFIG = /^(?:(?:vitest|jest|playwright|cypress|vite|mocha|ava)\.(?:config|workspace)|karma\.conf)\.(?:[cm]?[jt]s|json)$|^\.mocharc(?:\.[cm]?[jt]s|\.json|\.ya?ml)?$/;
const PIN = '__ATDD_CREW_REF__'; // replaced in the CI workflow with the atdd-crew commit being installed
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

/** Adds the deny rules, the hooks and, where unset, the two token-saving settings to a settings object without duplicating or dropping anything. */
function mergeSettings(settings) {
  const out = { ...settings };
  // Token cost: compact a long run at 200K, and (fork mode off) let the orchestrator wait for an agent instead of ending
  // its turn after each one. A value the user already has stays.
  out.autoCompactWindow ??= 200_000;
  out.env = { CLAUDE_CODE_FORK_SUBAGENT: '0', ...out.env };
  // Edit rules cover every file-editing tool; Claude Code warns on a Write(path) rule, so an older install's one is dropped.
  const deny = [`Edit(${MANIFEST})`];
  out.permissions = { ...out.permissions };
  const have = (Array.isArray(out.permissions.deny) ? out.permissions.deny : []).filter((d) => d !== `Write(${MANIFEST})`);
  out.permissions.deny = [...have, ...deny.filter((d) => !have.includes(d))];
  out.hooks = { ...out.hooks };
  // Drop an older seat hook entry (e.g. without `|| exit 2`) so only the current one is installed.
  const tool = (Array.isArray(out.hooks.PreToolUse) ? out.hooks.PreToolUse : []).filter(
    (g) => !g?.hooks?.some((h) => String(h?.command).includes('seat-hook.mjs') && h.command !== SEAT_HOOK.hooks[0].command),
  );
  const hooked = tool.some((g) => g?.hooks?.some((h) => h?.command === SEAT_HOOK.hooks[0].command));
  out.hooks.PreToolUse = hooked ? tool : [...tool, SEAT_HOOK];
  for (const event of AFTER_EVENTS) {
    const after = (Array.isArray(out.hooks[event]) ? out.hooks[event] : []).filter(
      (g) => !g?.hooks?.some((h) => String(h?.command).includes('seat-hook.mjs') && h.command !== SEAT_HOOK.hooks[0].command),
    );
    const there = after.some((g) => g?.hooks?.some((h) => h?.command === SEAT_HOOK.hooks[0].command));
    out.hooks[event] = there ? after : [...after, AFTER_BASH];
  }
  const pre = Array.isArray(out.hooks.PreCompact) ? out.hooks.PreCompact : [];
  const present = pre.some((g) => g?.hooks?.some((h) => h?.command === PRECOMPACT_COMMAND));
  out.hooks.PreCompact = present ? pre : [...pre, { hooks: [{ type: 'command', command: PRECOMPACT_COMMAND, timeout: 10 }] }];
  return out;
}

/** The atdd-crew commit to pin CI to: --ref, else this package's git commit when run from a clone, else null. */
function pinRef(given) {
  if (given) return given;
  const pkg = join(TEMPLATE, '..');
  const r = spawnSync('git', ['-C', pkg, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const inRepo = spawnSync('git', ['-C', pkg, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).stdout.trim();
  if (r.status !== 0 || resolve(inRepo) !== resolve(pkg)) return null;
  // The pin names HEAD, but the files come from the working tree: say so when they differ.
  const dirty = spawnSync('git', ['-C', pkg, 'status', '--porcelain', '--', 'template', 'bin'], { encoding: 'utf8' }).stdout.trim();
  if (dirty) console.log('note: this clone has uncommitted changes in template/ or bin/; CI will run HEAD, not the files being copied.');
  return r.stdout.trim();
}

function init(args) {
  const o = options(args, ['--ref']);
  const force = o.flags.includes('--force');
  const dry = o.flags.includes('--dry-run');
  const target = targetDir(o.positional[0]);
  if (o.values.ref !== undefined && !/^[0-9A-Za-z._/-]+$/.test(o.values.ref)) {
    // It is written into the workflow YAML, so only plain ref characters.
    console.error(`atdd-crew: --ref must be a commit sha or a plain ref name, not ${JSON.stringify(o.values.ref)}. Nothing was changed.`);
    return 1;
  }
  const ref = pinRef(o.values.ref) ?? (dry ? '<ref>' : null);
  if (!ref) {
    // Installed through npx there is no git commit to read, and a guessed tag may not exist: CI would fail on every PR.
    console.error('atdd-crew: pass --ref <atdd-crew commit sha> to pin CI (e.g. the sha after # in npx github:Hasib1624/atdd-crew#<sha>). Nothing was changed.');
    return 1;
  }
  if (!/^[0-9a-f]{40}$/.test(ref) && ref !== '<ref>') console.log(`note: CI is pinned to "${ref}", a tag that can move; pass --ref <commit sha> to pin a commit.`);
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
    const bytes = rel.startsWith(WORKFLOWS) ? Buffer.from(readFileSync(src, 'utf8').replaceAll(PIN, ref)) : readFileSync(src);
    if (exists && readFileSync(dest).equals(bytes)) continue;
    copied.push(rel);
    if (!dry) {
      mkdirSync(dirname(dest), { recursive: true });
      if (exists) copyFileSync(dest, `${dest}.orig`); // --force keeps the user's version beside the new one
      writeFileSync(dest, bytes);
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
  console.log(`${tag}CI pinned to atdd-crew@${ref} (${WORKFLOWS}atdd*.yml); that commit must be on GitHub for CI to fetch it.`);
  // Relative only when this script sits under cwd; a clone elsewhere gets its absolute path, not a ../../.. chain.
  const selfPath = fileURLToPath(import.meta.url), selfRel = relative(process.cwd(), selfPath);
  const self = posix(selfRel.startsWith('..') || isAbsolute(selfRel) || selfRel === '' ? selfPath : selfRel);
  console.log(`\n${tag}${copied.length} file(s) copied, ${skipped.length} skipped.`);
  console.log(`
Next steps:
  1. Edit ${CONFIG}: project name, paths, commands.
  2. Make your test runner exclude <acceptanceTests>/pending.json (see the README for a Vitest and a Jest snippet).
  3. Write a first story in the stories folder (paths.stories), with an "## Acceptance criteria" section.
  4. In Claude Code, run /acceptance-tdd-batch <story id>.
  Check the setup any time with: node ${self} doctor ${o.positional[0] ?? ''}`.trimEnd());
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
    const hooks = readJson(join(target, SETTINGS)).hooks ?? {};
    const cmds = (event) => (hooks[event] ?? []).flatMap((g) => g?.hooks ?? []).map((h) => String(h?.command)).filter((c) => c.includes('seat-hook.mjs'));
    if (cmds('PreToolUse').length === 0) problems.push(`${SETTINGS}: the seat hook is not installed (run init)`);
    else if (!cmds('PreToolUse').includes(SEAT_HOOK.hooks[0].command)) problems.push(`${SETTINGS}: the seat hook is an older version that fails open (run init)`);
    for (const event of AFTER_EVENTS) if (!cmds(event).includes(SEAT_HOOK.hooks[0].command)) problems.push(`${SETTINGS}: the seat hook does not run on ${event} (run init)`);
  } catch {
    problems.push(`${SETTINGS}: missing or not valid JSON (run init)`);
  }

  // Warnings: CI is the trust anchor, so say plainly where it enforces nothing.
  const warnings = [];
  for (const wf of WORKFLOW_FILES) {
    const workflow = existsSync(join(target, wf)) ? readFileSync(join(target, wf), 'utf8') : '';
    if (!workflow) warnings.push(`${wf}: missing; nothing outside this machine checks approvals (run init)`);
    else if (workflow.includes(PIN)) warnings.push(`${wf}: not pinned (run init)`);
  }
  const signerKeys = (rel) => (existsSync(join(target, rel)) ? readFileSync(join(target, rel), 'utf8').split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')) : null);
  const humans = signerKeys(SIGNERS);
  if (humans === null) warnings.push(`${SIGNERS}: missing; CI enforces no signatures. Add your SSH signing key (see README) and commit it signed`);
  else for (const line of humans) if (!/\bsk-ssh-ed25519@openssh\.com\b|\bsk-ecdsa-sha2-nistp256@openssh\.com\b/.test(line)) warnings.push(`${SIGNERS}: ${line.split(/\s+/)[0]} is not a security-key (sk-) key; an agent on your machine can sign with it while it is unlocked`);
  try {
    const seat = readJson(join(target, SEAT));
    if (seat?.holder === 'agent' && humans !== null && !signerKeys(AGENT_SIGNERS)?.length) warnings.push(`${AGENT_SIGNERS}: missing; the seat agent's approvals fail CI until it lists the agent's signing key`);
    if (typeof seat?.agent !== 'string' || !seat.agent) warnings.push(`${SEAT}: no "agent" name; CI cannot protect the operator agent's memory (add "agent": "operator")`);
  } catch {}
  const frozen = Array.isArray(cfg?.paths?.frozen) ? cfg.paths.frozen : [];
  for (const f of readdirSync(target)) {
    if (RUNNER_CONFIG.test(f) && !frozen.includes(f)) {
      warnings.push(`${f}: the test runner config is not in paths.frozen; an agent can change what the acceptance tests run`);
    }
    // Tracked git hooks (husky, lefthook) run in the human's terminal like .git/hooks, but any agent may edit them.
    if (/^(?:\.husky|\.githooks|\.?lefthook\.ya?ml|\.pre-commit-config\.yaml)$/.test(f) && !frozen.includes(f)) {
      warnings.push(`${f}: git hooks the human's terminal runs, not in paths.frozen; an agent can put code in them (add ${f} to paths.frozen)`);
    }
  }
  for (const p of problems) console.log(`problem: ${p}`);
  for (const w of warnings) console.log(`warning: ${w}`);
  if (problems.length === 0) console.log(`atdd-crew doctor: ok${warnings.length ? ` (${warnings.length} warning(s))` : ''}`);
  return problems.length ? 1 : 0;
}

/** Runs this package's own verify-guard on the target, strictly, so a repo cannot weaken the check by editing its copy. */
function check(args) {
  const target = targetDir(args[0]);
  const r = spawnSync(process.execPath, [join(TEMPLATE, '.claude/atdd/scripts/verify-guard.mjs'), 'check', target, '--strict'], { stdio: 'inherit' });
  return r.status ?? 1;
}

// Changing these changes who may do what, or the enforcement itself (config.json decides what CI checks and runs):
// only a human key signs them. Kept in step with ROLE_FILES/ROLE_DIRS in seat-hook.mjs by a test.
const ROLE_PATHS = [SEAT, CONFIG, '.claude/atdd/roles.yaml', SIGNERS, AGENT_SIGNERS, '.claude/settings.json', '.claude/settings.local.json', '.claude/agents/', '.claude/atdd/scripts/', WORKFLOWS];
const isRolePath = (f) => ROLE_PATHS.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));

/** Protected-path test for one repo file, from the config, seat and internal.json read at the base commit (`show`). */
function protectedAt(show) {
  let p = {};
  try {
    p = JSON.parse(show(CONFIG) ?? '{}').paths ?? {};
  } catch {}
  let seat = {};
  try {
    seat = JSON.parse(show(SEAT) ?? '{}') ?? {};
  } catch {}
  // The agent that holds the seat, or would hold it: its memory shapes approvals either way, so it is protected even
  // while the human sits, or notes written unsigned now would bind it later. Its key is trusted only while it sits.
  const named = typeof seat.agent === 'string' && seat.agent ? seat.agent : null;
  const seatAgent = seat.holder === 'agent' ? named : null;
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((x) => typeof x === 'string' && x).map((x) => x.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
  const acc = list(p.acceptanceTests ?? 'tests/acceptance');
  let internal = [];
  try {
    internal = acc.length ? list(JSON.parse(show(`${acc[0]}/internal.json`) ?? '[]')) : [];
  } catch {}
  const paths = [...acc, ...list(p.dsl ?? 'tests/acceptance/dsl'), ...list(p.drivers), ...list(p.oracle), ...list(p.frozen), ...list(p.waivers ?? 'tests/waivers.json'), ...internal];
  return {
    seatAgent,
    test: (f) => {
      if (f.startsWith(MEMORY_DIR)) return Boolean(named) && f.startsWith(`${MEMORY_DIR}${named}/`);
      return f.startsWith('.claude/') || f.startsWith('.github/') || isRolePath(f) || paths.some((x) => f === x || f.startsWith(`${x}/`));
    },
  };
}

/** --base/--head from the GitHub event (pull_request or pull_request_target), or null when it is not a pull request. */
function githubRange() {
  try {
    const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
    return pr?.base?.sha && pr?.head?.sha ? { base: pr.base.sha, head: pr.head.sha } : null;
  } catch {
    return null;
  }
}

/**
 * Every commit between the merge base of <base> and <head> that changes a protected path must carry a good signature
 * (git's %G? = G) from a key trusted at <base>: .claude/atdd/allowed_signers (humans) for anything, or, while an agent
 * holds the seat at <base>, .claude/atdd/agent_signers (the operator agent's key) for anything but role paths.
 * A merge commit counts only for what it changes beyond both parents (an evil merge or a conflict resolution).
 */
function verifyCommits(args) {
  const o = options(args, ['--base', '--head']);
  let { base, head = 'HEAD' } = o.values;
  if (o.flags.includes('--github')) {
    const range = githubRange();
    if (!range) {
      console.log('atdd-crew verify-commits: not a pull request event; skipped (protect your main branch with a pull-request rule)');
      return 0;
    }
    ({ base, head } = range);
  }
  if (!base) {
    console.error('usage: atdd-crew verify-commits [target-dir] (--base <ref> [--head <ref>] | --github)');
    return 2;
  }
  const target = targetDir(o.positional[0]);
  const git = (...a) => spawnSync('git', ['-C', target, ...a], { encoding: 'utf8' });
  const show = (rel) => {
    const r = git('show', `${base}:${rel}`);
    return r.status === 0 ? r.stdout : null;
  };
  // Everything that decides trust is read from the base commit, so a branch cannot trust a key it added itself.
  const humans = show(SIGNERS);
  const { seatAgent, test } = protectedAt(show);
  if (humans === null) {
    // An agent seat without signers would let the agent approve with nothing outside this machine checking it.
    if (seatAgent) {
      console.error(`atdd-crew verify-commits: agent "${seatAgent}" holds the seat at ${base} but there is no ${SIGNERS}; commit one (signed) first.`);
      return 1;
    }
    console.log(`atdd-crew verify-commits: no ${SIGNERS} at ${base}; signatures not enforced. Commit one (signed) to turn this on.`);
    return 0;
  }
  const agents = seatAgent ? show(AGENT_SIGNERS) : null;
  const from = git('merge-base', base, head);
  if (from.status !== 0) {
    console.error(`atdd-crew verify-commits: no merge base for ${base} and ${head}: ${from.stderr.trim()}`);
    return 1;
  }
  const dir = mkdtempSync(join(tmpdir(), 'atdd-signers-'));
  try {
    writeFileSync(join(dir, 'humans'), humans);
    writeFileSync(join(dir, 'all'), `${humans}\n${agents ?? ''}`);
    // Only SSH signatures count: GPG and X.509 verification is switched off, so a key in some keyring cannot pass.
    const signedBy = (sha, file) => git('-c', `gpg.ssh.allowedSignersFile=${join(dir, file)}`, '-c', 'gpg.openpgp.program=false', '-c', 'gpg.x509.program=false', 'log', '-1', '--format=%G?', sha).stdout.trim() === 'G';
    const commits = git('rev-list', '--parents', `${from.stdout.trim()}..${head}`);
    if (commits.status !== 0) {
      console.error(`atdd-crew verify-commits: git rev-list failed: ${commits.stderr.trim()}`);
      return 1;
    }
    let bad = 0;
    for (const line of commits.stdout.split('\n').filter(Boolean)) {
      const [sha, ...parents] = line.split(' ');
      const changed = changedBy(git, sha, parents);
      const touched = changed.filter(test);
      if (touched.length === 0) continue;
      const roles = touched.some(isRolePath);
      if (signedBy(sha, 'humans') || (!roles && agents && signedBy(sha, 'all'))) continue;
      bad += 1;
      const subject = git('log', '-1', '--format=%s', sha).stdout.trim();
      const need = roles ? 'a human key (it changes roles)' : `a trusted key${seatAgent ? ' (human or the seat agent)' : ''}`;
      console.error(`atdd-crew verify-commits: ${sha.slice(0, 12)} "${subject}" changes ${touched.slice(0, 3).join(', ')}${touched.length > 3 ? ', ...' : ''} without a signature from ${need}`);
    }
    if (bad === 0) console.log('atdd-crew verify-commits: ok');
    return bad ? 1 : 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Files a commit changes. For a two-parent merge, only what differs from git's own automatic merge of the parents
 * (a conflict resolution or an evil merge), so merging main into a branch does not need a signature by itself.
 */
function changedBy(git, sha, parents) {
  const names = (r) => r.stdout.split('\n').filter(Boolean);
  if (parents.length === 2) {
    const auto = git('merge-tree', '--write-tree', '--no-messages', parents[0], parents[1]).stdout.split('\n')[0].trim();
    if (/^[0-9a-f]{40,64}$/.test(auto)) return names(git('diff', '--no-renames', '--name-only', auto, sha));
  }
  return names(git('diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', ...(parents.length > 1 ? ['-c'] : parents.length === 0 ? ['--root'] : []), sha));
}

/** Splits args into positional args, bare --flags and --name value pairs (for the names given). */
function options(args, valued) {
  const out = { positional: [], flags: [], values: {} };
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i])) out.values[args[i].slice(2)] = args[++i];
    else if (args[i].startsWith('--')) out.flags.push(args[i]);
    else out.positional.push(args[i]);
  }
  return out;
}

const [cmd, ...rest] = process.argv.slice(2);
const FLAGS = { init: ['--force', '--dry-run', '--ref'], 'verify-commits': ['--base', '--head', '--github'] };
const badFlag = rest.find((a) => a.startsWith('-') && !(FLAGS[cmd] ?? []).includes(a));
if (badFlag) {
  console.error(`atdd-crew: unknown option ${badFlag}`);
  process.exitCode = 2;
} else if (cmd === 'init') process.exitCode = init(rest);
else if (cmd === 'doctor') process.exitCode = doctor(rest);
else if (cmd === 'check') process.exitCode = check(rest);
else if (cmd === 'verify-commits') process.exitCode = verifyCommits(rest);
else {
  console.error('usage: atdd-crew <init|doctor|check|verify-commits> [target-dir] [--force] [--dry-run] [--ref <sha>] [--base <ref> [--head <ref>] | --github]');
  process.exitCode = 2;
}
