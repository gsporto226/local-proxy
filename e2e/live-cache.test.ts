// Live prompt-cache check against the real Anthropic API, required before a
// release (AGENTS.md, item 6). Runs the real `claude` CLI through a proxy on
// the user's real config, for three turns of one session, and asserts the last
// one reads the cached prefix. Once per way in and model. The ways in:
// - forward: HTTPS_PROXY + NODE_EXTRA_CA_CERTS, exactly what `launch claude` sets;
// - mod: a plain `claude` whose requests the mod routes, in a throwaway Claude
//   config with a fake login, so only the proxy's accounts are used.
// The models: a Claude one and a ChatGPT one behind a Code Mode id (what
// forward `launch --model chatgpt/...` and `/model` send).
//
// routing-mod.test.ts runs the mod way of this very file against the mock.
// Opt-in (spends subscription quota): LOCAL_PROXY_LIVE=1 bun test live-cache.test.ts
// Read-only on the credential store: the proxy only reads accounts.db.
import { spawn } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { BINARY, findFreePort, waitHealth, type ProxyHandle } from "./helpers";

// Comma-separated; override with LOCAL_PROXY_LIVE_MODELS.
const MODELS = (process.env.LOCAL_PROXY_LIVE_MODELS
  ?? "claude-sonnet-5-5,claude-opus-5-5+chatgpt/gpt-5.6-luna").split(",").map((m) => m.trim()).filter(Boolean);
// Comma-separated ways in; override with LOCAL_PROXY_LIVE_VIA.
const WAYS = (process.env.LOCAL_PROXY_LIVE_VIA ?? "forward,mod").split(",").map((w) => w.trim()) as ("forward" | "mod")[];
const configDir = process.env.LOCAL_PROXY_CONFIG_DIR ? process.env.LOCAL_PROXY_CONFIG_DIR : process.platform === "win32"
  ? join(process.env.APPDATA ?? "", "local-proxy", "config")
  : join(process.env.HOME ?? "", ".config", "local-proxy");
const configPath = join(configDir, "config.yaml");

const skipReason = process.env.LOCAL_PROXY_LIVE !== "1" ? "set LOCAL_PROXY_LIVE=1"
  : !existsSync(configPath) ? `no config at ${configPath}`
  : !Bun.which("claude") ? "claude CLI not on PATH"
  : "";

let proxy: ProxyHandle;
const workDir = mkdtempSync(join(tmpdir(), "live-cache-"));
/** Claude Code's config for the mod way: routing is switched on here, never in the user's. */
const claudeDir = mkdtempSync(join(tmpdir(), "live-cache-claude-"));
/** Proxy log, kept after the run for diagnosis. */
const proxyLog = join(tmpdir(), "live-cache-proxy.log");
const children = new Set<ReturnType<typeof spawn>>();

beforeAll(async () => {
  if (skipReason) return;
  const port = await findFreePort();
  const log = openSync(proxyLog, "w");
  // A Claude id the router can't resolve (model discovery down) falls back to
  // the active model; pin it so the user's own selection can't steal the run.
  const fallback = process.env.LOCAL_PROXY_LIVE_FALLBACK ?? "claude/claude-sonnet-5-5";
  const proc = spawn([BINARY, "serve", "--config", configPath, "--port", String(port), "--model", fallback], {
    stdout: log, stderr: log, env: { ...process.env, RUST_LOG: "local_proxy=debug" },
  });
  proxy = { proc, base: `http://127.0.0.1:${port}`, port };
  await waitHealth(proxy.base, 25000);
}, 30000);

afterAll(async () => {
  for (const c of children) c.kill();
  proxy?.proc.kill();
  await Promise.all([...children].map((c) => c.exited));
  for (const dir of [workDir, claudeDir]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  console.log(`[live-cache] proxy log: ${proxyLog}`);
});

function forwardEnv() {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HTTPS_PROXY: proxy.base,
    NODE_EXTRA_CA_CERTS: join(configDir, "forward-ca.pem"),
  };
  for (const k of ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "HTTP_PROXY", "NO_PROXY", "no_proxy"]) delete env[k];
  return env;
}

function modEnv() {
  return {
    // Nothing of a session running this; `Path` would win over our `PATH` on Windows.
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(claude|anthropic)|_proxy$|^path$/i.test(name))),
    PATH: `${dirname(BINARY)}${delimiter}${process.env.PATH}`,
    // The CLI the mod asks for the proxy's address answers with this one.
    LOCAL_PROXY_PORT: String(proxy.port),
    CLAUDE_CONFIG_DIR: claudeDir,
    // Not a fake subscription token: with one, Claude Code asks Anthropic for the
    // organization's policy and, unanswered, refuses every request a mod makes.
    ANTHROPIC_API_KEY: "test-only",
  };
}

// fake-anthropic sits beneath the mod: a request it did not route is answered
// there, without cache usage, and the fake login never leaves the machine.
const PLUGINS = [join(import.meta.dir, "..", "claude-mod"), join(import.meta.dir, "fixtures", "fake-anthropic")].flatMap((dir) => ["--plugin-dir", dir]);

async function claude(way: "forward" | "mod", model: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env = { ...(way === "mod" ? modEnv() : forwardEnv()), ...extraEnv };
  const child = spawn(["claude", "-p", ...args, ...(way === "mod" ? PLUGINS : []), "--model", model, "--output-format", "json", "--max-turns", "1"], { cwd: workDir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  children.add(child);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, 75000);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  children.delete(child);
  expect(timedOut, `claude hung for 75s (see ${proxyLog}): ${stdout}${stderr}`).toBe(false);
  expect(code, stdout + stderr).toBe(0);
  const out = JSON.parse(stdout);
  expect(out.is_error, stdout).toBe(false);
  return out as { result: string; session_id: string; usage: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
}

describe.skipIf(skipReason).each(WAYS)("live: prompt cache via real API (%s)", (way) => {
  beforeAll(async () => {
    // `/proxy` exists headless only in a session already pointed at the proxy.
    if (way === "mod") expect((await claude(way, "default", ["/proxy routing on"], { ANTHROPIC_BASE_URL: proxy.base })).result).toContain("Routing is on.");
  }, 90000);

  test.each(MODELS)("%s: the last of three turns reads the cached prefix", async (model) => {
    // Three turns, asserting the last: OpenAI sometimes misses right after
    // the first write, which would make a two-turn check flaky.
    const first = await claude(way, model, ["Reply with exactly: one"]);
    const second = await claude(way, model, ["--resume", first.session_id, "Reply with exactly: two"]);
    const last = await claude(way, model, ["--resume", first.session_id, "Reply with exactly: three"]);
    console.log("[live-cache]", way, model, { first: first.usage, second: second.usage, last: last.usage });
    expect(last.usage.cache_read_input_tokens ?? 0).toBeGreaterThan(0);
    const log = readFileSync(proxyLog, "utf8").split("\n");
    expect(log.filter((line) => line.includes("request usage") && line.includes(first.session_id)).length).toBeGreaterThanOrEqual(3);
    expect(log.filter((line) => line.includes("StablePrefixChanged") && line.includes(first.session_id))).toEqual([]);
    expect(log.filter((line) => line.includes("thread_fingerprint_mismatch"))).toEqual([]);
  }, 300000);
});
