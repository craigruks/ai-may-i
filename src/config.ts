/**
 * Where the rules come from:
 *
 *   ~/.config/may-i/config.json   (~ from the user database, never $HOME or
 *                                  $XDG_CONFIG_HOME: the agent sets both)
 *   .may-i.json in the cwd, or the nearest parent that has one
 *
 * The repo file can only tighten. The agent being gated can usually write to
 * the repo it works in, so a repo file that could `allow` would let it switch
 * the gate off for itself. Its `allow` is ignored with a warning; its `ask` and
 * `deny` add to the user's, and since the strictest tier wins (policy.ts), adding
 * can only tighten. Its timeout can only shorten.
 *
 * `asUser`, `opPath` and `describe` are user-only too: each one decides whose
 * identity a command runs with, or which program runs and what it is said to
 * reach, and the agent must not get to say either.
 */

import { dirname, join } from "node:path";
import { type Observer, parseObservers } from "./observers.js";
import { NO_RULES, type Rules } from "./policy.js";
import { DEFAULT_FILE_FLAGS, type ReadText } from "./references.js";

export interface Config {
  user: Rules;
  repo: Pick<Rules, "ask" | "deny">;
  timeoutSeconds: number;
  fileFlags: readonly string[];
  scanFiles: readonly string[];
  observers: readonly Observer[];
  /** References approved as the person (Touch ID) instead of with the prod token. */
  asUser: readonly string[];
  /** Absolute path of `op`, for the sign-out after a run as the person. */
  opPath: string | null;
  /** Program name -> [absolute path, ...describer args]. The path is also what runs. */
  describe: Readonly<Record<string, readonly string[]>>;
}

/** Long enough to read the request, short enough that a forgotten prompt does
 *  not hold a terminal all night. A timeout refuses. */
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const MAX_TIMEOUT_SECONDS = 600;
export const REPO_FILE = ".may-i.json";

export const DEFAULT_CONFIG: Config = {
  user: NO_RULES,
  repo: { ask: [], deny: [] },
  timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  fileFlags: DEFAULT_FILE_FLAGS,
  scanFiles: [],
  observers: [],
  asUser: [],
  opPath: null,
  describe: {},
};

/** Programs with a describer: the hook gates them like `op`. User config only. */
export const describedPrograms = (config: Config): string[] => Object.keys(config.describe).sort();

export function effectiveRules(config: Config): Rules {
  return {
    allow: config.user.allow,
    ask: [...config.user.ask, ...config.repo.ask],
    deny: [...config.user.deny, ...config.repo.deny],
  };
}

const LIST_KEYS = ["allow", "ask", "deny", "scanFiles", "fileFlags", "asUser"] as const;
type ListKey = (typeof LIST_KEYS)[number];
type FileConfig = Partial<Record<ListKey, string[]>> & {
  timeoutSeconds?: number;
  observers?: Observer[];
  opPath?: string;
  describe?: Record<string, string[]>;
};
const USER_ONLY = [
  "allow",
  "scanFiles",
  "fileFlags",
  "observers",
  "asUser",
  "opPath",
  "describe",
] as const;

const isListKey = (key: string): key is ListKey => LIST_KEYS.some((k) => k === key);
const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");
const isTimeout = (v: unknown): v is number =>
  Number.isInteger(v) && Number(v) >= 1 && Number(v) <= MAX_TIMEOUT_SECONDS;

const PROGRAM_NAME = /^[\w.+-]+$/;

/** `{ "mytool": ["/abs/mytool", "refs"] }`: keyed by program name, each value an
 *  absolute path (what runs and what describes) and the describer's own args. */
function parseDescribe(value: unknown): Record<string, string[]> | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "`describe` must map program names to commands";
  }
  const out: Record<string, string[]> = {};
  for (const [name, argv] of Object.entries(value)) {
    if (!PROGRAM_NAME.test(name))
      return `\`describe\` keys are program names, not paths: \`${name}\``;
    if (!isStringList(argv) || !argv[0]?.startsWith("/")) {
      return `\`describe.${name}\` must start with an absolute path`;
    }
    out[name] = argv;
  }
  return out;
}

/** Sets one field on `out`, or says why it cannot. An unknown key is a bad field,
 *  since a misspelt `deny` would otherwise vanish without a word. */
function setField(out: FileConfig, key: string, value: unknown): string | null {
  if (key === "opPath") {
    // By absolute path: the agent being gated sets PATH.
    if (typeof value !== "string" || !value.startsWith("/"))
      return "`opPath` must be an absolute path";
    out.opPath = value;
    return null;
  }
  if (key === "describe") {
    const describe = parseDescribe(value);
    if (typeof describe === "string") return describe;
    out.describe = describe;
    return null;
  }
  if (key === "timeoutSeconds") {
    if (!isTimeout(value)) return `\`timeoutSeconds\` must be 1 to ${MAX_TIMEOUT_SECONDS}`;
    out.timeoutSeconds = value;
    return null;
  }
  if (key === "observers") {
    const observers = parseObservers(value);
    if (typeof observers === "string") return observers;
    out.observers = observers;
    return null;
  }
  if (!isListKey(key)) return `unknown key \`${key}\``;
  if (!isStringList(value)) return `\`${key}\` must be a list of strings`;
  out[key] = value;
  return null;
}

/** All or nothing per file: one bad field rejects the whole file, because a
 *  half-applied policy is a policy nobody wrote. */
function parse(path: string, text: string): FileConfig | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return `${path}: not valid JSON (${err instanceof Error ? err.message : String(err)})`;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return `${path}: expected a JSON object`;
  }
  const out: FileConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    const bad = setField(out, key, value);
    if (bad) return `${path}: ${bad}`;
  }
  // A run as the person that could not end their session afterwards is not allowed.
  if (out.asUser?.length && !out.opPath) {
    return `${path}: \`asUser\` needs \`opPath\`, the absolute path of op, so may-i can sign out after`;
  }
  return out;
}

/** Dropping a broken user file leaves the default, which asks for everything.
 *  Dropping a broken repo file would loosen instead, since all it holds is asks
 *  and denies, so in its place it asks for everything. */
function load(
  path: string,
  text: string | null,
  warnings: string[],
  broken: FileConfig,
): FileConfig {
  if (text === null) return {};
  const parsed = parse(path, text);
  if (typeof parsed === "string") {
    warnings.push(`${parsed}; asking for everything until it is fixed`);
    return broken;
  }
  return parsed;
}

function findRepoFile(cwd: string, readText: ReadText): { path: string; text: string } | null {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const path = join(dir, REPO_FILE);
    const text = readText(path);
    if (text !== null) return { path, text };
    if (dirname(dir) === dir) return null;
  }
}

export interface LoadInput {
  /** The person's home from the user database (os.userInfo), not $HOME. */
  home: string;
  cwd: string;
  readText: ReadText;
}

/** Not $XDG_CONFIG_HOME: a config the agent could point at would be a gate it controls. */
export function userConfigPath(home: string): string {
  return join(home, ".config", "may-i", "config.json");
}

export function loadConfig(input: LoadInput): { config: Config; warnings: string[] } {
  const warnings: string[] = [];
  const userPath = userConfigPath(input.home);
  const user = load(userPath, input.readText(userPath), warnings, {});
  const found = findRepoFile(input.cwd, input.readText);
  const repo = found ? load(found.path, found.text, warnings, { ask: ["*"] }) : {};
  if (found) {
    for (const key of USER_ONLY) {
      if (repo[key]) warnings.push(`${found.path}: ignored \`${key}\`; set it in ${userPath}`);
    }
  }
  return { config: merge(user, repo), warnings };
}

function merge(user: FileConfig, repo: FileConfig): Config {
  return {
    user: { allow: user.allow ?? [], ask: user.ask ?? [], deny: user.deny ?? [] },
    repo: { ask: repo.ask ?? [], deny: repo.deny ?? [] },
    timeoutSeconds: Math.min(
      user.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
      repo.timeoutSeconds ?? MAX_TIMEOUT_SECONDS,
    ),
    fileFlags: [...new Set([...DEFAULT_FILE_FLAGS, ...(user.fileFlags ?? [])])],
    scanFiles: user.scanFiles ?? [],
    observers: user.observers ?? [],
    asUser: user.asUser ?? [],
    opPath: user.opPath ?? null,
    describe: user.describe ?? {},
  };
}
