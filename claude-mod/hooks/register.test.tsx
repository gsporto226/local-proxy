import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { cacheTokenText, formatResetTime, fuzzyMatch, meter, MOD_API, plain, providerOrder, REQUIRED_PROXY, route, tailFit } from './register'
import { menuSettings } from './menu-settings'

const BASE = 'http://127.0.0.1:9999'
const ROUTES: Record<string, unknown> = {
  'GET /admin/status': { version: '0.25.2', port: 9999, pid: 1, model: 'openai/gpt-x', effort: 'high' },
  'GET /admin/accounts': [
    { provider: 'openai', alias: 'work', is_default: true },
    { provider: 'openai', alias: 'home', is_default: false },
    { provider: 'anthropic', alias: 'personal', is_default: false },
  ],
  'GET /admin/account-usage': [
    {
      kind: 'available',
      usage: {
        provider: 'openai',
        alias: 'work',
        five_hour: { utilization: 25, resets_at: '2000000000' },
        seven_day: { utilization: 40, resets_at: '2026-10-12T00:00:00Z' },
        monthly: null,
        fetched_at: 1_800_000_000,
      },
      stale: false,
      error: null,
    },
    { kind: 'unavailable', provider: 'openai', alias: 'home', error: 'OAuth required' },
    { kind: 'unavailable', provider: 'anthropic', alias: 'personal', error: 'No usage endpoint' },
  ],
  'GET /admin/models': ['gpt-x', 'gpt-y'],
  'GET /admin/rate-limits': { h5: 12, week: 40 },
  'GET /admin/stats?since=session&session_id=sess-1': {
    scope: { kind: 'session', session_id: 'sess-1' },
    summary: {
      requests: 3,
      input_tokens: 10,
      output_tokens: 20,
      cost_usd: 0.25,
      cache: { hit_requests: 2, reported_requests: 2, rate_percent: 100, coverage_percent: 66.67, read_tokens: 600, write_tokens: 200, reported_input_tokens: 1000, uncached_tokens: 200, read_percent: 60 },
    },
    providers: [{ provider: 'openai', requests: 3, input_tokens: 10, output_tokens: 20, cost_usd: 0.25,
      cache: { hit_requests: 2, reported_requests: 2, rate_percent: 100, coverage_percent: 66.67, read_tokens: 600, write_tokens: 200, reported_input_tokens: 1000, uncached_tokens: 200, read_percent: 60 } }],
    accounts: [
      { provider: 'openai', alias: 'work', requests: 2, input_tokens: 10, output_tokens: 20, cost_usd: 0.25,
        cache: { hit_requests: 2, reported_requests: 2, rate_percent: 100, coverage_percent: 100 } },
      { provider: 'openai', alias: 'home', requests: 1, input_tokens: 0, output_tokens: 0, cost_usd: 0,
        cache: { hit_requests: 0, reported_requests: 0, rate_percent: null, coverage_percent: 0 } },
    ],
    recent: [{ ts: 1, provider: "openai", alias: "work", model: "gpt-x", cache_read_tokens: null, cache_write_tokens: 0, cache_diagnostics: ["telemetry_unavailable", "stable_prefix_changed"] }],
  },
  'GET /admin/session/sess-1': { account: {}, effort: null, stats: null },
  'GET /admin/logs?n=200': { lines: ['boot'] },
}

/**
 * Mocks the proxy's HTTP API, the clock, env, session and the SSE child; records
 * each call and each registered command. `baseUrl` is Claude's ANTHROPIC_BASE_URL.
 */
function mockProxy(on: On, opts: { sse?: string[]; baseUrl?: string; routes?: Record<string, unknown>; env?: Record<string, string>; model?: () => string; contextDown?: () => boolean; store?: Record<string, unknown>; stdout?: string; run?: (command: string, cwd?: string, env?: Record<string, string>) => { exitCode?: number; stdout?: string; stderr?: string } | string | Promise<object | string>; down?: () => boolean; installed?: boolean | (() => boolean); machine?: { sysname: string; machine: string }; hasDisk?: boolean; version?: string; usage?: null } = {}) {
  const spawned: string[] = []
  mock.store(on, opts.store)
  on('process.run', async ($, e: any) => {
    spawned.push(e.argv.join(' '))
    const ran = await opts.run?.(e.argv.join(' '), e.init?.cwd, e.init?.env)
    if (typeof ran === 'string') return { deny: ran }
    return { value: { exitCode: 0, stdout: opts.stdout ?? JSON.stringify({ state: 'running', address: BASE, version: REQUIRED_PROXY, api: MOD_API }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...ran } }
  })
  // `mockFiles` answers fs events itself; an event is hooked once per test.
  if (!opts.hasDisk) on('fs.exists', () => ({ value: typeof opts.installed === 'function' ? opts.installed() : opts.installed ?? false }))
  on('session.machine', () => ({ value: { release: '1', packageManagers: [], runtimes: [], ...(opts.machine ?? { sysname: 'Linux', machine: 'x86_64' }) } }))
  on('session.version', () => ({ value: { version: opts.version ?? '2.1.358', base: opts.version ?? '2.1.358' } }))
  on('turn.step', async function* ($, e) {
    const usage = opts.usage === null ? null : { input_tokens: 2, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage } as never
  })
  const calls: string[] = []
  const commands: string[] = []
  const nativeCommands: string[] = []
  let selectedModel = 'anthropic:openai/gpt-x'
  const opened: string[] = []
  const openArgs: unknown[] = []
  const routes = { ...(opts.routes ?? ROUTES) }
  const clock = mock.clock(on)
  mock.env(on, { ...(opts.baseUrl === undefined ? { ANTHROPIC_BASE_URL: BASE } : opts.baseUrl ? { ANTHROPIC_BASE_URL: opts.baseUrl } : {}), ...opts.env })
  on('http.fetch', ($, e) => {
    const key = `${e.init?.method ?? 'GET'} ${e.url.replace(BASE, '')}`
    calls.push(e.init?.body ? `${key} ${e.init.body}` : key)
    if (opts.down?.()) return { deny: 'ECONNREFUSED' }
    if (key.startsWith('GET /admin/model-context?') && opts.contextDown?.()) return { value: { status: 503, ok: false, headers: {}, text: '{}' } }
    if (e.init?.method === 'PUT' && (key === 'PUT /admin/model' || key === 'PUT /admin/effort')) {
      const field = key.endsWith('model') ? 'model' : 'effort'
      const current = routes['GET /admin/status'] as Record<string, unknown>
      routes['GET /admin/status'] = { ...current, [field]: JSON.parse(e.init.body as string)[field] }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ message: `${field} updated` }) } }
    }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(routes[key] ?? {}) } }
  })
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.root', () => ({ value: '/project' }))
  on('session.model', () => ({ value: opts.model?.() ?? selectedModel }))
  on('command.run', { command: 'model' }, ($, e) => {
    nativeCommands.push(`model ${e.args}`)
    selectedModel = e.args === 'default' ? 'claude-x' : e.args
    return { text: 'model updated' }
  })
  on('command.run', { command: 'effort' }, ($, e) => {
    nativeCommands.push(`effort ${e.args}`)
    return { text: 'effort updated' }
  })
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 100, percent: 42 }, rateLimits: [], cost: { usd: 1.5 } } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  // Stand-ins for the engine beneath: a submitted prompt passes, an empty band draws nothing.
  on('prompt.submit', ($, e) => ({ text: e.text }))
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  on('ui.open', ($, e) => {
    opened.push(e.id)
    openArgs.push(e)
    return { value: { isPlaced: true } }
  })
  on('ui.close', ($, e) => {
    opened.splice(opened.indexOf(e.id) >>> 0, 1)
    return { value: undefined }
  })
  on('command.register', ($, e) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('process.spawn', async function* () {
    for (const text of opts.sse ?? []) yield { stream: 'stdout' as const, text }
    return { value: { code: 0, signal: null } }
  })
  return { spawned, calls, commands, nativeCommands, opened, openArgs, clock }
}

type Dollar = Parameters<Parameters<typeof test>[1] & (($: any, on: On) => unknown)>[0]
const start = ($: Dollar) => $.session.start({ cwd: '.', surface: 'terminal', isInteractive: true })

const run = (args: string) =>
  ({ command: 'proxy', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } }) as const

const PANE = {
  plugin: 'local-proxy',
  component: 'Pane',
  requestId: 'proxy',
  props: { title: 'local-proxy', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 18 }, view: {} },
} as const

const BAND = {
  plugin: 'local-proxy',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 30, bodyColumns: 100, scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

// The statusline mod is optional at run time; the tests that watch the publish
// call load a stub that provides `$.statusline`, the noun its engine.create adds.
const STATUSLINE = {
  name: 'statusline',
  register(on: On) {
    on('engine.create', async ($: any, e: any, next: any) => {
      const built = await next(e)
      return { ...built, statusline: { publish: () => {} } }
    })
  },
}

test('context follows the selected model and restores the original limit for unknown models', async ($, on) => {
  const routes = { ...ROUTES,
    'GET /admin/model-context?model=provider%2Fsmall': { context_window: 128000 },
    'GET /admin/model-context?model=provider%2Fmedium': { context_window: 400000 },
    'GET /admin/model-context?model=provider%2Flarge': { context_window: 1048576 },
    'GET /admin/model-context?model=provider%2Funknown': { context_window: null },
  }
  let model = 'provider/small'
  mockProxy(on, { routes, model: () => model, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '256000', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '110000' } })
  const writes: { name: string; value: unknown }[] = []
  on('env.set', ($, e) => { writes.push({ name: e.name, value: e.value }); return { value: undefined } })
  await start($)
  expect(writes.at(-1)).toEqual({ name: 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', value: '128000' })
  for (const { selected, expected } of [{ selected: 'provider/medium', expected: '400000' }, { selected: 'provider/large', expected: '1048576' }, { selected: 'provider/unknown', expected: '256000' }]) {
    model = selected
    await $.prompt.submit({ text: 'hi', origin: { kind: 'composer' } } as never)
    expect(writes.at(-1)).toEqual({ name: 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', value: expected })
  }
  expect(writes.every(write => write.name === 'CLAUDE_CODE_MAX_CONTEXT_TOKENS')).toBe(true)
})

test('an unavailable context lookup removes the previous model limit', async ($, on) => {
  let model = 'provider/small'
  let down = false
  mockProxy(on, { model: () => model, contextDown: () => down, routes: { ...ROUTES, 'GET /admin/model-context?model=provider%2Fsmall': { context_window: 128000 } } })
  const writes: unknown[] = []
  on('env.set', ($, e) => { writes.push(e.value); return { value: undefined } })
  await start($)
  expect(writes.at(-1)).toBe('128000')
  model = 'unknown'
  down = true
  await $.prompt.submit({ text: 'hi', origin: { kind: 'composer' } } as never)
  expect(writes.at(-1)).toBeUndefined()
})

test('/proxy <args> runs the CLI and returns its output', async ($, on) => {
  const { spawned } = mockProxy(on, { stdout: 'local-proxy 0.25.2\n' })
  await start($)
  const { text } = await $.command.run(run('--version'))
  expect(spawned).toEqual(['local-proxy --version'])
  expect(text).toBe('local-proxy 0.25.2')
})

test('/proxy model updates Claude Code and the displayed session without changing proxy defaults', { plugins: [STATUSLINE] }, async ($, on) => {
  const { calls, nativeCommands, clock } = mockProxy(on)
  const out = exported(on)
  await start($)
  await $.command.run(run(''))
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'tab-Status' })
  expect(out.value?.values?.model).toBe('openai/gpt-x')
  const { text } = await $.command.run(run('model chatgpt/gpt-6-sol'))
  expect(text).toBe('Changing session model to chatgpt/gpt-6-sol.')
  await clock.advance(1)
  await clock.settle()
  expect(nativeCommands).toContain('model chatgpt/gpt-6-sol')
  expect(calls.some(call => call.startsWith('PUT /admin/model'))).toBe(false)
  expect(out.value?.values?.model).toBe('chatgpt/gpt-6-sol')
  expect(await pane.find({ text: 'chatgpt/gpt-6-sol' })).toBeDefined()
})

test('/proxy effort and model clear call the native session commands', { plugins: [STATUSLINE] }, async ($, on) => {
  const { calls, nativeCommands, clock } = mockProxy(on)
  const out = exported(on)
  await start($)
  await $.command.run(run(''))
  await $.command.run(run('effort medium'))
  await clock.advance(1)
  await clock.settle()
  expect(out.value?.values).toMatchObject({ effort: 'medium', effortSource: 'selection' })
  await $.command.run(run('effort clear'))
  await clock.advance(1)
  await clock.settle()
  expect(out.value?.values).toMatchObject({ effort: null, effortSource: null })
  await $.command.run(run('model clear'))
  await clock.advance(1)
  await clock.settle()
  expect(nativeCommands).toEqual(['effort medium', 'effort auto', 'model default'])
  expect(calls.some(call => call.startsWith('PUT /admin/'))).toBe(false)
  expect(out.value?.values).toMatchObject({ model: 'claude-x', effort: null, effortSource: null })
})

test('panel session controls call Claude Code while proxy defaults remain separate', { plugins: [STATUSLINE] }, async ($, on) => {
  const { calls, nativeCommands } = mockProxy(on)
  const out = exported(on)
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { answers: { 'Choose a model': 'gpt-y', 'Choose session effort': 'medium' } } }))
  await start($)
  await $.command.run(run(''))
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'tab-Config' })
  expect(await pane.find({ text: /Proxy defaults apply to new sessions/ })).toBeDefined()
  await pane.press({ key: 'session-model' })
  expect(nativeCommands).toContain('model gpt-y')
  expect(calls.some(call => call.startsWith('PUT /admin/model'))).toBe(false)
  expect(out.value?.values?.model).toBe('gpt-y')
  await pane.press({ key: 'session-effort' })
  expect(nativeCommands).toContain('effort medium')
  expect(out.value?.values).toMatchObject({ effort: 'medium', effortSource: 'selection' })
  expect(calls.some(call => call.startsWith('PUT /admin/effort'))).toBe(false)
})

test('explicit default commands update the proxy defaults', async ($, on) => {
  const { calls, nativeCommands } = mockProxy(on)
  await start($)
  await $.command.run(run('default effort medium'))
  await $.command.run(run('default model clear'))
  expect(calls).toContain('PUT /admin/effort {"effort":"medium"}')
  expect(calls).toContain('PUT /admin/model {"model":null}')
  expect(nativeCommands).toEqual([])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'tab-Status' })
  expect(await pane.find({ text: 'medium' })).toBeDefined()
  expect(await pane.find({ text: '(first available)' })).toBeDefined()
})

test('/proxy opens a focused pane; every tab renders on terminal and desktop', async ($, on) => {
  const { calls } = mockProxy(on)
  await start($)
  await $.command.run(run(''))
  expect(calls).toContain('GET /admin/stats?since=session&session_id=sess-1')
  const expected = { Accounts: /home/, Usage: /40% used/, Logs: /boot|No log lines/, Config: /openai\/work/, Status: /running/ }
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ text: /work/ }), `${surface} opens Accounts`).toBeDefined()
    for (const [tab, text] of Object.entries(expected)) {
      await ui.press({ key: `tab-${tab}` })
      expect(await ui.find({ text }), `${surface} ${tab}`).toBeDefined()
    }
    await ui.unmount()
  }
})

test('/proxy opens the pane focused with Esc closing it; the next prompt closes it', async ($, on) => {
  const { opened, openArgs } = mockProxy(on)
  await start($)
  await $.command.run(run(''))
  expect(openArgs[0]).toMatchObject({ id: 'proxy', focus: true, closeOnEscape: true })
  expect(opened).toEqual(['proxy'])
  await $.prompt.submit({ text: 'hi', origin: { kind: 'composer' } } as never)
  expect(opened).toEqual([])
})

test('the pane requests 90% of the terminal and closes once it loses focus', async ($, on) => {
  const { opened, openArgs } = mockProxy(on)
  await start($)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal', viewport: { columns: 120, rows: 50 } } as never)
  await band.unmount()
  await $.command.run(run(''))
  expect(openArgs[0]).toMatchObject({ rows: 45, columns: 108 })
  const focused = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await focused.unmount()
  expect(opened).toEqual(['proxy'])
  const blurred = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: false }, surface: 'terminal' })
  await blurred.unmount()
  expect(opened).toEqual([])
})

test('pinning an account calls the session route with this session id', async ($, on) => {
  const { calls, opened } = mockProxy(on)
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Accounts' })
  await ui.press({ key: 'pin-openai/home' })
  expect(calls).toContain('PUT /admin/session/sess-1/account {"provider":"openai","alias":"home"}')
  expect(opened).toEqual(['proxy'])
})

test('Accounts tab shows each account’s upstream quota windows and unavailable state', async ($, on) => {
  const { calls } = mockProxy(on)
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Accounts' })
  expect(await ui.find({ text: /work/ }), 'account alias').toBeDefined()
  expect(await ui.find({ text: /5h/ }), 'five-hour usage').toBeDefined()
  expect(await ui.find({ text: /25% used/ }), 'five-hour percent').toBeDefined()
  expect(await ui.find({ text: /7d/ }), 'weekly window').toBeDefined()
  expect(await ui.find({ text: /40% used/ }), 'weekly percent').toBeDefined()
  expect(await ui.find({ text: /resets/ }), 'reset label').toBeDefined()
  expect(await ui.find({ text: /2033/ }), 'full reset date').toBeDefined()
  expect(await ui.find({ text: /cache 100%/ }), 'account cache rate').toBeDefined()
  expect(await ui.find({ text: /cache n\/a/ }), 'cache rate remains visible without quota data').toBeDefined()
  expect(await ui.find({ text: /OAuth required/ }), 'unavailable account').toBeDefined()
  const before = calls.filter(c => c === 'GET /admin/account-usage').length
  await ui.press({ key: 'usage-refresh' })
  expect(calls.filter(c => c === 'GET /admin/account-usage').length).toBe(before + 1)
})

test('Accounts fuzzy filter matches provider and alias', async ($, on) => {
  mockProxy(on)
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'account-filter' })).toBeDefined()
  expect(await ui.find({ key: 'filter-focus' })).toBeDefined()
  await ui.input({ key: 'account-filter', text: 'oa/hm' })
  expect(await ui.find({ text: /home/ })).toBeDefined()
  expect(await ui.find({ text: /work/ })).toBeUndefined()
  await ui.input({ key: 'account-filter', text: '' })
  expect(await ui.find({ text: /work/ })).toBeDefined()
})

test('Usage shows request cache hit rate and telemetry coverage', async ($, on) => {
  mockProxy(on)
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Usage' })
  expect(await ui.find({ text: /Cache hit rate/ })).toBeDefined()
  expect(await ui.find({ text: /Input token reuse/ })).toBeDefined()
  expect(await ui.find({ text: /60% reused.*600 read.*200 written.*200 uncached/ })).toBeDefined()
  expect(await ui.find({ text: /Cache telemetry unavailable/ })).toBeDefined()
  expect(await ui.find({ text: /Stable prompt prefix changed/ })).toBeDefined()
  expect(await ui.find({ text: /100%.*2\/2/ })).toBeDefined()
  expect(await ui.find({ text: /openai\/work.*100%/ })).toBeDefined()
})

test('an older proxy never presents global stats as current-session stats', async ($, on) => {
  mockProxy(on, {
    routes: {
      ...ROUTES,
      'GET /admin/stats?since=session&session_id=sess-1': {
        summary: { requests: 8, input_tokens: 80, output_tokens: 20, cost_usd: 0.1 },
        providers: [],
        accounts: [{ provider: 'openai', alias: 'work', requests: 8, input_tokens: 80, output_tokens: 20, cost_usd: 0.1 }],
      },
    },
  })
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ text: /update local-proxy/i })).toBeDefined()
  await ui.press({ key: 'tab-Usage' })
  expect(await ui.find({ text: /update local-proxy.*this session/i })).toBeDefined()
  expect(await ui.find({ text: /8 req/ })).toBeUndefined()
})

test('disconnect waits for confirmation', async ($, on) => {
  const { calls } = mockProxy(on)
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Config' })
  await ui.press({ key: 'dc-openai/home' })
  expect(calls.some(c => c.startsWith('DELETE'))).toBe(false)
  await ui.press({ key: 'confirm-yes' })
  expect(calls).toContain('DELETE /admin/accounts/openai/home')
})

// What a status line mod would render: the last `$.statusline.publish` call.
function exported(on: On) {
  const box: { value?: any } = {}
  on('statusline.publish' as never, ($: any, e: any) => {
    box.value = { id: e.id, values: e.values }
    return { value: undefined }
  })
  return box
}

test('publishes status line data for a status line mod', { plugins: [STATUSLINE] }, async ($, on) => {
  mockProxy(on)
  const out = exported(on)
  await start($)
  await $.command.run(run(''))
  expect(out.value).toEqual({
    id: 'local-proxy',
    values: {
      model: 'openai/gpt-x', effort: null, effortSource: null, account: { provider: 'openai', alias: 'work' },
      contextPercent: 42, contextTokens: null, contextWindow: 100,
      rate5h: 12, rateWeek: 40, rateMonth: null, thinking: null,
    },
  })
})

test('exported account prefers the session pin', { plugins: [STATUSLINE] }, async ($, on) => {
  mockProxy(on, { routes: { ...ROUTES, 'GET /admin/session/sess-1': { account: { openai: 'home' }, effort: null, stats: null } } })
  const out = exported(on)
  await start($)
  await $.command.run(run(''))
  expect(out.value?.values?.account).toEqual({ provider: 'openai', alias: 'home' })
})

for (const [why, opts] of [
  ['no ANTHROPIC_BASE_URL', { baseUrl: '' }],
  ['a remote base URL', { baseUrl: 'https://gateway.example' }],
  ['a local gateway that is not local-proxy', { routes: {} }],
] as const) {
  test(`with ${why}, /proxy opens but nothing is polled, run or published`, { plugins: [STATUSLINE] }, async ($, on) => {
    const { commands, calls, spawned, clock, opened } = mockProxy(on, opts)
    const out = exported(on)
    await start($)
    await clock.advance(20_000)
    expect(commands).toEqual(['proxy'])
    expect(out.value).toBeUndefined()
    expect(spawned).toEqual([])
    expect(calls.filter(c => !c.endsWith('/admin/status'))).toEqual([])
    await $.command.run(run(''))
    expect(opened).toEqual(['proxy'])
  })
}

test('a headless session without a proxy stays inert', async ($, on) => {
  const { commands, calls, spawned } = mockProxy(on, { baseUrl: '' })
  await $.session.start({ cwd: '.', surface: 'terminal', isInteractive: false })
  expect([commands, calls, spawned]).toEqual([[], [], []])
})

const ROUTED = { ...ROUTES, 'GET /admin/route?model=probe': { proxy: false, version: REQUIRED_PROXY, api: MOD_API }, 'GET /admin/route?model=anthropic%3Aopenai%2Fgpt-x': { proxy: true, version: REQUIRED_PROXY, api: MOD_API }, 'GET /admin/route?model=openai%2Fgpt-x': { proxy: true, version: REQUIRED_PROXY, api: MOD_API }, 'GET /admin/route?model=claude-haiku-4-5': { proxy: false, version: REQUIRED_PROXY, api: MOD_API } }

test('routing is off until the panel turns it on, and the choice is stored', async ($, on) => {
  mockProxy(on, { baseUrl: '', routes: ROUTED })
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Status' })
  expect(await ui.find({ text: /Routing: off/ })).toBeDefined()
  await ui.press({ key: 'routing' })
  // Opening the panel reads the stored choice back.
  await $.command.run(run(''))
  expect(await ui.find({ text: /Routing: on/ })).toBeDefined()
  await ui.press({ key: 'routing' })
  expect(await ui.find({ text: /Routing: off/ })).toBeDefined()
})

test('/proxy routing sets and reports the stored choice', async ($, on) => {
  mockProxy(on, { baseUrl: '', routes: ROUTED })
  await start($)
  expect((await $.command.run(run('routing'))).text).toBe('Routing is off.')
  expect((await $.command.run(run('routing on'))).text).toBe('Routing is on.')
  expect((await $.command.run(run('routing'))).text).toBe('Routing is on.')
  expect((await $.command.run(run('routing maybe'))).text).toContain('Usage')
})

test('with routing stored on, a new session connects to the configured address', async ($, on) => {
  const { calls, spawned, clock } = mockProxy(on, { baseUrl: '', routes: ROUTED, store: { routing: true } })
  await start($)
  await clock.settle()
  expect(spawned).toEqual(['local-proxy status --json'])
  expect(calls).toContain('GET /admin/route?model=anthropic%3Aopenai%2Fgpt-x')
})

/** A machine whose proxy runs once `serve --background` returned. */
function stoppedMachine(serve: () => object | Promise<object> = () => ({})) {
  let up = false
  return {
    baseUrl: '',
    routes: ROUTED,
    down: () => !up,
    run: async (command: string) => {
      if (command.endsWith('status --json')) return { stdout: JSON.stringify({ state: up ? 'running' : 'stopped', address: BASE, version: REQUIRED_PROXY, api: MOD_API }) }
      const ran = await serve()
      up = !('exitCode' in ran)
      return ran
    },
  }
}

async function statusPane($: Dollar) {
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Status' })
  return ui
}

test('with routing on, a new session starts the stopped proxy without waiting for it', async ($, on) => {
  let ready = () => {}
  const { spawned, clock } = mockProxy(on, { ...stoppedMachine(() => new Promise<object>(resolve => { ready = () => resolve({}) })), store: { routing: true } })
  await start($)
  const ui = await statusPane($)
  expect(await ui.find({ text: /starting/ })).toBeDefined()
  expect(await ui.find({ key: 'start' })).toBeUndefined()
  ready()
  await clock.settle()
  expect(await ui.find({ text: /● running/ })).toBeDefined()
  expect(spawned.filter(command => command === 'local-proxy serve --background')).toHaveLength(1)
})

test('with routing off, a stopped proxy is left alone until the panel starts it', async ($, on) => {
  const { spawned } = mockProxy(on, stoppedMachine())
  await start($)
  const ui = await statusPane($)
  expect(await ui.find({ text: /● stopped/ })).toBeDefined()
  expect(spawned).not.toContain('local-proxy serve --background')
  await ui.press({ key: 'start' })
  expect(await ui.find({ text: /● running/ })).toBeDefined()
})

test('the binary is found in PATH or where the installer puts it, and never run in the session directory', async ($, on) => {
  const cwds: unknown[] = []
  const { spawned, clock } = mockProxy(on, { baseUrl: '', routes: ROUTED, store: { routing: true }, installed: true, env: { OS: 'Windows_NT', USERPROFILE: 'C:/Users/me' },
    run: (command, cwd) => { cwds.push(cwd); return command.startsWith('local-proxy') ? 'spawn local-proxy ENOENT' : {} } })
  await start($)
  await clock.settle()
  expect(spawned.slice(0, 2)).toEqual(['local-proxy status --json', 'C:/Users/me/.local/bin/local-proxy.exe status --json'])
  expect(new Set(cwds)).toEqual(new Set(['C:/Users/me']))
  const ui = await statusPane($)
  expect(await ui.find({ text: /● running/ })).toBeDefined()
})

const INSTALLER = /^(bash|powershell) /
/** A machine without the binary, until the installer ran; `installer` answers for that run. */
function bareMachine(installer: () => object | Promise<object> = () => ({}), status: object = {}) {
  let isInstalled = false
  let isUp = false
  const envs: (Record<string, string> | undefined)[] = []
  return {
    envs,
    baseUrl: '',
    routes: ROUTED,
    env: { HOME: '/home/me' } as Record<string, string>,
    installed: () => isInstalled,
    down: () => !isUp,
    run: async (command: string, _cwd?: string, env?: Record<string, string>) => {
      if (INSTALLER.test(command)) {
        envs.push(env)
        const ran = await installer()
        isInstalled = !('exitCode' in ran)
        return ran
      }
      if (command.startsWith('local-proxy')) return 'spawn local-proxy ENOENT'
      if (command.endsWith('serve --background')) isUp = true
      return { stdout: JSON.stringify({ state: isUp ? 'running' : 'stopped', address: BASE, version: REQUIRED_PROXY, api: MOD_API }), ...status }
    },
  }
}

for (const [os, env, machine, argv, target] of [
  ['Linux', { HOME: '/home/me' }, { sysname: 'Linux', machine: 'x86_64' }, /^bash .*[\\/]scripts\/install\.sh v/, '/home/me/.local/bin/local-proxy'],
  ['Windows', { OS: 'Windows_NT', USERPROFILE: 'C:\\Users\\me' }, { sysname: 'Windows_NT', machine: 'x86_64' }, /^powershell /, 'C:\\Users\\me\\.local\\bin\\local-proxy.exe'],
] as const) {
  test(`${os}: the panel installs the pinned release once confirmed, then starts the proxy`, async ($, on) => {
    const bare = bareMachine()
    const focused: unknown[] = []
    on('ui.focus', { plugin: '*' }, ($, e) => { focused.push(e); return { value: {} } as never })
    const { spawned } = mockProxy(on, { ...bare, env, machine, store: { routing: true } })
    await start($)
    const ui = await statusPane($)
    await ui.press({ key: 'install' })
    expect(await ui.find({ text: new RegExp(`v${REQUIRED_PROXY.replaceAll('.', '\\.')}\\?`) })).toBeDefined()
    const detail = await ui.find({ text: /SHA256/ })
    expect(JSON.stringify(detail)).toContain(`https://github.com/gsporto226/local-proxy/releases/tag/v${REQUIRED_PROXY}`)
    expect(JSON.stringify(detail)).toContain(JSON.stringify(target).slice(1, -1))
    // `autoFocus` alone leaves an open pane's ring where it was: on Confirm.
    expect(focused).toMatchObject([{ requestId: 'proxy', element: 'confirm-no' }])
    await ui.press({ key: 'confirm-no' })
    expect(spawned.filter(c => INSTALLER.test(c))).toEqual([])
    await ui.press({ key: 'install' })
    await ui.press({ key: 'confirm-yes' })
    const runs = spawned.filter(c => INSTALLER.test(c))
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatch(argv)
    expect(bare.envs[0]).toMatchObject({ LOCAL_PROXY_INSTALL_TAG: `v${REQUIRED_PROXY}`, LOCAL_PROXY_REPO: 'gsporto226/local-proxy', LOCAL_PROXY_SKIP_VERIFY: '' })
    expect(await ui.find({ text: /● running/ })).toBeDefined()
    expect(await ui.find({ key: 'install' })).toBeUndefined()
  })
}

test('while installing, the panel says so and nothing starts a second install', async ($, on) => {
  let finish = () => {}
  const { spawned, clock } = mockProxy(on, bareMachine(() => new Promise<object>(resolve => { finish = () => resolve({}) })))
  await start($)
  const ui = await statusPane($)
  await ui.press({ key: 'install' })
  const presses = [ui.press({ key: 'confirm-yes' }), ui.press({ key: 'confirm-yes' }).catch(() => {})]
  for (let i = 0; i < 50 && !spawned.some(c => INSTALLER.test(c)); i++) await clock.settle()
  // Reopening the panel or turning routing on does not bring the button back.
  await $.command.run(run(''))
  await $.command.run(run('routing on'))
  expect(await ui.find({ text: /● installing/ })).toBeDefined()
  expect(await ui.find({ key: 'install' })).toBeUndefined()
  finish()
  await Promise.all(presses)
  await clock.settle()
  expect(spawned.filter(c => INSTALLER.test(c))).toHaveLength(1)
  expect(await ui.find({ text: /● running/ })).toBeDefined()
})

test('a failed install shows the cause and can be tried again', async ($, on) => {
  const { spawned } = mockProxy(on, bareMachine(() => ({ exitCode: 1, stderr: 'SHA256 nao confere\n' })))
  await start($)
  const ui = await statusPane($)
  await ui.press({ key: 'install' })
  await ui.press({ key: 'confirm-yes' })
  expect(await ui.find({ text: /install failed: SHA256 nao confere/ })).toBeDefined()
  expect(await ui.find({ key: 'install' })).toBeDefined()
  expect(spawned.some(c => c.includes('serve'))).toBe(false)
})

for (const [why, status] of [
  ['a missing library', { exitCode: 127, stdout: '', stderr: 'local-proxy: error while loading shared libraries: libdbus-1.so.3: cannot open shared object file' }],
  ['a missing loader', 'spawn /home/me/.local/bin/local-proxy ENOENT'],
] as const) {
  test(`installed but not starting for ${why}: the panel says so`, async ($, on) => {
    const bare = bareMachine()
    mockProxy(on, { ...bare, run: async (command, cwd, env) => command.startsWith('/home') ? status : bare.run(command, cwd, env) })
    await start($)
    const ui = await statusPane($)
    await ui.press({ key: 'install' })
    await ui.press({ key: 'confirm-yes' })
    expect(await ui.find({ text: /● error/ })).toBeDefined()
    expect(await ui.find({ text: /was installed but does not start: .*(libdbus-1\.so\.3|ENOENT)/ })).toBeDefined()
    expect(await ui.find({ key: 'install' })).toBeUndefined()
  })
}

for (const [sysname, machine] of [['Darwin', 'arm64'], ['Darwin', 'x86_64'], ['Linux', 'aarch64']] as const) {
  test(`${sysname}/${machine} has no published binary: the panel tells how to install by hand`, async ($, on) => {
    mockProxy(on, { ...bareMachine(), machine: { sysname, machine } })
    await start($)
    const ui = await statusPane($)
    expect(await ui.find({ key: 'install' })).toBeUndefined()
    expect(await ui.find({ text: /cargo install local-proxy/ })).toBeDefined()
  })
}

test('a headless session offers no install', async ($, on) => {
  const { spawned } = mockProxy(on, { ...bareMachine(), store: { routing: true } })
  await $.session.start({ cwd: '.', surface: 'terminal', isInteractive: false })
  const ui = await statusPane($)
  expect(await ui.find({ text: /● not installed/ })).toBeDefined()
  expect(await ui.find({ key: 'install' })).toBeUndefined()
  expect(spawned.some(c => INSTALLER.test(c))).toBe(false)
})

const OLD = { ...ROUTED, 'GET /admin/route?model=probe': {} }
for (const [state, detail, opts] of [
  ['not installed', /not installed \(looked in PATH/, { env: { HOME: '/home/me' }, run: () => 'spawn local-proxy ENOENT' }],
  ['incompatible', /needs 0\.32\.0 or newer.*local-proxy update/, { run: () => ({ exitCode: 2, stdout: '', stderr: "error: unexpected argument '--json' found" }) }],
  ['incompatible', /\(0\.25\.2\) is too old.*needs 0\.32\.0.*local-proxy stop/, { routes: OLD }],
  ['incompatible', /\(0\.31\.9\) is too old.*local-proxy stop/, { routes: { ...ROUTED, 'GET /admin/route?model=probe': { proxy: false, version: '0.31.9' } } }],
  ['incompatible', /installed local-proxy 0\.31\.9 is too old/, { stdout: JSON.stringify({ state: 'running', address: BASE, version: '0.31.9' }) }],
  // Another contract: the side with the lower number is the one to update, whatever else the answer holds.
  ['incompatible', /this mod is too old for the installed local-proxy 9\.0\.0.*claude plugin update/, { stdout: JSON.stringify({ version: '9.0.0', api: MOD_API + 1 }) }],
  ['incompatible', /this mod is too old for the proxy at .*\(9\.0\.0\).*claude plugin update/, { routes: { ...ROUTED, 'GET /admin/route?model=probe': { version: '9.0.0', api: MOD_API + 1 } } }],
  ['incompatible', /installed local-proxy 9\.0\.0 is too old.*local-proxy update/, { stdout: JSON.stringify({ state: 'running', address: BASE, version: '9.0.0', api: MOD_API - 1 }) }],
  ['incompatible', /installed local-proxy 0\.31\.0-dev is too old/, { stdout: JSON.stringify({ state: 'running', address: BASE, version: '0.31.0-dev' }) }],
  ['error', /server\.host.* is 192\.168\.1\.5, .*127\.0\.0\.1/, { stdout: JSON.stringify({ state: 'running', address: 'http://192.168.1.5:9999', version: REQUIRED_PROXY, api: MOD_API }) }],
  ['error', /another program answers/, { routes: {} }],
  ['error', /invalid config/, { run: () => ({ exitCode: 1, stdout: '', stderr: 'invalid config' }) }],
  ['error', /did not come up/, stoppedMachine(() => ({ exitCode: 1, stderr: 'proxy did not come up' }))],
] as const) {
  test(`the panel tells the proxy is ${state}: ${detail}`, async ($, on) => {
    const { clock } = mockProxy(on, { routes: ROUTED, ...(opts as object), baseUrl: '' })
    await start($)
    await clock.settle()
    const ui = await statusPane($)
    await ui.press({ key: 'routing' })
    expect(await ui.find({ text: new RegExp(`● ${state}`) })).toBeDefined()
    expect(await ui.find({ text: detail })).toBeDefined()
    expect((await ui.find({ key: 'start' })) !== undefined).toBe(state === 'error')
  })
}

test('a debug build of the proxy is taken whatever its number', async ($, on) => {
  const version = '0.31.0-dev'
  mockProxy(on, { baseUrl: '', stdout: JSON.stringify({ state: 'running', address: BASE, version, api: MOD_API }), routes: { ...ROUTED, 'GET /admin/route?model=probe': { proxy: false, version, api: MOD_API } } })
  await start($)
  await $.command.run(run('routing on'))
  const ui = await statusPane($)
  expect(await ui.find({ text: /● running/ })).toBeDefined()
})

test('a launched session is known by its port alone, and its CLI runs where it was launched', async ($, on) => {
  const cwds: unknown[] = []
  mockProxy(on, { down: () => true, env: { LOCAL_PROXY_PORT: '9999', HOME: '/home/me' }, run: (_command, cwd) => { cwds.push(cwd); return {} } })
  await start($)
  const ui = await statusPane($)
  expect(await ui.find({ text: /launched through the proxy/ })).toBeDefined()
  await $.command.run(run('account'))
  expect(cwds).toEqual(['/project'])
})

test('/proxy <args> outside launch runs in the home folder, as the shared proxy does', async ($, on) => {
  const cwds: unknown[] = []
  mockProxy(on, { baseUrl: '', env: { HOME: '/home/me' }, run: (_command, cwd) => { cwds.push(cwd); return {} } })
  await start($)
  await $.command.run(run('account'))
  expect(cwds).toEqual(['/home/me'])
})

test('a session launched through the proxy shows no routing switch', async ($, on) => {
  const { spawned } = mockProxy(on, { store: { routing: true } })
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Status' })
  expect(await ui.find({ key: 'routing' })).toBeUndefined()
  expect(spawned).toEqual([])
})

test('a routed session takes the proxy context window only for models the proxy serves', async ($, on) => {
  let model = 'openai/gpt-x'
  const { clock } = mockProxy(on, { baseUrl: '', store: { routing: true }, model: () => model, routes: { ...ROUTED,
    'GET /admin/model-context?model=openai%2Fgpt-x': { context_window: 128000 },
    'GET /admin/model-context?model=claude-haiku-4-5': { context_window: 64000 },
  } })
  const writes: unknown[] = []
  on('env.set', ($, e) => { writes.push(e.value); return { value: undefined } })
  await start($)
  await clock.settle()
  expect(writes.at(-1)).toBe('128000')
  model = 'claude-haiku-4-5'
  await $.prompt.submit({ text: 'hi', origin: { kind: 'composer' } } as never)
  expect(writes.at(-1)).toBeUndefined()
})

/** One answered model request, as the engine streams it; the kit raises no engine `http.fetch` with it. */
async function step($: Dollar) {
  const stream = ($ as any).turn.step({ turnId: 't1', index: 0, model: 'claude-x', messageCount: 1 })
  for await (const _ of stream) { /* drained */ }
}

for (const [why, usage, warns] of [['answered', undefined, true], ['failed', null, false]] as const) {
  test(`a model request that ${why} without reaching the mod ${warns ? 'is told' : 'says nothing'} in the panel`, async ($, on) => {
    mockProxy(on, { baseUrl: '', routes: ROUTED, usage })
    await start($)
    const ui = await statusPane($)
    expect(await ui.find({ text: /do not reach this mod/ })).toBeUndefined()
    await step($)
    expect((await ui.find({ text: /do not reach this mod/ })) !== undefined).toBe(warns)
    expect(/do not reach this mod/.test((await $.command.run(run('routing'))).text ?? '')).toBe(warns)
  })
}

test('a launched session needs no model request of its own to reach the mod', async ($, on) => {
  mockProxy(on, { version: '2.1.300' })
  await start($)
  const ui = await statusPane($)
  await step($)
  expect(await ui.find({ text: /do not reach this mod|too old/ })).toBeUndefined()
})

for (const [version, isOld] of [['2.1.320', true], ['2.0.999', true], ['2.1.321', false], ['2.1.321-dev', false], ['2.2.0', false], ['3.0.0', false], ['unknown', false]] as const) {
  test(`Claude Code ${version} is ${isOld ? 'too old' : 'not called too old'} for routing`, async ($, on) => {
    mockProxy(on, { baseUrl: '', routes: ROUTED, version })
    await start($)
    const ui = await statusPane($)
    expect((await ui.find({ text: /too old.*2\.1\.321/ })) !== undefined).toBe(isOld)
  })
}

// The kit cannot raise an engine request, so `route` runs here over a stand-in
// `$`; e2e/routing-mod.test.ts drives it from a real Claude Code.
const MESSAGES = 'https://api.anthropic.com/v1/messages?beta=true'
async function send(model: string | undefined, opts: { url?: string; on?: boolean; from?: string; reply?: object | 'down' | 'policy'; status?: string; baseUrl?: string; pointed?: () => string; lost?: boolean; isAborted?: boolean } = {}) {
  const sent: { url: string; init?: any }[] = []
  const $ = {
    session: { id: async () => 'sess-1' },
    store: { get: async () => opts.on ?? true },
    env: { get: async (name: string) => name === 'ANTHROPIC_BASE_URL' ? opts.baseUrl : undefined },
    state: { get: async () => ({ value: undefined, version: 0 }), set: async () => ({ isSet: true, version: 1 }) },
    process: { run: async () => ({ exitCode: 0, stdout: opts.status ?? JSON.stringify({ address: BASE, version: REQUIRED_PROXY, api: MOD_API }), stderr: '' }) },
    http: { fetch: async (url: string) => {
      if (opts.pointed && url.startsWith(opts.baseUrl!)) return { ok: true, status: 200, headers: {}, text: opts.pointed() }
      if (opts.reply === 'down') throw new Error('$.http.fetch failed: ECONNREFUSED: Unable to connect')
      if (opts.reply === 'policy') throw new Error("$.http.fetch: refused: Couldn't verify your organization's policy")
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(opts.reply ?? { proxy: true, version: REQUIRED_PROXY, api: MOD_API }) }
    } },
  }
  const next = Object.assign(async (e: any) => { sent.push(e); if (opts.lost) throw new Error('$.http.fetch failed: ECONNRESET'); return { value: { status: 200, ok: true, headers: {}, text: '' } } }, { origin: { plugin: opts.from ?? 'engine' }, signal: { aborted: !!opts.isAborted } })
  const init = {
    method: 'POST',
    headers: { Authorization: '[redacted]', 'x-api-key': '[redacted]', 'x-claude-code-session-id': '[redacted]', 'anthropic-version': '2023-06-01' },
    body: model === undefined ? 'not json' : JSON.stringify({ model }),
    compress: 'gzip',
  }
  const { value } = await route($ as never, { url: opts.url ?? MESSAGES, init } as never, next as never) as any
  return { sent: sent[0], sends: sent.length, value }
}

// First: what this session is pointed at is settled once per load, for every test below.
test('a session that cannot be told launched or not keeps no wrong answer and holds up no Claude request', async () => {
  const baseUrl = 'http://127.0.0.1:7777'
  const late = { baseUrl, pointed: () => { throw new Error('$.http.fetch failed: timed out') } }
  expect((await send('claude-haiku-4-5', { ...late, on: false })).sent?.url).toBe(MESSAGES)
  const unsure = await send('openai/gpt-x', late)
  expect(unsure.sends).toBe(0)
  expect(JSON.parse(unsure.value.text).error.message).toContain('could not tell whether this session was launched')
  // Another program there, whose answer is not JSON: not launched.
  expect((await send('openai/gpt-x', { baseUrl, pointed: () => '<html>' })).sent?.url).toContain(`${BASE}/mod/`)
})

test('a request lost on its way to the proxy is told and never sent again', async () => {
  const { sends, value } = await send('openai/gpt-x', { lost: true })
  expect(sends).toBe(1)
  expect(value.status).toBe(400)
  expect(JSON.parse(value.text).error.message).toMatch(/went away before it answered: .*ECONNRESET.*not sent again/)
  // An interrupted turn stays one.
  await expect(send('openai/gpt-x', { lost: true, isAborted: true })).rejects.toThrow('ECONNRESET')
})

test('a routed request goes to the proxy uncompressed, marked and without the withheld credentials', async () => {
  const { sent } = await send('openai/gpt-x')
  expect(sent?.url).toBe(`${BASE}/mod/v1/messages?beta=true`)
  expect(sent?.init.headers).toEqual({ 'anthropic-version': '2023-06-01', 'x-local-proxy-mod': '1', 'x-claude-code-session-id': 'sess-1' })
  expect(sent?.init.compress).toBeUndefined()
  expect(sent?.init.body).toBe('{"model":"openai/gpt-x"}')
  const counted = await send('openai/gpt-x', { url: 'https://api.anthropic.com/v1/messages/count_tokens' })
  expect(counted.sent?.url).toBe(`${BASE}/mod/v1/messages/count_tokens`)
})

test('everything the mod does not route goes on untouched', async () => {
  for (const opts of [
    { on: false },
    { reply: { proxy: false, version: REQUIRED_PROXY, api: MOD_API } },
    { from: 'another-plugin' },
    { url: 'https://api.anthropic.com/api/oauth/profile' },
    { url: 'https://api.anthropic.com/v1/messages/batches' },
    { url: 'https://gateway.example/v1/messages' },
  ]) {
    const { sent } = await send('claude-haiku-4-5', opts)
    expect(sent?.url).toBe(opts.url ?? MESSAGES)
    expect(sent?.init.compress).toBe('gzip')
  }
})

test('a request the mod cannot route is refused with the cause, never sent', async () => {
  for (const [model, opts, cause] of [
    ['openai/gpt-x', { reply: 'down' }, /nothing answers at http:\/\/127\.0\.0\.1:9999/],
    ['openai/gpt-x', { reply: 'policy' }, /Claude Code refused the mod's request: Couldn't verify your organization's policy/],
    ['openai/gpt-x', { reply: { version: '0.31.0' } }, /too old/],
    ['openai/gpt-x', { reply: { proxy: true, version: '0.31.0' } }, /too old/],
    ['openai/gpt-x', { reply: { proxy: true, version: '9.0.0', api: MOD_API + 1 } }, /this mod is too old/],
    ['openai/gpt-x', { reply: 'down', status: 'running' }, /too old/],
    [undefined, {}, /JSON/],
  ] as const) {
    const { sent, value } = await send(model, opts)
    expect(sent).toBeUndefined()
    expect(value.status).toBe(400)
    expect(JSON.parse(value.text).error.message).toMatch(cause)
  }
})

test('with routing off, a proxy model is refused with what to do about it', async () => {
  for (const model of ['claude-opus-5-5+openai/gpt-x', 'anthropic:gpt-x', 'openai/gpt-x', 'gpt-x']) {
    const { sent, value } = await send(model, { on: false })
    expect(sent).toBeUndefined()
    expect(value.status).toBe(400)
    const { message } = JSON.parse(value.text).error
    expect(message).toContain('gpt-x is a proxy model and routing is off')
    expect(message).toContain('/proxy routing on')
  }
  for (const model of [undefined, 'claude-opus-5-5', 'claude-sonnet-4-5-20250929']) {
    expect((await send(model, { on: false })).sent?.url).toBe(MESSAGES)
  }
})

const CATALOG = [{ id: 'anthropic:openai/gpt-x', display_name: 'openai/gpt-x' }, { id: 'anthropic/claude-y', display_name: 'anthropic/claude-y' }]
const ROWS = [
  { model: 'claude-opus-5-5+openai/gpt-x', label: 'openai/gpt-x', description: 'local-proxy' },
  { model: 'claude-opus-5-5+anthropic/claude-y', label: 'anthropic/claude-y', description: 'local-proxy' },
]

test('the menu rows join the settings and leave them as they were', () => {
  const own = { model: 'my-model', label: 'Mine' }
  for (const text of [
    '{}',
    '{\n  "env": { "A": "é" },\n  "model": "opus"\n}\n'.replace('{ "A": "é" }', '{\n    "A": "é"\n  }'),
    JSON.stringify({ hooks: {}, modelPicker: { options: [own], replaceBuiltInOptions: true }, z: 1 }, null, '\t').replaceAll('\n', '\r\n'),
  ]) {
    const before = JSON.parse(text)
    const added = menuSettings(text, CATALOG)
    const { modelPicker, ...rest } = JSON.parse(added)
    const { modelPicker: had, ...others } = before
    expect(rest).toEqual(others)
    expect(modelPicker).toEqual({ ...had, options: [...(had?.options ?? []), ...ROWS] })
    expect(menuSettings(added, CATALOG)).toBe(added)
    // A changed catalog replaces the mod's rows only.
    expect(JSON.parse(menuSettings(added, CATALOG.slice(1))).modelPicker.options).toEqual([...(had?.options ?? []), ROWS[1]])
    expect(menuSettings(added, [])).toBe(text)
  }
})

test('a row the person wrote is neither doubled nor removed', () => {
  const text = JSON.stringify({ modelPicker: { options: [{ model: 'claude-opus-5-5+openai/gpt-x', label: 'my name' }] } }, null, 2)
  const added = menuSettings(text, CATALOG)
  expect(JSON.parse(added).modelPicker.options).toEqual([{ model: 'claude-opus-5-5+openai/gpt-x', label: 'my name' }, ROWS[1]])
  expect(menuSettings(added, [])).toBe(text)
})

test('settings the mod cannot read whole are refused', () => {
  for (const text of ['', '{ // note\n}', '[]', 'null', '{"modelPicker":[]}', '{"modelPicker":{"options":{}}}', '{"a":"\uFFFD"}']) {
    expect(() => menuSettings(text, CATALOG)).toThrow()
  }
})

/** An in-memory disk under the mod; `beforeRename` stands for another writer. */
function mockFiles(on: On, files: Record<string, string>, opts: { beforeRename?: () => void; failWrite?: boolean } = {}) {
  // The engine hands hooks absolute paths, with a drive on Windows.
  const at = (path: string) => path.replace(/^[A-Z]:/i, '').replaceAll('\\', '/')
  const version = (path: string) => Array.from(files[path] ?? '').reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 1)
  on('fs.exists', ($, e) => ({ value: at(e.path) in files }))
  on('fs.stat', ($, e) => ({ value: { kind: 'file' as const, size: 1, mtimeMs: 1, isLink: false, realPath: at(e.path), version: version(at(e.path)) } }) as never)
  on('fs.read', ($, e) => ({ value: files[at(e.path)] }) as never)
  on('fs.write', ($, e) => {
    files[at(e.path)] = opts.failWrite ? e.text.slice(0, 5) : e.text
    if (opts.failWrite) return { deny: 'ENOSPC' } as never
    opts.beforeRename?.()
    return { value: undefined } as never
  })
  on('fs.remove', ($, e) => { delete files[at(e.path)]; return { value: undefined } as never })
  on('fs.rename', ($, e) => { files[at(e.to)] = files[at(e.from)] ?? ''; delete files[at(e.from)]; return { value: undefined } })
}

const SETTINGS = '/cfg/settings.json'
const menuProxy = (on: On, routes: Record<string, unknown> = {}) =>
  mockProxy(on, { hasDisk: true, baseUrl: '', env: { CLAUDE_CONFIG_DIR: '/cfg' }, routes: { ...ROUTES, 'GET /v1/models': { data: CATALOG }, ...routes } })
async function menuPanel($: Dollar) {
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Status' })
  return ui
}

test('the panel writes the /model rows only once confirmed, and takes them back', async ($, on) => {
  const text = '{\n  "model": "opus"\n}'
  const files: Record<string, string> = { [SETTINGS]: text }
  mockFiles(on, files)
  menuProxy(on)
  const ui = await menuPanel($)
  await ui.press({ key: 'menu' })
  expect(await ui.find({ text: /modelPicker/ })).toBeDefined()
  expect(await ui.find({ text: /\/cfg\/settings\.json/ })).toBeDefined()
  await ui.press({ key: 'confirm-no' })
  expect(files).toEqual({ [SETTINGS]: text })
  await ui.press({ key: 'menu' })
  await ui.press({ key: 'confirm-yes' })
  expect(Object.keys(files)).toEqual([SETTINGS])
  expect(JSON.parse(files[SETTINGS]!)).toEqual({ model: 'opus', modelPicker: { options: ROWS } })
  await ui.press({ key: 'menu' })
  expect(files).toEqual({ [SETTINGS]: text })
})

test('the panel tells a changed catalog and updates the rows', async ($, on) => {
  const files: Record<string, string> = { [SETTINGS]: menuSettings('{}', CATALOG.slice(1)) }
  mockFiles(on, files)
  menuProxy(on)
  const ui = await menuPanel($)
  expect(await ui.find({ text: /catalog changed/ })).toBeDefined()
  await ui.press({ key: 'menu-update' })
  expect(JSON.parse(files[SETTINGS]!).modelPicker.options).toEqual(ROWS)
  expect(await ui.find({ text: /catalog changed/ })).toBeUndefined()
})

test('no settings file yet: one is created', async ($, on) => {
  const files: Record<string, string> = {}
  mockFiles(on, files)
  menuProxy(on)
  const ui = await menuPanel($)
  await ui.press({ key: 'menu' })
  await ui.press({ key: 'confirm-yes' })
  expect(JSON.parse(files[SETTINGS]!)).toEqual({ modelPicker: { options: ROWS } })
})

for (const [name, before, opts, routes, told, isRefusedFirst] of [
  ['a failed write', '{"a":1}', { failWrite: true }, {}, /ENOSPC/],
  ['a file that does not parse', '{ // note\n}', {}, {}, /not valid JSON/],
  ['an empty catalog', '{"a":1}', {}, { 'GET /v1/models': { data: [] } }, /no models/, true],
] as const) {
  test(`${name} leaves the settings as they were and says so`, async ($, on) => {
    const files: Record<string, string> = { [SETTINGS]: before }
    mockFiles(on, files, opts)
    menuProxy(on, routes)
    const ui = await menuPanel($)
    await ui.press({ key: 'menu' })
    if (!isRefusedFirst) await ui.press({ key: 'confirm-yes' })
    expect(files).toEqual({ [SETTINGS]: before })
    expect(await ui.find({ text: told })).toBeDefined()
  })
}

test('settings changed by someone else meanwhile are not overwritten', async ($, on) => {
  const files: Record<string, string> = { [SETTINGS]: '{}' }
  mockFiles(on, files, { beforeRename: () => { files[SETTINGS] = '{"theirs":1}' } })
  menuProxy(on)
  const ui = await menuPanel($)
  await ui.press({ key: 'menu' })
  await ui.press({ key: 'confirm-yes' })
  expect(files).toEqual({ [SETTINGS]: '{"theirs":1}' })
  expect(await ui.find({ text: /changed meanwhile/ })).toBeDefined()
})

test('forward launch: the mod finds the proxy through HTTPS_PROXY', { plugins: [STATUSLINE] }, async ($, on) => {
  const { commands } = mockProxy(on, { baseUrl: '', env: { HTTPS_PROXY: BASE } })
  await start($)
  expect(commands).not.toEqual([])
})

test('meter fills proportionally with an eighth-block edge', async () => {
  expect(meter(0, 4)).toBe('    ')
  expect(meter(50, 4)).toBe('██  ')
  expect(meter(100, 4)).toBe('████')
  expect(meter(31, 4)).toBe('█▎  ')
})

test('Logs tab draws ANSI-coloured proxy lines as plain text', async ($, on) => {
  // A real line from a proxy whose tracing wrote colour codes into its log file.
  const ansi = '\x1b[2m2026-10-07T18:50:55Z\x1b[0m \x1b[34mDEBUG\x1b[0m \x1b[2mtower_http\x1b[0m: finished'
  mockProxy(on, { routes: { ...ROUTES, 'GET /admin/logs?n=200': { lines: [ansi] } } })
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Logs' })
  expect(await ui.find({ text: '2026-10-07T18:50:55Z DEBUG tower_http: finished' })).toBeDefined()
  expect(plain(ansi)).toBe('2026-10-07T18:50:55Z DEBUG tower_http: finished')
})

test('SSE log events from the curl child reach the Logs tab', async ($, on) => {
  mockProxy(on, { sse: ['event: log\r\ndata: {"line":"hel', 'lo sse"}\r\n\r\n'] })
  await start($)
  await $.command.run(run(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-Logs' })
  expect(await ui.find({ text: /hello sse/ })).toBeDefined()
})

test('fuzzy account search matches provider and alias characters in order', async () => {
  expect(fuzzyMatch('oa/hm', 'openai/home')).toBe(true)
  expect(fuzzyMatch('opw', 'openai/work')).toBe(true)
  expect(fuzzyMatch('zz', 'openai/work')).toBe(false)
})

test('provider groups put pinned and default providers first', async () => {
  expect(providerOrder([
    { provider: 'zeta', alias: 'x', is_default: false },
    { provider: 'openai', alias: 'work', is_default: true },
    { provider: 'anthropic', alias: 'personal', is_default: false },
    { provider: 'google', alias: 'default', is_default: true },
  ], { anthropic: 'personal' })).toEqual(['anthropic', 'google', 'openai', 'zeta'])
})

test('quota reset time includes a local date-time and relative countdown', async () => {
  const reset = Date.UTC(2026, 9, 8, 12)
  const label = formatResetTime(String(reset / 1000), reset - 30 * 60 * 1000)
  expect(label).toMatch(/2026/)
  expect(label).toContain('(in 30m)')
  expect(label).not.toContain('UTC')
})

test('log tail wraps long lines and keeps the newest that fit', () => {
  expect(tailFit(['a', 'b'.repeat(25), 'c'], 4, 10)).toEqual(['b'.repeat(25), 'c'])
  expect(tailFit(['x'.repeat(100)], 2, 10)).toEqual(['x'.repeat(100)])
})


test('token reuse distinguishes missing telemetry from a reported zero', () => {
  expect(cacheTokenText(undefined)).toContain('unavailable')
  expect(cacheTokenText({ hit_requests: 0, reported_requests: 0, rate_percent: null, coverage_percent: 0,
    read_tokens: 0, write_tokens: 0, reported_input_tokens: 0, uncached_tokens: 0, read_percent: null })).toContain('n/a')
  expect(cacheTokenText({ hit_requests: 0, reported_requests: 1, rate_percent: 0, coverage_percent: 100,
    read_tokens: 0, write_tokens: 200, reported_input_tokens: 1000, uncached_tokens: 800, read_percent: 0 })).toBe('0% reused · 0 read · 200 written · 800 uncached')
})
