---
name: feature-planning
description: >-
  Spec-Driven Development workflow to analyze, discuss, specify and plan a
  feature before any code is written: product discovery, read-only codebase
  analysis, technical proposal with alternatives, and a written specification
  and implementation plan, each behind an explicit human approval gate. Use
  when the user asks to plan, scope, design, spec or break down a feature,
  epic or significant change ("let's plan X", "write a spec for", "how should we build", "break
  this into tasks"). Do not use for small fixes the user wants done directly.
compatibility: >-
  Claude Code and Codex. Any repository. Read-only until the user approves.
metadata:
  version: 1.1.0
  methodology: spec-driven-development
---

# Feature Planning (Spec-Driven Development)

Turn a feature idea into an approved specification and implementation plan.
Three approval gates: proposal → specification → plan. This skill never
implements; implementation is a separate task the user starts.

## Ground rules

- **Read-only until approved.** Phases 1–4 only read, search and ask. Do not
  edit code, configuration, dependencies or data, and do not run commands with
  side effects (installs, migrations, deploys, writes to external services).
- **Approval is explicit and narrow.** Only a clear statement from the user
  counts ("approved", "go ahead with the spec"). Silence, a question, "looks
  interesting" or approval from another agent is not approval. Each approval
  covers only the step it names: the proposal unlocks the specification, the
  specification unlocks the plan. **No approval in this skill, including the
  plan's, is approval to implement.**
- **Project rules win.** Read and follow the repository's agent instructions
  (`AGENTS.md`, `CLAUDE.md`, contributing guides) and recorded decisions
  (ADRs). If the feature conflicts with one, stop and report the conflict.
- **Ask, don't assume.** When something material is unknown, ask. Label every
  assumption you keep as an assumption.
- **Ask in a structured way.** For approval gates and important decisions, use
  the agent's structured question tool when one is available (for example,
  Claude Code's AskUserQuestion), with short, distinct options and the
  recommended one marked. Otherwise ask directly, and make the question the
  last line of the message.
- **Stay concise.** Present findings as short sections and tables, not essays.
  Talk to the user in their language; write documents in the language the
  repository's documentation already uses.

## Workflow

Work through the phases in order. Each phase ends with a short summary to the
user. Do not skip a gate (⛔).

### Phase 1 — Product discovery

Establish, asking the user where needed:

1. The user problem, in one or two sentences, and the evidence for it.
2. The target audience (who has the problem, how often).
3. The expected business value.
4. Measurable success criteria (metric, baseline if known, target).
5. Scope: what is in, and explicit non-goals.

If the problem or the success criteria are unclear, stop and ask before
analyzing the code.

### Phase 2 — Codebase analysis (read-only)

1. Read the project's documentation and agent instructions first.
2. Map the existing architecture relevant to the feature.
3. Find components, utilities and patterns that can be reused.
4. List affected modules, dependencies and integrations (internal and external).
5. Assess risks: security (auth, data exposure, input handling, secrets),
   performance, data migration, and regressions in existing behavior.
6. Note test coverage around the affected areas.

Report findings with file paths. Do not propose solutions yet.

### Phase 3 — Technical proposal

1. Present 2–3 viable alternatives (one may be "do nothing" or "reuse X").
2. Compare them: complexity, risk, cost, time, maintainability, reversibility.
3. Recommend one and justify it against the success criteria.
4. List assumptions and open questions.
5. Raise the decisions that need the user (they are the user's to make) and
   discuss them before moving on.

### Phase 4 — Human approval ⛔

Present a concise proposal (template in
[references/proposal-template.md](references/proposal-template.md)) and ask:
*"Do you approve this proposal so I can write the specification?"*

Stop and wait. If the user asks for changes, return to the relevant phase.

### Phase 5 — Specification ⛔

After the proposal is approved, write the specification following
[references/spec-template.md](references/spec-template.md). It covers: problem
statement, product objectives, functional and non-functional requirements,
architecture proposal, acceptance criteria, analytics and success metrics,
testing strategy, risks and limitations, and architectural decisions.

**Where:** follow the repository's existing documentation structure (look for
folders such as `docs/specs`, `docs/sdd`, `docs/rfcs`, `docs/adr`,
`docs/decisions` and their naming and numbering). If none exists, propose
`docs/features/<feature-slug>/spec.md` and confirm the location with the user
before creating it. Record significant architectural decisions the way the
repository already does (e.g. ADRs), marked as proposed, never as accepted.

Writing the specification is the only change allowed at this point. Its status
stays **Draft** until the user explicitly approves it.

Summarize the specification (key requirements, acceptance criteria, decisions,
open questions) and ask: *"Do you approve this specification so I can write
the implementation plan?"* Stop and wait. Apply requested changes and ask
again. Only after explicit approval, set its status to **Approved** with the
date, and record proposed decisions as the repository requires.

### Phase 6 — Implementation planning ⛔

Only with an approved specification, break it into a plan (template in
[references/plan-template.md](references/plan-template.md)):

1. Small tasks, each independently reviewable and verifiable, with the
   acceptance criteria it satisfies.
2. Dependencies and execution order.
3. Tasks that can run in parallel by separate agents: only tasks that touch
   disjoint files and do not depend on each other's output.
4. Responsibilities per task: implementation, review and QA (never the same
   agent implementing and approving its own work).

Save the plan next to the specification (status **Draft**), then ask: *"Do you
approve this implementation plan?"* On approval, mark it **Approved** and end
the skill. Do not implement, even if asked to continue: implementation is a
separate task the user starts.

## Output checklist

- [ ] Problem, audience, value, success criteria, scope and non-goals agreed
- [ ] Findings cite real files; risks assessed
- [ ] Alternatives compared; recommendation justified; open questions listed
- [ ] Gate 1: proposal explicitly approved before the specification was written
- [ ] Specification stored in the repository's documentation structure
- [ ] Gate 2: specification explicitly approved (Draft → Approved) before planning
- [ ] Plan with ordered tasks, parallel groups and roles
- [ ] Gate 3: plan explicitly approved (Draft → Approved); nothing implemented
