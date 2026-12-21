// Trait-first plate ingredients (PRESS_PLATE_INGREDIENTS=1; off by default).
//
// "Share one thing, not everything" (method from ibelick/skills find-references):
// the ingredient call first names 3-6 literal visual TRAITS of the anchor image
// (t1 = the signature detail only this image has), then each ingredient names
// exactly ONE trait id it shares, what in its own image shows that trait, and
// the compact object it becomes. Plain checks reject a missing or unknown trait,
// a mood/colour-only/subject trait, a lookalike of the anchor's subject, a
// whole-subject transplant, a theme or title relation and a second ingredient on
// the same trait. Zero stays valid.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { createModels } from '../../press/lib/models.mjs'
import { CANDIDATES_KEY, LEDGER_KEY, loadSource } from '../../press/lib/pick.mjs'
import { briefRequest, imagePrompt, ingredientsRequest } from '../../press/lib/prompts.mjs'
import { build } from '../../press/lib/run.mjs'
import { acceptBrief } from '../../press/lib/steps.mjs'
import { LocalStore } from '../../press/lib/store.mjs'
import { SUPPORTING_KEY } from '../../press/lib/supporting.mjs'
import { MAX_TRAITS, acceptIngredients, ingredientsRecord, traitCheck } from '../../press/lib/ingredients.mjs'

const fixtureDir = fileURLToPath(new URL('../../press/fixtures/2026-11-10-alliharvard/', import.meta.url))
const readFixture = async (name) => JSON.parse(await fs.readFile(path.join(fixtureDir, name), 'utf8'))
const picture = (width, height, color) => sharp({ create: { width, height, channels: 3, background: color } })

const offered = [
  { id: 'i1', key: 'youtube.com/watch/v1', channel: 'youtube-like', title: 'Copper Kettle Song', text: '' },
  { id: 'i2', key: 'tweet:9', channel: 'x-bookmark', title: '@a: striped kites over the bay', text: 'striped kites over the bay' },
  { id: 'i3', key: 'aic', channel: 'manual-curation', title: 'Blood Pool', text: '' },
  { id: 'i4', key: 'tweet:10', channel: 'x-bookmark', title: '@b: post', text: '' },
]
const TRAITS = [
  { id: 't1', trait: 'knotted rope rigging criss-crossing above the stage' },
  { id: 't2', trait: 'tight upward copper coil wrapped around a pole' },
  { id: 't3', trait: 'red and white diagonal stripes on canvas awnings' },
  { id: 't4', trait: 'cracked porcelain glaze on the hovering face' },
]
const entry = (id, extra = {}) => ({
  candidate_id: id, source_shows: 'a coiled copper wire sculpture on a white plinth', source_subject: 'copper wire sculpture',
  trait_id: 't2', shows_trait: 'copper wire wound in a tight upward coil', trait_prominence: 'dominant', object: 'coiled copper lantern',
  why: 'The lantern carries the same tight upward copper coil the sculpture is wound from.', ...extra,
})
const answer = (ingredients, extra = {}) => ({ anchor_subject: 'a painted face hovering over a stage', traits: TRAITS, ingredients, ...extra })
const accept = (raw) => acceptIngredients(raw, { candidates: offered })
const checks = (raw) => accept(raw).rejected.map((item) => item.check)

describe('traits: the anchor\'s literal visual traits', () => {
  it('a literal, visible detail passes; a mood, a colour on its own or the anchor\'s subject does not', () => {
    const subject = 'a painted face hovering over a stage'
    expect(traitCheck('knotted rope rigging criss-crossing above the stage', { anchorSubject: subject })).toBeNull()
    expect(traitCheck('pastel koi-and-cloud pattern glazed on porcelain', { anchorSubject: subject })).toBeNull()
    expect(traitCheck('dreamy melancholy atmosphere', { anchorSubject: subject })).toBe('trait-mood')
    expect(traitCheck('an eerie sense of stillness in the room', { anchorSubject: subject })).toBe('trait-mood')
    expect(traitCheck('warm pastel pink and teal palette', { anchorSubject: subject })).toBe('trait-colour-only')
    expect(traitCheck('deep red', { anchorSubject: subject })).toBe('trait-colour-only')
    expect(traitCheck('the painted face', { anchorSubject: subject })).toBe('trait-subject')
    expect(traitCheck('the main subject', { anchorSubject: subject })).toBe('trait-subject')
    expect(traitCheck('stage', { anchorSubject: subject })).toBe('trait-subject')
    expect(traitCheck('', { anchorSubject: subject })).toBe('trait-not-literal')
    expect(traitCheck('rope', { anchorSubject: subject })).toBe('trait-not-literal')
  })

  it('records the anchor subject, up to six valid traits (t1 is the signature) and the rejected ones by code', () => {
    const raw = answer([], { traits: [...TRAITS, { id: 't5', trait: 'dreamy nostalgic mood' }, { id: 't6', trait: 'soft pink and blue palette' }, { id: 't7', trait: 'loose pleated silk ribbons' }, 'junk', { id: 't1', trait: 'repeat id' }] })
    const result = accept(raw)
    expect(MAX_TRAITS).toBe(6)
    expect(result.anchor_subject).toBe('a painted face hovering over a stage')
    expect(result.traits.map((trait) => trait.id)).toEqual(['t1', 't2', 't3', 't4'])
    expect(result.traits[0]).toMatchObject({ id: 't1', signature: true })
    expect(result.traits[1].signature).toBeUndefined()
    expect(result.rejected_traits).toEqual([
      { id: 't5', check: 'trait-mood' }, { id: 't6', check: 'trait-colour-only' }, { id: 't7', check: 'more-than-max-traits' },
      { id: null, check: 'trait-malformed' }, { id: 't1', check: 'trait-repeated' },
    ])
  })
})

describe('traits: each ingredient shares exactly one named trait', () => {
  it('keeps an ingredient that names a valid trait id and shows it in its own image', () => {
    const result = accept(answer([entry('i1')]))
    expect(result.rejected).toEqual([])
    expect(result.ingredients).toHaveLength(1)
    expect(result.ingredients[0]).toMatchObject({ id: 'i1', trait_id: 't2', trait: 'tight upward copper coil wrapped around a pole', shows_trait: 'copper wire wound in a tight upward coil', object: 'coiled copper lantern' })
  })

  it('rejects a missing, unknown or rejected trait id', () => {
    expect(checks(answer([entry('i1', { trait_id: undefined })]))).toEqual(['no-trait'])
    expect(checks(answer([entry('i1', { trait_id: 't9' })]))).toEqual(['unknown-trait'])
    expect(checks(answer([entry('i1')], { traits: undefined }))).toEqual(['unknown-trait'])
    expect(checks(answer([entry('i1', { trait_id: 't5' })], { traits: [...TRAITS, { id: 't5', trait: 'moody dreamlike feeling' }] }))).toEqual(['trait-mood'])
  })

  it('rejects an ingredient with no description of how its own image shows the trait', () => {
    expect(checks(answer([entry('i1', { shows_trait: '' })]))).toEqual(['no-trait-evidence'])
    expect(checks(answer([entry('i1', { shows_trait: 'it does' })]))).toEqual(['no-trait-evidence'])
  })

  it('rejects a lookalike: a save with the same subject as the anchor', () => {
    expect(checks(answer([entry('i1', { source_subject: 'a painted face with closed eyes', source_shows: 'a painted face with closed eyes on dark ground' })]))).toEqual(['lookalike'])
    expect(checks(answer([entry('i1', { same_subject_as_anchor: true })]))).toEqual(['lookalike'])
  })

  it('rejects whole-subject borrowing: the planted object is the save\'s own subject (demo5 12-21 mask)', () => {
    const mask = entry('i1', {
      source_shows: 'a deity painting holding a tablet, ringed with dozens of small grotesque masks', source_subject: 'deity ringed with masks',
      trait_id: 't4', shows_trait: 'cracked glazed surface on the bulging masks', object: 'grotesque face mask', why: 'The mask has the same cracked glazed surface as the masks in the painting.',
    })
    expect(checks(answer([mask]))).toEqual(['whole-subject'])
    expect(checks(answer([entry('i1', { source_subject: 'copper lantern', object: 'coiled copper lantern' })]))).toEqual(['whole-subject'])
  })

  it('rejects a theme or title relation', () => {
    expect(checks(answer([entry('i1', { why: 'The lantern stands for the same idea of warmth as the theme of the video.' })]))).toEqual(['theme-relation'])
    expect(checks(answer([entry('i1', { why: 'The kettle is the one named in the song title.' })]))).toEqual(['cites-title'])
    expect(checks(answer([entry('i1', { object: 'copper kettle', why: 'The copper kettle sings like the song.' })]))).toEqual(['title-pun'])
  })

  it('a second ingredient on the same trait is rejected; distinct traits are kept', () => {
    const second = entry('i3', { source_shows: 'a pool of deep red glass beads on a gallery floor', source_subject: 'pool of glass beads', shows_trait: 'beads strung in a tight upward spiral', object: 'beaded spiral totem', why: 'The totem winds upward in the same tight coil the anchor shows.' })
    const sameTrait = accept(answer([entry('i1'), second]))
    expect(sameTrait.ingredients.map((ingredient) => ingredient.id)).toEqual(['i1'])
    expect(sameTrait.rejected).toEqual([{ candidate_id: 'i3', check: 'same-trait-twice' }])
    // (i3, not the X post i2: i2's own title mentions kites, which would be a title pun.)
    const kite = entry('i3', { source_shows: 'a red and white striped awning over a shop window', source_subject: 'shop awning', trait_id: 't3', shows_trait: 'red and white diagonal stripes on the awning canvas', object: 'striped paper kite', why: 'The kite carries the same red and white diagonal stripes as the awning.' })
    expect(accept(answer([entry('i1'), kite])).ingredients.map((ingredient) => [ingredient.id, ingredient.trait_id])).toEqual([['i1', 't2'], ['i3', 't3']])
  })

  it('zero ingredients stays valid even with no traits; a missing ingredients list is a failed attempt', () => {
    expect(accept({ ingredients: [] })).toMatchObject({ ingredients: [], rejected: [] })
    expect(() => accept({ traits: TRAITS })).toThrow(/ingredients/)
  })

  it('keeps the existing checks: generic object, literal copy, X cap, three at most', () => {
    expect(checks(answer([entry('i1', { object: 'the wall' })]))).toEqual(['generic-object'])
    expect(checks(answer([entry('i1', { object: 'framed poster of the sculpture' })]))).toEqual(['literal-copy'])
    const xs = ['i2', 'i4'].map((id, index) => entry(id, { trait_id: `t${index + 1}`, object: ['brass bell', 'clay jug'][index] }))
    const result = accept(answer([...xs, entry('i1', { trait_id: 't3', object: 'tin whistle' }), entry('i3', { trait_id: 't4', object: 'glass bowl' })]))
    expect(result.ingredients.map((ingredient) => ingredient.id)).toEqual(['i2', 'i4', 'i1'])
    expect(result.rejected).toEqual([{ candidate_id: 'i3', check: 'more-than-max' }])
  })
})

// demo6 pass 1 (live, bf0a8b9): all three windows were WEAK because the shared
// trait was incidental in the save's image: the gallery floor under a candy
// heap, a blue colour fade, a sliver of a white teapot in a branding board.
describe('traits: the shared trait must be prominent in the save, not its backdrop or light', () => {
  it('a backdrop surface or a light/colour fade is not a trait', () => {
    const subject = 'curly-haired cartoon painter at a wooden easel'
    expect(traitCheck('pale grainy wood-like floor surface with scuffed marks', { anchorSubject: subject })).toBe('trait-backdrop')
    expect(traitCheck('dark textured wall behind the figure', { anchorSubject: subject })).toBe('trait-backdrop')
    expect(traitCheck('soft blue light fading from bright pale centre into dark navy', { anchorSubject: subject })).toBe('trait-colour-only')
    expect(traitCheck('warm spotlight glow from the upper left', { anchorSubject: subject })).toBe('trait-colour-only')
    // A thing lying on the floor is still a thing.
    expect(traitCheck('baguette lying beside a stemmed wine glass on the floor', { anchorSubject: subject })).toBeNull()
    expect(traitCheck('tall wooden A-frame easel holding a small canvas', { anchorSubject: subject })).toBeNull()
  })

  it('an ingredient whose save shows the trait only as a small detail or in its background is rejected', () => {
    expect(checks(answer([entry('i1', { trait_prominence: 'small detail' })]))).toEqual(['trait-not-prominent'])
    expect(checks(answer([entry('i1', { trait_prominence: 'background' })]))).toEqual(['trait-not-prominent'])
    expect(checks(answer([entry('i1', { trait_prominence: undefined })]))).toEqual(['trait-not-prominent'])
    expect(checks(answer([entry('i1', { shows_trait: 'pale wood floorboards spread beneath the candy pile' })]))).toEqual(['trait-in-background'])
    expect(accept(answer([entry('i1', { trait_prominence: 'dominant' })])).ingredients).toHaveLength(1)
    expect(accept(answer([entry('i1', { trait_prominence: 'clear' })])).ingredients).toHaveLength(1)
  })

  it('the choice call asks for a trait a stranger sees first in the save, and for its prominence', () => {
    const parsed = JSON.parse(ingredientsRequest({ candidates: [] }).user)
    expect(JSON.stringify(parsed.rules)).toMatch(/first things a stranger notices/)
    expect(JSON.stringify(parsed.rules)).toMatch(/floor|background/)
    expect(parsed.output_shape.ingredients[0].trait_prominence).toMatch(/dominant\|clear\|minor/)
  })
})

describe('traits: the requests', () => {
  const source = { url: 'https://x.com/a/status/1', author: 'a', text: 't', title: 't', image: { width: 800, height: 600 } }
  const planted = [
    { id: 'i1', object: 'coiled copper lantern', trait_id: 't2', trait: 'tight upward copper coil wrapped around a pole' },
    { id: 'i2', object: 'striped paper kite', trait_id: 't3', trait: 'red and white diagonal stripes on canvas awnings' },
  ]

  it('the choice call names the anchor traits first, then one trait per ingredient', () => {
    const parsed = JSON.parse(ingredientsRequest({ candidates: offered.map((candidate) => ({ ...candidate, media: { kind: 'image' } })) }).user)
    const rules = JSON.stringify(parsed.rules)
    expect(rules).toMatch(/3 to 6/)
    expect(rules).toMatch(/t1/)
    expect(rules).toMatch(/signature/i)
    expect(rules).toMatch(/never the subject|not the subject/i)
    expect(rules).toMatch(/mood/i)
    expect(rules).toMatch(/exactly one/i)
    expect(parsed.output_shape.traits[0]).toMatchObject({ id: 't1' })
    expect(Object.keys(parsed.output_shape.ingredients[0])).toEqual(expect.arrayContaining(['candidate_id', 'trait_id', 'shows_trait', 'object', 'source_subject']))
    expect(parsed.output_shape.anchor_subject).toBeTruthy()
    expect(JSON.stringify(parsed)).not.toMatch(/Copper Kettle|striped kites|Blood Pool/)
  })

  it('the brief and the image prompt plant each object expressing its own trait, in the plate\'s medium and light', async () => {
    const parsed = JSON.parse(briefRequest({ date: '2026-12-21', source, recentEditions: [], ingredients: planted }).user)
    expect(parsed.ingredients).toEqual(planted)
    expect(JSON.stringify(parsed.ingredient_rules)).toMatch(/its trait|that trait|its own trait/i)
    expect(JSON.stringify(parsed.ingredient_rules)).toMatch(/own medium/)
    const brief = { ...acceptBrief(await readFixture('brief.json')), planted }
    const prompt = imagePrompt({ brief, source })
    expect(prompt).toMatch(/PLANTED/)
    expect(prompt).toMatch(/coiled copper lantern[^\n]*tight upward copper coil wrapped around a pole/)
    expect(prompt).toMatch(/striped paper kite[^\n]*red and white diagonal stripes on canvas awnings/)
    expect(prompt).toMatch(/plate's own medium/)
  })
})

describe('traits: press.json records the traits and which trait each window shares', () => {
  it('ingredientsRecord keeps anchor subject, traits, rejected traits and each planted trait', () => {
    const lane = {
      notes: [], rejected: [], anchor_subject: 'a painted face', traits: [{ id: 't1', trait: 'knotted rope rigging', signature: true }], rejected_traits: [{ id: 't2', check: 'trait-mood' }],
      planted: [{ id: 'i1', candidate: { id: 'i1', key: 'k1', channel: 'youtube-like', url: 'https://www.youtube.com/watch?v=a' }, object: 'rope lantern', trait_id: 't1', trait: 'knotted rope rigging', shows_trait: 'rope knotted into a net', trait_prominence: 'dominant', borrow: 'rope knotted into a net', borrow_kind: 'trait', source_shows: 's' }],
    }
    const record = ingredientsRecord(lane, [{ candidate: { id: 'i1' } }])
    expect(record.anchor_subject).toBe('a painted face')
    expect(record.traits).toEqual([{ id: 't1', trait: 'knotted rope rigging', signature: true }])
    expect(record.rejected_traits).toEqual([{ id: 't2', check: 'trait-mood' }])
    expect(record.planted[0]).toMatchObject({ candidate_id: 'i1', trait_id: 't1', trait: 'knotted rope rigging', shows_trait: 'rope knotted into a net', trait_prominence: 'dominant', found: true })
  })

  it('the whole build: traits in press.json, each supporting window names the trait it shares', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'press-traits-'))
    const replay = path.join(root, 'replay')
    await fs.mkdir(replay)
    await fs.copyFile(path.join(fixtureDir, 'brief.json'), path.join(replay, 'brief.json'))
    await fs.writeFile(path.join(replay, 'map.json'), JSON.stringify({ ...(await readFixture('map.json')), planted_objects: [
      { id: 'i1', found: true, label: 'Coiled copper lantern', bounds: { x: 0.6, y: 0.1, w: 0.18, h: 0.25 } },
      { id: 'i2', found: true, label: 'Striped paper kite', bounds: { x: 0.6, y: 0.6, w: 0.2, h: 0.25 } },
    ] }))
    await fs.writeFile(path.join(replay, 'plate.png'), await picture(1536, 1024, '#e8623a').png().toBuffer())
    const kite = entry('i2', { source_shows: 'a red and white striped awning over a shop window', source_subject: 'shop awning', trait_id: 't3', shows_trait: 'red and white diagonal stripes on the awning canvas', object: 'striped paper kite', why: 'The kite carries the same red and white diagonal stripes as the awning.' })
    await fs.writeFile(path.join(replay, 'ingredients.json'), JSON.stringify(answer([entry('i1'), kite])))
    const store = new LocalStore(path.join(root, 'bucket'))
    const fixture = await readFixture('candidates.json')
    const x = (id, extra = {}) => ({ url: `https://x.com/a/status/${id}`, handle: '@a', title: `post ${id}`, text: '', media_urls: [`https://pbs.twimg.com/media/M${id}.jpg`], note_date: '2026-10-01', ...extra })
    await store.putJson(CANDIDATES_KEY, { candidates: [...fixture.candidates, x(555), ...Array.from({ length: 8 }, (_, index) => x(600 + index))] })
    await store.putJson(SUPPORTING_KEY, { candidates: [{ channel: 'youtube-like', url: 'https://www.youtube.com/watch?v=vid1', fallback_urls: [], title: 'video vid1', text: '', note_date: '2026-10-20' }] })
    const thumb = await picture(480, 360, '#224466').jpeg().toBuffer()
    const result = await build({
      store, models: createModels({ env: { PRESS_REPLAY_DIR: replay } }), now: new Date('2026-11-10T22:00:00Z'), date: '2026-11-11', plateIngredients: true, log: () => {},
      seedIndex: { schema_version: 1, current_edition_id: '2026-11-10-old-v1', editions: [{ edition_id: '2026-11-10-old-v1', date: '2026-11-10', slug: 'old-v1', title: 'Old', path: '/editions/2026-11-10-old-v1', scene_family: 'old', motif_tags: [], preview_asset_path: '/editions/2026-11-10-old-v1/assets/preview.png', is_live: true }] },
      deps: {
        loadSource: (candidate) => loadSource(candidate, { fetchImage: async () => picture(380, 310, '#f26b3a').jpeg().toBuffer() }),
        verifySupporting: async (candidate) => ({ ...candidate, media: { kind: candidate.channel === 'youtube-like' ? 'youtube' : 'image', url: candidate.url }, image: { url: 'https://i.ytimg.com/vi/x/hqdefault.jpg', width: 480, height: 360, jpeg: thumb } }),
      },
    })
    expect(result.supporting).toHaveLength(2)
    const press = await store.getJson(`editions/${result.editionId}/press.json`)
    expect(press.ingredients_run.traits.map((trait) => trait.id)).toEqual(['t1', 't2', 't3', 't4'])
    expect(press.ingredients_run.planted.map((planted) => [planted.candidate_id, planted.trait_id])).toEqual([['i1', 't2'], ['i2', 't3']])
    expect(press.supporting.map((window) => window.trait_id)).toEqual(['t2', 't3'])
    expect(press.supporting[0].trait).toBe('tight upward copper coil wrapped around a pole')
    expect(press.image_prompt).toMatch(/striped paper kite[^\n]*red and white diagonal stripes/)
    expect(Object.keys((await store.getJson(LEDGER_KEY)).supporting)).toHaveLength(2)
  })
})
