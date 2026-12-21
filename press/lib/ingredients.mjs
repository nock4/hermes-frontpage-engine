// Plate ingredients (PRESS_PLATE_INGREDIENTS=1; off by default).
//
// Nick: "This project is meant to distill what I've been checking out online
// into a daily piece of art." Supporting windows chosen after the plate exists
// rarely match it (the plate comes from one bookmark), so here 2-3 other recent
// saves go INTO the plate from the start:
//
//   pool (supporting.mjs rules) -> shortlist by save date, platforms mixed
//   -> one bounded vision call: anchor image + candidate grid, no titles
//   -> 0-3 ingredients, each a borrowed visual element and the compact object
//      it becomes -> brief + image prompt plant each object -> map finds the
//      anchor AND each planted object -> mark checks -> supporting windows
//
// Rules:
//   - The anchor still leads; ingredients borrow an element, never copy a picture.
//   - Repeat rules, anchor exclusion, media checks and the X cap of 2 are the
//     supporting lane's (supporting.mjs). Found ingredients are recorded as
//     supporting uses, so they can never anchor later.
//   - An ingredient whose mark is missing or fails the mark checks is dropped.
//   - Nothing here may block an edition: every failure is a fixed note and the
//     edition ships anchor-only.

import sharp from 'sharp'

import { slugify } from '../../scripts/lib/string-utils.mjs'
import { PLANTED_SIZE, ingredientsRequest } from './prompts.mjs'
import { ANCHOR_OVERLAP_TOLERANCE, MAX_X_PICKS, anchorOverlap, citesTitle, describesSource, fitMark, genericMark, minMarkFractions, titlePun, usableOutline, verifiedPool } from './supporting.mjs'

export const MAX_INGREDIENTS = 3
// The planted object size asked of the brief and plate (prompts.mjs).
export { PLANTED_SIZE }
const MAX_OFFERED = 8
const CHANNEL_ORDER = ['x-bookmark', 'youtube-like', 'nts-like', 'manual-curation']
const KINDS = ['form', 'shape', 'silhouette', 'gesture', 'pose', 'material', 'texture', 'pattern', 'palette', 'colour', 'object', 'light']
const KIND_ALIASES = { color: 'colour', colours: 'colour', colors: 'colour', shapes: 'shape', forms: 'form', materials: 'material', lighting: 'light', posture: 'pose', objects: 'object', patterns: 'pattern' }
const MAX_OBJECT_WORDS = 8
// An object that is a picture of the source is a literal copy, not a borrowed element.
const COPY_OBJECT = /\b(cop(y|ies)|replicas?|reproductions?|posters?|photos?|photographs?|pictures?|screenshots?|thumbnails?|screens?|monitors?|televisions?|tv|covers?|paintings?|framed|canvas(es)?|prints?|billboards?|album)\b/
const COPY_BORROW = /\b(whole|entire|full|complete) (image|picture|photo|composition|scene|frame)\b|\b(image|picture|photo|composition) itself\b|\b(cop(y|ies)|replicas?|reproductions?)\b/

export const ingredientsEnabled = (env = process.env) => env.PRESS_PLATE_INGREDIENTS === '1'

// Fixed note strings. Model and network text never reaches notes, review.json
// or Telegram; details stay in the press log and press.json.
export const INGREDIENT_NOTES = Object.freeze({
  noCandidates: 'Plate ingredients: no candidate passed history and media checks.',
  noneChosen: 'Plate ingredients: the choice call chose none.',
  someRejected: 'Plate ingredients: some choices failed the ingredient checks.',
  callFailed: 'Plate ingredients skipped: the choice call failed.',
  laneFailed: 'Plate ingredients skipped: the ingredient lane failed.',
  briefFallback: 'Plate ingredients dropped: the brief failed with them; anchor-only brief.',
  plateFallback: 'Plate ingredients dropped: the plate failed with them; anchor-only brief and plate.',
  notFound: 'Plate ingredients: some planted marks could not be found or failed the mark checks; their windows were dropped.',
  dropped: 'Plate ingredients dropped: the package with them failed a check; anchor only.',
})

const DAY_MS = 86_400_000
const daysApart = (a, b) => {
  const left = Date.parse(`${a}T00:00:00Z`)
  const right = Date.parse(`${b}T00:00:00Z`)
  return Number.isFinite(left) && Number.isFinite(right) ? Math.round(Math.abs(left - right) / DAY_MS) : Infinity
}

// Saves closest to the anchor's save date first, one platform at a time
// (the platform whose closest save is nearest goes first), at most 8.
export function shortlistIngredients(verified, { anchorDate, limit = MAX_OFFERED }) {
  const distance = (candidate) => (anchorDate ? daysApart(candidate.note_date, anchorDate) : Infinity)
  const lanes = new Map()
  for (const candidate of verified) {
    const channel = candidate.channel || 'other'
    if (!lanes.has(channel)) lanes.set(channel, [])
    lanes.get(channel).push(candidate)
  }
  const rank = (channel) => { const found = CHANNEL_ORDER.indexOf(channel); return found === -1 ? CHANNEL_ORDER.length : found }
  const ordered = [...lanes.entries()].map(([channel, lane]) => [channel, lane.sort((a, b) => distance(a) - distance(b)
    || String(b.note_date || '').localeCompare(String(a.note_date || ''))
    || String(a.key).localeCompare(String(b.key)))])
    .sort(([left, a], [right, b]) => distance(a[0]) - distance(b[0]) || rank(left) - rank(right) || left.localeCompare(right))
    .map(([, lane]) => lane)
  const list = []
  for (let index = 0; list.length < limit && ordered.some((lane) => index < lane.length); index += 1) {
    for (const lane of ordered) if (index < lane.length && list.length < limit) list.push(lane[index])
  }
  return list
}

// The anchor image on top (labelled A) and the candidate images in a labelled
// grid under it, four to a row. No titles or post text anywhere.
const SHEET_WIDTH = 1536
const ANCHOR_HEIGHT = 640
const COLUMNS = 4
export async function ingredientSheet(anchorJpeg, candidates) {
  const cell = { w: Math.floor(SHEET_WIDTH / COLUMNS), h: 300 }
  const rows = Math.max(1, Math.ceil(candidates.length / COLUMNS))
  const height = ANCHOR_HEIGHT + rows * cell.h
  const label = 44
  const anchor = await sharp(anchorJpeg).rotate().resize({ width: SHEET_WIDTH - 120, height: ANCHOR_HEIGHT - 20, fit: 'inside' }).jpeg().toBuffer({ resolveWithObject: true })
  const tiles = await Promise.all(candidates.map(async (candidate, index) => {
    const left = (index % COLUMNS) * cell.w
    const top = ANCHOR_HEIGHT + Math.floor(index / COLUMNS) * cell.h
    const thumb = await sharp(candidate.image.jpeg).resize({ width: cell.w - 16, height: cell.h - label - 10, fit: 'inside' }).jpeg().toBuffer()
    return { input: thumb, left: left + 8, top: top + label }
  }))
  const labels = candidates.map((candidate, index) => {
    const left = (index % COLUMNS) * cell.w
    const top = ANCHOR_HEIGHT + Math.floor(index / COLUMNS) * cell.h
    return `<rect x="${left + 1}" y="${top + 1}" width="${cell.w - 2}" height="${cell.h - 2}" fill="none" stroke="#444" stroke-width="2"/><text x="${left + 10}" y="${top + 34}" font-family="Helvetica, Arial, sans-serif" font-size="30" font-weight="700" fill="#fff">${candidate.id}</text>`
  }).join('')
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SHEET_WIDTH}" height="${height}"><text x="16" y="52" font-family="Helvetica, Arial, sans-serif" font-size="44" font-weight="700" fill="#fff">A</text><line x1="0" y1="${ANCHOR_HEIGHT - 1}" x2="${SHEET_WIDTH}" y2="${ANCHOR_HEIGHT - 1}" stroke="#666" stroke-width="2"/>${labels}</svg>`)
  const png = await sharp({ create: { width: SHEET_WIDTH, height, channels: 3, background: '#111' } })
    .composite([{ input: anchor.data, left: Math.round((SHEET_WIDTH - anchor.info.width) / 2), top: Math.round((ANCHOR_HEIGHT - anchor.info.height) / 2) }, { input: svg, left: 0, top: 0 }, ...tiles])
    .png().toBuffer()
  return { png, anchorHeight: ANCHOR_HEIGHT, cell, rows }
}

const words = (value, limit) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '')

// The checks on a planted object's wording, by the choice call or the brief:
// compact, not a picture of the source, not a generic mark. Null when it passes.
export function objectCheck(value) {
  const object = words(value, 120)
  if (!object || object.split(' ').length > MAX_OBJECT_WORDS || object.length > 80) return 'object-not-compact'
  if (COPY_OBJECT.test(object.toLowerCase())) return 'literal-copy'
  if (genericMark(object)) return 'generic-object'
  return null
}

// Plain checks on the chosen ingredients. A bad choice is dropped with a fixed
// check code; only an answer with no ingredients list is a failed attempt.
export function acceptIngredients(raw, { candidates }) {
  if (!Array.isArray(raw?.ingredients)) throw new Error('Ingredients answer held no ingredients list')
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
  const ingredients = []
  const rejected = []
  const reject = (entry, check) => rejected.push({ candidate_id: byId.has(entry?.candidate_id) ? entry.candidate_id : null, check })
  for (const entry of raw.ingredients) {
    const candidate = byId.get(entry?.candidate_id)
    if (!candidate) { reject(entry, 'not-offered'); continue }
    if (ingredients.some((ingredient) => ingredient.candidate.id === candidate.id)) { reject(entry, 'same-source-twice'); continue }
    const sourceShows = words(entry.source_shows, 200)
    const kind = KIND_ALIASES[words(entry.borrow_kind, 30).toLowerCase()] || words(entry.borrow_kind, 30).toLowerCase()
    const borrow = words(entry.borrow, 120)
    const object = words(entry.object, 120)
    const why = words(entry.why, 240)
    if (!describesSource(sourceShows)) { reject(entry, 'no-source-description'); continue }
    if (!KINDS.includes(kind)) { reject(entry, 'not-visual'); continue }
    if (!borrow || !object || why.length < 8) { reject(entry, 'incomplete'); continue }
    const objectFails = objectCheck(object)
    if (objectFails === 'object-not-compact') { reject(entry, objectFails); continue }
    if (objectFails === 'literal-copy' || COPY_BORROW.test(borrow.toLowerCase())) { reject(entry, 'literal-copy'); continue }
    if (objectFails) { reject(entry, objectFails); continue }
    if (citesTitle(why) || citesTitle(borrow)) { reject(entry, 'cites-title'); continue }
    if (titlePun(`${object} ${borrow} ${why}`, { candidate, sourceShows })) { reject(entry, 'title-pun'); continue }
    if (candidate.channel === 'x-bookmark' && ingredients.filter((ingredient) => ingredient.candidate.channel === 'x-bookmark').length >= MAX_X_PICKS) { reject(entry, 'more-than-max-x'); continue }
    if (ingredients.length >= MAX_INGREDIENTS) { reject(entry, 'more-than-max'); continue }
    ingredients.push({ id: candidate.id, candidate, object, borrow, borrow_kind: kind, source_shows: sourceShows, why })
  }
  return { ingredients, rejected }
}

// Before the brief: gather, verify, shortlist and choose. Never throws.
export async function chooseIngredients({ store, models, source, index, parked, date, ledger, xCandidates, anchorQueue, deps = {}, log = () => {} }) {
  try {
    const { offered, failed, audit } = await verifiedPool({ store, source, index, parked, date, ledger, xCandidates, anchorQueue, deps })
    const anchorDate = source.note_date || null
    const candidates = shortlistIngredients(offered, { anchorDate }).map((candidate, position) => ({ ...candidate, id: `i${position + 1}` }))
    const shortlist = candidates.map((candidate) => ({ id: candidate.id, key: candidate.key, channel: candidate.channel, note_date: candidate.note_date || null, date_days: anchorDate && candidate.note_date ? daysApart(candidate.note_date, anchorDate) : null }))
    const lane = { ingredients: [], rejected: [], notes: [], audit: { ...audit, verified: offered.length, offered: candidates.length, media_failed: failed.slice(0, 12), shortlist } }
    log(`press: ingredient pool ${JSON.stringify({ ...audit, verified: offered.length, offered: candidates.length })}`)
    log(`press: ingredient shortlist ${JSON.stringify(shortlist)}`)
    if (!candidates.length) return { ...lane, notes: [INGREDIENT_NOTES.noCandidates] }
    try {
      const sheet = await ingredientSheet(source.image.jpeg, candidates)
      const { system, user } = ingredientsRequest({ candidates, maxIngredients: MAX_INGREDIENTS, maxX: MAX_X_PICKS })
      const { ingredients, rejected } = await models.chatJson({
        step: 'ingredients', system, user,
        imageDataUrl: `data:image/png;base64,${sheet.png.toString('base64')}`,
        accept: (raw) => acceptIngredients(raw, { candidates }),
      })
      if (rejected.length) lane.notes.push(INGREDIENT_NOTES.someRejected)
      if (!ingredients.length) lane.notes.push(INGREDIENT_NOTES.noneChosen)
      log(`press: ingredients ${JSON.stringify(ingredients.map((ingredient) => ({ id: ingredient.id, key: ingredient.candidate.key, object: ingredient.object })))} rejected ${JSON.stringify(rejected)}`)
      return { ...lane, ingredients, rejected }
    } catch (error) {
      log(`press: ingredient choice failed: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 240)}`)
      return { ...lane, notes: [INGREDIENT_NOTES.callFailed] }
    }
  } catch (error) {
    log(`press: ingredient lane failed: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 240)}`)
    return { ingredients: [], rejected: [], notes: [INGREDIENT_NOTES.laneFailed] }
  }
}

// The tap box of a found planted object. The object is really there (the map
// found it), so its box may be adjusted before the usual mark checks:
//   - an object at least half the phone minimum gets a box padded up to the
//     minimum, growing away from the anchor (demo5 12-21: a flat candy heap
//     0.146 tall);
//   - a box that covers more than the tolerance of the anchor (its outline,
//     or its box when the outline is unusable) is trimmed clear of the anchor
//     box when at least half of it remains (demo5 12-21: a mask beside a wide
//     hair column).
// An adjusted box drops the contour and uses the box itself.
const round4 = (value) => Number(value.toFixed(4))
const ceil4 = (value) => Math.ceil(value * 10000 - 1e-9) / 10000
function tapBox(raw, { plate, anchorBounds, anchorPolygon = null }) {
  const box = { x: Number(raw?.x), y: Number(raw?.y), w: Number(raw?.w), h: Number(raw?.h) }
  if (![box.x, box.y, box.w, box.h].every(Number.isFinite) || box.w <= 0 || box.h <= 0) return { box: raw, adjusted: false }
  // A box reported (even partly) off the plate is left for fitMark to reject
  // as out of range: padding must never move it onto the plate.
  if (box.x < 0 || box.y < 0 || box.x + box.w > 1.001 || box.y + box.h > 1.001) return { box: raw, adjusted: false }
  const minimum = minMarkFractions(plate)
  let adjusted = false
  const a = anchorBounds
  // Measured against the anchor's outline when it has a usable one, else its box.
  const anchorShare = (candidate) => anchorOverlap(candidate, { bounds: a, polygon: anchorPolygon }).share
  for (const [pos, size] of [['x', 'w'], ['y', 'h']]) {
    if (box[size] >= minimum[size] || box[size] < minimum[size] / 2) continue
    const start = box[pos]
    const end = box[pos] + box[size]
    const padded = ceil4(minimum[size])
    const place = (value) => round4(Math.min(Math.max(0, value), 1 - padded))
    // Centred, or grown from the object's start or its end: whichever covers
    // least of the anchor (demo5 12-21: centring pushed a box into it).
    const options = [place((start + end) / 2 - padded / 2), place(start), place(end - padded)]
      .map((value) => ({ ...box, [pos]: value, [size]: padded }))
    const best = options.reduce((chosen, option) => (anchorShare(option) < anchorShare(chosen) - 1e-9 ? option : chosen))
    Object.assign(box, best)
    adjusted = true
  }
  if (a) {
    if (anchorShare(box) > ANCHOR_OVERLAP_TOLERANCE) {
      const right = box.x + box.w
      const bottom = box.y + box.h
      const trims = [
        a.y + a.h > box.y && a.y + a.h < bottom ? { ...box, y: a.y + a.h, h: bottom - (a.y + a.h) } : null,
        a.y > box.y && a.y < bottom ? { ...box, h: a.y - box.y } : null,
        a.x + a.w > box.x && a.x + a.w < right ? { ...box, x: a.x + a.w, w: right - (a.x + a.w) } : null,
        a.x > box.x && a.x < right ? { ...box, w: a.x - box.x } : null,
      ].filter((trim) => trim && trim.w >= minimum.w && trim.h >= minimum.h && trim.w * trim.h >= 0.5 * box.w * box.h)
        .sort((left, other) => other.w * other.h - left.w * left.h)
      if (trims.length) {
        const best = trims[0]
        // Round inward so the trimmed box stays clear of the anchor.
        const x = ceil4(best.x)
        const y = ceil4(best.y)
        Object.assign(box, { x, y, w: round4(best.x + best.w - x), h: round4(best.y + best.h - y) })
        adjusted = true
      }
    }
  }
  return { box, adjusted }
}

// After the map: each planted object must be found and pass the supporting
// mark checks (in range, phone tap, compact, clear of the anchor and of each
// other). Found ones become supporting picks on their own marks.
export function acceptPlantedMarks(plantedRaw, { ingredients, anchorBounds, anchorPolygon = null, plate }) {
  const answers = Array.isArray(plantedRaw) ? plantedRaw : []
  const found = []
  const dropped = []
  for (const ingredient of ingredients) {
    const entry = answers.find((answer) => answer?.id === ingredient.id)
    if (!entry || entry.found !== true) { dropped.push({ candidate_id: ingredient.id, check: 'not-found' }); continue }
    const said = words(entry.label, 80)
    const label = said && !genericMark(said) ? said : ingredient.object.slice(0, 80)
    const { box, adjusted } = tapBox(entry.bounds, { plate, anchorBounds, anchorPolygon })
    const fitted = fitMark({ bounds: box, polygon: adjusted ? undefined : entry.polygon, label, artifact_type: entry.artifact_type, plate, anchorBounds, anchorPolygon, others: found.map((pick) => pick.bounds) })
    if (fitted.check) { dropped.push({ candidate_id: ingredient.id, check: fitted.check }); continue }
    found.push({
      candidate: ingredient.candidate, ingredient: true,
      reason: ingredient.why, mark: label, object: ingredient.object, source_shows: ingredient.source_shows,
      visual_link: ingredient.borrow_kind, borrowed: ingredient.borrow,
      label, artifact_type: slugify(words(entry.artifact_type, 60) || 'planted-object'),
      bounds: fitted.bounds, polygon: fitted.polygon,
    })
  }
  // Which anchor-overlap rule applied: its traced outline, or its box when
  // the outline was missing or degenerate.
  const anchor_overlap = !anchorBounds ? 'none' : usableOutline(anchorPolygon, anchorBounds) ? 'polygon' : 'bbox'
  return { found, dropped, anchor_overlap }
}

// What press.json keeps: fixed notes, check codes, the shortlist, and per
// ingredient its source, borrowed element, planted object and found/dropped.
export function ingredientsRecord(lane, picks, extraNotes = []) {
  const foundIds = new Set(picks.map((pick) => pick.candidate.id))
  const dropped = new Map((lane.dropped || []).map((entry) => [entry.candidate_id, entry.check]))
  const planted = (lane.planted || []).map((ingredient) => {
    const found = foundIds.has(ingredient.id)
    const check = found ? null : dropped.get(ingredient.id) || 'package-dropped'
    const { candidate } = ingredient
    return {
      candidate_id: ingredient.id, key: candidate.key, family: candidate.family || [candidate.key], channel: candidate.channel,
      url: candidate.media?.url || candidate.url, note_date: candidate.note_date || null,
      borrow: ingredient.borrow, borrow_kind: ingredient.borrow_kind, object: ingredient.object, source_shows: ingredient.source_shows,
      found, ...(check ? { check } : {}),
    }
  })
  return {
    status: picks.length ? 'found' : 'none',
    notes: [...(lane.notes || []), ...extraNotes],
    rejected: lane.rejected || [],
    planted,
    ...(lane.anchor_overlap ? { anchor_overlap: lane.anchor_overlap } : {}),
    ...(lane.audit ? { audit: lane.audit } : {}),
  }
}
