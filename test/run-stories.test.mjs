import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'template/.claude/atdd/scripts/run-stories.mjs');
const roots = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// A stand-in for claude: logs its arguments and marks the story done, except story 002, which it leaves blocked.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync('calls', JSON.stringify(process.argv.slice(2)) + '\\n');
const id = process.argv[3].split(' ')[1];
const file = 'docs/stories/' + id + '-a.md';
fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('todo', id === '002' ? 'blocked' : 'done'));
`;

function project(holder) {
  const root = mkdtempSync(join(tmpdir(), 'atdd-run-'));
  roots.push(root);
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write('.claude/atdd/config.json', '{}');
  write('.claude/atdd/operator-seat.json', JSON.stringify({ holder }));
  for (const id of ['001', '002', '003']) write(`docs/stories/${id}-a.md`, '---\nstatus: todo\n---\n');
  write('claude', FAKE);
  chmodSync(join(root, 'claude'), 0o755);
  return root;
}
const run = (root, ...args) =>
  spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_BIN: join(root, 'claude') } });
const calls = (root) => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse) : []);

describe('run-stories.mjs', { skip: process.platform === 'win32' }, () => {
  it('starts one session per story, passes claude args, and stops at the first not done', () => {
    const root = project('agent');
    const r = run(root, '1', '2', '3', '--', '--permission-mode', 'auto');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /002: ended "blocked"/);
    assert.deepEqual(calls(root), ['001', '002'].map((id) => ['-p', `/acceptance-tdd-batch ${id}`, '--permission-mode', 'auto']));
  });

  it('runs nothing for a human seat or an unknown story', () => {
    const human = project('human');
    assert.equal(run(human, '1').status, 2);
    const root = project('agent');
    assert.equal(run(root, '1', '9').status, 1);
    assert.deepEqual([...calls(human), ...calls(root)], []);
  });
});
