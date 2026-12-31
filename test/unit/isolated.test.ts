import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { IsolatedBrowser } from "../../src/backends/isolated.js";

let dir: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// Stands in for the agent-browser CLI and records the launch flags it was given, so no browser opens.
async function launchArgs(callerArgs: string | undefined): Promise<string[]> {
  dir = mkdtempSync(join(tmpdir(), "agent-tabs-isolated-"));
  const seen = join(dir, "args");
  const cli = join(dir, "agent-browser");
  writeFileSync(cli, `#!/bin/sh\nprintf '%s' "$AGENT_BROWSER_ARGS" > '${seen}'\necho '{"success":true,"data":{"snapshot":""}}'\n`);
  chmodSync(cli, 0o755);
  vi.stubEnv("AGENT_TABS_AGENT_BROWSER", cli);
  vi.stubEnv("AGENT_BROWSER_ARGS", callerArgs);
  await new IsolatedBrowser("thread").snapshot(undefined as never, {});
  return readFileSync(seen, "utf8").split("\n").filter(Boolean);
}

// Otherwise every launch makes and deletes a copy of the installed Chrome, which can crash other Chromes at launch.
it.runIf(process.platform === "darwin")("keeps installed Chrome from cloning itself, and keeps the caller's flags last", async () => {
  expect(await launchArgs(undefined)).toEqual(["--disable-features=Translate,MacAppCodeSignClone"]);
  expect(await launchArgs("--no-sandbox")).toEqual(["--disable-features=Translate,MacAppCodeSignClone", "--no-sandbox"]);
});
