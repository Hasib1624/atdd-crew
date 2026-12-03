#!/usr/bin/env node
// PreToolUse hook (Bash|Edit|Write|MultiEdit|NotebookEdit). Ties authority to the operator seat
// (.claude/atdd/operator-seat.json), using the calling agent's type that Claude Code passes to hooks:
//   - only the agent holding the seat runs the approve command; once the human takes the seat back, it cannot. A human
//     approves from their own terminal, where this hook does not run.
//   - nobody through Claude Code writes .claude/** (seat, config, manifest, scripts, roles, agents, skills, settings),
//     the waivers file or the CI workflow .github/workflows/atdd.yml. The human edits them by hand.
//   - an agent writes only its own memory, .claude/agent-memory/<its name>/.
// Exit 2 blocks the call and tells the agent why; exit 0 lets it through. Any error blocks (fails closed).
// This is a seatbelt for a cooperative agent, not a sandbox: the backstop is CI (atdd-crew check and verify-commits,
// run from a pinned release). Imports only `node:` built-ins.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json';
const MEMORY = '.claude/agent-memory/';
const WORKFLOW = '.github/workflows/atdd.yml'; // the CI check that backs this hook up
// shortcut: Bash is read as text, so a command that builds a path at run time (variables, a script it wrote) gets past;
// CI is the backstop. Upgrade to a sandboxed shell if agents must be contained, not just kept honest.
const WRITE_VERB = /\btee\b|\bsed\s+-i|\bperl\s+-i|\b(?:mv|cp|rm|ln|truncate|chmod|chown|install|dd|touch|mkdir|rsync|unlink)\b|writeFile|appendFile|\bnode\s+(?:-e|--eval|-p)|\bpython3?\s+-c|\bgit\s+(?:checkout|restore|reset|apply|stash|mv|rm|clean)\b|\bcd\b|\bpushd\b/;
const REDIRECT = /(?<![0-9&<])>>?\|?\s*([^\s;&|)]+)/g;

const block = (why) => {
  process.stderr.write(`atdd seat-hook: ${why}\n`);
  process.exit(2);
};

const real = (p) => {
  // Real path of p, or of its nearest existing parent with the rest appended (for files not written yet).
  try {
    return realpathSync(p);
  } catch {
    const up = dirname(p);
    return up === p ? p : join(real(up), basename(p));
  }
};

function findRoot(from) {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG))) return d;
    if (dirname(d) === d) return null;
  }
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function main(input) {
  const tool = input.tool_name;
  const args = input.tool_input ?? {};
  const agent = typeof input.agent_type === 'string' && input.agent_type ? input.agent_type : null;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  // The project dir is authoritative (a subagent's cwd may be /tmp or a worktree); the cwd's own root is checked too.
  const project = process.env.CLAUDE_PROJECT_DIR ? resolve(process.env.CLAUDE_PROJECT_DIR) : findRoot(cwd) ?? resolve(cwd);
  const roots = [...new Set([project, findRoot(cwd)].filter(Boolean).map(real))];
  const rawSeat = readJson(join(project, SEAT), {});
  const seatAgent = rawSeat?.holder === 'agent' && typeof rawSeat.agent === 'string' && rawSeat.agent ? rawSeat.agent : null;
  const config = readJson(join(project, CONFIG), {});
  const waivers = posix.normalize(String(config?.paths?.waivers ?? 'tests/waivers.json').replace(/\\/g, '/'));
  const who = agent ? `agent "${agent}"` : 'the main session';

  /** Why repo-relative posix path `rel` is off limits to the caller, or null. */
  const forbidden = (rel) => {
    if (rel.startsWith(MEMORY)) {
      const owner = rel.slice(MEMORY.length).split('/')[0];
      return owner === agent ? null : `${rel} is agent "${owner}"'s memory; only that agent writes it`;
    }
    if (rel === '.claude' || rel.startsWith('.claude/') || rel === waivers || rel === WORKFLOW) return `${rel} belongs to the human; edit it by hand, outside Claude Code`;
    return null;
  };
  /** Why an absolute path is off limits under any root, or null. */
  const forbiddenAbs = (abs) => {
    for (const r of roots) {
      const rel = relative(r, real(abs)).split(sep).join('/');
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      const why = forbidden(rel);
      if (why) return why;
    }
    return null;
  };

  if (tool === 'Bash') {
    const raw = String(args.command ?? '');
    // Collapse `//` and `/./` so path spellings cannot dodge the text match.
    const command = raw.replace(/\/(?:\.?\/)+/g, '/');

    // Approval: the approve-acceptance word, the configured approve command, or any verify-guard call not plainly `check`.
    const approveWords = ['approve-acceptance', 'approve:acceptance'];
    const configured = String(config?.commands?.approve ?? '').trim();
    const npmScript = configured.match(/\bnpm\s+run\s+(\S+)/)?.[1];
    if (configured && !npmScript && !/verify-guard/.test(configured)) approveWords.push(configured);
    const approving =
      approveWords.some((w) => command.includes(w)) ||
      (npmScript && new RegExp(`\\brun\\s+${escape(npmScript)}(?![\\w:-])`).test(command)) ||
      [...command.matchAll(/verify-guard(?:\.mjs)?(?![\w.-])/g)].some((m) => !/^\s+check\b/.test(command.slice(m.index + m[0].length)) && !/^\s*(?:$|[;&|)])/.test(command.slice(m.index + m[0].length)));
    if (approving && (!seatAgent || agent !== seatAgent)) {
      block(
        `${who} may not approve: only the operator seat holder approves (${SEAT}: ${seatAgent ? `agent "${seatAgent}"` : 'the human, from a terminal'}). ` +
          'Stop and hand the approval to the operator.',
      );
    }

    // Writes. Drop the caller's own memory paths (without `..`) first, then look for anything that names .claude or the waivers file.
    const own = agent ? new RegExp(`\\.claude/agent-memory/${escape(agent)}/(?![^\\s'"]*\\.\\.)[^\\s'"]*`, 'g') : null;
    const rest = own ? command.replace(own, '') : command;
    const sensitive = (text) => /\.claude\b|agent-memory|atdd\.yml|operator-seat|approved\.json|roles\.yaml|settings(?:\.local)?\.json|verify-guard|seat-hook/.test(text) || text.includes(waivers) || text.includes(basename(waivers));
    // A shell already inside .claude/ (a `cd` from an earlier call) writes there with bare file names.
    const inside = roots.some((r) => {
      const rel = relative(r, real(cwd)).split(sep).join('/');
      return rel === '.claude' || (rel.startsWith('.claude/') && !(agent && rel.startsWith(`${MEMORY}${agent}`)));
    });
    const targets = [...rest.matchAll(REDIRECT)].map((m) => m[1]).filter((t) => t !== '/dev/null');
    if ((WRITE_VERB.test(rest) && sensitive(rest)) || targets.some(sensitive) || (inside && (WRITE_VERB.test(rest) || targets.length > 0))) {
      block(`${who} may not change .claude/** or ${waivers} from the shell; they belong to the human (an agent writes only its own memory)`);
    }
    return;
  }

  const file = args.file_path ?? args.notebook_path;
  if (typeof file === 'string' && file) {
    const why = forbiddenAbs(isAbsolute(file) ? file : resolve(cwd, file));
    if (why) block(`${who} may not write it: ${why}`);
    // A script that calls the approve command is a way round the Bash check; only docs may mention it.
    const text = [args.content, args.new_string, args.new_source, ...(Array.isArray(args.edits) ? args.edits.map((e) => e?.new_string) : [])].join('\n');
    if (!/\.mdx?$/i.test(file) && /approve-acceptance|approve:acceptance|verify-guard/.test(text)) {
      block(`${who} may not write a file that calls the guard (${file}); the human wires up approval commands`);
    }
  }
}

try {
  main(JSON.parse(readFileSync(0, 'utf8')));
} catch (err) {
  block(`could not check this call (${err?.message ?? err}); refusing it to stay safe`);
}
process.exit(0);
