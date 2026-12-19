# Adaptive routing workflow

- Use the relevant engineering skills. When the work moves to a different phase, call `routing_checkpoint` with `outcome: "reassess"`, the new phase, a reason category, and a short justification. Examples: `plan` for design, `engineering` for implementation, `debug` for a failing check, `review` for independent review, and `verify` for final checks. This works with custom skills and when one skill spans several phases.
- Use `failed` for an actual failure and make at most one targeted repair before reporting a second failure. Use `blocked` or `review-unresolved` when the evidence justifies escalation. Use `passed` only after final verification. Report the blocker when no eligible model remains.
- Work directly on bounded tasks. Use native subagents or independent review where useful, with clear acceptance criteria, decisions, file scope, and verification requirements. Never pass credentials or unrelated history to a child.
- A provider change can send the working transcript, including instructions, attachments, and prior tool results, to a different provider. Follow the project's data-handling requirements and keep credentials out of tool inputs and checkpoint justifications.
- Keep requirements, decisions, file scope, and verification evidence in handoffs and final reports.
