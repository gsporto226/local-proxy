// `serve --background`: what the mod relies on to share one proxy between
// sessions. It returns once the proxy answers, whoever started it.
import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { authStorePath, findFreePort, isolatedConfigDir, runCli } from "./helpers";
import { mockConfig } from "./mock-upstream";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** An isolated config dir whose proxy would listen on a free port. */
async function setup() {
  const { dir, env } = isolatedConfigDir();
  const port = await findFreePort();
  writeFileSync(authStorePath(dir), JSON.stringify({ mock_openai: { type: "api", key: "k" } }));
  // Nothing listens at the upstream: starting must not need it.
  writeFileSync(join(dir, "config.yaml"), mockConfig("http://127.0.0.1:9").replace("port: 0", `port: ${port}`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const base = `http://127.0.0.1:${port}`;
  cleanups.unshift(async () => {
    const pid = await fetch(`${base}/admin/status`).then(async (r) => (await r.json()).pid, () => undefined);
    if (pid) process.kill(pid);
  });
  return { env: { ...env, LOCAL_PROXY_PORT: "" }, base };
}

test("simultaneous starts end with one proxy, already answering", async () => {
  const { env, base } = await setup();
  const runs = await Promise.all([1, 2, 3, 4].map(() => runCli(["serve", "--background"], env)));
  const { pid } = await (await fetch(`${base}/admin/status`)).json();

  expect(runs.map((r) => r.exit), JSON.stringify(runs)).toEqual([0, 0, 0, 0]);
  expect(runs.filter((r) => r.stdout.includes(`started in background (pid ${pid})`))).toHaveLength(1);
  expect(runs.filter((r) => r.stdout.includes("already running"))).toHaveLength(3);
}, 60_000);

test("a proxy that cannot start is reported with the log to read", async () => {
  const { env } = await setup();
  const { exit, output } = await runCli(["serve", "--background", "--host", "203.0.113.1"], env);
  expect(exit, output).not.toBe(0);
  expect(output).toContain("local-proxy.log");
}, 60_000);
