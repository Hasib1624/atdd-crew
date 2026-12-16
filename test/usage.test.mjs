import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'template/.claude/atdd/scripts/usage.mjs');
const homes = [];
after(() => homes.forEach((h) => rmSync(h, { recursive: true, force: true })));

const slug = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
const put = (file, text) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
/** A repo with stories 001 and 002, and an empty Claude Code config folder beside it. */
function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'atdd-usage-')));
  homes.push(home);
  const root = join(home, 'app');
  put(join(root, '.claude/atdd/config.json'), '{}');
  for (const id of ['001', '002']) put(join(root, `docs/stories/${id}-a.md`), '');
  const projects = join(home, 'claude/projects');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, 'claude') } });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const rows = () => readFileSync(join(root, 'docs/stories/usage/001.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { home, root, projects, folder: join(projects, slug(root)), run, rows };
}
let clock = 0;
const stamp = () => new Date(Date.UTC(2026, 0, 1) + 1000 * ++clock).toISOString();
const request = (id, output, content = []) => ({ type: 'assistant', timestamp: stamp(), message: { id, model: 'm1', content, usage: { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: output } } });
const call = (description, prompt = 'x') => [{ type: 'tool_use', name: 'Agent', input: { description, prompt } }];
const lines = (list) => list.map((d) => `${JSON.stringify(d)}\n`).join('');
function agent(folder, session, id, cwd, description, requests, { prompt = 'SECRET prompt', meta = true } = {}) {
  const base = join(folder, session, 'subagents', `agent-${id}`);
  put(`${base}.jsonl`, lines([{ type: 'user', cwd, attributionAgent: 'dev', message: { role: 'user', content: prompt } }, ...requests]));
  if (meta) put(`${base}.meta.json`, JSON.stringify({ agentType: 'dev', description }));
}

describe('usage.mjs', () => {
  it('counts each request once, by agent, phase and step, across retries and a forked session', () => {
    const { root, folder, run, rows } = setup();
    const twice = request('a1', 5);
    agent(folder, 's1', 'one', root, '001 B1 C step-1', [twice, twice, request('a2', 7)]);
    agent(folder, 's1', 'two', root, '001 B1 C step-1', [request('a3', 1)]);
    agent(folder, 's1', 'other', root, '002 B1 A tests', [request('a4', 1000)]);
    put(join(folder, 's1.jsonl'), lines([
      request('m1', 2, call('001 B1 A tests')), // before any call: counts for the first one
      request('m2', 3, call('001 B1 C step-1')),
      request('m3', 4, call('002 B1 A tests')),
      request('m4', 2000), // story 002
    ]));
    cpSync(join(folder, 's1'), join(folder, 's2'), { recursive: true });
    cpSync(join(folder, 's1.jsonl'), join(folder, 's2.jsonl'));

    const r = run('1');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /\| dev \| 2 \| 3 \| 3 \| 30 \| 300 \| 13 \| \$0\.000 \+ \? \| m1 \|/);
    assert.match(r.out, /\| B1 C step-1 dev \| 2 \| 3 \|/);
    assert.match(r.out, /model without a known price/);
    assert.match(r.out, /\| orchestrator \|  \| 3 \| 3 \| 30 \| 300 \| 9 \| \$0\.000 \+ \? \| m1 \|/);
    assert.deepEqual(rows().filter((x) => x.agent === 'orchestrator').map((x) => [x.phase, x.output]), [['A', 5], ['C', 4]]);
    assert.doesNotMatch(JSON.stringify(rows()), /SECRET/);
    assert.doesNotMatch(run('1', '--summary').out, /step-1/);
  });

  it('prices each request by model, cache lifetime, prompt length and speed', () => {
    const { root, folder, run, rows } = setup();
    const M = 1_000_000;
    const priced = (id, model, usage) => ({ type: 'assistant', timestamp: stamp(), message: { id, model, usage } });
    const cost = { // step: [expected dollars, request]
      'step-1': [2 + 2.5 + 4 + 0.1 + 10, priced('a1', 'claude-sonnet-5-5', { input_tokens: M, cache_creation_input_tokens: 2 * M, cache_creation: { ephemeral_1h_input_tokens: M, ephemeral_5m_input_tokens: M }, cache_read_input_tokens: M, output_tokens: M })],
      'step-2': [0.001 + 0.5, priced('a2', 'claude-haiku-5-5', { input_tokens: 0, cache_read_input_tokens: 100_000, output_tokens: M })],
      'step-3': [0.0005 + 0.005 + 2.5, priced('a3', 'claude-haiku-5-5', { input_tokens: 1000, cache_read_input_tokens: 100_000, output_tokens: M })],
      'step-4': [40 * 1.1, priced('a4', 'claude-opus-5-5', { speed: 'fast', inference_geo: 'us', output_tokens: M })],
      'step-5': [5, priced('a5', 'claude-haiku-4-5-20251001', { output_tokens: M })],
    };
    for (const [step, [, req]] of Object.entries(cost)) agent(folder, 's1', step, root, `001 B1 C ${step}`, [req]);
    const r = run('001');
    assert.equal(r.status, 0, r.out);
    for (const row of rows()) assert.ok(Math.abs(row.usd - cost[row.step][0]) < 1e-9, `${row.step}: ${row.usd}`);
    assert.match(r.out, /\| B1 C step-1 dev \| .* \| \$18\.600 \| claude-sonnet-5-5 \|/);
    assert.doesNotMatch(r.out, /\+ \?|known price/);
  });

  it('places an unlabelled run by the story path in its prompt, and reads worktrees but not a sibling repo', () => {
    const { root, projects, folder, run, rows } = setup();
    const worktree = join(root, '.claude/worktrees/w');
    agent(join(projects, slug(worktree)), 's1', 'one', worktree, '', [request('a1', 5)], { prompt: 'Story:\ndocs/stories/001-a.md, after docs/stories/002-a.md', meta: false });
    agent(`${folder}-old`, 's2', 'two', `${root}-old`, '001 B1 C step-1', [request('a2', 9)]);
    const r = run('001');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /warn {2}no tokens found for the main session/);
    assert.deepEqual(rows().map((x) => [x.agent, x.phase, x.output]), [['dev', '?', 5]]);
  });

  it('keeps saved rows whose transcript is gone', () => {
    const { root, folder, run, rows } = setup();
    agent(folder, 's1', 'one', root, '001 B1 A tests', [request('a1', 5)]);
    run('001');
    rmSync(folder, { recursive: true });
    assert.match(run('001').out, /no transcripts left on this machine/);
    agent(folder, 's2', 'two', root, '001 B1 C step-1', [request('a2', 7)]);
    assert.equal(run('001').status, 0);
    assert.deepEqual(rows().map((x) => x.output), [5, 7]);
  });

  it('fails without saving when there is nothing to count', () => {
    const { root, folder, run } = setup();
    assert.match(run('001').out, /no agent runs found for story 001/);
    assert.match(run('9').out, /no story 009/);
    assert.equal(run('../x').status, 2);
    agent(folder, 's1', 'one', root, '001 B1 A tests', [{ type: 'assistant', message: { id: 'a1', tokens: 5 } }]);
    const r = run('001');
    assert.equal(r.status, 1);
    assert.match(r.out, /transcript format may have changed/);
    assert.equal(existsSync(join(root, 'docs/stories/usage')), false);
  });
});
