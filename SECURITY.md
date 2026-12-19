# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub Security Advisories](https://github.com/HectorFraireSanchez/opencode-model-routing-plugin/security/advisories/new).

Do not put API keys, OAuth tokens, prompts, private session logs, or personal
configuration in a public issue.

## Security model

The plugin is a local OpenCode plugin. It runs inside the OpenCode server with
the permissions of your user account. It:

- permits only its allowlisted providers and models and the exact approved
  HTTPS endpoint paths;
- requires ChatGPT requests to use the pinned OAuth connection and bearer token,
  and Gemini requests to use the pinned API key;
- keeps prompts, credential values, and free-form checkpoint justifications out
  of `routing.jsonl` (the audit log records metadata such as model, task,
  session ID, status, tokens, and reported cost);
- does not remove OpenCode's other permissions or sandbox other plugins, shell
  commands, or network traffic.

Connection IDs in `opencode.json` are identifiers, not secret keys, but your
real configuration may still be sensitive. This repository contains a template
with placeholders only. Do not commit your real `opencode.json`, credentials, or
audit log.
