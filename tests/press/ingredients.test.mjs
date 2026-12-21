// Plate ingredients (PRESS_PLATE_INGREDIENTS=1; off by default).
//   Before the brief, 0-3 other recent saves are chosen by one bounded vision
//   call that sees the anchor image plus a grid of candidate images (no titles
//   or post text). Each names a concrete visual element to borrow and the
//   compact object it becomes. The brief and image prompt plant each as a
//   distinct object; the map locates the anchor AND each planted object; an
//   ingredient whose mark is missing or fails the mark checks is dropped. Found
//   ingredients ship as supporting windows on their own marks. Any failure
//   leaves today's anchor-only edition.

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { PARKED_KEY } from '../../shared/edition-index.js'
import { createModels } from '../../press/lib/models.mjs'
import { CANDIDATES_KEY, LEDGER_KEY, loadSource, orderCandidates } from '../../press/lib/pick.mjs'
import { briefRequest, imagePrompt, ingredientsRequest, mapRequest } from '../../press/lib/prompts.mjs'
import { build, builtMessage } from '../../press/lib/run.mjs'
import { acceptBrief, acceptMap, composeBrief, mapPlate } from '../../press/lib/steps.mjs'
import { LocalStore } from '../../press/lib/store.mjs'
import { SUPPORTING_KEY, minMarkFractions } from '../../press/lib/supporting.mjs'
import {
  INGREDIENT_NOTES, MAX_INGREDIENTS, acceptIngredients, acceptPlantedMarks, chooseIngredients, ingredientSheet,
  ingredientsEnabled, shortlistIngredients,
} from '../../press/lib/ingredients.mjs'

const fixtureDir = fileURLToPath(new URL('../../press/fixtures/2026-11-10-alliharvard/', import.meta.url))
const readFixture = async (name) => JSON.parse(await fs.readFile(path.join(fixtureDir, name), 'utf8'))
const picture = (width, height, color) => sharp({ create: { width, height, channels: 3, background: color } })
const jpeg = (width, height, color) => picture(width, height, color).jpeg().toBuffer()
const plate = { width: 1536, height: 1024 }
const anchorBounds = { x: 0.029, y: 0.138, w: 0.3, h: 0.4 }

const offered = [
  { id: 'i1', key: 'youtube.com/watch/v1', channel: 'youtube-like', title: 'Copper Kettle Song', text: '' },
  { id: 'i2', key: 'tweet:9', channel: 'x-bookmark', title: '@a: striped kites over the bay', text: 'striped kites over the bay' },
  { id: 'i3', key: 'aic', channel: 'manual-curation', title: 'Blood Pool', text: '' },
  { id: 'i4', key: 'tweet:10', channel: 'x-bookmark', title: '@b: post', text: '' },
  { id: 'i5', key: 'tweet:11', channel: 'x-bookmark', title: '@c: post', text: '' },
]
// Trait-first answers (see ingredient-traits.test.mjs): the anchor's traits,
// then one trait id per ingredient.
const TRAITS = ['tight upward copper coil wrapped around a pole', 'red and white diagonal stripes on canvas awnings', 'knotted rope rigging criss-crossing the stage', 'cracked porcelain glaze on the hovering face', 'pleated paper fans folded along the rim']
  .map((trait, index) => ({ id: `t${index + 1}`, trait }))
const good = (id, extra = {}) => ({
  candidate_id: id, source_shows: 'a coiled copper wire sculpture on a white plinth', source_subject: 'copper wire sculpture', trait_id: 't1',
  shows_trait: 'copper wire wound in a tight upward coil', trait_prominence: 'dominant', object: 'coiled copper lantern', why: 'The lantern repeats the tight upward copper coil of the sculpture.', ...extra,
})
const withTraits = (ingredients) => ({ anchor_subject: 'a painted face hovering over a stage', traits: TRAITS, ingredients })

describe('ingredients: flag', () => {
  it('is on only for PRESS_PLATE_INGREDIENTS=1', () => {
    expect(ingredientsEnabled({ PRESS_PLATE_INGREDIENTS: '1' })).toBe(true)
    for (const value of [undefined, '', '0', 'true', 'yes', 'on']) expect(ingredientsEnabled({ PRESS_PLATE_INGREDIENTS: value })).toBe(false)
  })
})

describe('ingredients: shortlist by save date, platforms mixed', () => {
  it('closest saves to the anchor first, one platform at a time, at most 12', () => {
    const make = (key, channel, note_date) => ({ key, channel, note_date })
    const verified = [
      make('x-far', 'x-bookmark', '2026-08-01'), make('x-near', 'x-bookmark', '2026-12-09'), make('x-mid', 'x-bookmark', '2026-11-20'),
      make('yt-near', 'youtube-like', '2026-12-11'), make('yt-far', 'youtube-like', '2026-06-01'),
      make('nts-mid', 'nts-like', '2026-11-30'),
      make('museum', 'manual-curation', '2026-12-01'),
      ...Array.from({ length: 6 }, (_, index) => make(`x${index}`, 'x-bookmark', '2026-07-01')),
    ]
    const list = shortlistIngredients(verified, { anchorDate: '2026-12-10' })
    // demo6 pass 2: with a trait to share, 8 of 13-14 verified saves offered
    // too few true matches; the choice call now sees up to 12 (3 grid rows).
    expect(list).toHaveLength(12)
    expect(shortlistIngredients(verified, { anchorDate: '2026-12-10', limit: 8 })).toHaveLength(8)
    expect(list.slice(0, 4).map((entry) => entry.key)).toEqual(['x-near', 'yt-near', 'museum', 'nts-mid'])
    expect(list.slice(4, 6).map((entry) => entry.key)).toEqual(['x-mid', 'yt-far'])
    expect(shortlistIngredients([...verified].reverse(), { anchorDate: '2026-12-10' }).map((entry) => entry.key)).toEqual(list.map((entry) => entry.key))
  })
})

describe('ingredients: the choice call sees images only', () => {
  it('request carries ids and media kinds, never titles or post text', () => {
    const { user } = ingredientsRequest({ candidates: offered.map((candidate) => ({ ...candidate, media: { kind: 'image' } })) })
    expect(user).not.toMatch(/Copper Kettle|striped kites|Blood Pool/)
    const parsed = JSON.parse(user)
    expect(parsed.candidates.map((candidate) => candidate.id)).toEqual(['i1', 'i2', 'i3', 'i4', 'i5'])
    expect(JSON.stringify(parsed.rules)).toMatch(/0 to 3/)
    expect(JSON.stringify(parsed.rules)).toMatch(/not a copy|never a copy/i)
  })

  it('grid: the anchor image on top, the candidate images in a labelled grid under it', async () => {
    const candidates = await Promise.all(offered.slice(0, 5).map(async (candidate) => ({ ...candidate, image: { jpeg: await jpeg(480, 360, '#224466') } })))
    const sheet = await ingredientSheet(await jpeg(800, 1000, '#e8623a'), candidates)
    const meta = await sharp(sheet.png).metadata()
    expect(meta.width).toBe(1536)
    expect(meta.height).toBeGreaterThan(sheet.anchorHeight + 2 * 280 - 1)
    expect(sheet.cell.w).toBeGreaterThanOrEqual(384)
  })
})

describe('ingredients: plain checks on the chosen ingredients', () => {
  const accept = (list) => acceptIngredients(withTraits(list), { candidates: offered })

  it('keeps up to 3 well-formed ingredients; zero is a valid answer; a missing list is a failed attempt', () => {
    expect(accept([good('i1'), good('i3', { object: 'red glass bowl', trait_id: 't2', source_shows: 'a pool of deep red glass beads on a gallery floor', source_subject: 'pool of glass beads', shows_trait: 'red and white beads laid in diagonal stripes', why: 'The bowl holds the same red and white diagonal stripes as the bead pool.' })]).ingredients.map((entry) => entry.candidate.id)).toEqual(['i1', 'i3'])
    expect(accept([])).toMatchObject({ ingredients: [], rejected: [] })
    expect(() => acceptIngredients({}, { candidates: offered })).toThrow(/ingredients/)
    expect(MAX_INGREDIENTS).toBe(3)
  })

  it('drops unknown ids, repeats, a fourth pick and a third X post', () => {
    const result = accept([good('zz'), good('i2', { object: 'paper lantern' }), good('i2', { trait_id: 't2' }), good('i4', { object: 'brass bell', trait_id: 't2' }), good('i5', { object: 'clay jug', trait_id: 't3' }), good('i1', { object: 'tin whistle', trait_id: 't4' }), good('i3', { object: 'glass bowl', trait_id: 't5' })])
    expect(result.ingredients.map((entry) => entry.candidate.id)).toEqual(['i2', 'i4', 'i1'])
    expect(result.rejected).toEqual([
      { candidate_id: null, check: 'not-offered' }, { candidate_id: 'i2', check: 'same-source-twice' },
      { candidate_id: 'i5', check: 'more-than-max-x' }, { candidate_id: 'i3', check: 'more-than-max' },
    ])
  })

  it('rejects a generic object, a literal copy of the source, a title pun and a missing description', () => {
    const checks = (entry) => accept([entry]).rejected.map((item) => item.check)
    expect(checks(good('i1', { object: 'the wall' }))).toEqual(['generic-object'])
    expect(checks(good('i1', { object: 'warm texture' }))).toEqual(['generic-object'])
    expect(checks(good('i1', { object: 'framed poster of the sculpture' }))).toEqual(['literal-copy'])
    expect(checks(good('i1', { object: 'small screen showing the video' }))).toEqual(['literal-copy'])
    expect(checks(good('i1', { shows_trait: 'the whole image composition of coils' }))).toEqual(['literal-copy'])
    expect(checks(good('i1', { why: 'The kettle is the one named in the song title.' }))).toEqual(['cites-title'])
    expect(checks(good('i1', { object: 'copper kettle', why: 'The copper kettle sings like the song.' }))).toEqual(['title-pun'])
    expect(checks(good('i1', { source_shows: 'music' }))).toEqual(['no-source-description'])
    expect(checks(good('i1', { object: 'a very long and winding description of a lantern that keeps going on' }))).toEqual(['object-not-compact'])
  })
})

describe('ingredients: brief, image prompt and map plant and find each one', () => {
  const source = { url: 'https://x.com/a/status/1', author: 'a', text: 't', title: 't', image: { width: 800, height: 600 } }
  const ingredients = [
    { id: 'i1', object: 'coiled copper lantern', trait_id: 't1', trait: 'tight upward copper coil wrapped around a pole' },
    { id: 'i2', object: 'striped paper kite', trait_id: 't2', trait: 'red and white diagonal stripes on canvas awnings' },
  ]

  it('without ingredients every request is byte-identical to today', async () => {
    const brief = acceptBrief(await readFixture('brief.json'))
    expect(briefRequest({ date: '2026-12-21', source, recentEditions: [], ingredients: [] })).toEqual(briefRequest({ date: '2026-12-21', source, recentEditions: [] }))
    expect(imagePrompt({ brief: { ...brief, planted: [] }, source })).toBe(imagePrompt({ brief, source }))
    expect(mapRequest({ brief: { ...brief, planted: [] } })).toEqual(mapRequest({ brief }))
  })

  it('the brief is asked to plant each borrowed element as its own compact object, anchor leading', () => {
    const { system, user } = briefRequest({ date: '2026-12-21', source, recentEditions: [], ingredients })
    const parsed = JSON.parse(user)
    expect(parsed.ingredients).toEqual(ingredients)
    expect(JSON.stringify(parsed)).toMatch(/anchor .*leads|leads the plate/i)
    expect(parsed.required_output_shape.planted).toBeTruthy()
    expect(system).toMatch(/ingredient/i)
  })

  it('the brief answer carries one planted object per ingredient, defaulting to the chosen object', async () => {
    const raw = { ...(await readFixture('brief.json')), planted: [{ id: 'i1', object: 'copper coil lantern hanging from the branch' }, { id: 'i9', object: 'stray' }] }
    const models = { calls: [], chatJson: async ({ accept, user }) => { expect(JSON.parse(user).ingredients).toHaveLength(2); return accept(raw) } }
    const brief = await composeBrief({ models, date: '2026-12-21', source: { ...source, image: { ...source.image, jpeg: Buffer.from('x') } }, recentEditions: [], ingredients })
    expect(brief.planted).toEqual([
      { ...ingredients[0], object: 'copper coil lantern hanging from the branch' },
      ingredients[1],
    ])
  })

  it('the image prompt names each planted object as distinct from the anchor and from each other', async () => {
    const brief = { ...acceptBrief(await readFixture('brief.json')), planted: ingredients }
    const prompt = imagePrompt({ brief, source })
    expect(prompt).toMatch(/PLANTED/)
    expect(prompt).toMatch(/coiled copper lantern/)
    expect(prompt).toMatch(/striped paper kite/)
    expect(prompt).toMatch(/2 smaller/)
    expect(prompt).toMatch(/never a copy|not a copy/i)
    // demo5 12-22/12-23: planted objects came out as photographic cut-outs in their own light.
    expect(prompt).toMatch(/plate's own medium/)
    expect(prompt).toMatch(/cut-out|sticker/)
  })

  it('the brief and the choice call ask for the element re-made in the plate\'s world, not a transplanted object', () => {
    const brief = JSON.stringify(JSON.parse(briefRequest({ date: '2026-12-21', source, recentEditions: [], ingredients }).user).ingredient_rules)
    expect(brief).toMatch(/own medium/)
    expect(brief).toMatch(/cut-out|sticker/)
    const choice = JSON.stringify(JSON.parse(ingredientsRequest({ candidates: [] }).user).rules)
    expect(choice).toMatch(/re-made|remade/)
  })

  it('the map is asked for the anchor and each planted object; its raw answer is kept for the checks', async () => {
    const brief = { ...acceptBrief(await readFixture('brief.json')), planted: ingredients }
    const parsed = JSON.parse(mapRequest({ brief }).user)
    expect(parsed.planted_objects.map((entry) => entry.id)).toEqual(['i1', 'i2'])
    expect(parsed.output_shape.planted_objects).toBeTruthy()
    const raw = { ...(await readFixture('map.json')), planted_objects: [{ id: 'i1', found: true, bounds: { x: 0.6, y: 0.1, w: 0.2, h: 0.25 } }] }
    const models = { chatJson: async ({ accept }) => accept(raw) }
    const map = await mapPlate({ models, brief, plate: { png: Buffer.from('x') } })
    expect(map.object.label).toMatch(/turtle/)
    expect(map.planted_raw).toEqual(raw.planted_objects)
    const plain = await mapPlate({ models, brief: acceptBrief(await readFixture('brief.json')), plate: { png: Buffer.from('x') } })
    expect(plain).toEqual(acceptMap(raw))
  })
})

describe('ingredients: planted marks must pass the same mark checks', () => {
  const ingredient = (id, object) => ({ candidate: { id, key: `k-${id}`, channel: 'youtube-like' }, id, object, borrow: 'b', borrow_kind: 'form', source_shows: 's', why: 'w' })
  const ingredients = [ingredient('i1', 'coiled copper lantern'), ingredient('i2', 'striped paper kite'), ingredient('i3', 'red glass bowl')]
  const check = (planted) => acceptPlantedMarks(planted, { ingredients, anchorBounds, plate })

  it('keeps a found, tappable, separate mark and records why the others were dropped', () => {
    const result = check([
      { id: 'i1', found: true, label: 'Coiled copper lantern on the branch', bounds: { x: 0.6, y: 0.1, w: 0.18, h: 0.25 } },
      { id: 'i2', found: false },
      { id: 'i3', found: true, label: 'red glass bowl', bounds: { x: 0.62, y: 0.12, w: 0.18, h: 0.25 } },
    ])
    expect(result.found.map((pick) => pick.candidate.id)).toEqual(['i1'])
    expect(result.found[0]).toMatchObject({ object: 'coiled copper lantern', label: 'Coiled copper lantern on the branch', bounds: { x: 0.6, y: 0.1, w: 0.18, h: 0.25 } })
    expect(result.dropped).toEqual([{ candidate_id: 'i2', check: 'not-found' }, { candidate_id: 'i3', check: 'overlaps-supporting' }])
  })

  it('drops marks that are too small for a phone tap, too large, on the anchor or missing', () => {
    const min = minMarkFractions(plate)
    const result = check([
      { id: 'i1', found: true, bounds: { x: 0.6, y: 0.1, w: min.w * 0.45, h: 0.25 } },
      { id: 'i2', found: true, bounds: { x: 0.5, y: 0.1, w: 0.46, h: 0.2 } },
      { id: 'i3', found: true, bounds: { x: 0.05, y: 0.2, w: 0.2, h: 0.25 } },
    ])
    expect(result.found).toEqual([])
    expect(result.dropped.map((entry) => entry.check)).toEqual(['too-small-for-phone-tap', 'too-large', 'overlaps-anchor'])
    expect(check(null).dropped.map((entry) => entry.check)).toEqual(['not-found', 'not-found', 'not-found'])
  })

  it('demo5 12-21: a found flat object under the phone minimum gets a tap box padded to the minimum around it', () => {
    const min = minMarkFractions(plate)
    const candies = { id: 'i1', found: true, label: 'heap of candies', bounds: { x: 0.052, y: 0.767, w: 0.212, h: 0.146 }, polygon: [[0.055, 0.895], [0.12, 0.8], [0.19, 0.767], [0.264, 0.87], [0.14, 0.913]] }
    const [pick] = check([candies]).found
    expect(pick.bounds.h).toBeGreaterThanOrEqual(min.h)
    expect(pick.bounds.y).toBeLessThanOrEqual(0.767)
    expect(pick.bounds.y + pick.bounds.h).toBeGreaterThanOrEqual(0.913)
    expect(pick.bounds.x).toBe(0.052)
    expect(pick.polygon).toHaveLength(4)
    // Padding never pushes a mark off the plate.
    const low = check([{ ...candies, bounds: { x: 0.6, y: 0.9, w: 0.2, h: 0.1 } }]).found[0]
    expect(low.bounds.y + low.bounds.h).toBeLessThanOrEqual(1)
    expect(low.bounds.h).toBeGreaterThanOrEqual(min.h)
  })

  it('demo5 12-21: padding grows away from the anchor instead of cutting through the object', () => {
    const anchor = { x: 0.176, y: 0, w: 0.573, h: 0.771 }
    const candies = { id: 'i1', found: true, label: 'heap of candies', bounds: { x: 0.052, y: 0.767, w: 0.212, h: 0.146 } }
    const [pick] = acceptPlantedMarks([candies], { ingredients, anchorBounds: anchor, plate }).found
    expect(pick.bounds).toMatchObject({ x: 0.052, y: 0.767, w: 0.212 })
    expect(pick.bounds.h).toBeGreaterThanOrEqual(minMarkFractions(plate).h)
  })

  it('demo5 12-21: a mark whose box clips a corner of a loose anchor box is trimmed clear of it; a mostly covered one is dropped', () => {
    const anchor = { x: 0.176, y: 0, w: 0.573, h: 0.771 }
    const mask = { id: 'i1', found: true, label: 'carved wooden mask', bounds: { x: 0.693, y: 0.737, w: 0.202, h: 0.24 } }
    const [pick] = acceptPlantedMarks([mask], { ingredients, anchorBounds: anchor, plate }).found
    expect(pick.bounds.y).toBeCloseTo(0.771, 3)
    expect(pick.bounds.x).toBe(0.693)
    expect(pick.bounds.h).toBeGreaterThanOrEqual(minMarkFractions(plate).h)
    const inside = { id: 'i1', found: true, label: 'carved wooden mask', bounds: { x: 0.6, y: 0.5, w: 0.2, h: 0.3 } }
    expect(acceptPlantedMarks([inside], { ingredients, anchorBounds: anchor, plate }).dropped[0]).toEqual({ candidate_id: 'i1', check: 'overlaps-anchor' })
  })

  it('review NB2: a box reported off the plate is dropped, never moved onto it', () => {
    const min = minMarkFractions(plate)
    for (const bounds of [
      { x: 0.6, y: 1.015, w: 0.2, h: min.h * 0.7 },
      { x: 1.02, y: 0.4, w: min.w * 0.7, h: 0.2 },
      { x: -0.3, y: 0.4, w: 0.2, h: 0.2 },
      { x: 0.6, y: 0.95, w: 0.2, h: min.h * 0.7 },
    ]) {
      const result = check([{ id: 'i1', found: true, label: 'coiled copper lantern', bounds }])
      expect(result.found).toEqual([])
      expect(result.dropped[0]).toEqual({ candidate_id: 'i1', check: 'out-of-range' })
    }
  })

  it('a generic map label falls back to the planted object name', () => {
    const result = check([{ id: 'i1', found: true, label: 'upper left area', bounds: { x: 0.6, y: 0.1, w: 0.18, h: 0.25 } }])
    expect(result.found[0].label).toBe('coiled copper lantern')
  })
})

describe('ingredients: the whole build', () => {
  const seedIndex = {
    schema_version: 1, current_edition_id: '2026-11-10-old-v1',
    editions: [{ edition_id: '2026-11-10-old-v1', date: '2026-11-10', slug: 'old-v1', title: 'Old', path: '/editions/2026-11-10-old-v1', scene_family: 'old', motif_tags: [], preview_asset_path: '/editions/2026-11-10-old-v1/assets/preview.png', is_live: true }],
  }
  const x = (id, extra = {}) => ({ url: `https://x.com/a/status/${id}`, handle: '@a', title: `post ${id}`, text: '', media_urls: [`https://pbs.twimg.com/media/M${id}.jpg`], note_date: '2026-10-01', ...extra })
  const yt = (id, extra = {}) => ({ channel: 'youtube-like', url: `https://www.youtube.com/watch?v=${id}`, fallback_urls: [], title: `video ${id}`, text: '', note_date: '2026-10-20', ...extra })
  const fakeSource = async (candidate) => loadSource(candidate, { fetchImage: async () => picture(380, 310, '#f26b3a').jpeg().toBuffer() })
  const fakeVerify = async (candidate) => ({ ...candidate, media: { kind: candidate.channel === 'youtube-like' ? 'youtube' : 'image', url: candidate.url }, image: { url: 'https://i.ytimg.com/vi/x/hqdefault.jpg', width: 480, height: 360, jpeg: await jpeg(480, 360, '#224466') } })
  const choice = withTraits([good('i1'), good('i2', { object: 'striped paper kite', trait_id: 't2', source_shows: 'a red and white striped awning over a shop window', source_subject: 'shop awning', shows_trait: 'red and white diagonal stripes on the awning canvas', why: 'The kite carries the same red and white diagonal stripes as the awning.' })])
  const mapWith = async (planted) => ({ ...(await readFixture('map.json')), planted_objects: planted })

  async function workspace({ ingredients = choice, map = null, supporting = null } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'press-ingredients-'))
    const replay = path.join(root, 'replay')
    await fs.mkdir(replay)
    await fs.copyFile(path.join(fixtureDir, 'brief.json'), path.join(replay, 'brief.json'))
    await fs.writeFile(path.join(replay, 'map.json'), JSON.stringify(map || await mapWith([
      { id: 'i1', found: true, label: 'Coiled copper lantern', bounds: { x: 0.6, y: 0.1, w: 0.18, h: 0.25 } },
      { id: 'i2', found: true, label: 'Striped paper kite', bounds: { x: 0.6, y: 0.6, w: 0.2, h: 0.25 } },
    ])))
    await fs.writeFile(path.join(replay, 'plate.png'), await picture(1536, 1024, '#e8623a').png().toBuffer())
    if (ingredients) await fs.writeFile(path.join(replay, 'ingredients.json'), JSON.stringify(ingredients))
    if (supporting) await fs.writeFile(path.join(replay, 'supporting.json'), JSON.stringify(supporting))
    const store = new LocalStore(path.join(root, 'bucket'))
    const fixture = await readFixture('candidates.json')
    await store.putJson(CANDIDATES_KEY, { candidates: [...fixture.candidates, x(555), ...Array.from({ length: 8 }, (_, index) => x(600 + index)), x(700, { note_date: '2026-10-21' })] })
    await store.putJson(SUPPORTING_KEY, { candidates: [yt('vid1')] })
    return { root, replay, store, models: () => createModels({ env: { PRESS_REPLAY_DIR: replay } }) }
  }
  const run = (store, models, extra = {}) => build({ store, models, now: new Date('2026-11-10T22:00:00Z'), seedIndex, date: '2026-11-11', deps: { loadSource: fakeSource, verifySupporting: fakeVerify }, log: () => {}, ...extra })

  it('flag off: no ingredient work at all, the same edition as today', async () => {
    const off = await workspace()
    let verified = 0
    const result = await run(off.store, off.models(), { deps: { loadSource: fakeSource, verifySupporting: async (c) => { verified += 1; return fakeVerify(c) } } })
    expect(verified).toBe(0)
    expect(result.calls.map((call) => call.step)).toEqual(['brief', 'plate', 'map'])
    expect(result.supporting).toBeUndefined()
    expect((await off.store.getJson(`editions/${result.editionId}/source-bindings.json`)).bindings).toHaveLength(1)
    const press = await off.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run).toBeUndefined()
    expect(Object.keys(await off.store.getJson(LEDGER_KEY))).toEqual(['version', 'used', 'skipped'])
  })

  it('flag on: chooses before the brief, plants, finds and ships each ingredient on its own mark', async () => {
    const on = await workspace()
    const result = await run(on.store, on.models(), { plateIngredients: true })
    expect(result.calls.map((call) => call.step)).toEqual(['ingredients', 'brief', 'plate', 'map'])
    expect(result.smoke).toMatchObject({ artifacts: 3, bindings: 3 })
    expect(result.supporting).toHaveLength(2)
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.image_prompt).toMatch(/PLANTED/)
    expect(press.image_prompt).toMatch(/striped paper kite/)
    expect(press.ingredients_run.status).toBe('found')
    expect(press.ingredients_run.planted.map((entry) => [entry.candidate_id, entry.object, entry.found])).toEqual([['i1', 'coiled copper lantern', true], ['i2', 'striped paper kite', true]])
    expect(press.ingredients_run.planted[0]).toMatchObject({ trait_id: 't1', trait: 'tight upward copper coil wrapped around a pole', shows_trait: 'copper wire wound in a tight upward coil', url: expect.stringMatching(/^https:/) })
    expect(press.supporting.map((entry) => entry.ingredient)).toEqual([true, true])
    expect(press.supporting_run).toBeUndefined()
    const ledger = await on.store.getJson(LEDGER_KEY)
    expect(Object.keys(ledger.supporting)).toHaveLength(2)
    for (const records of Object.values(ledger.supporting)) expect(records).toEqual([{ edition_id: result.editionId, date: '2026-11-11' }])
    expect(builtMessage(result)).toMatch(/^Supporting: https:\/\/\S+ · https:\/\/\S+$/m)
    // A source shown as an ingredient can never anchor later.
    const shownX = Object.keys(ledger.supporting).find((key) => key.startsWith('tweet:'))
    if (shownX) expect(orderCandidates([{ url: `https://x.com/a/status/${shownX.slice(6)}`, media_urls: ['m'] }], ledger)).toHaveLength(0)
  })

  it('flag on: an ingredient whose mark is not found is dropped; the edition ships with the rest', async () => {
    const on = await workspace({ map: await mapWith([{ id: 'i1', found: true, label: 'Coiled copper lantern', bounds: { x: 0.6, y: 0.1, w: 0.18, h: 0.25 } }, { id: 'i2', found: false }]) })
    const result = await run(on.store, on.models(), { plateIngredients: true })
    expect(result.smoke).toMatchObject({ artifacts: 2, bindings: 2 })
    expect(result.supporting).toHaveLength(1)
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.planted.map((entry) => [entry.candidate_id, entry.found, entry.check || null])).toEqual([['i1', true, null], ['i2', false, 'not-found']])
    expect(press.ingredients_run.notes.join(' ')).toMatch(/could not be found/)
    expect(Object.keys((await on.store.getJson(LEDGER_KEY)).supporting)).toHaveLength(1)
  })

  it('flag on: zero ingredients chosen gives exactly the anchor-only brief and edition', async () => {
    const on = await workspace({ ingredients: { ingredients: [] } })
    const models = on.models()
    const seen = []
    const chatJson = models.chatJson.bind(models)
    models.chatJson = async (args) => { seen.push([args.step, args.user]); return chatJson(args) }
    const result = await run(on.store, models, { plateIngredients: true })
    expect(result.smoke).toMatchObject({ artifacts: 1, bindings: 1 })
    expect(result.supporting).toEqual([])
    const off = await workspace()
    const plainModels = off.models()
    const plainSeen = []
    const plainChat = plainModels.chatJson.bind(plainModels)
    plainModels.chatJson = async (args) => { plainSeen.push([args.step, args.user]); return plainChat(args) }
    await run(off.store, plainModels)
    expect(seen.find(([step]) => step === 'brief')[1]).toBe(plainSeen.find(([step]) => step === 'brief')[1])
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run).toMatchObject({ status: 'none', notes: [INGREDIENT_NOTES.noneChosen] })
    expect(press.image_prompt).not.toMatch(/PLANTED/)
    expect(builtMessage(result)).not.toMatch(/Supporting/)
  })

  it('flag on: a failed ingredients call never blocks; the anchor-only edition ships with a note', async () => {
    const on = await workspace({ ingredients: null })
    const result = await run(on.store, on.models(), { plateIngredients: true })
    expect(result.status).toBe('built')
    expect(result.smoke).toMatchObject({ artifacts: 1, bindings: 1 })
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.notes).toEqual([INGREDIENT_NOTES.callFailed])
    expect(await on.store.getJson(PARKED_KEY)).toBeTruthy()
  })

  it('flag on: a crash in the ingredient lane never blocks the edition', async () => {
    const on = await workspace()
    await on.store.put(SUPPORTING_KEY, Buffer.from('{not json'))
    const result = await run(on.store, on.models(), { plateIngredients: true, deps: { loadSource: fakeSource, verifySupporting: async () => { throw new Error('boom') } } })
    expect(result.status).toBe('built')
    expect(result.smoke).toMatchObject({ artifacts: 1 })
    expect((await on.store.getJson(`editions/${result.editionId}/press.json`)).ingredients_run.notes.join(' ')).toMatch(/Plate ingredients/)
  })

  it('flag on: a brief that fails with ingredients is retried once without them', async () => {
    const on = await workspace()
    const models = on.models()
    const chatJson = models.chatJson.bind(models)
    let briefs = 0
    models.chatJson = async (args) => {
      if (args.step === 'brief') {
        briefs += 1
        if (JSON.parse(args.user).ingredients) throw new Error('brief failed twice through Hermes')
      }
      return chatJson(args)
    }
    const result = await run(on.store, models, { plateIngredients: true })
    expect(briefs).toBe(2)
    expect(result.smoke).toMatchObject({ artifacts: 1, bindings: 1 })
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.notes).toContain(INGREDIENT_NOTES.briefFallback)
    expect(press.image_prompt).not.toMatch(/PLANTED/)
  })

  it('flag on: a plate that fails with planted objects is retried once anchor-only', async () => {
    const on = await workspace()
    const models = on.models()
    const generate = models.generateImage.bind(models)
    const prompts = []
    models.generateImage = async (args) => {
      prompts.push(args.prompt)
      if (/PLANTED/.test(args.prompt)) throw new Error('plate failed twice through Hermes')
      return generate(args)
    }
    const result = await run(on.store, models, { plateIngredients: true })
    expect(prompts).toHaveLength(2)
    expect(result.smoke).toMatchObject({ artifacts: 1, bindings: 1 })
    expect((await on.store.getJson(`editions/${result.editionId}/press.json`)).ingredients_run.notes).toContain(INGREDIENT_NOTES.plateFallback)
  })

  // Review B1: a safety refusal caused by a planted object. The fallback must
  // re-make the brief without ingredients, or its scene_prompt still names the
  // object and the "anchor-only" plate is refused too.
  it('flag on: a plate refused for a planted object\'s own words ships anchor-only from a fresh brief', async () => {
    const fixtureBrief = await readFixture('brief.json')
    const fixtureMap = await readFixture('map.json')
    const plateBytes = await picture(1536, 1024, '#e8623a').png().toBuffer()
    const briefUsers = []
    const imagePrompts = []
    const hermes = {
      chat: async ({ system, user }) => {
        const parsed = JSON.parse(user)
        if (system.startsWith('You choose ingredients')) return JSON.stringify(choice)
        if (system.startsWith('You compose daily scene briefs')) {
          briefUsers.push(user)
          const planted = (parsed.ingredients || []).map(({ id, object }) => ({ id, object }))
          // A live brief names every planted object in its scene_prompt.
          const scene = planted.length ? `${fixtureBrief.scene_prompt} ${planted.map((entry) => `A ${entry.object} rests nearby.`).join(' ')}` : fixtureBrief.scene_prompt
          return JSON.stringify({ ...fixtureBrief, scene_prompt: scene, ...(planted.length ? { planted } : {}) })
        }
        return JSON.stringify({ ...fixtureMap, ...(parsed.planted_objects ? { planted_objects: [] } : {}) })
      },
      image: async ({ prompt }) => {
        imagePrompts.push(prompt)
        if (/paper kite/.test(prompt)) throw new Error('python exited 1: Your request was rejected by the safety system')
        return { bytes: plateBytes, model: 'fake/image' }
      },
    }
    const on = await workspace()
    const result = await run(on.store, createModels({ env: {}, hermes }), { plateIngredients: true })
    expect(result.status).toBe('built')
    expect(result.smoke).toMatchObject({ artifacts: 1, bindings: 1 })
    expect(result.supporting).toEqual([])
    // Two refused tries with ingredients, then one good anchor-only plate.
    expect(imagePrompts).toHaveLength(3)
    expect(briefUsers).toHaveLength(2)
    expect(JSON.parse(briefUsers[0]).ingredients).toHaveLength(2)
    // The fallback brief is exactly today's flag-off brief request.
    const plainUsers = []
    const off = await workspace()
    await run(off.store, createModels({ env: {}, hermes: { ...hermes, chat: async (args) => { if (args.system.startsWith('You compose daily scene briefs')) plainUsers.push(args.user); return hermes.chat(args) } } }))
    expect(briefUsers[1]).toBe(plainUsers[0])
    expect(result.calls.map((call) => [call.step, call.ok])).toEqual([['ingredients', true], ['brief', true], ['plate', false], ['plate', false], ['brief', true], ['plate', true], ['map', true]])
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.image_prompt).not.toMatch(/paper kite|copper lantern|PLANTED/)
    expect(press.ingredients_run.notes).toContain(INGREDIENT_NOTES.plateFallback)
    expect(press.ingredients_run.planted).toEqual([])
    expect((await on.store.getJson(LEDGER_KEY)).supporting).toBeUndefined()
  })

  it('flag on: the brief\'s rewording of a planted object must pass the object checks, or the chosen object is kept', async () => {
    const on = await workspace()
    const brief = await readFixture('brief.json')
    await fs.writeFile(path.join(on.replay, 'brief.json'), JSON.stringify({ ...brief, planted: [{ id: 'i1', object: 'framed poster of the sculpture' }, { id: 'i2', object: 'soft warm glow' }] }))
    const result = await run(on.store, on.models(), { plateIngredients: true })
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.planted.map((entry) => entry.object)).toEqual(['coiled copper lantern', 'striped paper kite'])
    expect(press.image_prompt).not.toMatch(/framed poster|soft warm glow/)
    // A good rewording is still used.
    const kept = await workspace()
    await fs.writeFile(path.join(kept.replay, 'brief.json'), JSON.stringify({ ...brief, planted: [{ id: 'i1', object: 'copper coil lantern on the branch' }] }))
    const keptResult = await run(kept.store, kept.models(), { plateIngredients: true })
    expect((await kept.store.getJson(`editions/${keptResult.editionId}/press.json`)).ingredients_run.planted[0].object).toBe('copper coil lantern on the branch')
  })

  it('flag on: a package that fails with ingredient windows ships anchor-only', async () => {
    const on = await workspace()
    const put = on.store.put.bind(on.store)
    on.store.put = async (key, body) => put(key, key.includes('source-posters/binding-module-') ? Buffer.from('not an image') : body)
    const result = await run(on.store, on.models(), { plateIngredients: true })
    expect(result.status).toBe('built')
    expect(result.smoke).toMatchObject({ artifacts: 1, bindings: 1 })
    expect(result.supporting).toEqual([])
    const press = await on.store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.notes).toContain(INGREDIENT_NOTES.dropped)
    expect(press.ingredients_run.planted.every((entry) => entry.found === false)).toBe(true)
    expect((await on.store.getJson(LEDGER_KEY)).supporting).toBeUndefined()
  })

  it('both flags on: ingredients replace the post-hoc supporting step', async () => {
    const on = await workspace({ supporting: { picks: [] } })
    const result = await run(on.store, on.models(), { plateIngredients: true, supportingWindows: true })
    expect(result.calls.map((call) => call.step)).toEqual(['ingredients', 'brief', 'plate', 'map'])
    expect(result.supporting).toHaveLength(2)
    expect((await on.store.getJson(`editions/${result.editionId}/press.json`)).supporting_run).toBeUndefined()
  })

  it('chooseIngredients: the next anchors stay out of the X lane and no candidate means no call', async () => {
    const store = new LocalStore(await fs.mkdtemp(path.join(os.tmpdir(), 'press-ingr-')))
    let asked = 0
    const models = { chatJson: async () => { asked += 1; return { ingredients: [], rejected: [] } } }
    const source = { key: 'tweet:1', url: 'https://x.com/a/status/1', note_date: '2026-12-10', image: { jpeg: await jpeg(400, 300, '#e8623a') } }
    const result = await chooseIngredients({
      store, models, source, index: seedIndex, parked: { entries: [] }, date: '2026-12-11', ledger: { used: {}, skipped: {} },
      xCandidates: [], anchorQueue: [source], deps: { verifySupporting: fakeVerify }, log: () => {},
    })
    expect(asked).toBe(0)
    expect(result).toMatchObject({ ingredients: [], notes: [INGREDIENT_NOTES.noCandidates] })
  })
})

describe('ingredients: the vault sync reads the supporting lanes for ingredients too', () => {
  const runSync = (env) => new Promise((resolve, reject) => {
    execFile(process.execPath, [fileURLToPath(new URL('../../press/sync-candidates.mjs', import.meta.url))], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(stdout)))
  })
  it('writes press/supporting.json with PRESS_PLATE_INGREDIENTS=1 and not with every flag off', async () => {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), 'press-vault-'))
    await fs.mkdir(path.join(vault, '00 - Capture/youtube'), { recursive: true })
    await fs.writeFile(path.join(vault, '00 - Capture/youtube/force-field.md'), '---\nsource: "youtube"\ntitle: "Force Field"\nurl: "https://www.youtube.com/watch?v=mRarIiZllbs"\n---\n\n# Force Field\n')
    const on = await fs.mkdtemp(path.join(os.tmpdir(), 'press-sync-on-'))
    await runSync({ PRESS_VAULT: vault, PRESS_STORE: `local:${on}`, PRESS_PLATE_INGREDIENTS: '1' })
    expect(JSON.parse(await fs.readFile(path.join(on, 'press/supporting.json'), 'utf8')).candidates).toHaveLength(1)
    const off = await fs.mkdtemp(path.join(os.tmpdir(), 'press-sync-off-'))
    await runSync({ PRESS_VAULT: vault, PRESS_STORE: `local:${off}` })
    await expect(fs.access(path.join(off, 'press/supporting.json'))).rejects.toThrow()
  }, 30_000)
})
