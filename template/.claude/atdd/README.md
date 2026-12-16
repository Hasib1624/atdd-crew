# ATDD workflow

Two orchestrators deliver a story test-first. Roles (operator, orchestrator, agent) and guardrails live in `.claude/atdd/roles.yaml`; project settings (paths, commands) in `.claude/atdd/config.json`. Both skills share `.claude/skills/acceptance-tdd/shared.md` (qa brief, run policy, G7 checklist, post-freeze corrections).

| Skill | Outer cycle | Use when |
|---|---|---|
| `acceptance-tdd-batch` | One story, batches of up to 3 criteria, a new session per batch | Default for any story |
| `acceptance-tdd` | One criterion | You ask for it by name, or a batch fails eligibility |

## Roles and agents

Four roles (named combinations allowed, see `combined` in `.claude/atdd/roles.yaml`): **operator** (the human, or the `operator` agent when `operator-seat.json` says `"holder": "agent"`), **orchestrator** (the skill session), **worker** (a subagent producing tests, code, plans, stories) and **reviewer** (a subagent judging that work). The orchestrator names the role in each brief; no agent reviews its own work. Permissions are per role, in `.claude/atdd/roles.yaml`.

```mermaid
flowchart LR
    O[Orchestrator skill]:::orch
    O --> P[product<br/>settles criteria, writes stories]
    O --> Q[qa<br/>acceptance tests, fixtures, verification]
    O --> DP[dev-planner<br/>slice plan in story]
    O --> D[dev<br/>code, unit and integration tests]
    O --> F[framework-expert<br/>conventions, plan review]
    classDef orch fill:#eee,stroke:#555
```

The orchestrator reads files, runs tests, ticks checkboxes and updates the board. It writes no tests or product code.

## One criterion per cycle (`acceptance-tdd`)

```mermaid
flowchart TD
    S([Story, next unchecked criterion]) --> G1{Testable and has a surface?}
    G1 -- no --> PO[product fixes it, G1]
    PO --> G1
    G1 -- yes --> T[qa writes one acceptance test]
    T --> R{Red for the right reason?}
    R -- no --> T
    R -- yes --> G7[/G7 operator approval, test frozen/]
    G7 --> PL[dev-planner plans thin slice]
    PL --> FE[framework-expert reviews plan]
    FE --> DEV[dev: one plan step at a time, unit red then green]
    DEV --> GR{Acceptance test green x3?}
    GR -- no --> DEV
    GR -- yes --> REG[Full suite, typecheck, lint, refactor]
    REG --> TICK[Tick AC, update board]
    TICK --> S
```

An `internal` criterion skips the acceptance test: its evidence is its step unit tests.

## Batched (`acceptance-tdd-batch`)

```mermaid
flowchart TD
    S([Story]) --> E{Eligible?<br/>max 3 open criteria<br/>no driver or harness change<br/>max 2 new DSL methods}
    E -- no --> ASK[Ask user: split or use acceptance-tdd]
    E -- yes --> A[A: qa writes one test per api or cli criterion]
    A --> W{Red for the right reason?}
    W -- no --> A
    W -- yes --> G7[/G7: operator approves all, or a subset/]
    G7 --> B[B: dev-planner writes one shared plan<br/>framework-expert reviews]
    B --> C1[C: guard command, then dev runs one plan step]
    C1 --> C2{Step green, regression set green, guard passes?}
    C2 -- no --> C1
    C2 -- more steps --> C1
    C2 -- criterion done --> C3[Acceptance test green x3, tick AC, run all projects]
    C3 --> M{More batches?}
    M -- yes --> H[Archive plan and notes, write handoff<br/>human seat: new session]
    H --> A
    M -- no --> D[D: full suite, typecheck, lint<br/>story in-qa, qa verifies]
    D --> DONE([done, or bugs reopen a criterion])
```

Rejected tests move out of the repo tree and return to `qa`; phases B and C cover approved criteria only. A criterion whose test goes green before its last step is an early green: it goes back to `qa`.

## Comparison

```mermaid
flowchart LR
    subgraph Single[acceptance-tdd: 3 approvals, 3 plans]
        direction LR
        c1[C1: test, G7, plan, code] --> c2[C2: test, G7, plan, code] --> c3[C3: test, G7, plan, code]
    end
    subgraph Batch[acceptance-tdd-batch: 1 approval, 1 plan]
        direction LR
        a[A: tests] --> g[G7 once] --> p[B: plan] --> cd[C: code] --> v[D: verify]
    end
```

## Gates

Every gate except G7 stops the run: the story is set `blocked` and the operator is asked. G7 is a pause for approval, not an error.

The codes are internal labels for the skill files. Anything shown to the operator uses the gate name, never the code.

| Gate | Name | Trigger |
|---|---|---|
| G0 | Missing tooling | No test runner or harness for the needed layer (a `ui` criterion hits it until `commands.ui` is set) |
| G1 | Unclear criterion | Criterion missing, vague, conflicting or without a `surface`, and `product` cannot settle it without the operator |
| G2 | Wrong-reason test | Acceptance test still fails for the wrong reason after two `qa` attempts |
| G3 | Flaky test | Acceptance test is flaky (inconsistent across repeated runs) |
| G4 | Plan out of scope | Plan leaves the story's scope, adds a dependency, has open questions, or fails `framework-expert` review after one revision |
| G5 | Still red | Acceptance test still red after all steps and one plan revision |
| G6 | Outside regression | Regression outside the current story |
| G7 | Test approval | Approval of the red acceptance tests by the operator seat holder, who then runs the `approve` command: the human from their own terminal, or the seat agent itself (a delegate's verdict is advice only). The seat hook blocks everyone else (roles: `.claude/atdd/roles.yaml`) |

Surfaces: `api` and `cli` get acceptance tests; `ui` needs a browser driver (G0 until `commands.ui` is set); `internal` gets unit tests only.

## Config and models

Everything project-specific is in `.claude/atdd/config.json`; the skills and agents read it at the start of a run. A command set to an empty string is a skipped step. Agent models are the `model:` line in each `.claude/agents/*.md` frontmatter (default `sonnet`, `dev` on `haiku`); edit that line to change one.
