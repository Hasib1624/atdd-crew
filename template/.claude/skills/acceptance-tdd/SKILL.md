---
name: acceptance-tdd
description: Acceptance-test-driven development (ATDD) orchestrator, one criterion per cycle (plan, test and code each criterion separately; highest feedback, highest token cost). The default for a story is acceptance-tdd-batch; use this one only when the operator explicitly names acceptance-tdd or asks for one criterion per cycle, e.g. "/acceptance-tdd <story-id>" or "ATDD <story-id> one criterion at a time". Runs one acceptance criterion per cycle by delegating to the product, qa, dev-planner, and dev agents, with framework-expert reviewing each plan and unblocking framework problems.
---

# Acceptance-test-driven development

Read `shared.md` (same folder) first: the qa brief, run policy, G7 checklist and
post-freeze correction rules are defined there and shared with `acceptance-tdd-batch`.

You orchestrate; the project agents do the work. Each outer cycle takes ONE
acceptance criterion from red acceptance test to green, regression-free, and
refactored code. You read files, run test commands, update AC checkboxes and
the board, and relay between agents. You don't write tests or product code
yourself.

Agents (invoke with the Agent tool, `subagent_type` = the name):

| Agent | Owns in this loop |
|---|---|
| `product` | Resolving missing, vague, or conflicting criteria; creating the story when only a raw requirement is given |
| `qa` | The acceptance test and any fixtures it needs; final story verification |
| `dev-planner` | The slice plan for the current criterion, written into the story's `## Plan` |
| `dev` | Production code, **unit and integration tests**, red/green/refactor |
| `framework-expert` | The conventions doc (`paths.conventions`); reviews each slice plan for framework usage; unblocks framework problems |

Integration-test ownership: `dev` owns them, inside the inner loop, because they
drive the design of the slice. `qa` owns acceptance tests and shared fixtures;
if `dev` needs a new fixture, route that request to `qa`.

Each agent starts cold. Every prompt must carry the story path, the criterion
text verbatim, file paths produced so far, and the exact test command. `dev` runs
on a smaller, faster model: give it one plan step at a time (see `shared.md` §6).
Label every Agent call as `shared.md` §8 says, and keep the context small as its §9 says
(a `Read:` list in each prompt, a new session after every three criteria).

## 0. Resolve the target

First read `.claude/atdd/config.json` and `.claude/atdd/operator-seat.json` and use
their values everywhere below (paths, commands, who holds the operator seat). If
`config.json` is missing, stop and tell the user to run `npx github:Hasib1624/atdd-crew#<sha> init --ref <sha>` (or
`node <kit>/bin/atdd-crew.mjs init`). Never hard-code a path or command from memory.

Input is a story reference (an id, a number, a path, or a title) or a
pasted requirement.

- Story reference: find the story file in `paths.stories`. If none matches, stop and ask.
- Pasted requirement or requirement ID with no story: ask `product` to create a
  story for it (per the README in `paths.stories`), then continue with that file. The
  loop needs a story file to record plan and progress.
- Read the story (`## Handoff` first, if it has one; never its log), its requirement and acceptance IDs, the matching criteria
  (in `paths.criteria` if set, otherwise in the story file), and the project's stack as
  listed in `paths.conventions`.
- Record the exact commands from `commands`: one test file (derived from the
  project's runner), the full suite (`commands.test`), the acceptance set
  (`commands.acceptance`), `commands.typecheck`, `commands.lint`. An empty command
  is a skipped step (`shared.md`). A criterion that needs a browser is **Gate G0**
  while `commands.ui` is empty; so is a missing test runner.

## 1. Pick one criterion

Criteria are the bullets under `## Acceptance criteria`. Progress is tracked
with checkboxes on those bullets: `- [ ]` open, `- [x]` done. On first run,
convert plain bullets to `- [ ]` without changing their text.

Pick the first unchecked criterion: the first unchecked top-level `- [ ]` line
(nested checkboxes are not allowed in `format: criteria-v2`). Before handing it on,
check it is testable: a concrete Given, a single When, an observable Then with values
or outcomes, and a `surface` (`shared.md` §5). A criterion with no surface is **G1**.
If it is missing, vague, conflicts with a requirement or another criterion,
or would need you to choose product behavior, **Gate G1**: invoke `product`
with the criterion, the conflicting text with file and IDs, and the specific
question. Apply the answer only when `product` edited the story or requirement;
if `product` says the operator must decide, stop and ask the operator. Never reword a
criterion yourself.

Status: set `planned` when the plan passes review (§3), and `in-progress` when the
first dev step starts (§4). Edit the frontmatter, then run `node .claude/atdd/scripts/stories.mjs board`.
The orchestrator is the only one who changes status.

## 2. Acceptance test (qa) must fail for the right reason

Skip this section for an `internal` criterion (its evidence is its step unit tests: red output that fails on an assertion, then a green run three times; the §4 early-green check and the acceptance runs do not apply): `dev` writes its unit tests in the
plan step (`shared.md` §5). Otherwise invoke `qa` with: story path, criterion text,
related requirement IDs and AC
numbers, the stack and test commands, and this brief:

> Write ONE acceptance test for this criterion. Follow the qa brief in
> `.claude/skills/acceptance-tdd/shared.md` §1 (read it and apply it in full).
> If the DSL or a driver does not exist yet, create the minimal piece this slice
> needs, and no more.

Run it per `shared.md` §2 (once at red, with the breaking probe). Wrong reason:
back to `qa`; G2 after two failed attempts. Inconsistent result: **Gate G3**.
Passes already, or the probe passes: `qa` tightens the test (`shared.md` §2) before
**Gate G7**, unless `shared.md` §2 allows a characterisation approval.

**Test approval, gate G7 (operator approval).** When the test is red for the right reason, stop
before `dev-planner` and `dev` run and follow `shared.md` §3, including the probe output. Do not request G7 without it. The loop resumes
only on approval. If an acceptance test needs correcting after freeze, follow
`shared.md` §4.

## 3. Slice plan (dev-planner)

Invoke `dev-planner` with: story path, criterion text, acceptance test path and
its current failure output, and this brief:

> Plan the thinnest slice that makes this acceptance test pass. Write it into
> the story's `## Plan` under `### Criterion <k>: <short title>`, keeping earlier
> criteria's plans. Order the steps outside-in. Each step names exactly one or
> two unit or integration tests to write first (file, test name, expected
> values), the production files to change, and its done condition. Mark which
> tests are integration. List files and modules touched. Put open questions
> under `## Notes`, not in the plan. Follow the conventions doc (`paths.conventions`).

Read the plan. **Gate G4** if it touches modules, schema, APIs, or metric
definitions outside what this criterion's requirement IDs cover, adds a
dependency, or has open questions that block a step. Open product questions go
to `product` first (G1 rules apply).

Then invoke `framework-expert` with the story path and plan heading to review
the plan against the conventions. On **changes needed**, give its list to
`dev-planner` to revise, and review again. After one revision round with
changes still needed, **Gate G4**. No `dev` step runs on an unapproved plan.

## 4. Inner loop (dev), one plan step at a time

For each step, invoke `dev` with the brief in `shared.md` §6 (`<slice>` = the
whole slice), the story path, plan section heading, the step number and its full
text, the acceptance test path (read-only for `dev`) and the test commands. Before the
first step, run the `guard` command: it must pass, which proves the test was approved.

After each step:

- Confirm `dev` showed a real red before green. If not, send it back.
- Run the step's tests and the acceptance test (not for an internal criterion,
  which re-checks its unit-test hashes instead, `shared.md` §5). The acceptance test normally
  stays red until the last step. If it goes green early, the test is weak: stop
  and send it to `qa` with the step's output (`shared.md` §2).
- Run the approved regression set (`commands.acceptance`, over `paths.acceptanceTests`) after every step, and again after the last step's refactor; a failure there is a bug in this step, back to `dev`. If `dev` made no refactor, accept that only with a stated reason.
- If `dev` reports the step is wrong or impossible, return to `dev-planner` with
  the report to revise the remaining steps. Don't let `dev` improvise. When the
  cause is a framework or library problem (wrong API, library type error,
  test-runner setup), invoke `framework-expert` with the step and the exact
  error output first, and send its fix to `dev-planner` with the report.
- If the acceptance test file changed, revert that change and send the step
  back to `dev`.
- For internal criteria, `sha256sum` every recorded unit-test file against
  `## Implementation notes` before each step; a mismatch or missing file reverts
  the step (`shared.md` §5).
- Run the `guard` command (frozen-test manifest and skip guard). Any problem reverts the
  step, as for a failing test.

If all steps are done and the acceptance test is still red, give its output to
`dev-planner` to add steps; after one revision round still red, **Gate G5**.

## 5. Green acceptance test, then the regression check

Run the acceptance test three times (not for an internal criterion, which re-runs its unit tests three times); any failure is **Gate G3**. Then run the full suite (`commands.test`), `commands.typecheck` and `commands.lint` once after the last step's
refactor (empty commands are skipped). The approved regression set in `paths.acceptanceTests` (every earlier
criterion's test) already ran after each step, so it is not repeated here. If the project has a separate UI test command (`commands.ui`), run it at story end too (§7).

- A failure in this slice's own tests: back to `dev` with the output.
- A regression in a test outside this slice (another story's or criterion's
  test, or code the plan didn't name): **Gate G6**. Don't let `dev` change that
  test.

## 6. Refactor

Refactoring is folded into the last step of §4, reported separately by `dev`, and
covered by the regression run after it and the check in §5. A refactor that breaks the suite is undone, not patched around.

## 7. Mark done, loop

- Check the criterion off: `- [x] … (test: <path>)` (for an internal criterion, its unit-test paths).
- Set `in-qa` only when all criteria are checked (§7 below).
- Add a line under `## Implementation notes`: criterion, tests added, red output, files
  touched.
- After every third criterion, and after the last one, archive the plan and notes, write the handoff, commit, and then
  stop or carry on, as `shared.md` §9 says.
- Go back to §1. When every criterion is checked, run the full suite
  (`commands.test`, plus `commands.ui` if set) once (a regression outside the story is **Gate
  G6**), set the story to `in-qa`, and invoke `qa` to verify the whole story against its criteria as its agent
  definition describes (fill `## QA`, set `done` or send bugs back). Bugs it
  reports start a new outer cycle for the affected criterion.
- Once `qa` sets `done`, save the token usage (`shared.md` §8).

## Gates (stop and ask the operator)

Questions and gates go to the delegated agent first, as `shared.md` §2b says; only its `ESCALATE` or the §2b exceptions reach the operator.

At a gate (except G7, a pause per `shared.md` §3), stop the loop, set the story `blocked` with the question under
`## Notes` when it needs a decision, and tell the operator what happened, the
evidence (output, file and line), and the options. Gate codes (G0-G7) are internal labels for these skills: in anything shown to the operator or written to a story's `## Notes`, use the gate's name (for example "Test approval"), never the code.

| Gate | Name | Trigger |
|---|---|---|
| G0 | Missing tooling | No test runner or harness exists for the needed layer (e.g. no test command, no browser driver while `commands.ui` is empty). Bootstrapping it is its own piece of work |
| G1 | Unclear criterion | Criterion missing, vague, or conflicting, and `product` can't settle it without a user decision |
| G2 | Wrong-reason test | Acceptance test still fails for the wrong reason after two `qa` attempts |
| G3 | Flaky test | Acceptance test is flaky (inconsistent across repeated runs, red or green) |
| G4 | Plan out of scope | Plan reaches outside the criterion's scope, adds a dependency, is blocked by open questions, or still fails `framework-expert` review after one revision |
| G5 | Still red | Acceptance test still red after all steps and one plan revision |
| G6 | Outside regression | Full-suite regression outside the current slice |
| G7 | Test approval | Approver-role approval of a red acceptance test (test and DSL calls) before any `dev` step. Approval, not an error |

## Spikes, deferred CI and spec contradictions

- A subagent report that is empty or a placeholder is a failed run: check the
  files it should have touched, then re-run it. Don't assume it succeeded.
- If green is impossible because the behavior itself contradicts a criterion
  (a spike finding, e.g. a tool flag that doesn't do what the criterion says),
  that is **G1**: send the evidence to `product` to amend the criterion and the
  requirement, then `qa` rewrites the test. `dev` never edits the test or
  reinterprets the criterion.
- A frozen test from an earlier story that conflicts with this story's intended
  change is **G6**: ask the operator, then have `qa` update it. Don't let `dev` do it.
- Run agents that touch different directories in parallel; never two that edit
  the same story file or package manifest/lockfile at once.
- Check the README in `paths.stories` or the operator's stated scope for CI and OS limits
  before planning: when CI is deferred, write the CI job but mark the CI-only
  criteria "DEFERRED TO CI" and record what was and wasn't verified. Never invent
  CI results.
- Evidence files go in the story's artifact folder (`shared.md` §9) and must be real captured output, with scope stated (OS and tool versions).

## Rules

- One criterion per outer cycle. Don't start the next until the current one is
  checked off or the loop has stopped at a gate.
- Never weaken, skip, delete, or loosen a failing test to get green, at any
  level. `.skip`, `.only`, `.todo`, raised timeouts, or broadened matchers count
  as weakening (or the runner's equivalent).
- Never edit the acceptance test to match the implementation. It changes only
  when the criterion changes (via `product`), and then `qa` rewrites it, it
  must go red again, and the operator approves it at G7 before any new code.
- Only the current plan step's tests are written; no tests written ahead.
- Spec beats code: when test and implementation disagree, the criterion decides.
- Don't add dependencies. Commit per criterion as `shared.md` §7 says; never push.

## Final report

Print this when the story is done, or the loop stops at a gate or for a new session:

```
Story <id> <title>: <status>
Criteria done: k/n  [list: criterion k -> acceptance test path]
Tests added: <a> acceptance, <u> unit, <i> integration
Full suite: pass | fail (<failing tests>)  typecheck: pass|fail|skipped  lint: pass|fail|skipped
Tokens: <the Agent table of usage.mjs>  (only when the story is done)
Next: <the command to run in a new session>  (only when criteria are still open)
Open questions / gates: <gate name, question, where it is recorded>  (or "none")
```
