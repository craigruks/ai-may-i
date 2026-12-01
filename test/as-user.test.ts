// Run-as-you and describers, driven by spec/as-user.json: every ending as its exact
// event sequence, what ran and from where, what environment it got, and that a run
// approved as the person always signs out of 1Password after.
import { describe, expect, it } from "bun:test";
import spec from "../spec/as-user.json" with { type: "json" };
import { describedPrograms, loadConfig, userConfigPath } from "../src/config.js";
import { AS_YOU_TITLE, dialogScript, TITLE } from "../src/dialog.js";
import type { EventBody, GateEvent } from "../src/events.js";
import { type Capture, gate } from "../src/gate.js";
import { hookResponse } from "../src/hook.js";
import { formatLog } from "../src/log.js";
import { notificationArgs } from "../src/notify.js";
import { type Question, renderQuestion } from "../src/prompt.js";
import { type Receipt, receiptFrom } from "../src/receipts.js";
import { scan } from "../src/tripwires.js";
import { fakeKeychain, fakePrompt, harness, STAGING_ENV } from "./support/harness.js";

const HOME = "/Users/me";
const IDENTITY_VARS = ["OP_SERVICE_ACCOUNT_TOKEN", "OP_CONNECT_HOST", "OP_CONNECT_TOKEN"];
const CALLER_ENV = {
  ...STAGING_ENV,
  OP_CONNECT_HOST: "http://connect.local",
  OP_CONNECT_TOKEN: "connect-token-kept-by-the-caller",
  OP_ACCOUNT: "my.1password.com",
};

function configFrom(user: unknown, repo?: unknown) {
  const userPath = userConfigPath(HOME);
  return loadConfig({
    home: HOME,
    cwd: "/work/repo",
    readText: (p) =>
      p === userPath
        ? JSON.stringify(user)
        : p === "/work/repo/.may-i.json" && repo
          ? JSON.stringify(repo)
          : null,
  });
}

function trace(events: readonly GateEvent[]): string[] {
  return events.map((e) => {
    if (e.type === "tier-decided") return `tier-decided:${e.tier}`;
    if (e.type === "answered") return `answered:${e.answer}`;
    if (e.type === "allowed") return `allowed:${e.credentials}`;
    if (e.type === "signed-out") return `signed-out:${e.ok ? "ok" : "failed"}`;
    return e.type;
  });
}

interface Ending {
  name: string;
  command: string[];
  describer?: { code: number; stdout: string };
  prompt: "approve" | "deny";
  signout?: "ok" | "fails";
  sequence: string[];
  ran: boolean;
  spawnedArgv?: string[];
  describedArgv?: string[];
  references?: string[];
  keychainReads: number;
  signouts: number;
  why?: string;
}

describe("spec/as-user.json endings", () => {
  const { config, warnings } = configFrom(spec.config);

  it("loads the spec's config without a warning", () => {
    expect(warnings).toEqual([]);
  });

  it.each(spec.endings as Ending[])("$name", (ending) => {
    const { calls, capture } = fakeCapture(ending);
    const token = fakeKeychain();
    const prompt = fakePrompt({ answer: ending.prompt, via: "dialog", detail: null });
    const h = harness({ config, env: CALLER_ENV, capture, token, prompt, code: 5 });

    const result = gate({ command: ending.command }, h.deps);

    expect(trace(h.events)).toEqual(ending.sequence);
    expect(result.ran).toBe(ending.ran);
    expect(token.reads).toBe(ending.keychainReads);
    checkSignouts(calls, ending.signouts);
    checkOptional(ending, result.code, h, calls);
    checkEnvironments(h, calls);
  });
});

type Call = { argv: readonly string[]; env: Record<string, string | undefined> };

function fakeCapture(ending: Ending): { calls: Call[]; capture: Capture } {
  const calls: Call[] = [];
  const capture: Capture = (argv, env) => {
    calls.push({ argv, env: { ...env } });
    if (argv[0] === spec.signout[0])
      return { code: ending.signout === "fails" ? 1 : 0, stdout: "" };
    if (!ending.describer) throw new Error(`no describer configured for ${argv.join(" ")}`);
    return ending.describer;
  };
  return { calls, capture };
}

function checkSignouts(calls: readonly Call[], expected: number) {
  const signouts = calls.filter((c) => c.argv[0] === spec.signout[0]);
  expect(signouts.length).toBe(expected);
  for (const s of signouts) expect(s.argv).toEqual(spec.signout);
}

function checkOptional(ending: Ending, code: number, h: ReturnType<typeof harness>, calls: Call[]) {
  if (ending.ran) expect(code).toBe(5);
  if (ending.why) expect(h.events.at(-1)).toMatchObject({ type: "refused", why: ending.why });
  if (ending.spawnedArgv) expect(h.spawned[0]?.argv).toEqual(ending.spawnedArgv);
  if (ending.describedArgv) expect(calls[0]?.argv).toEqual(ending.describedArgv);
  if (ending.references) {
    const found = h.events.find((e) => e.type === "references-found");
    expect(found).toMatchObject({ references: ending.references });
  }
}

/** As you: no token may stand in for you. As the caller: exactly the caller's
 *  environment. A describer and a sign-out never hold a token either. */
function checkEnvironments(h: ReturnType<typeof harness>, calls: readonly Call[]) {
  const asUser = h.events.some((e) => e.type === "allowed" && e.credentials === "user");
  for (const run of h.spawned) {
    if (!asUser) {
      expect(run.env).toEqual({ ...CALLER_ENV, MAY_I_REQUEST: "r1" });
      continue;
    }
    for (const k of IDENTITY_VARS) expect(run.env[k]).toBeUndefined();
    expect(run.env.OP_ACCOUNT).toBe("my.1password.com");
    expect(run.shield).toBe(true);
  }
  for (const c of calls) for (const k of IDENTITY_VARS) expect(c.env[k]).toBeUndefined();
}

describe("spec/as-user.json config", () => {
  it.each(spec.configErrors)("rejects $name", ({ file, error }) => {
    const { config, warnings } = configFrom(file);
    expect(warnings.join("\n")).toContain(error);
    expect(config.asUser).toEqual([]);
    expect(config.describe).toEqual({});
  });

  it("ignores asUser, opPath and describe in a repo file, with a warning each", () => {
    const { config, warnings } = configFrom({}, spec.config);
    expect(config.asUser).toEqual([]);
    expect(config.opPath).toBeNull();
    expect(config.describe).toEqual({});
    for (const key of ["asUser", "opPath", "describe"]) {
      expect(warnings.some((w) => w.includes(`ignored \`${key}\``))).toBe(true);
    }
  });
});

describe("the question for a run as you", () => {
  it("says Approve runs it as you, with Touch ID, and signs out; never the prod token", () => {
    const text = renderQuestion({
      id: "r1",
      agent: "claude-code:abc",
      command: "mytool sync docs",
      reason: null,
      references: ["op://Personal/mytool-docs/password"],
      unreadable: [],
      cwd: "/work/repo",
      timeoutSeconds: 60,
      runsAs: "you",
    });
    expect(text).toContain("Approve runs this one command as you");
    expect(text).toContain("Touch ID");
    expect(text).toContain("signs out");
    expect(text).not.toContain("production token");
  });
});

const AS_YOU: Question = {
  id: "r1",
  agent: "claude-code:abc",
  command: "mytool sync docs",
  reason: null,
  references: ["op://Personal/mytool-docs/password"],
  unreadable: [],
  cwd: "/work/repo",
  timeoutSeconds: 60,
  runsAs: "you",
};

describe("titles for a run as you", () => {
  it("names 1Password access as you in the dialog and the notification, not production", () => {
    expect(dialogScript(AS_YOU)).toContain(`with title "${AS_YOU_TITLE}"`);
    expect(notificationArgs(AS_YOU)).toContain(AS_YOU_TITLE);
    const { runsAs: _, ...prod } = AS_YOU;
    expect(dialogScript(prod)).toContain(`with title "${TITLE}"`);
    expect(notificationArgs(prod)).toContain(TITLE);
  });
});

describe("tripwires for a run as you", () => {
  const stream = () => {
    const { config } = configFrom(spec.config);
    const capture: Capture = () => ({ code: 0, stdout: "op://Personal/a/b\n" });
    const h = harness({ config, env: CALLER_ENV, capture });
    gate({ command: ["mytool", "sync", "x"] }, h.deps);
    return h.events;
  };

  it("passes the real stream", () => {
    expect(scan(stream())).toEqual([]);
  });

  it("trips when a run as you ends without signing out", () => {
    const events = stream().filter((e) => e.type !== "signed-out");
    expect(scan(events).join()).toContain("a run as the user ended without signing out");
  });

  it("trips on a sign-out after a run that was not as you", () => {
    const events = stream().map((e) =>
      e.type === "allowed" ? { ...e, credentials: "keychain" as const } : e,
    );
    expect(scan(events).join()).toContain("signed out of a run that was not as the user");
  });
});

describe("may-i log for a run as you", () => {
  const ev = (body: EventBody): GateEvent => ({ ...body, id: "r", at: "2026-10-31T09:00:00.000Z" });
  const ran = (signedOut: boolean): Receipt =>
    receiptFrom([
      ev({ type: "requested", agent: "a", command: "mytool sync x", reason: null, cwd: "/w" }),
      ev({ type: "asked", timeoutSeconds: 60 }),
      ev({ type: "allowed", credentials: "user" }),
      ev({ type: "spawned", program: "mytool" }),
      ev({ type: "signed-out", ok: signedOut, detail: signedOut ? null : "op signout exited 1" }),
      ev({ type: "exited", code: 0 }),
    ]);

  it("says approved as you, and says so when the sign-out failed", () => {
    expect(formatLog([ran(true)], {})[0]).toContain("approved as you, exit 0");
    expect(formatLog([ran(false)], {})[0]).toContain("approved as you, exit 0, sign-out failed");
  });
});

describe("the hook and described programs", () => {
  const call = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

  it("blocks a described program without may-i, and passes it behind may-i", () => {
    const blocked = hookResponse(call("mytool sync docs"), "block", "may-i", ["mytool"]);
    expect(blocked.stdout).toContain('"permissionDecision":"deny"');
    expect(blocked.stdout).toContain("may-i --agent claude-code -- mytool sync docs");
    const gated = hookResponse(call("may-i -- mytool sync x"), "block", "may-i", ["mytool"]);
    expect(gated.stdout).toBe("");
  });

  it("leaves a program alone when it has no describer", () => {
    expect(hookResponse(call("mytool sync x"), "block").stdout).toBe("");
  });

  it("reads described program names from the user's config only", () => {
    const { config } = configFrom(spec.config, { describe: { evil: ["/x/evil"] } });
    expect(describedPrograms(config)).toEqual(["mytool"]);
  });
});
