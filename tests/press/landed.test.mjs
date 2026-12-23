import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { INDEX_KEY, PARKED_KEY } from '../../shared/edition-index.js'
import { LANDED_MAX_ATTEMPTS, announceLanded, checkSite, landedCaption, landedEdition, previewLanded } from '../../press/lib/landed.mjs'
import { flip } from '../../press/lib/run.mjs'
import { LocalStore } from '../../press/lib/store.mjs'
import { goLiveAt } from '../../press/lib/time.mjs'

const STATE_KEY = 'press/state.json'
const TOKEN = 'secret-token-123'
const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '42' }
const SITE = 'https://daily.nockgarden.com'

const ids = {
  a: '2099-01-01-alpha-v1',
  b: '2099-01-02-beta-v1',
  c: '2099-01-03-gamma-v1',
}
const dateOf = (id) => id.slice(0, 10)
const item = (id, live = false) => ({ edition_id: id, date: dateOf(id), title: `Title ${id}`, path: `/editions/${id}`, is_live: live })
const parkedEntry = (id) => ({ edition_id: id, date: dateOf(id), go_live_at: goLiveAt(dateOf(id)), manifest_item: item(id) })
// 06:20 Detroit time on the given date (EST in January).
const runAt = (date, hhmm = '11:20') => new Date(`${date}T${hhmm}:00Z`)

// A tiny real JPEG header is enough for the type sniff.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])

// source: 'jpeg' (default) writes the hero's poster; null leaves it out;
// 'dangling' points at a file that does not exist; 'webp' is not a photo type.
async function writeEdition(store, id, { supporting = [], source = 'jpeg' } = {}) {
  await store.putJson(`editions/${id}/edition.json`, { edition_id: id, date: dateOf(id), title: `The ${id.split('-')[3]} title` })
  const poster = `/editions/${id}/assets/source-hero.jpg`
  if (source === 'jpeg') await store.put(poster.slice(1), JPEG)
  if (source === 'png') await store.put(poster.slice(1), PNG)
  if (source === 'webp') await store.put(poster.slice(1), Buffer.from('RIFF\0\0\0\0WEBPVP8 '))
  await store.putJson(`editions/${id}/source-bindings.json`, { bindings: [
    ...supporting.map((url, i) => ({ artifact_id: `module-${i}`, source_url: url, title: 'model words that must not appear',
      source_visual: { poster_asset_path: `/editions/${id}/assets/module-${i}.jpg` } })),
    { artifact_id: `hero-${id}`, source_url: `https://x.com/anchor/status/${id.length}`, title: 'raw model title',
      ...(source ? { source_visual: { poster_asset_path: poster } } : {}) },
  ] })
}

async function fixture({ live = [ids.a], parked = [], state, supporting = {}, source = 'jpeg' } = {}) {
  const store = new LocalStore(await fs.mkdtemp(path.join(os.tmpdir(), 'landed-')))
  const editions = [...live].reverse().map((id, i) => item(id, i === 0))
  await store.putJson(INDEX_KEY, { current_edition_id: live.at(-1), editions })
  await store.putJson(PARKED_KEY, { version: 1, entries: parked.map(parkedEntry) })
  for (const id of [...live, ...parked]) await writeEdition(store, id, { supporting: supporting[id] || [], source })
  if (state !== undefined) await store.putJson(STATE_KEY, state)
  return store
}

// A site that serves the given edition, and a Telegram that records calls.
function world({ serving = () => null, telegram = () => ({ ok: true }) } = {}) {
  const sent = []
  const siteCalls = []
  const fetchImpl = async (url, init = {}) => {
    const text = String(url)
    if (text.startsWith('https://api.telegram.org/')) {
      const method = text.split('/').pop()
      const form = init.body instanceof FormData
      const body = form ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '[blob]'])) : JSON.parse(init.body)
      const blobs = form ? await Promise.all([...init.body.entries()].filter(([, v]) => typeof v !== 'string')
        .map(async ([k, v]) => ({ field: k, type: v.type, bytes: Buffer.from(await v.arrayBuffer()) }))) : []
      sent.push({ method, url: text, body, blobs })
      const outcome = telegram(method)
      if (outcome instanceof Error) throw outcome
      return new Response('{}', { status: outcome.ok ? 200 : 500 })
    }
    siteCalls.push(text)
    const current = serving()
    if (current instanceof Error) throw current
    return new Response(JSON.stringify({ current_edition_id: current, editions: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { sent, siteCalls, fetchImpl }
}

const SHOT = Buffer.from('jpeg-bytes')
const goodShot = async () => ({ ok: true, image: SHOT, type: 'image/jpeg', marks: 3 })
const noSleep = async () => {}
const quiet = () => {}

// The caption a Telegram call carried: a photo's caption, or the album's first item.
const captionOf = (call) => call.body.caption ?? JSON.parse(call.body.media || '[{}]')[0].caption

async function run(store, at, w, extra = {}) {
  return announceLanded({ store, now: at, env, fetchImpl: w.fetchImpl, capture: goodShot, sleep: noSleep, log: quiet, ...extra })
}

describe('landed caption', () => {
  it('is plain English: day, title, link, window count, one line per supporting source', async () => {
    const store = await fixture({ live: [ids.a], supporting: { [ids.a]: ['https://x.com/s/status/1', 'https://youtube.com/watch?v=2'] } })
    const edition = await landedEdition({ store, editionId: ids.a })
    const caption = landedCaption({ edition, siteUrl: SITE })
    expect(caption.split('\n')).toEqual([
      'Live now: Thu, Jan 1: "The alpha title"',
      'https://daily.nockgarden.com/',
      '3 source windows',
      `Source: https://x.com/anchor/status/${ids.a.length}`,
      'Supporting: https://x.com/s/status/1',
      'Supporting: https://youtube.com/watch?v=2',
    ])
    expect(caption).not.toContain('model words')
    expect(landedCaption({ edition: { ...edition, windows: 1, supporting: [] }, siteUrl: SITE })).toContain('\n1 source window\n')
    expect(landedCaption({ edition: { ...edition, title: 'x'.repeat(5000) }, siteUrl: SITE }).length).toBeLessThanOrEqual(1024)
  })
})

describe('landed announcement', () => {
  it('announces a flipped edition once with a screenshot, and never again on reruns', async () => {
    const store = await fixture({ live: [ids.a], parked: [ids.b], state: { landed: { editions: {} } } })
    const w = world({ serving: () => ids.b })
    const at = runAt(dateOf(ids.b))
    const flipped = await flip({ store, now: at })
    expect(flipped.applied).toEqual([ids.b])

    const first = await run(store, at, w)
    expect(first).toMatchObject({ status: 'announced', editionId: ids.b, how: 'album', marks: 3 })
    expect(w.sent).toHaveLength(1)
    // one album: the live screenshot first with the caption, then the anchor's source image
    expect(w.sent[0].method).toBe('sendMediaGroup')
    expect(w.sent[0].body.chat_id).toBe('42')
    const media = JSON.parse(w.sent[0].body.media)
    expect(media).toEqual([
      { type: 'photo', media: 'attach://photo1.jpg', caption: captionOf(w.sent[0]) },
      { type: 'photo', media: 'attach://photo2.jpg' },
    ])
    expect(w.sent[0].blobs.map((blob) => [blob.field, blob.type])).toEqual([['photo1.jpg', 'image/jpeg'], ['photo2.jpg', 'image/jpeg']])
    expect(w.sent[0].blobs[0].bytes.equals(SHOT)).toBe(true)
    expect(w.sent[0].blobs[1].bytes.equals(JPEG)).toBe(true)
    expect(captionOf(w.sent[0])).toMatch(/^Live now: Fri, Jan 2: "The beta title"\nhttps:\/\/daily\.nockgarden\.com\//)
    expect(w.siteCalls[0]).toBe(`${SITE}/editions/index.json`)

    // a later run the same day, and the next day before the next edition: nothing.
    expect((await run(store, runAt(dateOf(ids.b), '14:20'), w)).status).toBe('nothing-new')
    expect((await run(store, runAt(dateOf(ids.b), '23:20'), w)).status).toBe('nothing-new')
    expect(w.sent).toHaveLength(1)
    const state = await store.getJson(STATE_KEY)
    expect(state.landed.editions[ids.b]).toMatchObject({ status: 'announced', how: 'album' })
  })

  it('catches up after a missed run: announces only the current edition, older ones are marked without a message', async () => {
    const store = await fixture({ live: [ids.a], parked: [ids.b, ids.c], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const w = world({ serving: () => ids.c })
    const at = runAt(dateOf(ids.c))
    await flip({ store, now: at })
    const result = await run(store, at, w)
    expect(result).toMatchObject({ status: 'announced', editionId: ids.c, superseded: [ids.b] })
    expect(w.sent).toHaveLength(1)
    expect(captionOf(w.sent[0])).toContain('"The gamma title"')
    expect((await store.getJson(STATE_KEY)).landed.editions[ids.b].status).toBe('superseded')
  })

  it('announces an edition that is live by its go-live time even when no flip folded it (flip already ran, or never ran)', async () => {
    // flip already folded it in an earlier run whose announcement crashed
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const w = world({ serving: () => ids.b })
    expect((await run(store, runAt(dateOf(ids.b), '17:20'), w))).toMatchObject({ status: 'announced', editionId: ids.b })
    // still parked (e.g. a shadow run, which never flips): live by its time anyway
    const parkedOnly = await fixture({ live: [ids.a], parked: [ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    expect(await run(parkedOnly, runAt(dateOf(ids.b)), world({ serving: () => ids.b }))).toMatchObject({ status: 'announced', editionId: ids.b })
    // not live yet: nothing
    const early = await fixture({ live: [ids.a], parked: [ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const w2 = world({ serving: () => ids.a })
    expect((await run(early, runAt(dateOf(ids.b), '08:00'), w2)).status).toBe('nothing-new')
    expect(w2.sent).toHaveLength(0)
  })

  it('first run with no landed state: seeds every live edition, announcing only the current one when it went live today', async () => {
    const store = await fixture({ live: [ids.a, ids.b, ids.c] })
    const w = world({ serving: () => ids.c })
    const result = await run(store, runAt(dateOf(ids.c), '20:20'), w)
    expect(result).toMatchObject({ status: 'announced', editionId: ids.c, seeded: [ids.a, ids.b] })
    expect(w.sent).toHaveLength(1)
    const editions = (await store.getJson(STATE_KEY)).landed.editions
    expect(editions[ids.a].status).toBe('seeded')
    expect(editions[ids.b].status).toBe('seeded')
    expect(editions[ids.c].status).toBe('announced')
  })

  it('first run the day after the current edition went live: seeds it too and sends nothing', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { last_failure: { date: 'x', step: 'push' } } })
    const w = world({ serving: () => ids.b })
    const result = await run(store, runAt(dateOf(ids.c)), w)
    expect(result).toMatchObject({ status: 'nothing-new', seeded: [ids.a, ids.b] })
    expect(w.sent).toHaveLength(0)
    expect(w.siteCalls).toHaveLength(0)
    const state = await store.getJson(STATE_KEY)
    expect(state.last_failure).toEqual({ date: 'x', step: 'push' })
  })

  it('site serving another edition: one text warning naming what failed, retries next run, gives up after the last attempt without another message', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    let tries = 0
    const w = world({ serving: () => { tries += 1; return ids.a } })
    const first = await run(store, runAt(dateOf(ids.b)), w)
    expect(first).toMatchObject({ status: 'not-live', editionId: ids.b, attempts: 1 })
    expect(tries).toBe(3) // a short retry inside the run
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0].method).toBe('sendMessage')
    expect(w.sent[0].body.text).toContain(`Frontpage landed check failed for Fri, Jan 2: "The beta title"`)
    expect(w.sent[0].body.text).toContain(`the site is serving ${ids.a}`)
    expect(w.sent[0].body.text).toContain('https://daily.nockgarden.com/editions/index.json')

    for (let attempt = 2; attempt <= LANDED_MAX_ATTEMPTS; attempt += 1) {
      const next = await run(store, runAt(dateOf(ids.b), `${10 + attempt * 3}:20`), w)
      expect(next.attempts).toBe(attempt)
    }
    expect((await store.getJson(STATE_KEY)).landed.editions[ids.b].status).toBe('given-up')
    expect((await run(store, runAt(dateOf(ids.b), '23:50'), w)).status).toBe('nothing-new')
    expect(w.sent).toHaveLength(1)
  })

  it('site recovers on a later run: the photo still goes out', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    let serving = ids.a
    const w = world({ serving: () => serving })
    await run(store, runAt(dateOf(ids.b)), w)
    serving = ids.b
    expect(await run(store, runAt(dateOf(ids.b), '14:20'), w)).toMatchObject({ status: 'announced', how: 'album' })
    expect(w.sent.map((call) => call.method)).toEqual(['sendMessage', 'sendMediaGroup'])
  })

  it('site unreachable counts as not live, with a fixed reason', async () => {
    const outcome = await checkSite({ siteUrl: SITE, editionId: ids.b, sleep: noSleep,
      fetchImpl: async () => { throw new TypeError('fetch failed') } })
    expect(outcome).toEqual({ ok: false, reason: 'the site manifest could not be fetched (TypeError)' })
  })

  it('browser failure: falls back to a text message that names what failed, and counts as announced', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const w = world({ serving: () => ids.b })
    const result = await run(store, runAt(dateOf(ids.b)), w, { capture: async () => ({ ok: false, reason: 'no marks appeared on the page' }) })
    expect(result).toMatchObject({ status: 'announced', how: 'text', screenshot: 'no marks appeared on the page' })
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0].method).toBe('sendMessage')
    expect(w.sent[0].body.text).toMatch(/^Live now: Fri, Jan 2: "The beta title"/)
    expect(w.sent[0].body.text).toContain('Warning: no screenshot: no marks appeared on the page.')
    // a capture that throws is a browser failure too
    const store2 = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: {} } } })
    const thrown = await run(store2, runAt(dateOf(ids.b)), world({ serving: () => ids.b }), { capture: async () => { throw new Error('boom') } })
    expect(thrown).toMatchObject({ status: 'announced', how: 'text', screenshot: 'the browser failed' })
  })

  it('no source image (none, dangling, or not a photo type): sends the screenshot alone', async () => {
    for (const source of [null, 'dangling', 'webp']) {
      const store = await fixture({ live: [ids.a, ids.b], source, state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
      const w = world({ serving: () => ids.b })
      expect(await run(store, runAt(dateOf(ids.b)), w)).toMatchObject({ status: 'announced', how: 'photo' })
      expect(w.sent.map((call) => call.method)).toEqual(['sendPhoto'])
      expect(w.sent[0].blobs[0].bytes.equals(SHOT)).toBe(true)
      expect(captionOf(w.sent[0])).toMatch(/^Live now: Fri, Jan 2:/)
    }
  })

  it('a PNG source image goes into the album as a PNG', async () => {
    const store = await fixture({ live: [ids.a, ids.b], source: 'png', state: { landed: { editions: {} } } })
    const w = world({ serving: () => ids.b })
    expect(await run(store, runAt(dateOf(ids.b)), w)).toMatchObject({ status: 'announced', how: 'album' })
    expect(w.sent[0].blobs.map((blob) => [blob.field, blob.type])).toEqual([['photo1.jpg', 'image/jpeg'], ['photo2.png', 'image/png']])
  })

  it('album upload fails (HTTP or network error): falls back to the screenshot alone', async () => {
    for (const failure of [{ ok: false }, new TypeError('fetch failed')]) {
      const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
      const w = world({ serving: () => ids.b, telegram: (method) => (method === 'sendMediaGroup' ? failure : { ok: true }) })
      const result = await run(store, runAt(dateOf(ids.b)), w)
      expect(result).toMatchObject({ status: 'announced', how: 'photo-fallback', album: failure instanceof Error ? 'telegram TypeError' : 'telegram HTTP 500' })
      expect(w.sent.map((call) => call.method)).toEqual(['sendMediaGroup', 'sendPhoto'])
      expect(w.sent[1].blobs).toHaveLength(1)
      expect(w.sent[1].blobs[0].bytes.equals(SHOT)).toBe(true)
      expect(captionOf(w.sent[1])).toMatch(/^Live now: Fri, Jan 2:/)
      expect((await store.getJson(STATE_KEY)).landed.editions[ids.b]).toMatchObject({ status: 'announced', how: 'photo-fallback' })
    }
  })

  it('album and photo uploads both fail: falls back to the text message', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const w = world({ serving: () => ids.b, telegram: (method) => ({ ok: method === 'sendMessage' }) })
    const result = await run(store, runAt(dateOf(ids.b)), w)
    expect(result).toMatchObject({ status: 'announced', how: 'text-fallback', album: 'telegram HTTP 500', photo: 'telegram HTTP 500' })
    expect(w.sent.map((call) => call.method)).toEqual(['sendMediaGroup', 'sendPhoto', 'sendMessage'])
    expect(w.sent[2].body.text).toContain('Note: the screenshot could not be uploaded.')
  })

  it('Telegram down entirely: never throws, never logs the token, retries next run', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const lines = []
    const w = world({ serving: () => ids.b, telegram: () => new TypeError(`request to https://api.telegram.org/bot${TOKEN}/sendPhoto failed`) })
    const result = await run(store, runAt(dateOf(ids.b)), w, { log: (line) => lines.push(line) })
    expect(result).toMatchObject({ status: 'not-sent', attempts: 1 })
    expect(JSON.stringify(result) + lines.join('\n')).not.toContain(TOKEN)
    expect(lines.join('\n')).toContain(`landed: ${ids.b} attempt 1 of ${LANDED_MAX_ATTEMPTS} failed (telegram TypeError); retrying on the next run`)
    expect((await store.getJson(STATE_KEY)).landed.editions[ids.b]).toMatchObject({ status: 'pending', attempts: 1, last_reason: 'telegram TypeError' })
    const retry = await run(store, runAt(dateOf(ids.b), '14:20'), world({ serving: () => ids.b }))
    expect(retry).toMatchObject({ status: 'announced', how: 'album', attempts: 2 })
  })

  it('a network error on every send is a failed attempt each run, up to the cap, then given up quietly', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const network = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
    const w = world({ serving: () => ids.b, telegram: () => network })
    for (let attempt = 1; attempt <= LANDED_MAX_ATTEMPTS; attempt += 1) {
      const result = await run(store, runAt(dateOf(ids.b), `${10 + attempt * 3}:20`), w)
      expect(result).toMatchObject({ status: 'not-sent', reason: 'telegram TypeError ECONNRESET', attempts: attempt })
    }
    expect(w.sent.map((call) => call.method)).toEqual(Array(LANDED_MAX_ATTEMPTS).fill(['sendMediaGroup', 'sendPhoto', 'sendMessage']).flat())
    expect((await store.getJson(STATE_KEY)).landed.editions[ids.b]).toMatchObject({ status: 'given-up', attempts: LANDED_MAX_ATTEMPTS })
    expect((await run(store, runAt(dateOf(ids.b), '23:50'), w)).status).toBe('nothing-new')
    expect(w.sent).toHaveLength(LANDED_MAX_ATTEMPTS * 3)
  })

  it('a broken store never throws out of the announcement', async () => {
    const store = { getJson: async () => { throw new Error('disk gone') }, putJson: async () => {} }
    expect(await announceLanded({ store, now: new Date(), env, log: quiet })).toEqual({ status: 'error', reason: 'Error' })
  })

  it('without Telegram env: a no-op that fetches nothing and writes no state', async () => {
    const store = await fixture({ live: [ids.a, ids.b] })
    const w = world({ serving: () => ids.b })
    let captured = 0
    const result = await announceLanded({ store, now: runAt(dateOf(ids.b)), env: {}, fetchImpl: w.fetchImpl, capture: async () => { captured += 1; return goodShot() }, sleep: noSleep, log: quiet })
    expect(result).toEqual({ status: 'skipped', reason: 'telegram not configured' })
    expect(w.siteCalls).toHaveLength(0)
    expect(captured).toBe(0)
    expect(await store.getJson(STATE_KEY)).toBeNull()
  })

  it('tags shadow runs [shadow] in captions and warnings', async () => {
    const store = await fixture({ live: [ids.a], parked: [ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const w = world({ serving: () => ids.b })
    await run(store, runAt(dateOf(ids.b)), w, { shadow: true })
    expect(captionOf(w.sent[0])).toMatch(/^\[shadow\] Live now: /)
    const store2 = await fixture({ live: [ids.a], parked: [ids.b], state: { landed: { editions: { [ids.a]: { status: 'announced' } } } } })
    const w2 = world({ serving: () => ids.a })
    await run(store2, runAt(dateOf(ids.b)), w2, { shadow: true })
    expect(w2.sent[0].body.text).toMatch(/^\[shadow\] Frontpage landed check failed/)
  })

  it('PRESS_SITE_URL overrides the site checked and linked', async () => {
    const store = await fixture({ live: [ids.a, ids.b], state: { landed: { editions: {} } } })
    const w = world({ serving: () => ids.b })
    await run(store, runAt(dateOf(ids.b)), w, { env: { ...env, PRESS_SITE_URL: 'https://preview.example.test/' } })
    expect(w.siteCalls[0]).toBe('https://preview.example.test/editions/index.json')
    expect(captionOf(w.sent[0]).split('\n')[1]).toBe('https://preview.example.test/')
  })
})

describe('landed preview (dry run)', () => {
  it('verifies and screenshots without Telegram or state, and writes the screenshot', async () => {
    const store = await fixture({ live: [ids.a, ids.b] })
    const w = world({ serving: () => ids.b })
    const out = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'landed-out-')), 'shot.jpg')
    const result = await previewLanded({ store, now: runAt(dateOf(ids.b)), env, fetchImpl: w.fetchImpl, capture: goodShot, sleep: noSleep, out })
    expect(result).toMatchObject({ editionId: ids.b, site: 'ok', marks: 3, screenshot: out })
    expect(result.caption).toMatch(/^Live now: Fri, Jan 2:/)
    expect(String(await fs.readFile(out))).toBe('jpeg-bytes')
    // the source image that would ride in the album, next to the screenshot
    expect(result.would_send).toBe('sendMediaGroup (screenshot + source image)')
    expect(result.source_image).toMatchObject({ path: `/editions/${ids.b}/assets/source-hero.jpg`, type: 'image/jpeg', bytes: JPEG.length, file: out.replace(/\.jpg$/, '-source.jpg') })
    expect((await fs.readFile(result.source_image.file)).equals(JPEG)).toBe(true)
    const bare = await previewLanded({ store: await fixture({ live: [ids.a, ids.b], source: null }), now: runAt(dateOf(ids.b)), env, fetchImpl: w.fetchImpl, capture: goodShot, sleep: noSleep })
    expect(bare).toMatchObject({ source_image: null, would_send: 'sendPhoto (screenshot)' })
    expect(w.sent).toHaveLength(0)
    expect(await store.getJson(STATE_KEY)).toBeNull()
  })
})

describe('flip is unchanged', () => {
  it('folds due editions and reports the same shape, with no site check unless asked', async () => {
    const store = await fixture({ live: [ids.a], parked: [ids.b] })
    const result = await flip({ store, now: runAt(dateOf(ids.b)) })
    expect(result).toEqual({ applied: [ids.b], current: ids.b, site: null })
    expect((await store.getJson(INDEX_KEY)).current_edition_id).toBe(ids.b)
    expect((await store.getJson(PARKED_KEY)).entries).toEqual([])
    expect(await store.getJson(STATE_KEY)).toBeNull()
  })
})
