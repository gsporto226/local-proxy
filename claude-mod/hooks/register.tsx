import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, Hook, Register } from 'claude-code'

import { isMenuRow, menuSettings, parseSettings, PROXY_ID } from './menu-settings'
import type { CatalogModel } from './menu-settings'
import type { AccountUsageResult, CacheDiagnostic, ProxyAccount, ProxyCacheStats, ProxyMenu, ProxyPending, ProxyRateLimits, ProxyState, ProxyStats, ProxyStatsWindow, ProxyStatus, ProxyStatusline } from '../types'

type $ = EngineInterface

const PANE = 'proxy'
const TABS = ['Status', 'Accounts', 'Usage', 'Logs', 'Config'] as const
const KEY_COLS = 18
const BAR_COLS = 40
const REPO = 'gsporto226/local-proxy'
/**
 * The first proxy release this mod can route to, and the one "Install proxy"
 * installs. AGENTS.md ("Versão do proxy fixada no mod") says when to raise it.
 */
export const REQUIRED_PROXY = '0.32.0'
/** The contract this mod speaks with the proxy, `MOD_API` in src/lib.rs: both must report the same. */
export const MOD_API = 1
/** The first Claude Code that shows its own model requests to a mod. */
const ROUTING_SINCE = '2.1.321'
/** How the panel names each state. */
const STATES: Record<ProxyState, string> = {
  absent: 'not installed',
  installing: 'installing…',
  stopped: 'stopped',
  starting: 'starting…',
  running: 'running',
  incompatible: 'incompatible',
  error: 'error',
}

/** Block meter like Claude's /usage bars: eighths for a smooth edge. */
export function meter(pct: number, cols: number) {
  const eighths = Math.round((Math.min(100, Math.max(0, pct)) / 100) * cols * 8)
  const full = Math.floor(eighths / 8)
  const part = eighths % 8 ? ' ▏▎▍▌▋▊▉'[eighths % 8] : ''
  return '█'.repeat(full) + part + ' '.repeat(cols - full - (part ? 1 : 0))
}

/** Log text without ANSI escapes or other control characters: a Text refuses them. */
export const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')

const CACHE_DIAGNOSTICS: Record<CacheDiagnostic, string> = {
  missing_cache_control: "No cache marker",
  missing_session_key: "No session cache key",
  stable_prefix_changed: "Stable prompt prefix changed",
  model_changed: "Model changed",
  account_changed: "Account changed",
  cache_key_changed: "Cache key changed",
  telemetry_unavailable: "Cache telemetry unavailable",
  cache_miss_unknown: "Cache miss: cause unknown",
  cache_warming: "Cache write reported",
  upstream_error: "Upstream request failed",
}

export function cacheTokenText(cache: ProxyCacheStats | undefined) {
  if (cache?.read_tokens == null || cache.write_tokens == null || cache.uncached_tokens == null) {
    return "Token cache data unavailable · update local-proxy"
  }
  if (cache.read_percent == null) return "Token reuse n/a · no reported input token denominator"
  return `${Math.round(cache.read_percent)}% reused · ${compact(cache.read_tokens)} read · ${compact(cache.write_tokens)} written · ${compact(cache.uncached_tokens)} uncached`
}

const compact = (n: number) => new Intl.NumberFormat('en', { notation: 'compact' }).format(n)
export function fuzzyMatch(query: string, text: string) {
  const needle = query.toLowerCase().replace(/\s/g, '')
  if (!needle) return true
  let matched = 0
  for (const char of text.toLowerCase().replace(/\s/g, '')) {
    if (char === needle[matched]) matched += 1
    if (matched === needle.length) return true
  }
  return false
}

export function formatResetTime(raw: string | null, now = Date.now()) {
  if (!raw) return undefined
  const timestamp = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw)
  if (!Number.isFinite(timestamp)) return undefined
  const dateTime = new Date(timestamp).toLocaleString([], {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  })
  const minutes = Math.ceil(Math.abs(timestamp - now) / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const remainingMinutes = minutes % 60
  const duration = [days ? `${days}d` : '', hours ? `${hours}h` : '', remainingMinutes ? `${remainingMinutes}m` : '']
    .filter(Boolean)
    .join(' ') || '<1m'
  const relative = timestamp >= now ? `in ${duration}` : `${duration} ago`
  return `${dateTime} (${relative})`
}

export function providerOrder(accounts: readonly ProxyAccount[], pins: Readonly<Record<string, string>>) {
  const defaultProviders = new Set(accounts.filter(account => account.is_default).map(account => account.provider))
  const pinnedProviders = new Set(Object.keys(pins).filter(provider =>
    accounts.some(account => account.provider === provider && account.alias === pins[provider]),
  ))
  const rank = (provider: string) => pinnedProviders.has(provider) ? 0 : defaultProviders.has(provider) ? 1 : 2
  return [...new Set(accounts.map(account => account.provider))].sort((left, right) =>
    rank(left) - rank(right) || left.localeCompare(right),
  )
}
const WINDOWS: ProxyStatsWindow[] = ['session', 'day', 'week', 'month', 'all']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

/** `high (request) → sent as medium`: the client's level, then the upstream's when they differ. */
export function effortText(effort: { value: string; source: string; upstream: string | null } | null | undefined) {
  if (!effort) return '(unknown until the next request)'
  const sent = effort.upstream && effort.upstream !== effort.value ? ` → sent as ${effort.upstream}` : ''
  return `${effort.value} (${effort.source})${sent}`
}

const tab = atom({ plugin: 'local-proxy', key: 'tab' } as const, 'Accounts')
const status = atom({ plugin: 'local-proxy', key: 'status' } as const, null)
const sessionEffort = atom({ plugin: 'local-proxy', key: 'sessionEffort' } as const, null)
const accounts = atom({ plugin: 'local-proxy', key: 'accounts' } as const, [])
const models = atom({ plugin: 'local-proxy', key: 'models' } as const, [])
const pins = atom({ plugin: 'local-proxy', key: 'pins' } as const, {})
const win = atom({ plugin: 'local-proxy', key: 'window' } as const, 'session')
const stats = atom({ plugin: 'local-proxy', key: 'stats' } as const, null)
const usage = atom({ plugin: 'local-proxy', key: 'usage' } as const, [])
const rate = atom({ plugin: 'local-proxy', key: 'rate' } as const, null)
const logs = atom({ plugin: 'local-proxy', key: 'logs' } as const, [])
const confirm = atom({ plugin: 'local-proxy', key: 'confirm' } as const, null)
const error = atom({ plugin: 'local-proxy', key: 'error' } as const, null)
const proxyState = atom({ plugin: 'local-proxy', key: 'proxyState' } as const, 'stopped')
const routing = atom({ plugin: 'local-proxy', key: 'routing' } as const, false)
const bypassed = atom({ plugin: 'local-proxy', key: 'bypassed' } as const, false)
const menu = atom({ plugin: 'local-proxy', key: 'menu' } as const, { rows: 0, isStale: false })
const accountFilter = atom({ plugin: 'local-proxy', key: 'accountFilter' } as const, '')

// The proxy this session talks to: the one it was launched through, else the
// configured one once routing or the panel needed it. Undefined: none so far.
let origin: string | undefined
// The proxy Claude Code itself was pointed at (`launch`), once that is known:
// such a session already reaches it, so the mod must not reroute its requests.
let launched: Promise<string | undefined> | undefined
let originalContextWindow: string | undefined
let contextWindowApplied = false

async function syncContextWindow($: $) {
  const restore = async () => {
    if (contextWindowApplied) {
      await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', originalContextWindow)
      contextWindowApplied = false
    }
  }
  try {
    const model = await $.session.model()
    // A model left to Anthropic keeps Claude Code's own window.
    if (!model || (!(await isLaunched($)) && !(await isRouting($) && await proxyServes($, model)))) return await restore()
    const data = await api<{ context_window: unknown }>($, 'GET', `/admin/model-context?model=${encodeURIComponent(model)}`)
    const window = data.context_window
    if (typeof window !== 'number' || !Number.isSafeInteger(window) || window <= 0) return await restore()
    await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', String(window))
    contextWindowApplied = true
  } catch {
    // Do not carry another model's limit across an unavailable lookup.
    await restore().catch(() => {})
  }
}

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']

/** The proxy Claude Code was pointed at, if any; throws when that cannot be told. */
async function detect($: $) {
  // Base-URL launch sets ANTHROPIC_BASE_URL; forward launch (Code Mode) sets only HTTPS_PROXY.
  const raw = (await $.env.get('ANTHROPIC_BASE_URL')) || (await $.env.get('HTTPS_PROXY'))
  let url: URL
  try {
    url = new URL(raw ?? '')
  } catch {
    return undefined
  }
  if (!LOOPBACK.includes(url.hostname)) return undefined
  // `launch` also names its proxy's port: no need to ask, so no way to get it wrong.
  if (url.port && url.port === (await $.env.get('LOCAL_PROXY_PORT'))) return url.origin
  const r = await $.http.fetch(`${url.origin}/admin/status`, { method: 'GET', timeoutMs: 5000 }).catch(err => {
    // Nobody there, or a program that hangs up on a plain request. A timeout or
    // a refusal of Claude Code's own says nothing about who is there.
    if (/ECONNREFUSED|ECONNRESET|closed/i.test(messageOf(err))) return null
    throw new Error(`could not tell whether this session was launched through local-proxy: ${messageOf(err)}`)
  })
  // Only local-proxy answers with a version; another local gateway does not, nor always in JSON.
  try {
    return r?.ok && JSON.parse(r.text).version ? url.origin : undefined
  } catch {
    return undefined
  }
}

/** `detect`, settled once per load; a failure to tell is not kept, so the next call asks again. */
function ownProxy($: $) {
  return launched ??= detect($).then(at => {
    if (at) origin = at
    return at
  }, err => {
    launched = undefined
    throw err
  })
}
/** For what sends no model request, a session that cannot tell yet counts as not launched. */
const isLaunched = ($: $) => ownProxy($).then(Boolean, () => false)

/** Why the proxy cannot be used: the state the panel shows, and the cause with what to do. */
class Unavailable extends Error {
  constructor(readonly state: ProxyState, message: string) {
    super(message)
  }
}
/** A request of the mod's that got no answer: refused by Claude Code itself, or nobody there. */
function unanswered(err: unknown, otherwise: string) {
  const refused = /refused: (.+)/.exec(messageOf(err))?.[1]
  return refused ? new Unavailable('error', `Claude Code refused the mod's request: ${refused}`) : new Unavailable('stopped', otherwise)
}
const stateOf = (err: unknown): ProxyState => err instanceof Unavailable ? err.state : 'error'
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** The home folder, as the CLI sees it, and where the installer puts the binary in it. */
async function places($: $) {
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  const home = isWindows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')
  const dir = `${home}/.local/bin`
  return { isWindows, home, dir, installed: `${dir}/local-proxy${isWindows ? '.exe' : ''}` }
}

/**
 * Runs the CLI from PATH, else from where the installer puts it. In the home
 * folder unless told otherwise: the CLI takes a `config.yaml` where it runs as
 * its own, and the shared proxy's must not depend on the session's directory.
 */
async function cli($: $, args: readonly string[], timeoutMs: number, cwd?: string) {
  const { home, installed } = await places($)
  for (const command of home ? ['local-proxy', installed] : ['local-proxy']) {
    // Windows runs a missing path through a shell, whose error is localized text.
    if (command === installed && !(await $.fs.exists(installed).catch(() => false))) break
    try {
      return await $.process.run([command, ...args], { timeoutMs, ...(cwd ?? home ? { cwd: cwd ?? home } : {}) })
    } catch (err) {
      // The installed file exists: "not found" there is its loader, missing on this system.
      if (command === installed || !/ENOENT|not found/i.test(String(err))) throw new Unavailable('error', `could not run ${command}: ${messageOf(err)}`)
    }
  }
  throw new Unavailable('absent', 'local-proxy is not installed (looked in PATH and in ~/.local/bin); /proxy can install it')
}

/** `2.1.321` as one number; infinite for a version that does not read as a release. */
function release(version: string) {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  return parts ? Number(parts[1]) * 1e8 + Number(parts[2]) * 1e4 + Number(parts[3]) : Infinity
}

/** A debug build (`-dev`) is numbered after the last release but may hold the next one. */
const isNewEnough = (version: unknown) =>
  typeof version === 'string' && (version.endsWith('-dev') || release(version) >= release(REQUIRED_PROXY))
const tooOld = (what: string, fix = '') =>
  new Unavailable('incompatible', `${what} is too old: this mod needs ${REQUIRED_PROXY} or newer. Run \`local-proxy update\`${fix}`)

/**
 * Why this mod cannot talk to a proxy, if it cannot, naming the side to update.
 * `version` and `api` keep their place and meaning in every contract, so they
 * are read before anything else in an answer.
 */
function mismatch(what: string, { version, api }: { version?: unknown; api?: unknown }, fix?: string) {
  if (typeof api === 'number' && api > MOD_API) {
    return new Unavailable('incompatible', `this mod is too old for ${what}. Run \`claude plugin marketplace update local-proxy\` and \`claude plugin update local-proxy@local-proxy\`, then restart Claude Code`)
  }
  return isNewEnough(version) && api === MOD_API ? undefined : tooOld(what, fix)
}

/** The configured proxy's address and whether something answers there, from the CLI: the port is its to know. */
async function locate($: $) {
  const { exitCode, stdout, stderr } = await cli($, ['status', '--json'], 10_000)
  let report
  try {
    report = JSON.parse(stdout) ?? {}
  } catch {
    // A release from before `--json` rejects it by name.
    if (exitCode !== 0 && !stderr.includes('--json')) throw new Unavailable('error', plain(stderr).trim() || `local-proxy status: exit ${exitCode}`)
    throw tooOld('the installed local-proxy')
  }
  const wrong = mismatch(`the installed local-proxy ${report.version}`, report)
  if (wrong) throw wrong
  const url = new URL(report.address)
  // The routes the mod uses answer loopback peers only, and no one dials a LAN address from loopback.
  if (!LOOPBACK.includes(url.hostname)) {
    throw new Unavailable('error', `\`server.host\` in the local-proxy config is ${url.hostname}, where the proxy does not serve this mod. Set it to 127.0.0.1, or to 0.0.0.0 to serve your network too`)
  }
  return { origin: url.origin, isRunning: report.state === 'running' }
}

async function base($: $) {
  return origin ??= (await locate($)).origin
}

/** Whether the proxy at `at` serves `model`; throws when it cannot say. */
async function askRoute($: $, at: string, model: string): Promise<boolean> {
  const get = async (path: string) => {
    const r = await $.http.fetch(at + path, { method: 'GET', timeoutMs: 5000 })
      .catch(err => { throw unanswered(err, `nothing answers at ${at}; start it with \`local-proxy serve --background\``) })
    try { return JSON.parse(r.text) ?? {} } catch { return {} }
  }
  const answer = await get(`/admin/route?model=${encodeURIComponent(model)}`)
  const about = answer.version ? answer : await get('/admin/status')
  const wrong = about.version && mismatch(`the proxy at ${at} (${about.version})`, about, ', then `local-proxy stop`')
  if (!wrong && typeof answer.proxy === 'boolean') return answer.proxy
  throw wrong || new Unavailable('error', `another program answers at ${at}; change \`server.port\` in the local-proxy config`)
}

async function note($: $, state: ProxyState, message: string | null = null) {
  if (changed('proxyState', state)) await update($, proxyState, () => state)
  await update($, error, () => message)
}

// Starts and an install in flight: meanwhile a failed refresh says nothing new.
let starting = 0
let installing = false

/**
 * Makes sure the proxy is up, starting it if it is not, and returns its
 * address. `serve --background` returns once the shared proxy answers, whoever
 * started it, so the whole wait is a `$` call: a hook's own time (a
 * `$.clock.sleep`, another hook's promise) ends at 10 s.
 */
async function connect($: $): Promise<string> {
  if (installing) throw new Unavailable('installing', 'local-proxy is still being installed; try again once /proxy shows it running')
  starting++
  try {
    const found = await locate($)
    if (!found.isRunning) {
      await note($, 'starting')
      const { exitCode, stderr } = await cli($, ['serve', '--background'], 45_000)
      if (exitCode !== 0) throw new Unavailable('error', plain(stderr).trim() || `local-proxy serve: exit ${exitCode}`)
    }
    await askRoute($, found.origin, 'probe')
    await note($, 'running')
    return origin = found.origin
  } catch (err) {
    await note($, stateOf(err), messageOf(err))
    throw err
  } finally {
    starting--
  }
}

/** How to install the pinned release on this machine; undefined where none is published for it. */
async function installer($: $) {
  const [{ sysname, machine }, { isWindows, home, dir, installed }] = await Promise.all([$.session.machine(), places($)])
  if (!home || machine !== 'x86_64' || !(isWindows || sysname === 'Linux')) return undefined
  const tag = `v${REQUIRED_PROXY}`
  const script = `${$.plugin.root}/scripts/install.${isWindows ? 'ps1' : 'sh'}`
  return {
    tag,
    source: `https://github.com/${REPO}/releases/tag/${tag}`,
    target: isWindows ? installed.replaceAll('/', '\\') : installed,
    argv: isWindows
      // Paths travel in the environment, so none needs quoting. The catch keeps the message, without PowerShell's trace.
      ? ['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8; try { & $env:LOCAL_PROXY_INSTALL_SCRIPT -Repo $env:LOCAL_PROXY_REPO -Tag $env:LOCAL_PROXY_INSTALL_TAG -InstallDir $env:LOCAL_PROXY_INSTALL_DIR } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }']
      : ['bash', script, tag],
    // All set here: what the person's own environment says must not change what they confirmed.
    env: { LOCAL_PROXY_INSTALL_SCRIPT: script, LOCAL_PROXY_INSTALL_TAG: tag, LOCAL_PROXY_INSTALL_DIR: dir, LOCAL_PROXY_REPO: REPO, LOCAL_PROXY_SKIP_VERIFY: '' },
  }
}

async function askInstall($: $) {
  const plan = await installer($)
  if (plan) await ask($, {
    kind: 'install',
    label: `Install local-proxy ${plan.tag}`,
    detail: `This downloads it from ${plan.source}, checks its SHA256, writes ${plan.target} and starts it.`,
  })
}

/** Installs the pinned release, once the person confirmed it, and starts the proxy. */
export async function install($: $) {
  if (installing) return
  installing = true
  let target: string | undefined
  try {
    await note($, 'installing')
    // Another session may have installed it since the button was drawn: never replace a binary.
    if (await locate($).then(() => false, err => stateOf(err) === 'absent')) {
      const plan = await installer($)
      if (!plan) throw new Error('no binary is published for this machine')
      await note($, 'installing', `${plan.tag} to ${plan.target}`)
      const { exitCode, stderr } = await $.process.run(plan.argv, { env: plan.env, timeoutMs: 600_000 })
      if (exitCode !== 0) throw new Error(plain(stderr).trim() || `the installer ended with exit ${exitCode}`)
      target = plan.target
    }
  } catch (err) {
    return await note($, 'absent', `The install failed: ${messageOf(err)}`)
  } finally {
    installing = false
  }
  try {
    await connect($)
  } catch (err) {
    if (target) await note($, 'error', `${target} was installed but does not start: ${messageOf(err)}`)
  }
}

// Read from the store each time: another session may have changed it.
const isRouting = async ($: $) => (await $.store.get('routing')) === true

async function setRouting($: $, on: boolean) {
  try {
    await $.store.set('routing', on)
    await update($, routing, () => on)
    if (on && !(await isLaunched($))) {
      await connect($)
      await refresh($, true)
    }
    await syncContextWindow($)
  } catch (err) {
    await update($, error, () => messageOf(err))
  }
}

/** The proxy's address when `model` is its to answer; starts it if it is down, throws when it cannot say. */
async function proxyServes($: $, model: string): Promise<string | undefined> {
  if (origin) {
    const at = origin
    try {
      return await askRoute($, at, model) ? at : undefined
    } catch (err) {
      // It may have stopped, or come back on another port.
      if (stateOf(err) !== 'stopped') throw err
    }
  }
  const at = await connect($)
  return await askRoute($, at, model) ? at : undefined
}

/** Answers a model request in the proxy's place. A 400 is shown as is and not retried. */
function failure(message: string) {
  return { value: {
    status: 400,
    ok: false,
    headers: { 'content-type': 'application/json' },
    text: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `local-proxy: ${message}.` } }),
  } }
}
const refusal = (cause: string, advice = 'to go there directly, turn routing off in /proxy') =>
  failure(`${cause}. This request was not sent to Anthropic; ${advice}`)

/**
 * The proxy model in a request Anthropic could only answer with "not found":
 * any id not Claude's own (`claude-...`). Claude Code sends full ids, never `opus` or `sonnet`.
 */
function proxyModel(body: unknown) {
  try {
    const { model } = JSON.parse(String(body))
    if (typeof model !== 'string') return undefined
    const bare = model.replace(PROXY_ID, '')
    return bare !== model || bare.includes('/') || !/^claude/i.test(bare) ? bare : undefined
  } catch {
    return undefined
  }
}

// Whether any request of Claude Code's own reached this module: proof that nothing withholds them.
let sawRequest = false

/** Why routing cannot work in this session, whatever the switch says; undefined when nothing is known against it. */
async function obstacle($: $): Promise<string | undefined> {
  if (await isLaunched($)) return undefined
  const { version } = await $.session.version().catch(() => ({ version: '' }))
  if (release(version) < release(ROUTING_SINCE)) return `Claude Code ${version} is too old for routing, which needs ${ROUTING_SINCE} or newer. Update it with \`claude update\`.`
  if (await read($, bypassed)) return 'Routing has no effect here: the model requests of this session do not reach this mod. An organization that manages Claude Code (managed settings, Team or Enterprise login) keeps them from personal mods; another mod that answers them first does too.'
  return undefined
}

const MODEL_REQUEST = /^https:\/\/api\.anthropic\.com(\/v1\/messages(?:\/count_tokens)?(?:\?.*)?)$/

/**
 * With routing on, sends Claude Code's own model requests to the proxy when it
 * serves their model. One it should get but cannot is refused, never passed on.
 */
export const route: Hook<'http.fetch'> = async ($, e, next) => {
  if (next.origin.plugin === 'engine') sawRequest = true
  const path = next.origin.plugin === 'engine' && MODEL_REQUEST.exec(e.url)?.[1]
  if (!path) return next(e)
  let at: string | undefined
  let sessionId = ''
  try {
    const isOn = await isRouting($)
    const model = proxyModel(e.init?.body)
    // Asked only when the answer matters: no trouble in telling holds up any other request.
    if ((isOn || model) && !(await ownProxy($))) {
      if (!isOn) return refusal(`${model} is a proxy model and routing is off`, 'turn routing on in /proxy (or `/proxy routing on`), or pick a Claude model in /model')
      at = await proxyServes($, JSON.parse(String(e.init?.body)).model)
      sessionId = await $.session.id()
    }
  } catch (err) {
    return refusal(messageOf(err))
  }
  if (!at) return next(e)
  // The engine keeps credentials to Anthropic's own origin; send no placeholder.
  const headers = Object.fromEntries(Object.entries(e.init?.headers ?? {}).filter(([, value]) => !value.includes('[redacted]')))
  try {
    return await next({ url: `${at}/mod${path}`, init: { ...e.init, compress: undefined, headers: {
      ...headers,
      'x-local-proxy-mod': '1',
      // Withheld with the credentials, and the key to this session's account, stats and OpenAI cache.
      'x-claude-code-session-id': sessionId,
    } } })
  } catch (err) {
    if (next.signal.aborted) throw err
    // Left to itself Claude Code would send it again, and the proxy may have acted on it already.
    return failure(`the proxy at ${at} went away before it answered: ${messageOf(err)}. It may have received this request, so it was not sent again. Send your message again to retry`)
  }
}

async function settingsPath($: $) {
  const dir = await $.env.get('CLAUDE_CONFIG_DIR')
  if (dir) return `${dir}/settings.json`
  const { home } = await places($)
  if (!home) throw new Error('could not find your Claude Code settings: no home folder')
  return `${home}/.claude/settings.json`
}

/** Rewrites the person's settings whole or not at all: a temporary file takes their place in one step. */
async function writeMenu($: $, catalog: readonly CatalogModel[]) {
  const path = await settingsPath($)
  try {
    const stat = (await $.fs.exists(path)) ? await $.fs.stat(path, { resolve: true }) : undefined
    if (stat && (stat.kind !== 'file' || !stat.realPath)) throw new Error('it is not a readable file')
    // A linked settings.json (dotfiles) stays a link; its target is what changes.
    const target = stat?.realPath ?? path
    const version = async () => (await $.fs.exists(target)) ? (await $.fs.stat(target)).version : 0
    const before = await version()
    const text = before ? await $.fs.read(target) : '{}'
    const next = menuSettings(text, catalog)
    if (next === text) return
    const draft = `${target}.local-proxy-${await $.session.id()}.tmp`
    try {
      // A file `$.fs` creates is its owner's alone (0600), so this never opens the settings to others.
      await $.fs.write(draft, next)
      // ponytail: a writer between this look and the rename loses its change; settings.json has no lock to take.
      if ((await version()) !== before) throw new Error('it was changed meanwhile; try again')
      await $.fs.rename(draft, target)
    } catch (err) {
      await $.fs.remove(draft).catch(() => {})
      throw err
    }
  } catch (err) {
    throw new Error(`${path} was not changed: ${messageOf(err)}`)
  }
}

const fetchCatalog = async ($: $) => {
  const r = await $.http.fetch(`${await base($)}/v1/models`, { method: 'GET', headers: { 'anthropic-version': '2023-06-01' }, timeoutMs: 5000 })
  const models = r.ok ? JSON.parse(r.text).data as CatalogModel[] | undefined : undefined
  if (!models?.length) throw new Error('the proxy lists no models')
  return models
}

/** Re-reads the mod's `/model` rows; an unreadable file or catalog only leaves them unknown. */
async function readMenu($: $) {
  let value: ProxyMenu = { rows: 0, isStale: false }
  try {
    const text = await $.fs.read(await settingsPath($))
    const rows = parseSettings(text).options.filter(isMenuRow).length
    const catalog = rows ? await fetchCatalog($).catch(() => undefined) : undefined
    value = { rows, isStale: !!catalog && menuSettings(text, catalog) !== text }
  } catch { /* no settings yet, or none the mod can read: a press says why */ }
  await update($, menu, () => value)
}

async function setMenu($: $, on: boolean) {
  try {
    await writeMenu($, on ? await fetchCatalog($) : [])
    await update($, error, () => null)
  } catch (err) {
    await update($, error, () => messageOf(err))
  }
  await readMenu($)
}

async function askMenu($: $) {
  try {
    await ask($, {
      kind: 'menu',
      label: `Add ${(await fetchCatalog($)).length} proxy models to the /model menu`,
      detail: `This adds one modelPicker row per model to ${await settingsPath($)}. Your other settings and rows and the built-in models stay. The rows need routing on; you can remove them here.`,
    })
  } catch (err) {
    await update($, error, () => messageOf(err))
  }
}

async function api<T>($: $, method: string, path: string, body?: unknown): Promise<T> {
  const at = await base($)
  const r = await $.http.fetch(at + path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  }).catch(err => { throw unanswered(err, `nothing answers at ${at}`) })
  const data = r.text ? JSON.parse(r.text) : null
  if (!r.ok) throw new Error(data?.error ?? `HTTP ${r.status}`)
  return data as T
}


/**
 * The effort the proxy actually sent upstream for this session, from its own
 * store (`/admin/session/:id`); the translation to the upstream's levels is
 * the proxy's, so the panel never re-derives it.
 */
async function sentEffortFor($: $, sessionId: string, model: string | null): Promise<string | null> {
  if (!sessionId || !model) return null
  try {
    const data = await api<{ effort: string | null }>($, 'GET', `/admin/session/${encodeURIComponent(sessionId)}`)
    return data.effort
  } catch {
    return null
  }
}

// Every atom write redraws its readers; skip writes that would not change anything.
// (Atoms must be named at each read/update call, so this is a check, not a wrapper.)
const last = new Map<string, string>()
function changed(key: string, value: unknown) {
  const json = JSON.stringify(value)
  if (last.get(key) === json) return false
  last.set(key, json)
  return true
}

/**
 * Re-reads what the panel and status line show; marks the proxy down on failure.
 * `full` adds accounts and models (config + vault reads), which only change on
 * open or after a write, so request events skip them.
 */
async function refresh($: $, full = false) {
  try {
    if (!(await isLaunched($))) await askRoute($, await base($), 'probe')
    const sid = await $.session.id()
    const selectedWindow = await read($, win)
    const statsPath = selectedWindow === 'session'
      ? `/admin/stats?since=session&session_id=${encodeURIComponent(sid)}`
      : `/admin/stats?since=${selectedWindow}`
    const [st, rl, s, sess, acc, mod, accountUsage] = await Promise.all([
      api<ProxyStatus>($, 'GET', '/admin/status'),
      api<ProxyRateLimits>($, 'GET', '/admin/rate-limits'),
      api<ProxyStats>($, 'GET', statsPath),
      api<{ account: Record<string, string> | null }>($, 'GET', `/admin/session/${sid}`),
      full ? api<ProxyAccount[]>($, 'GET', '/admin/accounts') : undefined,
      full ? api<string[]>($, 'GET', '/admin/models') : undefined,
      full ? api<AccountUsageResult[]>($, 'GET', '/admin/account-usage') : undefined,
    ])
    if (changed('status', st)) await update($, status, () => st)
    if (changed('rate', rl)) await update($, rate, () => rl)
    if (changed('stats', s)) await update($, stats, () => s)
    if (changed('pins', sess.account ?? {})) await update($, pins, () => sess.account ?? {})
    if (acc && changed('accounts', acc)) await update($, accounts, () => acc)
    if (mod && changed('models', mod)) await update($, models, () => mod)
    if (accountUsage && changed('usage', accountUsage)) await update($, usage, () => accountUsage)
    await note($, 'running')
  } catch (err) {
    if (changed('status', null)) await update($, status, () => null)
    if (!starting && !installing) await note($, stateOf(err), messageOf(err))
  }
  await statusLine($)
}

// Request events arrive per proxied call (several per turn); coalesce them.
let pending: Promise<void> | undefined
function refreshSoon($: $) {
  pending ??= $.clock.sleep(1500).then(() => {
    pending = undefined
    return refresh($)
  })
  return pending
}

// Terminal dimensions from the band's last drawing; the pane requests 90%.
let screenRows = 40
let screenColumns = 120
// Set once the pane has held the keyboard; losing it after that closes the pane.
let hadFocus = false
let interactive = false

// Published under id 'local-proxy' via `$.statusline.publish` for a status line mod to render.
async function statusLine($: $) {
  if (!origin || !((await isLaunched($)) || (await isRouting($)))) return
  const [u, modelId, effort, rl, acc, pinned, sid] = await Promise.all([
    $.session.usage(),
    $.session.model(),
    read($, sessionEffort),
    read($, rate),
    read($, accounts),
    read($, pins),
    $.session.id(),
  ])
  const sentEffort = await sentEffortFor($, sid, effort?.model ?? modelId ?? null)
  const usageRate = (kind: string) => u.rateLimits.find(r => r.kind === kind)?.percentUsed ?? null
  const model = modelId?.replace(PROXY_ID, '') ?? null
  const currentEffort = effort?.model === modelId ? { ...effort, upstream: sentEffort ?? effort.upstream } : null
  const provider = model?.split('/')[0]
  const alias = provider && (pinned[provider] ?? acc.find(a => a.provider === provider && a.is_default)?.alias)
  const value: ProxyStatusline = {
    model,
    effort: currentEffort?.value ?? null,
    effortSource: currentEffort?.source ?? null,
    account: provider && alias ? { provider, alias } : null,
    contextPercent: u.context.percent ?? null,
    contextTokens: u.context.tokens ?? null,
    contextWindow: u.context.window ?? null,
    rate5h: rl?.h5 ?? usageRate('five_hour'),
    rateWeek: rl?.week ?? usageRate('seven_day'),
    rateMonth: usageRate('monthly'),
    thinking: currentEffort ? { requested: currentEffort.value, upstream: currentEffort.upstream } : null,
  }
  if (changed('statusline', value)) {
    try { await $.statusline.publish({ id: 'local-proxy', values: value }) }
    catch { /* the statusline mod is optional */ }
  }
}

async function selectSession($: $, command: 'model' | 'effort', value: string) {
  const result = await $.command.run({ command, args: value, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: screenColumns } })
  await selectionChanged($, command, value)
  await refresh($)
  await $.ui.invalidate('ui.render')
  return result
}

async function selectionChanged($: $, command: 'model' | 'effort', value: string) {
  const model = await $.session.model()
  await update($, sessionEffort, () => command === 'effort' && model && EFFORTS.includes(value) ? { model, value, source: 'selection', upstream: null } : null)
  if (command === 'model') await syncContextWindow($)
  await statusLine($)
}

// ponytail: the runtime has no streaming HTTP; SSE rides a `curl -sN` child via $.process.spawn.
let streaming = false
async function stream($: $) {
  if (streaming) return
  streaming = true
  try {
    let buf = ''
    for await (const { text } of $.process.spawn({ argv: ['curl', '-sN', `${await base($)}/admin/events`] })) {
      buf += text.replace(/\r/g, '')
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const ev = /^event: ?(.*)$/m.exec(block)?.[1]
        const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
        if (data) await onEvent($, ev ?? 'message', JSON.parse(data))
      }
    }
  } catch {
    // curl missing or proxy gone: the tick retries
  } finally {
    streaming = false
  }
}

async function onEvent($: $, ev: string, data: any) {
  if (ev === 'log') return update($, logs, l => [...l, plain(String(data.line))].slice(-500))
  if (ev === 'request') return void refreshSoon($).catch(() => {})
  if (ev === 'config') await update($, status, s => (s ? { ...s, model: data.model, effort: data.effort } : s))
  else if (ev === 'rate_limits' && changed('rate', data)) await update($, rate, () => data as ProxyRateLimits)
  await statusLine($)
}

async function tick($: $) {
  if (streaming) return
  // Proxy down: one cheap status probe per tick; the full read happens once it is up.
  await refresh($)
  if (await read($, status)) {
    await refresh($, true)
    const l = await api<{ lines: string[] }>($, 'GET', '/admin/logs?n=200').catch(() => null)
    if (l?.lines) await update($, logs, () => l.lines.map(plain))
    void stream($)
  }
}

/** Runs an admin call from a press, then re-reads; errors land in the panel. */
async function act($: $, method: string, path: string, body?: unknown) {
  try {
    await api($, method, path, body)
  } catch (err) {
    await update($, error, () => String(err))
    return
  }
  await refresh($, true)
}

/** Asks for confirmation with Cancel in focus: a second Enter must not confirm. */
async function ask($: $, p: ProxyPending) {
  await update($, confirm, () => p)
  await $.ui.focus({ requestId: PANE, key: 'confirm-no' }).catch(() => {})
}

/** The newest lines that fit in `rows` once each wraps at `columns`. */
export function tailFit(lines: readonly string[], rows: number, columns: number): string[] {
  const out: string[] = []
  for (let i = lines.length - 1, used = 0; i >= 0; i--) {
    used += Math.max(1, Math.ceil(lines[i].length / Math.max(1, columns)))
    if (used > rows && out.length) break
    out.unshift(lines[i])
  }
  return out
}

/** Uses Claude Code's question dialog for a menu with any number of choices. */
async function choose($: $, question: string, choices: readonly string[]): Promise<string | undefined> {
  if (choices.length <= 2) {
    const answer = await $.ui.ask(question, choices.length ? choices : ['Cancel', 'Back']).catch(() => '')
    return choices.includes(answer) ? answer : undefined
  }
  // AskUserQuestion caps each page at four choices. Reserve one for More/Done.
  for (let start = 0; start < choices.length; start += 3) {
    const page = choices.slice(start, start + 3)
    const hasMore = start + 3 < choices.length
    const answer = await $.ui.ask(question, [...page, hasMore ? 'More…' : 'Cancel']).catch(() => '')
    if (page.includes(answer)) return answer
    if (!hasMore || answer !== 'More…') return undefined
  }
  return undefined
}

export const register: Register = (on, options) => {
  // $.statusline is the statusline mod's noun and optional at load: declaring
  // it is a contract for the call, not a claim to provide it. This step adds
  // nothing, so the fold stays free for the statusline mod to add $.statusline.
  on('engine.create', async ($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    interactive = e.isInteractive
    launched = origin = undefined
    await isLaunched($)
    const isOn = await isRouting($).catch(() => false)
    await update($, routing, () => isOn)
    // Headless with no proxy in play: nothing to offer, so no command either.
    if (!origin && !isOn && !interactive) return next(e)
    originalContextWindow = await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')
    contextWindowApplied = false
    if (origin) await syncContextWindow($)
    await $.command.register({
      name: 'proxy',
      description: 'local-proxy: no args opens the panel; otherwise runs the CLI (e.g. /proxy account)',
      immediate: true,
    })
    // `-p` and SDK runs draw nothing (no panel, no status row): polling the
    // proxy there only delays their exit (e2e/claude-mod.test.ts pins this).
    if (interactive) {
      // Background work: a failure (proxy gone, module reloading) waits for the next tick.
      // Until something locates the proxy there is nothing to poll.
      const quietTick = () => { if (origin) void tick($).catch(() => {}) }
      quietTick()
      $.clock.every(5000, quietTick)
      if (!origin && isOn) void connect($).then(() => syncContextWindow($)).then(quietTick).catch(() => {})
    } else if (!origin && isOn) {
      // The first request follows at once and would wait anyway. A failure is
      // told by the panel and by each refused request.
      await connect($).then(() => syncContextWindow($)).catch(() => {})
    }

    return next(e)
  })

  on('http.fetch', route).catch(($, e, next) => next.called ? next(e) : refusal('the routing hook failed'))

  on('turn.complete', async ($, e, next) => {
    if (origin && interactive) await statusLine($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (origin) await syncContextWindow($)
    if (origin || interactive) {
      hadFocus = false
      await $.ui.close({ id: PANE })
    }
    return next(e)
  })

  on('command.run', { command: 'model' }, async ($, e, next) => {
    const result = await next(e)
    if (origin) await selectionChanged($, 'model', e.args.trim())
    return result
  })

  on('command.run', { command: 'effort' }, async ($, e, next) => {
    const result = await next(e)
    if (origin) await selectionChanged($, 'effort', e.args.trim())
    return result
  })

  on('turn.step', async function* ($, e, next) {
    if (origin && !e.agentId) {
      const model = await $.session.model()
      // e.effort is what the client asked for; the proxy stores what it sent
      // (after translating to the upstream's levels) for /admin/session.
      await update($, sessionEffort, () => model && e.effort != null
        ? { model, value: String(e.effort), source: 'request', upstream: null }
        : null)
      await statusLine($)
    }
    const result = yield* next(e)
    // Answered by a model, so a request went out: this module saw it, or never will.
    if (result?.usage && changed('bypassed', !sawRequest)) await update($, bypassed, () => !sawRequest)
    return result
  })

  on('command.run', { command: 'proxy' }, async ($, e) => {
    // ponytail: whitespace split, no quoting; port exec::parse_args if quoted args show up
    const args = e.args.trim().split(/\s+/).filter(Boolean)
    if (args.length === 0) {
      try {
        // The config may have moved it since; a launched session's stays put.
        if (!(await isLaunched($))) origin = undefined
        const isOn = await isRouting($)
        await update($, routing, () => isOn)
        await refresh($, true)
        if (!(await isLaunched($))) await readMenu($)
        // Nothing to list without a proxy: open where it can be started.
        if (!(await read($, status))) await update($, tab, () => 'Status')
        // Focused, so digits and Enter go to the panel, not the prompt; Esc closes it.
        hadFocus = false
        await $.ui.open({
          id: PANE,
          title: 'local-proxy',
          focus: true,
          closeOnEscape: true,
          rows: Math.floor(screenRows * 0.9),
          columns: Math.floor(screenColumns * 0.9),
        })
        return { text: '' }
      } catch (err) {
        return { text: `local-proxy panel failed to open: ${String(err)}` }
      }
    }
    try {
      if ((args[0] === 'model' || args[0] === 'effort') && args.length <= 2) {
        const field = args[0]
        const value = args[1]
        if (!value) {
          const model = await $.session.model()
          const effort = await read($, sessionEffort)
          return { text: field === 'model' ? model ?? '(Claude Code default)' : effort?.model === model ? effortText(effort) : '(unknown until the next request)' }
        }
        const argument = value === 'clear' ? field === 'model' ? 'default' : 'auto' : value
        $.clock.after(0, async () => {
          try { await selectSession($, field, argument) }
          catch (err) { await update($, error, () => `Session ${field} change failed: ${String(err)}`) }
        })
        return { text: `Changing session ${field} to ${argument}.` }
      }
      if (args[0] === 'routing') {
        if (args.length > 2 || (args[1] && args[1] !== 'on' && args[1] !== 'off')) return { text: 'Usage: /proxy routing [on|off].' }
        if (args[1]) await setRouting($, args[1] === 'on')
        return { text: [`Routing is ${(await isRouting($)) ? 'on' : 'off'}.`, await obstacle($)].filter(Boolean).join(' ') }
      }
      if (args[0] === 'default' && (args[1] === 'model' || args[1] === 'effort') && args.length <= 3) {
        const field = args[1]
        if (!args[2]) {
          const defaults = await api<ProxyStatus>($, 'GET', '/admin/status')
          return { text: `Proxy default ${field}: ${defaults[field] ?? '(unset)'}` }
        }
        const result = await api<{ message: string }>($, 'PUT', `/admin/${field}`, { [field]: args[2] === 'clear' ? null : args[2] })
        await refresh($, true)
        return { text: result.message }
      }
      if (args[0] === 'model' || args[0] === 'effort' || args[0] === 'default') return { text: 'Usage: /proxy model|effort [value|clear], or /proxy default model|effort [value|clear].' }
      // `launch` read the config from the directory it was run in; the CLI must edit that same one.
      const { exitCode, stdout, stderr } = await cli($, args, 60_000, (await isLaunched($)) ? await $.session.root() : undefined)
      const out = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n')
      return { text: exitCode === 0 ? out || '(no output)' : `${out}\n(exit ${exitCode})` }
    } catch (err) {
      return { text: `local-proxy failed to run: ${messageOf(err)}` }
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.viewport) {
      screenRows = e.viewport.rows
      screenColumns = e.viewport.columns
    }
    return next(e)
  })

  // The panel: a pane opened focused by `/proxy`, closed by Esc or the next prompt.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    // Like a popup: clicking or ctrl+x tab away from it closes it.
    if (e.props.isFocused) hadFocus = true
    else if (hadFocus) {
      hadFocus = false
      void $.ui.close({ id: PANE }).catch(() => {})
    }
    const { Box, Text, Button, Input } = $.ui.resolve(e) as Elements['terminal']
    const [current, latest, err, pending, isOn, state, inMenu] = await Promise.all([read($, tab), read($, status), read($, error), read($, confirm), read($, routing), read($, proxyState), read($, menu)])
    const st = state === 'running' ? latest : null
    const rows = Math.max(3, e.props.scroll.bodyRows - 6)

    // Match Claude Code's compact tab strip and highlighted active tab.
    const header = (
      <Box flexDirection="row" gap={1}>
        <Text bold color="claude">local-proxy</Text>
        {TABS.map(t => (
          <Box key={`tab-bg-${t}`} paddingX={1} backgroundColor={t === current ? 'claude' : undefined}>
            <Button
              key={`tab-${t}`}
              label={t}
              plain
              dimColor={t !== current}
              autoFocus={t === current ? true : undefined}
              onPress={() => update($, tab, () => t)}
            />
          </Box>
        ))}
      </Box>
    )
    const blocked = await obstacle($)
    const routingRow = (await isLaunched($))
      ? <Text dimColor>This session was launched through the proxy.</Text>
      : (
        <Box flexDirection="column">
          <Button key="routing" label={`Routing: ${isOn ? 'on' : 'off'}`} onPress={() => setRouting($, !isOn)} />
          {blocked && <Text color="warning">{blocked}</Text>}
          <Text dimColor>{isOn ? 'Models the proxy serves go through it, in every session.' : 'Turn on to use the proxy models from a plain `claude`.'}</Text>
          <Box flexDirection="row" gap={1}>
            <Button key="menu" label={`Proxy models in /model: ${inMenu.rows || 'off'}`} onPress={() => inMenu.rows ? setMenu($, false) : askMenu($)} />
            {inMenu.rows > 0 && <Button key="menu-update" label="Update list" plain onPress={() => setMenu($, true)} />}
          </Box>
          {inMenu.isStale && <Text color="warning">The proxy catalog changed since the /model list was written.</Text>}
          {inMenu.rows > 0 && !isOn && <Text color="warning">Those models need routing on.</Text>}
        </Box>
      )
    const kv = (k: string, v: unknown) => (
      <Box key={`kv-${k}`} flexDirection="row">
        <Box width={KEY_COLS}>
          <Text dimColor>{k}</Text>
        </Box>
        <Text>{v as string}</Text>
      </Box>
    )
    const bar = (label: string, p: number | null | undefined) => (
      <Box key={`bar-${label}`} flexDirection="column">
        <Text bold>{label}</Text>
        {p == null ? (
          <Text dimColor>no data yet</Text>
        ) : (
          <Text>
            <Text color={p >= 90 ? 'error' : p >= 70 ? 'warning' : 'claude'}>{meter(p, BAR_COLS)}</Text>
            {'  '}
            {Math.round(p)}% used
          </Text>
        )}
      </Box>
    )
    const cacheRateText = (cache: ProxyCacheStats | undefined, requests: number) => {
      if (!cache) return 'cache data unavailable · update local-proxy'
      const coverage = cache.coverage_percent == null ? 'n/a' : `${Math.round(cache.coverage_percent)}%`
      if (cache.rate_percent == null) {
        return `cache n/a · ${cache.reported_requests}/${requests} reported · ${coverage} coverage`
      }
      return `cache ${Math.round(cache.rate_percent)}% · ${cache.hit_requests}/${cache.reported_requests} hits · ${coverage} coverage`
    }

    let body
    if (pending) {
      body = (
        <Box flexDirection="column" gap={0}>
          <Text bold>{pending.label}?</Text>
          {pending.kind !== 'call' && <Text>{pending.detail}</Text>}
          <Box flexDirection="row" gap={2}>
            <Button
              key="confirm-yes"
              label="Confirm"
              variant="primary"
              onPress={async () => {
                await update($, confirm, () => null)
                if (pending.kind === 'menu') await setMenu($, true)
                else if (pending.kind === 'install') {
                  await install($)
                  if (origin) await tick($)
                }
                else await act($, pending.method, pending.path, pending.body)
                await $.ui.invalidate('ui.render')
              }}
            />
            <Button key="confirm-no" label="Cancel" autoFocus onPress={() => update($, confirm, () => null)} />
          </Box>
        </Box>
      )
    } else if (current === 'Status') {
      const [acc, pinned, modelId, effort] = await Promise.all([read($, accounts), read($, pins), $.session.model(), read($, sessionEffort)])
      const active = Object.entries(pinned).map(([p, a]) => `${p}/${a} (pinned)`)
      const defaults = acc.filter(a => a.is_default && !pinned[a.provider]).map(a => `${a.provider}/${a.alias}`)
      // A `-p` or SDK run has no person at the prompt: it only says how.
      const canInstall = state === 'absent' && interactive && (await installer($))
      body = st ? (
        <Box flexDirection="column">
          <Button key="refresh" label="Refresh" plain autoFocus onPress={() => tick($)} />
          {kv('Proxy', <Text color="success">● running</Text>)}
          {kv('Version', st.version)}
          {kv('Address', origin ? new URL(origin).host : `127.0.0.1:${st.port}`)}
          {kv('PID', st.pid)}
          {kv('Session model', modelId?.replace(PROXY_ID, '') ?? '(Claude Code default)')}
          {kv('Session effort', effort?.model === modelId ? effortText(effort) : '(unknown until the next request)')}
          {kv('Proxy default model', st.model ?? '(first available)')}
          {kv('Proxy default effort', st.effort ?? '(client decides)')}
          {kv('Accounts', [...active, ...defaults].join(', ') || '(none)')}
          {routingRow}
        </Box>
      ) : (
        <Box flexDirection="column" gap={0}>
          <Text>
            <Text color={state === 'starting' || state === 'installing' ? 'warning' : 'error'}>● {STATES[state]}</Text> <Text dimColor>{err ?? ''}</Text>
          </Text>
          {state === 'absent' && (canInstall
            ? <Button key="install" label="Install proxy" variant="primary" onPress={() => askInstall($)} />
            : <Text>{interactive ? 'No binary is published for this machine. Install it with `cargo install local-proxy`' : 'Install it from a `claude` opened in a terminal, or by hand'}: https://github.com/{REPO}#install</Text>)}
          {(state === 'stopped' || state === 'error') && (
            <Button
              key="start"
              label="Start proxy"
              variant="primary"
              onPress={async () => {
                await connect($).catch(() => {})
                if (origin) await tick($)
              }}
            />
          )}
          {routingRow}
        </Box>
      )
    } else if (current === 'Accounts') {
      const [acc, pinned, sid, quota, proxyStats, filter, selectedWindow] = await Promise.all([
        read($, accounts),
        read($, pins),
        $.session.id(),
        read($, usage),
        read($, stats),
        read($, accountFilter),
        read($, win),
      ])
      const sessionScopeMatches = selectedWindow !== 'session'
        || proxyStats == null
        || (proxyStats.scope?.kind === 'session' && proxyStats.scope.session_id === sid)
      const visible = acc.filter(a => fuzzyMatch(filter, `${a.provider}/${a.alias}`))
      const providers = providerOrder(acc, pinned).filter(provider => visible.some(a => a.provider === provider))
      const focusFilter = () => $.ui.focus({ requestId: PANE, key: 'account-filter' })
      body = (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={1}>
            <Input
              key="account-filter"
              label="Search"
              placeholder="Filter providers or accounts"
              value={filter}
              onInput={value => update($, accountFilter, () => value)}
              onSubmit={value => update($, accountFilter, () => value)}
            />
            <Button key="filter-focus" label="Filter" hotkey="f" plain onPress={focusFilter} />
            <Button key="usage-refresh" label="Refresh quotas" plain onPress={() => refresh($, true)} />
          </Box>
          <Text dimColor>Use for this session changes only the current Claude Code session.</Text>
          {acc.length === 0 && <Text dimColor>No accounts. Run `local-proxy connect` in a terminal.</Text>}
          {acc.length > 0 && visible.length === 0 && <Text dimColor>No matching accounts.</Text>}
          {providers.map(provider => (
            <Box key={`provider-${provider}`} flexDirection="column">
              <Text bold color="claude">{provider}</Text>
              {visible.filter(a => a.provider === provider).map(a => {
                const isPinned = pinned[a.provider] === a.alias
                const id = `${a.provider}/${a.alias}`
                const accountUsage = quota.find(entry =>
                  entry.kind === 'available'
                    ? entry.usage.provider === a.provider && entry.usage.alias === a.alias
                    : entry.provider === a.provider && entry.alias === a.alias,
                )
                const accountStats = proxyStats?.accounts.find(s => s.provider === a.provider && s.alias === a.alias)
                const quotaLine = (label: string, utilization: number, resetsAt: string | null) => {
                  const reset = formatResetTime(resetsAt)
                  return (
                    <Text key={`${id}-${label}`} dimColor>
                      {label} {Math.round(utilization)}% used{reset ? ` · resets ${reset}` : ''}
                    </Text>
                  )
                }
                return (
                  <Box key={`acc-${id}`} flexDirection="column">
                    <Box flexDirection="row" gap={1}>
                      <Text>
                        {isPinned ? '◆' : a.is_default ? '★' : ' '} {a.alias}
                        {isPinned ? <Text dimColor> this session</Text> : a.is_default ? <Text dimColor> default</Text> : ''}
                      </Text>
                      <Button
                        key={`pin-${id}`}
                        label={isPinned ? 'Unpin session' : 'Use for this session'}
                        plain
                        onPress={() =>
                          isPinned
                            ? act($, 'DELETE', `/admin/session/${sid}/account/${encodeURIComponent(a.provider)}`)
                            : act($, 'PUT', `/admin/session/${sid}/account`, { provider: a.provider, alias: a.alias })
                        }
                      />
                    </Box>
                    <Box flexDirection="column">
                      {accountUsage?.kind === 'available' ? (
                        <Box flexDirection="column">
                        {accountUsage.usage.five_hour && quotaLine('5h', accountUsage.usage.five_hour.utilization, accountUsage.usage.five_hour.resets_at)}
                        {accountUsage.usage.seven_day && quotaLine('7d', accountUsage.usage.seven_day.utilization, accountUsage.usage.seven_day.resets_at)}
                        <Text dimColor>Updated {new Date(accountUsage.usage.fetched_at * 1000).toLocaleTimeString()}</Text>
                        {accountUsage.stale && <Text dimColor>{accountUsage.error ?? 'Using cached quota'}</Text>}
                        </Box>
                      ) : accountUsage?.kind === 'unavailable' ? (
                        <Text dimColor>{accountUsage.error}</Text>
                      ) : (
                        <Text dimColor>Quota not available for this provider</Text>
                      )}
                      {!sessionScopeMatches
                        ? <Text dimColor>Update local-proxy to see this session's cache rate.</Text>
                        : accountStats
                        ? <Text dimColor>{cacheRateText(accountStats.cache, accountStats.requests)}</Text>
                        : <Text dimColor>cache —</Text>}
                    </Box>
                  </Box>
                )
              })}
            </Box>
          ))}
        </Box>
      )
    } else if (current === 'Usage') {
      const [s, w, rl, sid] = await Promise.all([read($, stats), read($, win), read($, rate), $.session.id()])
      const sessionScopeMatches = w !== 'session'
        || s == null
        || (s.scope?.kind === 'session' && s.scope.session_id === sid)
      const row = (r: { requests: number; input_tokens: number; output_tokens: number; cost_usd: number }) =>
        `${r.requests} req · ${compact(r.input_tokens)} in · ${compact(r.output_tokens)} out · $${r.cost_usd.toFixed(2)}`
      body = (
        <Box flexDirection="column" gap={0}>
          {bar('Current session (5h)', rl?.h5)}
          {bar('Current week', rl?.week)}
          <Box flexDirection="column" gap={0}>
            <Text bold>Window</Text>
            <Box flexDirection="row" gap={1}>
              {WINDOWS.map((v, i) => (
                <Button
                  key={`window-${v}`}
                  label={v === 'session' ? 'Session' : v}
                  plain
                  dimColor={w !== v}
                  autoFocus={w === v ? true : undefined}
                  onPress={async () => {
                    await update($, win, () => v)
                    await refresh($)
                  }}
                />
              ))}
            </Box>
          </Box>
          <Box flexDirection="column">
            {s && sessionScopeMatches ? (
              <Box flexDirection="column">
                {kv('Total', row(s.summary))}
                {kv('Cache hit rate', cacheRateText(s.summary.cache, s.summary.requests))}
                {kv('Input token reuse', cacheTokenText(s.summary.cache))}
              </Box>
            ) : s ? <Text dimColor>Update local-proxy to see stats for this session.</Text> : <Text dimColor>No stats.</Text>}
            {sessionScopeMatches && s?.providers.map(p => kv(p.provider ?? '?', row(p)))}
            {sessionScopeMatches && s?.accounts.map(a => kv(
              `${a.provider}/${a.alias}`,
              `${row(a)} · ${cacheRateText(a.cache, a.requests)} · ${cacheTokenText(a.cache)}`,
            ))}
            {sessionScopeMatches && s?.recent?.map((request, index) => (
              <Box key={`recent-cache-${index}`} flexDirection="column">
                <Text>{`${request.provider}/${request.alias} · ${request.model} · cache read ${request.cache_read_tokens == null ? "unreported" : compact(request.cache_read_tokens)} · written ${compact(request.cache_write_tokens ?? 0)}`}</Text>
                {request.cache_diagnostics?.map(diagnostic => <Text key={diagnostic} dimColor>{CACHE_DIAGNOSTICS[diagnostic] ?? diagnostic}</Text>)}
              </Box>
            ))}
          </Box>
        </Box>
      )
    } else if (current === 'Logs') {
      const l = await read($, logs)
      body = (
        <Box flexDirection="column">
          {l.length === 0 && <Text dimColor>No log lines.</Text>}
          {tailFit(l, rows, e.props.scroll.bodyColumns).map(line => <Text>{line}</Text>)}
        </Box>
      )
    } else {
      const [acc, mods, modelId, effort] = await Promise.all([read($, accounts), read($, models), $.session.model(), read($, sessionEffort)])
      const def = acc.find(a => a.is_default)
      const modelChoices = ['(Claude Code default)', ...mods]
      body = (
        <Box flexDirection="column" gap={0}>
          <Button key="session-model" label={`Session model: ${modelId?.replace(PROXY_ID, '') ?? '(Claude Code default)'}`} autoFocus onPress={async () => {
            const selected = await choose($, 'Choose a model', modelChoices)
            if (selected) await selectSession($, 'model', selected === '(Claude Code default)' ? 'default' : selected)
            await $.ui.invalidate('ui.render')
          }} />
          <Button key="session-effort" label={`Session effort: ${effort?.model === modelId ? effortText(effort) : '(unknown)'}`} onPress={async () => {
            const selected = await choose($, 'Choose session effort', ['(auto)', ...EFFORTS])
            if (selected) await selectSession($, 'effort', selected === '(auto)' ? 'auto' : selected)
            await $.ui.invalidate('ui.render')
          }} />
          <Text dimColor>Proxy defaults apply to new sessions when the client omits a value.</Text>
          <Button key="model" label={`Proxy default model: ${st?.model ?? '(first available)'}`} onPress={async () => {
            const selected = await choose($, 'Choose proxy default model', ['(clear)', ...mods])
            if (selected === '(clear)') await ask($, { kind: 'call', label: 'Clear proxy default model', method: 'PUT', path: '/admin/model', body: { model: null } })
            else if (selected) await act($, 'PUT', '/admin/model', { model: selected })
          }} />
          <Button key="effort" label={`Proxy default effort: ${st?.effort ?? '(client decides)'}`} onPress={async () => {
            const selected = await choose($, 'Choose proxy default effort', ['(clear)', ...EFFORTS])
            if (selected === '(clear)') await ask($, { kind: 'call', label: 'Clear proxy default effort', method: 'PUT', path: '/admin/effort', body: { effort: null } })
            else if (selected) await act($, 'PUT', '/admin/effort', { effort: selected })
          }} />
          <Button key="default" label={`Default account: ${def ? `${def.provider}/${def.alias}` : '(none)'}`} onPress={async () => {
            const selected = await choose($, 'Choose the default account', acc.map(a => `${a.provider}/${a.alias}`))
            if (selected) {
              const [provider, alias] = selected.split('/')
              await act($, 'PUT', '/admin/account', { provider, alias })
              await $.ui.invalidate('ui.render')
            }
          }} />
          <Box flexDirection="column">
            {acc.map((a, i) => (
              <Box key={`dc-row-${a.provider}/${a.alias}`} flexDirection="row" gap={1}>
                <Text>{a.provider}/{a.alias}</Text>
                <Button
                  key={`dc-${a.provider}/${a.alias}`}
                  label="Disconnect"
                  plain
                  autoFocus
                  onPress={() =>
                    ask($, {
                      kind: 'call',
                      label: `Disconnect ${a.provider}/${a.alias}`,
                      method: 'DELETE',
                      path: `/admin/accounts/${encodeURIComponent(a.provider)}/${encodeURIComponent(a.alias)}`,
                    })
                  }
                />
              </Box>
            ))}
          </Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={0} paddingX={1}>
        {header}
        {body}
        {err && st && <Text color="error">{err}</Text>}
        <Text dimColor>
          {e.props.isFocused ? 'tab/shift+tab navigate · up/down controls · enter select · f filter · esc close' : 'ctrl+x tab to focus · esc or your next prompt closes'}
        </Text>
      </Box>
    )
  })
}
