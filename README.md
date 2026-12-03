# atdd-crew

Acceptance-test-driven development for [Claude Code](https://claude.com/claude-code), run by a crew of role agents.

You write a story with acceptance criteria. An orchestrator skill has `qa` write failing acceptance tests, asks the **operator** (you, or an agent standing in for you) to approve them, freezes them, then has `dev-planner` plan and `dev` implement until the tests go green. A guard script makes sure nobody, human or agent, quietly edits a frozen test to make it pass.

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
| `operator` agent | `.claude/agents/` | Optional stand-in for you at approval gates, learns from your corrections |
| `roles.yaml`, `config.json`, guard | `.claude/atdd/` | Who may do what, your paths and commands, the freeze |

Workflow diagrams and the gate list: [template/.claude/atdd/README.md](template/.claude/atdd/README.md).

## Install

Needs Node 20+ and Claude Code. From the root of the repo you want to use it in:

```bash
npx github:Hasib1624/atdd-crew#<commit-sha> init --ref <commit-sha>
```

Pin a commit: the CI workflows it installs run that same commit, and a tag can move. Run through `npx`, `init` refuses to start without `--ref`.

Or from a clone:

```bash
node /path/to/atdd-crew/bin/atdd-crew.mjs init /path/to/your-repo
```

`init` copies the files, never overwrites a file you already have (use `--force` to replace the kit files, which keeps your old version beside each as `<file>.orig`; `config.json`, `operator-seat.json`, `docs/stories/README.md` and the operator agent's memory are never replaced), and merges three entries into `.claude/settings.json`: a deny rule so no agent edits the approval manifest, the seat hook (below), and a compaction hook. `--dry-run` shows what it would do.

## Set up

1. Edit `.claude/atdd/config.json`: project name, where stories and acceptance tests live, the frozen DSL folder (`paths.dsl`) and, if your protocol drivers live apart from it, `paths.drivers` (frozen and listed apart, so a driver change shows as one), and your test commands. An empty command means "skip this step"; set `commands.mutation` (e.g. `npx stryker run`) to have each finished story checked for behaviour no test pins down.
2. Make your test runner skip the tests listed in `<acceptanceTests>/pending.json` (approved but not yet green). Vitest:

   ```ts
   import { defineConfig } from "vitest/config";
   import { existsSync, readFileSync } from "node:fs";
   const pendingFile = "tests/acceptance/pending.json";
   const pending = process.env.RUN_PENDING || !existsSync(pendingFile) ? [] : JSON.parse(readFileSync(pendingFile, "utf8"));
   export default defineConfig({ test: { exclude: ["**/node_modules/**", ...pending] } });
   ```

   Jest: put the same list in `testPathIgnorePatterns`.
   Then set `"acceptancePending": "RUN_PENDING=1 npm run test:acceptance --"` in `config.json` so the skills can run a pending test (on Windows use `cross-env`).
3. Check it: `node .claude/atdd/scripts/verify-guard.mjs check` and `node <atdd-crew>/bin/atdd-crew.mjs doctor`. `doctor` reports every configured folder that does not exist yet, so create them (or fix the paths) until it passes.
4. Ask `framework-expert` to draft your conventions doc if you do not have one.
5. Write a story in `paths.stories` (ask `product` to), then in Claude Code: `/acceptance-tdd-batch <story-id>`.

## Let an agent hold the operator seat

By default every gate and approval comes to you, and you approve by running the `approve` command in your own terminal. To run unattended, set `.claude/atdd/operator-seat.json` to `{"holder": "agent", "agent": "operator"}`. The `operator` agent then acts as you would: it approves tests (running the `approve` command itself), answers questions from its memory (`.claude/agent-memory/operator/`), edits waivers and skills, and may push and merge. The one thing it cannot do is change roles or how they are enforced: who holds the seat, `config.json` (it decides what CI protects and runs), `roles.yaml`, agent definitions, the signer lists, the guard's scripts, settings and every CI workflow stay with you. Correct it when it gets something wrong; it records your correction.

The seat is enforced, not just described. `.claude/atdd/scripts/seat-hook.mjs` runs before every Bash, Edit and Write call and checks which agent is calling:

- only the agent named in the seat file runs the `approve` command; set the seat back to `"human"` and that agent loses every operator right at once;
- nobody, the seat agent included, changes the role files above; `approved.json` and `approvals.log` are written only by the `approve` command;
- every other agent, and the main session, writes none of `.claude/**` or the waivers file, bar its own memory.

The hook keeps a cooperative agent honest; it is not a sandbox. It reads shell commands as text, so an agent that writes its own script to rewrite the manifest, or builds a path at run time, gets past it; the approval log's `by: "terminal"` is a claim, not proof. The backstop is CI.

## CI: the check an agent cannot rewrite

`init` installs two workflows, pinned to the atdd-crew commit you installed from (`--ref <sha>` to choose; that commit must be on GitHub). `.github/workflows/atdd-trust.yml` has one job, `atdd-trust`, and one trigger, `pull_request_target`: GitHub runs your main branch's copy of it, so a pull request cannot edit the check it is judged by, and no other event reports it as skipped (GitHub counts a skipped required check as passing). It checks out the PR but runs only the pinned package, from outside the checkout:

1. `atdd-crew check`: the guard from the pinned release (not your repo's copy), in strict mode, so a missing or stale `approved.json` fails;
2. `atdd-crew verify-commits --github`: every commit in the PR that changes a protected path (`.claude/**`, every workflow, acceptance tests, DSL, drivers, the files in `internal.json`, oracle, frozen files, waivers, the operator agent's memory) must be signed by a trusted SSH key, read from the PR's base commit so a branch cannot trust a key it added:
   - role changes (`human_only` in `roles.yaml`, `config.json` and every workflow among them) need a human key, from `.claude/atdd/allowed_signers`; so a PR that adds a workflow with a job named `atdd-trust` fails the real one;
   - anything else may also carry the seat agent's key, from `.claude/atdd/agent_signers`, while an agent holds the seat at the base;
   - a merge commit counts only for what it changes beyond git's own automatic merge, renames listed under both names.

`.github/workflows/atdd.yml` runs on pushes and pull requests: the pinned guard, `stories.mjs check`, then every command set in `config.json` (`test`, `typecheck`, `lint`, `acceptance`).

To turn signatures on, sign your commits with an SSH key (`git config gpg.format ssh`, `git config user.signingkey <key>.pub`) and commit `.claude/atdd/allowed_signers`, one line per key: `you@example.com sk-ssh-ed25519@openssh.com AAAA...`. Until that file exists, step 2 warns and passes, unless an agent holds the seat: then it fails. Use a security key (`ssh-keygen -t ed25519-sk`): a signature then needs your touch, while a plain key that is unlocked in your ssh-agent can be used by any agent on your machine. For an agent seat, give the operator agent its own key and list it in `agent_signers`; it signs the commits made while it sits (see `shared.md` §7). That signature proves only that the commit was made on your machine, not which agent made it. Then add a branch ruleset on main: pull request required, and the `atdd-trust` check required. Try it once on a throwaway PR: a PR that adds its own workflow with an `atdd-trust` job must stay blocked (this has not been tested on GitHub). `doctor` warns about each of these that is missing.

Upgrading from an earlier version: delete `<acceptanceTests>/.approved.json` (the manifest is `.claude/atdd/approved.json`), rerun `init --force` (it keeps your old files as `.orig`), then run the `approve` command once from your terminal with `--yes`: the guard now freezes more (the kit's agents and skills, its scripts, `roles.yaml`, the seat hook in settings, the npm scripts behind your test commands and the scripts they call, runner settings in `package.json`) and hashes text with LF line endings. The old single workflow is split: keep the new `atdd.yml` and `atdd-trust.yml`, and make `atdd-trust` the required check instead of `trust`.

## Customise

- **Models**: each agent's frontmatter has `model:` (`sonnet`, `dev` on `haiku`). Change freely.
- **Stack**: agents learn your stack from your conventions doc, not from the kit.
- **Non-JavaScript projects**: the freeze manifest works for any files. The guard's scan for `.only`/`.skip`/raised timeouts only reads files matching `guard.codeFile`.

## Limits

- The seat hook and the deny rule stop honest mistakes; CI with signed commits stops the rest (see above).
- Removing the seat hook or the manifest deny rule from `.claude/settings.json` fails `check` until you re-approve; other settings do not.
- Freeze your test runner config (`vitest.config.ts` and the like) by listing it in `paths.frozen`; `doctor` warns when it is not.
- The hook cannot see through globs it does not expect, commands built at run time, or scripts an agent wrote; CI catches what they change.
- If your stories README already exists, `init` keeps it; add the `<!-- board:start ... -->` / `<!-- board:end -->` markers from `template/docs/stories/README.md` before running `stories.mjs board`.

## Not included

Claude Code plugin packaging (config, guard and memory are per repo, so the files live in your repo), CI templates other than GitHub Actions, skip/focus scanners for non-JS test frameworks.

## License

MIT
