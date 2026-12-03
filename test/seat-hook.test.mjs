// Tests for template/.claude/atdd/scripts/seat-hook.mjs, the PreToolUse hook that ties approval and human-owned
// files to the operator seat. Each case feeds the hook the JSON Claude Code sends and checks the exit code (2 = blocked).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'template/.claude/atdd/scripts/seat-hook.mjs');
const roots = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function repo(seat) {
  const r = mkdtempSync(join(tmpdir(), 'atdd-hook-'));
  roots.push(r);
  const put = (rel, text) => {
    mkdirSync(dirname(join(r, rel)), { recursive: true });
    writeFileSync(join(r, rel), text);
  };
  put('.claude/atdd/config.json', JSON.stringify({ paths: { waivers: 'tests/waivers.json' } }));
  if (seat) put('.claude/atdd/operator-seat.json', JSON.stringify(seat));
  return r;
}

/** Runs the hook as `agent` (undefined = the main session) for one tool call; returns the exit status. */
function call(root, agent, tool_name, tool_input) {
  const input = { session_id: 's', cwd: root, hook_event_name: 'PreToolUse', tool_name, tool_input, ...(agent ? { agent_id: 'a1', agent_type: agent } : {}) };
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8' });
  return { status: r.status, err: r.stderr };
}

const APPROVE = 'node .claude/atdd/scripts/verify-guard.mjs approve-acceptance --yes';
const AGENT_SEAT = { holder: 'agent', agent: 'operator' };

describe('approval follows the seat', () => {
  it('lets the agent holding the seat run the approve command', () => {
    assert.equal(call(repo(AGENT_SEAT), 'operator', 'Bash', { command: APPROVE }).status, 0);
  });

  it('blocks every other agent and the main session', () => {
    const root = repo(AGENT_SEAT);
    for (const who of ['dev', 'qa', 'product', undefined]) {
      const r = call(root, who, 'Bash', { command: APPROVE });
      assert.equal(r.status, 2, String(who));
      assert.match(r.err, /operator seat/);
    }
  });

  it('blocks the former seat agent once the human takes the seat back', () => {
    for (const seat of [{ holder: 'human', agent: 'operator' }, undefined]) {
      assert.equal(call(repo(seat), 'operator', 'Bash', { command: APPROVE }).status, 2);
    }
  });

  it('blocks the approve command through npm or a changed seat agent name', () => {
    const root = repo({ holder: 'agent', agent: 'reviewer-bot' });
    assert.equal(call(root, 'operator', 'Bash', { command: APPROVE }).status, 2);
    assert.equal(call(root, 'reviewer-bot', 'Bash', { command: APPROVE }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'npm run approve:acceptance -- --yes' }).status, 2);
  });

  it('lets anyone run the check command', () => {
    assert.equal(call(repo(), 'dev', 'Bash', { command: 'node .claude/atdd/scripts/verify-guard.mjs check' }).status, 0);
  });
});

describe('human-owned files', () => {
  const human = ['.claude/atdd/operator-seat.json', '.claude/atdd/config.json', '.claude/atdd/approved.json', '.claude/atdd/scripts/verify-guard.mjs', '.claude/settings.json', '.claude/settings.local.json', 'tests/waivers.json'];

  it('blocks Edit and Write by any agent, the seat agent included', () => {
    const root = repo(AGENT_SEAT);
    for (const rel of human) {
      for (const who of ['operator', 'dev', undefined]) {
        assert.equal(call(root, who, 'Edit', { file_path: join(root, rel), old_string: 'a', new_string: 'b' }).status, 2, `${who} ${rel}`);
        assert.equal(call(root, who, 'Write', { file_path: rel, content: 'x' }).status, 2, `${who} ${rel} (relative)`);
      }
    }
  });

  it('blocks shell writes to them but allows reads', () => {
    const root = repo(AGENT_SEAT);
    for (const command of [
      `echo '{"holder":"agent","agent":"dev"}' > .claude/atdd/operator-seat.json`,
      `sed -i 's/human/agent/' .claude/atdd/operator-seat.json`,
      `node -e "require('fs').writeFileSync('.claude/atdd/config.json','{}')"`,
      'rm tests/waivers.json',
      'git checkout -- .claude/settings.json',
    ]) {
      assert.equal(call(root, 'operator', 'Bash', { command }).status, 2, command);
    }
    assert.equal(call(root, 'dev', 'Bash', { command: 'cat .claude/atdd/config.json 2>/dev/null' }).status, 0);
  });

  it('leaves other files alone', () => {
    const root = repo(AGENT_SEAT);
    assert.equal(call(root, 'dev', 'Write', { file_path: 'src/app.ts', content: 'x' }).status, 0);
    assert.equal(call(root, 'qa', 'Write', { file_path: 'tests/acceptance/pending.json', content: '[]' }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'npm test > out.txt' }).status, 0);
    assert.equal(call(root, 'dev', 'Write', { file_path: '/elsewhere/x.txt', content: 'x' }).status, 0);
  });
});

describe('agent memory', () => {
  it('lets an agent write only its own memory', () => {
    const root = repo();
    const mem = '.claude/agent-memory/operator/decisions.md';
    assert.equal(call(root, 'operator', 'Write', { file_path: mem, content: 'x' }).status, 0);
    for (const who of ['dev', 'qa', undefined]) assert.equal(call(root, who, 'Write', { file_path: mem, content: 'x' }).status, 2, String(who));
    assert.equal(call(root, 'dev', 'Bash', { command: `echo rule >> ${mem}` }).status, 2);
  });
});

describe('fails safe', () => {
  it('blocks on unreadable input', () => {
    const r = spawnSync(process.execPath, [HOOK], { input: '{ nope', encoding: 'utf8' });
    assert.equal(r.status, 2);
  });
});
