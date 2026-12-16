---
name: acceptance-tdd-batch
description: Default ATDD orchestrator (batched, one story at a time, lower token cost than acceptance-tdd). Use for any story unless the operator asks for acceptance-tdd, or the eligibility limits in section 0 fail. Stories with more than 3 open criteria are split into batches of up to 3. Writes a batch's acceptance tests first, plans it once, then has dev implement it step by step. Use when the operator says "batch ATDD", "/acceptance-tdd-batch <story-id>", "ATDD story <story-id> in bulk", names a story to build test-first, or wants a story (or several stories) delivered test-first at lower token cost.
---

# Batched acceptance-test-driven development

Same discipline as `acceptance-tdd` (red acceptance tests before code, frozen
tests, no weakening), but the outer cycle is a whole **story**, not one criterion.
You orchestrate; the project agents do the work. You read files, run test
commands, update AC checkboxes and the board, and relay between agents. You
don't write tests or product code yourself.

Agents (`subagent_type` = the name): `product` (settles missing/vague/conflicting
criteria, creates stories), `qa` (acceptance tests, fixtures, final
verification), `dev-planner` (story plan in `## Plan`), `dev` (production code,
unit and integration tests), `framework-expert` (the conventions doc `paths.conventions`,
plan review, framework problems).

Each agent starts cold. Every prompt carries the story path, criterion text
verbatim, file paths produced so far, and the exact test command. `dev` runs on a
smaller model: give it ONE plan step at a time with explicit files and the test to
make pass, never the whole plan. Label every Agent call as `../acceptance-tdd/shared.md` §8 says,
and keep the context small as its §9 says (a `Read:` list in each prompt, one batch per session).

Scope is one story. If the operator names several stories, run them
in order, one at a time, and finish each (phases A–C; D only after the last batch) before the next, starting a new
session where `shared.md` §9 says so. If
`paths.dsl` has no DSL yet (a fresh codebase), the first story is a
G0 gate and runs alone before the rest.

## 0. Resolve the target

- **Config first.** Read `.claude/atdd/config.json` and `.claude/atdd/operator-seat.json`
  and use their values everywhere below (paths, commands, who holds the operator seat).
  If `config.json` is missing, stop and tell the user to run `npx github:Hasib1624/atdd-crew#<sha> init --ref <sha>` (or
  `node <kit>/bin/atdd-crew.mjs init`). Never hard-code a path or command from memory.
  An empty command is a skipped step (`../acceptance-tdd/shared.md`).
- **Eligibility (countable).** Read `../acceptance-tdd/shared.md` first. Count
  the story's open criteria and, in `paths.dsl`, the DSL methods and
  drivers the batch needs to add. A batch has at most 3 open criteria, adds no
  new protocol driver or harness change, and adds at most 2 new DSL methods, each
  listed for G7. If the story has more than 3 open criteria, split it into
  consecutive batches of up to 3 and run each batch through phases A–C, one batch per
  session (`shared.md` §9); phase D runs once per story after the last batch.
  If a batch cannot fit these limits (for example, a criterion needs a new driver
  or harness change), ask the operator before using `acceptance-tdd`.
- **Surface.** A criterion with no `surface` is **G1**. `api` and `cli`
  criteria get acceptance tests here. A batch with a `ui` criterion stops at **Gate G0** before phase A, until
  `commands.ui` is set (a browser driver exists; `shared.md` §5). An `internal` criterion gets no acceptance test:
  `dev` writes its unit tests in its plan step (`shared.md` §5). Its red/green
  evidence is its step unit tests: red output that fails on an assertion, then a
  green run three times. The early-green check and the acceptance-test runs do
  not apply to it.
- Story reference (an id, a number, a path, or a title): find the story file in `paths.stories`;
  none matches, stop and ask. Pasted requirement with no story: `product` creates
  one per the README in `paths.stories`.
- Read the story (`## Handoff` first, if it has one; never its log), its requirement and acceptance IDs, the matching criteria
  (in `paths.criteria` if set, otherwise in the story file), and the project's stack as
  listed in `paths.conventions`.
- Record the exact commands from `commands`: one test file (derived from the
  project's runner), the full suite (`commands.test`), the acceptance set
  (`commands.acceptance`), `commands.typecheck`, `commands.lint`. A criterion that
  needs a browser is **Gate G0** while `commands.ui` is empty. **Gate G0** if
  there is no test runner for a needed layer.
- The story must be `format: criteria-v3` (top-level `- [ ] id …` lines, surfaces in frontmatter `surfaces`) or
  `format: criteria-v2` (top-level `- [ ] id (surface: …)` lines). An older story is migrated by `product` first (G1);
  don't convert it here.
- Check every open criterion is testable: concrete Given, single When,
  observable Then. If any is missing, vague, conflicting, or needs a product
  choice, **Gate G1**: invoke `product` with the criterion, the conflicting text
  (file and IDs) and the question. Apply only what `product` edited; if it says
  the operator must decide, stop and ask. Never reword a criterion yourself.
- Status: set `planned` after phase B's plan passes review, and `in-progress` when
  phase C's first step starts (frontmatter, then `node .claude/atdd/scripts/stories.mjs board`).

## A. Acceptance tests, all open criteria (qa)

One `qa` run with: story path, every open criterion verbatim, requirement and AC
IDs, stack, test commands, and this brief:

> Write ONE acceptance test per open api or cli criterion, sharing fixtures across
> the story's tests. Follow the qa brief in `.claude/skills/acceptance-tdd/shared.md`
> §1 (read it and apply it in full).

Run each test per `../acceptance-tdd/shared.md` §2 (once at red, three at green;
three at red only for tests that look flaky). Wrong reason: back to `qa`;
G2 after two failed attempts. Mixed results: **Gate G3**.

Record each test's path and content hash. Batch tests go in `paths.acceptanceTests`
(named after the story and criterion), so the `approve` command hashes
them at G7. Until green, an approved test is listed in `<paths.acceptanceTests>/pending.json`
and excluded from every run (`../acceptance-tdd/shared.md` §2). Write the list
before the `approve` command runs (who runs it: `../../atdd/roles.yaml`), which snapshots it.

**Eligibility gate (before test approval, G7).** The orchestrator counts the new exported functions in
`paths.dsl` by diffing its exports before and after `qa` runs; do not
rely on `qa`'s count. Over 2 DSL methods, any driver, or any harness change:
stop, then split the batch or switch to `acceptance-tdd` only with the operator's
approval. A change to an existing DSL function counts toward the cap of 2 and is
listed for G7. The cap is set in `shared.md` §1.

**Test approval, gate G7 (operator approval, all tests at once).** Follow
`../acceptance-tdd/shared.md` §3 for every test together. The operator may approve a
subset: rejected tests move out of the repo tree and return to `qa`, and phases B and
C cover only approved criteria. Phase B starts only after approval.

## B. Story plan (dev-planner, framework-expert)

Invoke `dev-planner` once with: story path, all open criteria, the acceptance
test paths and failure outputs, and this brief:

> Plan the thinnest slice for each open criterion, in criterion order. Write
> each into the story's `## Plan` under `### Criterion <k>: <short title>`.
> Share steps between criteria where the code is shared and say which criterion
> each step serves. Order steps outside-in. Each step names exactly one or two
> unit or integration tests to write first (file, test name, expected values),
> the production files to change, and its done condition; mark integration
> tests. List files and modules touched. Open questions go under `## Notes`.
> Follow the conventions doc (`paths.conventions`; read its sections on library
> idioms and test naming first, if it has them). Size steps by module, not by rule: one step per
> public function or small module; split only past about 150 lines of
> production code or more than 3 files. Do not use `.todo` or `.skip`.

**Gate G4** if the plan touches modules, schema, APIs or metric definitions
outside what the story's requirement IDs cover, adds a dependency, or has open
questions that block a step (product questions go to `product` first, G1 rules).
Then invoke `framework-expert` once on the whole `## Plan`. On changes needed,
send its list to `dev-planner` and review again; still needed after one
revision, **Gate G4**. No `dev` step runs on an unapproved plan. The batch plan
is reviewed once, as a whole; if it exceeds about 3 criteria or about 15 steps, split it.

## C. Implement, one step at a time (dev)

Work through the plan in order. For each step invoke `dev` with the brief in
`../acceptance-tdd/shared.md` §6 (`<slice>` = that criterion's slice), the story
path, plan heading, step number and full text, the acceptance test paths
(read-only) and the test commands. Before the first step, run the `guard` command (it
must pass, which proves every test of the batch was approved).

After each step (check cadence: `dev` runs `commands.typecheck`, `commands.lint` and any other check
it was given, and reports them, so the orchestrator does not repeat those per step; it runs the step's test
file(s), the regression set and the `guard` command. At each criterion's end it runs the full
checks below):

- Confirm a real red before green; if not, send it back.
- Early green: a criterion's acceptance test that goes green before its last
  step is weak. Stop and send it to `qa` with the step's output (`shared.md` §2).
- Run the step's tests, then the criterion's own acceptance test (not for an
  internal criterion, which re-checks its unit-test hashes instead, `shared.md`
  §5), and report its failure count so progress is visible. Also run every other pending test of the
  batch: one that goes green is an early green, so stop and send it to `qa`
  (`shared.md` §2).
- Run the approved regression set in `paths.acceptanceTests` (a regression there is a
  bug in this step, back to `dev`), again after a criterion's last-step refactor
  (accept no refactor only with a stated reason), then the `guard` command. Run the regression with
  `commands.acceptance`, and a pending test by itself with
  `commands.acceptancePending` naming the file, or with the project's runner directly if that command is empty (`shared.md` §2): pending tests (`<paths.acceptanceTests>/pending.json`)
  are excluded by the runner's config, never by a command-line exclude or `.skip` (the `guard` command rejects
  skips). Once a test is green, remove its path from `pending.json`.
- If `dev` reports the step wrong or impossible, return to `dev-planner` to
  revise the remaining steps; for a framework or library problem (wrong API,
  type error, test-runner setup) invoke `framework-expert` with the exact output
  first and send its fix to `dev-planner`. Never let `dev` improvise.
- If a frozen acceptance test file changed, revert it and send the step back.
- For internal criteria, `sha256sum` every recorded unit-test file against
  `## Implementation notes` before each step; a mismatch or missing file reverts
  the step (`shared.md` §5).

**When a criterion's last step is done**, run its acceptance test three times
(an internal criterion re-runs its unit tests three times instead).
Any failure is **Gate G3**. Green: check it off `- [x] … (test: <path>)` (for an
internal criterion, its unit-test paths), add a line under `## Implementation
notes` (criterion, tests added, red output, files touched, and for internal
criteria each sha256), and
run the full suite (`commands.test`), `commands.typecheck` and `commands.lint` once (empty commands are skipped); a regression outside this
story's tests is **Gate G6** (don't let `dev` change that test).

**When the batch's last criterion is checked off**, archive its plan and notes, write the handoff, commit, and then stop or
carry on, as `../acceptance-tdd/shared.md` §9 says.

**Acceptance test needs correcting.** Follow `../acceptance-tdd/shared.md` §4.

If all steps for a criterion are done and its acceptance test is red, give the
output to `dev-planner` to add steps; still red after one revision,
**Gate G5**.

## D. Story verification

Once, after the last batch's criteria are all checked off, stop if
`<paths.acceptanceTests>/pending.json` still lists a path. Then run `commands.test`
(and `commands.ui` if set), `commands.typecheck` and `commands.lint` once; a regression outside the story is **Gate G6**. Set the
story `in-qa` and invoke `qa` to verify the story against its criteria as its
agent definition describes (fill `## QA`, set `done` or send bugs back). Bugs
reopen the affected criterion: `qa` confirms or rewrites its test, then run
phases B–C for just that criterion.

If `commands.mutation` is set, run it once on the story's production code after `qa` sets `done`. A surviving mutant in
code the story added means a behaviour no test pins down: show the operator the mutant and the criterion it belongs to;
the fix is a sharper acceptance test (`qa`, through G7) or a criterion question (G1), never deleting the code.

Once the story is `done`, save its token usage (`../acceptance-tdd/shared.md` §8).

## Gates (stop and ask the operator)

Questions and gates go to the delegated agent first, as `../acceptance-tdd/shared.md` §2b says; only its `ESCALATE` or the §2b exceptions reach the operator.

At a gate (except G7, a pause per `shared.md` §3), stop, set the story `blocked` with the question under `## Notes` when
it needs a decision, and tell the operator what happened, the evidence (output, file
and line), and the options. Gate codes (G0-G7) are internal labels for these skills: in anything shown to the operator or written to a story's `## Notes`, use the gate's name (for example "Test approval"), never the code.

| Gate | Name | Trigger |
|---|---|---|
| G0 | Missing tooling | No test runner or harness exists for the needed layer (a `ui` criterion hits it while `commands.ui` is empty) |
| G1 | Unclear criterion | Criterion missing, vague or conflicting and `product` can't settle it without a user decision |
| G2 | Wrong-reason test | An acceptance test still fails for the wrong reason after two `qa` attempts |
| G3 | Flaky test | An acceptance test is flaky (inconsistent across repeated runs) |
| G4 | Plan out of scope | Plan reaches outside the story's scope, adds a dependency, is blocked by open questions, or fails `framework-expert` review after one revision |
| G5 | Still red | A criterion's acceptance test is still red after all its steps and one plan revision |
| G6 | Outside regression | Regression outside the current story |
| G7 | Test approval | Approver-role approval of all red acceptance tests (test and DSL calls) before phase B. Approval, not an error |

## Rules

- Acceptance tests are written before any production code, all of them before
  phase B, and phase B starts only after the operator approves them at G7.
- Only the current plan step's unit/integration tests are written; none ahead.
- Never weaken, skip, delete or loosen a failing test to get green, at any
  level. `.skip`, `.only`, `.todo`, raised timeouts, or broadened matchers count
  (or the runner's equivalent).
- Spec beats code: when test and implementation disagree, the criterion decides.
- Don't add dependencies. Commit per criterion as `../acceptance-tdd/shared.md` §7
  says; never push.

## Final report

```
Story <id> <title>: <status>
Criteria done: k/n  [list: criterion k -> acceptance test path]
Tests added: <a> acceptance, <u> unit, <i> integration
Full suite: pass | fail (<failing tests>)  typecheck: pass|fail|skipped  lint: pass|fail|skipped
Acceptance tests corrected after freeze: <n and reasons> (or "none")
Tokens: <the Agent table of usage.mjs>  (only when the story is done)
Next: <the command to run in a new session>  (only when criteria are still open)
Open questions / gates: <gate name, question, where recorded>  (or "none")
```
