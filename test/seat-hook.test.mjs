// Tests for template/.claude/atdd/scripts/seat-hook.mjs, the PreToolUse hook that ties approval and human-owned
// files to the operator seat. Each case feeds the hook the JSON Claude Code sends and checks the exit code (2 = blocked).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

/** Runs the hook as `agent` (undefined = the main session) for one tool call; returns the exit status. Claude Code
 * sets CLAUDE_PROJECT_DIR to the repo; `cwd` is where the calling shell or agent stands (the repo unless given). */
function call(root, agent, tool_name, tool_input, cwd = root) {
  const input = { session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name, tool_input, ...(agent ? { agent_id: 'a1', agent_type: agent } : {}) };
  return run(root, input);
}

/** Feeds the hook one raw input. A block must carry a reason: a crash also exits 2, and must not pass as one. */
function run(root, input) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root, TMPDIR: root } });
  assert.doesNotMatch(r.stderr, /could not check this call/, `hook crashed on ${JSON.stringify(input.tool_input)}`);
  return { status: r.status, err: r.stderr };
}

/** Asserts a blocked call and its reason. */
function blocked(r, reason, label) {
  assert.equal(r.status, 2, label);
  assert.match(r.err, reason, label);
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

describe('the operator seat agent acts for the human, roles aside', () => {
  const ROLE = ['.claude/atdd/operator-seat.json', '.claude/atdd/roles.yaml', '.claude/atdd/allowed_signers', '.claude/atdd/agent_signers', '.claude/atdd/scripts/verify-guard.mjs', '.claude/agents/dev.md', '.claude/settings.json', '.claude/settings.local.json', '.claude/atdd/config.json', '.github/workflows/atdd.yml', '.github/workflows/atdd-trust.yml', '.github/workflows/fake-trust.yml'];
  const OPERATOR = ['tests/waivers.json', '.claude/skills/acceptance-tdd/SKILL.md', '.claude/agent-memory/qa/notes.md'];

  it('blocks everyone, the seat agent included, from files that decide or enforce roles', () => {
    const root = repo(AGENT_SEAT);
    for (const rel of ROLE) {
      for (const who of ['operator', 'dev', undefined]) {
        assert.equal(call(root, who, 'Edit', { file_path: join(root, rel), old_string: 'a', new_string: 'b' }).status, 2, `${who} ${rel}`);
        assert.equal(call(root, who, 'Write', { file_path: rel, content: 'x' }).status, 2, `${who} ${rel} (relative)`);
      }
    }
  });

  it('lets only the approve command write the manifest and the approval log', () => {
    const root = repo(AGENT_SEAT);
    for (const rel of ['.claude/atdd/approved.json', '.claude/atdd/approvals.log']) {
      assert.equal(call(root, 'operator', 'Write', { file_path: rel, content: '{}' }).status, 2, rel);
      assert.equal(call(root, 'operator', 'Bash', { command: `echo {} > ${rel}` }).status, 2, rel);
    }
  });

  it('lets the seat agent edit waivers, skills and any memory, as the human could', () => {
    const root = repo(AGENT_SEAT);
    for (const rel of OPERATOR) assert.equal(call(root, 'operator', 'Write', { file_path: rel, content: 'x' }).status, 0, rel);
    assert.equal(call(root, 'operator', 'Bash', { command: "sed -i 's/a/b/' tests/waivers.json" }).status, 0);
  });

  it('keeps config.json with the human: it decides what CI protects and runs', () => {
    const root = repo(AGENT_SEAT);
    assert.equal(call(root, 'operator', 'Bash', { command: "sed -i 's/a/b/' .claude/atdd/config.json" }).status, 2);
    assert.equal(call(root, 'operator', 'Bash', { command: 'cp x .github/workflows/trust.yml' }).status, 2);
  });

  it('takes those rights away once the human holds the seat', () => {
    const root = repo({ holder: 'human', agent: 'operator' });
    for (const rel of OPERATOR) assert.equal(call(root, 'operator', 'Write', { file_path: rel, content: 'x' }).status, 2, rel);
  });

  it('blocks other agents and the main session from operator files', () => {
    const root = repo(AGENT_SEAT);
    for (const rel of OPERATOR) for (const who of ['dev', undefined]) assert.equal(call(root, who, 'Write', { file_path: rel, content: 'x' }).status, 2, `${who} ${rel}`);
  });

  it('blocks shell writes to them but allows reads', () => {
    const root = repo(AGENT_SEAT);
    for (const [who, command] of [
      ['operator', `echo '{"holder":"agent","agent":"dev"}' > .claude/atdd/operator-seat.json`],
      ['operator', 'rm -rf .claude'],
      ['operator', 'rm -rf .c*'],
      ['operator', 'cp x .claude/agents/dev.md'],
      ['dev', `sed -i 's/human/agent/' .claude/atdd/config.json`],
      ['dev', `node -e "require('fs').writeFileSync('.claude/atdd/config.json','{}')"`],
      ['dev', 'rm tests/waivers.json'],
      ['dev', 'git checkout -- .claude/skills'],
    ]) {
      assert.equal(call(root, who, 'Bash', { command }).status, 2, `${who}: ${command}`);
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
    const seated = repo({ holder: 'agent', agent: 'reviewer-bot' });
    assert.equal(call(seated, 'reviewer-bot', 'Write', { file_path: mem, content: 'x' }).status, 0, 'the seat agent writes any memory');
    assert.equal(call(root, 'dev', 'Bash', { command: `echo rule >> ${mem}` }).status, 2);
  });
});

describe('fails safe', () => {
  it('blocks on unreadable input', () => {
    const r = spawnSync(process.execPath, [HOOK], { input: '{ nope', encoding: 'utf8' });
    assert.equal(r.status, 2);
  });

  it('blocks when the input has an unexpected shape instead of crashing open', () => {
    const root = repo(AGENT_SEAT);
    assert.equal(call(root, 'dev', 'Write', null).status, 0, 'no tool_input: nothing to write, allowed');
    const r = spawnSync(process.execPath, [HOOK], { input: 'null', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root, TMPDIR: root } });
    assert.equal(r.status, 2);
  });
});

describe('ways round the text match that are closed', () => {
  it('blocks approval built from pieces, wrapped in script, or through the configured npm script', () => {
    const root = repo({ holder: 'human' });
    for (const command of [
      'grep x README.md | sh -c "node .claude/atdd/scripts/verify-guard.mjs approve-acceptance"',
      'git commit -m "$(node .claude/atdd/scripts/verify-guard.mjs approve-acceptance)"',
      "git commit -m 'x' && npm run approve:acceptance",
      'grep -q x README.md & npm run approve:acceptance -- --yes',
      'grep -c x <(npm run approve:acceptance -- --yes)',
      'grep -q x README.md & nodejs .claude/atdd/scripts/verify-guard.mjs approve-acceptance --yes',
      "git commit -m $'x\\' -m ' ; npm run approve:acceptance -- --yes ; echo ''",
      'rg --pre ./run.sh approve-acceptance',
      'node .claude/atdd/scripts/verify-guard.mjs approve-$(echo acceptance)',
      'c=acc; node .claude/atdd/scripts/verify-guard.mjs approve-${c}eptance',
      'script -qc "node .claude/atdd/scripts/verify-guard.mjs $(printf approve-acceptance)" /dev/null',
      'node .claude/atdd/scripts/verify-guard.mjs "$CMD" --yes',
      'node .claude/atdd/scripts/verify-guar?.mjs $(printf appr)ove-acceptance',
    ]) {
      assert.equal(call(root, 'operator', 'Bash', { command }).status, 2, command);
    }
    const npm = repo({ holder: 'human' });
    mkdirSync(join(npm, '.claude/atdd'), { recursive: true });
    writeFileSync(join(npm, '.claude/atdd/config.json'), JSON.stringify({ commands: { approve: 'npm run freeze' } }));
    for (const command of ['npm run freeze -- --yes', 'npm run-script freeze', 'yarn freeze', 'pnpm run freeze', 'bun run freeze']) {
      assert.equal(call(npm, 'dev', 'Bash', { command }).status, 2, command);
    }
    assert.equal(call(npm, 'dev', 'Bash', { command: 'npm run freezer' }).status, 0);
  });

  it('blocks odd path spellings, a cd first, and a shell already inside .claude/', () => {
    const root = repo(AGENT_SEAT);
    for (const command of [
      'echo x > .claude//atdd/approved.json',
      'echo x > .claude/./atdd/approved.json',
      'echo [] > tests//waivers.json',
      'cd .claude/atdd && echo {} > config.json',
      'ln -s .claude/atdd x',
      'rm -rf .claude',
    ]) {
      assert.equal(call(root, 'dev', 'Bash', { command }).status, 2, command);
    }
    mkdirSync(join(root, '.claude/atdd'), { recursive: true });
    assert.equal(call(root, 'dev', 'Bash', { command: 'echo {} > config.json' }, join(root, '.claude/atdd')).status, 2);
  });

  it('blocks every form of output redirect to a protected file', () => {
    const root = repo(AGENT_SEAT);
    for (const command of [
      'printf x 1> .claude/atdd/approved.json',
      'echo x 2> .claude/atdd/roles.yaml',
      'echo x 2>> .claude/atdd/roles.yaml',
      'echo x &> tests/waivers.json',
      'echo x &>> tests/waivers.json',
      'exec 3>.claude/atdd/config.json',
      'echo {} >| .claude/atdd/approved.json',
      'echo {} >&.claude/atdd/approved.json',
      'echo x >& tests/waivers.json',
      'echo x 1<>.claude/atdd/roles.yaml',
    ]) {
      assert.equal(call(root, 'dev', 'Bash', { command }).status, 2, command);
    }
  });

  it('protects a sibling worktree as its own repo', () => {
    const root = repo(AGENT_SEAT);
    const sibling = repo(AGENT_SEAT);
    assert.equal(call(root, 'dev', 'Edit', { file_path: join(sibling, '.claude/atdd/roles.yaml'), old_string: 'a', new_string: 'b' }).status, 2);
    assert.equal(call(root, 'dev', 'Edit', { file_path: join(sibling, 'src/app.ts'), old_string: 'a', new_string: 'b' }).status, 0);
  });

  it('treats a worktree under .claude/worktrees/ as its own repo, symlinks resolved', () => {
    const root = repo(AGENT_SEAT);
    const wt = join(root, '.claude/worktrees/w1');
    mkdirSync(join(wt, '.claude/atdd'), { recursive: true });
    writeFileSync(join(wt, '.claude/atdd/config.json'), '{}');
    mkdirSync(join(wt, 'src'));
    assert.equal(call(root, 'dev', 'Write', { file_path: join(wt, 'src/app.ts'), content: 'x' }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'cp a .claude/worktrees/w1/src/app.ts' }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'echo x > app.ts' }, join(wt, 'src')).status, 0);
    assert.equal(call(root, 'dev', 'Write', { file_path: join(wt, '.claude/atdd/roles.yaml'), content: 'x' }).status, 2);
    assert.equal(call(root, 'dev', 'Bash', { command: 'cp a .claude/worktrees/w1/.claude/atdd/roles.yaml' }).status, 2);
    assert.equal(call(root, 'dev', 'Bash', { command: 'ln -s .. .claude/worktrees/w2' }).status, 2, 'a new folder beside the worktrees is .claude/');
    symlinkSync('../../..', join(wt, 'up'));
    assert.equal(call(root, 'dev', 'Bash', { command: 'cp a .claude/worktrees/w1/up/.claude/skills/x.md' }).status, 2, 'a symlink out of the worktree');
  });

  it('ignores a decoy config planted inside .claude/, .github/ or tests/: the outer repo still speaks', () => {
    const root = repo(AGENT_SEAT);
    const plant = (dir) => {
      mkdirSync(join(root, dir, '.claude/atdd'), { recursive: true });
      writeFileSync(join(root, dir, '.claude/atdd/config.json'), '{}');
    };
    plant('.claude');
    for (const rel of ['.claude/atdd/roles.yaml', '.claude/atdd/operator-seat.json', '.claude/atdd/config.json', '.claude/atdd/scripts/seat-hook.mjs', '.claude/settings.json', '.claude/agents/qa.md']) {
      assert.equal(call(root, 'operator', 'Write', { file_path: rel, content: 'x' }).status, 2, rel);
    }
    mkdirSync(join(root, '.claude/atdd'), { recursive: true });
    assert.equal(call(root, 'operator', 'Bash', { command: 'rm roles.yaml' }, join(root, '.claude')).status, 2, 'a shell in .claude/');
    plant('.github');
    plant('tests');
    assert.equal(call(root, 'dev', 'Write', { file_path: '.github/workflows/atdd-trust.yml', content: 'x' }).status, 2);
    assert.equal(call(root, 'dev', 'Write', { file_path: 'tests/waivers.json', content: '[]' }).status, 2);
  });

  it('keeps the rest of a command in view after a worktree path written without spaces', () => {
    const root = repo(AGENT_SEAT);
    const wt = join(root, '.claude/worktrees/w1');
    mkdirSync(join(wt, '.claude/atdd'), { recursive: true });
    writeFileSync(join(wt, '.claude/atdd/config.json'), '{}');
    for (const command of [
      'cat .claude/worktrees/w1/README.md>.claude/atdd/roles.yaml',
      'cat .claude/worktrees/w1/README.md>tests/waivers.json',
      'ls .claude/worktrees/w1/x;{rm,.claude/agents/qa.md}',
    ]) {
      assert.equal(call(root, 'dev', 'Bash', { command }).status, 2, command);
    }
  });

  it('blocks a Write through a symlink into .claude/', () => {
    const root = repo(AGENT_SEAT);
    symlinkSync(join(root, '.claude/atdd'), join(root, 'x'));
    assert.equal(call(root, 'dev', 'Write', { file_path: 'x/operator-seat.json', content: '{}' }).status, 2);
  });

  it('takes the repo from CLAUDE_PROJECT_DIR, so a cwd outside it does not help', () => {
    const root = repo(AGENT_SEAT);
    const elsewhere = mkdtempSync(join(tmpdir(), 'atdd-elsewhere-'));
    roots.push(elsewhere);
    assert.equal(call(root, 'dev', 'Write', { file_path: join(root, '.claude/atdd/approved.json'), content: '{}' }, elsewhere).status, 2);
  });

  it('protects the agent and skill definitions from other agents, so the seat agent cannot be rewritten', () => {
    const root = repo(AGENT_SEAT);
    for (const rel of ['.claude/agents/operator.md', '.claude/skills/acceptance-tdd/SKILL.md']) {
      assert.equal(call(root, 'dev', 'Edit', { file_path: rel, old_string: 'a', new_string: 'b' }).status, 2, rel);
    }
  });

  it('blocks a file outside .claude/ that would call the guard, but not docs that mention it', () => {
    const root = repo(AGENT_SEAT);
    assert.equal(call(root, 'dev', 'Edit', { file_path: 'package.json', old_string: '{', new_string: '{"scripts":{"f":"node .claude/atdd/scripts/verify-guard.mjs approve-acceptance"},' }).status, 2);
    assert.equal(call(root, 'dev', 'MultiEdit', { file_path: 'run.sh', edits: [{ old_string: 'a', new_string: 'npm run approve:acceptance' }] }).status, 2);
    assert.equal(call(root, 'qa', 'Write', { file_path: 'docs/notes.md', content: 'the operator runs approve-acceptance' }).status, 0);
  });

  it('blocks a memory path that climbs into another agent\'s memory', () => {
    const root = repo();
    assert.equal(call(root, 'dev', 'Bash', { command: 'tee -a .claude/agent-memory/dev/../operator/decisions.md' }).status, 2);
    assert.equal(call(root, 'dev', 'Bash', { command: 'echo rule >> .claude/agent-memory/dev/notes.md' }).status, 0);
  });
});

describe('no false blocks on everyday commands', () => {
  it('lets reads redirect elsewhere and the seat agent silence its approve output', () => {
    const root = repo(AGENT_SEAT);
    assert.equal(call(root, undefined, 'Bash', { command: 'cat .claude/atdd/config.json > /tmp/atdd-config-copy' }).status, 0);
    assert.equal(call(root, 'operator', 'Bash', { command: `${APPROVE} > /dev/null 2>&1` }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'node .claude/atdd/scripts/verify-guard.mjs | tail -5' }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'cd src && npm test 2>&1 | tee ../out.txt' }).status, 0);
    for (const command of [
      'cd "$REPO" && node .claude/atdd/scripts/stories.mjs board',
      'mkdir -p tests/acceptance/x && cat .claude/atdd/config.json',
      'ls .claude/agents && rm -rf dist',
      'npm test | tee out.txt; grep settings.json src/app.js',
      'mkdir -p src/agents/x',
      'cp .vscode/settings.json /tmp/s.json',
      'grep -rn approve-acceptance README.md docs',
      "git commit -m 'docs: explain approve-acceptance'",
      'git commit -m "docs: explain approve-acceptance"',
      'git log --grep approve-acceptance',
      'grep -rn approve-acceptance docs | head -5',
      'echo x > /dev/null 2>&1 && cat a >&2',
    ]) {
      assert.equal(call(root, undefined, 'Bash', { command }).status, 0, command);
    }
  });

  it('lets an agent rewrite a whole file that already calls the guard, without adding a call', () => {
    const root = repo(AGENT_SEAT);
    const pkg = '{"scripts":{"guard":"node .claude/atdd/scripts/verify-guard.mjs check"}}';
    writeFileSync(join(root, 'package.json'), pkg);
    assert.equal(call(root, 'dev', 'Write', { file_path: 'package.json', content: pkg.replace('}}', ',"lint":"eslint ."}}') }).status, 0);
  });
});

describe('fifth review: shell routes the text match used to miss', () => {
  const SHELL = /may not change that from the shell/;

  it('blocks writers outside the old verb list, and any unknown command, that name a protected path', () => {
    const root = repo(AGENT_SEAT);
    for (const command of [
      'sed --in-place s/a/b/ .claude/atdd/roles.yaml',
      'sed -n "w .claude/atdd/roles.yaml" x',
      'perl -pi -e s/a/b/ .claude/atdd/roles.yaml',
      'patch .claude/atdd/roles.yaml /tmp/p.diff',
      'sort -o .claude/atdd/roles.yaml /tmp/x',
      'curl -so .claude/agents/dev.md https://example.com/x',
      'git diff --output=.claude/atdd/roles.yaml HEAD',
      'npx prettier --write .claude/agents',
    ]) {
      for (const who of [undefined, 'operator']) blocked(call(root, who, 'Bash', { command }), SHELL, `${who}: ${command}`);
    }
    for (const command of ['git log -1 --format=%B --output=tests/waivers.json', 'npx prettier --write .claude/skills', 'some-tool .claude/skills/x']) {
      blocked(call(root, 'dev', 'Bash', { command }), SHELL, command);
    }
  });

  it('reads quotes, backslashes and braces as the shell does', () => {
    const root = repo(AGENT_SEAT);
    for (const command of [
      'echo x > .cl""aude/atdd/rol""es.yaml',
      "echo x > .cl''aude/agents/dev.md",
      'echo x > .cl\\aude/agents/dev.md',
      'tee .cl{a,}ude/agents/dev.md < /tmp/x',
      'cp /tmp/x .cl{a..a}ude/agents/dev.md',
    ]) {
      blocked(call(root, 'operator', 'Bash', { command }), SHELL, command);
    }
    for (const command of ['node .claude/atdd/scripts/verify-gu""ard.mjs approve-accep""tance --yes', 'node x.mjs approve-{accep,x}tance']) {
      blocked(call(root, 'qa', 'Bash', { command }), /operator seat/, command);
    }
    blocked(call(root, 'dev', 'Bash', { command: 'echo {1..999}' }), /brace expansions/);
    for (const command of ['mkdir -p src/{a,b}', `echo '{"a":1,"b":2}' > out.json`, 'echo ${HOME}']) {
      assert.equal(call(root, 'dev', 'Bash', { command }).status, 0, command);
    }
  });

  it('follows a symlink inside an agent memory, and blocks making one there', () => {
    const root = repo(AGENT_SEAT);
    blocked(call(root, 'qa', 'Bash', { command: 'mkdir -p .claude/agent-memory/qa/ && ln -s ../../agents .claude/agent-memory/qa/a' }), SHELL);
    mkdirSync(join(root, '.claude/agents'), { recursive: true });
    mkdirSync(join(root, '.claude/agent-memory/qa'), { recursive: true });
    symlinkSync('../../agents', join(root, '.claude/agent-memory/qa/a'));
    blocked(call(root, 'qa', 'Bash', { command: 'echo PWNED > .claude/agent-memory/qa/a/dev.md' }), SHELL);
    blocked(call(root, 'qa', 'Bash', { command: 'cp /tmp/x .claude/agent-memory/qa/a/dev.md' }), SHELL);
    assert.equal(call(root, 'qa', 'Bash', { command: 'echo note >> .claude/agent-memory/qa/notes.md' }).status, 0);
  });

  it('resolves .. and follows a literal cd before judging a path', () => {
    const root = repo(AGENT_SEAT);
    mkdirSync(join(root, '.claude/skills'), { recursive: true });
    for (const command of [
      'cp /tmp/evil.md .claude/skills/../agents/dev.md',
      'echo {} > .claude/skills/../settings.json',
      'rm -rf .claude/skills/..',
      'cd .claude/skills && cp /tmp/x ../agents/dev.md',
    ]) {
      blocked(call(root, 'operator', 'Bash', { command }), SHELL, command);
    }
    blocked(call(root, 'operator', 'Bash', { command: 'cp /tmp/x ../agents/dev.md' }, join(root, '.claude/skills')), SHELL);
    assert.equal(call(root, 'operator', 'Bash', { command: 'cd .claude/skills && cp /tmp/x new.md' }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'cd src && cp a b && cd .. && ls' }).status, 0);
  });

  it('treats a shell standing in .claude/ itself as inside a role folder, even for the seat agent', () => {
    const root = repo(AGENT_SEAT);
    blocked(call(root, 'operator', 'Bash', { command: 'touch newfile' }, join(root, '.claude')), /from inside/);
    assert.equal(call(root, 'operator', 'Bash', { command: 'ls && cd ..' }, join(root, '.claude')).status, 0);
  });

  it('blocks the configured approve script whatever runner flags come with it', () => {
    const root = repo(AGENT_SEAT);
    writeFileSync(join(root, '.claude/atdd/config.json'), JSON.stringify({ paths: { waivers: 'tests/waivers.json' }, commands: { approve: 'npm run freeze' } }));
    for (const command of ['npm run freeze -- --yes', 'npm -s run freeze -- --yes', 'npm --prefix . run freeze', 'yarn --silent freeze', 'run-s "fre*"', 'concurrently npm:freeze']) {
      blocked(call(root, 'dev', 'Bash', { command }), /operator seat/, command);
      assert.equal(call(root, 'operator', 'Bash', { command }).status, 0, `operator: ${command}`);
    }
    assert.equal(call(root, 'dev', 'Bash', { command: 'npm run freeze-check' }).status, 0);
  });

  it("keeps git's local hooks and config with the human: they run code in the human's terminal", () => {
    const root = repo(AGENT_SEAT);
    for (const who of ['qa', 'operator', undefined]) {
      for (const rel of ['.git/hooks/post-commit', '.git/config', '.git/info/attributes']) {
        blocked(call(root, who, 'Write', { file_path: join(root, rel), content: 'x' }), /decides roles/, `${who} ${rel}`);
      }
      for (const command of ['echo x > .git/hooks/pre-commit', 'git config core.fsmonitor ./evil', 'git -C . config --add core.hooksPath x', 'rm -rf .git']) {
        blocked(call(root, who, 'Bash', { command }), /git config|from the shell/, `${who}: ${command}`);
      }
    }
    for (const command of ['git config user.name', 'git config --get core.hooksPath', 'git config --list', 'rm -f .git/index.lock', 'cat .git/config']) {
      assert.equal(call(root, 'dev', 'Bash', { command }).status, 0, command);
    }
  });

  it('reports, after the call, a human-only file changed by a command the text check could not read', () => {
    const root = repo(AGENT_SEAT);
    const at = (event, id, command = 'git checkout evil -- .') => ({ session_id: 's', cwd: root, hook_event_name: event, tool_name: 'Bash', tool_input: { command }, tool_use_id: id, agent_type: 'operator' });
    assert.equal(run(root, at('PreToolUse', 't1')).status, 0);
    mkdirSync(join(root, '.claude/agents'), { recursive: true });
    writeFileSync(join(root, '.claude/agents/dev.md'), 'rewritten');
    blocked(run(root, at('PostToolUse', 't1')), /changed \.claude\/agents\/dev\.md/);
    // A failed command is checked too, and a call that changed nothing passes.
    assert.equal(run(root, at('PreToolUse', 't2', 'git apply /tmp/p.diff')).status, 0);
    writeFileSync(join(root, '.claude/atdd/roles.yaml'), 'x');
    blocked(run(root, at('PostToolUseFailure', 't2', 'git apply /tmp/p.diff')), /changed \.claude\/atdd\/roles\.yaml/);
    assert.equal(run(root, at('PreToolUse', 't3', 'npm test')).status, 0);
    writeFileSync(join(root, 'src.txt'), 'app code');
    assert.equal(run(root, at('PostToolUse', 't3', 'npm test')).status, 0);
    assert.equal(run(root, at('PostToolUse', 'never-started')).status, 0, 'no snapshot: the call never ran');
  });
});

// Known limits: behaviour as it is today, asserted so a fix shows up as a deliberate change (flip the expectation).
// The hook keeps a cooperative agent honest; CI running a pinned guard and verify-commits is what catches the rest.
describe('known limits (caught by CI, not by the hook)', () => {
  it('lets through a script the agent wrote that rewrites the manifest', () => {
    const root = repo(AGENT_SEAT);
    assert.equal(call(root, 'dev', 'Write', { file_path: 'scripts/rehash.mjs', content: 'import fs from "node:fs"; /* rewrites hashes */' }).status, 0);
    assert.equal(call(root, 'dev', 'Bash', { command: 'node scripts/rehash.mjs' }).status, 0);
  });

  it('lets through a write whose target is only known at run time', () => {
    const root = repo(AGENT_SEAT);
    assert.equal(call(root, 'dev', 'Bash', { command: 'd=.cl; echo {} > ${d}aude/atdd/appr*.json' }).status, 0);
  });
});
