/**
 * Describers and running as the person.
 *
 * A describer is the person's own program, configured by absolute path, that
 * says which `op://` references a command will reach when the command line
 * does not spell them out (`mytool sync docs`). The same path is what
 * then runs, so an agent cannot put a different program behind the name.
 *
 * A run as the person carries no token at all, so 1Password asks for their
 * Touch ID, and ends with `op signout --all`, so the session goes with it.
 */

import { basename, dirname } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/** Runs a helper to completion; `code` is null when it was killed. */
export type Capture = (
  argv: readonly string[],
  env: Env,
) => { code: number | null; stdout: string };

/** Each of these makes `op` act as something other than the person. */
export const IDENTITY_VARS = ["OP_SERVICE_ACCOUNT_TOKEN", "OP_CONNECT_HOST", "OP_CONNECT_TOKEN"];

/** Passed through to a run as the person; everything else the agent set is dropped. */
const PASS_THROUGH = [
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "OP_ACCOUNT",
];
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** `mytool` -> `MYTOOL_`: a described program's own settings pass through. */
const ownPrefix = (program: string) => `${program.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_`;

export interface PersonEnvOptions {
  opPath: string | null;
  /** The person's home from the user database; the agent sets $HOME. */
  home: string | undefined;
  /** A described program's name, whose own variables pass through. */
  program?: string | undefined;
}

/**
 * An allowlist, not a denylist: a run as the person happens inside their Touch
 * ID session, so a PATH shim for `op`, an injected library (DYLD_*), a shell
 * startup file (BASH_ENV) or a redirected op config (OP_CONFIG_DIR) from the
 * agent must not come along. PATH is op's own directory, then the system's.
 */
export function personEnv(env: Env, options: PersonEnvOptions): Env {
  const out: Record<string, string | undefined> = {};
  for (const k of PASS_THROUGH) if (env[k] !== undefined) out[k] = env[k];
  if (options.program) {
    const prefix = ownPrefix(options.program);
    for (const [k, v] of Object.entries(env)) if (k.startsWith(prefix)) out[k] = v;
  }
  for (const k of IDENTITY_VARS) delete out[k];
  out.HOME = options.home ?? env.HOME;
  out.PATH = options.opPath ? `${dirname(options.opPath)}:${SYSTEM_PATH}` : SYSTEM_PATH;
  return out;
}

/** Only what op itself needs, and no OP_ACCOUNT: op refuses `signout --all`
 *  next to an account, and the variable counts as one. */
export function signoutEnv(env: Env, options: PersonEnvOptions): Env {
  const { OP_ACCOUNT: _, ...rest } = personEnv(env, { ...options, program: undefined });
  return rest;
}

/** A described program named anywhere but first (`env mytool`, `bash -c '… mytool'`)
 *  would skip its describer and run from the agent's PATH. Splitting on shell
 *  punctuation is crude and errs strict: a false match refuses. */
export function describedInside(
  command: readonly string[],
  describers: Readonly<Record<string, readonly string[]>>,
): string | null {
  const names = Object.keys(describers);
  if (names.length === 0) return null;
  const words = command.slice(1).flatMap((a) => a.split(/[\s;&|()<>'"`$=]+/));
  return words.map((w) => basename(w)).find((w) => names.includes(w)) ?? null;
}

/** Through /bin/sh with INT, TERM and HUP ignored: ignored stays ignored across
 *  exec, so a Ctrl-C at the terminal cannot kill the sign-out half way. op's
 *  path goes in as $0, so nothing is quoted into the script. */
export const SIGNOUT_SCRIPT = `trap '' INT TERM HUP; exec "$0" signout --all`;
export const signoutArgv = (opPath: string): string[] => ["/bin/sh", "-c", SIGNOUT_SCRIPT, opPath];

/** One whole reference per line, the same characters references.ts accepts. */
const LINE = /^op:\/\/[^\s'"`<>|;&()$\\]+$/;

export type Described =
  | { ok: true; name: string; program: string; command: string[]; references: string[] }
  | { ok: false; why: string };

/** null when the program has no describer. */
export function describeCommand(
  command: readonly string[],
  describers: Readonly<Record<string, readonly string[]>>,
  capture: Capture,
  env: (program: string) => Env,
): Described | null {
  const [program, ...args] = command;
  const name = basename(program ?? "");
  const describer = Object.hasOwn(describers, name) ? describers[name] : undefined;
  const path = describer?.[0];
  if (describer === undefined || path === undefined) return null;
  // Without a token, in the environment the program itself would get as the person.
  const res = capture([...describer, ...args], env(name));
  if (res.code !== 0) {
    const how = res.code === null ? "was killed" : `exit ${res.code}`;
    return { ok: false, why: `the describer for ${name} failed: ${how}` };
  }
  const lines = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.every((l) => LINE.test(l))) {
    return {
      ok: false,
      why: `the describer for ${name} printed a line that is not an op:// reference`,
    };
  }
  return {
    ok: true,
    name,
    program: path,
    command: [path, ...args],
    references: [...new Set(lines)].sort(),
  };
}
