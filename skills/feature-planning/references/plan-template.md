# Implementation plan: <feature name>

- Specification: <path>
- Specification status: Approved — <YYYY-MM-DD>
- Status: Draft  <!-- becomes "Approved — <YYYY-MM-DD>" only after explicit approval -->

## Tasks
| ID | Task | Satisfies | Files / modules | Depends on | Parallel group | Implementer | Reviewer | QA |
|---|---|---|---|---|---|---|---|---|
| T1 | | FR-1, AC-1 | | — | A | agent | human / agent | agent |

Each task is small enough to review in one sitting and has a verifiable done
condition (tests passing, acceptance criterion demonstrated).

## Execution order
1. <group A (parallel): T1, T2>
2. <T3 (needs T1)>

## Parallelization rules
- Tasks in the same group touch disjoint files and share no outputs.
- Shared contracts (types, schemas, APIs) are defined in an earlier task.

## Review and QA
- Review: <who checks each task and against what>
- QA: <acceptance criteria to verify, environments, regression checks>

## Rollback
<How to revert if a task or the release fails.>

## Approval
- Approved by: <name> · <YYYY-MM-DD>  <!-- fill only after explicit approval (gate 3) -->
- Approval of this plan is not approval to implement: implementation is a separate task.
