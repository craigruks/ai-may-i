#!/usr/bin/env node
/** The `may-i-hook` executable: stdin in, a decision out. Logic lives in hook.ts. */

import { readFileSync } from "node:fs";
import { describedPrograms, loadConfig } from "./config.js";
import { systemShell } from "./dialog.js";
import { personHome } from "./home.js";
import { runHook } from "./hook.js";

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

// Programs with a describer are gated like op. `describe` is user-only, so a
// repo file cannot add or remove one.
// Without a home there are no described programs to add; op is still gated.
const home = personHome(process.platform, process.getuid?.(), systemShell);
const described = home
  ? describedPrograms(loadConfig({ home, cwd: process.cwd(), readText }).config)
  : [];
const result = runHook(process.argv.slice(2), readFileSync(0, "utf8"), described);
if (result.stdout) process.stdout.write(`${result.stdout}\n`);
if (result.stderr) process.stderr.write(`${result.stderr}\n`);
process.exit(result.code);
