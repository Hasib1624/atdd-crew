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

  it('--force keeps the old version as .orig and never touches the story board', () => {
    const d = target();
    cli('init', d);
    put(d, '.claude/agents/dev.md', 'my dev\n');
    put(d, 'docs/stories/README.md', 'my board\n');
    const r = cli('init', d, '--force');
    assert.equal(r.status, 0, r.out);
    assert.equal(read(d, '.claude/agents/dev.md.orig'), 'my dev\n');
    assert.notEqual(read(d, '.claude/agents/dev.md'), 'my dev\n');
    assert.equal(read(d, 'docs/stories/README.md'), 'my board\n');
    assert.equal(existsSync(join(d, '.claude/agents/qa.md.orig')), false, 'unchanged files get no backup');
  });

  it('installs a CI workflow pinned to this release', () => {
    const d = target();
    cli('init', d);
    const version = JSON.parse(readFileSync(join(dirname(BIN), '..', 'package.json'), 'utf8')).version;
    assert.match(read(d, '.github/workflows/atdd.yml'), new RegExp(`atdd-crew#v${version.replace(/\./g, '\\.')}\\b`));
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

describe('check', () => {
  it("runs the package's own guard, so editing the repo's copy does not weaken it", () => {
    const d = target();
    cli('init', d);
    put(d, '.claude/atdd/scripts/verify-guard.mjs', 'process.exit(0);\n');
    put(d, 'tests/acceptance/a.test.ts', 'it.only("x", () => {});\n');
    const r = cli('check', d);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /skip\/only\/todo\/fixme/);
  });
});

describe('verify-commits', () => {
  const sh = (cwd, cmd, ...args) => {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  // A repo with an ssh signing key; the base commit trusts that key.
  const signedRepo = () => {
    const d = target();
    sh(d, 'ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(d, 'key'));
    sh(d, 'git', 'init', '-q', '-b', 'main', 'repo');
    const r = join(d, 'repo');
    for (const [k, v] of [['user.email', 'human@example.test'], ['user.name', 'Human'], ['gpg.format', 'ssh'], ['user.signingkey', join(d, 'key')], ['commit.gpgsign', 'false']]) sh(r, 'git', 'config', k, v);
    put(r, '.claude/atdd/allowed_signers', `human@example.test ${read(d, 'key.pub')}`);
    put(r, '.claude/atdd/config.json', '{}');
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', '-S', '-m', 'base');
    return { r, base: sh(r, 'git', 'rev-parse', 'HEAD') };
  };
  const commit = (r, rel, signed) => {
    put(r, rel, `${Math.random()}\n`);
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', ...(signed ? ['-S'] : []), '-m', `change ${rel}`);
  };

  it('fails an unsigned commit to a protected path and names it', () => {
    const { r, base } = signedRepo();
    commit(r, 'tests/acceptance/a.test.ts', false);
    const out = cli('verify-commits', r, '--base', base);
    assert.equal(out.status, 1, out.out);
    assert.match(out.out, /change tests\/acceptance\/a\.test\.ts/);
  });

  it('passes signed protected commits, unsigned ordinary ones and unsigned agent memory', () => {
    const { r, base } = signedRepo();
    commit(r, '.claude/atdd/approved.json', true);
    commit(r, 'src/app.ts', false);
    commit(r, '.claude/agent-memory/operator/decisions.md', false);
    const out = cli('verify-commits', r, '--base', base);
    assert.equal(out.status, 0, out.out);
  });

  it('trusts only keys from the base commit, not one a branch adds', () => {
    const { r, base } = signedRepo();
    const d = dirname(r);
    sh(d, 'ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(d, 'agent'));
    put(r, '.claude/atdd/allowed_signers', `${read(r, '.claude/atdd/allowed_signers')}agent@example.test ${read(d, 'agent.pub')}`);
    sh(r, 'git', 'config', 'user.signingkey', join(d, 'agent'));
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', '-S', '-m', 'trust me');
    assert.equal(cli('verify-commits', r, '--base', base).status, 1);
  });

  it('warns and passes when the base has no allowed_signers', () => {
    const d = target();
    sh(d, 'git', 'init', '-q', '-b', 'main', '.');
    sh(d, 'git', 'config', 'user.email', 'h@example.test');
    sh(d, 'git', 'config', 'user.name', 'H');
    put(d, 'x', '1');
    sh(d, 'git', 'add', '.');
    sh(d, 'git', 'commit', '-q', '-m', 'base');
    const out = cli('verify-commits', d, '--base', 'HEAD');
    assert.equal(out.status, 0);
    assert.match(out.out, /not enforced/);
  });
});
