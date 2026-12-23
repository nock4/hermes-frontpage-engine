// Landed: once an edition is live, check the public site really serves it,
// take a screenshot of the page, and send Nick one Telegram photo message.
//
// Each edition is announced at most once. What has been announced is kept in
// press/state.json (not committed), so reruns stay quiet and a missed run is
// caught up by the next one. Never throws: a failed announcement must not turn
// a good run into a failed one.
//
//   live (by go-live time) -> site manifest says it is current -> browser sees
//   its plate and marks -> sendPhoto (text if the browser or the upload fails)

import fs from 'node:fs/promises'
import path from 'node:path'

import { INDEX_KEY, PARKED_KEY, mergeParked, normalizeParked } from '../../shared/edition-index.js'
import { sendPhoto, tell } from './telegram.mjs'
import { localDate } from './time.mjs'

const STATE_KEY = 'press/state.json'
const DEFAULT_SITE = 'https://daily.nockgarden.com'
export const LANDED_MAX_ATTEMPTS = 3
const SITE_TRIES = 3
const SITE_RETRY_MS = 20_000
const MAX_PHOTO_BYTES = 5 * 1024 * 1024
const DONE = new Set(['announced', 'seeded', 'superseded', 'given-up'])

const siteFrom = (env) => String(env.PRESS_SITE_URL || DEFAULT_SITE).replace(/\/+$/, '')
const dayLabel = (date) => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
  .format(new Date(`${date}T12:00:00Z`))
// Edition ids reach Telegram only in this shape; anything else is not echoed.
const safeId = (value) => (typeof value === 'string' && /^[a-z0-9-]{1,120}$/.test(value) ? value : 'another edition')
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// What the message says about an edition: its title and real source links from
// the package. Supporting sources are listed by URL only, never model text.
export async function landedEdition({ store, editionId, manifestItem = null }) {
  const edition = (await store.getJson(`editions/${editionId}/edition.json`)) || {}
  const bindings = (await store.getJson(`editions/${editionId}/source-bindings.json`))?.bindings || []
  const hero = bindings.find((binding) => String(binding.artifact_id || '').startsWith('hero-')) || bindings[0] || null
  const urls = (list) => [...new Set(list.map((binding) => binding.source_url).filter((url) => typeof url === 'string' && /^https?:\/\//.test(url)))]
  return {
    editionId,
    date: edition.date || manifestItem?.date || editionId.slice(0, 10),
    title: edition.title || manifestItem?.title || editionId,
    windows: bindings.length,
    anchor: hero?.source_url || null,
    supporting: urls(bindings.filter((binding) => binding !== hero)),
  }
}

export function landedCaption({ edition, siteUrl }) {
  const lines = [
    `Live now: ${dayLabel(edition.date)}: "${edition.title}"`,
    `${siteUrl.replace(/\/+$/, '')}/`,
    `${edition.windows} source window${edition.windows === 1 ? '' : 's'}`,
  ]
  if (edition.anchor) lines.push(`Source: ${edition.anchor}`)
  for (const url of edition.supporting) lines.push(`Supporting: ${url}`)
  const caption = lines.join('\n')
  if (caption.length <= 1024) return caption
  // Telegram's photo caption limit: shorten the title, keep every link.
  const over = caption.length - 1024
  const title = `${edition.title.slice(0, Math.max(1, edition.title.length - over - 1))}…`
  return landedCaption({ edition: { ...edition, title }, siteUrl }).slice(0, 1024)
}

// Ask the public site's manifest which edition it serves, with a short retry
// (the CDN can lag a push by a minute).
export async function checkSite({ siteUrl, editionId, fetchImpl = fetch, sleep = sleepMs, tries = SITE_TRIES, waitMs = SITE_RETRY_MS }) {
  let reason = 'the site was not checked'
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    if (attempt > 1) await sleep(waitMs)
    try {
      const response = await fetchImpl(`${siteUrl}/editions/index.json`, {
        signal: AbortSignal.timeout(20_000), headers: { 'cache-control': 'no-cache' },
      })
      if (!response.ok) {
        reason = `the site manifest returned HTTP ${response.status}`
        continue
      }
      const index = await response.json()
      if (index?.current_edition_id === editionId) return { ok: true }
      reason = `the site is serving ${safeId(index?.current_edition_id)}`
    } catch (error) {
      reason = `the site manifest could not be fetched (${error?.name || 'Error'})`
    }
  }
  return { ok: false, reason }
}

// A real browser view of the live page at 1440x900. Waits for the edition's
// plate and its marks (button.artifact), not network idle: provider embeds keep
// the network busy. Returns a fixed-string reason on failure.
async function captureSite({ siteUrl, editionId, timeoutMs = 60_000 }) {
  let browser
  try {
    const { chromium } = await import('playwright')
    browser = await chromium.launch()
  } catch {
    return { ok: false, reason: 'the browser could not start' }
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    try {
      await page.goto(`${siteUrl}/`, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    } catch {
      return { ok: false, reason: 'the page did not load' }
    }
    try {
      await page.waitForSelector('button.artifact', { state: 'attached', timeout: timeoutMs })
    } catch {
      return { ok: false, reason: 'no marks appeared on the page' }
    }
    try {
      await page.waitForFunction((id) => [...document.images].some((img) => img.complete && img.naturalWidth > 100
        && img.naturalHeight > 100 && img.currentSrc.includes(id)), editionId, { timeout: timeoutMs })
    } catch {
      return { ok: false, reason: 'the page did not show this edition\'s plate' }
    }
    const marks = await page.locator('button.artifact').count()
    await page.waitForTimeout(1500)
    for (const quality of [85, 70, 55]) {
      const image = await page.screenshot({ type: 'jpeg', quality })
      if (image.length < MAX_PHOTO_BYTES) return { ok: true, image, type: 'image/jpeg', marks }
    }
    return { ok: false, reason: 'the screenshot was too large' }
  } catch {
    return { ok: false, reason: 'the browser failed' }
  } finally {
    await browser.close().catch(() => {})
  }
}

// Site check then screenshot. Never throws.
async function verify({ siteUrl, editionId, fetchImpl, sleep, capture }) {
  const site = await checkSite({ siteUrl, editionId, fetchImpl, sleep })
  if (!site.ok) return { site }
  let shot
  try {
    shot = await capture({ siteUrl, editionId })
  } catch {
    shot = null
  }
  if (!shot?.ok || !shot.image) shot = { ok: false, reason: shot?.reason || 'the browser failed' }
  return { site, shot }
}

// The edition readers see now: the manifest plus every parked edition whose
// go-live time has passed (what the site's Pages Function serves).
async function liveManifest(store, now) {
  const index = (await store.getJson(INDEX_KEY)) || { current_edition_id: null, editions: [] }
  const parked = normalizeParked(await store.getJson(PARKED_KEY))
  return mergeParked(index, parked, now.getTime()).index
}

export async function announceLanded({
  store, now = new Date(), env = process.env, shadow = false,
  fetchImpl = fetch, capture = captureSite, sleep = sleepMs, log = console.log,
}) {
  try {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { status: 'skipped', reason: 'telegram not configured' }
    const siteUrl = siteFrom(env)
    const index = await liveManifest(store, now)
    const currentId = index.current_edition_id
    const state = (await store.getJson(STATE_KEY)) || {}
    const firstRun = !state.landed || typeof state.landed.editions !== 'object'
    const editions = firstRun ? {} : { ...state.landed.editions }
    const stamp = now.toISOString()
    const result = {}
    const save = () => store.putJson(STATE_KEY, { ...state, landed: { editions } })

    // First run: everything already live counts as announced, except the
    // current edition when it went live today (its morning message is due).
    const currentItem = index.editions.find((item) => item.edition_id === currentId) || null
    if (firstRun) {
      const announceCurrent = currentItem && (currentItem.date || currentId.slice(0, 10)) === localDate(now)
      result.seeded = index.editions.map((item) => item.edition_id).filter((id) => !(announceCurrent && id === currentId)).sort()
      for (const id of result.seeded) editions[id] = { status: 'seeded', at: stamp }
    }
    // A missed run: older editions that went live unannounced are only recorded.
    const superseded = index.editions.map((item) => item.edition_id).filter((id) => id !== currentId && !editions[id]).sort()
    for (const id of superseded) editions[id] = { status: 'superseded', at: stamp }
    if (superseded.length) result.superseded = superseded

    const entry = currentId ? editions[currentId] || { status: 'pending', attempts: 0 } : null
    if (!currentItem || DONE.has(entry.status)) {
      if (firstRun || superseded.length) await save()
      return { status: 'nothing-new', ...result }
    }

    const edition = await landedEdition({ store, editionId: currentId, manifestItem: currentItem })
    const caption = landedCaption({ edition, siteUrl })
    const send = (text) => tell(text, { env, fetchImpl, log, shadow })
    entry.attempts = (entry.attempts || 0) + 1
    editions[currentId] = entry
    const finish = async (outcome) => {
      if (outcome.status === 'announced') {
        editions[currentId] = { status: 'announced', how: outcome.how, at: stamp, attempts: entry.attempts }
      } else if (entry.attempts >= LANDED_MAX_ATTEMPTS) {
        editions[currentId] = { ...entry, status: 'given-up', at: stamp }
        log(`landed: giving up on ${currentId} after ${entry.attempts} attempts (${outcome.reason})`)
      }
      await save()
      return { ...result, editionId: currentId, ...outcome, attempts: entry.attempts }
    }

    const checked = await verify({ siteUrl, editionId: currentId, fetchImpl, sleep, capture })
    if (!checked.site.ok) {
      // One warning per edition, at the first failure; later attempts are quiet.
      if (!entry.warned) {
        const left = LANDED_MAX_ATTEMPTS - entry.attempts
        const warning = [
          `Frontpage landed check failed for ${dayLabel(edition.date)}: "${edition.title}"`,
          `${siteUrl}/editions/index.json: ${checked.site.reason}, expected ${currentId}.`,
          left > 0 ? `Checking again on the next ${left === 1 ? 'run' : `${left} runs`}; no further message unless it lands.` : 'Not checking again.',
        ].join('\n')
        if ((await send(warning)).sent) entry.warned = true
      }
      return finish({ status: 'not-live', reason: checked.site.reason })
    }

    if (checked.shot.ok) {
      const photo = await sendPhoto({ image: checked.shot.image, type: checked.shot.type, caption }, { env, fetchImpl, log, shadow })
      if (photo.sent) return finish({ status: 'announced', how: 'photo', marks: checked.shot.marks })
      const text = await send(`${caption}\nNote: the screenshot could not be uploaded.`)
      if (text.sent) return finish({ status: 'announced', how: 'text-fallback', marks: checked.shot.marks, photo: photo.reason })
      return finish({ status: 'not-sent', reason: text.reason })
    }
    const text = await send(`${caption}\nWarning: no screenshot: ${checked.shot.reason}.`)
    if (text.sent) return finish({ status: 'announced', how: 'text', screenshot: checked.shot.reason })
    return finish({ status: 'not-sent', reason: text.reason })
  } catch (error) {
    return { status: 'error', reason: error?.name || 'Error' }
  }
}

// Dry run for a person: the same site check and screenshot for the edition
// live now (or --edition), printing the would-be caption. Sends nothing and
// writes no press state.
export async function previewLanded({
  store, now = new Date(), env = process.env, editionId = null, out = null,
  fetchImpl = fetch, capture = captureSite, sleep = sleepMs,
}) {
  const siteUrl = siteFrom(env)
  const index = await liveManifest(store, now)
  const id = editionId || index.current_edition_id
  const edition = await landedEdition({ store, editionId: id, manifestItem: index.editions.find((item) => item.edition_id === id) })
  const checked = await verify({ siteUrl, editionId: id, fetchImpl, sleep, capture })
  const result = { editionId: id, siteUrl, site: checked.site.ok ? 'ok' : checked.site.reason, caption: landedCaption({ edition, siteUrl }) }
  if (checked.shot) {
    if (checked.shot.ok) {
      result.marks = checked.shot.marks
      result.bytes = checked.shot.image.length
      if (out) {
        await fs.mkdir(path.dirname(out), { recursive: true })
        await fs.writeFile(out, checked.shot.image)
        result.screenshot = out
      }
    } else {
      result.screenshot_failed = checked.shot.reason
    }
  }
  return result
}
