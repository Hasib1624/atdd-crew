# atdd-crew

Acceptance-test-driven development for [Claude Code](https://claude.com/claude-code), run by a crew of role agents.

You write a story with acceptance criteria. The crew then works through four steps:

1. `qa` writes failing acceptance tests.
2. The **operator** approves them, and they are frozen. The operator is you, or an agent standing in for you.
3. `dev-planner` plans the work.
4. `dev` implements it until the tests pass.

A guard makes sure nobody, human or agent, quietly edits a frozen test to make it pass. CI checks the guard's work from outside your machine.

```mermaid
flowchart LR
    S([Story + criteria]) --> Q[qa writes red tests]
    Q --> A{{Operator approves}}
    A -->|frozen| P[dev-planner plans]
    P --> D[dev implements]
    D --> G([Tests green, commit])
    A -.->|rejected| Q
```

**Contents:** [Why](#why) · [What you get](#what-you-get) · [Quick start](#quick-start) · [Set up](#set-up) · [Daily use](#daily-use) · [The operator seat](#the-operator-seat) · [How it is enforced](#how-it-is-enforced) · [CI setup](#ci-setup) · [CLI reference](#cli-reference) · [Configuration](#configuration) · [Upgrading](#upgrading) · [Limits](#limits) · [FAQ](#faq)

## Why

An AI agent asked to make a failing test pass will sometimes change the test instead of the code. ATDD only works if the test is a fixed specification. atdd-crew fixes the test in place before any code is written:

- **Roles:** an agent never reviews or approves its own work.
- **Freeze:** the guard hashes every approved test, the DSL, drivers, oracle files and its own config. Any change fails until the operator approves it again.
- **Trust:** a GitHub check runs from your main branch, with a pinned copy of the guard. It needs signed commits for every protected change, so an agent on your machine cannot rewrite the check that judges it.

## What you get

| Piece | Where it lands in your repo | Job |
|---|---|---|
| `acceptance-tdd-batch` skill | `.claude/skills/` | Default orchestrator: one story, criteria in batches of up to 3 |
| `acceptance-tdd` skill | `.claude/skills/` | One criterion per cycle (more feedback, more tokens) |
| `product` agent | `.claude/agents/` | Settles criteria, writes stories |
| `qa` agent | `.claude/agents/` | Acceptance tests, fixtures, verification |
| `dev-planner` agent | `.claude/agents/` | Step-by-step plan in the story file |
| `dev` agent | `.claude/agents/` | Production code and unit tests, one plan step at a time |
| `framework-expert` agent | `.claude/agents/` | Owns your conventions doc, reviews plans |
| `operator` agent | `.claude/agents/` | Optional stand-in for you at approval gates; learns from your corrections |
| `roles.yaml`, `config.json` | `.claude/atdd/` | Who may do what; your paths and commands |
| `verify-guard.mjs`, `stories.mjs`, `seat-hook.mjs`, `usage.mjs`, `run-stories.mjs` | `.claude/atdd/scripts/` | The freeze, the story board, the per-call permission hook, token usage, one session per story |
| `atdd.yml`, `atdd-trust.yml` | `.github/workflows/` | Tests on every push; the trust check on every pull request |

The workflow diagrams and the list of gates are in [template/.claude/atdd/README.md](template/.claude/atdd/README.md).

## Quick start

Needs Node 20+, git and Claude Code. Run this from the root of the repo you want to use it in:

```bash
npx github:Hasib1624/atdd-crew#<commit-sha> init --ref <commit-sha>
```

Use a full commit SHA, the same one twice. The CI workflows run that exact commit, and a tag could move. When run through `npx`, `init` refuses to start without `--ref`.

From a clone instead (pins CI to the clone's `HEAD`, which must be on GitHub):

```bash
node /path/to/atdd-crew/bin/atdd-crew.mjs init /path/to/your-repo
```

Then check the setup (from a clone: `node /path/to/atdd-crew/bin/atdd-crew.mjs doctor`):

```bash
npx github:Hasib1624/atdd-crew#<commit-sha> doctor
```

Fix what `doctor` reports. In Claude Code, run `/acceptance-tdd-batch <story-id>`.

### What `init` does

- Copies the kit into your repo.
- Never overwrites a file you already have. `--force` replaces kit files and keeps your old version as `<file>.orig`.
- Never replaces these, even with `--force`: `config.json`, `operator-seat.json`, `docs/stories/README.md` and the operator agent's memory.
- Merges these entries into `.claude/settings.json`:
  - a deny rule on the approval manifest;
  - the seat hook;
  - a compaction hook that keeps story state when Claude Code compacts the conversation;
  - `autoCompactWindow: 200000`, so a long run does not re-read a huge conversation on every request (unless you set it);
  - `CLAUDE_CODE_FORK_SUBAGENT: "0"` under `env`, so the orchestrator can wait for an agent instead of ending its turn after each one (unless you set it). This turns off Claude Code's fork mode in the project.
- `--dry-run` shows what it would do (no `--ref` needed for a preview).

## Set up

1. **Configure.** Edit `.claude/atdd/config.json`; see [Configuration](#configuration). At minimum, set:
   - where stories and acceptance tests live;
   - the DSL folder (`paths.dsl`);
   - your test commands.

   An empty command means "skip this step".
2. **Skip pending tests.** Approved tests that are not green yet are listed in `<acceptanceTests>/pending.json`. Your test runner must skip them. For Vitest:

   ```ts
   import { defineConfig } from "vitest/config";
   import { existsSync, readFileSync } from "node:fs";
   const pendingFile = "tests/acceptance/pending.json";
   const pending = process.env.RUN_PENDING || !existsSync(pendingFile) ? [] : JSON.parse(readFileSync(pendingFile, "utf8"));
   export default defineConfig({ test: { exclude: ["**/node_modules/**", ...pending] } });
   ```

   For Jest, put the same list in `testPathIgnorePatterns`.

   Then set `"acceptancePending": "RUN_PENDING=1 npm run test:acceptance --"` so the skills can run a pending test on purpose. On Windows, use `cross-env`.
3. **Freeze the runner config.** Add `vitest.config.ts` (or your runner's config) to `paths.frozen`, so no agent can change what the suite runs. CI's strict check fails while one of these at the repo root is not frozen: `vitest`, `jest`, `playwright`, `cypress`, `vite`, `mocha` or `ava` `.config.*` and `.workspace.*` files, `karma.conf.*` and `.mocharc*`. Runner settings inside `package.json` are frozen automatically. If you use tracked git hooks (`.husky/`, `lefthook.yml`, `.githooks/`), freeze them too: they run in your terminal, and `doctor` warns until they are frozen. This edits `config.json`, which is frozen, so the next approval needs `--yes`.
4. **Check.** Run `node .claude/atdd/scripts/verify-guard.mjs check` and `doctor`. `doctor` lists every configured folder that does not exist yet.
5. **Conventions.** If you have no conventions doc, ask `framework-expert` to draft one.
6. **First story.** Ask `product` to write a story in `paths.stories`, then run `/acceptance-tdd-batch <story-id>`.
7. **Turn on CI.** See [CI setup](#ci-setup).

## Daily use

| You want to | Do |
|---|---|
| Build a story test-first | `/acceptance-tdd-batch <story-id>` |
| Go one criterion at a time | `/acceptance-tdd <story-id>` |
| Build several stories, a fresh session each, with an agent in the operator seat | `node .claude/atdd/scripts/run-stories.mjs <id>... -- --permission-mode auto`, in your own terminal. Stops at the first story that does not end `done` |
| Approve tests the crew has shown you | Run the `approve` command in your own terminal (`commands.approve`); add `--yes` when an already-approved file changed |
| See the backlog | `node .claude/atdd/scripts/stories.mjs board`, which updates the table in `docs/stories/README.md` |
| Print a story's criteria | `node .claude/atdd/scripts/stories.mjs ac <id>` |
| Continue a story with criteria left | Start a new session and run the same command again; the story's `## Handoff` carries the state. A fresh session per batch costs less than one long one |
| Read what an earlier batch did | `features/<story>/log.md`: its plan and implementation notes |
| See where a story's tokens and dollars went | `node .claude/atdd/scripts/usage.mjs <id>`: by agent, phase and step, saved in `features/<story>/usage.jsonl` |
| Check the freeze | `node .claude/atdd/scripts/verify-guard.mjs check` |
| Run unattended | Hand the seat to the `operator` agent (below) |

`features/<story>/` holds what a run leaves for debugging. It is named after the story file, sits at the root of your main checkout even when the story runs in a worktree, and ignores itself in git.

Work on a short-lived branch and merge it through a pull request. The trust check only runs on pull requests.

## The operator seat

The operator is a seat, not a person. Who holds it is set in `.claude/atdd/operator-seat.json`.

**`{"holder": "human", "agent": "operator"}`** is the default. The `agent` name stays set so CI keeps protecting that agent's memory. Every gate and question comes to you, and you approve by running the `approve` command in your own terminal.

**`{"holder": "agent", "agent": "operator"}`** runs unattended. The `operator` agent acts as you would:

- it approves tests, running the `approve` command itself;
- it answers questions from its memory (`.claude/agent-memory/operator/`);
- it edits waivers, skills and any agent's memory;
- it may push and merge.

To use an agent of your own name, copy `.claude/agents/operator.md` to `.claude/agents/<name>.md`, change its `name:` line, and put `<name>` in the seat file. Its memory is then `.claude/agent-memory/<name>/`.

When you correct it, it records the correction. Set the seat back to `"human"` and it loses every operator right at once.

**What stays with you, whoever holds the seat.** These are the files that decide roles or how they are enforced:

| File | Why it is human-only |
|---|---|
| `.claude/atdd/operator-seat.json` | Who holds the seat |
| `.claude/atdd/roles.yaml`, `.claude/agents/**` | What each role and agent may do |
| `.claude/atdd/config.json` | What CI protects and which commands it runs |
| `.claude/atdd/allowed_signers`, `agent_signers` | Whose signatures CI trusts |
| `.claude/atdd/scripts/**`, `.claude/settings*.json` | The guard and the hook themselves |
| `.github/workflows/**` | A new workflow could pose as the trust check |

`approved.json` and `approvals.log` are written only by the `approve` command.

## How it is enforced

Three layers, each catching what the one before can miss:

| Layer | Runs | Stops | Can be got around by |
|---|---|---|---|
| **Seat hook** (`seat-hook.mjs`) | Before every Bash, Edit, Write, MultiEdit and NotebookEdit call in Claude Code, and after every Bash call | Wrong agent approving; edits to role files or git's local hooks and config; non-operators editing `.claude/**` or waivers | For files other than role files: a script the agent wrote itself, or a path built at run time. A background process. An agent trying on purpose to get past it |
| **Guard** (`verify-guard.mjs`) | Locally, and in CI | Edited, added or removed frozen files; `.skip`/`.only` (also `it['skip']`); raised or disabled timeouts; tests importing app code; in CI, a runner config that is not frozen | Nothing it hashes; it doesn't check who approved |
| **Trust check** (`atdd-trust.yml`) | On every pull request, from your main branch | Unsigned changes to protected paths; role changes without a human key; a stale manifest | An unlocked human signing key on the same machine (use a security key) |

**Seat hook.** It knows which agent is calling, because Claude Code passes the agent type to hooks.
- **Edit and Write:** it resolves the real path, symlinks included, and checks it against every repo root above it, so a stray `config.json` planted in a subfolder changes nothing. The exception is a worktree under `.claude/worktrees/<name>/`, which is treated as its own repo.
- **Bash, before the call:** it reads the command as the shell would, with quotes and backslashes dropped and braces expanded, one segment at a time. It resolves `..`, symlinks and a literal `cd` before judging a path. A segment that names a protected path is allowed only when it starts with a command that just reads (`cat`, `grep`, `find`, `git log`, running a script file, a checker such as `actionlint` or `prettier --check`, and the like) and uses none of its writing flags (`sed -i`, `sort -o`, `--output`, `find -delete`). Commit and PR messages are text, not commands, including a quoted heredoc fed to `cat`. Worktrees under `.claude/worktrees/` can be added, merged and removed. It also blocks `git config` writes, however they are wrapped (`env`, `exec`, `xargs`).
- **Bash, after the call:** it compares the role files, `approved.json`, `approvals.log` and git's local hooks and config with a snapshot taken before the call. Only the git config sections that can run code or change who signs count (`core`, `alias`, `filter`, `include`, `gpg`, `user` and the like), not `remote` or `branch`. A tracked file that now matches HEAD came in through a commit, which CI checks, so it is not reported. Any other change made while the command ran in the foreground, such as a checkout of a path or a script's write, is reported to the agent, which is told to stop and tell you. So is a missing snapshot. It reports the change but does not undo it. A process left running in the background after the call is not seen.

If the hook hits an error, it blocks the call. It keeps a cooperative agent honest; it is not a sandbox, and CI is the gate.

**Guard.** The `approve` command records a sha256 for each frozen file in `.claude/atdd/approved.json`. The guard freezes:
- acceptance tests, the DSL, the drivers, the oracle and `paths.frozen`;
- the unit tests of `internal` criteria (listed in `internal.json`);
- its own inputs: config, waivers, scripts, `roles.yaml`, the kit's agents and skills, and the hook entry in settings;
- the npm scripts behind your test commands, followed through the scripts they call (`npm run -s x`, `yarn --silent x`, `run-s x`, `concurrently "npm:x"` and the like), plus the runner settings in `package.json`. A test command that names a script `package.json` doesn't have fails the check.

A new file needs approval. A changed or removed one needs approval with `--yes`.

**Trust check.** It runs on `pull_request_target`, so GitHub uses your main branch's copy of the workflow, and a pull request cannot edit the check it is judged by. It checks out the PR but runs only the pinned atdd-crew package, from outside the checkout:

1. `atdd-crew check`: the pinned guard, in strict mode. A missing or stale manifest fails.
2. `atdd-crew verify-commits --github`: every commit that changes a protected path needs a good SSH signature, from a key trusted at the PR's base commit. A branch cannot trust a key it added itself.
   - **Protected paths:** `.claude/**` except agent memory, `.github/**` (workflows, CODEOWNERS, local actions), acceptance tests, DSL, drivers, `internal.json` files, oracle, frozen files, waivers, and the operator agent's memory. Other agents' memory is not protected.
   - **Role paths** need a human key, from `allowed_signers`.
   - **Other protected paths** may also carry the seat agent's key, from `agent_signers`, while an agent holds the seat at the base.
   - **Merge commits** count only for what they change beyond git's own automatic merge. A moved file is checked under both its old and new name.

`atdd.yml` runs on every push and pull request. It runs the pinned guard, `stories.mjs check`, then each command set in config: `test`, `typecheck`, `lint`, `acceptance`.

## CI setup

1. **Push the pinned commit.** The atdd-crew commit you pinned must exist on GitHub.
2. **Sign your commits with SSH.** Use a security key: a signature then needs your touch, while any agent on your machine can use a plain key that is unlocked in your ssh-agent.

   ```bash
   ssh-keygen -t ed25519-sk -f ~/.ssh/id_atdd_sk
   ```

   ```bash
   git config gpg.format ssh
   ```

   ```bash
   git config user.signingkey ~/.ssh/id_atdd_sk.pub
   ```

   ```bash
   git config commit.gpgsign true
   ```

3. **Trust your key.** Commit `.claude/atdd/allowed_signers`, signed, with one line per key: `you@example.com sk-ssh-ed25519@openssh.com AAAA...`. Until this file exists, the trust check only warns. If an agent holds the seat, it fails instead.
4. **Agent seat only.** Give the operator agent its own key and list it in `.claude/atdd/agent_signers`. It signs the commits made while it holds the seat. That signature proves the commit was made on your machine, not which agent made it. When the seat moves, switch the repo's `git config user.signingkey` to the new holder's key.
5. **Protect `main`.** Add a branch ruleset: pull request required, and the `atdd-trust` status check required.
6. **Try it once.** Open a throwaway PR that adds its own workflow with a job named `atdd-trust`. It must stay blocked. This has not been tested on GitHub yet.

`doctor` warns about each of these that is missing.

## CLI reference

```
atdd-crew init [dir] --ref <sha> [--force] [--dry-run]   install or update the kit (--ref optional from a clone)
atdd-crew doctor [dir]                                    check config, paths, commands, seat, hook, CI, signers
atdd-crew check [dir]                                     the package's own guard, strict (what CI runs)
atdd-crew verify-commits [dir] --base <ref> [--head <ref>]
atdd-crew verify-commits [dir] --github                   range from the pull request event
```

In your repo:

```
node .claude/atdd/scripts/verify-guard.mjs check [--strict]
node .claude/atdd/scripts/verify-guard.mjs approve-acceptance [--yes]   terminal, or the seat agent
node .claude/atdd/scripts/stories.mjs check | board | ac <id> | archive <id>
node .claude/atdd/scripts/usage.mjs <id> [--summary]
node .claude/atdd/scripts/run-stories.mjs <id>... [-- <claude args>]
```

## Configuration

`.claude/atdd/config.json` is the only file you must edit. Missing keys take the defaults below.

| Key | Default | Meaning |
|---|---|---|
| `paths.stories` | `docs/stories` | One markdown file per story |
| `paths.requirements` | `docs/requirements` | Requirement docs the agents read |
| `paths.criteria` | `""` | Optional single file holding every criterion; stories then copy from it |
| `paths.conventions` | `docs/architecture/conventions.md` | Your stack and coding patterns |
| `paths.acceptanceTests` | `tests/acceptance` | Acceptance tests, `pending.json`, `internal.json` |
| `paths.dsl` | `tests/acceptance/dsl` | The test DSL, frozen |
| `paths.drivers` | `""` | Protocol drivers behind the DSL, frozen and listed separately (inside the DSL when empty) |
| `paths.oracle` | `[]` | Golden files and fixtures that hold expected values, frozen |
| `paths.frozen` | `[]` | Anything else to freeze (runner config, perf budgets) |
| `paths.waivers` | `tests/waivers.json` | Waived `skipIf`/`runIf` lines in acceptance tests |
| `commands.test` | `npm test` | Unit tests |
| `commands.acceptance` | `npm run test:acceptance` | Acceptance suite, without pending tests |
| `commands.acceptancePending` | `""` | The suite with pending tests included |
| `commands.ui` | `""` | Browser driver; `ui` criteria wait until this is set |
| `commands.typecheck`, `commands.lint` | `""` | Run in the loop and in CI when set |
| `commands.mutation` | `""` | e.g. `npx stryker run`; checks each finished story for behaviour no test pins down |
| `commands.guard`, `commands.approve` | the guard script | How the skills run the guard |
| `guard.scanDirs` | `["tests", "src"]` | Where to look for skipped or focused tests; the acceptance, DSL, driver, oracle and frozen paths are always scanned |
| `guard.testFile`, `guard.codeFile` | JS/TS patterns | Which files are tests, and which are code to scan |
| `guard.defaultTimeoutMs` | `60000` | A timeout above this in a test fails the guard |

## Customise

- **Models:** each agent's frontmatter has a `model:` line. All are `sonnet` except `dev`, which is `haiku`.
- **Stack:** agents learn your stack from your conventions doc, not from the kit.
- **Non-JavaScript projects:** the freeze works for any file. The scan for `.only`, `.skip` and raised timeouts reads only files matching `guard.codeFile`.
- **Your own agents and skills:** add them freely. The guard freezes only the kit's own.

## Limits

- The hook reads shell commands as text. It cannot see a script an agent wrote, or a path built at run time. CI catches what those change.
- `approvals.log` records who approved, but `by: "terminal"` is a claim, not proof. Signed commits in CI are the proof.
- Removing the seat hook or the deny rule from `.claude/settings.json` fails `check` until you re-approve. Other settings changes do not.
- `usage.mjs` reads Claude Code's local transcripts, so it sees only runs made on your machine, and a Claude Code update may change their format. Run it before old transcripts are deleted. The main session's tokens are split by phase approximately: each request counts for the last agent called, so later unrelated work in the same session counts too.
- Its dollar figures use the Claude API list prices written in the script, so they are not what a subscription plan, Bedrock or Vertex bills. Update `PRICES` when a price changes; a model without a price shows as `+ ?`.
- The GitHub side and Windows have not been tested end to end.
- If your stories README already exists, `init` keeps it. Add the `<!-- board:start ... -->` and `<!-- board:end -->` markers from `template/docs/stories/README.md` before running `stories.mjs board`.

## FAQ

**Why must the operator agent ask me to change `config.json`?**
Config decides which paths CI protects and which commands it runs. An agent that could edit it could point CI at an empty folder or set the tests to `true`.

**A driver change is only a refactor. Why does it need `--yes`?**
A driver can stub the system under test and turn a red test green. Run the suite before and after the change, and approve only if the results are the same.

**Can I work directly on `main`?**
You can. `atdd.yml` still runs the guard and the tests on every push, but nothing checks the signatures: the trust check runs only on pull requests.

**Why not a Claude Code plugin?**
The config, the guard's manifest and the operator's memory are per repo, so the files live in your repo.

## Not included

- CI templates other than GitHub Actions.
- Skip and focus scanners for non-JS test frameworks.

## Development

```bash
npm test
```

The tests use Node's built-in runner, and the kit uses Node built-ins only, with no dependencies.

## License

MIT
