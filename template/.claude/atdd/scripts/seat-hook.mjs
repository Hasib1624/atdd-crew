#!/usr/bin/env node
// PreToolUse hook (Bash|Edit|Write|MultiEdit|NotebookEdit). Ties authority to the operator seat
// (.claude/atdd/operator-seat.json), using the calling agent's type that Claude Code passes to hooks:
//   - only the agent holding the seat runs the approve command; once the human takes the seat back, it cannot. A human
//     approves from their own terminal, where this hook does not run.
//   - nobody through Claude Code writes the human's files: .claude/atdd/** (seat, config, manifest, scripts, roles),
//     .claude/settings*.json and the waivers file. The human edits them by hand.
//   - an agent writes only its own memory, .claude/agent-memory/<its name>/.
// Exit 2 blocks the call and tells the agent why; exit 0 lets it through. Imports only `node:` built-ins.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json';
const MEMORY = '.claude/agent-memory/';
const APPROVE = /approve-acceptance|approve:acceptance/;
// shortcut: Bash writes are spotted by text, so an obfuscated command gets past; the guard's hash of config.json and
// the waivers file (verify-guard.mjs check, ideally in CI) is the backstop. Upgrade to a sandboxed shell if that matters.
const SHELL_WRITE = /(?<![0-9&])>|\btee\b|\bsed\s+-i|\bperl\s+-i|\b(?:mv|cp|rm|ln|truncate|chmod|install|dd)\b|writeFile|appendFile|\bnode\s+-e|\bpython3?\s+-c|\bgit\s+(?:checkout|restore|reset|apply|stash|mv|rm)\b/;

const block = (why) => {
  process.stderr.write(`atdd seat-hook: ${why}\n`);
  process.exit(2);
};

function findRoot(from) {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG))) return d;
    if (dirname(d) === d) return resolve(from);
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  block('could not read the hook input; refusing the call to stay safe');
}

const { tool_name: tool, tool_input: args = {}, agent_type: agent, cwd = process.cwd() } = input;
const root = findRoot(cwd);
const rawSeat = readJson(join(root, SEAT), {});
const seatAgent = rawSeat?.holder === 'agent' && typeof rawSeat.agent === 'string' && rawSeat.agent ? rawSeat.agent : null;
const waivers = String(readJson(join(root, CONFIG), {})?.paths?.waivers ?? 'tests/waivers.json').replace(/\\/g, '/').replace(/^\.\//, '');
const who = agent ? `agent "${agent}"` : 'the main session';

/** Why `rel` (repo-relative, posix) is off limits to the caller, or null. */
function forbidden(rel) {
  if (rel.startsWith('.claude/atdd/') || /^\.claude\/settings(\.local)?\.json$/.test(rel) || rel === waivers) {
    return `${rel} belongs to the human; edit it by hand, outside Claude Code`;
  }
  if (rel.startsWith(MEMORY)) {
    const owner = rel.slice(MEMORY.length).split('/')[0];
    if (owner !== agent) return `${rel} is agent "${owner}"'s memory; only that agent writes it`;
  }
  return null;
}

if (tool === 'Bash') {
  const command = String(args.command ?? '');
  if (APPROVE.test(command) && (!seatAgent || agent !== seatAgent)) {
    block(
      `${who} may not approve: only the operator seat holder approves (${SEAT}: ${seatAgent ? `agent "${seatAgent}"` : 'the human, from a terminal'}). ` +
        'Stop and hand the approval to the operator.',
    );
  }
  if (SHELL_WRITE.test(command)) {
    for (const p of ['.claude/atdd/', '.claude/settings.json', '.claude/settings.local.json', waivers, MEMORY]) {
      if (!command.includes(p)) continue;
      // Memory: allowed only when every memory path in the command is the caller's own.
      if (p === MEMORY && agent && command.split(MEMORY).slice(1).every((rest) => rest.startsWith(`${agent}/`))) continue;
      block(`${who} may not change ${p} from the shell; ${p === MEMORY ? 'an agent writes only its own memory' : 'it belongs to the human'}`);
    }
  }
} else {
  const file = args.file_path ?? args.notebook_path;
  if (typeof file === 'string' && file) {
    const rel = relative(root, isAbsolute(file) ? file : resolve(cwd, file)).split(sep).join('/');
    const why = rel.startsWith('..') || isAbsolute(rel) ? null : forbidden(rel);
    if (why) block(`${who} may not write it: ${why}`);
  }
}
process.exit(0);
