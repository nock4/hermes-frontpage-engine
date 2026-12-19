// Pre-flag fixes for supporting windows (PR #49 re-review NB1-NB5).
//   NB1  A mark must name a concrete object: background, surface, region,
//        material, texture, lighting and position-only names are rejected by
//        plain checks. The pick names the object it sits on and the relation
//        is to that object, not a palette or texture echo.
//   NB2  The viewer stacks smaller boxes on top; the anchor is protected by the
//        overlap rule, not by z_index.
//   NB3  Archive-only history keeps a shown source from ever anchoring (end to
//        end), and the 45% max-side rule holds for long thin marks.
//   NB4  At most two supporting X posts per edition.
//   NB5  Minimum marks are at least 44 CSS px on 360-wide phones.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { assembleEdition } from '../../press/lib/assemble.mjs'
import { CANDIDATES_KEY, LEDGER_KEY } from '../../press/lib/pick.mjs'
import { supportingRequest } from '../../press/lib/prompts.mjs'
import { build } from '../../press/lib/run.mjs'
import { acceptBrief, acceptMap } from '../../press/lib/steps.mjs'
import { LocalStore } from '../../press/lib/store.mjs'
import {
  ANCHOR_OVERLAP_TOLERANCE, MAX_MARK_AREA, MAX_MARK_SIDE, MAX_X_PICKS, MIN_TAP_PX, PHONE_VIEWPORT_WIDTHS,
  acceptPlacement, genericMark, minMarkFractions, toPlate,
} from '../../press/lib/supporting.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtureDir = fileURLToPath(new URL('../../press/fixtures/2026-11-10-alliharvard/', import.meta.url))
const readFixture = async (name) => JSON.parse(await fs.readFile(path.join(fixtureDir, name), 'utf8'))
const readJson = async (name) => JSON.parse(await fs.readFile(path.join(here, 'fixtures', name), 'utf8'))
const picture = (width, height, color) => sharp({ create: { width, height, channels: 3, background: color } })
const plateSize = { width: 1536, height: 1024 }

// --- NB1 ---------------------------------------------------------------------

describe('NB1: a supporting mark names a concrete object', () => {
  it('rejects every one of the re-review\'s 57 background / texture / region names', async () => {
    const { marks } = await readJson('generic-mark-adversarial.json')
    expect(marks).toHaveLength(57)
    const leaks = marks.filter((mark) => !genericMark(mark))
    expect(leaks).toEqual([])
  })

  it('keeps false rejects of the 1813 real archive mark labels at or under 3%', async () => {
    const { labels } = await readJson('archive-mark-labels.json')
    expect(labels).toHaveLength(1813)
    const rejected = labels.filter((label) => genericMark(label))
    // "Edge Detail" is a stock placeholder the old pipeline used 26 times; it
    // names only a position, so the position-only rule rejects it on purpose.
    // It is counted apart; everything else counts as a false reject.
    const placeholder = rejected.filter((label) => label === 'Edge Detail')
    expect(placeholder).toHaveLength(26)
    expect((rejected.length - placeholder.length) / labels.length).toBeLessThanOrEqual(0.03)
    expect(rejected.length / labels.length).toBeLessThanOrEqual(0.045)
  })

  it('rejects marks that name only a position, without an object', () => {
    for (const text of ['far end segment', 'upper left area', 'far end segment beyond the second collar', 'lower right corner', 'left edge of the image', 'top third', 'middle part', 'the near side', 'empty corner', 'strip along the bottom']) {
      expect(genericMark(text), text).toBe(true)
    }
  })

  it('rejects marks headed by background, surface, material, texture or lighting words', () => {
    for (const text of ['the sky', 'blank wall', 'tiled floor', 'coral woven cloth', 'oak tabletop', 'wet sand', 'soft bokeh', 'window glare', 'warm highlights', 'pink tint', 'grain of the wood', 'the rest of the scene', 'red lacquer', 'polished brass', 'golden lighting', 'sunbeam glow']) {
      expect(genericMark(text), text).toBe(true)
    }
  })

  it('accepts concrete objects, including a part of a named object', () => {
    for (const text of ['brass doorknob on the green door', 'end face of the middle log', 'torn left edge of the red poster', 'chipped enamel rim of the blue bowl', 'second dark collar of the log', 'clock face', 'red poster on the left wall', 'floor lamp', 'wall clock', 'tree on the horizon', 'grain silo', 'light bulb', 'the moon', 'printed map book on the desk', 'row of pewter beads', 'bronze nailhead stud ring on the log face', 'stitched lavender flower cluster', 'Grainy black bowl holding turquoise light']) {
      expect(genericMark(text), text).toBe(false)
    }
  })

  const candidates = [{ id: 's1', key: 'k1', channel: 'youtube-like' }, { id: 's2', key: 'k2', channel: 'youtube-like' }]
  const anchorBounds = { x: 0.05, y: 0.1, w: 0.3, h: 0.4 }
  const bounds = { x: 0.6, y: 0.55, w: 0.2, h: 0.25 }
  // Kinship: every pick says what the source image shows and the kind of visual link.
  const accept = (entry) => acceptPlacement({ picks: [{ candidate_id: 's1', label: 'Bell', artifact_type: 'object', bounds, source_shows: 'a polished brass hand bell standing on a wooden table', visual_link: 'silhouette', ...entry }] }, { candidates, anchorBounds, plate: plateSize })

  it('takes the object the window sits on and a relation to that object', () => {
    const { picks, rejected } = accept({ object: 'brass bell', mark: 'brass bell on the piano lid', relation: 'The brass bell has the same flared, domed silhouette as the hand bell in the video.' })
    expect(rejected).toEqual([])
    expect(picks[0]).toMatchObject({ object: 'brass bell', mark: 'brass bell on the piano lid' })
    expect(picks[0].reason).toMatch(/domed silhouette/)
  })

  it('rejects a generic object, a mark that is not on the object, and a relation not about the object', () => {
    expect(accept({ object: 'the wall', mark: 'the wall', relation: 'The wall is where the poster in the video hangs.' }).rejected).toEqual([{ candidate_id: 's1', check: 'generic-mark' }])
    expect(accept({ object: 'brass bell', mark: 'green door handle', relation: 'The brass bell rings like the doorbell in the video.' }).rejected).toEqual([{ candidate_id: 's1', check: 'mark-not-on-object' }])
    expect(accept({ object: 'brass bell', mark: 'brass bell on the piano lid', relation: 'The video is about a long walk through the city at night.' }).rejected).toEqual([{ candidate_id: 's1', check: 'relation-not-about-object' }])
  })

  it('demo3 live answers: coordinated parts of a named figure, and a mark naming the object\'s owner, are on the object', () => {
    // 2026-12-22 s3 and 2026-12-23 s2 were dropped by the first version of these checks.
    expect(genericMark('upturned profile and draped pink gown of the woman in pink gown')).toBe(false)
    expect(genericMark('far end segment and side')).toBe(true)
    expect(accept({ object: 'woman in pink gown', mark: 'upturned profile and draped pink gown of the woman in pink gown', relation: 'The woman in the pink gown is a costumed figure gazing upward, the same staged pose Cindy Sherman takes in Untitled #92.' }).rejected).toEqual([])
    expect(accept({ object: 'bald man\'s serene head', mark: 'closed-eyed smiling face of the bald strolling man', relation: 'The bald man\'s closed-eyed head tilts back in the same calm upturned pose as the figure on the cover.' }).rejected).toEqual([])
  })

  it('rejects a relation that is only a palette or texture echo', () => {
    for (const relation of ['The warm orange tones of the log echo the colours of the image.', 'The log shares the same pixel texture and palette.', 'Its mottled green pattern matches the log.']) {
      expect(accept({ object: 'middle log', mark: 'end face of the middle log', relation }).rejected, relation).toEqual([{ candidate_id: 's1', check: 'relation-surface-echo-only' }])
    }
    expect(accept({ object: 'middle log', mark: 'end face of the middle log', relation: 'The post shows a felled log split open with the same pale concentric rings as this log.' }).picks).toHaveLength(1)
  })

  it('the prompt asks for the object the window sits on and a relation to that object', () => {
    const { user } = supportingRequest({ brief: { edition_title: 'T', scene_prompt: 'x' }, map: { object: { label: 'a', bounds: anchorBounds } }, candidates: [], minimum: minMarkFractions(plateSize), scale: 1.24 })
    const parsed = JSON.parse(user)
    const rules = parsed.rules.join(' ')
    expect(parsed.output_shape.picks[0]).toHaveProperty('object')
    expect(parsed.output_shape.picks[0]).toHaveProperty('relation')
    expect(rules).toMatch(/object/)
    expect(rules).toMatch(/relation/)
    expect(rules).toMatch(/palette|colour|color/)
    expect(rules).toMatch(/at most 2/i)
  })
})

// --- NB2 ---------------------------------------------------------------------

describe('NB2: the anchor keeps its taps because supporting marks barely touch it', () => {
  it('the viewer stacks smaller boxes on top, so the overlap rule (not z_index) protects the anchor', async () => {
    const brief = acceptBrief(await readFixture('brief.json'))
    const map = acceptMap(await readFixture('map.json'))
    const plate = { png: await picture(1536, 1024, '#e8623a').png().toBuffer(), width: 1536, height: 1024, prompt: 'p' }
    const jpeg = await picture(480, 360, '#224466').jpeg().toBuffer()
    const source = { key: 'tweet:1', url: 'https://x.com/a/status/1', title: 't', text: '', image: { url: 'https://pbs.twimg.com/media/A.jpg', width: 480, height: 360, jpeg } }
    const supporting = [{
      candidate: { id: 's1', key: 'tweet:5', family: ['tweet:5'], channel: 'x-bookmark', title: 'T', text: '', url: 'https://x.com/a/status/5', media: { kind: 'image', url: 'https://x.com/a/status/5' }, image: { url: 'https://pbs.twimg.com/media/B.jpg', width: 480, height: 360, jpeg } },
      label: 'Bell', artifact_type: 'object', reason: 'r', mark: 'brass bell', object: 'brass bell', bounds: { x: 0.7, y: 0.1, w: 0.15, h: 0.2 }, polygon: [[0.7, 0.1], [0.85, 0.1], [0.85, 0.3], [0.7, 0.3]],
    }]
    const edition = await assembleEdition({ date: '2026-12-21', goLiveAt: '2026-12-21T09:00:00.000Z', source, brief, plate, map, existingIds: new Set(), builtAt: 'b', supporting })
    const artifacts = JSON.parse(edition.files.get(`editions/${edition.editionId}/artifact-map.json`).toString('utf8')).artifacts
    // src/App.tsx: zIndex = 1 + number of artifacts with a larger box (z_index only breaks ties).
    const stack = (artifact) => 1 + artifacts.filter((other) => {
      const area = other.bounds.w * other.bounds.h
      const own = artifact.bounds.w * artifact.bounds.h
      return area > own || (area === own && other.z_index < artifact.z_index)
    }).length
    const anchor = artifacts.find((artifact) => artifact.kind === 'hero')
    const module = artifacts.find((artifact) => artifact.kind === 'module')
    expect(stack(module)).toBeGreaterThan(stack(anchor))
    // So the guarantee is the placement rule: at most a sliver of overlap.
    expect(ANCHOR_OVERLAP_TOLERANCE).toBeLessThanOrEqual(0.02)
    const source_ = await fs.readFile(path.join(here, '../../press/lib/assemble.mjs'), 'utf8')
    expect(source_).not.toMatch(/anchor's mark always wins/)
  })
})

// --- NB3 ---------------------------------------------------------------------

describe('NB3: archive-only history and the max-side rule', () => {
  it('rejects a long thin mark under the area cap (max side 45%)', () => {
    const candidates = [{ id: 's1', key: 'k1', channel: 'youtube-like' }]
    const entry = (bounds) => ({ candidate_id: 's1', label: 'Rail', artifact_type: 'object', object: 'brass rail', mark: 'brass rail of the balcony', relation: 'The video shows brass balcony rails with the same curved, polished bars as this brass rail.', source_shows: 'a curved brass balcony rail on a stone building', visual_link: 'form', bounds })
    const run = (bounds) => acceptPlacement({ picks: [entry(bounds)] }, { candidates, anchorBounds: { x: 0, y: 0, w: 0.1, h: 0.1 }, plate: plateSize })
    expect(MAX_MARK_SIDE).toBe(0.45)
    for (const bounds of [{ x: 0.3, y: 0.5, w: 0.6, h: 0.2 }, { x: 0.3, y: 0.5, w: 0.46, h: 0.2 }, { x: 0.6, y: 0.2, w: 0.13, h: 0.6 }]) {
      expect(bounds.w * bounds.h).toBeLessThan(MAX_MARK_AREA)
      expect(run(bounds).rejected, JSON.stringify(bounds)).toEqual([{ candidate_id: 's1', check: 'too-large' }])
    }
    expect(run({ x: 0.3, y: 0.5, w: 0.45, h: 0.2 }).picks).toHaveLength(1)
  })

  it('end to end: a source shown only in a published edition (no ledger record) never becomes the anchor with the flag on', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'press-archive-only-'))
    const store = new LocalStore(root)
    const brief = await readFixture('brief.json')
    const map = await readFixture('map.json')
    const png = await picture(1536, 1024, '#e8623a').png().toBuffer()
    const jpeg = await picture(800, 600, '#3355aa').jpeg().toBuffer()
    // An old published edition showed status 900 as a supporting window under another spelling.
    await store.putJson('editions/index.json', { current_edition_id: '2026-10-01-old-v1', editions: [{ edition_id: '2026-10-01-old-v1', date: '2026-10-01', slug: 'old-v1', title: 'Old', path: '/editions/2026-10-01-old-v1', scene_family: 'raster-bloom-scale-break', motif_tags: ['counted-light'], preview_asset_path: '/editions/2026-10-01-old-v1/assets/preview.png', is_live: true }] })
    await store.putJson('editions/2026-10-01-old-v1/source-bindings.json', { bindings: [{ source_url: 'https://x.com/z/status/1' }, { source_url: 'https://mobile.twitter.com/other/status/900?s=20' }] })
    await store.putJson(CANDIDATES_KEY, { candidates: [
      { url: 'https://x.com/u/status/900', handle: '@u', title: 'p900', text: 'post 900', media_urls: ['https://pbs.twimg.com/media/A.jpg'], note_date: '2026-12-18' },
      { url: 'https://x.com/u/status/901', handle: '@u', title: 'p901', text: 'post 901', media_urls: ['https://pbs.twimg.com/media/B.jpg'], note_date: '2026-12-10' },
    ] })
    await store.putJson(LEDGER_KEY, { version: 1, used: {}, skipped: {} })
    const loadSource = async (candidate) => ({ key: candidate.key, url: candidate.url, handle: '@u', author: 'u', text: candidate.text, title: `@u: ${candidate.text}`, note_date: candidate.note_date, image: { url: candidate.media_urls[0], width: 800, height: 600, jpeg } })
    const models = { async chatJson({ step, accept }) { return step === 'brief' ? accept(brief) : step === 'map' ? accept(map) : accept({ picks: [] }) }, async generateImage({ accept }) { return accept(png) } }
    const result = await build({ store, models, now: new Date('2026-12-20T08:00:00Z'), date: '2026-12-21', supportingWindows: true, deps: { loadSource, verifySupporting: async () => { throw new Error('none') } }, log: () => {} })
    expect(result.sourceUrl).toBe('https://x.com/u/status/901')
  })
})

// --- NB4 ---------------------------------------------------------------------

describe('NB4: at most two supporting X posts per edition', () => {
  const spots = [[0.56, 0.0], [0.76, 0.0], [0.56, 0.3], [0.76, 0.3], [0.56, 0.6], [0.76, 0.6]]
  const pickAt = (id, index) => ({ candidate_id: id, label: `Bell ${id}`, artifact_type: 'object', object: 'brass bell', mark: 'brass bell on the shelf', relation: 'The post photographs a brass bell with the same flared domed silhouette as this brass bell.', source_shows: 'a polished brass hand bell standing on a wooden table', visual_link: 'silhouette', bounds: { x: spots[index][0], y: spots[index][1], w: 0.18, h: 0.19 } })
  const anchorBounds = { x: 0.029, y: 0.138, w: 0.511, h: 0.742 }

  it('drops a third X pick with its own check but keeps other platforms up to five', () => {
    expect(MAX_X_PICKS).toBe(2)
    const candidates = [
      { id: 's1', key: 'tweet:1', channel: 'x-bookmark' }, { id: 's2', key: 'tweet:2', channel: 'x-bookmark' }, { id: 's3', key: 'tweet:3', channel: 'x-bookmark' },
      { id: 's4', key: 'yt:4', channel: 'youtube-like' }, { id: 's5', key: 'nts:5', channel: 'nts-like' }, { id: 's6', key: 'm:6', channel: 'manual-curation' },
    ]
    const { picks, rejected } = acceptPlacement({ picks: candidates.map((candidate, index) => pickAt(candidate.id, index)) }, { candidates, anchorBounds, plate: plateSize })
    expect(picks.map((pick) => pick.candidate.id)).toEqual(['s1', 's2', 's4', 's5', 's6'])
    expect(rejected).toEqual([{ candidate_id: 's3', check: 'more-than-max-x' }])
  })

  it('the overall cap of five still applies', () => {
    const candidates = Array.from({ length: 6 }, (_, index) => ({ id: `s${index + 1}`, key: `yt:${index}`, channel: 'youtube-like' }))
    const { picks } = acceptPlacement({ picks: candidates.map((candidate, index) => pickAt(candidate.id, index)) }, { candidates, anchorBounds, plate: plateSize })
    expect(picks).toHaveLength(5)
  })
})

// --- NB5 ---------------------------------------------------------------------

describe('NB5: minimum marks fit a 360-wide phone', () => {
  // Width/height of a polygon along the horizontal/vertical line through its box centre.
  const span = (polygon, axis, at) => {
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

  it('a contour that pinches the tap span below 44 px at 360 falls back to the box (demo3 2026-12-22 woman in pink gown)', () => {
    const scale = 1.24
    // The live answer, in sheet coordinates, as recorded.
    const raw = { candidate_id: 's1', object: 'woman in pink gown', mark: 'upturned profile and draped pink gown of the woman in pink gown', relation: 'The woman in the pink gown is a costumed figure gazing upward, the same staged pose Cindy Sherman takes in Untitled #92.', source_shows: 'a staged photograph of a woman lying on a floor gazing upward', visual_link: 'pose', label: 'Woman in pink gown', artifact_type: 'figure',
      bounds: { x: 0.364, y: 0.472, w: 0.132, h: 0.328 }, polygon: [[0.41, 0.475], [0.43, 0.5], [0.47, 0.53], [0.494, 0.52], [0.49, 0.6], [0.47, 0.8], [0.37, 0.8], [0.395, 0.65], [0.4, 0.52]] }
    const plate = { width: 1536, height: 1024 }
    const { picks } = acceptPlacement(toPlate({ picks: [raw] }, scale), { candidates: [{ id: 's1', key: 'k', channel: 'manual-curation' }], anchorBounds: { x: 0.498, y: 0.221, w: 0.088, h: 0.416 }, plate })
    expect(picks).toHaveLength(1)
    const { bounds, polygon } = picks[0]
    const width = 360
    const heightPx = width * (plate.height / plate.width)
    expect(span(polygon, 'x', bounds.y + bounds.h / 2) * width).toBeGreaterThanOrEqual(MIN_TAP_PX)
    expect(span(polygon, 'y', bounds.x + bounds.w / 2) * heightPx).toBeGreaterThanOrEqual(MIN_TAP_PX)
  })

  it('includes 360 in the phone widths and a minimum mark renders at least 44 CSS px there', () => {
    expect(PHONE_VIEWPORT_WIDTHS).toContain(360)
    for (const plate of [plateSize, { width: 1536, height: 864 }, { width: 1024, height: 1024 }]) {
      const minimum = minMarkFractions(plate)
      const width = 360
      expect(minimum.w * width).toBeGreaterThanOrEqual(MIN_TAP_PX)
      expect(minimum.h * width * (plate.height / plate.width)).toBeGreaterThanOrEqual(MIN_TAP_PX)
    }
  })
})
