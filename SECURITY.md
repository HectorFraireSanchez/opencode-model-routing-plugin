# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub Security Advisories](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/security/advisories/new).

Do not put API keys, OAuth tokens, prompts, private session logs, or personal
configuration in a public issue.

## Security model

The plugin is a local OpenCode plugin. It runs inside the OpenCode server with
the permissions of your user account. It:

- leaves the provider and model catalog intact and checks the curated list at
  session routing and dispatch;
- checks exact HTTPS and supported WebSocket endpoint paths. Direct OpenAI
  requests require the pinned ChatGPT OAuth connection and bearer token.
  OpenCode and OpenCode Go use OpenCode's native connection and transport.
  Direct Google requests require the configured active Gemini API-key connection,
  a future billing-disabled attestation, an explicit model allowlist, and the
  exact Interactions endpoint;
- does not gate routing by project privacy or scan session content. A model
  switch can disclose the working transcript to another eligible provider;
- keeps prompts, file contents, credential values, and free-form checkpoint
  justifications out of `routing.jsonl` (the audit log records metadata such as
  model, reasoning variant, task, session ID, status, tokens, reported cost,
  allowance, cache ratios, budget windows, and decision categories);
- reads provider response metadata in memory only to account for documented
  usage fields (OpenCode Go `opencode.allowance` / `billing_source` and
  provider rate-limit headers) and never logs response bodies;
- does not remove OpenCode's other permissions or sandbox other plugins, shell
  commands, or network traffic.

Connection IDs in `opencode.json` are identifiers, not secret keys, but your
real configuration may still be sensitive. This repository contains a template
with placeholders only. Do not commit your real `opencode.json`, credentials, or
audit log.
