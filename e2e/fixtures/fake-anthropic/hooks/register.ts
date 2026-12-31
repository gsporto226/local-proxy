import type { Register } from 'claude-code'

const REPLY = [
  { type: 'message_start', message: { id: 'msg_direct', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'REACHED-ANTHROPIC' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

export const register: Register = on => {
  on('http.fetch', ($, e, next) => {
    if (new URL(e.url).hostname !== 'api.anthropic.com') return next(e)
    if (!e.url.includes('/v1/messages')) return { value: { status: 404, ok: false, headers: {}, text: '{}' } }
    return { value: { status: 200, ok: true, headers: { 'content-type': 'text/event-stream' }, text: REPLY } }
  })
}
