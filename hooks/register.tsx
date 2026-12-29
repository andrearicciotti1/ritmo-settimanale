import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { DayMark, History, Reading, WindowLog } from '../types'

const PANE = 'ritmo-settimanale'
const DAY = 86_400_000
const WEEK = 7 * DAY
const TOLERANCE = 3 // punti percentuali di scarto considerati "in linea"
const ASK = 3_000 // ogni quanto si guarda se l'app ha chiesto un aggiornamento
const TICK = 60_000 // ogni quanto una sessione controlla se c'è una lettura più nuova
// età oltre la quale la lettura si chiede ad Anthropic: poco meno di 20 minuti, il passo dell'attività in background
const POLL = 19 * 60_000
const RETRY = 15 * 60_000 // pausa dopo un rifiuto (es. 429)
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

const reading = atom({ plugin: 'ritmo-settimanale', key: 'reading' } as const, null)
const log = atom({ plugin: 'ritmo-settimanale', key: 'log' } as const, null)

// ---------- lingua (IT/EN) ----------
// La sceglie l'app per Mac (lingua.json accanto ai dati); senza app, segue $LANG.
type Lang = 'it' | 'en'
let LANG: Lang = 'it'
let langAt = 0
const tr = (it: string, en: string) => (LANG === 'it' ? it : en)
const GIORNI_IT = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab']
const GIORNI_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const giorno = (d: Date) => (LANG === 'it' ? GIORNI_IT : GIORNI_EN)[d.getDay()]

async function dataDir($: EngineInterface): Promise<string | null> {
  const home = ((await $.env.get('HOME')) || '').replace(/\/$/, '')
  return home ? `${home}/.claude/mods-data/ritmo-settimanale` : null
}

async function loadLang($: EngineInterface) {
  const now = Date.now()
  if (now - langAt < 30_000) return
  langAt = now
  try {
    const dir = await dataDir($)
    if (dir) {
      const o = JSON.parse(await $.fs.read(`${dir}/lingua.json`)) as { lang?: string }
      if (o.lang === 'it' || o.lang === 'en') { LANG = o.lang; return }
    }
  } catch {
    // nessuna scelta salvata
  }
  const env = ((await $.env.get('LANG')) || (await $.env.get('LC_ALL')) || '').toLowerCase()
  LANG = env.startsWith('it') ? 'it' : 'en'
}

// ---------- calcoli ----------

function dayKey(ms: number): string {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

function midnight(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const pct1 = (v: number) => (Math.round(v * 10) / 10).toLocaleString(LANG === 'it' ? 'it-IT' : 'en-GB')

type Pace = {
  used: number
  ideal: number
  ahead: number
  start: number
  end: number
  now: number
  usedToday: number
  budgetToday: number
  perDayFromNow: number
  daysLeft: number
  tone: 'ok' | 'warn' | 'bad' | 'spare'
  verdict: string
}

function pace(r: Reading, w: WindowLog | null, now: number): Pace | null {
  const end = Date.parse(r.resetsAt)
  if (!Number.isFinite(end)) return null
  const start = end - WEEK
  const used = r.pct
  const ideal = clamp((now - start) / WEEK, 0, 1) * 100
  const ahead = used - ideal

  const dayStart = Math.max(midnight(now), start)
  const dayEnd = Math.min(midnight(now) + DAY, end)
  const mark = w && w.resetsAt === r.resetsAt ? w.days[dayKey(now)] : undefined
  const startPct = mark ? mark.start : used
  const leftFromDayStart = Math.max(1, end - dayStart)
  const budgetToday = Math.max(0, 100 - startPct) * ((dayEnd - dayStart) / leftFromDayStart)
  const usedToday = Math.max(0, used - startPct)
  const daysLeft = Math.max(0, (end - now) / DAY)
  const perDayFromNow = daysLeft > 0 ? Math.max(0, 100 - used) / Math.max(daysLeft, 1 / 24) : 0

  let tone: Pace['tone'] = 'ok'
  let verdict = tr('in linea con il ritmo', 'on pace')
  if (used >= 100) {
    tone = 'bad'
    verdict = tr('limite settimanale raggiunto', 'weekly limit reached')
  } else if (ahead > TOLERANCE * 3) {
    tone = 'bad'
    verdict = tr(`avanti di ${pct1(ahead)} punti: rallenta`, `${pct1(ahead)} points ahead: slow down`)
  } else if (ahead > TOLERANCE) {
    tone = 'warn'
    verdict = tr(`un po' avanti (+${pct1(ahead)})`, `a bit ahead (+${pct1(ahead)})`)
  } else if (ahead < -TOLERANCE) {
    tone = 'spare'
    verdict = tr(`sotto il ritmo di ${pct1(-ahead)} punti`, `${pct1(-ahead)} points behind pace`)
  }

  return { used, ideal, ahead, start, end, now, usedToday, budgetToday, perDayFromNow, daysLeft, tone, verdict }
}

const COLORS = { ok: '#30a46c', warn: '#f5a524', bad: '#e5484d', spare: '#3e8ef7' }
const MUTED = '#8b8d98'

function resetText(end: number): string {
  const d = new Date(end)
  const h = String(d.getHours()).padStart(2, '0')
  const m = String(d.getMinutes()).padStart(2, '0')
  return tr(`${giorno(d)} ${d.getDate()} alle ${h}:${m}`, `${giorno(d)} ${d.getDate()} at ${h}:${m}`)
}

// ---------- disegni SVG ----------

function bandSvg(p: Pace): string {
  const W = 220
  const H = 14
  const fill = clamp(p.used, 0, 100) / 100 * W
  const tick = clamp(p.ideal, 0, 100) / 100 * W
  const c = COLORS[p.tone]
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `<rect x="0" y="3" width="${W}" height="8" rx="4" fill="${MUTED}" fill-opacity="0.25"/>` +
    `<rect x="0" y="3" width="${fill.toFixed(1)}" height="8" rx="4" fill="${c}"/>` +
    `<rect x="${(tick - 1).toFixed(1)}" y="0" width="2" height="${H}" rx="1" fill="${MUTED}"/>` +
    `</svg>`
  )
}

function chartSvg(p: Pace, w: WindowLog | null): string {
  const W = 560
  const H = 260
  const L = 40
  const R = 16
  const T = 16
  const B = 34
  const pw = W - L - R
  const ph = H - T - B
  const x = (t: number) => L + clamp((t - p.start) / WEEK, 0, 1) * pw
  const y = (v: number) => T + (1 - clamp(v, 0, 100) / 100) * ph
  const font = `font-family="-apple-system,'Segoe UI',system-ui,sans-serif" font-size="11" fill="${MUTED}"`
  const c = COLORS[p.tone]
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`

  // griglia orizzontale
  for (const v of [0, 25, 50, 75, 100]) {
    s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="${MUTED}" stroke-opacity="0.18"/>`
    s += `<text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" ${font}>${v}%</text>`
  }
  // giorni
  for (let i = 0; i <= 7; i++) {
    const t = p.start + i * DAY
    s += `<line x1="${x(t)}" x2="${x(t)}" y1="${T}" y2="${T + ph}" stroke="${MUTED}" stroke-opacity="0.12"/>`
    if (i < 7) {
      const d = new Date(t + DAY / 2)
      s += `<text x="${x(t + DAY / 2)}" y="${H - 12}" text-anchor="middle" ${font}>${giorno(d)} ${d.getDate()}</text>`
    }
  }
  // ritmo ideale
  s += `<line x1="${x(p.start)}" y1="${y(0)}" x2="${x(p.end)}" y2="${y(100)}" stroke="${MUTED}" stroke-width="1.5" stroke-dasharray="5 4"/>`

  // consumo reale: inizio di ogni giorno registrato + adesso
  const pts: Array<[number, number]> = []
  if (w) {
    for (const [k, m] of Object.entries(w.days).sort()) {
      const [yy = 0, mm = 1, dd = 1] = k.split('-').map(Number)
      const t = Math.max(new Date(yy, mm - 1, dd).getTime(), p.start)
      pts.push([t, m.start])
    }
  }
  pts.push([p.now, p.used])
  if (pts.length === 1) pts.unshift([p.start, 0])
  const line = pts.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  const area = `${x(pts[0]?.[0] ?? p.start).toFixed(1)},${y(0)} ${line} ${x(p.now).toFixed(1)},${y(0)}`
  s += `<polygon points="${area}" fill="${c}" fill-opacity="0.14"/>`
  s += `<polyline points="${line}" fill="none" stroke="${c}" stroke-width="2.5" stroke-linejoin="round"/>`

  // obiettivo di fine giornata
  const dayEnd = Math.min(midnight(p.now) + DAY, p.end)
  const target = p.used - p.usedToday + p.budgetToday
  s += `<line x1="${x(p.now)}" x2="${x(dayEnd)}" y1="${y(target)}" y2="${y(target)}" stroke="${c}" stroke-width="2" stroke-dasharray="2 3"/>`
  s += `<text x="${Math.min(x(dayEnd), W - R)}" y="${y(target) - 6}" text-anchor="end" ${font}>${tr('fine oggi', 'end of today')} ≤ ${pct1(target)}%</text>`

  // adesso
  s += `<circle cx="${x(p.now)}" cy="${y(p.used)}" r="4.5" fill="${c}"/>`
  s += `</svg>`
  return s
}

// ---------- registrazione ----------

type Last = { reading: Reading; log: WindowLog }

/** Da dove arriva una lettura: chiesta ora, portata da una risposta, o rimasta in memoria (età ignota). */
type Source = 'poll' | 'response' | 'memory'

/** Lo stesso reset arriva con frazioni di secondo diverse: si arrotonda al minuto, o la settimana si sdoppia. */
function sameReset(iso: string | undefined): string | undefined {
  const t = Date.parse(iso ?? '')
  return Number.isFinite(t) ? new Date(Math.round(t / 60_000) * 60_000).toISOString() : undefined
}

/** Falso se la lettura è più vecchia di quella già salvata, magari da un'altra sessione. */
function isNews(r: Reading, last: Reading | undefined, source: Source): boolean {
  if (!last || source === 'poll') return true
  const a = Date.parse(r.resetsAt)
  const b = Date.parse(last.resetsAt)
  if (a !== b) return a > b
  if (source === 'memory') return r.pct > last.pct
  return r.pct >= last.pct || r.at - last.at > 2 * TICK
}

async function show($: EngineInterface, l: Last) {
  await update($, log, () => l.log)
  await update($, reading, () => l.reading)
  const p = pace(l.reading, l.log, await $.clock.now())
  if (p) $.ui.status(tr(`Settimana ${pct1(p.used)}% · oggi ${pct1(p.usedToday)}/${pct1(p.budgetToday)}%`, `Week ${pct1(p.used)}% · today ${pct1(p.usedToday)}/${pct1(p.budgetToday)}%`))
}

/** L'accesso claude.ai della sessione; senza, la sessione lascia il compito a una collegata. */
async function signIn($: EngineInterface): Promise<string | null> {
  const auth = await $.session.authorize()
  return auth?.kind === 'bearer' ? auth.handle : null
}

/** Chiede ad Anthropic il consumo di adesso, che conta anche sito, telefono e sessioni cloud. */
async function poll($: EngineInterface, handle: string): Promise<SessionRateLimit[] | null> {
  const res = await $.http.fetch(USAGE_URL, {
    auth: handle,
    headers: { 'anthropic-beta': 'oauth-2025-04-20' },
    timeoutMs: 10_000,
  })
  if (!res.ok) return null
  const body = JSON.parse(res.text) as Record<string, { utilization?: number | null; resets_at?: string | null } | null>
  const limits: SessionRateLimit[] = []
  for (const kind of ['five_hour', 'seven_day']) {
    const w = body[kind]
    if (typeof w?.utilization !== 'number') continue
    limits.push({ kind, percentUsed: w.utilization, resetsAt: w.resets_at ?? undefined })
  }
  return limits.some(l => l.kind === 'seven_day') ? limits : null
}

/** Allinea la sessione all'ultima lettura di tutte; se è vecchia, una sola sessione ne chiede una nuova. */
function sync($: EngineInterface): Promise<void> {
  return (syncing ??= doSync($).finally(() => { syncing = null }))
}
// chi arriva mentre una lettura è in corso aspetta quella: `claude -p /ritmo` non deve chiudersi prima
let syncing: Promise<void> | null = null
let answering: Promise<void> | null = null

async function doSync($: EngineInterface) {
  const now = await $.clock.now()
  const last = (await $.store.get('last')) as Last | undefined
  const mine = await read($, reading)
  if (last && last.reading.at > (mine?.at ?? 0)) await show($, last)
  if (last && now - last.reading.at < POLL) return
  if (now < (((await $.store.get('nextPoll')) as number | undefined) ?? 0)) return
  const handle = await signIn($)
  if (!handle) return
  await $.store.set('nextPoll', now + POLL)
  let limits: SessionRateLimit[] | null = null
  try {
    limits = await poll($, handle)
  } catch {
    // rete assente o risposta illeggibile
  }
  if (limits) await record($, limits, 'poll')
  else await $.store.set('nextPoll', now + RETRY)
}

/** Il tasto Aggiorna dell'app scrive aggiorna.json: { at }. Una sola sessione risponde, subito, e scrive esito.json. */
function answerApp($: EngineInterface): Promise<void> {
  return (answering ??= doAnswer($).finally(() => { answering = null }))
}

async function doAnswer($: EngineInterface) {
  const dir = await dataDir($)
  if (!dir) return
  let at = 0
  try {
    at = Number((JSON.parse(await $.fs.read(`${dir}/aggiorna.json`)) as { at?: number }).at) || 0
  } catch {
    return // nessuna richiesta
  }
  const now = await $.clock.now()
  if (at <= (((await $.store.get('answered')) as number | undefined) ?? 0) || now - at > TICK) return
  const handle = await signIn($)
  if (!handle) return
  await $.store.set('answered', at)
  let limits: SessionRateLimit[] | null = null
  try {
    limits = await poll($, handle)
  } catch {
    // rete assente o risposta illeggibile
  }
  if (limits) await record($, limits, 'poll')
  await $.fs.write(`${dir}/esito.json`, JSON.stringify({ richiesta: at, ok: limits !== null }))
}

async function record($: EngineInterface, raw: SessionRateLimit[], source: Source) {
  await loadLang($)
  const limits = raw.map(l => ({ ...l, resetsAt: sameReset(l.resetsAt) }))
  const now = await $.clock.now()
  const week = limits.find(l => l.kind === 'seven_day')
  if (!week || !week.resetsAt) return
  const r: Reading = { pct: week.percentUsed, resetsAt: week.resetsAt, at: now }
  const last = (await $.store.get('last')) as Last | undefined
  if (!isNews(r, last?.reading, source)) {
    if (last) await show($, last)
    return
  }

  // ultima lettura di tutti i limiti: la legge anche lo screensaver MU/TH/UR
  await $.store.set('now', {
    at: now,
    limits: limits.map(l => ({ kind: l.kind, pct: l.percentUsed, resetsAt: l.resetsAt ?? null })),
  })

  // storico condiviso tra le sessioni, in $.store
  const key = `win:${r.resetsAt}`
  const saved = ((await $.store.get(key)) as WindowLog | undefined) ?? { resetsAt: r.resetsAt, days: {} }
  const k = dayKey(now)
  const prev: DayMark | undefined = saved.days[k]
  saved.days[k] = { start: prev ? Math.min(prev.start, r.pct) : r.pct, last: r.pct }
  await $.store.set(key, saved)
  await $.store.set('last', { reading: r, log: saved } satisfies Last)

  // registro di tutte le settimane (fino a un anno), per l'app e il widget macOS
  const hist = ((await $.store.get('hist')) as History | undefined) ?? { weeks: {} }
  for (const wk of (await $.store.keys()).filter(x => x.startsWith('win:'))) {
    const wl = (await $.store.get(wk)) as WindowLog | undefined
    if (!wl || hist.weeks[wl.resetsAt]) continue
    const lasts = Object.keys(wl.days).sort().map(d => wl.days[d]?.last ?? 0)
    hist.weeks[wl.resetsAt] = { resetsAt: wl.resetsAt, days: wl.days, final: Math.max(0, ...lasts), at: now }
  }
  hist.weeks[r.resetsAt] = { resetsAt: r.resetsAt, days: saved.days, final: r.pct, at: now }
  for (const old of Object.keys(hist.weeks).sort().slice(0, Math.max(0, Object.keys(hist.weeks).length - 52))) {
    delete hist.weeks[old]
  }
  await $.store.set('hist', hist)

  // copie in ~/.claude/mods-data/ritmo-settimanale/ per l'app macOS e il suo widget
  try {
    const dir = await dataDir($)
    if (dir) {
      await $.fs.write(
        `${dir}/stato.json`,
        JSON.stringify({
          version: 1,
          reading: r,
          log: saved,
          limits: limits.map(l => ({ kind: l.kind, pct: l.percentUsed, resetsAt: l.resetsAt ?? null })),
        }),
      )
      const weeks = Object.keys(hist.weeks).sort().map(k => hist.weeks[k])
      await $.fs.write(`${dir}/storico.json`, JSON.stringify({ version: 1, weeks }))
    }
  } catch {
    // file bloccato: lo riscrive la prossima lettura
  }

  // tieni solo le ultime due settimane
  const keys = (await $.store.keys()).filter(x => x.startsWith('win:')).sort()
  for (const old of keys.slice(0, Math.max(0, keys.length - 2))) await $.store.delete(old)

  await show($, { reading: r, log: saved })
}

async function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: tr('Ritmo settimanale', 'Weekly Pace') })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await loadLang($)
    await $.command.register({
      name: 'ritmo',
      description: tr('Grafico del consumo settimanale e quota di oggi', "Chart of the week's usage and today's share"),
    })
    const usage = await $.session.usage()
    await record($, usage.rateLimits, 'memory')
    // non si aspetta: la rete non deve rallentare l'avvio
    void sync($).catch(() => {})
    $.clock.every(TICK, () => void sync($).catch(() => {}))
    $.clock.every(ASK, () => void answerApp($).catch(() => {}))
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await record($, e.rateLimits, 'response')
    return next(e)
  })

  on('command.run', { command: 'ritmo' }, async $ => {
    await record($, (await $.session.usage()).rateLimits, 'memory')
    await answerApp($).catch(() => {})
    await sync($).catch(() => {})
    const r = await read($, reading)
    await openPane($)
    if (!r) return { text: tr('Nessuna lettura del limite settimanale ancora: arriva dopo la prima risposta (solo con abbonamento).', 'No weekly limit reading yet: it arrives after the first reply (subscription plans only).') }
    const p = pace(r, await read($, log), await $.clock.now())
    if (!p) return { text: tr('Lettura del limite non valida.', 'Invalid limit reading.') }
    return {
      text: tr(
        `Settimana: ${pct1(p.used)}% usato, ritmo ideale ${pct1(p.ideal)}% (${p.verdict}).\n` +
          `Oggi: ${pct1(p.usedToday)}% su ${pct1(p.budgetToday)}% disponibili.\n` +
          `Da qui al reset (${resetText(p.end)}): ${pct1(p.perDayFromNow)}% al giorno.`,
        `Week: ${pct1(p.used)}% used, ideal pace ${pct1(p.ideal)}% (${p.verdict}).\n` +
          `Today: ${pct1(p.usedToday)}% of ${pct1(p.budgetToday)}% available.\n` +
          `From now to the reset (${resetText(p.end)}): ${pct1(p.perDayFromNow)}% a day.`,
      ),
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    await loadLang($)
    const r = await read($, reading)
    if (e.props.hasSurvey || !r) return next(e)
    const p = pace(r, await read($, log), await $.clock.now())
    if (!p) return next(e)
    const ui = $.ui.resolve(e) as Record<string, any>
    const { Box, Text, Button } = ui
    const Svg = ui.Svg
    const c = COLORS[p.tone]
    const label = tr(
      `Settimana ${pct1(p.used)}% (ideale ${pct1(p.ideal)}%) · oggi ${pct1(p.usedToday)} di ${pct1(p.budgetToday)}% · ${p.verdict}`,
      `Week ${pct1(p.used)}% (ideal ${pct1(p.ideal)}%) · today ${pct1(p.usedToday)} of ${pct1(p.budgetToday)}% · ${p.verdict}`,
    )
    const blocks = 20
    const filled = Math.round(clamp(p.used, 0, 100) / 100 * blocks)
    const bar = '█'.repeat(filled) + '░'.repeat(blocks - filled)

    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        {Svg ? (
          <Svg source={bandSvg(p)} alt={tr(`Limite settimanale ${pct1(p.used)}%, ritmo ideale ${pct1(p.ideal)}%`, `Weekly limit ${pct1(p.used)}%, ideal pace ${pct1(p.ideal)}%`)} width={220} height={14} />
        ) : (
          <Text color={c}>{bar}</Text>
        )}
        <Text dimColor>{label}</Text>
        {Button && <Button key="grafico" label={tr('Grafico', 'Chart')} onPress={() => openPane($)} />}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await loadLang($)
    const ui = $.ui.resolve(e) as Record<string, any>
    const { Box, Text } = ui
    const Svg = ui.Svg
    const r = await read($, reading)
    if (!r) {
      return (
        <Box flexDirection="column">
          <Text dimColor>{tr('Nessuna lettura del limite settimanale ancora.', 'No weekly limit reading yet.')}</Text>
          <Text dimColor>{tr('Arriva dopo la prima risposta di Claude (solo con abbonamento).', "It arrives after Claude's first reply (subscription plans only).")}</Text>
        </Box>
      )
    }
    const w = await read($, log)
    const p = pace(r, w, await $.clock.now())
    if (!p) return <Text dimColor>{tr('Lettura del limite non valida.', 'Invalid limit reading.')}</Text>
    const c = COLORS[p.tone]

    return (
      <Box flexDirection="column" gap={1}>
        <Text bold color={c}>{p.verdict}</Text>
        <Text>
          {tr(
            `Usato ${pct1(p.used)}% · ritmo ideale ${pct1(p.ideal)}% · reset ${resetText(p.end)}`,
            `Used ${pct1(p.used)}% · ideal pace ${pct1(p.ideal)}% · reset ${resetText(p.end)}`,
          )}
        </Text>
        <Text>
          {tr(
            `Oggi: ${pct1(p.usedToday)}% su ${pct1(p.budgetToday)}% · da qui in poi ${pct1(p.perDayFromNow)}% al giorno`,
            `Today: ${pct1(p.usedToday)}% of ${pct1(p.budgetToday)}% · from now on ${pct1(p.perDayFromNow)}% a day`,
          )}
        </Text>
        {Svg ? (
          <Svg source={chartSvg(p, w)} alt={tr('Grafico del consumo settimanale contro il ritmo ideale', "Chart of the week's usage against the ideal pace")} width={560} height={260} />
        ) : (
          <Text dimColor>{tr("(grafico disponibile nell'app desktop)", '(chart available in the desktop app)')}</Text>
        )}
        <Text dimColor>
          {tr(
            'Linea tratteggiata: ritmo ideale per arrivare al 100% al reset. Colore: verde in linea, blu sotto il ritmo, giallo/rosso avanti.',
            'Dashed line: ideal pace to reach 100% at the reset. Colour: green on pace, blue behind pace, yellow/red ahead.',
          )}
        </Text>
      </Box>
    )
  })
}
