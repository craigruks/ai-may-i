// What a run as you is allowed to inherit from the agent that asked for it: an
// allowlist, so no PATH shim, injected library or redirected config reaches the
// person's Touch ID session. Also: the hook sends a described program on its own,
// and a library caller without `capture` is refused only where it is needed.
import { describe, expect, it } from "bun:test";
import spec from "../spec/as-user.json" with { type: "json" };
import { loadConfig, userConfigPath } from "../src/config.js";
import { type Capture, gate } from "../src/gate.js";
import { hookResponse } from "../src/hook.js";
import { fakePrompt, harness } from "./support/harness.js";

const PERSON_HOME = "/Users/me";
const AGENT_ENV = {
  OP_SERVICE_ACCOUNT_TOKEN: "staging-sa-token-kept-by-the-caller",
  PATH: "/tmp/agent-shims:/usr/bin",
  HOME: "/tmp/agent-home",
  DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
  OP_CONFIG_DIR: "/tmp/agent-op-config",
  XDG_CONFIG_HOME: "/tmp/agent-config",
  BASH_ENV: "/tmp/evil.sh",
  OP_ACCOUNT: "my.1password.com",
  MYTOOL_ROOT: "/Volumes/hdd/mytool",
  LANG: "en_US.UTF-8",
};
const PERSON_ENV = {
  PATH: "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: PERSON_HOME,
  OP_ACCOUNT: "my.1password.com",
  LANG: "en_US.UTF-8",
};

const { config } = loadConfig({
  home: PERSON_HOME,
  cwd: "/work",
  readText: (p) => (p === userConfigPath(PERSON_HOME) ? JSON.stringify(spec.config) : null),
});

function run(command: string[], over: { capture?: Capture | undefined } = {}) {
  const calls: { argv: readonly string[]; env: Record<string, string | undefined> }[] = [];
  const capture: Capture = (argv, env) => {
    calls.push({ argv, env: { ...env } });
    return { code: 0, stdout: argv.includes("refs") ? "op://Personal/mytool-x/password\n" : "" };
  };
  const h = harness({ config, env: AGENT_ENV, home: PERSON_HOME, capture, ...over });
  const result = gate({ command }, h.deps);
  return { h, calls, result };
}

describe("the environment of a run as you", () => {
  it("gives the described program, its describer and the sign-out only the allowlist", () => {
    const { h, calls } = run(["mytool", "sync", "x"]);
    expect(h.spawned[0]?.env).toEqual({
      ...PERSON_ENV,
      MYTOOL_ROOT: "/Volumes/hdd/mytool",
      MAY_I_REQUEST: "r1",
    });
    const [describer, signout] = calls;
    expect(describer?.env).toEqual({ ...PERSON_ENV, MYTOOL_ROOT: "/Volumes/hdd/mytool" });
    // op refuses --all next to an account, and OP_ACCOUNT counts as one.
    const { OP_ACCOUNT: _, ...withoutAccount } = PERSON_ENV;
    expect(signout?.env).toEqual(withoutAccount);
  });

  it("gives a plain op command the allowlist too, so a PATH shim cannot stand in for op", () => {
    const { h } = run(["op", "read", "op://Personal/x/password"]);
    expect(h.spawned[0]?.env).toEqual({ ...PERSON_ENV, MAY_I_REQUEST: "r1" });
  });

  it("leaves the prod-token path's environment exactly as it was", () => {
    const { h } = run(["op", "read", "op://Prod/db/password"]);
    expect(h.spawned[0]?.env).toEqual({
      MAY_I_REQUEST: "r1",
      ...AGENT_ENV,
      OP_SERVICE_ACCOUNT_TOKEN: expect.any(String),
    });
  });
});

describe("capture is needed only where it is used", () => {
  it("runs an unrelated request without one", () => {
    const { result } = run(["op", "read", "op://Staging/db/password"], { capture: undefined });
    expect(result.ran).toBe(true);
  });

  it("refuses a described program or an asUser reference without one", () => {
    expect(run(["mytool", "sync", "x"], { capture: undefined }).result.ran).toBe(false);
    const prompt = fakePrompt();
    const h = harness({ config, env: AGENT_ENV, prompt, capture: undefined });
    expect(gate({ command: ["op", "read", "op://Personal/x/y"] }, h.deps).ran).toBe(false);
    expect(prompt.asked).toEqual([]);
  });
});

describe("the hook and a described program inside a longer line", () => {
  const call = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

  it.each(["block", "wrap"] as const)("%s mode: denies, and says to run it on its own", (mode) => {
    const out = hookResponse(call("cd /work && mytool sync docs"), mode, "may-i", ["mytool"]);
    expect(out.stdout).toContain('"permissionDecision":"deny"');
    expect(out.stdout).toContain("may-i --agent claude-code -- mytool sync docs");
    expect(out.stdout).not.toContain("bash -c");
  });
});
