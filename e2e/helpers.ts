import { spawn, type Subprocess } from "bun";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

export const BINARY = join(
  import.meta.dir,
  "..",
  "target",
  "debug",
  "local-proxy" + (process.platform === "win32" ? ".exe" : ""),
);

/**
 * A throwaway config dir for a test suite, plus the `LOCAL_PROXY_CONFIG_DIR` env
 * that points the proxy (and every CLI subcommand it spawns) at it.
 *
 * This is what keeps the suite off the user's real credential store: the store
 * lives at `<config dir>/accounts.db` (a legacy `auth.json` is migrated into it),
 * so an isolated dir means the tests can seed and clear credentials freely
 * without ever reading or writing the real store. Never write to the user's
 * global config dir from a test.
 */
export function isolatedConfigDir(): { dir: string; env: Record<string, string> } {
  // Note the prefix: `stopProxy` sweeps temp dirs named `local-proxy-e2e-*`, so
  // this one must not collide with it or a suite's cleanup would delete another
  // suite's auth store.
  const dir = mkdtempSync(join(tmpdir(), "local-proxy-cfg-"));
  return { dir, env: { LOCAL_PROXY_CONFIG_DIR: dir } };
}

/**
 * The env of the tests without what a session running them would leak in: its
 * endpoint above all. `Path` too: beside a `PATH` it wins on Windows, and the
 * installed proxy would run.
 */
export const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(claude|anthropic|local_proxy)|_proxy$|^path$/i.test(name)),
);

/** For a plain `claude` with its config in `claudeDir`, whose mod finds this build's CLI in PATH. */
export function claudeEnv(claudeDir: string, env: Record<string, string> = {}): Record<string, string | undefined> {
  return {
    ...cleanEnv,
    PATH: `${dirname(BINARY)}${delimiter}${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: claudeDir,
    // Not a fake subscription token: with one, Claude Code asks Anthropic for the
    // organization's policy and, unanswered, refuses every request a mod makes.
    ANTHROPIC_API_KEY: "test-only",
    ...env,
  };
}

/** Best effort: Windows holds on to the files of a process for a while after it ends. */
export async function removeDir(dir: string) {
  for (let tries = 0; tries < 30; tries++) {
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch {
      await Bun.sleep(200);
    }
  }
}

/** Path of the auth store inside an isolated config `dir`. */
export function authStorePath(dir: string): string {
  return join(dir, "auth.json");
}

export interface ProxyHandle {
  proc: Subprocess;
  base: string;
  port: number;
}

/** Reserve an ephemeral port by binding a throwaway TCP listener to `0`. */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** Write a config file into a throwaway temp dir; returns its path. */
export function writeConfig(yml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "local-proxy-e2e-"));
  const path = join(dir, "config.yaml");
  writeFileSync(path, yml);
  return path;
}

/** Poll `GET /health` until the proxy responds 200 or the timeout elapses. */
export async function waitHealth(base: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(200);
  }
  throw new Error(`proxy did not become healthy at ${base}`);
}

/** Spawn the compiled proxy with a config file; waits for health. */
export async function startProxy(
  configYaml: string,
  requestedPort?: number,
  env: Record<string, string> = {},
  configPath?: string,
): Promise<ProxyHandle> {
  const port = requestedPort ?? (await findFreePort());
  // A caller can pass the same config path the CLI writes to, so `model` /
  // `account` selections hot-reload into the running proxy.
  const cfg = configPath ?? writeConfig(configYaml);
  const proc = spawn([BINARY, "serve", "--config", cfg, "--port", String(port)], {
    stdout: "ignore",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitHealth(base);
  } catch (e) {
    proc.kill();
    throw e;
  }
  return { proc, base, port };
}

/** Run the compiled CLI once, returning its combined output and exit code. */
export async function runCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exit: number; output: string; stdout: string; stderr: string }> {
  const p = spawn([BINARY, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  const exit = await p.exited;
  return { exit, output: stdout + stderr, stdout, stderr };
}

export function stopProxy(_h: ProxyHandle): void {
  try {
    _h.proc.kill();
  } catch {
    // already dead
  }
  // best-effort: clear temp config dirs so the OS temp dir stays clean
  try {
    for (const name of readdirSync(tmpdir())) {
      if (name.startsWith("local-proxy-e2e-")) {
        try {
          rmSync(join(tmpdir(), name), { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

export async function get(
  base: string,
  path: string,
  headers: Record<string, string> = {},
  timeoutMs = 30000,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function postJson(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  timeoutMs = 120000,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function readBody(res: Response): Promise<string> {
  return res.text();
}

/** POST with retry on 429/5xx (free upstream models rate-limit easily). */
export async function postJsonRetry(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  opts: { attempts?: number; timeoutMs?: number } = {},
): Promise<Response> {
  const attempts = opts.attempts ?? 4;
  const timeoutMs = opts.timeoutMs ?? 120000;
  let last: Response | undefined;
  for (let i = 0; i < attempts; i++) {
    const r = await postJson(base, path, body, headers, timeoutMs);
    if (r.status === 429 || r.status >= 500) {
      last = r;
      await Bun.sleep(1000 * (i + 1) + Math.random() * 500);
      continue;
    }
    return r;
  }
  return last!;
}

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

export interface SseFrame {
  event?: string;
  data: string;
}

export function parseSse(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const chunk of text.split("\n\n")) {
    let event: string | undefined;
    let data = "";
    for (const line of chunk.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        data = (data ? data + "\n" : "") + line.slice("data:".length).trimStart();
      }
    }
    if (data) frames.push({ event, data });
  }
  return frames;
}

export const eventNames = (frames: SseFrame[]): string[] =>
  frames.filter((f) => f.event).map((f) => f.event!);

export function framesJson(frames: SseFrame[], event?: string): unknown[] {
  return frames
    .filter((f) => f.event === event)
    .map((f) => JSON.parse(f.data));
}

export function frameData(frames: SseFrame[], event: string): string[] {
  return frames.filter((f) => f.event === event).map((f) => f.data);
}
