// The mod's rows in `/model`, from a real Claude Code opened without `launch`:
// the test attaches as a desktop app would, presses the panel's buttons and
// asks for the menu. Settings live in a temporary CLAUDE_CONFIG_DIR and no
// request leaves the machine. Skipped where the `claude` CLI is not installed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { authStorePath, BINARY, findFreePort, isolatedConfigDir, startProxy, type ProxyHandle } from "./helpers";
import { mockConfig, startMockUpstream, type MockUpstream } from "./mock-upstream";

const CLAUDE = Bun.which("claude");
const { dir: configDir, env: isolatedEnv } = isolatedConfigDir();
const claudeDir = mkdtempSync(join(tmpdir(), "claude-menu-"));
const settingsPath = join(claudeDir, "settings.json");
let mock: MockUpstream;
let proxy: ProxyHandle;

// Nothing of the session running the tests may leak in: its endpoint above all.
// `Path` too: beside our `PATH` it wins on Windows, and the installed proxy would run.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(claude|anthropic|local_proxy)|_proxy$|^path$/i.test(name)),
);

/** A `claude -p` held open, asked over its control channel. */
function open(env: Record<string, string> = {}) {
  const child = Bun.spawn(
    [
      CLAUDE!, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "user", "--no-session-persistence",
      "--plugin-dir", join(import.meta.dir, "..", "claude-mod"),
      "--plugin-dir", join(import.meta.dir, "fixtures", "fake-anthropic"),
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
      stderr: "ignore",
    },
  );
  const timer = setTimeout(() => child.kill(), 80_000);
  const events: any[] = [];
  let wake = () => {};
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end; (end = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(end + 1)) events.push(JSON.parse(buffer.slice(0, end)));
      wake();
    }
  })();
  const event = async (from: number, matches: (event: any) => boolean) => {
    for (;;) {
      const found = events.slice(from).find(matches);
      if (found) return found;
      if (child.exitCode !== null) throw new Error(`claude exited: ${JSON.stringify(events.slice(from))}`);
      await Promise.race([new Promise<void>((resolve) => { wake = resolve; }), child.exited]);
    }
  };
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  let asked = 0;
  const ask = async (request: object) => {
    const request_id = `r${++asked}`;
    send({ type: "control_request", request_id, request });
    const { response } = await event(0, (e) => e.type === "control_response" && e.response.request_id === request_id);
    if (response.subtype !== "success") throw new Error(response.error);
    return response.response;
  };
  const say = async (content: string): Promise<string> => {
    const from = events.length;
    send({ type: "user", message: { role: "user", content } });
    return (await event(from, (e) => e.type === "result")).result;
  };
  const panel = () => ask({
    subtype: "ui_render", surface: "desktop", component: "Pane", instance_id: "proxy",
    props: { title: "local-proxy", isFocused: true, bodyColumns: 100, placement: "inline", scroll: { offset: 0, bodyRows: 40 }, view: {} },
  });
  const press = async (key: string) => {
    const { tree } = await panel();
    const find = (node: any): any => node?.props?.key === key ? node : node?.children?.map?.(find).find(Boolean);
    const button = find(tree);
    if (!button) throw new Error(`no ${key} in ${JSON.stringify(tree)}`);
    await ask({ subtype: "ui_press", surface: "desktop", component: "Pane", instance_id: "proxy", key, ...button.press });
  };
  const close = async () => {
    child.stdin.end();
    await child.exited;
    clearTimeout(timer);
  };
  return { ask, say, panel, press, close };
}

/** Waits for what a press does after its answer. */
async function until(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await done()) return;
    await Bun.sleep(100);
  }
  throw new Error(`still not so: ${done}`);
}

describe.skipIf(!CLAUDE)("e2e: proxy models in /model", () => {
  beforeAll(async () => {
    writeFileSync(authStorePath(configDir), JSON.stringify({
      mock_anthropic: { type: "api", key: "k" },
      mock_openai: { type: "api", key: "k" },
    }));
    mock = await startMockUpstream();
    const port = await findFreePort();
    const config = mockConfig(`http://127.0.0.1:${mock.port}`).replace("port: 0", `port: ${port}`);
    const path = join(configDir, "config.yaml");
    writeFileSync(path, config);
    proxy = await startProxy(config, port, isolatedEnv, path);
    // `/proxy` exists headless only once routing is on or through the proxy.
    const launched = open({ ANTHROPIC_BASE_URL: proxy.base });
    expect(await launched.say("/proxy routing on")).toContain("Routing is on.");
    await launched.close();
  }, 60_000);

  afterAll(async () => {
    proxy?.proc.kill();
    await proxy?.proc.exited;
    mock?.stop();
    for (const dir of [configDir, claudeDir]) rmSync(dir, { recursive: true, force: true });
  });

  test("confirmed in the panel, they join the built-in models, work, and leave when turned off", async () => {
    const mine = '{\n    "env": {\n        "MINE": "é"\n    },\n    "cleanupPeriodDays": 42\n}\n';
    writeFileSync(settingsPath, mine);
    const settings = () => readFileSync(settingsPath, "utf8");
    const id = "claude-opus-5-5+gpt-via-anthropic";
    const claude = open();
    try {
      await claude.ask({ subtype: "initialize" });
      const menu = async () => (await claude.ask({ subtype: "list_models" })).models.map((m: any) => m.value) as string[];
      const builtIn = await menu();
      expect(builtIn).not.toContain(id);

      await claude.say("/proxy");
      await claude.press("tab-Status");
      await claude.press("menu");
      await until(async () => JSON.stringify(await claude.panel()).includes("modelPicker"));
      expect(settings()).toBe(mine);
      await claude.press("confirm-yes");
      await until(() => settings() !== mine);
      const { modelPicker, ...rest } = JSON.parse(settings());
      expect(rest).toEqual(JSON.parse(mine));
      expect(modelPicker.options.map((o: any) => o.model)).toContain(id);
      expect(readdirSync(claudeDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

      // Claude Code reloads its settings by itself: the open session has them too.
      await until(async () => (await menu()).includes(id));

      const later = open();
      const { models } = await later.ask({ subtype: "initialize" });
      const values = models.map((m: any) => m.value);
      expect(values).toEqual(expect.arrayContaining([...builtIn, id]));
      await later.say(`/model ${id}`);
      expect(await later.say("hi")).toBe("oi");
      expect(mock.requests().at(-1)!.body.model).toBe("claude-sonnet-4-5");
      expect(await later.say("/proxy routing off")).toContain("Routing is off.");
      const refused = await later.say("hi again");
      expect(refused).toContain("gpt-via-anthropic is a proxy model and routing is off");
      await later.close();

      await claude.press("menu");
      await until(() => settings() === mine);
    } finally {
      await claude.close();
    }
  }, 120_000);
});
