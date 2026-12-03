#!/usr/bin/env node
// PreToolUse hook (Bash|Edit|Write|MultiEdit|NotebookEdit), and PostToolUse/PostToolUseFailure hook (Bash). Ties
// authority to the operator seat (.claude/atdd/operator-seat.json), using the calling agent's type that Claude Code
// passes to hooks.
//   - The seat agent may do what the human operator may (approve, edit skills, waivers, any agent's memory), except
//     change roles or how they are enforced: the seat, config.json (it decides what CI checks), roles.yaml, agent
//     definitions, signer lists, the guard's scripts, settings, every CI workflow and git's local hooks and config
//     stay with the human. Once the human takes the seat back, that agent is an ordinary agent again.
//   - Every other agent, and the main session, writes none of .claude/** or the waivers file, bar its own memory.
//   - approved.json and approvals.log are written only by the approve command.
// Before a Bash call the hook reads the command as text; after it, it compares the human-only files with a snapshot
// taken before, so a command that changed them by any route (a branch switch, a script) is reported.
// Exit 2 blocks the call and tells the agent why; exit 0 lets it through. Any error blocks (fails closed).
// This is a seatbelt for a cooperative agent, not a sandbox: the backstop is CI (atdd-crew check and verify-commits,
// run from a pinned release). Imports only `node:` built-ins.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

const CONFIG = '.claude/atdd/config.json';
const SEAT = '.claude/atdd/operator-seat.json';
const MEMORY = '.claude/agent-memory/';
// Who does what: changing any of these changes someone's role or the enforcement itself, so only the human does.
// Every workflow, not only atdd's: a workflow added by a PR could report a job under the trust check's name.
// Kept in step with ROLE_PATHS in bin/atdd-crew.mjs and human_only in roles.yaml by a test.
const ROLE_FILES = [SEAT, CONFIG, '.claude/atdd/roles.yaml', '.claude/atdd/allowed_signers', '.claude/atdd/agent_signers', '.claude/settings.json', '.claude/settings.local.json'];
const ROLE_DIRS = ['.claude/agents/', '.claude/atdd/scripts/', '.github/workflows/'];
// Local only (git never commits them, so CI cannot see them): code here runs in the human's terminal, where approval
// and signing work.
const GIT_LOCAL = ['.git/config', '.git/hooks/', '.git/info/'];
const GUARD_WRITTEN = ['.claude/atdd/approved.json', '.claude/atdd/approvals.log'];
// The same, as text in a shell command; also `.claude`, `.claude/atdd`, `.github` or `.git` named whole, or through a
// glob. A bare `agents/` or `settings.json` only counts under .claude (a shell standing inside .claude is checked apart).
const ROLE_TEXT = /operator-seat|roles\.yaml|allowed_signers|agent_signers|atdd\/scripts|atdd\/config\.json|verify-guard|seat-hook|\.claude\/agents\b|\.claude\/settings(?:\.local)?\.json|\.github\/workflows|\.github\/?(?=$|[\s*?;|&)])|\.git\/(?:config|hooks|info)\b|\.git\/?(?=$|[\s*?;|&)])|\.g[\w-]*[*?[]|approved\.json|approvals\.log|\.claude(?:\/atdd)?\/?(?=$|[\s*?;|&)])|\.c[\w-]*[*?[]|\.claude\/(?:atdd\/)?\S*[*?[]/;
// shortcut: Bash is read as text, so a command that builds a path at run time (variables, a script it wrote) gets past
// the text check; the after-call snapshot catches it for human-only files, CI for the rest. Upgrade to a sandboxed
// shell if agents must be contained, not just kept honest.
// Writes hidden in commands that otherwise only read (see READ_CMDS), and writers later in a segment (`xargs rm`).
const WRITE_VERB =
  /\btee\b|\bsed\b.*(?:\s-[a-zA-Z]*i|--in-place|[/;\s}][wWe]\s)|\bsort\b.*\s-[a-zA-Z]*o|\btree\b.*\s-o\b|--output\b|\bperl\b|\bruby\b|\bawk\b|\bpatch\b|\bcurl\b|\bwget\b|\b(?:mv|cp|rm|ln|truncate|chmod|chown|install|dd|touch|mkdir|rsync|unlink|find)\b|writeFile|appendFile|\bnode\s+(?:-e|--eval|-p)|\bpython3?\s+-c|\bgit\s+(?:-[Cc]\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*(?:checkout|switch|restore|reset|apply|am|stash|mv|rm|clean|config)\b/;
// Commands that only read (WRITE_VERB catches their writing flags), and git subcommands that leave files alone.
// A segment that names a protected path with any other leading command counts as a write.
const READ_CMDS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ls', 'tree', 'wc', 'stat', 'file', 'diff', 'cmp', 'comm', 'jq', 'sed', 'sort', 'cut', 'tr', 'echo', 'printf', 'test', '[', 'realpath', 'readlink', 'du', 'basename', 'dirname', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'shasum', 'od', 'hexdump', 'strings', 'column', 'nl', 'pwd', 'true', 'false', 'cd', 'pushd', 'popd']);
const READ_GIT = new Set(['log', 'show', 'diff', 'status', 'grep', 'blame', 'ls-files', 'ls-tree', 'cat-file', 'rev-parse', 'add', 'commit', 'check-ignore', 'shortlog', 'describe', 'rev-list', 'merge-base', 'diff-tree']);
// Running a script file (not inline code) reads the script; what the script then does is the known limit above.
const SCRIPT_RUNNER = /^(?:node|nodejs|python3?|bash|sh|zsh)$/;
// Any output redirect: `>`, `>>`, `>|`, `1>`, `2>>`, `&>`, `&>>`, `>&file`, `1<>file`, `3>` (an `exec 3>file`).
const REDIRECT = /(?:\d+|&)?(?:<>|>&|>>?\|?)\s*([^\s;&|)<>]+)/g;
// What a redirect writes to, or null for a duplicated or closed descriptor (`2>&1`, `>&-`) and /dev/null.
const target = (t) => (/^(?:\d+-?|-)$/.test(t) || t === '/dev/null' ? null : t);
// A path into a worktree under .claude/ (Claude Code keeps its own in .claude/worktrees/<name>/). The token stops at
// shell punctuation, so `w1/x>file` or `w1/x;{rm,f}` keeps the rest of the command in view.
const SHELL_WORD = `[^\\s'"<>;&|(){}\`$,]`;
const IN_WORKTREE = new RegExp(`${SHELL_WORD}*\\.claude\\/worktrees\\/${SHELL_WORD}+`, 'g');
const WORKTREE_ROOT = /^\.claude\/worktrees\/[^/]+$/;
const MAX_EXPANSIONS = 256;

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
const under = (rel, list) => list.some((d) => (d.endsWith('/') ? rel.startsWith(d) || `${rel}/` === d : rel === d));
const isRole = (rel) => ['.claude', '.claude/atdd', '.github', '.git'].includes(rel) || under(rel, [...ROLE_FILES, ...ROLE_DIRS, ...GIT_LOCAL]);
const CALLS_GUARD = /approve-acceptance|approve:acceptance|verify-guard/g;
const count = (text) => (String(text ?? '').match(CALLS_GUARD) ?? []).length;

/** Text as the shell will see it once quotes and backslashes are gone: `.cl""aude` and `.cl\aude` are `.claude`. */
const unquote = (s) => s.replace(/['"\\]/g, '').replace(/\/(?:\.?\/)+/g, '/');

/** Every brace expansion of `s` (`{a,b}`, `{a..c}`, `{1..3}`), or null past MAX_EXPANSIONS. `${var}` is left alone. */
function expand(s) {
  const m = s.match(/(?<!\$)\{([^{}\s]*(?:,|\.\.)[^{}\s]*)\}/);
  if (!m) return [s];
  let alts = m[1].split(',');
  const range = m[1].match(/^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])$/);
  if (range) {
    const num = /\d/.test(range[1]);
    const [a, b] = num ? [Number(range[1]), Number(range[2])] : [range[1].charCodeAt(0), range[2].charCodeAt(0)];
    if (Math.abs(b - a) >= MAX_EXPANSIONS) return null;
    alts = [];
    for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) alts.push(num ? String(i) : String.fromCharCode(i));
  }
  const out = [];
  for (const alt of alts) {
    const more = expand(s.slice(0, m.index) + alt + s.slice(m.index + m[0].length));
    if (!more || out.push(...more) > MAX_EXPANSIONS) return null;
  }
  return out;
}

/** The command a segment runs, past `VAR=x`, `sudo`, `time` and a leading `(`. */
function leadingWords(segment) {
  const w = segment.trim().split(/\s+/);
  w[0] = (w[0] ?? '').replace(/^[({!]+/, '');
  while (w.length && (!w[0] || /^\w+=/.test(w[0]) || ['sudo', 'time', 'command', 'nice', 'nohup'].includes(w[0]))) w.shift();
  return w;
}

/** True when a segment's leading command only reads (its writing flags are WRITE_VERB's job). */
function readOnly(segment) {
  const w = leadingWords(segment);
  const cmd = basename(w[0] ?? '');
  if (READ_CMDS.has(cmd)) return true;
  if (cmd === 'git') {
    let i = 1;
    while (i < w.length && w[i].startsWith('-')) i += /^-[Cc]$/.test(w[i]) ? 2 : 1;
    return READ_GIT.has(w[i]);
  }
  return SCRIPT_RUNNER.test(cmd) && Boolean(w[1]) && !w[1].startsWith('-');
}

/** True for a `git config` that sets something: it can make git run code in the human's terminal (core.fsmonitor). */
function gitConfigWrite(segment) {
  const w = leadingWords(segment);
  if (basename(w[0] ?? '') !== 'git') return false;
  let i = 1;
  while (i < w.length && w[i].startsWith('-')) i += /^-[Cc]$/.test(w[i]) ? 2 : 1;
  if (w[i] !== 'config') return false;
  const args = w.slice(i + 1);
  if (args.some((a) => /^(?:--get\S*|--list|-l|get|list|--show-\S+)$/.test(a))) return false;
  return args.filter((a) => !a.startsWith('-')).length !== 1 || args.some((a) => /^(?:--(?:unset|add|replace|edit|remove|rename)\S*|-e|set|unset|edit)$/.test(a));
}

/** sha256 of each human-only file (and git's local config, hooks and info) under `root`, keyed by repo path. */
function snapshot(root) {
  const out = {};
  const add = (rel) => {
    const p = join(root, rel);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(p)}`;
    else if (st.isDirectory()) for (const e of readdirSync(p)) add(`${rel}/${e}`);
    else out[rel] = createHash('sha256').update(readFileSync(p)).digest('hex');
  };
  for (const p of [...ROLE_FILES, ...ROLE_DIRS, ...GIT_LOCAL]) add(p.replace(/\/$/, ''));
  return out;
}

/** Where the before-snapshot of one Bash call lives: keyed by project, session and tool call. */
const snapshotFile = (project, input) => {
  const id = `${project}\0${input.session_id ?? ''}\0${input.tool_use_id ?? JSON.stringify(input.tool_input ?? {})}`;
  return join(tmpdir(), `atdd-seat-${createHash('sha256').update(id).digest('hex').slice(0, 24)}.json`);
};

function main(input) {
  const tool = input.tool_name;
  const args = input.tool_input ?? {};
  const agent = typeof input.agent_type === 'string' && input.agent_type ? input.agent_type : null;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  // The project dir is authoritative (a subagent's cwd may be /tmp or a worktree); the cwd's own root is checked too.
  const project = process.env.CLAUDE_PROJECT_DIR ? resolve(process.env.CLAUDE_PROJECT_DIR) : findRoot(cwd) ?? resolve(cwd);
  const who = agent ? `agent "${agent}"` : 'the main session';

  // After a Bash call: did it change a human-only file, by whatever route?
  if (input.hook_event_name === 'PostToolUse' || input.hook_event_name === 'PostToolUseFailure') {
    if (tool !== 'Bash') return;
    const file = snapshotFile(project, input);
    const before = readJson(file, null);
    if (!before) return; // the call was blocked before it ran, or its snapshot is gone
    unlinkSync(file);
    const now = snapshot(project);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((k) => before[k] !== now[k]).sort();
    if (changed.length) {
      block(
        `that command (run by ${who}) changed ${changed.join(', ')}. These decide roles or run in the human's terminal; only the human changes them. ` +
          'Stop and tell the human what changed (if they were editing those files by hand just now, it may be their change).',
      );
    }
    return;
  }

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
  /** Repo-relative paths of an absolute path, nearest root first (symlinks followed); '' is a root itself. */
  const relsOf = (abs) =>
    rootsFor(abs)
      .map((r) => relative(r, real(abs)).split(sep).join('/'))
      .filter((rel) => !rel.startsWith('..') && !isAbsolute(rel));
  /** Why an absolute path is off limits under any root, or null. */
  const forbiddenAbs = (abs) => {
    for (const rel of relsOf(abs)) {
      const why = rel && forbidden(rel);
      if (why) return why;
    }
    return null;
  };

  if (tool === 'Bash') {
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
    const message = runsText ? command : command.replace(/^(\s*git\s+commit\b(?:\s+-[\w-]+)*?\s+-m\s*)(?:'[^']*'|"[^"$`\\]*")/, "$1''");
    const [first, ...filters] = command.split('|');
    const searching =
      !runsText &&
      !/[;&\n]/.test(command) &&
      /^\s*(?:grep|egrep|fgrep|rg|ag|git\s+(?:log|show|diff|grep|blame))\b/.test(first) &&
      filters.every((f) => /^\s*(?:head|tail|wc|sort|uniq|less|cut|cat)\b/.test(f));
    // From here on the command is read as the shell runs it: quotes and backslashes dropped, braces expanded.
    const variants = expand(unquote(message));
    if (!variants) block(`${who} ran a command with more than ${MAX_EXPANSIONS} brace expansions; spell the paths out`);

    // Approval: the approve-acceptance word, the configured approve command (any package runner, any flags), or any
    // verify-guard call that is not plainly `check`.
    const configured = unquote(String(config?.commands?.approve ?? '').trim());
    const script = configured.match(/\b(?:npm|yarn|pnpm|bun)\s+(?:run(?:-script)?\s+)?(\S+)/)?.[1];
    // Same reading as the guard's scriptsIn: any word of a runner segment, flags and `npm:` prefixes aside, globs too.
    const runsScript = (text) =>
      text.split(/&&|\|\||[;|\n&]/).some(
        (seg) =>
          /\b(?:npm|yarn|pnpm|bun|npx|run-s|run-p|npm-run-all|concurrently)\b/.test(seg) &&
          seg
            .trim()
            .split(/\s+/)
            .map((w) => w.replace(/^npm:/, ''))
            .some((w) => w === script || (w.includes('*') && new RegExp(`^${w.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(script))),
      );
    const approves = (text) =>
      /approve-acceptance|approve:acceptance/.test(text) ||
      Boolean(configured && !script && !/verify-guard/.test(configured) && text.replace(/\s+/g, ' ').includes(configured.replace(/\s+/g, ' '))) ||
      Boolean(script && runsScript(text)) ||
      [...text.matchAll(/verify-gua\S*/g)].some((m) => {
        const after = text.slice(m.index + m[0].length);
        return !/\.test\./.test(m[0]) && !/^\s+check\b/.test(after) && !/^\s*(?:$|[;&|)])/.test(after);
      });
    if (!searching && !operator && variants.some(approves)) {
      block(
        `${who} may not approve: only the operator seat holder approves (${SEAT}: ${seatAgent ? `agent "${seatAgent}"` : 'the human, from a terminal'}). ` +
          'Stop and hand the approval to the operator.',
      );
    }

    // Writes, one command segment at a time, so `cd "$REPO" && node .claude/atdd/scripts/stories.mjs board` is fine.
    const own = agent ? new RegExp(`\\.claude/agent-memory/${escape(agent)}/(?!\\S*\\.\\.)\\S*`, 'g') : null;
    const sensitive = operator
      ? (text) => ROLE_TEXT.test(text)
      : (text) => ROLE_TEXT.test(text) || /\.claude\b|agent-memory/.test(text) || text.includes(waivers) || text.includes(basename(waivers));
    /** A shell standing in `dir`, a protected folder, writes there with bare file names. */
    const inside = (dir) =>
      rootsFor(join(dir, 'x')).some((r) => {
        const rel = relative(r, real(dir)).split(sep).join('/');
        return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && Boolean(forbidden(rel));
      });
    const deny = () =>
      block(`${who} may not change that from the shell: ${operator ? 'roles stay with the human' : `.claude/** and ${waivers} belong to the operator (an agent writes only its own memory)`}`);
    for (const variant of variants) {
      let here = cwd; // follows a literal `cd`, so `cd .claude/skills && cp x ../agents/y` is read from there
      // Split on && || ; | and newlines, but not the | of a `>|` redirect.
      for (const raw of variant.split(/&&|\|\||(?<!>)\||[;\n]/)) {
        // Path words (not the command itself) are rewritten as the repo path they land on, `..` and symlinks resolved,
        // so `.claude/skills/../agents/x` and a link inside an agent's memory both read as what they really reach.
        const lead = raw.search(/\S/);
        const segment = raw.replace(/[^\s=<>;&|()]+/g, (tok, at) => {
          if (at === lead || /^(?:-|~|\d+$)/.test(tok) || tok.includes('$') || /^\w+:\/\//.test(tok)) return tok;
          if (!tok.includes('/') && tok !== '..' && tok !== '.' && here === cwd) return tok;
          const rel = relsOf(resolve(here, tok))[0];
          return rel === undefined ? tok : rel || '.';
        });
        const leading = basename(leadingWords(segment)[0] ?? '');
        // An agent's own memory is its to write, unless the segment makes a link there.
        const rest = own && !operator && leading !== 'ln' ? segment.replace(own, '') : segment;
        const targets = [...rest.matchAll(REDIRECT)].map((m) => target(m[1])).filter(Boolean);
        if (gitConfigWrite(segment)) block(`${who} may not change git config: it can run code in the human's terminal; only the human changes it`);
        if (targets.some(sensitive) || (sensitive(rest) && (WRITE_VERB.test(rest) || !readOnly(rest)))) deny();
        if (inside(here) && !/^(?:cd|pushd|popd)$/.test(leading) && (WRITE_VERB.test(segment) || targets.length || !readOnly(segment))) {
          block(`${who} may not write from inside ${here}; it belongs to ${operator ? 'the human' : 'the operator'}`);
        }
        const cd = raw.match(/^\s*(?:cd|pushd)\s+([^\s$`~]+)\s*$/);
        if (cd) here = resolve(here, cd[1]);
      }
    }
    writeFileSync(snapshotFile(project, input), JSON.stringify(snapshot(project)));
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
