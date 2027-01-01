// The mod's routing, from a real Claude Code opened without `launch`: its model
// requests reach the proxy (mock upstream) or, through the fake-anthropic
// plugin loaded beneath the mod, what would have been Anthropic. No request
// leaves the machine. Skipped where the `claude` CLI is not installed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

import { authStorePath, BINARY, findFreePort, isolatedConfigDir, startProxy, type ProxyHandle } from "./helpers";
import { mockConfig, startMockUpstream, type MockUpstream } from "./mock-upstream";

const CLAUDE = Bun.which("claude");
const { dir: configDir, env: isolatedEnv } = isolatedConfigDir();
const claudeDir = mkdtempSync(join(tmpdir(), "claude-routing-"));
let mock: MockUpstream;
let proxy: ProxyHandle;

// Nothing of the session running the tests may leak in: its endpoint above all.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(claude|anthropic|local_proxy)|_proxy$/i.test(name)),
);

/** Best effort: Windows holds on to the files of a process for a while after it ends. */
async function remove(dir: string) {
  for (let tries = 0; tries < 30; tries++) {
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch {
      await Bun.sleep(200);
    }
  }
}

/** One `claude -p` over `prompts`, each sent once the one before is answered. */
async function session(prompts: string[], env: Record<string, string> = {}, args: string[] = []) {
  const child = Bun.spawn(
    [
      CLAUDE!, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "", "--no-session-persistence",
      "--plugin-dir", join(import.meta.dir, "..", "claude-mod"),
      "--plugin-dir", join(import.meta.dir, "fixtures", "fake-anthropic"),
      ...args,
    ],
    {
      cwd: claudeDir,
      env: {
        ...cleanEnv,
        ...isolatedEnv,
        PATH: `${dirname(BINARY)}${delimiter}${process.env.PATH}`,
        CLAUDE_CONFIG_DIR: claudeDir,
        ANTHROPIC_API_KEY: "test-only",
        ...env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timer = setTimeout(() => child.kill(), 60_000);
  const stderr = new Response(child.stderr).text();
  const answers: string[] = [];
  let output = "";
  const say = (content: string) => child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
  say(prompts[0]!);
  const decoder = new TextDecoder();
  let seen = 0;
  for await (const chunk of child.stdout) {
    output += decoder.decode(chunk, { stream: true });
    for (let end = output.indexOf("\n", seen); end >= 0; end = output.indexOf("\n", seen)) {
      const event = JSON.parse(output.slice(seen, end));
      seen = end + 1;
      // `/proxy model` answers at once and switches through `/model`, which answers too.
      if (event.type !== "result" || /Changing session/.test(event.result)) continue;
      answers.push(event.result ?? "");
      if (answers.length < prompts.length) say(prompts[answers.length]!);
      else child.stdin.end();
    }
  }
  await child.exited;
  clearTimeout(timer);
  return { answers, output, stderr: await stderr };
}

describe.skipIf(!CLAUDE)("e2e: routing from the mod", () => {
  beforeAll(async () => {
    writeFileSync(authStorePath(configDir), JSON.stringify({
      mock_anthropic: { type: "api", key: "k" },
      mock_openai: { type: "api", key: "k" },
    }));
    mock = await startMockUpstream();
    const port = await findFreePort();
    const config = mockConfig(`http://127.0.0.1:${mock.port}`, { apiKeys: ["proxy-key"] }).replace("port: 0", `port: ${port}`);
    const path = join(configDir, "config.yaml");
    writeFileSync(path, config);
    proxy = await startProxy(config, port, isolatedEnv, path);
  });

  /** The pid serving at the configured address: ours, as the port and the config are this suite's. */
  const servingPid = async (): Promise<number | undefined> =>
    fetch(`${proxy.base}/admin/status`).then(async (r) => (await r.json()).pid, () => undefined);
  const stop = async () => {
    const pid = await servingPid();
    if (pid) process.kill(pid);
    while (await servingPid()) await Bun.sleep(100);
  };

  afterAll(async () => {
    if (proxy) await stop();
    mock?.stop();
    for (const dir of [configDir, claudeDir]) await remove(dir);
  });

  test("off by default; turned on, it holds for later sessions", async () => {
    const before = await session(["hi"], {}, ["--model", "claude-sonnet-4-5"]);
    expect(before.answers, before.output + before.stderr).toEqual(["REACHED-ANTHROPIC"]);

    // `/proxy` exists headless only when launched through the proxy.
    const on = await session(["/proxy routing on"], { ANTHROPIC_BASE_URL: proxy.base });
    expect(on.output + on.stderr).toContain("Routing is on.");

    const routed = await session(["hi"], { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, ["--model", "gpt-via-anthropic"]);
    expect(routed.answers, routed.output + routed.stderr).toEqual(["oi"]);
    const seen = mock.requests().at(-1)!;
    expect(seen.body.stream).toBe(true);
    expect(JSON.stringify(seen.headers) + routed.output).not.toContain("proxy-key");
  }, 200_000);

  test("Claude models go to Anthropic, and a model picked with /proxy goes to the proxy", async () => {
    const { answers, output } = await session(
      ["hi", "/proxy model gpt-via-anthropic", "hi again"], {}, ["--model", "claude-sonnet-4-5"]);
    expect(answers[0], output).toBe("REACHED-ANTHROPIC");
    expect(answers.at(-1), output).toBe("oi");
  }, 90_000);

  test("a subagent's own proxy model is routed too", async () => {
    const agents = JSON.stringify({ helper: { description: "helps", prompt: "Help.", model: "mock_openai/gpt-4o" } });
    const { answers, output } = await session(["DELEGATE"], {}, ["--model", "gpt-via-anthropic", "--agents", agents, "--allowed-tools", "Agent,Task"]);
    expect(answers, output).toEqual(["oi"]);
    expect(mock.requests().some((r) => r.path === "/v1/chat/completions" && r.body.model === "gpt-4o"), output).toBe(true);
  }, 90_000);

  test("a body above 4 MiB is routed", async () => {
    const { answers, output } = await session(["x".repeat(5 * 1024 * 1024)], { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "20000000", DISABLE_COMPACT: "1" }, ["--model", "gpt-via-anthropic"]);
    expect(answers, output.slice(-3000)).toEqual(["oi"]);
    expect(JSON.stringify(mock.requests().at(-1)!.body).length).toBeGreaterThan(5 * 1024 * 1024);
  }, 90_000);

  test("a session launched through the proxy is not intercepted", async () => {
    const { answers, output } = await session(["hi"], { HTTPS_PROXY: proxy.base }, ["--model", "gpt-via-anthropic"]);
    expect(answers, output).toEqual(["REACHED-ANTHROPIC"]);
  }, 90_000);

  // From here on the proxy is down until a session starts it.
  test("two sessions opened at once share the one proxy they start, which outlives them", async () => {
    await stop();
    const both = await Promise.all([1, 2].map(() => session(["hi"], {}, ["--model", "gpt-via-anthropic"])));
    for (const { answers, output, stderr } of both) expect(answers, output + stderr).toEqual(["oi"]);
    const pid = await servingPid();
    expect(pid).toBeNumber();

    const later = await session(["hi"], {}, ["--model", "gpt-via-anthropic"]);
    expect(later.answers, later.output).toEqual(["oi"]);
    expect(await servingPid()).toBe(pid);
  }, 200_000);

  test("with routing off nothing is started", async () => {
    await stop();
    const off = mkdtempSync(join(tmpdir(), "claude-routing-off-"));
    const { answers, output } = await session(["hi"], { CLAUDE_CONFIG_DIR: off }, ["--model", "claude-sonnet-4-5"]);
    await remove(off);
    expect(answers, output).toEqual(["REACHED-ANTHROPIC"]);
    expect(await servingPid()).toBeUndefined();
  }, 90_000);

  test("without the binary the request fails once, with the cause; in the installer's directory it is found", async () => {
    await stop();
    const home = mkdtempSync(join(tmpdir(), "claude-routing-home-"));
    // Only this suite's binary may ever run, never one the user installed.
    const PATH = process.env.PATH!.split(delimiter).filter((dir) => !existsSync(join(dir, basename(BINARY)))).join(delimiter);
    const env = { PATH, HOME: home, USERPROFILE: home };
    const absent = await session(["hi"], env, ["--model", "gpt-via-anthropic"]);
    expect(absent.answers[0], absent.output).toContain("local-proxy is not installed");
    expect(absent.output).not.toContain("REACHED-ANTHROPIC");
    expect(absent.output).not.toContain("api_retry");

    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    copyFileSync(BINARY, join(bin, basename(BINARY)));
    const found = await session(["hi"], env, ["--model", "gpt-via-anthropic"]);
    expect(found.answers, found.output).toEqual(["oi"]);
    await stop();
    await remove(home);
  }, 200_000);
});
