// The role paths live in three places that must agree: the seat hook (blocks edits), verify-commits (needs a human
// signature) and roles.yaml (tells the agents). A path added to one and not the others is a hole.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const CONSTS = {
  SEAT: '.claude/atdd/operator-seat.json',
  CONFIG: '.claude/atdd/config.json',
  SIGNERS: '.claude/atdd/allowed_signers',
  AGENT_SIGNERS: '.claude/atdd/agent_signers',
  WORKFLOWS: '.github/workflows/',
};
/** The string list assigned to `name` in a script, with the constants above resolved. */
const list = (src, name) => {
  const body = src.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`))[1];
  return body.split(',').map((t) => t.trim()).filter(Boolean).map((t) => (t.startsWith("'") ? t.slice(1, -1) : CONSTS[t] ?? assert.fail(`unknown ${t}`)));
};

it('the seat hook, verify-commits and roles.yaml name the same role paths', () => {
  const hook = text('template/.claude/atdd/scripts/seat-hook.mjs');
  const fromHook = [...list(hook, 'ROLE_FILES'), ...list(hook, 'ROLE_DIRS')].sort();
  const fromBin = list(text('bin/atdd-crew.mjs'), 'ROLE_PATHS').sort();
  assert.deepEqual(fromHook, fromBin);
  const humanOnly = text('template/.claude/atdd/roles.yaml').match(/human_only:[^\n]*\n((?:\s{8,}.*\n)+)/)[1];
  for (const p of fromBin) {
    const short = p.replace(/^\.claude\/(?:atdd\/)?/, '').replace(/\/$/, '');
    const named = (x) => new RegExp(`(?<![\\w.-])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`).test(humanOnly);
    assert.ok(named(short) || named(p), `roles.yaml human_only does not name ${p}`);
  }
});

it('doctor and the guard know the same test runner config files', () => {
  const pattern = (rel) => text(rel).match(/const RUNNER_CONFIG = (\/.*\/);/)[1];
  assert.equal(pattern('bin/atdd-crew.mjs'), pattern('template/.claude/atdd/scripts/verify-guard.mjs'));
  const re = new RegExp(pattern('bin/atdd-crew.mjs').slice(1, -1));
  for (const f of ['vitest.config.ts', 'jest.config.json', 'vitest.workspace.ts', 'karma.conf.js', '.mocharc.yml', 'playwright.config.mjs']) assert.ok(re.test(f), f);
  assert.ok(!re.test('src/vitest.config.ts.bak'));
});
