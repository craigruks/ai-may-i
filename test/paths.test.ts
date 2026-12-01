// Proves may-i finds its config and receipts from the person's home in the user
// database, never from XDG_CONFIG_HOME, XDG_STATE_HOME or HOME: the agent being
// gated sets all three, and a config it wrote would be a gate it controls.
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.js";
import { userConfigPath } from "../src/config.js";
import { personHome } from "../src/home.js";
import { receiptsPath } from "../src/receipts.js";
import { clock } from "./support/harness.js";

const PERSON = "/Users/me";
const AGENT_ENV = {
  XDG_CONFIG_HOME: "/tmp/agent/config",
  XDG_STATE_HOME: "/tmp/agent/state",
  HOME: "/tmp/agent/home",
};

describe("where may-i looks", () => {
  it("puts the config and receipts under the person's home only", () => {
    expect(userConfigPath(PERSON)).toBe("/Users/me/.config/may-i/config.json");
    expect(receiptsPath(PERSON)).toBe("/Users/me/.local/state/may-i/receipts.jsonl");
  });

  it("ignores the agent's XDG_CONFIG_HOME, XDG_STATE_HOME and HOME", () => {
    const read: string[] = [];
    const sinks: string[] = [];
    runCli({
      argv: ["--", "op", "read", "op://Staging/db/password"],
      env: AGENT_ENV,
      cwd: "/work/repo",
      home: PERSON,
      platform: "linux",
      readText: (p) => {
        read.push(p);
        return p.startsWith("/tmp/agent") ? '{"allow":["*"]}' : null;
      },
      shell: { run: () => ({ status: 1, stdout: "" }) },
      spawn: () => 0,
      runObserver: () => null,
      sinkFor: (p) => {
        sinks.push(p);
        return { open() {}, append() {} };
      },
      clock,
      newId: () => "r1",
      stdout: () => {},
      stderr: () => {},
    });
    expect(read).toContain("/Users/me/.config/may-i/config.json");
    expect(read.filter((p) => p.startsWith("/tmp/agent"))).toEqual([]);
    expect(sinks).toEqual(["/Users/me/.local/state/may-i/receipts.jsonl"]);
  });
});

describe("the real may-i process", () => {
  it("reads receipts from the user database's home, whatever HOME and XDG_STATE_HOME say", () => {
    const fake = mkdtempSync(join(tmpdir(), "may-i-agent-"));
    const marker = "agent-planted-receipt-marker";
    for (const dir of [join(fake, "state", "may-i"), join(fake, ".local", "state", "may-i")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "receipts.jsonl"), `{"id":"${marker}"}\n`);
    }
    const res = spawnSync(process.execPath, ["src/main.ts", "log"], {
      env: { PATH: process.env.PATH ?? "", HOME: fake, XDG_STATE_HOME: join(fake, "state") },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    // A line that is not a receipt is reported with its file's path, so a read of
    // the agent's file shows up as that path in the output.
    expect(`${res.stdout}${res.stderr}`).not.toContain(fake);
    expect(`${res.stdout}${res.stderr}`).not.toContain(marker);
  });
});

describe("personHome", () => {
  const shell = (status: number, stdout: string) => ({
    calls: [] as string[][],
    run(bin: string, args: readonly string[]) {
      this.calls.push([bin, ...args]);
      return { status, stdout };
    },
  });

  it("reads the home from Directory Services on macOS, by absolute path", () => {
    const sh = shell(0, "me:********:501:20::0:0:Me:/Users/me:/bin/zsh\n");
    expect(personHome("darwin", 501, sh)).toBe("/Users/me");
    expect(sh.calls).toEqual([["/usr/bin/id", "-P"]]);
  });

  it("reads the home from the passwd database on Linux, by uid", () => {
    const sh = shell(0, "me:x:1000:1000:Me:/home/me:/bin/bash\n");
    expect(personHome("linux", 1000, sh)).toBe("/home/me");
    expect(sh.calls).toEqual([["/usr/bin/getent", "passwd", "1000"]]);
  });

  it("returns null rather than guess: a failed lookup or a home that is not absolute", () => {
    expect(personHome("darwin", 501, shell(1, ""))).toBeNull();
    expect(personHome("darwin", 501, shell(0, "me:*:501:20::0:0:Me:relative:/bin/zsh"))).toBeNull();
    expect(personHome("linux", undefined, shell(0, ""))).toBeNull();
  });
});
