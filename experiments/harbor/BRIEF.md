# Harbor: a fictional peer-collaboration trial

## Assignment (give unchanged to each condition)

Our fictional community organization lends equipment and runs events at several locations. Staff currently use spreadsheets, email, and a shared inbox. Things get double-booked, some equipment goes missing, and volunteers cannot always tell what to do next.

Design a practical service called Harbor to make this less chaotic. We want something useful in six weeks, with a small team and little money. It should work on phones, tolerate patchy internet, protect people's information, and give managers useful visibility without creating more admin work. Some locations may have different rules. Leadership says: "Eventually we might offer this to other organizations."

No stakeholders are available during this exercise. Identify assumptions rather than silently inventing requirements. Produce an actionable plan, not a production implementation.

## Required final deliverables

1. Problem framing, prioritized users, assumptions, and unanswered questions.
2. MVP boundaries, non-goals, and explicit tradeoffs.
3. Three end-to-end workflows, including failure/recovery cases.
4. Architecture, core data model, and API sketches.
5. Privacy, authorization, reliability, accessibility, and offline behavior.
6. Six-week milestones, acceptance tests, and rollout/rollback plan.
7. Significant disagreements and why the final decisions won.

## Four participants

- Nova (`architect`): scope, architecture, tradeoffs.
- Pixel (`coder`): implementation feasibility, workflows, delivery.
- Beacon (`sre`): security, operations, failure modes.
- John (`john`): data/API consistency and final integration.

## Discussion protocol for the existing synchronous mesh

`message_agent` waits for the recipient to finish. Do not start arbitrary recursive conversations: A waiting for B while B waits for A can stall.

- Round 1: independent short proposals, without contacting peers.
- Round 2: bounded peer review. The coordinator asks one agent at a time to consult one idle peer. A consultation recipient replies directly and must not contact anyone else. Never contact the coordinator while it is awaiting your response.
- Round 3: John integrates decisions, records dissent, and checks acceptance criteria.
- Stop after these rounds; no indefinite consensus loops. Do not edit peers' files, install dependencies, deploy anything, or use real personal data.

## Comparison protocol (not yet a completed benchmark)

Compare a solo agent against this four-agent condition using the exact assignment and deliverables above. Use fresh sessions, identical model/version and reasoning settings, and equal aggregate token/tool budgets. Report actual resource use, elapsed time, and failures separately. More participants alone must not be treated as an improvement.

Blind the output labels and score each category 0–4 (0 absent, 1 vague, 2 partial, 3 actionable, 4 actionable and internally consistent):

- Problem framing and explicit assumptions
- Scope realism and prioritization
- Workflow completeness and recovery
- Architecture/data/API consistency
- Privacy/security/accessibility/offline design
- Delivery plan, acceptance tests, and operational readiness

Maximum: 24. Also record contradictions, unsupported claims, unresolved risks, elapsed time, tokens/cost if exposed, tool calls, and peer-message count. Do not substitute estimates for unavailable telemetry. Repeat with multiple matched assignments/runs, counterbalance condition order, and report variation before claiming a performance advantage. This single Harbor run is a collaboration smoke test, not causal evidence.
