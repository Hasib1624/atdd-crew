// Tests for template/.claude/atdd/scripts/verify-guard.mjs (node:test). Each case runs the script on a temp tree
// with its own .claude/atdd/config.json.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'template/.claude/atdd/scripts/verify-guard.mjs');
const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

// A layout with a DSL outside the tests dir, oracle files and a frozen perf dir, to exercise every config key.
const LAYOUT = {
  paths: {
    dsl: 'packages/test-helpers/src/acceptance',
    oracle: ['packages/test-helpers/src/golden.ts', 'fixtures'],
    frozen: ['perf', 'budgets.json'],
  },
  guard: { scanDirs: ['tests', 'packages', 'perf'] },
};

function fixtureRoot(config = LAYOUT) {
  const r = mkdtempSync(join(tmpdir(), 'atdd-guard-'));
  roots.push(r);
  if (config) write(r, '.claude/atdd/config.json', JSON.stringify(config));
  return r;
}

function write(root, rel, text) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const MANIFEST = '.claude/atdd/approved.json';
const SEAT = '.claude/atdd/operator-seat.json';
const AGENT_SEAT = '{"holder":"agent","agent":"operator"}';

// Runs without a terminal, so approvals need an agent-held seat; one is written when the fixture has none.
function guard(root, ...args) {
  if (args[0] === 'approve-acceptance' && !existsSync(join(root, SEAT))) write(root, SEAT, AGENT_SEAT);
  const r = spawnSync(process.execPath, [SCRIPT, ...args, root], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const CLEAN_TEST = 'import { it } from "vitest";\nit("works", () => {});\n';

describe('approve-acceptance follows the operator seat', () => {
  // The old test-only and role overrides must not open the door any more.
  const noTty = (seat) => {
    const root = fixtureRoot(null);
    if (seat) write(root, SEAT, seat);
    const r = spawnSync(process.execPath, [SCRIPT, 'approve-acceptance', root], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GUARD_APPROVE_NO_TTY: '1', ATDD_ROLE: 'orchestrator' },
    });
    return { ...r, root };
  };

  it('refuses without a terminal when the seat is human, missing or unreadable, whatever the environment says', () => {
    for (const seat of ['{"holder":"human"}', undefined, '{not json', '{"holder":"agent"}']) {
      const r = noTty(seat);
      assert.equal(r.status, 2, String(seat));
      assert.match(r.stderr, /terminal/);
    }
  });

  it('lets an agent-held seat approve without a terminal and logs the seat agent', () => {
    const r = noTty(AGENT_SEAT);
    assert.equal(r.status, 0, r.stderr);
    const log = JSON.parse(readFileSync(join(r.root, '.claude/atdd/approvals.log'), 'utf8').trim().split('\n').at(-1));
    assert.equal(log.by, 'operator');
    assert.equal(log.seat, 'agent');
  });
});

describe('the guard freezes its own config', () => {
  const approved = () => {
    const root = fixtureRoot({ paths: { waivers: 'tests/waivers.json' } });
    write(root, 'tests/acceptance/a.test.ts', CLEAN_TEST);
    write(root, 'tests/waivers.json', '[]\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    assert.equal(guard(root, 'check').status, 0);
    return root;
  };

  it('keeps the manifest at a fixed path', () => {
    const root = approved();
    assert.ok(existsSync(join(root, MANIFEST)));
  });

  it('fails when config.json changes after approval', () => {
    const root = approved();
    write(root, '.claude/atdd/config.json', JSON.stringify({ paths: { waivers: 'tests/waivers.json' }, guard: { defaultTimeoutMs: 999999 } }));
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /\.claude\/atdd\/config\.json: changed since approval/);
  });

  it('fails when config.json points the acceptance tests somewhere empty', () => {
    const root = approved();
    mkdirSync(join(root, 'empty'));
    write(root, '.claude/atdd/config.json', JSON.stringify({ paths: { acceptanceTests: 'empty', dsl: 'empty/dsl', waivers: 'tests/waivers.json' } }));
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /config\.json: changed since approval/);
  });

  it('fails when the waivers file changes after approval', () => {
    const root = approved();
    write(root, 'tests/waivers.json', JSON.stringify([{ file: 'x', match: 'y', reason: 'r', owner: 'o', date: 'd' }]));
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /tests\/waivers\.json: changed since approval/);
  });

  it('re-approval with --yes accepts a config change', () => {
    const root = approved();
    write(root, '.claude/atdd/config.json', JSON.stringify({ paths: { waivers: 'tests/waivers.json' }, guard: { defaultTimeoutMs: 1000 } }));
    assert.equal(guard(root, 'approve-acceptance').status, 1);
    assert.equal(guard(root, 'approve-acceptance', '--yes').status, 0);
    assert.equal(guard(root, 'check').status, 0);
  });
});

describe('conditional skips in acceptance tests', () => {
  const skipLine = 'it.skipIf(process.platform !== "linux")("linux only", () => {});\n';
  const waiver = { file: 'tests/acceptance/a.test.ts', match: 'skipIf(process.platform', reason: 'Linux-only sub-case', owner: 'someone', date: '2026-11-04' };

  it('flags skipIf under tests/acceptance without a waiver', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', skipLine);
    const r = guard(root, 'check');
    assert.equal(r.status, 1);
    assert.match(r.out, /tests\/acceptance\/a\.test\.ts:1: skipIf\/runIf is not allowed in acceptance tests/);
  });

  it('allows the same skipIf when tests/waivers.json waives that file and line', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', skipLine);
    write(root, 'tests/waivers.json', JSON.stringify([waiver]));
    // The file is not yet approved, so the run fails on the manifest, never on the skip.
    assert.doesNotMatch(guard(root, 'check').out, /skipIf\/runIf/);
  });

  it('rejects a waiver without a reason, owner or date', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', skipLine);
    write(root, 'tests/waivers.json', JSON.stringify([{ file: waiver.file, match: waiver.match }]));
    const r = guard(root, 'check');
    assert.equal(r.status, 1);
    assert.match(r.out, /waiver is missing "reason"/);
  });

  it('still allows skipIf outside tests/acceptance (platform gating)', () => {
    const root = fixtureRoot();
    write(root, 'tests/repo/a.test.ts', skipLine);
    assert.equal(guard(root, 'check').status, 0);
  });
});

describe('scan of tests/ for skipped, focused and raised tests', () => {
  it('passes a clean tests tree', () => {
    const root = fixtureRoot();
    write(root, 'tests/repo/a.test.ts', CLEAN_TEST);
    const r = guard(root, 'check');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /guard: ok/);
  });

  for (const line of [
    'it.skip("a", () => {});',
    'describe.only("a", () => {});',
    'test.todo("a");',
    'xit("a", () => {});',
    'xdescribe("a", () => {});',
    'test.fixme("a", () => {});',
  ]) {
    it(`flags ${line.split('(')[0]}`, () => {
      const root = fixtureRoot();
      write(root, 'tests/repo/a.test.ts', `${line}\n`);
      const r = guard(root, 'check');
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /guard: tests\/repo\/a\.test\.ts:1: /);
    });
  }

  it('flags a raised per-test timeout on the closing line of a multi-line test', () => {
    const root = fixtureRoot();
    write(root, 'tests/launcher/a.test.ts', 'it("slow", async () => {\n  await x();\n}, 120_000);\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /tests\/launcher\/a\.test\.ts:3: timeout 120_000 ms/);
  });

  it('flags a raised per-test timeout on a one-line test', () => {
    const root = fixtureRoot();
    write(root, 'tests/repo/a.test.ts', 'it("slow", () => {}, 90000);\n');
    assert.equal(guard(root, 'check').status, 1);
  });

  it('flags testTimeout, object-form timeout and setTimeout above the default', () => {
    for (const text of ['testTimeout: 90_000,', 'it("x", () => {}, { timeout: 90000 });', 'setTimeout(r, 90000);']) {
      const root = fixtureRoot();
      write(root, 'tests/repo/a.test.ts', `${text}\n`);
      const r = guard(root, 'check');
      assert.equal(r.status, 1, `${text}\n${r.out}`);
    }
  });

  it('reads timeouts written as exponents, Infinity or 0 (no timeout), and bracket-style skips', () => {
    for (const [text, why] of [
      ['it("x", () => {}, { timeout: 1e9 });', /above the project default/],
      ['it("w", fn, 6e5);', /above the project default/],
      ['this.timeout(0);', /turns the timeout off/],
      ['testTimeout: 0,', /turns the timeout off/],
      ['test.setTimeout(120_000);', /above the project default/],
      ['jest.setTimeout(Infinity);', /above the project default/],
      ['vi.setConfig({ testTimeout: Number.MAX_SAFE_INTEGER });', /above the project default/],
      ["it['skip']('x', () => {});", /skip\/only\/todo\/fixme/],
      ['describe[`only`]("x", () => {});', /skip\/only\/todo\/fixme/],
    ]) {
      const root = fixtureRoot();
      write(root, 'tests/repo/a.test.ts', `${text}\n`);
      const r = guard(root, 'check');
      assert.equal(r.status, 1, `${text}\n${r.out}`);
      assert.match(r.out, why, text);
    }
  });

  it('accepts timeouts equal to the default and small waits', () => {
    const root = fixtureRoot();
    write(root, 'tests/repo/a.test.ts', 'it("ok", () => {}, 60_000);\nawait new Promise((r) => setTimeout(r, 100));\nsetTimeout(flush, 0);\nconst signal = AbortSignal.timeout(90_000);\nawait http.get(url, { timeout: 0 });\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 0, r.out);
  });

  it('does not flag conditional skipIf (legitimate platform gating)', () => {
    const root = fixtureRoot();
    write(root, 'tests/repo/a.test.ts', 'it.skipIf(process.platform === "win32")("posix", () => {});\n');
    assert.equal(guard(root, 'check').status, 0);
  });

  it('scans unit tests beside modules under packages/ but skips node_modules and dist', () => {
    const root = fixtureRoot();
    write(root, 'packages/server/src/infra/a.test.ts', 'it.skip("x", () => {});\n');
    write(root, 'packages/server/node_modules/dep/b.test.ts', 'it.skip("y", () => {});\n');
    write(root, 'packages/server/dist/c.test.js', 'it.skip("z", () => {});\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /packages\/server\/src\/infra\/a\.test\.ts:1/);
    assert.doesNotMatch(r.out, /node_modules|dist/);
  });

  it('scans helper modules under tests/ but ignores non-code files and spikes/', () => {
    const root = fixtureRoot();
    write(root, 'tests/launcher/_harness.ts', 'export const x = it.only;\n');
    write(root, 'tests/notes.md', 'it.skip is discussed here\n');
    write(root, 'spikes/a.test.ts', 'it.skip("spike", () => {});\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /tests\/launcher\/_harness\.ts:1/);
    assert.doesNotMatch(r.out, /notes\.md|spikes/);
  });
});

describe('acceptance manifest', () => {
  it('passes when tests/acceptance does not exist', () => {
    const root = fixtureRoot();
    write(root, 'tests/repo/a.test.ts', CLEAN_TEST);
    const r = guard(root, 'check');
    assert.equal(r.status, 0, r.out);
  });

  it('fails when acceptance files exist but no manifest was approved', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/001.test.ts', CLEAN_TEST);
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /no approved manifest/);
  });

  it('approve writes a sorted sha256 manifest and then check passes', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/b.test.ts', 'b\n');
    write(root, 'tests/acceptance/a/c.test.ts', 'c\n');
    const a = guard(root, 'approve-acceptance');
    assert.equal(a.status, 0, a.out);
    const manifest = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8'));
    assert.deepEqual(Object.keys(manifest.files), ['a/c.test.ts', 'b.test.ts']);
    assert.match(manifest.files['b.test.ts'], /^[0-9a-f]{64}$/);
    const c = guard(root, 'check');
    assert.equal(c.status, 0, c.out);
  });

  it('fails when an approved file is changed', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    guard(root, 'approve-acceptance');
    write(root, 'tests/acceptance/a.test.ts', 'two\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /tests\/acceptance\/a\.test\.ts: changed since approval/);
  });

  it('fails when a file is added after approval', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    guard(root, 'approve-acceptance');
    write(root, 'tests/acceptance/b.test.ts', 'two\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /tests\/acceptance\/b\.test\.ts: added but not approved/);
  });

  it('fails when an approved file is removed', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'tests/acceptance/b.test.ts', 'two\n');
    guard(root, 'approve-acceptance');
    rmSync(join(root, 'tests/acceptance/b.test.ts'));
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /tests\/acceptance\/b\.test\.ts: removed since approval/);
  });

  it('freezes the DSL and drivers under packages/test-helpers/src/acceptance', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'packages/test-helpers/src/acceptance/dsl.ts', 'export const x = 1;\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    const manifest = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8'));
    assert.deepEqual(Object.keys(manifest.files), ['@dsl/dsl.ts', 'a.test.ts']);
    assert.equal(guard(root, 'check').status, 0);
    write(root, 'packages/test-helpers/src/acceptance/dsl.ts', 'export const x = 2;\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /packages\/test-helpers\/src\/acceptance\/dsl\.ts: changed since approval/);
    write(root, 'packages/test-helpers/src/acceptance/new-driver.ts', 'y\n');
    assert.match(guard(root, 'check').out, /new-driver\.ts: added but not approved/);
  });

  it('approve lists what it blesses and refuses to re-bless a changed approved file without --yes', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    const first = guard(root, 'approve-acceptance');
    assert.match(first.out, /added: tests\/acceptance\/a\.test\.ts/);
    write(root, 'tests/acceptance/a.test.ts', 'two\n');
    write(root, 'tests/acceptance/b.test.ts', 'new\n');
    const refused = guard(root, 'approve-acceptance');
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /changed: tests\/acceptance\/a\.test\.ts/);
    assert.match(refused.out, /added: tests\/acceptance\/b\.test\.ts/);
    assert.equal(guard(root, 'check').status, 1); // manifest untouched
    const forced = guard(root, 'approve-acceptance', '--yes');
    assert.equal(forced.status, 0, forced.out);
    assert.equal(guard(root, 'check').status, 0);
  });

  it('approve of only new files needs no --yes', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    guard(root, 'approve-acceptance');
    write(root, 'tests/acceptance/b.test.ts', 'two\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
  });

  it('freezes oracle files and every file under an oracle dir', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'packages/test-helpers/src/golden.ts', 'g1\n');
    write(root, 'fixtures/F-X/golden.json', '{}\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    const keys = Object.keys(JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).files);
    assert.deepEqual(keys, ['@oracle/fixtures/F-X/golden.json', '@oracle/packages/test-helpers/src/golden.ts', 'a.test.ts']);
    assert.equal(guard(root, 'check').status, 0);
    write(root, 'fixtures/F-X/golden.json', '{"a":1}\n');
    assert.match(guard(root, 'check').out, /fixtures\/F-X\/golden\.json: changed since approval/);
  });

  it('a manifest from before the helpers freeze reports helper files as added, and approve adds them without --yes', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    guard(root, 'approve-acceptance');
    write(root, 'packages/test-helpers/src/acceptance/dsl.ts', 'd\n');
    assert.match(guard(root, 'check').out, /dsl\.ts: added but not approved/);
    assert.equal(guard(root, 'approve-acceptance').status, 0);
  });

  it('a removed approved file blocks approve without --yes', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'tests/acceptance/b.test.ts', 'two\n');
    guard(root, 'approve-acceptance');
    rmSync(join(root, 'tests/acceptance/b.test.ts'));
    const r = guard(root, 'approve-acceptance');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /removed: tests\/acceptance\/b\.test\.ts/);
    assert.equal(guard(root, 'approve-acceptance', '--yes').status, 0);
  });

  it('approve refuses to overwrite an unreadable manifest without --yes', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, MANIFEST, '{ nope');
    const r = guard(root, 'approve-acceptance');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /unreadable/);
    assert.equal(guard(root, 'approve-acceptance', '--yes').status, 0);
    assert.equal(guard(root, 'check').status, 0);
  });

  it('a missing helpers folder is fine; approve and check pass', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    assert.equal(guard(root, 'check').status, 0);
  });

  it('pending.json lists approved tests, is not hashed, and each path must exist and be approved', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'tests/acceptance/b.test.ts', 'two\n');
    write(root, 'tests/acceptance/pending.json', '["tests/acceptance/b.test.ts"]\n');
    guard(root, 'approve-acceptance');
    const keys = Object.keys(JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).files);
    assert.deepEqual(keys, ['a.test.ts', 'b.test.ts']);
    assert.equal(guard(root, 'check').status, 0);
    write(root, 'tests/acceptance/pending.json', '[]\n'); // a criterion went green: no failure
    assert.equal(guard(root, 'check').status, 0);
    write(root, 'tests/acceptance/pending.json', '["tests/acceptance/gone.test.ts"]\n');
    assert.match(guard(root, 'check').out, /gone\.test\.ts does not exist/);
    write(root, 'tests/acceptance/c.test.ts', 'three\n');
    write(root, 'tests/acceptance/pending.json', '["tests/acceptance/c.test.ts"]\n');
    const r = guard(root, 'check');
    assert.match(r.out, /c\.test\.ts: added but not approved/);
    assert.match(r.out, /c\.test\.ts is not approved/);
  });

  it('pending.json may shrink but a path added after approval fails until re-approved', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'tests/acceptance/b.test.ts', 'two\n');
    write(root, 'tests/acceptance/pending.json', '["tests/acceptance/a.test.ts"]\n');
    guard(root, 'approve-acceptance');
    write(root, 'tests/acceptance/pending.json', '["tests/acceptance/a.test.ts","tests/acceptance/b.test.ts"]\n');
    assert.match(guard(root, 'check').out, /b\.test\.ts was not pending at approval/);
    write(root, 'tests/acceptance/pending.json', '[]\n');
    assert.equal(guard(root, 'check').status, 0);
  });

  it('a manifest without a pending key makes every pending.json entry fail until re-approval', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    guard(root, 'approve-acceptance');
    const file = join(root, MANIFEST);
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    delete manifest.pending;
    writeFileSync(file, JSON.stringify(manifest));
    write(root, 'tests/acceptance/pending.json', '["tests/acceptance/a.test.ts"]\n');
    assert.match(guard(root, 'check').out, /a\.test\.ts was not pending at approval/);
    const a = guard(root, 'approve-acceptance');
    assert.equal(a.status, 0, a.out);
    assert.match(a.out, /pending snapshot: tests\/acceptance\/a\.test\.ts/);
    assert.equal(guard(root, 'check').status, 0);
  });

  it('fails on a malformed manifest', () => {
    const root = fixtureRoot();
    write(root, MANIFEST, '{ nope');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /not valid JSON/);
  });
});

describe('frozen paths', () => {
  it('scans perf/ for skip, only, todo and raised timeouts', () => {
    const root = fixtureRoot();
    write(root, 'perf/index.perf.test.ts', 'it.skip("a", () => {});\n');
    write(root, 'perf/support.ts', 'testTimeout: 90_000,\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /guard: perf\/index\.perf\.test\.ts:1: skip\/only\/todo\/fixme/);
    assert.match(r.out, /perf\/support\.ts:1: timeout 90_000 ms/);
  });

  it('lets perf small waits pass the scan', () => {
    const root = fixtureRoot();
    write(root, 'perf/support.ts', 'await new Promise((r) => setTimeout(r, 100));\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    const r = guard(root, 'check');
    assert.equal(r.status, 0, r.out);
  });

  it('freezes every file under a frozen dir (and a frozen file) with a @frozen/ key', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'perf/index.perf.test.ts', 'p1\n');
    write(root, 'perf/support.ts', 's\n');
    write(root, 'budgets.json', '{}');
    const a = guard(root, 'approve-acceptance');
    assert.equal(a.status, 0, a.out);
    const keys = Object.keys(JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).files);
    assert.deepEqual(keys, ['@frozen/budgets.json', '@frozen/perf/index.perf.test.ts', '@frozen/perf/support.ts', 'a.test.ts']);
    assert.equal(guard(root, 'check').status, 0);
  });

  it('a changed frozen file fails check and needs --yes to re-approve', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'perf/budgets.json', '{}');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'perf/budgets.json', '{"local":1}');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /perf\/budgets\.json: changed since approval/);
    const refused = guard(root, 'approve-acceptance');
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /changed: perf\/budgets\.json/);
    const forced = guard(root, 'approve-acceptance', '--yes');
    assert.equal(forced.status, 0, forced.out);
    assert.equal(guard(root, 'check').status, 0);
  });

  it('reports added and removed perf files', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'perf/support.ts', 's\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'perf/new.ts', 'n\n');
    const added = guard(root, 'check');
    assert.equal(added.status, 1, added.out);
    assert.match(added.out, /perf\/new\.ts: added but not approved/);
    rmSync(join(root, 'perf/support.ts'));
    const removed = guard(root, 'check');
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /perf\/support\.ts: removed since approval/);
  });

  it('a manifest without @frozen keys reports perf files as added, and approve adds them without --yes', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'perf/budgets.json', '{}');
    write(root, 'perf/support.ts', 's\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /perf\/budgets\.json: added but not approved/);
    const a = guard(root, 'approve-acceptance');
    assert.equal(a.status, 0, a.out);
    assert.match(a.out, /added: perf\/budgets\.json/);
    assert.equal(guard(root, 'check').status, 0);
  });

  it('rejects a perf path in pending.json as not under tests/acceptance/', () => {
    const root = fixtureRoot();
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'perf/index.perf.test.ts', 'p1\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'tests/acceptance/pending.json', '["perf/index.perf.test.ts"]\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /pending\.json: perf\/index\.perf\.test\.ts is not under tests\/acceptance\//);
  });
});

describe('config-driven behaviour', () => {
  it('an empty project with no config passes check', () => {
    const r = guard(fixtureRoot(null), 'check');
    assert.equal(r.status, 0, r.out);
  });

  it('defaults: the DSL inside the acceptance dir is keyed @dsl/ and not duplicated', () => {
    const root = fixtureRoot({});
    write(root, 'tests/acceptance/a.test.ts', 'one\n');
    write(root, 'tests/acceptance/dsl/d.ts', 'd\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    const keys = Object.keys(JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).files);
    assert.deepEqual(keys, ['@dsl/d.ts', 'a.test.ts']);
  });

  it('honours custom paths, scanDirs, codeFile and defaultTimeoutMs', () => {
    const root = fixtureRoot({
      paths: { acceptanceTests: 'spec/acc', dsl: 'spec/dsl' },
      guard: { scanDirs: ['spec'], codeFile: '\\.py$', defaultTimeoutMs: 1000 },
    });
    write(root, 'spec/acc/a_test.py', 'x.skip(1)\n');
    write(root, 'spec/acc/b.ts', 'it.skip("not scanned", () => {});\n'); // not a codeFile
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /spec\/acc\/a_test\.py:1: skip/);
    assert.doesNotMatch(r.out, /b\.ts:1/);
    write(root, 'spec/acc/a_test.py', 'timeout: 2000\n');
    assert.match(guard(root, 'check').out, /timeout 2000 ms is above the project default 1000 ms/);
  });

  it('finds the root from the cwd by walking up to the config', () => {
    const root = fixtureRoot({});
    write(root, 'tests/repo/a.test.ts', 'it.skip("a", () => {});\n');
    mkdirSync(join(root, 'deep/er'), { recursive: true });
    const r = spawnSync(process.execPath, [SCRIPT, 'check'], { cwd: join(root, 'deep/er'), encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /tests\/repo\/a\.test\.ts:1/);
  });

  it('exits 2 on an unreadable config', () => {
    const root = fixtureRoot(null);
    write(root, '.claude/atdd/config.json', '{ nope');
    assert.equal(guard(root, 'check').status, 2);
  });
});

describe('what else the guard freezes', () => {
  it('fails when an agent definition, a kit skill, a guard script or roles.yaml changes after approval', () => {
    for (const rel of ['.claude/agents/operator.md', '.claude/skills/acceptance-tdd/SKILL.md', '.claude/atdd/scripts/seat-hook.mjs', '.claude/atdd/roles.yaml']) {
      const root = fixtureRoot(null);
      write(root, rel, 'v1\n');
      assert.equal(guard(root, 'approve-acceptance').status, 0);
      assert.equal(guard(root, 'check').status, 0);
      write(root, rel, 'v2\n');
      const r = guard(root, 'check');
      assert.equal(r.status, 1, rel);
      assert.match(r.out, new RegExp(`${rel.replace(/\./g, '\\.')}: changed since approval`));
    }
  });

  it('hashes text with CRLF and LF line endings the same, so Windows and Linux agree', () => {
    const root = fixtureRoot(null);
    write(root, 'tests/acceptance/a.test.ts', CLEAN_TEST);
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'tests/acceptance/a.test.ts', CLEAN_TEST.replace(/\n/g, '\r\n'));
    assert.equal(guard(root, 'check').status, 0);
  });

  it('freezes a file named .approved.json in the tests folder like any other (the old manifest name)', () => {
    const root = fixtureRoot(null);
    write(root, 'tests/acceptance/.approved.json', '{}');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'tests/acceptance/.approved.json', '{"files":{}}');
    assert.match(guard(root, 'check').out, /\.approved\.json: changed since approval/);
  });

  it('approves from a terminal while the human holds the seat, and logs the claim "terminal"', { skip: process.platform !== 'linux' && 'needs util-linux script(1)' }, () => {
    const root = fixtureRoot(null);
    write(root, SEAT, '{"holder":"human"}');
    const r = spawnSync('script', ['-qec', `"${process.execPath}" "${SCRIPT}" approve-acceptance "${root}"`, '/dev/null'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const log = JSON.parse(readFileSync(join(root, '.claude/atdd/approvals.log'), 'utf8').trim());
    assert.equal(log.by, 'terminal');
    assert.equal(log.seat, 'human');
  });
});

describe('the guard freezes only what enforces the kit', () => {
  const settings = (extra = {}) => JSON.stringify({ permissions: { deny: ['Edit(.claude/atdd/approved.json)'], allow: [] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ command: 'node seat-hook.mjs' }] }] }, ...extra });

  it('fails when the seat hook or the manifest deny rule is removed from settings.json', () => {
    const root = fixtureRoot(null);
    write(root, '.claude/settings.json', settings());
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    for (const changed of [
      settings({ hooks: {} }),
      settings({ permissions: { deny: [], allow: [] } }),
      settings({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ command: 'node seat-hook.mjs' }] }], PostToolUse: [{ matcher: 'Bash', hooks: [{ command: 'node seat-hook.mjs' }] }] } }),
    ]) {
      write(root, '.claude/settings.json', changed);
      assert.match(guard(root, 'check').out, /settings\.json#seat-hook: changed since approval/, changed);
    }
  });

  it('ignores other settings, other skills and backup files, so ordinary setup needs no re-approval', () => {
    const root = fixtureRoot(null);
    write(root, '.claude/settings.json', settings());
    write(root, '.claude/agents/dev.md', 'dev\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, '.claude/settings.json', settings({ model: 'opus', permissions: { deny: ['Edit(.claude/atdd/approved.json)'], allow: ['Bash(ls)'] } }));
    write(root, '.claude/skills/other-kit/SKILL.md', 'x\n');
    write(root, '.claude/agents/dev.md.orig', 'old\n');
    write(root, '.claude/agents/my-own-agent.md', 'mine\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 0, r.out);
  });

  it('freezes the npm script behind the acceptance command, so `exit 0` there fails', () => {
    const root = fixtureRoot({ commands: { acceptance: 'npm run test:acceptance', test: 'npm test' } });
    write(root, 'package.json', JSON.stringify({ scripts: { test: 'vitest run', 'test:acceptance': 'vitest run tests/acceptance', lint: 'eslint .' } }));
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'package.json', JSON.stringify({ scripts: { test: 'vitest run', 'test:acceptance': 'exit 0', lint: 'eslint src' } }));
    const r = guard(root, 'check');
    assert.equal(r.status, 1);
    assert.match(r.out, /package\.json#scripts\.test:acceptance: changed since approval/);
    assert.doesNotMatch(r.out, /scripts\.lint/);
  });

  it('follows the scripts it calls, their pre/post hooks, and freezes the runner settings in package.json', () => {
    const root = fixtureRoot({ commands: { acceptance: 'npm run acc' } });
    const pkg = (inner, pre, jest) => JSON.stringify({ scripts: { acc: 'npm run inner', inner, preinner: pre }, jest });
    write(root, 'package.json', pkg('vitest run', 'echo hi', { testPathIgnorePatterns: [] }));
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'package.json', pkg('exit 0', 'echo bye', { testPathIgnorePatterns: ['tests/acceptance'] }));
    const r = guard(root, 'check');
    assert.equal(r.status, 1);
    assert.match(r.out, /package\.json#scripts\.inner: changed since approval/);
    assert.match(r.out, /package\.json#scripts\.preinner: changed since approval/);
    assert.match(r.out, /package\.json#jest: changed since approval/);
  });

  for (const command of ['npm run -s acc', 'npm --prefix . run acc', 'yarn --silent acc', 'pnpm -r run acc', 'npx run-s acc', 'npx concurrently "npm:acc"', 'npx run-p "ac*"']) {
    it(`freezes the script behind \`${command}\``, () => {
      const root = fixtureRoot({ commands: { acceptance: command } });
      write(root, 'package.json', JSON.stringify({ scripts: { acc: 'vitest run' } }));
      assert.equal(guard(root, 'approve-acceptance').status, 0);
      write(root, 'package.json', JSON.stringify({ scripts: { acc: 'exit 0' } }));
      assert.match(guard(root, 'check').out, /package\.json#scripts\.acc: changed since approval/);
    });
  }

  it('fails when a test command names a script package.json does not have', () => {
    const root = fixtureRoot({ commands: { acceptance: 'npm run missing', test: 'npx vitest run' } });
    write(root, 'package.json', JSON.stringify({ scripts: { acc: 'vitest run' } }));
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    const r = guard(root, 'check');
    assert.match(r.out, /"npm run missing" runs a script that is not in package\.json/);
    assert.doesNotMatch(r.out, /npx vitest/);
  });
});

describe('check --strict (CI)', () => {
  it('fails when the manifest is missing, even with no tests left', () => {
    const root = fixtureRoot(null);
    write(root, '.claude/atdd/config.json', '{}');
    assert.equal(guard(root, 'check').status, 0, 'a fresh local install passes');
    const r = guard(root, 'check', '--strict');
    assert.equal(r.status, 1);
    assert.match(r.out, /approved\.json: missing/);
  });

  it('fails when config.json is missing', () => {
    const root = fixtureRoot(null);
    assert.match(guard(root, 'check', '--strict').out, /config\.json: missing/);
  });

  it('fails on a test runner config that is not frozen: it could drop the acceptance tests from the run', () => {
    const root = fixtureRoot(null);
    write(root, '.claude/atdd/config.json', '{}');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'jest.config.json', '{}\n');
    assert.match(guard(root, 'check', '--strict').out, /jest\.config\.json: test runner config not in paths\.frozen/);
    write(root, '.claude/atdd/config.json', JSON.stringify({ paths: { frozen: ['jest.config.json'] } }));
    assert.equal(guard(root, 'approve-acceptance', '--yes').status, 0);
    write(root, 'vitest.config.js', "export default { test: { exclude: ['tests/acceptance/**'] } };\n");
    const r = guard(root, 'check', '--strict');
    assert.equal(r.status, 1);
    assert.match(r.out, /vitest\.config\.js: test runner config not in paths\.frozen/);
    assert.equal(guard(root, 'check').status, 0, 'a local check only warns through doctor');
    write(root, '.claude/atdd/config.json', JSON.stringify({ paths: { frozen: ['jest.config.json', 'vitest.config.js'] } }));
    assert.equal(guard(root, 'approve-acceptance', '--yes').status, 0);
    assert.equal(guard(root, 'check', '--strict').status, 0, 'frozen and approved');
  });

  it('passes an approved repo', () => {
    const root = fixtureRoot(null);
    write(root, '.claude/atdd/config.json', '{}');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    assert.equal(guard(root, 'check', '--strict').status, 0);
  });
});

describe('skip scan reaches test code only, and sees through disguises', () => {
  it('ignores .skip, .only and long timeouts in app code outside test folders', () => {
    const root = fixtureRoot();
    write(root, 'packages/server/src/stream.ts', 'const rest = rows.skip(1);\nconst x = opts.only;\nsetTimeout(flush, 120000);\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 0, r.out);
  });

  it('flags skipIf(true) and runIf(false) in any test file, waiver or not', () => {
    const root = fixtureRoot();
    write(root, 'tests/repo/a.test.ts', 'it.skipIf(true)("a", () => {});\ndescribe.runIf(false)("b", () => {});\nit.skipIf(process.platform === "win32")("c", () => {});\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1);
    assert.match(r.out, /a\.test\.ts:1: skipIf\/runIf with a constant/);
    assert.match(r.out, /a\.test\.ts:2: skipIf\/runIf with a constant/);
    assert.doesNotMatch(r.out, /a\.test\.ts:3/);
  });

  it('scans the acceptance tests even when guard.scanDirs leaves their folder out', () => {
    const root = fixtureRoot({ paths: { acceptanceTests: 'acceptance', dsl: 'acceptance/dsl' } });
    write(root, 'acceptance/a.test.ts', 'it.skip("a", () => {});\nimport { x } from "../src/x";\n');
    const r = guard(root, 'check');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /acceptance\/a\.test\.ts:1: skip/);
    assert.match(r.out, /acceptance\/a\.test\.ts:2: imports/);
  });

  it('reports a symbolic link in a scanned or frozen folder, which it cannot see through', () => {
    const root = fixtureRoot(null);
    write(root, 'elsewhere/a.test.ts', 'it.skip("x", () => {});\n');
    mkdirSync(join(root, 'tests/acceptance'), { recursive: true });
    symlinkSync(join(root, 'elsewhere/a.test.ts'), join(root, 'tests/acceptance/a.test.ts'));
    const r = guard(root, 'check');
    assert.equal(r.status, 1);
    assert.match(r.out, /tests\/acceptance\/a\.test\.ts: symbolic link/);
  });
});

describe('acceptance tests reach the system only through the DSL', () => {
  const cfg = { paths: { oracle: ['tests/golden'], drivers: 'tests/acceptance/dsl/drivers' } };

  it('flags a relative import of app code or of a driver, and allows the DSL, oracle, siblings and packages', () => {
    const root = fixtureRoot(cfg);
    write(root, 'tests/acceptance/orders.test.ts', [
      'import { it } from "vitest";',
      'import { placeOrder } from "./dsl/orders";',
      'import golden from "../golden/invoice.json";',
      'import { world } from "./support/world";',
      'import { total } from "../../src/billing/total";',
      'const http = require("./dsl/drivers/http");',
      'it("x", () => {});',
    ].join('\n'));
    const r = guard(root, 'check');
    assert.match(r.out, /orders\.test\.ts:5: imports \.\.\/\.\.\/src\/billing\/total/);
    assert.match(r.out, /orders\.test\.ts:6: imports \.\/dsl\/drivers\/http/);
    assert.doesNotMatch(r.out, /orders\.test\.ts:[1-4]:/);
  });

  it('leaves the DSL itself free to import drivers and app types', () => {
    const root = fixtureRoot(cfg);
    write(root, 'tests/acceptance/dsl/orders.ts', 'import { post } from "./drivers/http";\nimport type { Order } from "../../../src/order";\n');
    assert.doesNotMatch(guard(root, 'check').out, /imports/);
  });
});

describe('drivers are frozen apart from the DSL', () => {
  it('keys drivers as @drivers/, and a driver change needs --yes: a driver can stub the system', () => {
    const root = fixtureRoot({ paths: { drivers: 'tests/acceptance/dsl/drivers' } });
    write(root, 'tests/acceptance/dsl/orders.ts', 'export const a = 1;\n');
    write(root, 'tests/acceptance/dsl/drivers/http.ts', 'export const v = 1;\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    const files = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).files;
    assert.ok(Object.hasOwn(files, '@drivers/http.ts') && Object.hasOwn(files, '@dsl/orders.ts'), JSON.stringify(files));
    write(root, 'tests/acceptance/dsl/drivers/http.ts', 'export const v = 2;\n');
    assert.match(guard(root, 'check').out, /tests\/acceptance\/dsl\/drivers\/http\.ts: changed since approval/);
    const r = guard(root, 'approve-acceptance');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /driver\(s\) changed; run the acceptance suite before and after/);
    assert.equal(guard(root, 'approve-acceptance', '--yes').status, 0);
  });

  it('still needs --yes when the DSL changes alongside a driver', () => {
    const root = fixtureRoot({ paths: { drivers: 'tests/acceptance/dsl/drivers' } });
    write(root, 'tests/acceptance/dsl/orders.ts', 'export const a = 1;\n');
    write(root, 'tests/acceptance/dsl/drivers/http.ts', 'export const v = 1;\n');
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    write(root, 'tests/acceptance/dsl/orders.ts', 'export const a = 2;\n');
    write(root, 'tests/acceptance/dsl/drivers/http.ts', 'export const v = 2;\n');
    assert.equal(guard(root, 'approve-acceptance').status, 1);
  });
});

describe('unit tests of internal criteria are frozen through internal.json', () => {
  it('freezes each listed file, and fails when one changes or goes missing', () => {
    const root = fixtureRoot(null);
    write(root, 'src/billing/round.test.ts', CLEAN_TEST);
    write(root, 'tests/acceptance/internal.json', JSON.stringify(['src/billing/round.test.ts']));
    assert.equal(guard(root, 'approve-acceptance').status, 0);
    assert.ok(Object.hasOwn(JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).files, '@internal/src/billing/round.test.ts'));
    write(root, 'src/billing/round.test.ts', CLEAN_TEST.replace('works', 'still works'));
    assert.match(guard(root, 'check').out, /src\/billing\/round\.test\.ts: changed since approval/);
    rmSync(join(root, 'src/billing/round.test.ts'));
    assert.match(guard(root, 'check').out, /internal\.json: src\/billing\/round\.test\.ts does not exist/);
  });
});
