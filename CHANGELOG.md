# Changelog

Every change a user can see. Versions follow [SemVer](https://semver.org). Before 1.0, a
minor version can change behaviour.

## [Unreleased]

### Added

- `asUser` and `opPath`: references approved as you. The command runs with no
  service-account or Connect token, so 1Password asks for your Touch ID, and may-i runs
  `op signout --all` after it exits. An `asUser` reference always asks. A command that
  mixes `asUser` references with others is refused.
- `describe`: a program that names the references a command will reach, run before
  the prompt, without a token. The described program runs from its configured path,
  and `may-i-hook` gates it like `op`.
- A run as you, its describer and its sign-out get an allowlisted environment, so a
  PATH shim, `DYLD_*` or `OP_CONFIG_DIR` from the agent never reaches your session.
  A described program named inside another command is refused.
- Events `described` and `signed-out`, credentials `user`, and a tripwire: a run as you
  never ends without signing out. `may-i log` says "approved as you".
- `MAY_I_REQUEST`: every command may-i runs gets the request's id, so a tool can tell
  it was gated and its logs can name the receipt.
- `examples/check-env-files.ts`: holds each recipe's env file to the secrets its script
  reads, so an approval lists only the fields that command uses. Runs in pre-commit and CI.
  The examples now give each recipe a file of its own.

### Changed

- The README is shorter. The option, command and exit-code tables moved to the docs site's
  command-line page, and configuration, task runners, the hook and receipts link to theirs.
- `XDG_CONFIG_HOME` and `XDG_STATE_HOME` no longer move the config or the receipts.
  `userConfigPath` and `receiptsPath` take only the home, and `LoadInput` has no `env`.
- `Spawn` takes an optional third argument, `{ shield }`. `GateDeps` takes optional
  `capture` and `home`, and `CliDeps` an optional `capture`. A request that
  needs `capture` and has none refuses. `Credentials` and `EventBody` gain members.

### Security

- The config and the receipts are found under your home as the system records it
  (`id -P` on macOS, `getent passwd` on Linux), never from an environment variable.
  The agent being gated sets `$HOME`, `$XDG_CONFIG_HOME` and `$XDG_STATE_HOME`, so
  before this it could load a config of its own, `allow: ["*"]` included, or move its
  receipts. Bun's `os.userInfo()` reads `$HOME`, so may-i asks the system directly. If
  the lookup fails, may-i refuses.

## 0.1.0 (2026-11-09)

### Added

- `may-i -- <command>`. Each `op://` reference the command can reach gets a tier, `allow`,
  `ask` or `deny`, and the strictest wins. may-i finds references in the arguments, in
  files given to `--env-file` and `--path`, in `scanFiles`, and in the inherited
  environment.
- The prompt: a notification first when `alerter` is installed, then a dialog with Deny
  and Approve and no default button. A timeout, a closed notification or an error refuses.
- The prod token: read from the Keychain item `ai-may-i` / `op-service-account` after an
  Approve, and given only to the approved command, as `OP_SERVICE_ACCOUNT_TOKEN`.
- Config in `~/.config/may-i/config.json`, and a repo's `.may-i.json` that can only tighten.
- Tripwires on the event stream: no spawn without `allowed`, no ask-tier spawn without an
  Approve, no secret value in an event, no tier looser than the user's own config.
- One JSONL receipt per request in `~/.local/state/may-i/receipts.jsonl`, and a one-line
  copy in the macOS system log.
- `may-i log`, `may-i verify` and `may-i doctor`.
- `may-i-hook`, a Claude Code `PreToolUse` hook that blocks `op` and `varlock` calls
  without may-i in front, or rewrites them with `--wrap`.
- Observers: your own commands, run on the events you choose, with no say in the outcome.
- A library API: `gate`, `findReferences`, `loadConfig`, `verify` and the event types.
- Single-file binaries built by Bun, and ESM with types for Node 22.
- `spec/`: the behaviour as JSON vectors that every implementation must pass.
- `just mac-check`: the manual checklist, walked by hand on a Mac.

### Known limits

- The prod token is read with `/usr/bin/security`, so any process that runs as you can
  read the same Keychain item. v0.2 reads it in-process from a signed binary.
- The prompt is macOS only. Elsewhere every ask-tier command is refused.
- The hook cannot see `op` behind a variable, inside a script file or on a shell's stdin.
