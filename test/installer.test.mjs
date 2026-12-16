import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const WORKFLOWS = ['.github/workflows/atdd.yml', '.github/workflows/atdd-trust.yml'];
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
    for (const f of ['.claude/atdd/config.json', '.claude/atdd/scripts/verify-guard.mjs', '.claude/atdd/scripts/stories.mjs', '.claude/atdd/scripts/usage.mjs']) assert.ok(existsSync(join(d, f)), f);
    const s = settings(d);
    assert.deepEqual(s.permissions.deny, ['Edit(.claude/atdd/approved.json)']);
    assert.ok(existsSync(join(d, '.claude/atdd/scripts/seat-hook.mjs')));
    assert.equal(s.hooks.PreToolUse.length, 1);
    assert.equal(s.hooks.PreToolUse[0].matcher, 'Bash|Edit|Write|MultiEdit|NotebookEdit');
    assert.match(s.hooks.PreToolUse[0].hooks[0].command, /seat-hook\.mjs/);
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
      assert.equal(s.hooks[event].length, 1, event);
      assert.equal(s.hooks[event][0].matcher, 'Bash', event);
      assert.equal(s.hooks[event][0].hooks[0].command, s.hooks.PreToolUse[0].hooks[0].command, event);
    }
    assert.equal(s.hooks.PreCompact.length, 1);
    assert.match(s.hooks.PreCompact[0].hooks[0].command, /When compacting, keep/);
    assert.equal(s.autoCompactWindow, 200000);
    assert.deepEqual(s.env, { CLAUDE_CODE_FORK_SUBAGENT: '0' });
    assert.match(r.out, /Next steps/);
  });

  it('names this script in the doctor hint: relative under cwd, absolute from elsewhere', () => {
    assert.match(cli('init', target(), '--dry-run').out, /Check the setup any time with: node bin\/atdd-crew\.mjs doctor /);
    const d = target();
    const r = spawnSync(process.execPath, [BIN, 'init', '.', '--dry-run'], { cwd: d, encoding: 'utf8' });
    assert.ok(r.stdout.includes(`node ${BIN.split('\\').join('/')} doctor .`), r.stdout);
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

  it('pins the CI workflow to the atdd-crew commit it was installed from, or to --ref', () => {
    const d = target();
    cli('init', d);
    const head = spawnSync('git', ['-C', dirname(dirname(BIN)), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const e = target();
    cli('init', e, '--ref', 'a'.repeat(40));
    for (const wf of WORKFLOWS) {
      assert.match(read(d, wf), new RegExp(`atdd-crew#${head}\\n`), wf);
      assert.match(read(e, wf), new RegExp(`atdd-crew#${'a'.repeat(40)}\\n`), wf);
      assert.doesNotMatch(read(e, wf), /__ATDD_CREW_REF__/);
    }
  });

  it('refuses to guess a pin when it is not run from a clone (npx) and gets no --ref', () => {
    const pkg = target();
    for (const p of ['bin', 'template', 'package.json']) cpSync(join(dirname(dirname(BIN)), p), join(pkg, p), { recursive: true });
    const d = target();
    const run = (...a) => spawnSync(process.execPath, [join(pkg, 'bin/atdd-crew.mjs'), 'init', d, ...a], { encoding: 'utf8' });
    const r = run();
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /pass --ref/);
    assert.equal(existsSync(join(d, '.claude')), false);
    assert.equal(run('--dry-run').status, 0, 'a dry run previews without a pin');
    assert.equal(existsSync(join(d, '.claude')), false);
    assert.equal(run('--ref', 'b'.repeat(40)).status, 0);
  });

  it('refuses a --ref that is not a plain ref, since it is written into the workflow YAML', () => {
    const d = target();
    const r = cli('init', d, '--ref', 'abc\n  injected: true');
    assert.equal(r.status, 1);
    assert.match(r.out, /--ref must be/);
    assert.equal(existsSync(join(d, '.github')), false);
  });

  it('pins the GitHub actions to commits, not tags', () => {
    const d = target();
    cli('init', d);
    for (const wf of WORKFLOWS) for (const m of read(d, wf).matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, m[1]);
  });

  it('runs the trust check only on pull_request_target, in a file of its own, so nothing reports it skipped', () => {
    const d = target();
    cli('init', d);
    const on = (wf) => read(d, wf).match(/^on:\n((?:  .*\n)+)/m)[1].match(/^  (\w+):/gm).map((t) => t.trim().slice(0, -1));
    assert.deepEqual(on('.github/workflows/atdd-trust.yml'), ['pull_request_target']);
    assert.doesNotMatch(read(d, '.github/workflows/atdd.yml'), /pull_request_target|atdd-trust:/);
    assert.match(read(d, '.github/workflows/atdd-trust.yml'), /^  atdd-trust:$/m);
    for (const key of ['test', 'typecheck', 'lint', 'acceptance']) assert.match(read(d, '.github/workflows/atdd.yml'), new RegExp(`\\b${key}\\b`));
  });

  it('replaces an older seat hook that failed open', () => {
    const d = target();
    put(d, '.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/atdd/scripts/seat-hook.mjs"' }] }] } }));
    cli('init', d);
    const cmds = settings(d).hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command));
    assert.deepEqual(cmds, ['node "$CLAUDE_PROJECT_DIR/.claude/atdd/scripts/seat-hook.mjs" || exit 2']);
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
      autoCompactWindow: 300000,
      env: { CLAUDE_CODE_FORK_SUBAGENT: '1', MINE: 'x' },
      permissions: { allow: ['Bash(ls)'], deny: ['Read(.env)', 'Write(.claude/atdd/approved.json)'] },
      hooks: { PreCompact: [{ hooks: [{ type: 'command', command: 'echo mine' }] }], PreToolUse: [{ matcher: 'Read', hooks: [] }], Stop: [{ hooks: [] }] },
    }));
    assert.equal(cli('init', d).status, 0);
    const s = settings(d);
    assert.equal(s.model, 'sonnet');
    assert.equal(s.autoCompactWindow, 300000);
    assert.deepEqual(s.env, { CLAUDE_CODE_FORK_SUBAGENT: '1', MINE: 'x' });
    assert.deepEqual(s.permissions.allow, ['Bash(ls)']);
    assert.deepEqual(s.permissions.deny, ['Read(.env)', 'Edit(.claude/atdd/approved.json)']);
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

  it('reports a seat hook that does not run after Bash calls', () => {
    const d = ready();
    const s = JSON.parse(read(d, '.claude/settings.json'));
    delete s.hooks.PostToolUseFailure;
    put(d, '.claude/settings.json', JSON.stringify(s));
    const r = cli('doctor', d);
    assert.equal(r.status, 1);
    assert.match(r.out, /does not run on PostToolUseFailure/);
  });

  it('reports missing configured paths on a fresh install', () => {
    const d = target();
    cli('init', d);
    const r = cli('doctor', d);
    assert.equal(r.status, 1);
    assert.match(r.out, /paths\.requirements: docs\/requirements does not exist/);
  });

  it('warns where CI enforces nothing: no signers, a non-security key, no agent key, an unfrozen runner config', () => {
    const d = ready();
    put(d, 'vitest.config.ts', 'export default {}\n');
    let r = cli('doctor', d);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /warning: \.claude\/atdd\/allowed_signers: missing/);
    assert.match(r.out, /warning: vitest\.config\.ts: the test runner config is not in paths\.frozen/);
    assert.doesNotMatch(r.out, /git hooks the human's terminal runs/);
    put(d, '.husky/pre-commit', 'npm test\n');
    assert.match(cli('doctor', d).out, /warning: \.husky: git hooks the human's terminal runs, not in paths\.frozen/);
    put(d, '.claude/atdd/allowed_signers', 'me@example.test ssh-ed25519 AAAA\n');
    put(d, '.claude/atdd/operator-seat.json', '{"holder":"agent","agent":"operator"}');
    r = cli('doctor', d);
    assert.match(r.out, /me@example\.test is not a security-key/);
    assert.match(r.out, /agent_signers: missing/);
    put(d, '.claude/atdd/allowed_signers', 'me@example.test sk-ssh-ed25519@openssh.com AAAA\n');
    assert.doesNotMatch(cli('doctor', d).out, /security-key/);
    put(d, '.claude/atdd/operator-seat.json', '{"holder":"human"}');
    assert.match(cli('doctor', d).out, /no "agent" name; CI cannot protect the operator agent's memory/);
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

  // Gives the repo an operator-agent key in agent_signers and the seat to `seat`, in a human-signed base commit.
  const withAgentKey = (r, seat) => {
    const d = dirname(r);
    sh(d, 'ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(d, 'agent'));
    put(r, '.claude/atdd/agent_signers', `operator@agent ${read(d, 'agent.pub')}`);
    put(r, '.claude/atdd/operator-seat.json', JSON.stringify(seat));
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', '-S', '-m', 'seat and agent key');
    const base = sh(r, 'git', 'rev-parse', 'HEAD');
    sh(r, 'git', 'config', 'user.signingkey', join(d, 'agent'));
    return base;
  };

  it("accepts the seat agent's signature on approvals, but not on role changes", () => {
    const { r } = signedRepo();
    const base = withAgentKey(r, { holder: 'agent', agent: 'operator' });
    commit(r, '.claude/atdd/approved.json', true);
    commit(r, 'tests/acceptance/a.test.ts', true);
    commit(r, '.claude/agent-memory/operator/decisions.md', true);
    assert.equal(cli('verify-commits', r, '--base', base).status, 0);
    commit(r, '.claude/atdd/roles.yaml', true);
    const out = cli('verify-commits', r, '--base', base);
    assert.equal(out.status, 1);
    assert.match(out.out, /roles\.yaml without a signature from a human key \(it changes roles\)/);
  });

  it("stops trusting the agent's key once the human holds the seat", () => {
    const { r } = signedRepo();
    const base = withAgentKey(r, { holder: 'human', agent: 'operator' });
    commit(r, '.claude/atdd/approved.json', true);
    assert.equal(cli('verify-commits', r, '--base', base).status, 1);
  });

  it('needs a human key for config.json, every workflow and the drivers named in config', () => {
    const { r } = signedRepo();
    put(r, '.claude/atdd/config.json', JSON.stringify({ paths: { drivers: 'drivers' } }));
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', '-S', '-m', 'drivers');
    const base = withAgentKey(r, { holder: 'agent', agent: 'operator' });
    for (const rel of ['.claude/atdd/config.json', '.github/workflows/fake-trust.yml']) {
      commit(r, rel, true);
      const out = cli('verify-commits', r, '--base', base);
      assert.equal(out.status, 1, rel);
      assert.match(out.out, /a human key \(it changes roles\)/);
      sh(r, 'git', 'reset', '-q', '--hard', base);
    }
    commit(r, 'drivers/http.ts', false);
    assert.equal(cli('verify-commits', r, '--base', base).status, 1, 'unsigned driver');
  });

  it('protects the unit tests listed in internal.json at the base', () => {
    const { r } = signedRepo();
    put(r, 'tests/acceptance/internal.json', JSON.stringify(['src/round.test.ts']));
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', '-S', '-m', 'internal list');
    const base = sh(r, 'git', 'rev-parse', 'HEAD');
    commit(r, 'src/other.ts', false);
    assert.equal(cli('verify-commits', r, '--base', base).status, 0, 'an unlisted file');
    commit(r, 'src/round.test.ts', false);
    const out = cli('verify-commits', r, '--base', base);
    assert.equal(out.status, 1);
    assert.match(out.out, /src\/round\.test\.ts/);
  });

  it("requires a signature on the seat agent's memory even while the human sits", () => {
    const { r } = signedRepo();
    const base = withAgentKey(r, { holder: 'human', agent: 'operator' });
    commit(r, '.claude/agent-memory/operator/approval-taste.md', false);
    assert.equal(cli('verify-commits', r, '--base', base).status, 1);
  });

  it("requires a signature on the seat agent's memory, which shapes approvals", () => {
    const { r } = signedRepo();
    const base = withAgentKey(r, { holder: 'agent', agent: 'operator' });
    commit(r, '.claude/agent-memory/operator/approval-taste.md', false);
    assert.equal(cli('verify-commits', r, '--base', base).status, 1);
  });

  it('lets an unsigned merge of main into a branch through, but not an evil merge', () => {
    const { r, base } = signedRepo();
    sh(r, 'git', 'checkout', '-q', '-b', 'story');
    commit(r, 'tests/acceptance/b.test.ts', true);
    sh(r, 'git', 'checkout', '-q', 'main');
    commit(r, 'tests/acceptance/a.test.ts', true);
    const main = sh(r, 'git', 'rev-parse', 'HEAD');
    sh(r, 'git', 'checkout', '-q', 'story');
    sh(r, 'git', 'merge', '-q', '--no-edit', 'main');
    assert.equal(cli('verify-commits', r, '--base', main).status, 0, 'clean merge');
    sh(r, 'git', 'reset', '-q', '--hard', 'HEAD~1');
    sh(r, 'git', 'merge', '-q', '--no-commit', 'main');
    put(r, 'tests/acceptance/a.test.ts', 'weakened\n');
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', '--no-edit');
    const out = cli('verify-commits', r, '--base', main);
    assert.equal(out.status, 1, 'evil merge');
    assert.match(out.out, /a\.test\.ts/);
    assert.equal(cli('verify-commits', r, '--base', base).status, 1, 'any base works: the range starts at the merge base');
  });

  it('needs a signature on a merge that resolves a conflict in a protected file, even by keeping one side', () => {
    const { r } = signedRepo();
    const step = (text, msg) => {
      put(r, 'tests/acceptance/a.test.ts', text);
      sh(r, 'git', 'add', '.');
      sh(r, 'git', 'commit', '-q', '-S', '-m', msg);
    };
    step('base\n', 'a');
    sh(r, 'git', 'checkout', '-q', '-b', 'story');
    step('story\n', 'story side');
    sh(r, 'git', 'checkout', '-q', 'main');
    step('main\n', 'main side');
    const main = sh(r, 'git', 'rev-parse', 'HEAD');
    sh(r, 'git', 'checkout', '-q', 'story');
    assert.notEqual(spawnSync('git', ['merge', '-q', 'main'], { cwd: r }).status, 0, 'the merge conflicts');
    sh(r, 'git', 'checkout', '--ours', 'tests/acceptance/a.test.ts');
    sh(r, 'git', 'add', '.');
    sh(r, 'git', 'commit', '-q', '--no-edit');
    const out = cli('verify-commits', r, '--base', main);
    assert.equal(out.status, 1, out.out);
    assert.match(out.out, /a\.test\.ts/);
  });

  it('sees a protected file moved away inside a merge, not only its new name', () => {
    const { r } = signedRepo();
    commit(r, 'tests/acceptance/a.test.ts', true);
    sh(r, 'git', 'checkout', '-q', '-b', 'story');
    commit(r, 'src/b.ts', false);
    sh(r, 'git', 'checkout', '-q', 'main');
    commit(r, 'src/c.ts', true);
    const main = sh(r, 'git', 'rev-parse', 'HEAD');
    sh(r, 'git', 'checkout', '-q', 'story');
    sh(r, 'git', 'merge', '-q', '--no-commit', 'main');
    sh(r, 'git', 'mv', 'tests/acceptance/a.test.ts', 'src/moved.ts');
    sh(r, 'git', 'commit', '-q', '--no-edit');
    const out = cli('verify-commits', r, '--base', main);
    assert.equal(out.status, 1, out.out);
    assert.match(out.out, /tests\/acceptance\/a\.test\.ts/);
  });

  it('reads the range from a GitHub pull_request event with --github, and skips other events', () => {
    const { r, base } = signedRepo();
    commit(r, 'tests/acceptance/a.test.ts', false);
    const head = sh(r, 'git', 'rev-parse', 'HEAD');
    const event = join(dirname(r), 'event.json');
    const run = () => spawnSync(process.execPath, [BIN, 'verify-commits', r, '--github'], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: event } });
    writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }));
    assert.equal(run().status, 1);
    writeFileSync(event, JSON.stringify({ ref: 'refs/heads/main', before: '0'.repeat(40) }));
    const r2 = run();
    assert.equal(r2.status, 0);
    assert.match(r2.stdout, /not a pull request/);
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
    put(d, '.claude/atdd/operator-seat.json', '{"holder":"agent","agent":"operator"}');
    sh(d, 'git', 'add', '.');
    sh(d, 'git', 'commit', '-q', '-m', 'agent seat');
    const seated = cli('verify-commits', d, '--base', 'HEAD');
    assert.equal(seated.status, 1, 'an agent seat with no signers fails');
    assert.match(seated.out, /holds the seat .* no \.claude\/atdd\/allowed_signers/);
  });
});
