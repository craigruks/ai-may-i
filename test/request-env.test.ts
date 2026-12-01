// Proves every command may-i runs learns it was gated: MAY_I_REQUEST holds the
// request id, the same id as its receipt. Helpers (a describer, the sign-out)
// are not the command and do not get it, and a caller cannot choose its value.
import { describe, expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.js";
import { type Capture, gate } from "../src/gate.js";
import { fakePrompt, harness, PROD_TOKEN, STAGING_ENV } from "./support/harness.js";

const AS_YOU = {
  ...DEFAULT_CONFIG,
  asUser: ["op://Personal/*"],
  opPath: "/opt/homebrew/bin/op",
  describe: { mytool: ["/Users/me/.local/bin/mytool", "refs"] },
};

describe("MAY_I_REQUEST", () => {
  it("is the request id, on the allow tier", () => {
    const h = harness();
    gate({ command: ["op", "read", "op://Staging/db/password"] }, h.deps);
    expect(h.spawned[0]?.env).toEqual({ ...STAGING_ENV, MAY_I_REQUEST: "r1" });
    expect(h.events[0]?.id).toBe("r1");
  });

  it("is set after an Approve with the prod token", () => {
    const h = harness({ prompt: fakePrompt() });
    gate({ command: ["op", "read", "op://Prod/db/password"] }, h.deps);
    expect(h.spawned[0]?.env).toMatchObject({
      OP_SERVICE_ACCOUNT_TOKEN: PROD_TOKEN,
      MAY_I_REQUEST: "r1",
    });
  });

  it("is set on a run as you, and never on its describer or its sign-out", () => {
    const helpers: Record<string, string | undefined>[] = [];
    const capture: Capture = (argv, env) => {
      helpers.push({ ...env });
      return { code: 0, stdout: argv.includes("refs") ? "op://Personal/x/password\n" : "" };
    };
    const h = harness({ config: AS_YOU, capture, prompt: fakePrompt() });
    gate({ command: ["mytool", "sync", "docs"] }, h.deps);
    expect(h.spawned[0]?.env.MAY_I_REQUEST).toBe("r1");
    expect(helpers).toHaveLength(2);
    for (const env of helpers) expect(env.MAY_I_REQUEST).toBeUndefined();
  });

  it("cannot be chosen by the caller", () => {
    const h = harness({ env: { ...STAGING_ENV, MAY_I_REQUEST: "forged" } });
    gate({ command: ["op", "read", "op://Staging/db/password"] }, h.deps);
    expect(h.spawned[0]?.env.MAY_I_REQUEST).toBe("r1");
  });
});
