// Supporting source windows (PRESS_SUPPORTING_WINDOWS=1; off by default).
//
// After the plate and its anchor exist, offer a few more of Nick's saves as
// windows on other real marks in the plate:
//
//   pool -> verify -> place (one bounded model call) -> validate
//
// Rules (Nick: "the main artwork should stay new while the supporting windows repeat"):
//   - The anchor is untouched: still one-use across the archive (pick.mjs).
//   - A supporting window may repeat after a 30-day cooldown, never if it was in
//     the previous edition, never twice in one edition, and never the anchor.
//   - A family is one source: an X status id under any handle/spelling, or an
//     NTS track's YouTube URL plus its saved Bandcamp/SoundCloud fallback. A
//     cooldown hit on any member blocks the whole family.
//   - Zero windows is a valid answer. Nothing is padded.
//   - Nothing here may block an edition: every failure becomes a note and the
//     edition ships with the anchor only.

import crypto from 'node:crypto'
import dns from 'node:dns/promises'

import sharp from 'sharp'

import { fetchVettedImage } from '../../scripts/lib/fetch-vetted-image.mjs'
import { SUPPORTING_REPEAT_COOLDOWN_DAYS } from '../../scripts/lib/source-ledger.mjs'
import { extractBandcampEmbedHtml, youtubeEmbedStatus } from '../../scripts/lib/source-inspection.mjs'
import { fetchVettedRemoteUrl } from '../../scripts/lib/source-image-network-policy.mjs'
import { youtubeId } from '../../scripts/lib/source-url-policy.mjs'
import { slugify } from '../../scripts/lib/string-utils.mjs'
import { loadSource, sourceKey } from './pick.mjs'
import { supportingRequest } from './prompts.mjs'
import { acceptMap } from './steps.mjs'
import { addDays } from './time.mjs'

export const SUPPORTING_KEY = 'press/supporting.json'
const CHANNELS = ['x-bookmark', 'youtube-like', 'nts-like', 'manual-curation']
const MAX_OFFERED = 8
const MAX_NOMINATED = 12
const MAX_PICKS = 5
const ANCHOR_RESERVE = 7
const MIN_SIDE = 0.04
const MIN_AREA = 0.004
const MAX_OVERLAP = 0.3
const MIN_IMAGE_SIDE = 200
// Readers' browsers load supporting media from the published page, so check it
// the same way: some hosts (for example museum IIIF servers) refuse images
// requested with a cross-site Referer. Such media is never offered.
const SITE_REFERER = 'https://daily.nockgarden.com/'

export const supportingEnabled = (env = process.env) => env.PRESS_SUPPORTING_WINDOWS === '1'

export function familyKeys(candidate) {
  return [...new Set([candidate.url, ...(candidate.fallback_urls || [])].filter(Boolean).map(sourceKey))]
}

// --- history ----------------------------------------------------------------

// Every earlier use of a source with its date: anchors from the ledger,
// supporting uses from the ledger, and every binding of the published archive
// (including a binding's saved track family).
export function historyFromArchive({ ledger, archive = [] }) {
  const uses = []
  for (const [key, record] of Object.entries(ledger?.used || {})) if (record?.date) uses.push({ key, edition_id: record.edition_id || null, date: record.date })
  for (const [key, records] of Object.entries(ledger?.supporting || {})) {
    for (const record of Array.isArray(records) ? records : []) if (record?.date) uses.push({ key, edition_id: record.edition_id || null, date: record.date })
  }
  for (const edition of archive) {
    for (const binding of edition.bindings || []) {
      for (const url of [binding?.source_url, ...(binding?.track_family_urls || [])]) {
        if (typeof url === 'string' && /^https?:\/\//.test(url)) uses.push({ key: sourceKey(url), edition_id: edition.edition_id, date: edition.date })
      }
    }
  }
  return uses
}

export function previousEditionId({ index, parked, date }) {
  const editions = [...(parked?.entries || []), ...(index?.editions || [])]
  return editions.filter((edition) => edition?.date && edition.date < date)
    .sort((a, b) => b.date.localeCompare(a.date))[0]?.edition_id || null
}

const sameKey = (left, right) => left === right

// Why a candidate may not be a supporting window today, or null.
export function supportingBlock(candidate, { uses = [], date, previousEditionId: previous = null, anchorKeys = [], cooldownDays = SUPPORTING_REPEAT_COOLDOWN_DAYS }) {
  const family = familyKeys(candidate)
  if (family.some((key) => anchorKeys.includes(key))) return 'is the anchor'
  const cutoff = addDays(date, -cooldownDays)
  for (const use of uses) {
    if (!family.some((key) => sameKey(key, use.key))) continue
    if (previous && use.edition_id === previous) return `was in the previous edition (${previous})`
    if (use.date >= cutoff) return `in cooldown (used ${use.date}${use.edition_id ? ` in ${use.edition_id}` : ''})`
  }
  return null
}

// --- pool -------------------------------------------------------------------

const rotation = (date, key) => crypto.createHash('sha1').update(`${date}:${key}`).digest('hex')

// A bounded, channel-mixed list of candidates that may be offered today.
export function buildSupportingPool({ xCandidates = [], notes = [], uses = [], date, previousEditionId: previous = null, anchor, reservedKeys = [], skipped = {}, limit = MAX_NOMINATED }) {
  const anchorKeys = familyKeys(anchor)
  const used = new Set(uses.map((use) => use.key))
  const audit = { considered: 0, blocked: 0, no_media: 0, reserved: 0, duplicate: 0, nominated: 0 }
  const lanes = new Map(CHANNELS.map((channel) => [channel, []]))
  const taken = new Set()
  const consider = (candidate) => {
    audit.considered += 1
    const family = familyKeys(candidate)
    if (!family.length) return
    if (family.some((key) => taken.has(key))) { audit.duplicate += 1; return }
    if (supportingBlock(candidate, { uses, date, previousEditionId: previous, anchorKeys })) { audit.blocked += 1; return }
    for (const key of family) taken.add(key)
    lanes.get(candidate.channel)?.push({ ...candidate, key: family[0], family, repeat: family.some((key) => used.has(key)) })
  }
  for (const raw of xCandidates) {
    if (!raw || typeof raw.url !== 'string' || !/\/status\/\d+/.test(raw.url)) continue
    const candidate = { ...raw, channel: 'x-bookmark', fallback_urls: [], media_urls: Array.isArray(raw.media_urls) ? raw.media_urls : [] }
    const key = sourceKey(candidate.url)
    if (!candidate.media_urls.length || (skipped[key]?.count || 0) >= 2) { audit.no_media += 1; continue }
    if (reservedKeys.includes(key) && !anchorKeys.includes(key)) { audit.reserved += 1; continue }
    consider(candidate)
  }
  for (const note of notes) if (note && typeof note.url === 'string' && CHANNELS.includes(note.channel) && note.channel !== 'x-bookmark') consider(note)

  // Fresh before repeats; newest saves first; a per-day rotation among equals.
  const ordered = [...lanes.values()].map((lane) => lane.sort((a, b) => Number(a.repeat) - Number(b.repeat)
    || String(b.note_date || '').localeCompare(String(a.note_date || ''))
    || rotation(date, a.key).localeCompare(rotation(date, b.key))))
  const pool = []
  for (let index = 0; pool.length < limit && ordered.some((lane) => index < lane.length); index += 1) {
    for (const lane of ordered) if (index < lane.length && pool.length < limit) pool.push(lane[index])
  }
  audit.nominated = pool.length
  return { pool, audit }
}

// --- verification -----------------------------------------------------------

async function defaultFetchImage(url, { referer } = {}) {
  const { response, body } = await fetchVettedImage(url, { lookup: dns.lookup, headers: referer ? { referer } : {} })
  if (!response.ok) throw new Error(`image HTTP ${response.status}`)
  return body
}

async function defaultFetchText(url) {
  let target = url
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetchVettedRemoteUrl(target, {
      lookup: dns.lookup,
      headers: { accept: 'text/html,application/json;q=0.9,*/*;q=0.5', 'user-agent': 'daily-frontpage-press/0.1' },
      timeoutMs: 8000, maxBytes: 1_500_000,
    })
    if (!response) throw new Error('blocked URL')
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
      target = new URL(response.headers.get('location'), target).href
      continue
    }
    if (!response.ok) throw new Error(`page HTTP ${response.status}`)
    return Buffer.from(await response.arrayBuffer()).toString('utf8')
  }
  throw new Error('too many redirects')
}

// oEmbed alone passes videos whose embed says "Video unavailable"; the existing
// helper's playback probe loads the real embed and reads it.
export const YOUTUBE_STATUS_OPTIONS = { verifyPlayback: true }
export const VERIFY_CONCURRENCY = 3
const defaultYoutubeStatus = (url) => youtubeEmbedStatus(url, YOUTUBE_STATUS_OPTIONS)

async function settleAll(items, work, limit) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const position = next
      next += 1
      try { results[position] = { status: 'fulfilled', value: await work(items[position]) } } catch (reason) { results[position] = { status: 'rejected', reason } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

async function decodeImage(url, fetchImage) {
  const original = await fetchImage(url, { referer: SITE_REFERER })
  let metadata
  try { metadata = await sharp(original).metadata() } catch { throw new Error('image could not be decoded') }
  if (!(metadata.width >= MIN_IMAGE_SIDE && metadata.height >= MIN_IMAGE_SIDE)) throw new Error(`image too small (${metadata.width}x${metadata.height})`)
  const jpeg = await sharp(original).rotate().resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 86 }).toBuffer()
  return { url, width: metadata.width, height: metadata.height, jpeg, original }
}

const decodeEntities = (value) => value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
function ogImage(html, base) {
  const raw = html.match(/<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i)?.[1]
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/i)?.[1]
  if (!raw) return null
  try { return new URL(decodeEntities(raw), base).href } catch { return null }
}

async function verifyUrl(url, candidate, deps) {
  const host = new URL(url).hostname.replace(/^www\./, '')
  if (youtubeId(url) && /(^|\.)youtube\.com$|^youtu\.be$/.test(host)) {
    if ((await deps.youtubeStatus(url)) === 'unavailable') throw new Error('YouTube video is not embeddable')
    const image = await decodeImage(`https://i.ytimg.com/vi/${youtubeId(url)}/hqdefault.jpg`, deps.fetchImage)
    return { media: { kind: 'youtube', url }, image }
  }
  if (host.endsWith('.bandcamp.com')) {
    const html = await deps.fetchText(url)
    const embedHtml = extractBandcampEmbedHtml(decodeEntities(html)) || extractBandcampEmbedHtml(html)
    if (!embedHtml) throw new Error('Bandcamp page has no player')
    const imageUrl = ogImage(html, url)
    if (!imageUrl) throw new Error('Bandcamp page has no image')
    return { media: { kind: 'bandcamp', url, embed_html: embedHtml }, image: await decodeImage(imageUrl, deps.fetchImage) }
  }
  if (host === 'soundcloud.com') {
    const oembed = JSON.parse(await deps.fetchText(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}`))
    if (!oembed?.html || !oembed?.thumbnail_url) throw new Error('SoundCloud track has no player')
    return { media: { kind: 'soundcloud', url }, image: await decodeImage(oembed.thumbnail_url, deps.fetchImage), title: oembed.title }
  }
  if (candidate.channel === 'manual-curation') {
    const imageUrl = ogImage(await deps.fetchText(url), url)
    if (!imageUrl) throw new Error('page has no image')
    return { media: { kind: 'image', url }, image: await decodeImage(imageUrl, deps.fetchImage) }
  }
  throw new Error(`no media route for ${host}`)
}

// Resolves a candidate to real media (or throws why not). NTS tracks try the
// YouTube primary first, then the saved fallback of the same track.
export async function verifySupporting(candidate, deps = {}) {
  const resolved = { fetchImage: defaultFetchImage, fetchText: defaultFetchText, youtubeStatus: defaultYoutubeStatus, ...deps }
  const family = familyKeys(candidate)
  if (candidate.channel === 'x-bookmark') {
    const loaded = await loadSource({ ...candidate, key: family[0] }, { fetchImage: (url) => resolved.fetchImage(url, { referer: SITE_REFERER }) })
    return { ...candidate, key: family[0], family, title: loaded.title, text: loaded.text, media: { kind: 'image', url: candidate.url }, image: { url: loaded.image.url, width: loaded.image.width, height: loaded.image.height, jpeg: loaded.image.jpeg } }
  }
  const errors = []
  for (const url of [candidate.url, ...(candidate.fallback_urls || [])]) {
    try {
      const found = await verifyUrl(url, candidate, resolved)
      return { ...candidate, key: family[0], family, title: candidate.title || found.title || url, media: found.media, image: found.image }
    } catch (error) {
      errors.push(`${url}: ${error.message}`)
    }
  }
  throw new Error(errors.join('; ') || 'no media')
}

// --- placement --------------------------------------------------------------

const overlap = (a, b) => {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
  return (w * h) / Math.max(1e-9, Math.min(a.w * a.h, b.w * b.h))
}
const words = (value, limit) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '')

// Plain checks on the model's picks. A bad pick is dropped with a reason; only
// an answer with no picks list at all is a failed attempt.
export function acceptPlacement(raw, { candidates, anchorBounds }) {
  if (!Array.isArray(raw?.picks)) throw new Error('Supporting answer held no picks list')
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
  const picks = []
  const rejected = []
  const reject = (entry, why) => rejected.push(`${words(entry?.candidate_id, 24) || '?'}: ${why}`)
  for (const entry of raw.picks) {
    const candidate = byId.get(entry?.candidate_id)
    if (!candidate) { reject(entry, 'not one of the offered candidates'); continue }
    if (picks.some((pick) => pick.candidate.id === candidate.id)) { reject(entry, 'same source twice'); continue }
    const reason = words(entry.reason, 240)
    const mark = words(entry.mark, 120)
    if (reason.length < 8 || !mark) { reject(entry, 'no reason tied to a visible mark'); continue }
    const b = entry.bounds || {}
    const box = { x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h) }
    if (![box.x, box.y, box.w, box.h].every(Number.isFinite) || box.x < 0 || box.y < 0 || box.w <= 0 || box.h <= 0 || box.x + box.w > 1.001 || box.y + box.h > 1.001) {
      reject(entry, 'bounds out of range'); continue
    }
    if (box.w < MIN_SIDE || box.h < MIN_SIDE || box.w * box.h < MIN_AREA) { reject(entry, 'mark too small to be a target'); continue }
    if (anchorBounds && overlap(box, anchorBounds) > MAX_OVERLAP) { reject(entry, 'overlaps the anchor'); continue }
    if (picks.some((pick) => overlap(box, pick.bounds) > MAX_OVERLAP)) { reject(entry, 'overlaps another supporting mark'); continue }
    if (picks.length >= MAX_PICKS) { reject(entry, `more than ${MAX_PICKS} picks`); continue }
    const mapped = acceptMap({ detected_object: { label: entry.label || mark, artifact_type: entry.artifact_type, bounds: box, polygon: entry.polygon } })
    picks.push({
      candidate, reason, mark,
      label: words(entry.label, 80) || mark.slice(0, 80),
      artifact_type: slugify(words(entry.artifact_type, 60) || 'supporting-mark'),
      bounds: mapped.object.bounds,
      polygon: mapped.object.polygon,
    })
  }
  return { picks, rejected }
}

// The model sees the plate with a numbered strip of candidate images under it.
// It answers in coordinates of that whole image; picks are mapped back onto
// the plate and anything that reaches into the strip is out of range.
async function placementSheet(plate, candidates) {
  const strip = Math.round(plate.height * 0.24)
  const cell = Math.floor(plate.width / Math.max(4, candidates.length))
  const tiles = await Promise.all(candidates.map(async (candidate, index) => {
    const thumb = await sharp(candidate.image.jpeg).resize({ width: cell - 12, height: strip - 52, fit: 'inside' }).jpeg().toBuffer()
    return { input: thumb, left: index * cell + 6, top: plate.height + 46 }
  }))
  const labels = candidates.map((candidate, index) => `<text x="${index * cell + 10}" y="${plate.height + 36}" font-family="Helvetica, Arial, sans-serif" font-size="30" font-weight="700" fill="#fff">${candidate.id}</text>`).join('')
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${plate.width}" height="${plate.height + strip}"><rect x="0" y="${plate.height}" width="${plate.width}" height="${strip}" fill="#111"/>${labels}</svg>`)
  const png = await sharp({ create: { width: plate.width, height: plate.height + strip, channels: 3, background: '#111' } })
    .composite([{ input: plate.png, left: 0, top: 0 }, { input: svg, left: 0, top: 0 }, ...tiles]).png().toBuffer()
  return { png, scale: (plate.height + strip) / plate.height }
}

const toPlate = (raw, scale) => (Array.isArray(raw?.picks)
  ? { ...raw, picks: raw.picks.map((entry) => (entry?.bounds ? {
      ...entry,
      bounds: { ...entry.bounds, y: Number(entry.bounds.y) * scale, h: Number(entry.bounds.h) * scale },
      polygon: Array.isArray(entry.polygon) ? entry.polygon.map((point) => (Array.isArray(point) ? [point[0], Number(point[1]) * scale] : point)) : entry.polygon,
    } : entry)) }
  : raw)

// One bounded call. Never throws: a failure is a note and zero picks.
export async function placeSupporting({ models, brief, plate, map, candidates }) {
  if (!candidates.length) return { picks: [], rejected: [], asked: false, notes: ['Supporting windows: no candidate passed history and media checks; anchor only.'] }
  try {
    const sheet = await placementSheet(plate, candidates)
    const { system, user } = supportingRequest({ brief, map, candidates })
    const { picks, rejected } = await models.chatJson({
      step: 'supporting', system, user,
      imageDataUrl: `data:image/png;base64,${sheet.png.toString('base64')}`,
      accept: (raw) => acceptPlacement(toPlate(raw, sheet.scale), { candidates, anchorBounds: map.object.bounds }),
    })
    const notes = []
    if (rejected.length) notes.push(`Supporting picks rejected: ${rejected.join('; ').slice(0, 400)}`)
    if (!picks.length) notes.push('Supporting windows: placement chose none; anchor only.')
    return { picks, rejected, asked: true, notes }
  } catch (error) {
    return { picks: [], rejected: [], asked: true, notes: [`Supporting windows skipped: ${String(error.message || error).slice(0, 240)}`] }
  }
}

// --- the whole lane, for run.mjs ---------------------------------------------

// Gathers, verifies and places supporting windows for one edition. Never throws.
export async function collectSupporting({ store, models, brief, plate, map, source, index, parked, date, ledger, xCandidates, anchorQueue, deps = {}, log = () => {} }) {
  try {
    if (map.inspection_mode !== 'vision') return { picks: [], notes: ['Supporting windows skipped: the anchor mark could not be mapped.'] }
    const cutoff = addDays(date, -SUPPORTING_REPEAT_COOLDOWN_DAYS)
    const previous = previousEditionId({ index, parked, date })
    const editions = [...(parked?.entries || []).map((entry) => entry.manifest_item || entry), ...(index?.editions || [])]
      .filter((edition) => edition?.edition_id && edition.date && (edition.date >= cutoff || edition.edition_id === previous))
    const archive = []
    for (const edition of editions) {
      const bindings = await store.getJson(`editions/${edition.edition_id}/source-bindings.json`).catch(() => null)
      if (bindings?.bindings) archive.push({ edition_id: edition.edition_id, date: edition.date, bindings: bindings.bindings })
    }
    const uses = historyFromArchive({ ledger, archive })
    const notes = (await store.getJson(SUPPORTING_KEY))?.candidates || []
    const reservedKeys = anchorQueue.filter((candidate) => candidate.key !== source.key).slice(0, ANCHOR_RESERVE).map((candidate) => candidate.key)
    const { pool, audit } = buildSupportingPool({ xCandidates, notes, uses, date, previousEditionId: previous, anchor: source, reservedKeys, skipped: ledger.skipped })
    const verify = deps.verifySupporting || verifySupporting
    const settled = await settleAll(pool, (candidate) => verify(candidate), VERIFY_CONCURRENCY)
    const failed = []
    const offered = []
    settled.forEach((result, position) => {
      if (result.status === 'fulfilled' && result.value?.image?.jpeg) offered.push(result.value)
      else failed.push(`${pool[position].key}: ${String(result.reason?.message || 'no media').slice(0, 80)}`)
    })
    const candidates = offered.slice(0, MAX_OFFERED).map((candidate, position) => ({ ...candidate, id: `s${position + 1}` }))
    log(`press: supporting pool ${JSON.stringify({ ...audit, verified: offered.length, offered: candidates.length })}`)
    const placed = await placeSupporting({ models, brief, plate, map, candidates })
    return { ...placed, audit: { ...audit, verified: offered.length, offered: candidates.length, media_failed: failed.slice(0, 12) } }
  } catch (error) {
    return { picks: [], notes: [`Supporting windows skipped: ${String(error.message || error).slice(0, 240)}`] }
  }
}
