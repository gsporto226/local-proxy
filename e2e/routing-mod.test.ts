// The mod's routing, from a real Claude Code opened without `launch`: its model
// requests reach the proxy (mock upstream) or, through the fake-anthropic
// plugin loaded beneath the mod, what would have been Anthropic. No request
// leaves the machine. Skipped where the `claude` CLI is not installed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";

import { authStorePath, BINARY, claudeEnv, cleanEnv, findFreePort, isolatedConfigDir, removeDir, startProxy, type ProxyHandle } from "./helpers";
import { mockConfig, startMockUpstream, type MockUpstream } from "./mock-upstream";

const CLAUDE = Bun.which("claude");
const { dir: configDir, env: isolatedEnv } = isolatedConfigDir();
const claudeDir = mkdtempSync(join(tmpdir(), "claude-routing-"));
const MOD = join(import.meta.dir, "..", "claude-mod");
const FAKE_ANTHROPIC = join(import.meta.dir, "fixtures", "fake-anthropic");
let mock: MockUpstream;
let proxy: ProxyHandle;

/** One `claude -p` over `prompts`, each sent once the one before is answered. */
async function session(prompts: string[], env: Record<string, string> = {}, args: string[] = [], plugins = [MOD, FAKE_ANTHROPIC]) {
  const child = Bun.spawn(
    [
      CLAUDE!, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "", "--no-session-persistence",
      ...plugins.flatMap((dir) => ["--plugin-dir", dir]),
      ...args,
    ],
    {
      cwd: claudeDir,
      env: claudeEnv(claudeDir, { ...isolatedEnv, ...env }),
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
    for (const dir of [configDir, claudeDir]) await removeDir(dir);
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
    // The proxy's per-session account, stats and cache key need the session's id.
    const id = JSON.parse(routed.output.slice(0, routed.output.indexOf("\n"))).session_id;
    const stats = await fetch(`${proxy.base}/admin/stats?since=session&session_id=${id}`).then((r) => r.json());
    expect(stats.summary.requests).toBeGreaterThan(0);
  }, 200_000);

  test("Claude models go to Anthropic, and a model picked with /proxy goes to the proxy", async () => {
    const { answers, output } = await session(
      ["hi", "/proxy model gpt-via-anthropic", "hi again", "/proxy routing"], {}, ["--model", "claude-sonnet-4-5"]);
    expect(answers[0], output).toBe("REACHED-ANTHROPIC");
    expect(answers.at(-2), output).toBe("oi");
    expect(answers.at(-1), "no warning while the mod sees the requests").toBe("local-proxy: Routing is on.");
  }, 90_000);

  test("requests that never reach the mod are told, as under an organization's guard", async () => {
    // A mod loaded before this one sits above it and answers first.
    const { answers, output } = await session(["hi", "/proxy routing"], {}, ["--model", "gpt-via-anthropic"], [FAKE_ANTHROPIC, MOD]);
    expect(answers[0], output).toBe("REACHED-ANTHROPIC");
    expect(answers[1]).toContain("do not reach this mod");
  }, 90_000);

  test("a session pointed at another endpoint is neither intercepted nor warned about", async () => {
    const before = mock.requests().length;
    const { answers, output } = await session(["hi", "/proxy routing"], { ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}` }, ["--model", "claude-sonnet-4-5"]);
    expect(answers, output).toEqual(["oi", "local-proxy: Routing is on."]);
    expect(mock.requests().length).toBeGreaterThan(before);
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

  test("a proxy that goes away with the request fails it once, with the cause", async () => {
    let posts = 0;
    const dying = createServer((socket) => socket.on("error", () => {}).on("data", (chunk) => {
      const line = chunk.toString().split("\r\n", 1)[0]!;
      if (line.startsWith("GET ")) {
        const body = JSON.stringify({ proxy: true, version: "99.0.0", api: 1 });
        socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
      } else {
        if (line.startsWith("POST /mod/v1/messages")) posts++;
        socket.destroy();
      }
    }));
    await new Promise<void>((resolve) => dying.listen(0, "127.0.0.1", resolve));
    const { answers, output } = await session(["hi"], { LOCAL_PROXY_PORT: String((dying.address() as AddressInfo).port) }, ["--model", "gpt-via-anthropic"]);
    dying.close();
    expect(answers[0], output).toContain("went away before it answered");
    expect(output).not.toContain("REACHED-ANTHROPIC");
    expect(output).not.toContain("api_retry");
    expect(posts).toBe(1);
  }, 90_000);

  test("a session launched through the proxy is not intercepted", async () => {
    const { answers, output } = await session(["hi"], { HTTPS_PROXY: proxy.base }, ["--model", "gpt-via-anthropic"]);
    expect(answers, output).toEqual(["REACHED-ANTHROPIC"]);
  }, 90_000);

  test("the live cache check's mod way works, with the same prefix on every turn", async () => {
    // The very file run before a release, on an isolated config whose only accounts are the mock's.
    const upstream = await startMockUpstream({ cacheUsage: Array(20).fill({ input: 1000, read: 800, write: 0 }) });
    const live = isolatedConfigDir();
    writeFileSync(authStorePath(live.dir), JSON.stringify({ mock_anthropic: { type: "api", key: "k" } }));
    writeFileSync(join(live.dir, "config.yaml"), mockConfig(`http://127.0.0.1:${upstream.port}`));
    const run = Bun.spawn([process.execPath, "test", "live-cache.test.ts"], {
      cwd: import.meta.dir,
      env: {
        ...cleanEnv, ...live.env, PATH: process.env.PATH, LOCAL_PROXY_LIVE: "1", LOCAL_PROXY_LIVE_VIA: "mod",
        LOCAL_PROXY_LIVE_MODELS: "claude-opus-5-5+gpt-via-anthropic", LOCAL_PROXY_LIVE_FALLBACK: "mock_anthropic/claude-sonnet-4-5",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const output = (await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()])).join("");
    expect(await run.exited, output).toBe(0);
    expect(output).toContain(" 1 pass");

    const turns = upstream.requests().map((r) => r.body as any);
    upstream.stop();
    await removeDir(live.dir);
    expect(turns.length).toBe(3);
    // What the upstream caches ahead of the conversation; the billing block alone may change.
    const prefix = (body: any) => JSON.stringify([body.tools, body.system.filter((block: any) => !block.text.startsWith("x-anthropic-billing-header"))]);
    expect(turns.map(prefix)).toEqual(Array(3).fill(prefix(turns[0])));
    for (const turn of turns) expect(JSON.stringify(turn)).toContain('"cache_control"');
  }, 200_000);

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

  test("with routing off nothing is started, Claude's own aliases work and a bare proxy id is refused", async () => {
    await stop();
    const off = mkdtempSync(join(tmpdir(), "claude-routing-off-"));
    const aliases = ["opus", "sonnet", "haiku", "opusplan", "best", "default"];
    const { answers, output } = await session(["hi", ...aliases.flatMap((alias) => [`/model ${alias}`, "hi"])], { CLAUDE_CONFIG_DIR: off }, ["--model", "claude-sonnet-4-5"]);
    expect(answers.filter((_, i) => i % 2 === 0), output).toEqual(Array(aliases.length + 1).fill("REACHED-ANTHROPIC"));
    const refused = await session(["hi"], { CLAUDE_CONFIG_DIR: off }, ["--model", "gpt-via-anthropic"]);
    expect(refused.answers[0], refused.output).toContain("gpt-via-anthropic is a proxy model and routing is off");
    await removeDir(off);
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
    await removeDir(home);
  }, 200_000);
});
