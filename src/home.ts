/**
 * The person's home directory, from the user database.
 *
 * Not $HOME: the agent being gated sets it, and may-i finds its config and
 * receipts under the home. Not os.userInfo() either: under Bun, which builds
 * the may-i binary, it reads $HOME too. So ask the system, by absolute path.
 */

import type { MacShell } from "./dialog.js";

type Run = Pick<MacShell, "run">;

/** `id -P` on macOS prints the Directory Services passwd line; `getent passwd
 *  <uid>` on Linux prints /etc/passwd's. Null rather than a guess. */
export function personHome(platform: string, uid: number | undefined, shell: Run): string | null {
  const darwin = platform === "darwin";
  if (!darwin && uid === undefined) return null;
  const res = darwin
    ? shell.run("/usr/bin/id", ["-P"], 5_000)
    : shell.run("/usr/bin/getent", ["passwd", String(uid)], 5_000);
  if (res.status !== 0) return null;
  const fields = res.stdout.trim().split(":");
  const home = darwin ? fields[8] : fields[5];
  return home?.startsWith("/") ? home : null;
}
