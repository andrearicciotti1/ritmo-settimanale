import { expect, mock, test } from 'claude-code/testing'

const T0 = Date.parse('2026-12-28T10:00:00Z')
const RESET = '2026-12-31T04:00:00.000Z'
const week = (percentUsed: number, resetsAt = RESET) => [{ kind: 'seven_day', percentUsed, resetsAt }]

/** Il motore finto: memoria con le letture di prima, la rete che risponde `api`. */
function engine(on: any, o: { memory: any[]; api: () => any; signedOut?: boolean; store?: Record<string, unknown> }) {
  const clock = mock.clock(on, { now: T0 })
  const store = new Map<string, any>(Object.entries(o.store ?? {}))
  const files = new Map<string, any>()
  let calls = 0
  mock.env(on, { HOME: '/h', LANG: 'it_IT' })
  on('store.get', (_: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', (_: any, e: any) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('fs.read', (_: any, e: any) => {
    const f = files.get(String(e.path).split('/').pop()!)
    if (!f) throw new Error('ENOENT')
    return { value: JSON.stringify(f) }
  })
  on('fs.write', (_: any, e: any) => { files.set(String(e.path).split('/').pop()!, JSON.parse(e.content ?? e.text ?? e.data)); return { value: undefined } })
  on('ui.open', () => ({ value: { isPlaced: false } }))
  on('command.register', () => ({ value: { command: 'ritmo' } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('session.usage', () => ({ value: { startedAt: T0, context: {}, rateLimits: o.memory } }))
  on('session.authorize', () => ({ value: o.signedOut ? null : { handle: 'x', kind: 'bearer' } }))
  on('http.fetch', () => { calls++; return { value: o.api() } })
  return { clock, store, files, stato: () => files.get('stato.json'), calls: () => calls }
}
const reply = (pct: number, resets_at = '2026-12-31T03:59:59.943648+00:00') => ({
  status: 200, ok: true, headers: {},
  text: JSON.stringify({ five_hour: { utilization: 12, resets_at: null }, seven_day: { utilization: pct, resets_at } }),
})
const start = ($: any) => $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

test('una sessione ferma si aggiorna da sola col consumo fatto altrove', async ($, on) => {
  let pct = 40
  const m = engine(on, { memory: week(35), api: () => reply(pct) })
  await start($)
  await m.clock.advance(21 * 60_000)
  pct = 47
  await m.clock.advance(21 * 60_000)
  expect(m.stato().reading.pct).toBe(47)
  expect(m.stato().reading.resetsAt).toBe(RESET)
  expect(m.calls() <= 3).toBe(true)
})

test('una lettura vecchia in memoria non copre quella nuova', async ($, on) => {
  const last = { reading: { pct: 50, resetsAt: RESET, at: T0 - 60_000 }, log: { resetsAt: RESET, days: {} } }
  const m = engine(on, { memory: week(30), api: () => reply(50), store: { last } })
  await start($)
  expect(m.store.get('last').reading.pct).toBe(50)
  expect(m.calls()).toBe(0)
})

test('dopo un 429 aspetta 15 minuti', async ($, on) => {
  const m = engine(on, { memory: [], api: () => ({ status: 429, ok: false, headers: {}, text: '' }) })
  await start($)
  await m.clock.advance(14 * 60_000)
  expect(m.calls()).toBe(1)
  await m.clock.advance(3 * 60_000)
  expect(m.calls()).toBe(2)
})

test('il tasto Aggiorna chiede subito, una volta sola', async ($, on) => {
  let pct = 40
  const m = engine(on, { memory: [], api: () => reply(pct) })
  await start($)
  await m.clock.advance(60_000)
  const before = m.calls()
  pct = 44
  const at = T0 + 60_000
  m.files.set('aggiorna.json', { at })
  await m.clock.advance(9_000)
  expect(m.calls()).toBe(before + 1)
  expect(m.stato().reading.pct).toBe(44)
  expect(m.files.get('esito.json')).toEqual({ richiesta: at, ok: true })
})

test('se Anthropic non risponde, il tasto lo dice', async ($, on) => {
  const m = engine(on, { memory: week(35), api: () => ({ status: 429, ok: false, headers: {}, text: '' }) })
  await start($)
  m.files.set('aggiorna.json', { at: T0 })
  await m.clock.advance(4_000)
  expect(m.files.get('esito.json').ok).toBe(false)
  expect(m.stato().reading.pct).toBe(35)
})

test('una sessione senza accesso lascia il tasto e i turni a quelle collegate', async ($, on) => {
  const m = engine(on, { memory: [], signedOut: true, api: () => reply(40) })
  await start($)
  m.files.set('aggiorna.json', { at: T0 })
  await m.clock.advance(9_000)
  expect(m.files.has('esito.json')).toBe(false)
  expect(m.store.has('answered')).toBe(false)
  expect(m.store.has('nextPoll')).toBe(false)
})

test('una sessione breve con /ritmo risponde al tasto prima di chiudersi', async ($, on) => {
  const m = engine(on, { memory: [], api: () => reply(66) })
  await start($)
  m.files.set('aggiorna.json', { at: T0 })
  await ($ as any).command.run({ command: 'ritmo', args: '' })
  expect(m.files.get('esito.json')).toEqual({ richiesta: T0, ok: true })
  expect(m.stato().reading.pct).toBe(66)
})
