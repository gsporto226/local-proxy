// The mod's rows in the person's settings.json, as text in and text out.

// The proxy's ids in Claude Code: the Code Mode prefix (`/model` rows) and the gateway marker.
const CODE_MODE_PREFIX = 'claude-opus-5-5+'
export const PROXY_ID = /^(?:claude-opus-5-5\+)?(?:anthropic:)?/

export type CatalogModel = { id: string; display_name: string }

/** The proxy's catalog as `/model` rows. The ids keep Code Mode on, as in `launch`. */
const menuRows = (catalog: readonly CatalogModel[]) => catalog.map(m => ({
  model: CODE_MODE_PREFIX + m.id.replace(PROXY_ID, ''),
  label: m.display_name,
  description: 'local-proxy',
}))
type MenuRow = ReturnType<typeof menuRows>[number]
// A row says itself that the mod wrote it, so nothing else has to remember.
export const isMenuRow = (row: any): row is MenuRow =>
  row?.description === 'local-proxy' && String(row.model).startsWith(CODE_MODE_PREFIX)

/** The settings in `text`; throws on whatever a rewrite could lose. */
export function parseSettings(text: string): { settings: Record<string, unknown>; picker: Record<string, unknown>; options: unknown[] } {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
  let settings: unknown
  try {
    settings = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('it is not valid JSON')
  }
  // U+FFFD: bytes that are not UTF-8, already lost in reading.
  if (!isObject(settings) || text.includes('\uFFFD')) throw new Error('it is not a UTF-8 JSON object')
  const picker = settings.modelPicker ?? {}
  if (!isObject(picker) || !Array.isArray(picker.options ?? [])) throw new Error('its modelPicker has an unknown shape')
  return { settings, picker, options: (picker.options ?? []) as unknown[] }
}

/**
 * settings.json with the mod's `/model` rows made those of `catalog` (none for
 * an empty one). The person's rows, other settings and formatting stay.
 */
export function menuSettings(text: string, catalog: readonly CatalogModel[]) {
  const { settings, picker, options } = parseSettings(text)
  const kept = options.filter(row => !isMenuRow(row))
  const added = menuRows(catalog).filter(row => !kept.some((own: any) => own?.model === row.model))
  const next = [...kept, ...added]
  if (JSON.stringify(next) === JSON.stringify(options)) return text
  const { modelPicker: _, ...rest } = settings
  const isEmpty = !next.length && Object.keys(picker).every(key => key === 'options')
  const value = isEmpty ? rest : { ...settings, modelPicker: { ...picker, options: next } }
  const json = JSON.stringify(value, null, /^\uFEFF?\s*\{\r?\n([ \t]+)/.exec(text)?.[1] ?? 2)
  return (text.startsWith('\uFEFF') ? '\uFEFF' : '')
    + (text.includes('\r\n') ? json.replaceAll('\n', '\r\n') : json)
    + /\s*$/.exec(text)![0]
}
