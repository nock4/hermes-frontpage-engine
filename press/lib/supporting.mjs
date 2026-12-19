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
import { extractBandcampEmbedHtml, youtubePlaybackStatus } from '../../scripts/lib/source-inspection.mjs'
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
// An X supporting pick spends a future anchor for good (pick.mjs), so few per day.
export const MAX_X_PICKS = 2
// The next unused bookmarks stay out of the X lane so fresh saves keep going to
// anchors. A supporting use now spends a bookmark as an anchor for good (see
// pick.mjs orderCandidates), so without this the lane would eat the newest saves.
const ANCHOR_RESERVE = 7
// A supporting mark is a compact visible thing, not a region of the plate.
export const MAX_MARK_SIDE = 0.45
export const MAX_MARK_AREA = 0.15
// Anchor marks keep their hit area: a supporting mark may touch, not cover, it.
export const ANCHOR_OVERLAP_TOLERANCE = 0.02
const MAX_OVERLAP = 0.3
// Tap targets. Landscape plates render as one full-width field
// (src/styles/runtime-base.css .stage--full-width-plate .plate-field:
// width 100%, aspect-ratio = plate), so a mark's CSS size is its plate fraction
// times the viewport width (height: times width x plate height / plate width).
// The narrowest phone layout the QA covers decides the minimum.
export const MIN_TAP_PX = 44
export const PHONE_VIEWPORT_WIDTHS = [360, 375, 390, 852]
const MIN_IMAGE_SIDE = 200
// Readers' browsers load supporting media from the published page, so check it
// the same way: some hosts (for example museum IIIF servers) refuse images
// requested with a cross-site Referer. Such media is never offered.
const SITE_REFERER = 'https://daily.nockgarden.com/'

export const supportingEnabled = (env = process.env) => env.PRESS_SUPPORTING_WINDOWS === '1'

// Fixed note strings. Model and network text never reaches notes, review.json
// or Telegram; details stay in the press log.
export const SUPPORTING_NOTES = Object.freeze({
  unmapped: 'Supporting windows skipped: the anchor mark could not be mapped.',
  noCandidates: 'Supporting windows: no candidate passed history and media checks.',
  noneChosen: 'Supporting windows: placement chose none.',
  someRejected: 'Supporting windows: some picks failed placement checks.',
  callFailed: 'Supporting windows skipped: the placement call failed.',
  laneFailed: 'Supporting windows skipped: the supporting lane failed.',
  dropped: 'Supporting windows dropped: the package with them failed a check; anchor only.',
})

// Smallest plate fractions whose rendered size is at least MIN_TAP_PX on every
// phone layout, for a landscape plate of this size.
export function minMarkFractions({ width, height }) {
  const narrowest = Math.min(...PHONE_VIEWPORT_WIDTHS)
  const ratio = width > 0 && height > 0 ? height / width : 1
  const up = (value) => Math.ceil(value * 1000) / 1000
  return { w: up(MIN_TAP_PX / narrowest), h: up(MIN_TAP_PX / (narrowest * ratio)) }
}

// A mark must name a concrete visible object. Plain word checks, no model call.
//
// A mark is split into phrases at prepositions and linking words ("end face" |
// of | "the middle log"); the last word of a phrase is its head noun, after
// dropping trailing position/number words. The mark is generic when:
//   - its first head is a background, surface, region, material, texture or
//     lighting word ("the wall", "patch of grass", "weave of the cloth"), or
//   - it names no owning object: the first head is a part or position word
//     ("edge", "segment", "panel", "strip", "glint") and neither a plain noun in
//     front of it ("clock face") nor an "of/on" phrase after it ("end face of
//     the middle log") names an object ("far end segment", "upper left area",
//     "left edge of the image", "camo panel"), or
//   - it says outright that it means no particular thing ("in general").
const GENERIC_PHRASE = /\b(negative space|in general|anywhere|somewhere|overall|generic|whatever)\b/
const CONNECTORS = 'of|on|onto|along|across|behind|in|inside|into|within|at|over|under|beneath|below|above|around|near|beside|atop|from|with|by|against|between|through|toward|towards|beyond|past|holding|containing|enclosing|carrying|wearing|showing|bordering|surrounding|framing|covering|touching|facing|overlapping|hanging|resting|leaning|lying|standing|sitting|that|which|where|and|or'
const PHRASE_SPLIT = new RegExp(`\\s+(${CONNECTORS})\\s+|\\s*[,;:()\u2014]\\s*`)
// Connectors after which a phrase names the owner of a part ("rim of the bowl").
const OWNER_LINK = new Set(['of', 'on', 'onto', 'in', 'inside', 'atop', 'at'])
const words_ = (list) => new Set(list.split(/\s+/).filter(Boolean))
// Heads that name where something is, not what it is.
const REGION = words_(`area region zone quadrant section portion expanse space spot place swath swathe stretch third half quarter
  rest remainder periphery margin border surroundings surrounding scenery setting void foreground background backdrop
  middleground midground distance view vista landscape terrain environment atmosphere interior exterior layer scene image
  picture composition artwork`)
// Heads that name a continuous backdrop or ground, not a separable object.
const BACKDROP = words_(`sky skies wall walls floor floors ground ceiling wallpaper tabletop countertop worktop carpet carpeting
  rug runner cloth fabric textile upholstery sand grass lawn soil dirt mud water sea ocean snow pavement asphalt tarmac
  street road floorboards foliage vegetation undergrowth bark moss lichen`)
// Heads that name a material rather than a thing made of it.
const MATERIAL = words_(`material materials wood timber metal brass copper bronze steel iron tin chrome marble granite concrete
  plaster lacquer enamel paint ink paper cardboard leather suede velvet silk linen cotton wool felt denim plastic vinyl
  resin rubber clay ceramic porcelain glass gold silver`)
// Heads that name a treatment, texture or light on a surface.
const TREATMENT = words_(`print prints texture textures pattern patterns patterning grain finish coating tone tones haze fog mist
  noise blur mottling mottle gradient sheen shading light lighting color colour colors colours hue hues tint tints palette
  camouflage camo weave weaving motif motifs stippling stipple brushstroke brushstrokes brushwork stroke strokes hatching
  crosshatching speckle speckles dither dithering halftone bokeh glare highlight highlights vignette sparkle
  sparkles shimmer glitter streak streaks splatter pixel pixels pixelation scanlines stripe stripes plaid tartan paisley
  sunlight moonlight lamplight sunbeam sunbeams beam beams rays glimmer luster lustre patina grime residue`)
// Heads that name a part, a strip of something or a trace on it; fine only
// when the owning object is named too.
const PART = words_(`edge end side rim face top bottom tip segment corner panel front back rear base underside flank lip outline
  contour profile silhouette part piece slice cut length middle center centre field strip band patch plate surface
  glint bloom fleck smear glow shadow stain wash reflection flare mark horizon plane square well mat seam dot`)
const POSITION = words_(`left right upper lower middle center centre central far near nearest closest farthest furthest distant
  inner outer mid front back rear first second third fourth fifth last next other opposite lone single main top bottom
  topmost bottommost leftmost rightmost uppermost lowermost`)
const FUNCTION = words_(`a an the this that these those its it their his her our of on in at to and or with by from some any each every
  one two three four five several many few all both`)
const VAGUE = words_(`thing stuff detail element feature object shape form item bit visible`)
// Adjectives: colours and surface descriptions describe a thing; they are not one.
const ADJECTIVE = words_(`red orange yellow green blue purple violet pink brown black white grey gray beige cream golden teal coral lavender
  ochre tan crimson scarlet magenta cyan turquoise navy olive amber maroon indigo ivory
  woven rough smooth soft glossy matte grainy noisy blurry blurred faded faint warm cool cold hot pale bright dark deep muted
  mottled speckled abstract random various empty blank whole entire open plain wet dry torn worn broken cracked chipped
  frayed burnt burned old new tiny small big large huge long short tall wide narrow thin thick round square flat
  polished shiny dull rusty dusty dirty clean`)
const NOT_AN_OBJECT = new Set([...REGION, ...BACKDROP, ...MATERIAL, ...TREATMENT, ...PART, ...POSITION, ...FUNCTION, ...VAGUE, ...ADJECTIVE])
const singular = (word) => (word.endsWith('ies') && word.length > 4 ? `${word.slice(0, -3)}y` : word.endsWith('ses') || word.endsWith('xes') || word.endsWith('ches') || word.endsWith('shes') ? word.replace(/es$/, '') : word.endsWith('s') && !word.endsWith('ss') && word.length > 3 ? word.slice(0, -1) : word)
const within = (set, word) => set.has(word) || set.has(singular(word))
const tokens = (value) => value.split(/[^a-z0-9]+/).filter((word) => word && !/^\d+$/.test(word))
// [{ link, words }] where link is the connector before the phrase.
function phrases(value) {
  const pieces = value.split(PHRASE_SPLIT)
  const found = []
  for (let index = 0; index < pieces.length; index += 2) {
    const list = tokens(pieces[index] || '')
    while (list.length > 1 && (within(POSITION, list.at(-1)) || within(FUNCTION, list.at(-1)) || within(ADJECTIVE, list.at(-1)) || ADJECTIVE_SHAPE.test(list.at(-1)))) list.pop()
    if (list.length) found.push({ link: index === 0 ? null : pieces[index - 1] || null, words: list })
  }
  return found
}
// Adjective-shaped modifiers ("pixelated", "carved", "luminous") do not name an object.
const ADJECTIVE_SHAPE = /^(?=.{6,}$).*(?<!e)ed$|(ous|ful|less)$/
const isObject = (word) => word.length >= 3 && !within(NOT_AN_OBJECT, word)
// A material in front of a part names a thing made of it ("paper corner").
const isObjectModifier = (word) => (isObject(word) || within(MATERIAL, word)) && !ADJECTIVE_SHAPE.test(word)
// A material alone ("polished brass") is no object; in front of one or after
// "of" it is ("mirror glass", "edge of the paper").
const isPartLike = (word) => within(PART, word) || within(MATERIAL, word)
const isStrict = (word) => [REGION, BACKDROP, TREATMENT].some((set) => within(set, word))

// The object a mark sits on: the first head when it is an object, else a plain
// noun in front of a part word, else the owner named after "of/on/in".
function ownerWords(text) {
  const list = phrases(String(text || '').toLowerCase())
  for (let index = 0; index < list.length; index += 1) {
    const { words } = list[index]
    const head = words.at(-1)
    // "profile and gown of the woman": coordinated parts share the owner.
    if (index > 0 && !OWNER_LINK.has(list[index].link) && !['and', 'or'].includes(list[index].link)) return []
    if (isObject(head) || (index > 0 && within(MATERIAL, head))) return [singular(head)]
    if (!isPartLike(head) && !(index > 0 && within(POSITION, head))) return []
    const modifiers = words.slice(0, -1).filter(within(MATERIAL, head) ? isObject : isObjectModifier).map(singular)
    if (modifiers.length) return modifiers
  }
  return []
}

export function genericMark(text) {
  const value = String(text || '').toLowerCase().trim()
  if (!value || GENERIC_PHRASE.test(value)) return true
  const head = phrases(value)[0]?.words.at(-1) || ''
  if (isStrict(head)) return true
  return ownerWords(value).length === 0
}

// The relation must be about the object itself: it names the object and says
// something beyond a colour, palette or texture echo.
const ECHO = words_(`echo echoes echoing echoed mirror mirrors mirroring match matches matching share shares sharing repeat repeats
  recall recalls recalling resemble resembles like same similar alike also too just both plate image scene picture source
  post video track artwork window sits sit is are was be been being has have had its it this that there here one way
  show shows showing shown feature features featuring depict depicts depicting evoke evokes evoking suggest suggests
  reflect reflects reflecting carry carries carrying pick picks picking up look looks looking feel feels vibe mood energy
  aesthetic style kind sort`)
function relationCheck(relation, object) {
  const said = tokens(relation.toLowerCase()).map(singular)
  const objectNouns = ownerWords(object)
  if (!objectNouns.some((noun) => said.includes(noun))) return 'relation-not-about-object'
  const objectTokens = new Set(tokens(object.toLowerCase()).map(singular))
  const rest = said.filter((word) => !objectTokens.has(word) && !within(ECHO, word) && isObject(word))
  return rest.length ? null : 'relation-surface-echo-only'
}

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

// oEmbed alone passes videos whose embed says "Video unavailable"; the real
// embed is loaded and read. The check fails closed: only 'playable' is offered,
// so a browser that cannot launch or a timeout drops the video.
export const VERIFY_CONCURRENCY = 3
const defaultYoutubeStatus = (url) => youtubePlaybackStatus(url)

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
    const status = await Promise.resolve().then(() => deps.youtubeStatus(url)).catch(() => 'unverified')
    if (status === 'unavailable') throw new Error('YouTube video is not embeddable')
    if (status !== 'playable') throw new Error('YouTube playback could not be verified')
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

const polygonArea = (points) => Math.abs(points.reduce((sum, [x1, y1], index) => {
  const [x2, y2] = points[(index + 1) % points.length]
  return sum + x1 * y2 - x2 * y1
}, 0)) / 2

// Width ('x') or height ('y') of a polygon along the line through `at`
// (a y for 'x', an x for 'y'): the tap span a finger gets across the mark.
function spanAt(polygon, axis, at) {
  const hits = []
  polygon.forEach((point, index) => {
    const next = polygon[(index + 1) % polygon.length]
    const [a, b] = axis === 'x' ? [point[1], next[1]] : [point[0], next[0]]
    if ((a <= at && b > at) || (b <= at && a > at)) {
      const t = (at - a) / (b - a)
      hits.push(axis === 'x' ? point[0] + t * (next[0] - point[0]) : point[1] + t * (next[1] - point[1]))
    }
  })
  return hits.length >= 2 ? Math.max(...hits) - Math.min(...hits) : 0
}

// Plain checks on the model's picks. A bad pick is dropped with a fixed reason
// code; only an answer with no picks list at all is a failed attempt.
export function acceptPlacement(raw, { candidates, anchorBounds, plate = { width: 1536, height: 1024 } }) {
  if (!Array.isArray(raw?.picks)) throw new Error('Supporting answer held no picks list')
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
  const minimum = minMarkFractions(plate)
  const picks = []
  const rejected = []
  // Only an offered id ever leaves here; model text is never echoed.
  const reject = (entry, check) => rejected.push({ candidate_id: byId.has(entry?.candidate_id) ? entry.candidate_id : null, check })
  for (const entry of raw.picks) {
    const candidate = byId.get(entry?.candidate_id)
    if (!candidate) { reject(entry, 'not-offered'); continue }
    if (picks.some((pick) => pick.candidate.id === candidate.id)) { reject(entry, 'same-source-twice'); continue }
    // relation (the model's sentence tying the source to the object) is the
    // current field; reason is the earlier name for it.
    const reason = words(entry.relation, 240) || words(entry.reason, 240)
    const mark = words(entry.mark, 120)
    const object = words(entry.object, 80) || mark
    if (reason.length < 8 || !mark) { reject(entry, 'no-reason-or-mark'); continue }
    if (genericMark(object) || genericMark(mark)) { reject(entry, 'generic-mark'); continue }
    // The mark must name the object: some concrete word of the object phrase
    // (its head or owner, e.g. "man" in "bald man's serene head") appears in it.
    const markWords = new Set(tokens(mark.toLowerCase()).map(singular))
    if (!tokens(object.toLowerCase()).filter(isObject).some((word) => markWords.has(singular(word)))) { reject(entry, 'mark-not-on-object'); continue }
    const relation = relationCheck(reason, object)
    if (relation) { reject(entry, relation); continue }
    const b = entry.bounds || {}
    const box = { x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h) }
    if (![box.x, box.y, box.w, box.h].every(Number.isFinite) || box.x < 0 || box.y < 0 || box.w <= 0 || box.h <= 0 || box.x + box.w > 1.001 || box.y + box.h > 1.001) {
      reject(entry, 'out-of-range'); continue
    }
    if (box.w < minimum.w || box.h < minimum.h) { reject(entry, 'too-small-for-phone-tap'); continue }
    if (box.w > MAX_MARK_SIDE || box.h > MAX_MARK_SIDE || box.w * box.h > MAX_MARK_AREA) { reject(entry, 'too-large'); continue }
    if (anchorBounds && overlap(box, anchorBounds) > ANCHOR_OVERLAP_TOLERANCE) { reject(entry, 'overlaps-anchor'); continue }
    if (picks.some((pick) => overlap(box, pick.bounds) > MAX_OVERLAP)) { reject(entry, 'overlaps-supporting'); continue }
    if (picks.length >= MAX_PICKS) { reject(entry, 'more-than-max'); continue }
    if (candidate.channel === 'x-bookmark' && picks.filter((pick) => pick.candidate.channel === 'x-bookmark').length >= MAX_X_PICKS) { reject(entry, 'more-than-max-x'); continue }
    let mapped
    try {
      mapped = acceptMap({ detected_object: { label: entry.label || mark, artifact_type: entry.artifact_type, bounds: box, polygon: entry.polygon } })
    } catch {
      reject(entry, 'unmappable'); continue
    }
    const bounds = mapped.object.bounds
    if (bounds.w < minimum.w || bounds.h < minimum.h) { reject(entry, 'too-small-for-phone-tap'); continue }
    // The viewer clips the tap target to the polygon; a thin or pinched
    // contour would shrink it below the phone minimum, so keep the box then.
    const contour = mapped.object.polygon
    const keepContour = polygonArea(contour) >= bounds.w * bounds.h * 0.6
      && spanAt(contour, 'x', bounds.y + bounds.h / 2) >= minimum.w && spanAt(contour, 'y', bounds.x + bounds.w / 2) >= minimum.h
    const polygon = keepContour ? contour : rectPolygon(bounds)
    picks.push({
      candidate, reason, mark, object,
      label: words(entry.label, 80) || mark.slice(0, 80),
      artifact_type: slugify(words(entry.artifact_type, 60) || 'supporting-mark'),
      bounds,
      polygon,
    })
  }
  return { picks, rejected }
}

const rectPolygon = ({ x, y, w, h }) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map((point) => point.map((value) => Number(value.toFixed(4))))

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

export const toPlate = (raw, scale) => (Array.isArray(raw?.picks)
  ? { ...raw, picks: raw.picks.map((entry) => (entry?.bounds ? {
      ...entry,
      bounds: { ...entry.bounds, y: Number(entry.bounds.y) * scale, h: Number(entry.bounds.h) * scale },
      polygon: Array.isArray(entry.polygon) ? entry.polygon.map((point) => (Array.isArray(point) ? [point[0], Number(point[1]) * scale] : point)) : entry.polygon,
    } : entry)) }
  : raw)

// One bounded call. Never throws: a failure is a fixed note and zero picks.
export async function placeSupporting({ models, brief, plate, map, candidates, log = () => {} }) {
  if (!candidates.length) return { picks: [], rejected: [], asked: false, notes: [SUPPORTING_NOTES.noCandidates] }
  try {
    const sheet = await placementSheet(plate, candidates)
    const { system, user } = supportingRequest({ brief, map, candidates, minimum: minMarkFractions(plate), scale: sheet.scale })
    const { picks, rejected } = await models.chatJson({
      step: 'supporting', system, user,
      imageDataUrl: `data:image/png;base64,${sheet.png.toString('base64')}`,
      accept: (raw) => acceptPlacement(toPlate(raw, sheet.scale), { candidates, anchorBounds: map.object.bounds, plate }),
    })
    const notes = []
    if (rejected.length) notes.push(SUPPORTING_NOTES.someRejected)
    if (!picks.length) notes.push(SUPPORTING_NOTES.noneChosen)
    return { picks, rejected, asked: true, notes }
  } catch (error) {
    log(`press: supporting placement failed: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 240)}`)
    return { picks: [], rejected: [], asked: true, notes: [SUPPORTING_NOTES.callFailed] }
  }
}

// --- the whole lane, for run.mjs ---------------------------------------------

// Gathers, verifies and places supporting windows for one edition. Never throws.
export async function collectSupporting({ store, models, brief, plate, map, source, index, parked, date, ledger, xCandidates, anchorQueue, deps = {}, log = () => {} }) {
  try {
    if (map.inspection_mode !== 'vision') return { picks: [], rejected: [], notes: [SUPPORTING_NOTES.unmapped] }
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
    const placed = await placeSupporting({ models, brief, plate, map, candidates, log })
    return { ...placed, audit: { ...audit, verified: offered.length, offered: candidates.length, media_failed: failed.slice(0, 12) } }
  } catch (error) {
    log(`press: supporting lane failed: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 240)}`)
    return { picks: [], rejected: [], notes: [SUPPORTING_NOTES.laneFailed] }
  }
}

// Every source family any published or parked edition has shown, anchor or
// supporting. With supporting windows on, none of them may seed a plate again
// (Nick: a bookmark shown as a supporting window is used up as an anchor).
export async function shownSourceKeys({ store, index, parked }) {
  const keys = new Set()
  const editions = [...(parked?.entries || []).map((entry) => entry.manifest_item || entry), ...(index?.editions || [])]
  for (const edition of editions) {
    if (!edition?.edition_id) continue
    const bindings = await store.getJson(`editions/${edition.edition_id}/source-bindings.json`).catch(() => null)
    for (const binding of bindings?.bindings || []) {
      for (const url of [binding?.source_url, ...(binding?.track_family_urls || [])]) {
        if (typeof url === 'string' && /^https?:\/\//.test(url)) keys.add(sourceKey(url))
      }
    }
  }
  return keys
}
