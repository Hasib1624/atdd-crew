#!/usr/bin/env node
// ATDD guard. Usage: node .claude/atdd/scripts/verify-guard.mjs <check|approve-acceptance> [root] [--yes]
// Every path and pattern comes from <root>/.claude/atdd/config.json (paths.*, guard.*); missing keys use the defaults below.
//   check                 (a) no skipped, focused, todo or fixme tests and no raised timeouts in files matching guard.codeFile
//                             under guard.scanDirs; no skipIf/runIf in acceptance test files unless paths.waivers waives that line;
//                         (b) the acceptance tests, the DSL, the oracle and frozen files match the approved manifest
//                             <acceptanceTests>/.approved.json. Keys: "<path relative to acceptanceTests>" for tests,
//                             "@dsl/<path>", "@oracle/<repo path>", "@frozen/<repo path>". Changing an approved file needs --yes,
//                             a new one does not;
//                         (c) every path in <acceptanceTests>/pending.json exists, is approved and was in the pending snapshot
//                             stored in the manifest (the list may shrink, never grow without an operator approval)
//   approve-acceptance    rewrite the manifest; lists added, changed and removed files; refuses when an approved file changed,
//                         was removed, or the old manifest is unreadable, unless --yes. Needs a terminal, or an agent-held seat
//                         (.claude/atdd/operator-seat.json) plus ATDD_ROLE=orchestrator.
// Grep-level by design: every matching line is reported with file:line. `root` defaults to the nearest directory
// (from the cwd upwards) holding .claude/atdd/config.json. Exit 0 when clean, 1 on a problem, 2 on bad usage.
// Imports only `node:` built-ins.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json'; // { "holder": "human" | "agent", "agent": "<agent name>" }
const APPROVAL_LOG = '.claude/atdd/approvals.log'; // one JSON line per approval
const SKIP_DIRS = new Set(['node_modules', 'dist']);
const DSL_KEY = '@dsl/';
const ORACLE_KEY = '@oracle/';
const FROZEN_KEY = '@frozen/';
const ACC_CONDITIONAL_SKIP = /\b(?:skipIf|runIf)\s*\(/;
const SKIP_PATTERNS = [
  [/\.(?:skip|only|todo|fixme)\b/, 'skip/only/todo/fixme'],
  [/\bx(?:it|test|describe)\s*\(/, 'xit/xtest/xdescribe'],
];
const N = '(\\d[\\d_]*)';
const TIMEOUT_PATTERNS = [
  new RegExp(`\\b(?:testTimeout|hookTimeout|timeout)\\s*:\\s*${N}`), // testTimeout: N, { timeout: N }
  new RegExp(`\\bsetTimeout\\(.*,\\s*${N}\\s*\\)`), // setTimeout(fn, N)
  new RegExp(`^\\s*\\}\\s*,\\s*${N}\\s*\\)\\s*;?\\s*$`), // multi-line it(name, fn, N)
  new RegExp(`\\b(?:it|test)(?:\\.\\w+)*\\(.*,\\s*${N}\\s*\\)\\s*;?\\s*$`), // one-line it(name, fn, N)
];

const DEFAULTS = {
  paths: { acceptanceTests: 'tests/acceptance', dsl: 'tests/acceptance/dsl', oracle: [], frozen: [], waivers: 'tests/waivers.json' },
  guard: { scanDirs: ['tests', 'src'], testFile: '\\.(test|spec)\\.[cm]?[jt]sx?$', codeFile: '\\.[cm]?[jt]sx?$', defaultTimeoutMs: 60000 },
};

const toRel = (root, file) => relative(root, file).split(sep).join('/');
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const snippet = (line) => line.trim().slice(0, 120);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Config with defaults filled in. Throws on unreadable JSON. */
function loadConfig(root) {
  const file = join(root, CONFIG);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const p = { ...DEFAULTS.paths, ...raw.paths };
  const g = { ...DEFAULTS.guard, ...raw.guard };
  const list = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string' && x).map(norm);
  const acc = norm(p.acceptanceTests);
  return {
    acc,
    dsl: norm(p.dsl),
    oracle: list(p.oracle),
    frozen: list(p.frozen),
    waivers: norm(p.waivers),
    scanDirs: list(g.scanDirs),
    testFile: new RegExp(g.testFile),
    codeFile: new RegExp(g.codeFile),
    timeout: Number(g.defaultTimeoutMs),
    manifest: `${acc}/.approved.json`,
    pending: `${acc}/pending.json`, // approved tests whose criterion is not green yet; the project's runner excludes them
  };
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(p, out);
    } else if (entry.isFile()) out.push(p);
  }
  return out;
}

/** Every file at a repo-relative path that is a file, or under it when it is a directory. Missing is fine. */
function filesAt(root, rel) {
  const p = join(root, rel);
  if (!existsSync(p)) return [];
  return statSync(p).isDirectory() ? walk(p) : [p];
}

/** Waivers from the waivers file, each checked for its required fields. */
function loadWaivers(root, cfg, problems) {
  const file = join(root, cfg.waivers);
  if (!existsSync(file)) return [];
  let list;
  try {
    list = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    problems.push(`${cfg.waivers}: not valid JSON (${err.message})`);
    return [];
  }
  if (!Array.isArray(list)) {
    problems.push(`${cfg.waivers}: expected an array of waivers`);
    return [];
  }
  for (const w of list) {
    for (const key of ['file', 'match', 'reason', 'owner', 'date']) {
      if (typeof w?.[key] !== 'string' || w[key].trim() === '') problems.push(`${cfg.waivers}: waiver is missing "${key}" (${JSON.stringify(w)})`);
    }
  }
  return list;
}

/** Rule (a). Returns the number of code files scanned. */
function checkTests(root, cfg, problems) {
  const waivers = loadWaivers(root, cfg, problems);
  const files = cfg.scanDirs.flatMap((d) => filesAt(root, d)).filter((f) => cfg.codeFile.test(f));
  for (const file of files) {
    const rel = toRel(root, file);
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const where = `${rel}:${i + 1}`;
        for (const [re, what] of SKIP_PATTERNS) {
          if (re.test(line)) problems.push(`${where}: ${what} is not allowed in tests (${snippet(line)})`);
        }
        if (rel.startsWith(`${cfg.acc}/`) && cfg.testFile.test(rel) && ACC_CONDITIONAL_SKIP.test(line)) {
          const waived = waivers.some((w) => w.file === rel && line.includes(w.match));
          if (!waived) problems.push(`${where}: skipIf/runIf is not allowed in acceptance tests unless ${cfg.waivers} waives it (${snippet(line)})`);
        }
        for (const re of TIMEOUT_PATTERNS) {
          const m = line.match(re);
          if (m && Number(m[1].replace(/_/g, '')) > cfg.timeout) {
            problems.push(`${where}: timeout ${m[1]} ms is above the project default ${cfg.timeout} ms (raise timeouts in the runner config, not in tests)`);
            break;
          }
        }
      });
  }
  return files.length;
}

/** Manifest key to repo-relative path. */
function keyPath(cfg, key) {
  if (key.startsWith(DSL_KEY)) return `${cfg.dsl}/${key.slice(DSL_KEY.length)}`;
  if (key.startsWith(ORACLE_KEY)) return key.slice(ORACLE_KEY.length);
  if (key.startsWith(FROZEN_KEY)) return key.slice(FROZEN_KEY.length);
  return `${cfg.acc}/${key}`;
}

/** Current sha256 per frozen file, keyed as described in the header, sorted. */
function acceptanceHashes(root, cfg) {
  const hashes = {};
  const dslDir = join(root, cfg.dsl);
  const under = (dir, file) => file === dir || file.startsWith(dir + sep);
  for (const file of filesAt(root, cfg.acc)) {
    const rel = toRel(join(root, cfg.acc), file);
    if (rel === '.approved.json' || rel === 'pending.json') continue; // pending.json changes as criteria go green
    if (under(dslDir, file)) continue; // keyed as @dsl/ below when the DSL sits inside the tests dir
    hashes[rel] = sha256(file);
  }
  for (const file of filesAt(root, cfg.dsl)) hashes[DSL_KEY + toRel(dslDir, file)] = sha256(file);
  for (const [paths, prefix] of [[cfg.oracle, ORACLE_KEY], [cfg.frozen, FROZEN_KEY]]) {
    for (const p of paths) for (const file of filesAt(root, p)) hashes[prefix + toRel(root, file)] = sha256(file);
  }
  return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The approved manifest's files object: null when the file is absent, undefined when unreadable. */
function readApproved(root, cfg) {
  const file = join(root, cfg.manifest);
  if (!existsSync(file)) return null;
  try {
    const files = JSON.parse(readFileSync(file, 'utf8')).files;
    return files && typeof files === 'object' && !Array.isArray(files) ? files : undefined;
  } catch {
    return undefined;
  }
}

/** The pending list recorded in the manifest at approval time. */
function readPendingSnapshot(root, cfg) {
  try {
    const p = JSON.parse(readFileSync(join(root, cfg.manifest), 'utf8')).pending;
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}

/** The current pending.json list, or [] when absent or invalid (check reports invalid). */
function readPendingList(root, cfg) {
  try {
    const p = JSON.parse(readFileSync(join(root, cfg.pending), 'utf8'));
    return Array.isArray(p) ? p.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Rule (c). Every pending path must exist and be approved. */
function checkPending(root, cfg, approved, snapshot, problems) {
  const file = join(root, cfg.pending);
  if (!existsSync(file)) return;
  let list;
  try {
    list = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    problems.push(`${cfg.pending}: not valid JSON (${err.message})`);
    return;
  }
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) {
    problems.push(`${cfg.pending}: expected an array of test paths`);
    return;
  }
  for (const path of list) {
    const key = path.startsWith(`${cfg.acc}/`) ? path.slice(cfg.acc.length + 1) : null;
    if (key === null) problems.push(`${cfg.pending}: ${path} is not under ${cfg.acc}/`);
    else if (!existsSync(join(root, path))) problems.push(`${cfg.pending}: ${path} does not exist`);
    else if (!approved || !Object.hasOwn(approved, key)) problems.push(`${cfg.pending}: ${path} is not approved`);
    else if (!snapshot.includes(path)) problems.push(`${cfg.pending}: ${path} was not pending at approval (re-approve to add it)`);
  }
}

/** Rule (b). Returns the number of frozen files present. */
function checkAcceptance(root, cfg, problems) {
  const current = acceptanceHashes(root, cfg);
  const count = Object.keys(current).length;
  const manifest = join(root, cfg.manifest);
  if (!existsSync(manifest)) {
    if (count > 0) problems.push(`${cfg.acc}: ${count} frozen file(s) but no approved manifest (${cfg.manifest}); run the approve command after review`);
    return count;
  }
  let approved;
  try {
    approved = JSON.parse(readFileSync(manifest, 'utf8')).files;
  } catch (err) {
    problems.push(`${cfg.manifest}: not valid JSON (${err.message})`);
    return count;
  }
  if (!approved || typeof approved !== 'object' || Array.isArray(approved)) {
    problems.push(`${cfg.manifest}: expected a "files" object of path -> sha256`);
    return count;
  }
  for (const [rel, hash] of Object.entries(current)) {
    if (!Object.hasOwn(approved, rel)) problems.push(`${keyPath(cfg, rel)}: added but not approved`);
    else if (approved[rel] !== hash) problems.push(`${keyPath(cfg, rel)}: changed since approval`);
  }
  for (const rel of Object.keys(approved)) {
    if (!Object.hasOwn(current, rel)) problems.push(`${keyPath(cfg, rel)}: removed since approval`);
  }
  checkPending(root, cfg, approved, readPendingSnapshot(root, cfg), problems);
  return count;
}

/** Writes the manifest. Refuses (written: false) when approved files changed or went away, or the manifest is unreadable, without --yes. */
function approveAcceptance(root, cfg, yes) {
  const hashes = acceptanceHashes(root, cfg);
  const approved = readApproved(root, cfg);
  const unreadable = approved === undefined;
  const old = approved ?? {};
  const added = Object.keys(hashes).filter((k) => !Object.hasOwn(old, k));
  const changed = Object.keys(hashes).filter((k) => Object.hasOwn(old, k) && old[k] !== hashes[k]);
  const removed = Object.keys(old).filter((k) => !Object.hasOwn(hashes, k));
  const result = { count: Object.keys(hashes).length, added, changed, removed, unreadable, written: false };
  if ((changed.length > 0 || removed.length > 0 || unreadable) && !yes) return result;
  mkdirSync(join(root, cfg.acc), { recursive: true });
  writeFileSync(join(root, cfg.manifest), `${JSON.stringify({ files: hashes, pending: readPendingList(root, cfg) }, null, 2)}\n`);
  return { ...result, written: true };
}

/** The operator seat. Anything unreadable or unexpected counts as a human seat (the safe case). */
function readSeat(root) {
  try {
    const seat = JSON.parse(readFileSync(join(root, SEAT), 'utf8'));
    return seat?.holder === 'agent' && typeof seat.agent === 'string' && seat.agent ? seat : { holder: 'human' };
  } catch {
    return { holder: 'human' };
  }
}

/** Nearest directory at or above `from` that holds the config file; `from` itself when none does. */
function findRoot(from) {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG))) return d;
    if (dirname(d) === d) return resolve(from);
  }
}

function run(argv) {
  const yes = argv.includes('--yes');
  const [cmd = 'check', rootArg] = argv.filter((a) => a !== '--yes');
  const root = rootArg ? resolve(rootArg) : findRoot(process.cwd());
  if (cmd !== 'check' && cmd !== 'approve-acceptance') {
    console.error('usage: node .claude/atdd/scripts/verify-guard.mjs <check|approve-acceptance> [root] [--yes]');
    return 2;
  }
  let cfg;
  try {
    cfg = loadConfig(root);
  } catch (err) {
    console.error(`guard: ${CONFIG}: ${err.message}`);
    return 2;
  }
  if (cmd === 'approve-acceptance') {
    // A human runs this from a terminal. Without one, the seat must be held by an agent and the caller must say it is
    // the orchestrator (ATDD_ROLE=orchestrator), so a worker cannot re-baseline by accident.
    // The tests opt out of the terminal check with GUARD_APPROVE_NO_TTY=1.
    const interactive = process.stdin.isTTY || process.env.GUARD_APPROVE_NO_TTY === '1';
    const seat = readSeat(root);
    if (!interactive) {
      if (seat.holder !== 'agent') {
        console.error(`guard: approve-acceptance needs an interactive terminal unless an agent holds the operator seat (${SEAT})`);
        return 2;
      }
      if (process.env.ATDD_ROLE !== 'orchestrator') {
        console.error('guard: with an agent operator, only the orchestrator runs approve-acceptance: set ATDD_ROLE=orchestrator (workers and reviewers must not)');
        return 2;
      }
    }
    const r = approveAcceptance(root, cfg, yes);
    if (r.written) {
      const pending = readPendingList(root, cfg);
      console.log(`guard: pending snapshot: ${pending.length === 0 ? '(none)' : pending.join(', ')}`);
    }
    for (const [label, list] of [['added', r.added], ['changed', r.changed], ['removed', r.removed]]) {
      for (const k of list) console.log(`guard: ${label}: ${keyPath(cfg, k)}`);
    }
    if (!r.written) {
      if (r.unreadable) console.error(`guard: ${cfg.manifest} is unreadable; rerun with --yes to replace it`);
      else console.error('guard: previously approved file(s) changed or removed; check that is intended, then rerun with --yes');
      return 1;
    }
    const by = interactive && process.stdin.isTTY ? 'operator' : process.env.ATDD_ROLE ?? 'test';
    const holder = by === 'operator' ? 'human' : seat.holder === 'agent' ? seat.agent : 'human';
    mkdirSync(join(root, dirname(APPROVAL_LOG)), { recursive: true });
    appendFileSync(
      join(root, APPROVAL_LOG),
      `${JSON.stringify({ at: new Date().toISOString(), by, seat: seat.holder, holder, yes, added: r.added, changed: r.changed, removed: r.removed })}\n`,
    );
    console.log(`guard: approved ${r.count} file(s) into ${cfg.manifest} (logged in ${APPROVAL_LOG})`);
    return 0;
  }
  const problems = [];
  const scanned = checkTests(root, cfg, problems);
  const accepted = checkAcceptance(root, cfg, problems);
  if (problems.length > 0) {
    for (const p of problems) console.error(`guard: ${p}`);
    return 1;
  }
  console.log(`guard: ok (${scanned} code file(s) scanned; ${accepted} frozen file(s) match approval)`);
  return 0;
}

process.exitCode = run(process.argv.slice(2));
