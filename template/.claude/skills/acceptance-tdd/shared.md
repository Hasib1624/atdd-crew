# Shared ATDD rules

Read by both `acceptance-tdd` and `acceptance-tdd-batch`. Change shared wording
here only, so the two skills cannot drift.

Config: every path and command below comes from `.claude/atdd/config.json`
(`paths.*`, `commands.*`), read at the start of a run. A command whose value is an
empty string is a skipped step: do not run it, do not invent a substitute, and say
in the report that it was skipped. Example: with `commands.lint` empty, no lint
runs and the report shows `lint: skipped`.

## 1. qa brief for acceptance tests

> Write the acceptance test(s) you are asked for. Assert only user-observable
> behavior: CLI output and exit code, rendered UI (through the project's browser
> driver), or HTTP API responses. No imports of internal modules, no database
> queries, no mocks of our own code. Expected values come from a fixture's golden
> file or from an independent oracle (the real tool or system the project wraps, or
> a hand-computed table), never from the code under test. Build fixtures
> deterministically (fixed dates, no shared mutable state). Where the criterion does
> not fix a detail (exact wording, selector, field name), assert the least you can
> and list the guess. Put every acceptance test in `paths.acceptanceTests`, the only
> folder the `guard` command freezes; a test outside it is not valid evidence. Name
> it after the story and criterion. Run them and return: file paths, fixture paths,
> the command, and per test the failure output with your diagnosis of why it fails.
>
> Four layers. Test cases call only the domain DSL in `paths.dsl` (e.g.
> `placeOrder(customer)`, `expectInvoiceTotal(golden)`). Protocol drivers (HTTP,
> browser) sit behind the DSL. A test case must not import `fetch`, `page`,
> selectors, routes, or polling/sleep code. The same DSL scenario can run through
> different drivers. Waiting for the system (a job finished, a run reached a state)
> is one DSL primitive with a bounded deadline; no test invents its own sleep.
> User-visible label strings are named once in the DSL (or a constants module), not
> repeated in test cases. Add a DSL call or driver method only if the criterion
> needs it, keep it minimal, and list it for review. Batch runs are capped at 2 new
> DSL methods, no new driver and no harness change; over the cap, stop and report.
>
> Isolation and speed. Each test gets its own temp data dir and a free port. Shared
> fixtures are read-only and parallel-safe. The acceptance tests should run within
> about one minute locally. Use the browser driver only for what truly needs a
> browser; everything else goes through the HTTP or CLI driver.
>
> Breaking probe. For each test, name one concrete wrong implementation the test
> must catch (e.g. "counts cancelled orders", "ignores the discount code") and say
> which assertion catches it. For a test that asserts more than one value (a list,
> a table), also name a second, different wrong implementation and argue in prose
> which assertion catches it; only the first is run. Run the probe in a throwaway copy (a temp dir
> outside the repo tree), never in the repo: do not edit application code.

## 2. Red and green runs

- **Red: run once.** It must fail because the feature is absent: failed
  assertion on output, missing route (404), unknown CLI command, element not
  rendered. Wrong reasons: syntax or import errors, missing test dependencies,
  fixture setup errors, a typo'd selector or route against something that
  exists, timeouts before the system under test runs.
- **Breaking probe: always run, at red.** `qa` writes a minimal stub in a
  throwaway copy (wrong constant, empty result, or unimplemented route returning
  a wrong status) and runs the test there. The failure must be the same assertion
  the probe names. A pass means the test is weak: back to `qa` before G7.
- **Green: run three times.** Any inconsistency is Gate G3 (flaky). If a test was
  flaky-looking at red (inconsistent failure), run it three times at red too.
- A slow or browser test multiplies cost; keep the set small and fast.
- Regression cadence (both skills): after every plan step, run the approved set
  (`commands.acceptance`). A failure there is a bug in that step. Feedback budget: if
  that set takes over 2 minutes, run only the touched slice's tests after each
  step and the full set at each criterion's end and in phase D; record the run
  time under `## Implementation notes`. Over 5 minutes in total, ask the operator
  whether to split or parallelise.
- Pending tests: an approved test whose criterion is not green yet is listed in
  `<paths.acceptanceTests>/pending.json` (a JSON array of repo-relative paths). The
  project's test runner is configured to exclude them from `commands.acceptance`, so
  the full test command stays green at every commit; the `guard` command checks each
  listed path exists and is approved. The orchestrator writes the list when it
  records the approval, removes a path when its criterion is green, and never uses a
  command-line exclude flag. Write `pending.json` before the `approve` command runs:
  the approval snapshots it, and a path added afterwards fails the guard until the
  operator re-approves. Regression command: `commands.acceptance` (it passes when
  every test is pending).
  The list may shrink but not grow: the manifest stores the list as approved, and
  the guard fails on a path added later. A runner skips an excluded file even when it
  is named on the command line, so run pending tests with `commands.acceptancePending`
  (a command that also runs the tests listed in `pending.json`), naming the file. If
  `commands.acceptancePending` is empty, the runner has no pending exclusion: run the
  test files directly with the project's runner. Red, early-green and the three green
  runs use that command.
- Wrong reason: send the output back to `qa` (not the product). After two failed
  attempts, Gate G2.
- Passes already: the test cannot be red, so it is not valid evidence. `qa`
  tightens it and re-runs the breaking probe. A characterisation approval is
  allowed only when the operator says so explicitly and the criterion describes
  existing behavior; record it under `## Implementation notes`. Otherwise `qa`
  tightens the test.

## 2b. Delegation (an agent stands in for the operator)

First read `.claude/atdd/operator-seat.json` (see `.claude/atdd/roles.yaml`). Its `agent` field names the agent to ask
(`subagent_type`), whoever holds the seat; "the `operator` agent" below means that agent.

If `holder` is `agent`, that agent *is* the operator: send it every gate, question and approval, and it decides under the full operator role except `human_only`. It also runs the `approve` command itself once it approves; the orchestrator does not.

- Wherever these skills say "ask the operator" or "stop and ask", call that agent and carry on with its answer in the
  same turn. That includes a choice you would put at the end of a report ("should I also fix X?").
- Ask the human only for a `human_only` item, or when the agent answers `ESCALATE`.
- A session you start for part of the work, or hand work to, does not know this: say in its prompt which agent holds
  the seat and that every question goes to it, not to the human.
- If the human says an agent is the operator but the seat file says otherwise, the file wins, because the guard and the
  seat hook read it. Say so at the start of the run, not at the first approval, and give the human the one-line change
  to make. Never edit the seat file yourself.

The rest of this section is the `holder: human` case, where the agent only gives verdicts.

Who may do what (including running the `approve` command) is in `.claude/atdd/roles.yaml`; follow it. The seat file names the agent.

Instead of asking the operator, send the delegated agent (definition in `.claude/agents/<agent>.md`, own
memory in `.claude/agent-memory/<agent>/`):

- the G7 evidence of §3 (it replaces "show the operator"), and
- every question from any worker or other reviewer,
  and every gate other than G7, that would otherwise go to the operator. Pass the
  question, the options and the evidence as short text, not whole files.

Act on its first verdict line:

- `APPROVE` / `REJECT`: at G7 this is advice, not approval: the human holds the seat, so
  only the human can run the `approve` command. Move rejected tests out of the tree, then
  stop and give the human the verdict, its reasons and the exact command to run in their
  own terminal (`commands.approve`, plus `--yes` when the listing needs it). Do not try to
  run it yourself: the guard and the seat hook refuse it. Record "recommended by the
  operator agent (delegate), approved by human" under `## Implementation notes`.
- `ANSWER`: use it, record it and its cited source under `## Implementation notes`.
- `ESCALATE`: stop and ask the operator as before; when the operator answers, send the `operator` agent
  the answer so it can update its memory.

Skip the `operator` agent and ask the operator directly for: a frozen DSL or oracle diff,
a characterisation approval, a changed criterion, an irreversible or outward action
(push, merge, delete), or when the `operator` agent is unavailable. Silence from the `operator` agent is never
approval.

## 3. Test approval, gate G7 (operator approval, or the delegated agent per §2b)

Show the operator (or the delegated agent, per §2b) each test file, its DSL calls (the test case, not driver code), the
failure output, and `qa`'s breaking probe. Also show `git diff` of
`paths.dsl`, the oracle files (`paths.oracle`: fixtures, golden files, helpers that
decide expected values) and any golden file since the last approval, with any
changed existing function called out. The operator approves, or sends feedback to
`qa`, which re-runs the red check. The operator may approve a subset of a batch. Before
the `approve` command, the orchestrator moves every rejected test out of the repo tree (a temp
directory, so typecheck, lint and the guard never see it) and has `qa` revert DSL additions only they used. Only approved
tests go on to planning and `dev`; rejected ones return to `qa` and, once rewritten
and red again, come back through G7 as a new batch. G7 is a pause, not a block: don't set the story
`blocked`. Record the approval under `## Implementation notes`, saying who gave it: "approved by human", or "approved by
agent <name> (in the operator seat)". Never write an agent's approval under the human's name or as plain "operator".

Review checklist to state with the request:

1. Given/When/Then reads in domain words; no routes, selectors or polling.
2. Expected values come from a golden file or an independent oracle, not from app code.
3. Red for the right reason (the feature is absent, not a test defect).
4. The breaking probe is a plausible wrong implementation and the named assertion
   would catch it.
5. The probe output is present: the wrong implementation, its throwaway path
   outside the repo, and the failing assertion. Missing probe output means no G7;
   send the test back to `qa`.

Do not request G7 without the probe output.

Approved tests are **frozen**, and so are the DSL under
`paths.dsl` and the drivers under `paths.drivers` (inside the DSL when unset): the `guard` command hashes them, because a
frozen test that calls a mutable `expectInvoiceTotal` is not a frozen specification. A
DSL change by `qa` goes through G7 with the diff of the changed functions. A driver-only change (a protocol or UI
refactor behind the DSL) needs `--yes` like any frozen change, because a driver can stub the system and turn a red
test green: run the acceptance suite before and after, show both results, and approve only when it passes and fails
exactly as before. Acceptance tests may import only the DSL, the oracle and files in their
own folder; the guard fails a test that imports app code or a driver. The oracle
is frozen too: every file or directory in `paths.oracle` (including golden files),
because they decide the expected values, as is anything in `paths.frozen`. Changing
one needs the operator's `approve --yes`.
Record each frozen test's path and sha256 under `## Implementation notes`, written
by the orchestrator (`dev` writes only under `### dev`). The operator then runs
the `approve` command; only the operator seat holder runs it (the human from a terminal, or the seat agent),
and the seat hook blocks everyone else, the orchestrator included (`.claude/atdd/roles.yaml`). It lists
added, changed and removed files and refuses to re-approve an already approved file
that changed unless the operator passes `--yes`; the operator checks that only this batch's
files are listed as added.

## 4. Acceptance test needs correcting after freeze

If `dev` shows an acceptance test asserts a detail the criterion never fixed (a
guessed wording, selector or field name) and the criterion text is unchanged,
show the operator the proposed change and reason. Ask `qa` to correct that test only
after the operator signs off. It must be red again for the right reason and
re-approved at G7 before plan steps resume; note it under `## Implementation
notes`. If the criterion itself is wrong, that is Gate G1 via `product`; a
rewritten criterion means `qa` rewrites the test and it goes red before any new
code. Never edit a test to match the implementation.

## 5. Criterion surface

Each criterion has a `surface`: `api`, `ui`, `cli`, or `internal`. The surface
decides how it is tested. `api`, `ui` and `cli` criteria get acceptance tests
(§1). An `internal` criterion (no user-visible behavior, e.g. a module contract)
gets no acceptance test. `dev` writes its unit tests in the plan step that needs
them, red then green, under the dev brief's rules (§6); they are reviewed with the
plan at G4. After each internal step's REFACTOR, the orchestrator adds each unit test file that step touched to
`<paths.acceptanceTests>/internal.json` (a JSON list of repo paths) and asks the operator to approve; from then on the
guard freezes them like acceptance tests. The sha256 lines of earlier batches are in the story log
(`grep -E '[0-9a-f]{64}' <artifacts>/log.md`, §9); re-check those too. Prefer routing an internal criterion through an `api` or `cli` surface when
it has a user-visible effect. Later steps must not edit them without a new plan step and a re-approval. Module names, file paths and export
signatures belong in the story's `## Plan`, not in the criterion text, and so does the surface: in a
`format: criteria-v3` story it sits in the frontmatter (`surfaces: [1a=api, 2=internal]`), so the criterion says what
the user observes and the frontmatter says how it is driven. A criterion
with no surface goes to G1. Criterion lines use the format in
the stories folder's README (`paths.stories`, "Criterion format"); a criterion that is not Given/When/Then
goes to G1. Harness setup (fixture construction, test switches) belongs in the qa brief
and drivers, not in the criterion text.

A `ui` criterion needs a browser driver. While `commands.ui` is empty, that
criterion is G0. A batch stops at G0 only when a `ui` criterion is in that batch.

## 6. Dev step prompts

`dev` runs on a smaller model. Give it one plan step, the files the step names,
and the conventions doc (`paths.conventions`). Tell it to read nothing else unless the
step says so (the plan already carries requirement and AC context). Unit tests
written in a step take expected values from a fixture, golden file or independent oracle, never
from the code under test. Pass the story path, plan heading, step number and full
text, the acceptance test paths (read-only), the test commands and the exact
regression command (`commands.acceptance`; pending tests are
excluded by `pending.json`), with this brief
(`<slice>` is the whole slice in `acceptance-tdd` and the criterion's slice in
`acceptance-tdd-batch`):

> Do only step N. RED: write the step's unit/integration test(s) and run them;
> they must fail on an assertion, not a compile or import error. GREEN: write
> the minimum production code to pass them. REFACTOR: clean up with those tests
> green. On the last step, also refactor the `<slice>` with its tests as the
> safety net: no behavior change, no test edits except renames in your own tests.
> Report the refactor separately (files and diff size) and re-run the step's tests
> and the regression command the orchestrator gave you after it; if you made no
> refactor, say why. Do not edit
> any acceptance test or any test you didn't write in this step. Test through the
> module's public interface; assert behavior and observable output, not private
> calls or internal state. Mock only at system boundaries, never our own modules
> unless the step names one. Never edit the DSL (`paths.dsl`): a needed DSL or
> driver change goes back to `qa` and through G7 (in a batch it counts against the
> cap of 2 new DSL methods; over the cap, stop). Keep scratch files out of the
> repo tree (use the session's scratch directory). Run the checks you were given
> (step tests, `commands.typecheck`, `commands.lint`, any other check the
> orchestrator names, regression) and report each result; a check with an empty
> command is skipped, say so. The orchestrator does not repeat them per step. Write only under `### dev` in
> `## Implementation notes`. Read only this step, its named files and
> the conventions doc. Return: tests added (file and name), red
> output summary, green result, files changed, the refactor, and deviations from
> the plan.

## 7. Commit cadence

Commit once per checked-off criterion, after the full green check, with the
criterion ID in the message. The orchestrator proposes the commit (message and file
list) and the operator approves it; do not start the next criterion with the previous
one uncommitted, so stop and wait. If the operator declines, continue only on their
explicit instruction and record the uncommitted state under `## Implementation
notes`. The commit includes `.claude/atdd/approved.json` and `pending.json`. Work on a short-lived branch and merge it
through a pull request: CI's trust check runs only on pull requests, so a commit straight to `main` is never checked.
Never push unless the operator asks.

Who signs: CI (`verify-commits`) rejects a commit that changes a protected path (`approved.json`, `pending.json`, the
acceptance tests, DSL, drivers, oracle, frozen files, waivers, `.claude/**`) without a trusted SSH signature.
- Human seat: the commit is signed with the human's key (a security key asks for a touch on each commit). If the
  human is away, leave the commit for them; do not sign with a key you were not given.
- Agent seat: the commit is signed with the operator agent's key from `.claude/atdd/agent_signers`. That signature
  proves only that the commit was made on the operator's machine, not which agent made it.
- Role paths (see `human_only` in `roles.yaml`, `config.json` among them) need the human's key whoever holds the seat.
- Git signs with the repo's `user.signingkey`. When the seat moves, the human switches it to the new holder's key.

## 8. Labels and token usage

Set the `description` of every Agent call made for a story to a label of four parts, separated by single spaces:
`<story> <batch or criterion> <phase> <step>`. `usage.mjs` groups tokens by it, so use these values and nothing else.

| Part | Value |
|---|---|
| story | The three-digit story id, e.g. `008` |
| batch or criterion | `B2` in `acceptance-tdd-batch`, the criterion id (`1a`) in `acceptance-tdd`, `-` for the whole story |
| phase and step | `0 criteria` (settling criteria), `A tests`, `A approval`, `B plan`, `B plan-review`, `C step-<N>`, `D verify` |

Examples: `008 B2 C step-3`, `008 1a B plan-review`, `008 - D verify`. A retry keeps the label of the run it repeats, so
repeated runs show up as retries. A call that fits no step (a question, a framework problem) takes the current phase and
`question`, e.g. `008 B2 C question`.

When the story is verified, run `node .claude/atdd/scripts/usage.mjs <story> --summary`. It reads Claude Code's
transcripts on this machine and saves `usage.jsonl` in the story's artifact folder (§9). If it fails, say so in the report and carry on: it never blocks a story.

## 9. Keeping the context small

Most of a story's cost is context that is loaded and read again on every request, not text written. So:

**One batch per session.** A batch ends when its last criterion is checked off (in `acceptance-tdd`, a batch is three
criteria). At the batch's last criterion, before its commit:

1. Run `node .claude/atdd/scripts/stories.mjs archive <story>`. It moves the text under `## Plan` and
   `## Implementation notes` to `log.md` in the story's artifact folder. Never copy or retype that text yourself.
2. If criteria are still open, write `## Handoff` in the story (above `## Notes`), replacing the previous one, in at most
   15 lines: the finished batch's number, the criteria of the next batch, DSL methods and fixtures it can reuse (file and
   name), environment quirks, the regression run time, and open questions. A fresh session knows only what is written down.
   With no open criteria, delete the section.
3. Commit as §7 says, with the story in the commit.

**One story per session.** After phase D, never start another story in this session, in either seat: report, and for the
stories left give the command `node .claude/atdd/scripts/run-stories.mjs <NNN>...`, which starts a session for each.

Then, if criteria are still open:

- **Human seat:** stop. Report what is done and ask the operator to start a new session with the same command
  (`/acceptance-tdd-batch <story>` or `/acceptance-tdd <story>`).
- **Agent seat, or the operator is away:** carry on in this session; Claude Code compacts it at `autoCompactWindow`.

Phase D follows the last batch in the same session. A session that resumes a story reads `## Handoff` first and numbers
its batch after the one named there.

**Artifact folder.** What a run leaves only to debug how it went (the log, token usage, captured output worth keeping)
goes in `features/<story file name without .md>/` at the root of the main checkout, e.g. `features/007-checkout/`
(`<artifacts>` in this file). It is never in a worktree, where it would go when the worktree is removed: from a worktree,
the main checkout is the first line of `git worktree list`. `stories.mjs archive` and `usage.mjs` find it themselves and
print the path. The folder ignores itself in git: never commit it, and put nothing there that a later story or CI needs.
The story, its tests, `pending.json` and `approved.json` stay tracked where they are.

**Read by section.** The story log is history: open it only to answer a question about a finished batch, with `grep`.
Print criteria with `node .claude/atdd/scripts/stories.mjs ac <story>`, and find sections with `grep -n '^##'`, then read
only those lines.

**Give every agent a reading list.** Each prompt to `qa`, `dev-planner` and `framework-expert` carries a `Read:` list: one
line per file with its line range or heading and why it matters, e.g. `docs/conventions.md 120-180 (route layout)`. Find the
ranges with `grep -n`; do not read the files to write the list. It covers the requirement and glossary entries behind the
criterion, the conventions that apply, the DSL functions to reuse and the code being changed. Paste short failure output
instead of naming a log file. The list is where to start, not a limit: an agent that needs more reads it and says what.

**Wait for agents.** Run an agent in the foreground and wait for its result. When the Agent tool offers
`run_in_background`, set it to `false`, except for agents run in parallel. If it only runs agents in the background, end
the turn with one short line.

**Short output.** Join the checks of a step in one shell command, and print only failures and totals (`| tail -n 20`).
