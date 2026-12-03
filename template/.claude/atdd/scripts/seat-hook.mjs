#!/usr/bin/env node
// PreToolUse hook (Bash|Edit|Write|MultiEdit|NotebookEdit). Ties authority to the operator seat
// (.claude/atdd/operator-seat.json), using the calling agent's type that Claude Code passes to hooks.
//   - The seat agent may do what the human operator may (approve, edit skills, waivers, any agent's memory), except
//     change roles or how they are enforced: the seat, config.json (it decides what CI checks), roles.yaml, agent
//     definitions, signer lists, the guard's scripts, settings and every CI workflow stay with the human. Once the human takes the seat back, that agent is an ordinary agent again.
//   - Every other agent, and the main session, writes none of .claude/** or the waivers file, bar its own memory.
//   - approved.json and approvals.log are written only by the approve command.
// Exit 2 blocks the call and tells the agent why; exit 0 lets it through. Any error blocks (fails closed).
// This is a seatbelt for a cooperative agent, not a sandbox: the backstop is CI (atdd-crew check and verify-commits,
// run from a pinned release). Imports only `node:` built-ins.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json';
const MEMORY = '.claude/agent-memory/';
// Who does what: changing any of these changes someone's role or the enforcement itself, so only the human does.
// Every workflow, not only atdd's: a workflow added by a PR could report a job under the trust check's name.
// Kept in step with ROLE_PATHS in bin/atdd-crew.mjs and human_only in roles.yaml by a test.
const ROLE_FILES = [SEAT, CONFIG, '.claude/atdd/roles.yaml', '.claude/atdd/allowed_signers', '.claude/atdd/agent_signers', '.claude/settings.json', '.claude/settings.local.json'];
const ROLE_DIRS = ['.claude/agents/', '.claude/atdd/scripts/', '.github/workflows/'];
const GUARD_WRITTEN = ['.claude/atdd/approved.json', '.claude/atdd/approvals.log'];
// The same, as text in a shell command; also `.claude` or `.claude/atdd` named whole, or through a glob.
// A bare `agents/` or `settings.json` only counts under .claude (a shell standing inside .claude is checked apart).
const ROLE_TEXT = /operator-seat|roles\.yaml|allowed_signers|agent_signers|atdd\/scripts|atdd\/config\.json|verify-guard|seat-hook|\.claude\/agents\b|\.claude\/settings(?:\.local)?\.json|\.github\/workflows|\.github\/?(?=$|[\s'"*?;|&)])|\.g[\w-]*[*?[]|approved\.json|approvals\.log|\.claude(?:\/atdd)?\/?(?=$|[\s'"*?;|&)])|\.c[\w-]*[*?[]|\.claude\/(?:atdd\/)?[^\s'"]*[*?[]/;
// shortcut: Bash is read as text, so a command that builds a path at run time (variables, a script it wrote) gets past;
// CI is the backstop. Upgrade to a sandboxed shell if agents must be contained, not just kept honest.
const WRITE_VERB = /\btee\b|\bsed\s+-i|\bperl\s+-i|\b(?:mv|cp|rm|ln|truncate|chmod|chown|install|dd|touch|mkdir|rsync|unlink|find)\b|writeFile|appendFile|\bnode\s+(?:-e|--eval|-p)|\bpython3?\s+-c|\bgit\s+(?:checkout|restore|reset|apply|stash|mv|rm|clean)\b|\bcd\b|\bpushd\b/;
// Any output redirect: `>`, `>>`, `>|`, `1>`, `2>>`, `&>`, `&>>`, `>&file`, `1<>file`, `3>` (an `exec 3>file`).
const REDIRECT = /(?:\d+|&)?(?:<>|>&|>>?\|?)\s*([^\s;&|)<>]+)/g;
// What a redirect writes to, or null for a duplicated or closed descriptor (`2>&1`, `>&-`) and /dev/null.
const target = (t) => (/^(?:\d+-?|-)$/.test(t) || t === '/dev/null' ? null : t);
// A path into a worktree under .claude/ (Claude Code keeps its own in .claude/worktrees/<name>/). The token stops at
// shell punctuation, so `w1/x>file` or `w1/x;{rm,f}` keeps the rest of the command in view.
const SHELL_WORD = `[^\\s'"<>;&|(){}\`$,]`;
const IN_WORKTREE = new RegExp(`${SHELL_WORD}*\\.claude\\/worktrees\\/${SHELL_WORD}+`, 'g');
const WORKTREE_ROOT = /^\.claude\/worktrees\/[^/]+$/;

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

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isRole = (rel) => rel === '.claude' || rel === '.claude/atdd' || rel === '.github' || ROLE_FILES.includes(rel) || ROLE_DIRS.some((d) => rel.startsWith(d) || `${rel}/` === d);
const CALLS_GUARD = /approve-acceptance|approve:acceptance|verify-guard/g;
const count = (text) => (String(text ?? '').match(CALLS_GUARD) ?? []).length;

function main(input) {
  const tool = input.tool_name;
  const args = input.tool_input ?? {};
  const agent = typeof input.agent_type === 'string' && input.agent_type ? input.agent_type : null;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  // The project dir is authoritative (a subagent's cwd may be /tmp or a worktree); the cwd's own root is checked too.
  const project = process.env.CLAUDE_PROJECT_DIR ? resolve(process.env.CLAUDE_PROJECT_DIR) : findRoot(cwd) ?? resolve(cwd);
  const roots = [...new Set([project, findRoot(cwd)].filter(Boolean).map(real))];
  // Every root above a path, nearest first: each folder holding the config, and the project. A path is checked
  // against all of them, so a decoy config planted inside .claude/ or .github/ changes nothing. The one exception is a
  // worktree at <root>/.claude/worktrees/<name>: inside it, its own root speaks, not the repo it sits in.
  const rootsFor = (abs) => {
    const chain = [];
    for (let d = dirname(real(abs)); ; d = dirname(d)) {
      if (existsSync(join(d, CONFIG)) || roots.includes(d)) chain.push(d);
      if (dirname(d) === d) break;
    }
    return chain.filter((r, i) => !chain.slice(0, i).some((inner) => WORKTREE_ROOT.test(relative(r, inner).split(sep).join('/'))));
  };
  const rawSeat = readJson(join(project, SEAT), {});
  const seatAgent = rawSeat?.holder === 'agent' && typeof rawSeat.agent === 'string' && rawSeat.agent ? rawSeat.agent : null;
  const operator = Boolean(agent && agent === seatAgent);
  const config = readJson(join(project, CONFIG), {});
  const waivers = posix.normalize(String(config?.paths?.waivers ?? 'tests/waivers.json').replace(/\\/g, '/'));
  const who = agent ? `agent "${agent}"` : 'the main session';

  /** Why repo-relative posix path `rel` is off limits to the caller, or null. */
  const forbidden = (rel) => {
    if (GUARD_WRITTEN.includes(rel)) return `${rel} is written only by the approve command`;
    if (isRole(rel)) return `${rel} decides roles or enforces them; only the human changes it, by hand`;
    if (operator) return null; // the seat agent may do what the human operator may, roles aside
    if (rel.startsWith(MEMORY)) {
      const owner = rel.slice(MEMORY.length).split('/')[0];
      return owner === agent ? null : `${rel} is agent "${owner}"'s memory; only that agent (or the operator) writes it`;
    }
    if (rel.startsWith('.claude/') || rel === waivers) return `${rel} belongs to the operator (${seatAgent ? `agent "${seatAgent}"` : 'the human'})`;
    return null;
  };
  /** Why an absolute path is off limits under any root, or null. */
  const forbiddenAbs = (abs) => {
    for (const r of rootsFor(abs)) {
      const rel = relative(r, real(abs)).split(sep).join('/');
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      const why = forbidden(rel);
      if (why) return why;
    }
    return null;
  };

  if (tool === 'Bash') {
    // Collapse `//` and `/./` so path spellings cannot dodge the text match.
    // A path into a nested worktree is that worktree's own file, not .claude/: resolve it on disk (symlinks too) and
    // keep it in the text only when it really lands somewhere protected.
    const command = String(args.command ?? '')
      .replace(/\/(?:\.?\/)+/g, '/')
      .replace(IN_WORKTREE, (tok) => {
        const abs = isAbsolute(tok) ? tok : resolve(cwd, tok);
        const near = rootsFor(abs)[0];
        const inWorktree = Boolean(near) && !roots.includes(near);
        return inWorktree && !forbiddenAbs(abs) ? 'worktree-path' : tok;
      });
    // Text that only searches or describes: one quoted commit message with nothing to expand, or one grep/rg/git-log
    // call piped only into read-only filters. Anything that can run text as a command keeps the full check: a shell,
    // a package runner, $(...), process substitution, $'...', a backslash, or the grep/git options that run a program.
    const runsText =
      /\b(?:sh|bash|zsh|dash|eval|xargs|source|exec|node|nodejs|python3?|perl|env|npm|npx|yarn|pnpm|bun|bunx|deno)\b|\$\(|`|[<>]\(|\$'|\\|--pre\b|\s-O|--open-files-in-pager|--ext-diff|--textconv/.test(
        command,
      );
    const said = runsText ? command : command.replace(/^(\s*git\s+commit\b(?:\s+-[\w-]+)*?\s+-m\s*)(?:'[^']*'|"[^"$`\\]*")/, "$1''");
    const [first, ...filters] = command.split('|');
    const searching =
      !runsText &&
      !/[;&\n]/.test(command) &&
      /^\s*(?:grep|egrep|fgrep|rg|ag|git\s+(?:log|show|diff|grep|blame))\b/.test(first) &&
      filters.every((f) => /^\s*(?:head|tail|wc|sort|uniq|less|cut|cat)\b/.test(f));

    // Approval: the approve-acceptance word, the configured approve command (any package runner), or any verify-guard
    // call that is not plainly `check`.
    const configured = String(config?.commands?.approve ?? '').trim();
    const script = configured.match(/\b(?:npm|yarn|pnpm|bun)\s+(?:run(?:-script)?\s+)?(\S+)/)?.[1];
    const flat = said.replace(/\s+/g, ' ');
    const approving =
      !searching &&
      (/approve-acceptance|approve:acceptance/.test(said) ||
        (configured && !script && !/verify-guard/.test(configured) && flat.includes(configured.replace(/\s+/g, ' '))) ||
        (script && new RegExp(`\\b(?:npm|yarn|pnpm|bun)\\s+(?:run(?:-script)?\\s+)?${escape(script)}(?![\\w:-])`).test(said)) ||
        [...said.matchAll(/verify-gua\S*/g)].some((m) => {
          const after = said.slice(m.index + m[0].length);
          return !/\.test\./.test(m[0]) && !/^\s+check\b/.test(after) && !/^\s*(?:$|[;&|)])/.test(after);
        }));
    if (approving && !operator) {
      block(
        `${who} may not approve: only the operator seat holder approves (${SEAT}: ${seatAgent ? `agent "${seatAgent}"` : 'the human, from a terminal'}). ` +
          'Stop and hand the approval to the operator.',
      );
    }

    // Writes, one command segment at a time, so `cd "$REPO" && node .claude/atdd/scripts/stories.mjs board` is fine.
    const own = agent ? new RegExp(`\\.claude/agent-memory/${escape(agent)}/(?![^\\s'"]*\\.\\.)[^\\s'"]*`, 'g') : null;
    const sensitive = operator
      ? (text) => ROLE_TEXT.test(text)
      : (text) => ROLE_TEXT.test(text) || /\.claude\b|agent-memory/.test(text) || text.includes(waivers) || text.includes(basename(waivers));
    // Split on && || ; | and newlines, but not the | of a `>|` redirect.
    for (const segment of command.split(/&&|\|\||(?<!>)\||[;\n]/)) {
      const rest = own && !operator ? segment.replace(own, '') : segment;
      const targets = [...rest.matchAll(REDIRECT)].map((m) => target(m[1])).filter(Boolean);
      if ((WRITE_VERB.test(rest) && sensitive(rest)) || targets.some(sensitive)) {
        block(`${who} may not change that from the shell: ${operator ? 'roles stay with the human' : `.claude/** and ${waivers} belong to the operator (an agent writes only its own memory)`}`);
      }
    }
    // A shell already inside a protected folder (a `cd` from an earlier call) writes there with bare file names.
    const inside = rootsFor(join(cwd, 'x')).some((r) => {
      const rel = relative(r, real(cwd)).split(sep).join('/');
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false;
      return Boolean(forbidden(rel) || forbidden(`${rel}/x`));
    });
    if (inside && (WRITE_VERB.test(command) || [...command.matchAll(REDIRECT)].some((m) => target(m[1])))) {
      block(`${who} may not write from inside ${cwd}; it belongs to ${operator ? 'the human' : 'the operator'}`);
    }
    return;
  }

  const file = args.file_path ?? args.notebook_path;
  if (typeof file === 'string' && file) {
    const abs = isAbsolute(file) ? file : resolve(cwd, file);
    const why = forbiddenAbs(abs);
    if (why) block(`${who} may not write it: ${why}`);
    // A script that newly calls the approve command is a way round the Bash check; only docs may mention it.
    if (!operator && !/\.mdx?$/i.test(file)) {
      const edits = [{ old_string: args.old_string, new_string: args.new_string }, ...(Array.isArray(args.edits) ? args.edits : [])];
      const added =
        tool === 'Write' || tool === 'NotebookEdit'
          ? count(args.content ?? args.new_source) > count(readText(abs))
          : edits.some((e) => count(e?.new_string) > count(e?.old_string));
      if (added) block(`${who} may not write a file that calls the guard (${file}); the operator wires up approval commands`);
    }
  }
}

try {
  main(JSON.parse(readFileSync(0, 'utf8')));
} catch (err) {
  block(`could not check this call (${err?.message ?? err}); refusing it to stay safe`);
}
process.exit(0);
