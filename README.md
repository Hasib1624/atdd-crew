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
npx github:Hasib1624/atdd-crew init
```

Or from a clone:

```bash
node /path/to/atdd-crew/bin/atdd-crew.mjs init /path/to/your-repo
```

`init` copies the files, never overwrites a file you already have (use `--force` to replace the kit files; `config.json`, `operator-seat.json` and the operator agent's memory are never replaced), and merges three entries into `.claude/settings.json`: a deny rule so no agent edits the approval manifest, the seat hook (below), and a compaction hook. `--dry-run` shows what it would do.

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

The seat is enforced, not just described. `.claude/atdd/scripts/seat-hook.mjs` runs before every Bash, Edit and Write call and checks which agent is calling: only the agent named in the seat file can run the `approve` command, so when you set the seat back to `"human"` that agent loses approval at once. No agent, and not the main session either, can edit `.claude/atdd/**` (seat, config, manifest, scripts), `.claude/settings*.json` or the waivers file; edit those by hand. Each agent writes only its own memory. The hook reads shell commands as text, so a deliberately disguised command could slip past; the guard's `check` (which also hashes config.json and the waivers file) is the backstop, so run it in CI.

Upgrading from an earlier version: the approval manifest moved from `<acceptanceTests>/.approved.json` to `.claude/atdd/approved.json`. Run the `approve` command once from your terminal to create it, then delete the old file.

## Customise

- **Models**: each agent's frontmatter has `model:` (`sonnet`, `dev` on `haiku`). Change freely.
- **Stack**: agents learn your stack from your conventions doc, not from the kit.
- **Non-JavaScript projects**: the freeze manifest works for any files. The guard's scan for `.only`/`.skip`/raised timeouts only reads files matching `guard.codeFile`.

## Limits

- The deny rule stops the Edit and Write tools from touching the approval manifest; a shell redirect is not blocked, but the guard `check` fails on any unapproved change.
- If your stories README already exists, `init` keeps it; add the `<!-- board:start ... -->` / `<!-- board:end -->` markers from `template/docs/stories/README.md` before running `stories.mjs board`.

## Not included

Claude Code plugin packaging (config, guard and memory are per repo, so the files live in your repo), CI templates, skip/focus scanners for non-JS test frameworks.

## License

MIT
