# Adaptive routing workflow

- Call `routing_checkpoint` at a meaningful boundary. Use `reassess` with a phase, reason category, and short justification when scope, risk, or modality changes. Use `failed` for an actual failure, with at most one targeted repair at that tier. Use `blocked` or `review-unresolved` when the evidence justifies escalation, and use `passed` only after final verification. Report the blocker when no eligible model remains.
- Work directly on bounded tasks. Use native subagents or independent review where useful, with clear acceptance criteria, decisions, file scope, and verification requirements. Never pass credentials or unrelated history to a child.
- Only the user may approve non-confidential project routing. An approved session discloses its entire context to the provider: instructions, history, attachments, files, tool output, and delegated context. Keep secrets, personal data, and confidential material out. Start a fresh restricted session if sensitivity changes, and use only a vetted handoff to begin an approved session.
- Keep requirements, decisions, file scope, and verification evidence in handoffs and final reports.
