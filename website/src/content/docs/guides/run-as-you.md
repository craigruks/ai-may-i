---
title: "Run as you: Touch ID instead of a token"
description: Approve some vaults with your own Touch ID, never a service-account token, and let a program like mytool say which references it will reach.
sidebar:
  label: Run as you
---

<!-- VOICE: why some vaults should open with your own Touch ID, never a token. -->

Some vaults should open with your own Touch ID, never with a token. `asUser` marks them:

```json
{
  "asUser": ["op://Personal/*"],
  "opPath": "/opt/homebrew/bin/op",
  "describe": { "mytool": ["/Users/me/.local/bin/mytool", "refs"] }
}
```

All three keys are optional and user-only: a repo's `.may-i.json` cannot set them.

## What Approve does

A command that reaches an `asUser` reference always asks, even when an `allow` rule
covers it. The dialog says Approve runs it as you. On Approve it runs with no token, so
`op` acts as you and 1Password asks for Touch ID.

It runs inside your session, so it gets an allowlisted environment, never the agent's:

- `PATH` is `opPath`'s directory, then `/usr/bin:/bin:/usr/sbin:/sbin`.
- `HOME` is your home as the system records it.
- Only `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, `COLORTERM`,
  `NO_COLOR`, `OP_ACCOUNT` and a described program's own variables (`MYTOOL_*` for
  `mytool`) pass through.

When it exits, however it exits, may-i runs `op signout --all` from `opPath`, with INT,
TERM and HUP ignored, so your session ends with it. The receipt records the sign-out,
and `may-i verify` flags a run as you that never signed out.

A command that reaches `asUser` references and others together is refused: one run,
one identity.

Your Touch ID session opens every vault you can open, not just the `asUser` ones. The
patterns decide which dialog you see; what you approve is the command.

## Describers

A program like `mytool sync docs` reaches 1Password without spelling out a
reference. `describe` names one: before asking, may-i runs
`/Users/me/.local/bin/mytool refs sync docs`, without a token, and lists each
`op://` reference it prints, one per line.

- A describer that fails, or prints anything else, refuses.
- One that prints nothing says the command reaches nothing, so it runs at once.
- The described program always runs from that configured path, never from the agent's
  `PATH`.
- It runs only on its own. Named inside another command (`env mytool …`,
  `bash -c '… mytool …'`) it would skip its describer, so may-i refuses that, and the
  [hook](/ai-may-i/claude-code-hook/) asks for it by itself.

## Limits

- A SIGKILL to may-i skips the sign-out. 1Password's own idle lock ends the session.
- `op` is a Go program. If it turns SIGINT back on for itself, a Ctrl-C landing in the
  second the sign-out takes could still cut it short.
