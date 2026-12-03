# atdd-crew design contract

Every file in this repo follows this contract. It is the single source for names,
paths and config keys; if a file needs something not listed here, add it here first.

## What it is

An installable kit that gives any repository an acceptance-test-driven development
(ATDD) workflow run by Claude Code: two orchestrator skills and six role agents,
with a guard script that freezes approved acceptance tests. Extracted from a real
project (TypeScript/Node); the original files are in the first commit.

## Repository layout

```
atdd-crew/
  README.md                 what, why, install, quick start, customise, FAQ
  LICENSE                   MIT
  package.json              name "atdd-crew", bin {"atdd-crew": "bin/atdd-crew.mjs"}, no dependencies, Node >= 20
  bin/atdd-crew.mjs         installer CLI (see "Installer")
  docs/design.md            this file
  template/                 copied as-is into the target repo root
    .claude/
      agents/               product.md qa.md dev-planner.md dev.md framework-expert.md operator.md
    .github/workflows/      atdd.yml (tests) atdd-trust.yml (the required trust check)
      skills/
        acceptance-tdd/SKILL.md, shared.md
        acceptance-tdd-batch/SKILL.md
      agent-memory/operator/  MEMORY.md decisions.md approval-taste.md engineering-philosophy.md escalate.md
      atdd/
        README.md           workflow overview (diagrams, gates) - was .claude/skills/README.md
        config.json         the project's settings (see "Config"); the ONLY file a user must edit
        roles.yaml          roles and guardrails
        operator-seat.json  {"holder": "human", "agent": "operator"}
        approvals.log       not shipped; created by the guard on first approval
        scripts/
          verify-guard.mjs  guard: check + approve-acceptance
          stories.mjs       backlog: check + board + ac NNN
  test/                     node --test files for the guard, stories script and installer
```

## Renames (apply everywhere)

| Source | Generic |
|---|---|
| agent `hasib`, "Hasib" | agent `operator`; prose "the operator" (a human name only via `config.json` `operator.name`) |
| `.claude/agent-memory/hasib/` | `.claude/agent-memory/operator/` |
| "Git Activity", project facts | "this project"; agents read `config.json` `project` and the docs it points to |
| `.claude/roles.yaml`, `.claude/operator-seat.json`, `.claude/approvals.log` | `.claude/atdd/roles.yaml`, `.claude/atdd/operator-seat.json`, `.claude/atdd/approvals.log` |
| `.claude/skills/README.md` | `.claude/atdd/README.md` |
| `scripts/verify-guard.mjs`, `scripts/stories.mjs` | `.claude/atdd/scripts/verify-guard.mjs`, `.claude/atdd/scripts/stories.mjs` |
| `npm run guard` | "the `guard` command" (`config.json` `commands.guard`) |
| `npm run approve:acceptance` | "the `approve` command" (`commands.approve`) |
| `npm test`, `npm run test:acceptance`, `test:pending`, `test:ui`, typecheck, lint | `commands.test`, `commands.acceptance`, `commands.acceptancePending`, `commands.ui`, `commands.typecheck`, `commands.lint`; an empty string means "skip this step" |
| `docs/stories/`, `docs/requirements/`, `docs/requirements/22-acceptance.md`, `docs/architecture/conventions.md` | `paths.stories`, `paths.requirements`, `paths.criteria`, `paths.conventions` |
| `tests/acceptance/` | `paths.acceptanceTests` |
| `packages/test-helpers/src/acceptance/` (DSL + drivers) | `paths.dsl` |
| oracle files (`fixtures.ts`, `golden.ts`, `git.ts`, `app-data.ts`, `fixtures/**/golden.json`) | `paths.oracle` (list of files or dirs) |
| `perf/` | `paths.frozen` (extra frozen files or dirs; default `[]`) |
| `tests/waivers.json` | `paths.waivers` |
| framework list (Node 26, Fastify, React, Vitest...) | "the project's stack, as listed in `paths.conventions`" |
| Sonnet 5.5 / Haiku 5.5 model ids | frontmatter `model: sonnet` (all agents) except `dev: haiku`; README says how to change |
| `dave-farley` agent | not shipped |

Surfaces stay `api`, `cli`, `ui`, `internal`. `ui` needs a browser driver; G0 until the
project has one (`commands.ui` non-empty).

Drop anything that only made sense in the source project: graphify, `/tmp` hook, launcher,
milestone names (M0-M6), story numbers, specific FR/AC ids, Linux/Node version pins.
Keep every rule, gate and guardrail; only make it project-neutral.

## Config: `.claude/atdd/config.json`

```json
{
  "project": { "name": "My Project", "description": "" },
  "operator": { "name": "the operator" },
  "paths": {
    "stories": "docs/stories",
    "requirements": "docs/requirements",
    "criteria": "",
    "conventions": "docs/architecture/conventions.md",
    "acceptanceTests": "tests/acceptance",
    "dsl": "tests/acceptance/dsl",
    "oracle": [],
    "frozen": [],
    "waivers": "tests/waivers.json"
  },
  "commands": {
    "test": "npm test",
    "acceptance": "npm run test:acceptance",
    "acceptancePending": "",
    "ui": "",
    "typecheck": "",
    "lint": "",
    "guard": "node .claude/atdd/scripts/verify-guard.mjs check",
    "approve": "node .claude/atdd/scripts/verify-guard.mjs approve-acceptance"
  },
  "guard": {
    "scanDirs": ["tests", "src"],
    "testFile": "\\.(test|spec)\\.[cm]?[jt]sx?$",
    "codeFile": "\\.[cm]?[jt]sx?$",
    "defaultTimeoutMs": 60000
  }
}
```

- `paths.criteria`: optional single file holding all acceptance criteria (the source
  project's `22-acceptance.md`). Empty: each story file holds its own criteria; the
  `stories.mjs check` traceability against it is skipped.
- `acceptancePending`: command that also runs tests listed in `pending.json`; empty means
  the project's runner has no pending exclusion and the skill runs the files directly.
- The guard's skip/focus/timeout scan is JavaScript/TypeScript-shaped (`it.only`,
  `describe.skip`, `test.todo`...). Other languages: the freeze manifest still works;
  the scan only looks at files matching `guard.codeFile`.
- Skills and agents read config at the start of a run and use its values; they never
  hard-code a path or command from the table above.

## Pending tests

`<acceptanceTests>/pending.json` lists approved tests whose criterion is not green yet.
The project's test runner must exclude them from `commands.acceptance` (README shows a
Vitest and a Jest snippet). The guard enforces that the list only shrinks without an
approval.

## Operator seat

`operator-seat.json` default `{"holder": "human", "agent": "operator"}`. With
`"holder": "agent"`, the `operator` agent takes every gate and question, as `roles.yaml`
describes and runs the `approve` command itself. `seat-hook.mjs` (a PreToolUse hook) checks the calling agent's
type against the seat file on every call, so only the seat agent approves and it loses that the moment the human
takes the seat back. The human approves from their own terminal. While it holds the seat, the agent may do what the
human operator may, except change roles or how they are enforced: the seat file, `config.json` (it decides what CI
protects and runs), `roles.yaml`, `.claude/agents/**`, the signer lists, the guard's scripts, the settings files and
every file in `.github/workflows/` stay with the human. Three copies of that list (the hook, `verify-commits`,
`human_only` in `roles.yaml`) are kept in step by `test/roles.test.mjs`. The hook checks each path against every
repo root above it (each folder holding the config, and the project), so a decoy `config.json` planted inside
`.claude/`, `.github/` or `tests/` changes nothing. Inside `<root>/.claude/worktrees/<name>/` only the worktree's own
root speaks. Shell words are cut at shell punctuation before a worktree path is resolved, and searches (`grep`,
`git log`) skip the approval check only when nothing in the command can run text. Other agents and the main session edit none of
`.claude/**` or the waivers file, bar their own memory; `approved.json` and `approvals.log` are written only by the
approve command. git's local hooks and config (`.git/config`, `.git/hooks/`, `.git/info/`, and `git config` writes)
stay with the human too: git never commits them, so CI cannot see them, and they run code in the human's terminal.
The hook takes the project dir from `CLAUDE_PROJECT_DIR` and fails closed (its settings entry ends `|| exit 2`). For
Edit and Write it resolves the real path, symlinks included. For Bash it reads the command as the shell would: quotes
and backslashes dropped, braces expanded, each segment on its own, path words resolved (`..`, symlinks, a literal
`cd`). A segment naming a protected path passes only when its leading command just reads (`cat`, `grep`, `git log`,
a script file run by `node`) and uses none of that command's writing flags (`sed -i`, `sort -o`, `--output`); any
other command counts as a write. Commit and PR message arguments with nothing to expand, and quoted heredocs fed to
`cat`, are text. A worktree folder named by `git worktree` is not `.claude/` content. After each Bash call (PostToolUse and PostToolUseFailure) the same script compares
the role files and git's local files with a snapshot taken before the call, and reports any change, by whatever route,
to the agent. The snapshot also holds `approved.json` and `approvals.log` (changes by the seat agent are its approve
command), and only the risky sections of `.git/config`. A tracked file that now matches HEAD came in by a commit and is
not reported; a missing snapshot is. It reports and does not restore: the human may be editing those files by hand at
the same moment. A background process that writes after its call is checked is not seen. Snapshots live in a
per-user temp folder and are swept after a day.

The hook is a seatbelt, not a sandbox: Bash is read as text, and only the role and approval files are checked by effect, for foreground commands. The trust anchor is CI (`.github/workflows/atdd-trust.yml`,
pinned to an atdd-crew commit). Its one job, `atdd-trust`, has one trigger, `pull_request_target` (the base branch's
workflow), so no other event reports it as skipped; it checks out the PR and runs only the pinned package from outside
it: `check --strict` (a missing manifest or config fails) and
`verify-commits --github`, which requires every commit in merge-base..head that changes a protected path to carry a
good signature from a key trusted at the base: `allowed_signers` (humans) for anything, `agent_signers` (the seat agent)
for anything but role paths while an agent holds the seat. Merge commits count only for what differs from git's own
automatic merge (renames off, so a moved file is listed under both names). Only SSH signatures count. With no
`allowed_signers` it passes with a warning, unless an agent holds the seat. The operator agent's memory is protected
whenever the seat file names it. With an agent seat, the agent key proves the commit was made on the operator's
machine, not by which agent. `atdd.yml` (pushes and pull requests) runs the pinned guard, `stories.mjs check` and every
command set in config (`test`, `typecheck`, `lint`, `acceptance`).

The guard also hashes config.json, the waivers file, its scripts, `roles.yaml`, the kit's six agents and two skills,
the seat-hook part of `settings.json`, the npm scripts behind the test commands (followed through the scripts they
call, with pre/post hooks, whatever flags sit before the script name, and `run-s`/`run-p`/`concurrently`), and the
runner settings in `package.json` (`jest`, `vitest`, ...); a test command naming a missing script fails the check. Drivers (`paths.drivers`)
are keyed apart from the DSL; changing one needs `--yes` like any frozen file, since a driver can stub the system. The
skip scan always covers the acceptance tests, DSL, drivers, oracle and frozen paths, whatever `guard.scanDirs` says. Unit tests of `internal` criteria are frozen
through `<acceptanceTests>/internal.json`. Acceptance tests may import only the DSL, the oracle and their own folder.
The skip scan reads test code only (test files, test folders, frozen paths), flags `skipIf(true)`/`runIf(false)`, and
reports symlinks, which it neither follows nor hashes.
The operator agent's memory starts as skeleton files: headings, the format for an entry,
and generic default rules (approval checklist, always-escalate list), no source-project
decisions.

## Installer: `bin/atdd-crew.mjs`

```
npx github:Hasib1624/atdd-crew#<sha> init [target-dir] --ref <sha> [--force] [--dry-run]
node bin/atdd-crew.mjs init [target-dir] [--force] [--dry-run]
node bin/atdd-crew.mjs doctor [target-dir]
node bin/atdd-crew.mjs check [target-dir]
node bin/atdd-crew.mjs verify-commits [target-dir] (--base <ref> [--head <ref>] | --github)
```

- `init`: target defaults to cwd; must exist. Copies `template/` into it. Existing files
  are left alone and listed as skipped, unless `--force`, which keeps the old file as `<file>.orig`. `config.json`,
  `operator-seat.json`, `docs/stories/README.md` and `.claude/agent-memory/**` are never overwritten, even with `--force`. Merges into `<target>/.claude/settings.json`
  (creates it if missing, preserves everything else, no duplicates on re-run):
  `permissions.deny` gets `Edit(.claude/atdd/approved.json)` and
  `Write(.claude/atdd/approved.json)`; `hooks.PreToolUse` gets the seat hook, and `hooks.PostToolUse` and `hooks.PostToolUseFailure` get it for Bash; `hooks.PreCompact` gets the keep/drop
  echo hook from the source. Prints next steps (edit config, wire pending exclusion,
  write a first story, run `/acceptance-tdd-batch <id>`).
- `doctor`: checks config parses, configured paths exist, commands are set, seat file
  valid; prints one line per problem, exit 1 on any.
- `init --ref <sha>`: pins the CI workflows to that atdd-crew commit (default: the commit of the clone it runs from;
  not from a clone, e.g. through npx, `init` refuses without `--ref`, except for `--dry-run`). `--ref` must be a plain
  ref (it is written into the workflow YAML). From a clone with uncommitted template changes, `init` warns that CI
  runs HEAD.
- `doctor` also warns when the seat file has no `agent` name (CI then cannot protect the operator's memory). Replaces an older seat hook entry.
- `check`: runs the package's own `verify-guard.mjs check --strict` on the target (CI uses this, so a repo cannot
  weaken it).
- `verify-commits`: see Operator seat above; warns and passes when the base has no `allowed_signers`; `--github` reads
  base and head from the pull request event and skips other events.
- `doctor` also warns: no `allowed_signers`, a signer key that is not a security key, an agent seat without
  `agent_signers`, a test runner config not in `paths.frozen`, an unpinned workflow.
- Node built-ins only. Works on Linux, macOS, Windows paths.

## Not shipped (say so in README)

Claude Code plugin packaging (skills/agents must live in the repo because the guard,
config and memory are per-repo), CI templates other than GitHub Actions, non-JS guard scanners.
