#!/usr/bin/env node
// One fresh Claude Code session per story: node .claude/atdd/scripts/run-stories.mjs <NNN>... [--root <dir>] [-- <claude args>]
//   Runs `claude -p "/acceptance-tdd-batch <NNN>"` for each story in order and stops at the first that does not end `done`.
//   Only for an agent in the operator seat: a headless session cannot ask the human. Arguments after `--` go to claude
//   (permission mode, allowed tools); none are added. CLAUDE_BIN names another claude executable. Node built-ins only.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const CONFIG = '.claude/atdd/config.json';
const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const claudeArgs = sep >= 0 ? argv.splice(sep).slice(1) : [];
const ri = argv.indexOf('--root');
const rootArg = ri >= 0 ? argv.splice(ri, 2)[1] : undefined;

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}
function findRoot(from) {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG))) return d;
    if (dirname(d) === d) return resolve(from);
  }
}
if (!argv.length || argv.some((a) => !/^\d{1,3}$/.test(a))) fail('usage: run-stories.mjs <NNN>... [--root <dir>] [-- <claude args>]', 2);
const root = rootArg ? resolve(rootArg) : findRoot(process.cwd());
const json = (rel) => {
  try {
    return JSON.parse(readFileSync(join(root, rel), 'utf8'));
  } catch (err) {
    return fail(`${rel}: ${err.message}`, 2);
  }
};
if (json('.claude/atdd/operator-seat.json').holder !== 'agent') fail('an agent must hold the operator seat (.claude/atdd/operator-seat.json)', 2);
const storiesDir = join(root, json(CONFIG).paths?.stories ?? 'docs/stories');

function status(id) {
  const file = existsSync(storiesDir) && readdirSync(storiesDir).find((f) => f.startsWith(`${id}-`) && f.endsWith('.md'));
  if (!file) fail(`no story ${id} in ${storiesDir}`);
  return readFileSync(join(storiesDir, file), 'utf8').match(/^status:\s*([\w-]+)/m)?.[1];
}

const ids = argv.map((a) => a.padStart(3, '0'));
ids.forEach(status); // an unknown id fails before any session is paid for
for (const id of ids) {
  if (status(id) === 'done') { console.log(`story ${id}: already done`); continue; }
  console.log(`story ${id}: new session`);
  const r = spawnSync(process.env.CLAUDE_BIN ?? 'claude', ['-p', `/acceptance-tdd-batch ${id}`, ...claudeArgs], { cwd: root, stdio: 'inherit' });
  if (r.error) fail(`claude: ${r.error.message}`);
  if (r.status !== 0) fail(`story ${id}: claude exited ${r.status ?? r.signal}; stopping`);
  if (status(id) !== 'done') fail(`story ${id}: ended "${status(id)}", not done; stopping`);
  console.log(`story ${id}: done`);
}
