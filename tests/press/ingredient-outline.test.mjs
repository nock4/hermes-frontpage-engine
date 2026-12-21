// Supporting / ingredient marks are kept clear of the anchor's traced OUTLINE
// (the map's polygon), not its bounding box.
//
// Live 2026-12-21 and trait-first demo6 pass 3 lost every planted object to
// `overlaps-anchor`: big irregular anchors (a mane covering ~79% x 82% of the
// plate) leave no room in their box, and the rejected objects sat in the box's
// empty corners, not on the anchor. The viewer stacks smaller marks on top, so
// a planted tap box inside the anchor's box but outside its outline leaves the
// anchor's visible body tappable. The 2% limit stays, now as the area the tap
// box shares with the outline. A missing or degenerate outline falls back to
// the box rule.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { PARKED_KEY } from '../../shared/edition-index.js'
import { createModels } from '../../press/lib/models.mjs'
import { CANDIDATES_KEY, loadSource } from '../../press/lib/pick.mjs'
import { briefRequest, imagePrompt, mapRequest } from '../../press/lib/prompts.mjs'
import { build } from '../../press/lib/run.mjs'
import { acceptBrief } from '../../press/lib/steps.mjs'
import { LocalStore } from '../../press/lib/store.mjs'
import {
  ANCHOR_OVERLAP_TOLERANCE, MAX_MARK_AREA, MAX_MARK_SIDE, SUPPORTING_KEY,
  acceptPlacement, anchorOverlap, fitMark, minMarkFractions, usableOutline,
} from '../../press/lib/supporting.mjs'
import { PLANTED_SIZE, acceptPlantedMarks } from '../../press/lib/ingredients.mjs'

const fixtureDir = fileURLToPath(new URL('../../press/fixtures/2026-11-10-alliharvard/', import.meta.url))
const readFixture = async (name) => JSON.parse(await fs.readFile(path.join(fixtureDir, name), 'utf8'))
const picture = (width, height, color) => sharp({ create: { width, height, channels: 3, background: color } })
const plate = { width: 1536, height: 1024 }
const rect = ({ x, y, w, h }) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]

// A mane-like anchor: its box covers 78.6% x 82% of the plate (trait-first
// demo6 pass 3, 12-21), but the outline is a diamond, leaving all four corners
// of the box empty.
const mane = { x: 0.1, y: 0.09, w: 0.786, h: 0.82 }
const maneOutline = [[0.493, 0.09], [0.886, 0.5], [0.493, 0.91], [0.1, 0.5]]
// The fixture's turtle: box 0.511 x 0.742, outline a long-necked figure with
// an empty upper-left box corner.
const turtle = { bounds: { x: 0.029, y: 0.138, w: 0.511, h: 0.742 } }

describe('outline overlap: the area a tap box shares with the anchor outline', () => {
  it('measures intersection area over the smaller of box and outline area', () => {
    const square = rect({ x: 0, y: 0, w: 0.5, h: 0.5 })
    expect(anchorOverlap({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, { bounds: { x: 0, y: 0, w: 0.5, h: 0.5 }, polygon: square })).toEqual({ share: expect.closeTo(0.25, 6), rule: 'bbox' })
    const triangle = [[0, 0], [0.4, 0], [0, 0.4]]
    // The top-left 0.2 x 0.2 corner lies wholly inside the triangle.
    expect(anchorOverlap({ x: 0, y: 0, w: 0.2, h: 0.2 }, { bounds: { x: 0, y: 0, w: 0.4, h: 0.4 }, polygon: triangle }).share).toBeCloseTo(1, 6)
    // The far corner of the triangle's box is empty: no overlap.
    expect(anchorOverlap({ x: 0.25, y: 0.25, w: 0.15, h: 0.15 }, { bounds: { x: 0, y: 0, w: 0.4, h: 0.4 }, polygon: triangle })).toEqual({ share: 0, rule: 'polygon' })
  })

  it('handles a concave (L-shaped) outline', () => {
    const ell = [[0, 0], [0.2, 0], [0.2, 0.3], [0.5, 0.3], [0.5, 0.5], [0, 0.5]]
    const bounds = { x: 0, y: 0, w: 0.5, h: 0.5 }
    expect(anchorOverlap({ x: 0.25, y: 0.02, w: 0.2, h: 0.2 }, { bounds, polygon: ell })).toEqual({ share: 0, rule: 'polygon' })
    expect(anchorOverlap({ x: 0.25, y: 0.25, w: 0.2, h: 0.2 }, { bounds, polygon: ell }).share).toBeCloseTo((0.2 * 0.15) / 0.04, 6)
  })

  it('a missing or degenerate outline falls back to the box rule', () => {
    const box = { x: 0.7, y: 0.1, w: 0.15, h: 0.25 }
    const bbox = anchorOverlap(box, { bounds: mane, polygon: null })
    expect(bbox.rule).toBe('bbox')
    expect(bbox.share).toBeGreaterThan(ANCHOR_OVERLAP_TOLERANCE)
    for (const polygon of [
      undefined, [], [[0.1, 0.5], [0.9, 0.5]], // too few points
      [[0.1, 0.5], [0.5, 0.5], [0.9, 0.5]], // zero area
      [[0.1, 0.5], [Number.NaN, 0.5], [0.5, 0.9]], // not finite
      'diamond', [[0.1, 0.1, 0.2], 'x', null],
      [[0.493, 0.09], [0.5, 0.0905], [0.493, 0.091]], // a sliver, not the anchor
      [[1.6, 1.4], [2.4, 1.6], [2.0, 2.4]], // off the plate
      [[0.1, 0.09], [0.886, 0.91], [0.886, 0.09], [0.1, 0.91]], // self-crossing bow tie
      rect(mane), // the map's own box fallback
      Array.from({ length: 300 }, (_, i) => [0.493 + 0.39 * Math.cos(i / 47.7), 0.5 + 0.4 * Math.sin(i / 47.7)]), // too many points
    ]) {
      expect(usableOutline(polygon, mane)).toBeNull()
      expect(anchorOverlap(box, { bounds: mane, polygon })).toEqual(bbox)
    }
    expect(usableOutline(maneOutline, mane)).toEqual(maneOutline)
  })

  it('an outline that does not sit where the anchor box says (wrong coordinate space) falls back to the box', () => {
    const bounds = { x: 0.2, y: 0.2, w: 0.6, h: 0.6 }
    const body = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.5, 0.75], [0.2, 0.8]]
    expect(usableOutline(body, bounds)).toEqual(body)
    // y squashed as if scaled by width/height: the outline covers only the top of the box
    const squashed = body.map(([x, y]) => [x, 0.2 + (y - 0.2) * (2 / 3)])
    expect(usableOutline(squashed, bounds)).toBeNull()
    // a mark over the lower body is judged by the box rule and rejected
    const lower = { x: 0.4, y: 0.6, w: 0.15, h: 0.15 }
    const result = anchorOverlap(lower, { bounds, polygon: squashed })
    expect(result.rule).toBe('bbox')
    expect(result.share).toBeGreaterThan(ANCHOR_OVERLAP_TOLERANCE)
  })

  it('no anchor at all means no overlap', () => {
    expect(anchorOverlap({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, { bounds: null, polygon: null })).toEqual({ share: 0, rule: 'none' })
  })
})

describe('outline overlap: fitMark keeps marks in the empty corners of a big anchor box', () => {
  const corner = { x: 0.72, y: 0.1, w: 0.15, h: 0.25 }
  const body = { x: 0.4, y: 0.4, w: 0.15, h: 0.22 }

  it('a mark in an empty corner of the anchor box passes against the outline, but not the box', () => {
    expect(fitMark({ bounds: corner, label: 'clay shouting mask', plate, anchorBounds: mane })).toEqual({ check: 'overlaps-anchor' })
    const fitted = fitMark({ bounds: corner, label: 'clay shouting mask', plate, anchorBounds: mane, anchorPolygon: maneOutline })
    expect(fitted.check).toBeUndefined()
    expect(fitted.bounds).toEqual(corner)
  })

  it('a mark on the anchor body is still dropped', () => {
    expect(fitMark({ bounds: body, label: 'clay shouting mask', plate, anchorBounds: mane, anchorPolygon: maneOutline })).toEqual({ check: 'overlaps-anchor' })
  })

  it('the 2% limit is kept: grazing the outline passes, a bit more does not', () => {
    // Box (area 0.0375) whose lower-left corner crosses the diamond's upper-right edge.
    const graze = (dx) => ({ x: 0.72 - dx, y: 0.1, w: 0.15, h: 0.25 })
    const shareOf = (box) => anchorOverlap(box, { bounds: mane, polygon: maneOutline }).share
    const pass = graze(0.01)
    const fail = graze(0.03)
    expect(shareOf(pass)).toBeGreaterThan(0)
    expect(shareOf(pass)).toBeLessThanOrEqual(ANCHOR_OVERLAP_TOLERANCE)
    expect(shareOf(fail)).toBeGreaterThan(ANCHOR_OVERLAP_TOLERANCE)
    expect(fitMark({ bounds: pass, label: 'clay mask', plate, anchorBounds: mane, anchorPolygon: maneOutline }).check).toBeUndefined()
    expect(fitMark({ bounds: fail, label: 'clay mask', plate, anchorBounds: mane, anchorPolygon: maneOutline })).toEqual({ check: 'overlaps-anchor' })
  })

  it('every other check is unchanged: phone tap, size caps, range, mutual overlap', () => {
    const min = minMarkFractions(plate)
    const at = (bounds, others = []) => fitMark({ bounds, label: 'clay mask', plate, anchorBounds: mane, anchorPolygon: maneOutline, others }).check
    expect(at({ x: 0.75, y: 0.1, w: min.w * 0.8, h: 0.25 })).toBe('too-small-for-phone-tap')
    expect(at({ x: 0.5, y: 0.0, w: MAX_MARK_SIDE + 0.01, h: 0.2 })).toBe('too-large')
    expect(at({ x: 0.9, y: 0.1, w: 0.15, h: 0.25 })).toBe('out-of-range')
    expect(at(corner, [{ x: 0.73, y: 0.12, w: 0.15, h: 0.25 }])).toBe('overlaps-supporting')
  })
})

describe('outline overlap: planted ingredient marks', () => {
  const ingredient = (id, object) => ({ candidate: { id, key: `k-${id}`, channel: 'youtube-like' }, id, object, borrow: 'b', borrow_kind: 'form', source_shows: 's', why: 'w' })
  const ingredients = [ingredient('i1', 'pixel-block painted paintbox'), ingredient('i2', 'clay shouting mask')]

  it('demo6 pass 3 12-21: objects in the corners of a mane box survive against its outline', () => {
    const planted = [
      { id: 'i1', found: true, label: 'pixel-block paintbox', bounds: { x: 0.12, y: 0.68, w: 0.16, h: 0.24 } },
      { id: 'i2', found: true, label: 'clay shouting mask', bounds: { x: 0.72, y: 0.1, w: 0.15, h: 0.25 } },
    ]
    const byBox = acceptPlantedMarks(planted, { ingredients, anchorBounds: mane, plate })
    expect(byBox.found).toEqual([])
    expect(byBox.dropped.map((entry) => entry.check)).toEqual(['overlaps-anchor', 'overlaps-anchor'])
    const byOutline = acceptPlantedMarks(planted, { ingredients, anchorBounds: mane, anchorPolygon: maneOutline, plate })
    expect(byOutline.dropped).toEqual([])
    expect(byOutline.found.map((pick) => [pick.candidate.id, pick.bounds])).toEqual([['i1', planted[0].bounds], ['i2', planted[1].bounds]])
    expect(byOutline.anchor_overlap).toBe('polygon')
    expect(byBox.anchor_overlap).toBe('bbox')
  })

  it('a planted object on the anchor body is still dropped', () => {
    const result = acceptPlantedMarks([{ id: 'i1', found: true, bounds: { x: 0.42, y: 0.38, w: 0.16, h: 0.24 } }], { ingredients, anchorBounds: mane, anchorPolygon: maneOutline, plate })
    expect(result.dropped).toEqual([{ candidate_id: 'i1', check: 'overlaps-anchor' }, { candidate_id: 'i2', check: 'not-found' }])
  })

  it('a box clear of the outline is not trimmed to the anchor box; one on the outline is trimmed clear of it', () => {
    // demo5's loose-box trim stays for the outline case: trimmed only when the box really covers the outline.
    const anchor = { x: 0.176, y: 0, w: 0.573, h: 0.771 }
    const outline = [[0.3, 0.0], [0.749, 0.0], [0.749, 0.771], [0.3, 0.771]]
    const mask = { id: 'i1', found: true, label: 'carved wooden mask', bounds: { x: 0.18, y: 0.737, w: 0.2, h: 0.24 } }
    const wide = { ...mask, bounds: { x: 0.176, y: 0.3, w: 0.124, h: 0.24 } }
    expect(acceptPlantedMarks([wide], { ingredients, anchorBounds: anchor, plate }).dropped[0]).toEqual({ candidate_id: 'i1', check: 'overlaps-anchor' })
    expect(acceptPlantedMarks([wide], { ingredients, anchorBounds: anchor, anchorPolygon: outline, plate }).found[0].bounds).toEqual(wide.bounds)
    const [trimmed] = acceptPlantedMarks([{ ...mask, bounds: { x: 0.5, y: 0.737, w: 0.2, h: 0.24 } }], { ingredients, anchorBounds: anchor, anchorPolygon: outline, plate }).found
    expect(trimmed.bounds.y).toBeCloseTo(0.771, 3)
  })

  it('a degenerate outline gives exactly today\'s box result', () => {
    const planted = [{ id: 'i1', found: true, bounds: { x: 0.72, y: 0.1, w: 0.15, h: 0.25 } }, { id: 'i2', found: true, bounds: { x: 0.12, y: 0.68, w: 0.16, h: 0.24 } }]
    const today = acceptPlantedMarks(planted, { ingredients, anchorBounds: mane, plate })
    for (const polygon of [null, [[0.1, 0.5], [0.9, 0.5]], rect(mane)]) {
      expect(acceptPlantedMarks(planted, { ingredients, anchorBounds: mane, anchorPolygon: polygon, plate })).toEqual(today)
    }
  })
})

describe('outline overlap: the post-hoc supporting lane uses the outline too', () => {
  const candidates = [{ id: 's1', key: 'k1', channel: 'youtube-like' }]
  const entry = (bounds) => ({ candidate_id: 's1', label: 'Bell', artifact_type: 'object', bounds, source_shows: 'a polished brass hand bell standing on a wooden table', visual_link: 'silhouette', object: 'brass bell', mark: 'brass bell on the piano lid', relation: 'The brass bell has the same flared, domed silhouette as the hand bell in the video.' })
  it('a pick in an empty corner of the anchor box is kept against the outline, dropped against the box', () => {
    const bounds = { x: 0.72, y: 0.1, w: 0.15, h: 0.25 }
    expect(acceptPlacement({ picks: [entry(bounds)] }, { candidates, anchorBounds: mane, plate }).rejected).toEqual([{ candidate_id: 's1', check: 'overlaps-anchor' }])
    const { picks, rejected } = acceptPlacement({ picks: [entry(bounds)] }, { candidates, anchorBounds: mane, anchorPolygon: maneOutline, plate })
    expect(rejected).toEqual([])
    expect(picks.map((pick) => pick.bounds)).toEqual([bounds])
    expect(acceptPlacement({ picks: [entry({ x: 0.42, y: 0.38, w: 0.16, h: 0.24 })] }, { candidates, anchorBounds: mane, anchorPolygon: maneOutline, plate }).rejected).toEqual([{ candidate_id: 's1', check: 'overlaps-anchor' }])
  })
})

describe('planted objects are asked for at a size the checks accept', () => {
  const source = { url: 'https://x.com/a/status/1', author: 'a', text: 't', title: 't', image: { width: 800, height: 600 } }
  const ingredients = [{ id: 'i1', object: 'coiled copper lantern', borrow: 'tight copper coil spiralling upward', borrow_kind: 'form' }]

  it('the target size sits inside the mark limits: above the phone minimum, below the side and area caps', () => {
    const min = minMarkFractions(plate)
    expect(PLANTED_SIZE.minArea).toBeGreaterThan(min.w * min.h * 2)
    expect(PLANTED_SIZE.maxArea).toBeLessThan(MAX_MARK_AREA)
    expect(PLANTED_SIZE.maxSide).toBeLessThan(MAX_MARK_SIDE)
    expect(PLANTED_SIZE.minWidth).toBeGreaterThanOrEqual(min.w)
    expect(PLANTED_SIZE.minHeight).toBeGreaterThanOrEqual(min.h)
    expect(PLANTED_SIZE).toMatchObject({ minArea: 0.06, maxArea: 0.12, maxSide: 0.4 })
  })

  it('the brief and the image prompt state the size, the side cap, open areas and clearance from the anchor body', async () => {
    const rules = JSON.stringify(JSON.parse(briefRequest({ date: '2026-12-21', source, recentEditions: [], ingredients }).user).ingredient_rules)
    const prompt = imagePrompt({ brief: { ...acceptBrief(await readFixture('brief.json')), planted: ingredients }, source })
    for (const text of [rules, prompt]) {
      expect(text).toMatch(/6.12% of the (image|plate) area/)
      expect(text).toMatch(/no side (more|larger|longer) than 40%/)
      expect(text).toMatch(/open (area|space)/)
      expect(text).toMatch(/clear of the (anchor|lead feature)'s (body|outline)/)
      expect(text).not.toMatch(/a sixth to a quarter of the image width/)
    }
  })

  it('without ingredients the brief, image prompt and map request are unchanged', async () => {
    const brief = acceptBrief(await readFixture('brief.json'))
    expect(briefRequest({ date: '2026-12-21', source, recentEditions: [], ingredients: [] })).toEqual(briefRequest({ date: '2026-12-21', source, recentEditions: [] }))
    expect(imagePrompt({ brief: { ...brief, planted: [] }, source })).toBe(imagePrompt({ brief, source }))
    expect(imagePrompt({ brief, source })).not.toMatch(/6.12%/)
    expect(mapRequest({ brief: { ...brief, planted: [] } })).toEqual(mapRequest({ brief }))
  })
})

describe('outline overlap: a full flag-on build with the fixture turtle', () => {
  const seedIndex = {
    version: 1, current_edition_id: '2026-11-10-old-v1',
    editions: [{ edition_id: '2026-11-10-old-v1', date: '2026-11-10', slug: 'old-v1', title: 'Old', path: '/editions/2026-11-10-old-v1', scene_family: 'old', motif_tags: [], preview_asset_path: '/editions/2026-11-10-old-v1/assets/preview.png', is_live: true }],
  }
  const x = (id, extra = {}) => ({ url: `https://x.com/a/status/${id}`, handle: '@a', title: `post ${id}`, text: '', media_urls: [`https://pbs.twimg.com/media/M${id}.jpg`], note_date: '2026-10-01', ...extra })
  const yt = (id) => ({ channel: 'youtube-like', url: `https://www.youtube.com/watch?v=${id}`, fallback_urls: [], title: `video ${id}`, text: '', note_date: '2026-10-20' })
  const fakeSource = async (candidate) => loadSource(candidate, { fetchImage: async () => picture(380, 310, '#f26b3a').jpeg().toBuffer() })
  const fakeVerify = async (candidate) => ({ ...candidate, media: { kind: candidate.channel === 'youtube-like' ? 'youtube' : 'image', url: candidate.url }, image: { url: 'https://i.ytimg.com/vi/x/hqdefault.jpg', width: 480, height: 360, jpeg: await sharp({ create: { width: 480, height: 360, channels: 3, background: '#224466' } }).jpeg().toBuffer() } })
  const good = (id, extra = {}) => ({ candidate_id: id, source_shows: 'a coiled copper wire sculpture on a white plinth', borrow_kind: 'form', borrow: 'tight copper coil spiralling upward', object: 'coiled copper lantern', why: 'The lantern repeats the tight upward copper coil of the sculpture.', ...extra })

  async function workspace(mapOverride) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'press-outline-'))
    const replay = path.join(root, 'replay')
    await fs.mkdir(replay)
    await fs.copyFile(path.join(fixtureDir, 'brief.json'), path.join(replay, 'brief.json'))
    const map = await readFixture('map.json')
    // The lantern sits in the empty upper-left corner of the turtle's box.
    await fs.writeFile(path.join(replay, 'map.json'), JSON.stringify({ ...map, ...mapOverride(map), planted_objects: [{ id: 'i1', found: true, label: 'Coiled copper lantern', bounds: { x: 0.04, y: 0.15, w: 0.15, h: 0.22 } }] }))
    await fs.writeFile(path.join(replay, 'plate.png'), await picture(1536, 1024, '#e8623a').png().toBuffer())
    await fs.writeFile(path.join(replay, 'ingredients.json'), JSON.stringify({ ingredients: [good('i1')] }))
    const store = new LocalStore(path.join(root, 'bucket'))
    const fixture = await readFixture('candidates.json')
    await store.putJson(CANDIDATES_KEY, { candidates: [...fixture.candidates, x(555), ...Array.from({ length: 8 }, (_, index) => x(600 + index))] })
    await store.putJson(SUPPORTING_KEY, { candidates: [yt('vid1')] })
    await store.putJson(PARKED_KEY, { version: 1, entries: [] })
    return { store, models: createModels({ env: { PRESS_REPLAY_DIR: replay } }) }
  }
  const run = ({ store, models }) => build({ store, models, now: new Date('2026-11-10T22:00:00Z'), seedIndex, date: '2026-11-11', plateIngredients: true, deps: { loadSource: fakeSource, verifySupporting: fakeVerify }, log: () => {} })

  it('the turtle outline leaves the box corner free: the lantern ships and press.json says which rule was used', async () => {
    expect(turtle.bounds).toEqual((await readFixture('map.json')).detected_object.bounds)
    const ws = await workspace(() => ({}))
    const result = await run(ws)
    expect(result.supporting).toHaveLength(1)
    const press = await ws.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.anchor_overlap).toBe('polygon')
    expect(press.ingredients_run.planted.map((entry) => [entry.candidate_id, entry.found])).toEqual([['i1', true]])
  })

  it('when the map outline is unusable the box rule applies and the lantern is dropped', async () => {
    const ws = await workspace((map) => ({ detected_object: { ...map.detected_object, polygon: [[0.1, 0.1]] } }))
    const result = await run(ws)
    expect(result.supporting).toEqual([])
    const press = await ws.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.anchor_overlap).toBe('bbox')
    expect(press.ingredients_run.planted[0]).toMatchObject({ found: false, check: 'overlaps-anchor' })
  })
})
