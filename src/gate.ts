/**
 * The gate: find what a command reaches, decide its tier, then run it or
 * refuse. It reports itself only through events; whatever records, checks or
 * shows a request is a subscriber, so none of that code lives here.
 *
 * Every dependency is passed in, so the whole path runs in tests with no Mac,
 * no vault and no child process.
 */

import { basename } from "node:path";
import { agentName } from "./agent.js";
import { type Config, effectiveRules } from "./config.js";
import {
  type Capture,
  describeCommand,
  describedInside,
  personEnv,
  signoutArgv,
} from "./describe.js";
import {
  ANSWER_RUNS,
  type Credentials,
  type Emitter,
  type EventBody,
  type GateEvent,
} from "./events.js";
import type { TokenSource } from "./keychain.js";
import { asUserReferences, decide } from "./policy.js";
import type { Prompt, PromptAnswer, Question } from "./prompt.js";
import { redactCommand, redactText } from "./redact.js";
import { type Found, findReferences, type ReadText } from "./references.js";
import { createTripwires, secretsIn, type Tripwires } from "./tripwires.js";

type Env = Readonly<Record<string, string | undefined>>;

/** sysexits.h EX_NOPERM: distinct from what a command usually returns, so a
 *  script can tell "refused" from "ran and failed". */
export const EXIT_REFUSED = 77;

export interface GateRequest {
  command: readonly string[];
  agent?: string | undefined;
  reason?: string | undefined;
  /** Shortens the config's timeout for this one request. */
  timeoutSeconds?: number | undefined;
}

export type { Capture } from "./describe.js";

export interface SpawnOptions {
  /** Stay alive through SIGINT, SIGTERM and SIGHUP until the command exits, so
   *  what must follow it (the sign-out after a run as the person) still runs. */
  shield: boolean;
}

/** Runs the command to completion and returns its exit code. */
export type Spawn = (argv: readonly string[], env: Env, options?: SpawnOptions) => number;

export interface Clock {
  now(): Date;
}

export interface GateDeps {
  config: Config;
  env: Env;
  cwd: string;
  readText: ReadText;
  prompt: Prompt;
  /** Where the prod token comes from. Read only after an Approve. */
  token: TokenSource;
  spawn: Spawn;
  /** Runs a describer, and `op signout` after a run as the person. Optional for
   *  library callers; a request that needs it refuses without it. */
  capture?: Capture | undefined;
  /** The person's home from the user database, for a run as them ($HOME is the agent's). */
  home?: string | undefined;
  events: Emitter;
  clock: Clock;
  newId: () => string;
}

export interface GateResult {
  ran: boolean;
  /** The command's own exit code when it ran; EXIT_REFUSED when it did not. */
  code: number;
}

/** A prompt that throws has not answered, and only an answer can approve. */
function askSafely(prompt: Prompt, question: Question): PromptAnswer {
  try {
    return prompt.ask(question);
  } catch (err) {
    return {
      answer: "error",
      via: "prompt",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

class Tripped extends Error {}

/** One request's view of the event stream: stamps each event, holds it to the
 *  tripwires before any subscriber sees it, and counts subscribers that fail. */
function stream(deps: GateDeps, wires: Tripwires) {
  const id = deps.newId();
  let missed = 0;
  const deliver = (body: EventBody) => {
    const event: GateEvent = { ...body, id, at: deps.clock.now().toISOString() };
    const trip = wires.check(event);
    if (trip) throw new Tripped(trip);
    missed += deps.events.emit(event).length;
  };
  const refuse = (why: string): GateResult => {
    deliver({ type: "refused", why });
    return { ran: false, code: EXIT_REFUSED };
  };
  return { id, emit: deliver, refuse, missed: () => missed, secret: wires.secret };
}

/** Inline, a tripwire aborts the request where it stands. What was about to
 *  happen does not: an event that tripped is never delivered, and a spawn that
 *  tripped never starts. */
export function gate(request: GateRequest, deps: GateDeps): GateResult {
  const wires = createTripwires();
  for (const s of secretsIn(deps.env)) wires.secret(s);
  const s = stream(deps, wires);
  try {
    return run(request, deps, s);
  } catch (err) {
    if (!(err instanceof Tripped)) throw err;
    return s.refuse(`tripwire: ${err.message}`);
  }
}

/** A step that refuses throws this; `run` turns it into the one `refused` event. */
class Refusal extends Error {}

type Stream = ReturnType<typeof stream>;
type Who = { agent: string; command: string; reason: string | null; cwd: string };

function run(request: GateRequest, deps: GateDeps, s: Stream): GateResult {
  try {
    return steps(request, deps, s);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    return s.refuse(err.message);
  }
}

function steps(request: GateRequest, deps: GateDeps, s: Stream): GateResult {
  const program = request.command[0];
  if (program === undefined) throw new TypeError("gate: the command is empty");
  const who: Who = {
    agent: agentName(request.agent, deps.env),
    command: redactCommand(request.command),
    reason: request.reason ? redactText(request.reason) : null,
    cwd: deps.cwd,
  };
  s.emit({ type: "requested", ...who });
  const { command, found, describedBy } = reach(request.command, deps, s);
  const options = { asUser: deps.config.asUser, describedBy };
  const decision = decide(found, effectiveRules(deps.config), options);
  const userTier = decide(found, deps.config.user, options).tier;
  s.emit({ type: "tier-decided", ...decision, userTier });

  if (decision.tier === "deny") throw new Refusal(`deny tier: ${decision.why}`);
  const asUser = runsAsUser(found.references, deps);
  // The allow tier runs with exactly what its caller has: a staging token, at most.
  const granted =
    decision.tier === "ask"
      ? approve(request, deps, s, { ...who, ...found }, asUser)
      : { env: deps.env, credentials: "caller" as const };

  s.emit({ type: "allowed", credentials: granted.credentials });
  // A subscriber that could not see the request is a record that does not exist.
  if (s.missed() > 0) throw new Refusal(`${s.missed()} event subscriber(s) failed before the run`);
  return execute(command, granted, deps, s);
}

/** What the command reaches: its describer's references (if it has one) and those
 *  in its arguments, files and environment. A described program runs from its
 *  configured path, never from the agent's PATH. */
function reach(argv: readonly string[], deps: GateDeps, s: Stream) {
  const { config, capture } = deps;
  const name = basename(argv[0] ?? "");
  if (Object.hasOwn(config.describe, name) && capture === undefined) {
    throw new Refusal(`describing ${name} needs a capture`);
  }
  const inside = describedInside(argv, config.describe);
  if (inside !== null && !Object.hasOwn(config.describe, name)) {
    throw new Refusal(`${inside} runs only on its own behind may-i, not inside another command`);
  }
  const env = (program: string) => personEnv(deps.env, { ...personOf(deps), program });
  const described = capture ? describeCommand(argv, config.describe, capture, env) : null;
  if (described && !described.ok) throw new Refusal(described.why);
  if (described) {
    s.emit({ type: "described", program: described.program, references: described.references });
  }
  const scanned = findReferences(argv, {
    cwd: deps.cwd,
    env: deps.env,
    readText: deps.readText,
    fileFlags: config.fileFlags,
    scanFiles: config.scanFiles,
  });
  const extra = described ? described.references : [];
  const found = { ...scanned, references: [...new Set([...scanned.references, ...extra])].sort() };
  s.emit({ type: "references-found", ...found });
  return {
    command: described ? described.command : argv,
    found,
    describedBy: described ? described.name : null,
  };
}

/** One identity per run: the person's session for some references and the prod
 *  token for others would hand that token to a command run as them. */
function runsAsUser(refs: readonly string[], deps: GateDeps): boolean {
  const { config } = deps;
  const mine = asUserReferences(refs, config.asUser);
  if (mine.length === 0) return false;
  const others = refs.filter((r) => !mine.includes(r));
  if (others.length > 0) {
    throw new Refusal(
      `mixes references approved as you (${mine.join(", ")}) with others (${others.join(", ")})`,
    );
  }
  if (config.opPath === null) throw new Refusal("asUser needs opPath to sign out after");
  if (deps.capture === undefined)
    throw new Refusal("a run as you needs a capture to sign out after");
  return true;
}

const personOf = (deps: GateDeps) => ({ opPath: deps.config.opPath, home: deps.home });

interface Granted {
  env: Env;
  credentials: Credentials;
}

/** Asks; on Approve, the environment the command gets: the person's own (no
 *  token, so Touch ID) or the prod token. */
function approve(
  request: GateRequest,
  deps: GateDeps,
  s: Stream,
  asked: Who & Found,
  asUser: boolean,
): Granted {
  // Shorter only: the agent writes the request, and the config is the person's.
  const timeoutSeconds = Math.min(request.timeoutSeconds ?? Infinity, deps.config.timeoutSeconds);
  // The prod-token question is unchanged; only a run as the person says so.
  const question: Question = {
    ...asked,
    id: s.id,
    timeoutSeconds,
    ...(asUser ? { runsAs: "you" as const } : {}),
  };
  if (deps.prompt.unavailable !== null) throw new Refusal(`cannot ask: ${deps.prompt.unavailable}`);
  s.emit({ type: "asked", timeoutSeconds });
  const answer = askSafely(deps.prompt, question);
  s.emit({ type: "answered", ...answer });
  if (!ANSWER_RUNS[answer.answer]) throw new Refusal(`not approved: ${answer.answer}`);
  // No token at all: 1Password asks the person, with Touch ID, for this run.
  if (asUser) {
    const program = Object.hasOwn(deps.config.describe, basename(request.command[0] ?? ""))
      ? basename(request.command[0] ?? "")
      : undefined;
    return { env: personEnv(deps.env, { ...personOf(deps), program }), credentials: "user" };
  }
  const read = deps.token.read();
  if (!read.ok) throw new Refusal(`approved, but ${read.why}`);
  // From here every event is checked for it, so it can only ever reach the child.
  s.secret(read.token);
  return { env: { ...deps.env, OP_SERVICE_ACCOUNT_TOKEN: read.token }, credentials: "keychain" };
}

/** Runs the command; after a run as the person, whatever the command did, their
 *  session ends with it. */
function execute(command: readonly string[], granted: Granted, deps: GateDeps, s: Stream) {
  const asPerson = granted.credentials === "user";
  s.emit({ type: "spawned", program: basename(command[0] ?? "") });
  // Tells the command it was gated, and which receipt is its own. Set last, so
  // a caller cannot choose it. A convention, not a proof: anything can set it.
  const env = { ...granted.env, MAY_I_REQUEST: s.id };
  const code = deps.spawn(command, env, { shield: asPerson });
  const { opPath } = deps.config;
  if (asPerson && opPath !== null && deps.capture) {
    // The sign-out gets no program's settings: only what op itself needs.
    const out = deps.capture(signoutArgv(opPath), personEnv(deps.env, personOf(deps)));
    const ok = out.code === 0;
    const how = out.code === null ? "was killed" : `exited ${out.code}`;
    s.emit({ type: "signed-out", ok, detail: ok ? null : `op signout ${how}` });
  }
  s.emit({ type: "exited", code });
  return { ran: true, code };
}
