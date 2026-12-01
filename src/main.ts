#!/usr/bin/env node
/** The `may-i` executable: real processes, files and clock, handed to `runCli`. */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { runCli } from "./cli.js";
import { systemShell } from "./dialog.js";
import { failClosed } from "./fail-closed.js";
import { type Capture, EXIT_REFUSED, type Spawn } from "./gate.js";
import { personHome } from "./home.js";
import { systemRunner } from "./observers.js";
import { fileSink } from "./receipts.js";

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const SHIELDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const ignore = () => {};

const spawn: Spawn = (argv, env, options) => {
  const [bin = "", ...args] = argv;
  // The command shares this terminal, so it still gets the signal; may-i only
  // outlives it to do what must follow (sign out, record the exit). Never
  // removed: after a shielded run, may-i only signs out, records and exits.
  if (options?.shield) for (const s of SHIELDED) process.on(s, ignore);
  const res = spawnSync(bin, args, { stdio: "inherit", env: { ...env } });
  if (res.error) {
    console.error(`may-i: could not start ${bin}: ${res.error.message}`);
    return 127;
  }
  if (res.status !== null) return res.status;
  // Killed by a signal: report it the way a shell would, 128 + its number.
  const signal = res.signal ? constants.signals[res.signal] : undefined;
  return signal === undefined ? 1 : 128 + signal;
};

/** A describer or `op signout`: stdout captured, stderr shown, never longer than 30s. */
const capture: Capture = (argv, env) => {
  const [bin = "", ...args] = argv;
  const res = spawnSync(bin, args, {
    env: { ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 30_000,
  });
  if (res.error) return { code: null, stdout: "" };
  return { code: res.status, stdout: res.stdout ?? "" };
};

const home = personHome(process.platform, process.getuid?.(), systemShell);

const code = failClosed(
  () => {
    // No home, no config and no receipts: refuse rather than read the agent's.
    if (home === null) {
      console.error("may-i: refused: could not read your home from the system");
      return EXIT_REFUSED;
    }
    return runCli({
      argv: process.argv.slice(2),
      env: process.env,
      cwd: process.cwd(),
      home,
      platform: process.platform,
      readText,
      shell: systemShell,
      spawn,
      capture,
      runObserver: systemRunner,
      sinkFor: fileSink,
      clock: { now: () => new Date() },
      newId: randomUUID,
      stdout: (line) => console.log(line),
      stderr: (line) => console.error(line),
    });
  },
  (line) => console.error(line),
);
process.exit(code);
