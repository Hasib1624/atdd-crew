#!/usr/bin/env node
// ATDD guard. Usage: node .claude/atdd/scripts/verify-guard.mjs <check|approve-acceptance> [root] [--yes] [--strict]
// --strict (CI): a missing config.json or approved manifest is a problem, so deleting them does not pass.
// Every path and pattern comes from <root>/.claude/atdd/config.json (paths.*, guard.*); missing keys use the defaults below.
//   check                 (a) no skipped, focused, todo or fixme tests and no raised timeouts in files matching guard.codeFile
//                             under guard.scanDirs; no skipIf/runIf in acceptance test files unless paths.waivers waives that line;
//                         (b) the acceptance tests, the DSL, the oracle and frozen files match the approved manifest
//                             .claude/atdd/approved.json (a fixed path, so editing config.json cannot move it). Keys: "<path relative to acceptanceTests>" for tests,
//                             "@dsl/<path>", "@oracle/<repo path>", "@frozen/<repo path>". Changing an approved file needs --yes,
//                             a new one does not. The guard's own inputs (config.json, the waivers file, its scripts,
//                             roles.yaml, the kit's agents and skills, the seat hook in settings.json and the npm
//                             scripts behind the test commands, followed through, with the runner settings in
//                             package.json) are frozen too,
//                             under the manifest's "guard" object, so retargeting a path or adding a waiver fails the check;
//                         (c) every path in <acceptanceTests>/pending.json exists, is approved and was in the pending snapshot
//                             stored in the manifest (the list may shrink, never grow without an operator approval)
//   approve-acceptance    rewrite the manifest; lists added, changed and removed files; refuses when an approved file changed,
//                         was removed, or the old manifest is unreadable, unless --yes. Needs a terminal (the human), or an
//                         agent-held seat (.claude/atdd/operator-seat.json); which agent may run it is checked by seat-hook.mjs.
// Grep-level by design: every matching line is reported with file:line. `root` defaults to the nearest directory
// (from the cwd upwards) holding .claude/atdd/config.json. Exit 0 when clean, 1 on a problem, 2 on bad usage.
// Imports only `node:` built-ins.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';

const posixJoin = (...p) => posix.normalize(posix.join(...p));

const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json'; // { "holder": "human" | "agent", "agent": "<agent name>" }
const APPROVAL_LOG = '.claude/atdd/approvals.log'; // one JSON line per approval
const MANIFEST = '.claude/atdd/approved.json';
const SKIP_DIRS = new Set(['node_modules', 'dist']);
const DSL_KEY = '@dsl/';
const DRIVERS_KEY = '@drivers/';
const INTERNAL_KEY = '@internal/';
// Import specifiers in a test file: `from '…'`, `import '…'`, `import('…')`, `require('…')`.
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
const ORACLE_KEY = '@oracle/';
const FROZEN_KEY = '@frozen/';
const GUARD_KEY = '@guard/';
const ACC_CONDITIONAL_SKIP = /\b(?:skipIf|runIf)\s*\(/;
const LITERAL_SKIP = /\b(?:skipIf\s*\(\s*(?:true|1|!0)\s*\)|runIf\s*\(\s*(?:false|0|!1)\s*\))/; // a skip dressed as a condition
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\//;
const SKIP_PATTERNS = [
  [/\.(?:skip|only|todo|fixme)\b/, 'skip/only/todo/fixme'],
  [/\bx(?:it|test|describe)\s*\(/, 'xit/xtest/xdescribe'],
  [/\[\s*['"`](?:skip|only|todo|fixme)['"`]\s*\]/, "it['skip'] style skip/only/todo/fixme"],
];
// A number as a test may write it: 60_000, 6e5, 1.5e4, Infinity, Number.MAX_SAFE_INTEGER.
const N = '(\\d[\\d_]*(?:\\.\\d+)?(?:[eE]\\+?\\d+)?|Infinity|Number\\.(?:MAX_SAFE_INTEGER|MAX_VALUE|POSITIVE_INFINITY))';
const toNumber = (n) => (n.startsWith('Number.') ? Infinity : Number(n.replace(/_/g, '')));
// [pattern, whether 0 means "no timeout at all"] (it does for a test's timeout, not for setTimeout(fn, 0)).
const TIMEOUT_PATTERNS = [
  [new RegExp(`\\b(?:testTimeout|hookTimeout)\\s*:\\s*${N}`), true], // testTimeout: N (0 turns it off)
  [new RegExp(`\\btimeout\\s*:\\s*${N}`), false], // { timeout: N } (0 is also an HTTP client's "no timeout")
  [new RegExp(`\\b(?:this|jest|vi|test)\\.(?:timeout|setTimeout)\\(\\s*${N}\\s*\\)`), true], // this.timeout(N), jest.setTimeout(N)
  [new RegExp(`\\bsetTimeout\\(.*,\\s*${N}\\s*\\)`), false], // setTimeout(fn, N)
  [new RegExp(`^\\s*\\}\\s*,\\s*${N}\\s*\\)\\s*;?\\s*$`), true], // multi-line it(name, fn, N)
  [new RegExp(`\\b(?:it|test)(?:\\.\\w+)*\\(.*,\\s*${N}\\s*\\)\\s*;?\\s*$`), true], // one-line it(name, fn, N)
];
// Test runner config files at the repo root: one can drop the acceptance tests from the run, so CI wants them frozen.
// Kept in step with doctor's copy in bin/atdd-crew.mjs by a test. A runner's settings inside package.json are frozen
// apart (RUNNER_KEYS).
const RUNNER_CONFIG = /^(?:(?:vitest|jest|playwright|cypress|vite|mocha|ava)\.(?:config|workspace)|karma\.conf)\.(?:[cm]?[jt]s|json)$|^\.mocharc(?:\.[cm]?[jt]s|\.json|\.ya?ml)?$/;

const DEFAULTS = {
  paths: { acceptanceTests: 'tests/acceptance', dsl: 'tests/acceptance/dsl', drivers: '', oracle: [], frozen: [], waivers: 'tests/waivers.json' },
  guard: { scanDirs: ['tests', 'src'], testFile: '\\.(test|spec)\\.[cm]?[jt]sx?$', codeFile: '\\.[cm]?[jt]sx?$', defaultTimeoutMs: 60000 },
};

const toRel = (root, file) => relative(root, file).split(sep).join('/');
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const snippet = (line) => line.trim().slice(0, 120);
// Text files hash with LF line endings, so a Windows checkout (CRLF) and a Linux CI run agree; binary files hash as is.
const sha256 = (file) => {
  const bytes = readFileSync(file);
  const data = bytes.includes(0) ? bytes : Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return createHash('sha256').update(data).digest('hex');
};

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
    drivers: p.drivers ? norm(p.drivers) : '', // protocol drivers behind the DSL; '' = they live inside paths.dsl
    internal: `${acc}/internal.json`, // unit tests of `internal` criteria, frozen like acceptance tests
    oracle: list(p.oracle),
    frozen: list(p.frozen),
    waivers: norm(p.waivers),
    scanDirs: list(g.scanDirs),
    testFile: new RegExp(g.testFile),
    codeFile: new RegExp(g.codeFile),
    timeout: Number(g.defaultTimeoutMs),
    manifest: MANIFEST,
    runnerCommands: [raw.commands?.test, raw.commands?.acceptance, raw.commands?.acceptancePending],
    pending: `${acc}/pending.json`, // approved tests whose criterion is not green yet; the project's runner excludes them
  };
}

const symlinks = new Set(); // links are neither followed nor hashed, so each one found is reported

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(p, out);
    } else if (entry.isFile()) out.push(p);
    else if (entry.isSymbolicLink()) symlinks.add(p);
  }
  return out;
}

/** Every file at a repo-relative path that is a file, or under it when it is a directory. Missing is fine. */
function filesAt(root, rel) {
  const p = join(root, rel);
  if (!existsSync(p)) return [];
  if (lstatSync(p).isSymbolicLink()) {
    symlinks.add(p);
    return [];
  }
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

/** Rule (a). Returns the number of code files scanned. Only test code is checked: test files, files in a test folder
 * and anything under the acceptance tests, DSL, oracle or frozen paths; `.skip` or a long timeout in app code is fine. */
function checkTests(root, cfg, problems) {
  const waivers = loadWaivers(root, cfg, problems);
  const testRoots = [cfg.acc, cfg.dsl, ...cfg.oracle, ...cfg.frozen];
  const isTestCode = (rel) => cfg.testFile.test(rel) || TEST_DIR.test(rel) || testRoots.some((t) => rel === t || rel.startsWith(`${t}/`));
  // The test paths are scanned even when guard.scanDirs leaves them out, so moving the tests cannot hide a skip.
  const dirs = [...new Set([...cfg.scanDirs, ...testRoots, cfg.drivers].filter(Boolean))];
  const files = [...new Set(dirs.flatMap((d) => filesAt(root, d)))].filter((f) => cfg.codeFile.test(f) && isTestCode(toRel(root, f)));
  const inDir = (rel, d) => Boolean(d) && (rel === d || rel.startsWith(`${d}/`));
  const isAcceptanceTest = (rel) => inDir(rel, cfg.acc) && cfg.testFile.test(rel) && !inDir(rel, cfg.dsl) && !inDir(rel, cfg.drivers);
  // A test may import the DSL, the oracle and its siblings in the tests folder, but not the drivers behind the DSL.
  const importable = [cfg.dsl, ...cfg.oracle, cfg.acc].filter(Boolean);
  const blocked = (target) => inDir(target, cfg.drivers);
  for (const file of files) {
    const rel = toRel(root, file);
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const where = `${rel}:${i + 1}`;
        for (const [re, what] of SKIP_PATTERNS) {
          if (re.test(line)) problems.push(`${where}: ${what} is not allowed in tests (${snippet(line)})`);
        }
        if (LITERAL_SKIP.test(line)) problems.push(`${where}: skipIf/runIf with a constant always skips; this is a skip (${snippet(line)})`);
        else if (rel.startsWith(`${cfg.acc}/`) && cfg.testFile.test(rel) && ACC_CONDITIONAL_SKIP.test(line)) {
          const waived = waivers.some((w) => w.file === rel && line.includes(w.match));
          if (!waived) problems.push(`${where}: skipIf/runIf is not allowed in acceptance tests unless ${cfg.waivers} waives it (${snippet(line)})`);
        }
        if (isAcceptanceTest(rel)) {
          for (const [, spec] of line.matchAll(IMPORT)) {
            if (!/^[./]/.test(spec)) continue; // a package (the test runner, assertion helpers) is fine
            const target = norm(posixJoin(dirname(rel), spec));
            if (blocked(target) || !importable.some((t) => inDir(target, t))) {
              problems.push(`${where}: imports ${spec}; acceptance tests reach the system only through the DSL (${cfg.dsl}) and oracle, not app code or drivers`);
            }
          }
        }
        for (const [re, zeroIsNone] of TIMEOUT_PATTERNS) {
          const m = line.match(re);
          const ms = m ? toNumber(m[1]) : NaN;
          if (m && (ms > cfg.timeout || (zeroIsNone && ms === 0))) {
            problems.push(`${where}: timeout ${m[1]} ms ${ms === 0 ? 'turns the timeout off' : `is above the project default ${cfg.timeout} ms`} (raise timeouts in the runner config, not in tests)`);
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
  if (key.startsWith(DRIVERS_KEY)) return `${cfg.drivers}/${key.slice(DRIVERS_KEY.length)}`;
  if (key.startsWith(INTERNAL_KEY)) return key.slice(INTERNAL_KEY.length);
  if (key.startsWith(ORACLE_KEY)) return key.slice(ORACLE_KEY.length);
  if (key.startsWith(FROZEN_KEY)) return key.slice(FROZEN_KEY.length);
  if (key.startsWith(GUARD_KEY)) return key.slice(GUARD_KEY.length); // may end in #part for a piece of a file
  return `${cfg.acc}/${key}`;
}

/** Current sha256 per frozen file, keyed as described in the header, sorted. */
function acceptanceHashes(root, cfg) {
  const hashes = {};
  const dslDir = join(root, cfg.dsl);
  const driversDir = cfg.drivers ? join(root, cfg.drivers) : null;
  const under = (dir, file) => Boolean(dir) && (file === dir || file.startsWith(dir + sep));
  for (const file of filesAt(root, cfg.acc)) {
    const rel = toRel(join(root, cfg.acc), file);
    if (rel === 'pending.json') continue; // pending.json changes as criteria go green
    if (under(dslDir, file) || under(driversDir, file)) continue; // keyed as @dsl/ and @drivers/ below
    hashes[rel] = sha256(file);
  }
  for (const file of filesAt(root, cfg.dsl)) if (!under(driversDir, file)) hashes[DSL_KEY + toRel(dslDir, file)] = sha256(file);
  if (driversDir) for (const file of filesAt(root, cfg.drivers)) hashes[DRIVERS_KEY + toRel(driversDir, file)] = sha256(file);
  for (const rel of readInternalList(root, cfg)) {
    const file = join(root, rel);
    if (existsSync(file) && statSync(file).isFile()) hashes[INTERNAL_KEY + rel] = sha256(file);
  }
  for (const [paths, prefix] of [[cfg.oracle, ORACLE_KEY], [cfg.frozen, FROZEN_KEY]]) {
    for (const p of paths) for (const file of filesAt(root, p)) hashes[prefix + toRel(root, file)] = sha256(file);
  }
  return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// What decides how the guard and the crew behave, frozen with the tests: changing any of it needs a re-approval.
// Only the kit's own pieces (its six agents among them), so adding your own agent, skill or permission does not need one. The seat file is
// left out on purpose: the human moves the seat by hand, and CI's verify-commits covers who changed it.
const GUARDED = ['.claude/atdd/scripts', '.claude/atdd/roles.yaml', '.claude/skills/acceptance-tdd', '.claude/skills/acceptance-tdd-batch'];
const KIT_AGENTS = ['product', 'qa', 'dev-planner', 'dev', 'framework-expert', 'operator'].map((a) => `.claude/agents/${a}.md`);
const SETTINGS = '.claude/settings.json';
const hashText = (text) => createHash('sha256').update(text).digest('hex');

/** The parts of settings.json that enforce the kit: the seat hook and the manifest deny rules. */
function settingsPart(root) {
  const s = JSON.parse(readFileSync(join(root, SETTINGS), 'utf8'));
  const hooks = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].map((e) => (s.hooks?.[e] ?? []).filter((g) => JSON.stringify(g).includes('seat-hook')));
  const deny = (s.permissions?.deny ?? []).filter((d) => String(d).includes('approved.json'));
  return JSON.stringify({ hooks, deny });
}

// Test runner settings that can live inside package.json (e.g. jest's testPathIgnorePatterns).
const RUNNER_KEYS = ['jest', 'vitest', 'mocha', 'ava', 'c8', 'nyc'];

// A shell command that runs package scripts: a package manager, or an npm-run-all / concurrently style runner.
const RUNNER = /\b(?:npm|yarn|pnpm|bun|npx|run-s|run-p|npm-run-all|concurrently)\b/;
// A command that clearly names a script to run (`npm run x`, `npm test`, `yarn run x`), so finding none is a problem.
const NAMES_SCRIPT = /\b(?:npm|yarn|pnpm|bun)\b[^;&|\n]*\s(?:run|run-script|test|start)\b/;

/** Script names a command runs: every word of a runner segment that is a key in `scripts` (flags skipped, `npm:`
 * prefixes and quotes dropped, `x:*` globs expanded), so `npm run -s x`, `npm --prefix . run x`, `yarn --silent x`,
 * `pnpm -r run x`, `run-s x` and `concurrently "npm:x"` all count. Over-matching only freezes more. */
function scriptsIn(cmd, scripts) {
  const names = [];
  for (const seg of String(cmd ?? '').split(/&&|\|\||[;|\n&]/)) {
    if (!RUNNER.test(seg)) continue;
    for (const raw of seg.trim().split(/\s+/)) {
      const word = raw.replace(/^['"]|['"]$/g, '').replace(/^npm:/, '');
      if (!word || word.startsWith('-')) continue;
      if (word.includes('*')) {
        const glob = new RegExp(`^${word.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
        names.push(...Object.keys(scripts).filter((k) => glob.test(k)));
      } else if (typeof scripts[word] === 'string') names.push(word);
    }
  }
  return names;
}

/** The npm scripts the test commands run, the scripts those call, their pre/post hooks, and the runner settings in
 * package.json: an `exit 0` anywhere in that chain passes everything. `unresolved` lists commands that name a script
 * the guard cannot find (it would freeze nothing behind them). */
function runnerScripts(root, commands) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return { hashes: {}, unresolved: [] };
  }
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const hashes = {};
  const seen = new Set();
  const follow = (cmd) => {
    for (const name of scriptsIn(cmd, scripts)) {
      for (const n of [`pre${name}`, name, `post${name}`]) {
        if (seen.has(n) || typeof scripts[n] !== 'string') continue;
        seen.add(n);
        hashes[`${GUARD_KEY}package.json#scripts.${n}`] = hashText(scripts[n]);
        follow(scripts[n]);
      }
    }
  };
  commands.forEach(follow);
  for (const k of RUNNER_KEYS) if (Object.hasOwn(pkg, k)) hashes[`${GUARD_KEY}package.json#${k}`] = hashText(JSON.stringify(pkg[k]));
  const unresolved = commands.filter((c) => NAMES_SCRIPT.test(String(c ?? '')) && scriptsIn(c, scripts).length === 0);
  return { hashes, unresolved };
}

/** Current sha256 of the guard's own inputs: config.json, the waivers file, the kit's agents, skills, scripts and roles,
 * the enforcing part of settings.json, and the npm scripts behind commands.test and commands.acceptance. */
function guardHashes(root, cfg) {
  const hashes = {};
  for (const rel of [CONFIG, cfg.waivers, ...GUARDED, ...KIT_AGENTS]) for (const file of filesAt(root, rel)) hashes[GUARD_KEY + toRel(root, file)] = sha256(file);
  if (existsSync(join(root, SETTINGS))) {
    try {
      hashes[`${GUARD_KEY}${SETTINGS}#seat-hook`] = hashText(settingsPart(root));
    } catch {
      hashes[`${GUARD_KEY}${SETTINGS}#seat-hook`] = 'unreadable';
    }
  }
  Object.assign(hashes, runnerScripts(root, cfg.runnerCommands).hashes);
  return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Added, changed and removed keys between an approved and a current hash map. */
function diff(old, now) {
  return {
    added: Object.keys(now).filter((k) => !Object.hasOwn(old, k)),
    changed: Object.keys(now).filter((k) => Object.hasOwn(old, k) && old[k] !== now[k]),
    removed: Object.keys(old).filter((k) => !Object.hasOwn(now, k)),
  };
}

/** The guard object recorded at approval; {} for a manifest from before it existed. */
function readGuardSnapshot(root, cfg) {
  try {
    const g = JSON.parse(readFileSync(join(root, cfg.manifest), 'utf8')).guard;
    return g && typeof g === 'object' && !Array.isArray(g) ? g : {};
  } catch {
    return {};
  }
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

/** Repo paths listed in <acceptanceTests>/internal.json (unit tests of internal criteria); [] when absent or invalid. */
function readInternalList(root, cfg) {
  try {
    const p = JSON.parse(readFileSync(join(root, cfg.internal), 'utf8'));
    return Array.isArray(p) ? p.filter((x) => typeof x === 'string').map(norm) : [];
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

/** Rule (b). Returns the number of frozen files present. `strict` (CI): a missing manifest is always a problem. */
function checkAcceptance(root, cfg, problems, strict) {
  const current = acceptanceHashes(root, cfg);
  const count = Object.keys(current).length;
  const manifest = join(root, cfg.manifest);
  if (!existsSync(manifest)) {
    if (count > 0) problems.push(`${cfg.acc}: ${count} frozen file(s) but no approved manifest (${cfg.manifest}); run the approve command after review`);
    else if (strict) problems.push(`${cfg.manifest}: missing; nothing is frozen. Run the approve command once, even with no tests yet`);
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
  const g = diff(readGuardSnapshot(root, cfg), guardHashes(root, cfg));
  for (const k of g.added) problems.push(`${keyPath(cfg, k)}: not frozen yet; re-approve to freeze the guard's config`);
  for (const k of g.changed) problems.push(`${keyPath(cfg, k)}: changed since approval`);
  for (const k of g.removed) problems.push(`${keyPath(cfg, k)}: removed since approval`);
  checkPending(root, cfg, approved, readPendingSnapshot(root, cfg), problems);
  for (const c of runnerScripts(root, cfg.runnerCommands).unresolved) problems.push(`package.json: the test command "${c}" runs a script that is not in package.json, so nothing behind it is frozen`);
  for (const rel of readInternalList(root, cfg)) if (!existsSync(join(root, rel))) problems.push(`${cfg.internal}: ${rel} does not exist`);
  return count;
}

/** Writes the manifest. Refuses (written: false) when approved files changed or went away, or the manifest is unreadable, without --yes. */
function approveAcceptance(root, cfg, yes) {
  const hashes = acceptanceHashes(root, cfg);
  const approved = readApproved(root, cfg);
  const unreadable = approved === undefined;
  const guard = guardHashes(root, cfg);
  const f = diff(approved ?? {}, hashes);
  const g = diff(unreadable ? {} : readGuardSnapshot(root, cfg), guard);
  const [added, changed, removed] = ['added', 'changed', 'removed'].map((k) => [...f[k], ...g[k]]);
  // A driver decides no expected value, but it can stub the system and turn a red test green, so it needs --yes too.
  const driversOnly = [...changed, ...removed].length > 0 && [...changed, ...removed].every((k) => k.startsWith(DRIVERS_KEY));
  const result = { count: Object.keys(hashes).length, added, changed, removed, unreadable, driversOnly, written: false };
  if ((changed.length > 0 || removed.length > 0 || unreadable) && !yes) return result;
  mkdirSync(join(root, dirname(cfg.manifest)), { recursive: true });
  writeFileSync(join(root, cfg.manifest), `${JSON.stringify({ files: hashes, guard, pending: readPendingList(root, cfg) }, null, 2)}\n`);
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
  const strict = argv.includes('--strict');
  const [cmd = 'check', rootArg] = argv.filter((a) => a !== '--yes' && a !== '--strict');
  const root = rootArg ? resolve(rootArg) : findRoot(process.cwd());
  if (cmd !== 'check' && cmd !== 'approve-acceptance') {
    console.error('usage: node .claude/atdd/scripts/verify-guard.mjs <check|approve-acceptance> [root] [--yes] [--strict]');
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
    // The operator seat decides. A human approves from a terminal. Without one, an agent must hold the seat; that the
    // caller IS that agent is checked by the PreToolUse hook (seat-hook.mjs), which knows the calling agent's type.
    const terminal = Boolean(process.stdin.isTTY);
    const seat = readSeat(root);
    if (!terminal && seat.holder !== 'agent') {
      console.error(`guard: approve-acceptance needs a terminal: the human holds the operator seat (${SEAT}). Run it yourself, in a terminal.`);
      return 2;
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
      else if (r.driversOnly) console.error('guard: driver(s) changed; run the acceptance suite before and after (it must pass and fail exactly as before), then rerun with --yes');
      else console.error('guard: previously approved file(s) changed or removed; check that is intended, then rerun with --yes');
      return 1;
    }
    // A claim, not proof: anything can fake a terminal (`script`). Who really approved is settled by verify-commits in CI.
    const by = terminal ? 'terminal' : seat.agent;
    mkdirSync(join(root, dirname(APPROVAL_LOG)), { recursive: true });
    appendFileSync(
      join(root, APPROVAL_LOG),
      `${JSON.stringify({ at: new Date().toISOString(), by, seat: seat.holder, yes, added: r.added, changed: r.changed, removed: r.removed })}\n`,
    );
    console.log(`guard: approved ${r.count} file(s) into ${cfg.manifest} (logged in ${APPROVAL_LOG})`);
    return 0;
  }
  const problems = [];
  const report = () => {
    for (const link of [...symlinks].sort()) problems.push(`${toRel(root, link)}: symbolic link; the guard neither scans nor freezes it (replace it with the file)`);
  };
  if (strict && !existsSync(join(root, CONFIG))) problems.push(`${CONFIG}: missing; CI needs the kit installed`);
  const scanned = checkTests(root, cfg, problems);
  const accepted = checkAcceptance(root, cfg, problems, strict);
  // CI: a runner config nobody froze can exclude the acceptance tests, and the suite then passes by running none.
  if (strict) {
    for (const f of readdirSync(root)) {
      if (RUNNER_CONFIG.test(f) && !cfg.frozen.includes(f)) problems.push(`${f}: test runner config not in paths.frozen; it can drop the acceptance tests from the run (add it to paths.frozen and approve)`);
    }
  }
  report();
  if (problems.length > 0) {
    for (const p of problems) console.error(`guard: ${p}`);
    return 1;
  }
  console.log(`guard: ok (${scanned} code file(s) scanned; ${accepted} frozen file(s) match approval)`);
  return 0;
}

process.exitCode = run(process.argv.slice(2));
