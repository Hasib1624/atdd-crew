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
npx github:Hasib1624/atdd-crew#v0.1.0 init
```

Pin the release tag (`#v0.1.0`): the CI workflow it installs runs that same pinned version.

Or from a clone:

```bash
node /path/to/atdd-crew/bin/atdd-crew.mjs init /path/to/your-repo
```

`init` copies the files, never overwrites a file you already have (use `--force` to replace the kit files, which keeps your old version beside each as `<file>.orig`; `config.json`, `operator-seat.json`, `docs/stories/README.md` and the operator agent's memory are never replaced), and merges three entries into `.claude/settings.json`: a deny rule so no agent edits the approval manifest, the seat hook (below), and a compaction hook. `--dry-run` shows what it would do.

## Set up

1. Edit `.claude/atdd/config.json`: project name, where stories and acceptance tests live, the frozen DSL/driver folder, and your test commands. An empty command means "skip this step".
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

By default every gate and approval comes to you, and you approve by running the `approve` command in your own terminal. To run unattended, set `.claude/atdd/operator-seat.json` to `{"holder": "agent", "agent": "operator"}`. The `operator` agent then approves tests (running the `approve` command itself) and answers questions from its memory (`.claude/agent-memory/operator/`), and escalates anything it has no basis for. Push, merge into main, delete, publish and spend always stay with the human. Correct it when it gets something wrong; it records your correction.

The seat is enforced, not just described. `.claude/atdd/scripts/seat-hook.mjs` runs before every Bash, Edit and Write call and checks which agent is calling: only the agent named in the seat file can run the `approve` command, so when you set the seat back to `"human"` that agent loses approval at once. No agent, and not the main session either, can edit `.claude/**` (seat, config, manifest, scripts, roles, agents, skills, settings), the waivers file or `.github/workflows/atdd.yml`; edit those by hand. Each agent writes only its own memory.

The hook keeps a cooperative agent honest; it is not a sandbox. It reads shell commands as text, so an agent that writes its own script to rewrite the manifest, or builds a path at run time, gets past it, and the approval log's `by: "terminal"` is a claim (anything can fake a terminal), not proof. A local `check` can be fooled the same way. The backstop is CI, below.

## CI: the check an agent cannot rewrite

`init` installs `.github/workflows/atdd.yml`. On every push and pull request it:

1. runs the guard from the pinned atdd-crew release (`atdd-crew check`), not your repo's copy of `verify-guard.mjs`;
2. runs `atdd-crew verify-commits --base <base>`: every commit that changes `.claude/**` (except agent memory), the CI workflow, the acceptance tests, the DSL, oracle, frozen files or the waivers file must carry a signature from a key in `.claude/atdd/allowed_signers`, read from the base commit so a branch cannot trust a key it added;
3. runs `commands.acceptance`.

To turn on step 2, sign your commits with an SSH key (`git config gpg.format ssh`, `git config user.signingkey ~/.ssh/id_ed25519.pub`) and commit `.claude/atdd/allowed_signers` with one line per trusted key: `you@example.com ssh-ed25519 AAAA...`. Until that file exists, step 2 warns and passes. Approving tests then means a signed commit of `approved.json`; an agent's unsigned approval fails CI. Keep the signing key behind a passphrase or an agent prompt: an agent that can use your key unattended can sign too. Make the `atdd` job a required check on your main branch.

Upgrading from an earlier version: the approval manifest moved from `<acceptanceTests>/.approved.json` to `.claude/atdd/approved.json`; delete the old file (the guard now treats it as an ordinary file under the tests folder), then run the `approve` command once from your terminal. The guard also freezes the agents, skills, its scripts, `roles.yaml` and `settings.json` now, and hashes text with LF line endings, so expect one `--yes` re-approval after upgrading.

## Customise

- **Models**: each agent's frontmatter has `model:` (`sonnet`, `dev` on `haiku`). Change freely.
- **Stack**: agents learn your stack from your conventions doc, not from the kit.
- **Non-JavaScript projects**: the freeze manifest works for any files. The guard's scan for `.only`/`.skip`/raised timeouts only reads files matching `guard.codeFile`.

## Limits

- The seat hook and the deny rule stop honest mistakes; CI with signed commits stops the rest (see above).
- Editing `.claude/settings.json` (even to change a model) fails `check` until you re-approve, since it holds the seat hook.
- If your stories README already exists, `init` keeps it; add the `<!-- board:start ... -->` / `<!-- board:end -->` markers from `template/docs/stories/README.md` before running `stories.mjs board`.

## Not included

Claude Code plugin packaging (config, guard and memory are per repo, so the files live in your repo), CI templates other than GitHub Actions, skip/focus scanners for non-JS test frameworks.

## License

MIT
