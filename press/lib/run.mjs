// The press: flip due editions live, then build the next missing edition.
//
//   pick -> brief -> plate -> map -> assemble -> write -> smoke -> park -> push -> tell
//
// Rules:
//   - Publish and note it when the art is weak. Only "the page would not load"
//     (the smoke step) blocks an edition.
//   - A built edition is parked with a go-live time; readers of the manifest make
//     it live when that time passes. `flip` only folds it into index.json.
//   - Every run is idempotent: it builds at most one edition, for the earliest
//     date from today to today + lookahead that has none.

import { INDEX_KEY, PARKED_KEY, dueEntries, editionDates, mergeParked, normalizeParked, pendingEntries } from '../../shared/edition-index.js'
import { assembleEdition } from './assemble.mjs'
import { CANDIDATES_KEY, LEDGER_KEY, loadSource, markSkipped, markSupportingUsed, markUsed, normalizeLedger, orderCandidates } from './pick.mjs'
import { smokeEdition, smokeSite } from './smoke.mjs'
import { INGREDIENT_NOTES, acceptPlantedMarks, chooseIngredients, ingredientsRecord, objectCheck } from './ingredients.mjs'
import { UnusableSource, composeBrief, generatePlate, mapPlate } from './steps.mjs'
import { SUPPORTING_NOTES, collectSupporting, shownSourceKeys } from './supporting.mjs'
import { addDays, goLiveAt, localDate } from './time.mjs'

const STATE_KEY = 'press/state.json'
const MAX_PICK_TRIES = 5

async function step(name, run) {
  try {
    return await run()
  } catch (error) {
    if (!error.step) error.step = name
    throw error
  }
}

async function readManifest(store, seedIndex) {
  const stored = await store.getJson(INDEX_KEY)
  if (stored) return { index: stored, seeded: false }
  if (seedIndex) return { index: seedIndex, seeded: true }
  throw Object.assign(new Error(`No manifest at ${INDEX_KEY} and no seed manifest given`), { step: 'load' })
}

export function chooseDate({ index, parked, today, lookaheadDays }) {
  const taken = editionDates(index, parked)
  for (let offset = 0; offset <= lookaheadDays; offset += 1) {
    const date = addDays(today, offset)
    if (!taken.has(date)) return date
  }
  return null
}

// Fold every due parked edition into index.json. Safe to run at any time.
export async function flip({ store, now = new Date(), seedIndex = null, siteUrl = '', fetchImpl = fetch }) {
  const { index, seeded } = await readManifest(store, seedIndex)
  const parked = normalizeParked(await store.getJson(PARKED_KEY))
  const merged = mergeParked(index, parked, now.getTime())
  if (merged.applied.length || seeded) await store.putJson(INDEX_KEY, merged.index)
  if (merged.applied.length) await store.putJson(PARKED_KEY, { version: 1, entries: pendingEntries(parked, now.getTime()) })
  const result = { applied: merged.applied.map((entry) => entry.edition_id), current: merged.index.current_edition_id, site: null }
  if (siteUrl && merged.applied.length) {
    try {
      await smokeSite({ siteUrl, editionId: merged.index.current_edition_id, fetchImpl })
      result.site = 'ok'
    } catch (error) {
      result.site = `failed: ${error.message}`
    }
  }
  return result
}

// The press is meant to distill what Nick has been looking at lately. Say so when
// the bookmark feed has gone quiet or the anchor had to come from an old save,
// instead of quietly reaching back months.
const STALE_FEED_DAYS = 4
const OLD_ANCHOR_DAYS = 21
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)

export function freshnessWarnings({ candidates, source, today }) {
  const warnings = []
  const newest = (candidates || []).map((candidate) => candidate?.note_date).filter(Boolean).sort().at(-1)
  if (!newest || daysBetween(newest, today) > STALE_FEED_DAYS) {
    warnings.push(`No new bookmarks have reached the vault since ${newest || 'ever'}. The bookmark sync may be down.`)
  }
  if (source?.note_date && daysBetween(source.note_date, today) > OLD_ANCHOR_DAYS) {
    warnings.push(`Anchor is an older save (${source.note_date}); fresh bookmarks with images have run out.`)
  }
  return warnings
}

// What press.json keeps about the supporting step: fixed notes and check codes
// only; the model's own words are limited to each placed pick's mark and reason.
function supportingRecord(supporting, picks, extraNotes) {
  return {
    status: picks.length ? 'placed' : 'none',
    notes: [...(supporting.notes || []), ...extraNotes],
    rejected: supporting.rejected || [],
    ...(supporting.audit ? { audit: supporting.audit } : {}),
  }
}

export async function build({
  store, models, now = new Date(), date = null, seedIndex = null, lookaheadDays = 1,
  supportingWindows = false, plateIngredients = false, deps = {}, log = console.log,
}) {
  // Plate ingredients (PRESS_PLATE_INGREDIENTS=1) replace the post-hoc
  // supporting step when both flags are set.
  const ingredientsOn = Boolean(plateIngredients)
  const supportingOn = Boolean(supportingWindows) && !ingredientsOn
  const sourceLoader = deps.loadSource || loadSource
  const { index } = await step('load', () => readManifest(store, seedIndex))
  const parked = normalizeParked(await store.getJson(PARKED_KEY))
  const target = date || chooseDate({ index, parked, today: localDate(now), lookaheadDays })
  if (!target) return { status: 'nothing-to-do' }
  const liveAt = goLiveAt(target)

  const ledger = normalizeLedger(await store.getJson(LEDGER_KEY))
  const candidates = (await store.getJson(CANDIDATES_KEY))?.candidates || []
  // With supporting windows on, any source an edition has already shown
  // (anchor or supporting) can never seed a plate.
  const queue = orderCandidates(candidates, ledger, supportingWindows || ingredientsOn ? { exclude: await shownSourceKeys({ store, index, parked }) } : {})
  const recentEditions = [...parked.entries.map((entry) => entry.manifest_item), ...index.editions].slice(0, 8)

  let source = null
  let brief = null
  // The ingredient lane's state (plate ingredients only).
  let lane = null
  let ledgerChanged = false
  let written = []
  const skipped = []
  try {
    for (const candidate of queue.slice(0, MAX_PICK_TRIES)) {
      let loaded
      try {
        loaded = await sourceLoader(candidate)
      } catch (error) {
        markSkipped(ledger, candidate.key, error.message)
        ledgerChanged = true
        skipped.push(`${candidate.key}: ${error.message}`)
        continue
      }
      try {
        if (ingredientsOn) {
          // Chosen before the brief, for this anchor. Never throws.
          lane = await chooseIngredients({ store, models, source: loaded, index, parked, date: target, ledger, xCandidates: candidates, anchorQueue: queue, deps, log })
          brief = await briefWithIngredients({ models, date: target, source: loaded, recentEditions, lane, log })
        } else {
          brief = await step('brief', () => composeBrief({ models, date: target, source: loaded, recentEditions }))
        }
        source = loaded
        break
      } catch (error) {
        if (!(error instanceof UnusableSource)) throw error
        markSkipped(ledger, candidate.key, error.message, { permanent: true })
        ledgerChanged = true
        skipped.push(`${candidate.key}: ${error.message}`)
      }
    }
    if (!source) {
      throw Object.assign(new Error(`No usable source: ${queue.length} unused candidates, tried ${Math.min(queue.length, MAX_PICK_TRIES)}${skipped.length ? ` (${skipped.join('; ')})` : ''}`), { step: 'pick' })
    }
    log(`press: ${target} from ${source.url}`)

    let plate
    try {
      plate = await step('plate', () => generatePlate({ models, brief, source }))
    } catch (error) {
      // A plate that fails with planted ingredients (a safety refusal can be
      // caused by a planted object) is made anchor-only: the brief is asked
      // again exactly as without ingredients, since its scene_prompt names
      // every planted object, then the plate is made from that brief.
      if (!lane || !brief.planted?.length) throw error
      log(`press: plate failed with ingredients (${String(error.message).replace(/\s+/g, ' ').slice(0, 160)}); anchor-only brief and plate.`)
      lane.notes.push(INGREDIENT_NOTES.plateFallback)
      lane.ingredients = []
      brief = await step('brief', () => composeBrief({ models, date: target, source, recentEditions }))
      plate = await step('plate', () => generatePlate({ models, brief, source }))
    }
    let map = await step('map', () => mapPlate({ models, brief, plate }))
    if (lane) {
      lane.found = []
      lane.planted = []
      if (brief.planted?.length) {
        lane.planted = lane.ingredients.map((ingredient) => ({ ...ingredient, object: brief.planted.find((entry) => entry.id === ingredient.id)?.object || ingredient.object }))
        const checked = map.inspection_mode === 'vision'
          ? acceptPlantedMarks(map.planted_raw, { ingredients: lane.planted, anchorBounds: map.object.bounds, anchorPolygon: map.object.polygon, plate })
          : { found: [], dropped: lane.planted.map((ingredient) => ({ candidate_id: ingredient.id, check: 'anchor-unmapped' })) }
        lane.found = checked.found
        lane.dropped = checked.dropped
        if (checked.anchor_overlap) lane.anchor_overlap = checked.anchor_overlap
        if (checked.dropped.length) lane.notes.push(INGREDIENT_NOTES.notFound)
        log(`press: ingredient marks ${JSON.stringify({ found: checked.found.map((pick) => pick.candidate.id), dropped: checked.dropped, anchor_overlap: checked.anchor_overlap || null })}`)
      }
      map = { ...map }
      delete map.planted_raw
    }
    // Supporting windows (PRESS_SUPPORTING_WINDOWS=1) never throw and never block.
    const supporting = lane
      ? { picks: lane.found }
      : supportingOn
        ? await collectSupporting({ store, models, brief, plate, map, source, index, parked, date: target, ledger, xCandidates: candidates, anchorQueue: queue, deps, log })
        : null
    const existingIds = new Set([...index.editions.map((item) => item.edition_id), ...parked.entries.map((entry) => entry.edition_id)])
    const produce = async (picks, extraNotes = []) => {
      const edition = await step('assemble', () => assembleEdition({
        date: target, goLiveAt: liveAt, source, brief, plate, map, existingIds, builtAt: now.toISOString(),
        provenance: { calls: models.calls },
        ...(lane ? { supporting: picks, ingredientsRecord: ingredientsRecord(lane, picks, extraNotes) } : supporting ? { supporting: picks, supportingRecord: supportingRecord(supporting, picks, extraNotes) } : {}),
      }))
      await step('write', async () => {
        for (const [key, body] of edition.files) {
          written.push(key)
          await store.put(key, body)
        }
      })
      const entry = { edition_id: edition.editionId, date: target, go_live_at: liveAt, built_at: now.toISOString(), manifest_item: edition.manifestItem }
      const liveIndex = mergeParked(index, { version: 1, entries: [...dueEntries(parked, Date.parse(liveAt)), entry] }, Date.parse(liveAt)).index
      const smoke = await step('smoke', () => smokeEdition({ store, editionId: edition.editionId, index: liveIndex }))
      return { edition, entry, smoke }
    }
    let produced
    try {
      produced = await produce(supporting?.picks || [])
    } catch (error) {
      // A supporting window must never block an edition: if the package with
      // them fails, drop them all and ship the anchor-only package.
      if (!supporting?.picks.length || !['assemble', 'write', 'smoke'].includes(error.step)) throw error
      for (const key of written) await store.delete(key).catch(() => {})
      written = []
      log(`press: supporting windows dropped at ${error.step} (${String(error.message).replace(/\s+/g, ' ').slice(0, 160)}); anchor only.`)
      supporting.picks = []
      produced = await produce([], [lane ? INGREDIENT_NOTES.dropped : SUPPORTING_NOTES.dropped])
    }
    const { edition, entry, smoke } = produced
    const nextParked = { version: 1, entries: [...parked.entries.filter((item) => item.date !== target), entry] }

    // Commit point: once the ledger and parked list are written the edition is
    // scheduled. Everything before this can be rerun without leaving a trace
    // that readers can see.
    await step('park', async () => {
      markUsed(ledger, source.key, { edition_id: edition.editionId, date: target })
      for (const pick of supporting?.picks || []) markSupportingUsed(ledger, pick.candidate.family || [pick.candidate.key], { edition_id: edition.editionId, date: target })
      await store.putJson(LEDGER_KEY, ledger)
      ledgerChanged = false
      await store.putJson(PARKED_KEY, nextParked)
      written = []
    })
    return {
      status: 'built', date: target, editionId: edition.editionId, title: brief.edition_title, goLiveAt: liveAt,
      liveNow: Date.parse(liveAt) <= now.getTime(), sourceUrl: source.url, notes: edition.notes, smoke, calls: models.calls,
      warnings: freshnessWarnings({ candidates, source, today: localDate(now) }),
      ...(supporting ? { supporting: supporting.picks.map((pick) => ({ key: pick.candidate.key, channel: pick.candidate.channel, url: pick.candidate.media.url, title: pick.candidate.title })) } : {}),
    }
  } catch (error) {
    error.date = target
    // An edition that was written but not parked must not be left to be committed.
    for (const key of written) await store.delete(key).catch(() => {})
    throw error
  } finally {
    if (ledgerChanged) await store.putJson(LEDGER_KEY, ledger).catch(() => {})
  }
}

// The brief with planted ingredients. A brief that fails with them (other than
// ruling the anchor image unusable) is asked once more without them.
async function briefWithIngredients({ models, date, source, recentEditions, lane, log }) {
  const ingredients = lane.ingredients.map(({ id, object, borrow, borrow_kind }) => ({ id, object, borrow, borrow_kind }))
  if (!ingredients.length) return step('brief', () => composeBrief({ models, date, source, recentEditions }))
  try {
    const brief = await step('brief', () => composeBrief({ models, date, source, recentEditions, ingredients }))
    // The brief may reword each planted object; a rewording that fails the
    // ingredient object checks keeps the chosen object.
    const chosen = new Map(ingredients.map((ingredient) => [ingredient.id, ingredient.object]))
    return { ...brief, planted: brief.planted.map((entry) => (objectCheck(entry.object) ? { ...entry, object: chosen.get(entry.id) } : entry)) }
  } catch (error) {
    if (error instanceof UnusableSource) throw error
    log(`press: brief failed with ingredients (${String(error.message).replace(/\s+/g, ' ').slice(0, 160)}); anchor-only brief.`)
    lane.notes.push(INGREDIENT_NOTES.briefFallback)
    lane.ingredients = []
    return step('brief', () => composeBrief({ models, date, source, recentEditions }))
  }
}

// One failure notice per (date, step): repeated runs must not repeat the message.
export async function shouldTellFailure(store, { date, step: failedStep }) {
  const state = (await store.getJson(STATE_KEY).catch(() => null)) || {}
  const same = state.last_failure?.date === date && state.last_failure?.step === failedStep
  if (!same) await store.putJson(STATE_KEY, { ...state, last_failure: { date, step: failedStep, at: new Date().toISOString() } }).catch(() => {})
  return !same
}

export function builtMessage(result, siteUrl = '') {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${result.date}T12:00:00Z`))
  const lines = [result.liveNow
    ? `Frontpage live now (${day}): "${result.title}"`
    : `Frontpage parked for ${day}: "${result.title}". Goes live 4:00 AM ET.`]
  if (result.liveNow && siteUrl) lines.push(siteUrl.replace(/\/+$/, '/'))
  lines.push(`Source: ${result.sourceUrl}`)
  if (result.supporting?.length) lines.push(`Supporting: ${result.supporting.map((entry) => entry.url).join(' · ')}`)
  for (const note of result.notes) lines.push(`Note: ${note}`)
  for (const warning of result.warnings || []) lines.push(`Warning: ${warning}`)
  return lines.join('\n')
}

export function failedMessage(error) {
  const reason = String(error.message || error).replace(/\s+/g, ' ').slice(0, 500)
  return `Frontpage press failed at "${error.step || 'unknown'}"${error.date ? ` for ${error.date}` : ''}: ${reason}\nIt retries on the next scheduled run.`
}
