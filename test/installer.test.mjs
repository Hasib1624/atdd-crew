import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin/atdd-crew.mjs');
const roots = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const target = () => {
  const d = mkdtempSync(join(tmpdir(), 'atdd-install-'));
  roots.push(d);
  return d;
};
const cli = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};
const read = (d, rel) => readFileSync(join(d, rel), 'utf8');
const settings = (d) => JSON.parse(read(d, '.claude/settings.json'));
const put = (d, rel, text) => {
  mkdirSync(dirname(join(d, rel)), { recursive: true });
  writeFileSync(join(d, rel), text);
};

describe('init', () => {
  it('installs the template and merges settings', () => {
    const d = target();
    const r = cli('init', d);
    assert.equal(r.status, 0, r.out);
    for (const f of ['.claude/atdd/config.json', '.claude/atdd/scripts/verify-guard.mjs', '.claude/atdd/scripts/stories.mjs']) assert.ok(existsSync(join(d, f)), f);
    const s = settings(d);
    assert.deepEqual(s.permissions.deny, ['Edit(.claude/atdd/approved.json)', 'Write(.claude/atdd/approved.json)']);
    assert.ok(existsSync(join(d, '.claude/atdd/scripts/seat-hook.mjs')));
    assert.equal(s.hooks.PreToolUse.length, 1);
    assert.equal(s.hooks.PreToolUse[0].matcher, 'Bash|Edit|Write|MultiEdit|NotebookEdit');
    assert.match(s.hooks.PreToolUse[0].hooks[0].command, /seat-hook\.mjs/);
    assert.equal(s.hooks.PreCompact.length, 1);
    assert.match(s.hooks.PreCompact[0].hooks[0].command, /When compacting, keep/);
    assert.match(r.out, /Next steps/);
  });

  it('is idempotent: second run copies nothing and adds no duplicates', () => {
    const d = target();
    cli('init', d);
    const before = read(d, '.claude/settings.json');
    const r = cli('init', d);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /0 file\(s\) copied/);
    assert.equal(read(d, '.claude/settings.json'), before);
  });

  it('skips an existing user file, and --force overwrites it but never config.json', () => {
    const d = target();
    cli('init', d);
    put(d, '.claude/atdd/scripts/stories.mjs', 'mine\n');
    put(d, '.claude/atdd/config.json', '{"custom":true}\n');
    put(d, '.claude/atdd/operator-seat.json', '{"holder":"agent","agent":"operator"}\n');
    put(d, '.claude/agent-memory/operator/decisions.md', 'learned\n');
    const skip = cli('init', d);
    assert.match(skip.out, /skipped .claude\/atdd\/scripts\/stories\.mjs/);
    assert.equal(read(d, '.claude/atdd/scripts/stories.mjs'), 'mine\n');
    const force = cli('init', d, '--force');
    assert.equal(force.status, 0, force.out);
    assert.notEqual(read(d, '.claude/atdd/scripts/stories.mjs'), 'mine\n');
    assert.equal(read(d, '.claude/atdd/config.json'), '{"custom":true}\n');
    assert.equal(read(d, '.claude/atdd/operator-seat.json'), '{"holder":"agent","agent":"operator"}\n');
    assert.equal(read(d, '.claude/agent-memory/operator/decisions.md'), 'learned\n');
  });

  it('--dry-run writes nothing', () => {
    const d = target();
    const r = cli('init', d, '--dry-run');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /\[dry-run\] copied/);
    assert.equal(existsSync(join(d, '.claude')), false);
  });

  it('preserves existing settings keys', () => {
    const d = target();
    put(d, '.claude/settings.json', JSON.stringify({
      model: 'sonnet',
      permissions: { allow: ['Bash(ls)'], deny: ['Read(.env)'] },
      hooks: { PreCompact: [{ hooks: [{ type: 'command', command: 'echo mine' }] }], PreToolUse: [{ matcher: 'Read', hooks: [] }], Stop: [{ hooks: [] }] },
    }));
    assert.equal(cli('init', d).status, 0);
    const s = settings(d);
    assert.equal(s.model, 'sonnet');
    assert.deepEqual(s.permissions.allow, ['Bash(ls)']);
    assert.deepEqual(s.permissions.deny, ['Read(.env)', 'Edit(.claude/atdd/approved.json)', 'Write(.claude/atdd/approved.json)']);
    assert.equal(s.hooks.PreToolUse.length, 2);
    assert.equal(s.hooks.PreToolUse[0].matcher, 'Read');
    assert.equal(s.hooks.PreCompact.length, 2);
    assert.equal(s.hooks.PreCompact[0].hooks[0].command, 'echo mine');
    assert.deepEqual(s.hooks.Stop, [{ hooks: [] }]);
  });

  it('fails without touching an unparseable settings.json, and on a missing target', () => {
    const d = target();
    put(d, '.claude/settings.json', '{ nope');
    assert.equal(cli('init', d).status, 1);
    assert.equal(read(d, '.claude/settings.json'), '{ nope');
    assert.equal(cli('init', join(d, 'missing')).status, 1);
  });
});

describe('doctor', () => {
  const ready = () => {
    const d = target();
    cli('init', d);
    for (const p of ['docs/stories', 'docs/requirements', 'tests/acceptance/dsl']) mkdirSync(join(d, p), { recursive: true });
    put(d, 'docs/architecture/conventions.md', '# c\n');
    return d;
  };

  it('passes on a complete setup', () => {
    const r = cli('doctor', ready());
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /ok/);
  });

  it('reports missing configured paths on a fresh install', () => {
    const d = target();
    cli('init', d);
    const r = cli('doctor', d);
    assert.equal(r.status, 1);
    assert.match(r.out, /paths\.requirements: docs\/requirements does not exist/);
  });

  it('exits 1 on a broken config, a missing command and a bad seat', () => {
    const d = ready();
    put(d, '.claude/atdd/config.json', '{ nope');
    assert.match(cli('doctor', d).out, /config\.json: not valid JSON/);
    assert.equal(cli('doctor', d).status, 1);
    const cfg = JSON.parse(readFileSync(join(dirname(BIN), '..', 'template/.claude/atdd/config.json'), 'utf8'));
    cfg.commands.test = '';
    put(d, '.claude/atdd/config.json', JSON.stringify(cfg));
    put(d, '.claude/atdd/operator-seat.json', '{"holder":"agent"}');
    const r = cli('doctor', d);
    assert.equal(r.status, 1);
    assert.match(r.out, /commands\.test: not set/);
    assert.match(r.out, /needs an "agent" name/);
  });
});
