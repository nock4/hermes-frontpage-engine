import fs from 'node:fs'
import { MIN_SOURCE_WINDOWS, MAX_SOURCE_WINDOWS } from '../../src/lib/sourceWindowCountContract.mjs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { assertOriginalImageContract, originalImageMime } from '../../src/lib/originalImageContract.mjs'

import { expect, test, type Page } from '@playwright/test'
import { getSourceWindowDescriptor } from '../../src/lib/sourceWindowContent'
import type { SourceBindingRecord as RuntimeBinding } from '../../src/types/runtime'
import { waitForNativeAudioReady } from './native-audio-readiness'

type ManifestItem = {
  edition_id: string
  slug: string
  path: string
}

type ArtifactRecord = {
  id: string
  label: string
}

type SourceBindingRecord = {
  id: string
  artifact_id: string
  source_type?: string
  source_url?: string
  window_type?: string
  title?: string
  source_media_type?: string
  source_media_url?: string
  source_image_url?: string
  source_image_delivery?: RuntimeBinding['source_image_delivery']
}

type MobileWindowMetric = {
  bindingId: string
  artifactLabel: string
  mode: string | null
  exists: boolean
  clipped: boolean
  width: number
  height: number
  hasVisibleMedia: boolean
  hasReadableText: boolean
  hasReachableClose: boolean
  hasVisibleClose: boolean
  closeOverRawCard: boolean
  captionVisible: boolean
  captionOverMedia: boolean
  titleVisible: boolean
  mediaAreaRatio: number
  sourceVisualMode: string | null
  sourceVisualImageUrl: string | null
  hasAmbientFill: boolean
}

const root = process.cwd()
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public/editions/index.json'), 'utf8')) as {
  current_edition_id: string
  editions: ManifestItem[]
}
const currentEdition = manifest.editions.find((edition) => edition.edition_id === manifest.current_edition_id) ?? manifest.editions[0]
const reportStamp = new Date().toISOString().replace(/[:.]/g, '-')
const reportRoot = process.env.DFE_MOBILE_QA_DIR
  ? path.resolve(root, process.env.DFE_MOBILE_QA_DIR)
  : path.join(root, 'tmp/mobile-qa', reportStamp)

const mobileViewports = [
  { name: 'iphone-se', width: 375, height: 667 },
  { name: 'iphone-modern', width: 393, height: 852 },
  { name: 'android-small', width: 360, height: 740 },
  { name: 'mobile-landscape', width: 852, height: 393 },
]

function readEditionJson<T>(edition: ManifestItem, fileName: string): T {
  return JSON.parse(fs.readFileSync(path.join(root, 'public', edition.path.replace(/^\//, ''), fileName), 'utf8')) as T
}

function sanitizePathPart(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'item'
}

// Independently verify identity and bytes: a full original is not a poster crop.
function expectedOriginalUrl(binding: SourceBindingRecord) {
  if (binding.source_image_delivery) {
    const delivery = assertOriginalImageContract(binding as RuntimeBinding, currentEdition.edition_id)
    const bytes = fs.readFileSync(path.join(root, 'public', delivery.asset_path))
    expect(bytes.length).toBe(delivery.byte_length)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(delivery.capture_sha256)
    expect(originalImageMime(bytes)).toBe(delivery.mime_type)
    return delivery.asset_path
  }
  return binding.source_media_url || binding.source_image_url || null
}

async function gotoLiveEdition(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('img.plate', { timeout: 20_000 })
  await page.waitForSelector('button.artifact', { timeout: 20_000 })
}

async function collectStageState(page: Page) {
  return await page.evaluate(() => {
    const stage = document.querySelector('.stage')
    const plate = document.querySelector('img.plate') as HTMLImageElement | null
    const body = document.documentElement
    const stageRect = stage?.getBoundingClientRect()
    const plateRect = plate?.getBoundingClientRect()
    const debugChrome = Array.from(document.querySelectorAll('.artifact span, .window-dock:not(.window-dock--stage), .side-rail, .runtime-topbar')).filter((node) => {
      const element = node as HTMLElement
      const rect = element.getBoundingClientRect()
      const style = window.getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') > 0.01 && rect.width > 0 && rect.height > 0
    }).length
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentWidth: body.scrollWidth,
      stage: stageRect ? {
        left: stageRect.left,
        top: stageRect.top,
        right: stageRect.right,
        bottom: stageRect.bottom,
        width: stageRect.width,
        height: stageRect.height,
      } : null,
      plate: plate ? {
        complete: plate.complete,
        naturalWidth: plate.naturalWidth,
        naturalHeight: plate.naturalHeight,
        rect: plateRect ? {
          left: plateRect.left,
          top: plateRect.top,
          right: plateRect.right,
          bottom: plateRect.bottom,
          width: plateRect.width,
          height: plateRect.height,
        } : null,
      } : null,
      debugChrome,
    }
  })
}

async function waitForSourceWindowSettle(page: Page, bindingId: string) {
  await page.waitForFunction(({ expectedBindingId }) => {
    const node = document.querySelector(`.stage-overlay-windows--live .source-window[data-binding-id="${expectedBindingId}"]`)
    if (!node) return false
    const animations = (node as HTMLElement).getAnimations({ subtree: true })
    return animations.every((animation) => animation.playState === 'finished' || animation.playState === 'idle')
  }, { expectedBindingId: bindingId }, { timeout: 1_800 }).catch(() => undefined)
}

async function collectWindowMetric(page: Page, bindingId: string, artifactLabel: string): Promise<MobileWindowMetric> {
  return await page.evaluate(({ expectedBindingId, expectedArtifactLabel }) => {
    const node = document.querySelector(`.stage-overlay-windows--live .source-window[data-binding-id="${expectedBindingId}"]`)
    if (!node) {
      return {
        bindingId: expectedBindingId,
        artifactLabel: expectedArtifactLabel,
        mode: null,
        exists: false,
        clipped: true,
        width: 0,
        height: 0,
        hasVisibleMedia: false,
        hasReadableText: false,
        hasReachableClose: false,
        hasVisibleClose: false,
        closeOverRawCard: false,
        captionVisible: false,
        captionOverMedia: false,
        titleVisible: false,
        mediaAreaRatio: 0,
        sourceVisualMode: null,
        sourceVisualImageUrl: null,
        hasAmbientFill: false,
      }
    }

    const rect = node.getBoundingClientRect()
    let clipped = rect.left < -1
      || rect.top < -1
      || rect.right > window.innerWidth + 1
      || rect.bottom > window.innerHeight + 1
    let largestMediaArea = 0
    const visibleMedia = Array.from(node.querySelectorAll('img, iframe, video')).some((element) => {
      const mediaRect = element.getBoundingClientRect()
      const visible = mediaRect.width >= 48 && mediaRect.height >= 48
      if (visible) largestMediaArea = Math.max(largestMediaArea, mediaRect.width * mediaRect.height)
      return visible
    })
    const close = node.querySelector('.source-window__close') as HTMLElement | null
    const closeRect = close?.getBoundingClientRect()
    const hasReachableClose = Boolean(closeRect
      && closeRect.width >= 32
      && closeRect.height >= 32
      && closeRect.left >= -1
      && closeRect.top >= -1
      && closeRect.right <= window.innerWidth + 1
      && closeRect.bottom <= window.innerHeight + 1)
    const closeStyle = close ? window.getComputedStyle(close) : null
    const closeCenterX = closeRect ? closeRect.left + closeRect.width / 2 : -1
    const closeCenterY = closeRect ? closeRect.top + closeRect.height / 2 : -1
    const closeHitTarget = closeRect ? document.elementFromPoint(closeCenterX, closeCenterY) : null
    const hasVisibleClose = Boolean(hasReachableClose
      && closeStyle
      && closeStyle.display !== 'none'
      && closeStyle.visibility === 'visible'
      && Number(closeStyle.opacity || '1') > 0.5
      && (close === closeHitTarget || close?.contains(closeHitTarget)))
    const rawCard = node.querySelector('.visual-source-card[data-source-visual-mode="raw"]')
    const visualCard = node.querySelector('.visual-source-card')
    const rawCardRect = rawCard?.getBoundingClientRect()
    const closeOverRawCard = !rawCard || Boolean(closeRect && rawCardRect
      && closeRect.left >= rawCardRect.left - 1
      && closeRect.right <= rawCardRect.right + 1
      && closeCenterX > rawCardRect.left + rawCardRect.width * 0.68
      && closeCenterY < rawCardRect.top + rawCardRect.height * 0.25)
    const caption = node.querySelector('.visual-source-card__caption') as HTMLElement | null
    const captionStyle = caption ? window.getComputedStyle(caption) : null
    const captionVisible = Boolean(captionStyle
      && captionStyle.display !== 'none'
      && captionStyle.visibility !== 'hidden'
      && Number(captionStyle.opacity || '1') > 0.01)
    const captionRect = caption?.getBoundingClientRect()
    const figureRect = visualCard?.querySelector('.visual-source-card__figure')?.getBoundingClientRect()
    const captionOverlapWidth = captionRect && figureRect
      ? Math.max(0, Math.min(captionRect.right, figureRect.right) - Math.max(captionRect.left, figureRect.left))
      : 0
    const captionOverlapHeight = captionRect && figureRect
      ? Math.max(0, Math.min(captionRect.bottom, figureRect.bottom) - Math.max(captionRect.top, figureRect.top))
      : 0
    const captionOverMedia = captionVisible && captionOverlapWidth * captionOverlapHeight > 12
    const isPreviewMode = node.getAttribute('data-source-window-mode') === 'preview'
    const title = (isPreviewMode
      ? node.querySelector('.visual-source-card__edge-title')
      : node.querySelector('.visual-source-card__title, .source-window__media-title')) as HTMLElement | null
    const titleRect = title?.getBoundingClientRect()
    const titleStyle = title ? window.getComputedStyle(title) : null
    // Viewport-safe DOM bounds do not prove painted visibility: bloom retains
    // a clip-path on the source window after animation. Check media/title
    // against every clipping ancestor as well, not only the viewport.
    let contentClipped = false
    for (const element of [visualCard?.querySelector('.visual-source-card__figure'), ...node.querySelectorAll('iframe, video, .provider-video-scroll'), title]) {
      if (!element) continue
      const content = element.getBoundingClientRect().toJSON()
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor)
        if (!/(hidden|clip|auto|scroll)/.test(style.overflowY) && style.clipPath === 'none') continue
        const boundary = ancestor.getBoundingClientRect()
        // The fallback intentionally exposes an 800px provider document through
        // a scrollable aperture. Measure that aperture vertically, not the full
        // document. Still check horizontal overflow, the aperture itself against
        // every ancestor, and native iframe/video/title geometry without exceptions.
        if (element.matches('iframe[data-video-fallback="provider"]')
          && ancestor === element.parentElement && ancestor.matches('.provider-video-scroll')
          && /^(auto|scroll)$/.test(style.overflowY)
          && ancestor.clientHeight > 0 && ancestor.scrollHeight > ancestor.clientHeight) {
          content.top = boundary.top
          content.bottom = boundary.bottom
        }
        if (content.left < boundary.left - 1 || content.right > boundary.right + 1
          || content.top < boundary.top - 1 || content.bottom > boundary.bottom + 1) contentClipped = true
      }
    }
    clipped ||= contentClipped
    const titleVisible = Boolean(!contentClipped && titleRect
      && titleStyle
      && titleStyle.display !== 'none'
      && titleStyle.visibility !== 'hidden'
      && Number(titleStyle.opacity || '1') > 0.01
      && Number.parseFloat(titleStyle.fontSize) >= 10
      && titleRect.width >= 64
      && titleRect.height >= 12
      && titleRect.left >= -1
      && titleRect.top >= -1
      && titleRect.right <= window.innerWidth + 1
      && titleRect.bottom <= window.innerHeight + 1)
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim()
    const sourceVisualMode = visualCard?.getAttribute('data-source-visual-mode') || null
    const sourceVisualImageUrl = visualCard?.querySelector('img.visual-source-card__image')?.getAttribute('src') || null
    const figure = visualCard?.querySelector('.visual-source-card__figure')
    const ambientStyle = figure ? window.getComputedStyle(figure, '::before') : null
    const hasAmbientFill = Boolean(ambientStyle
      && ambientStyle.content !== 'none'
      && ambientStyle.backgroundImage !== 'none'
      && ambientStyle.backgroundImage.includes('url('))

    return {
      bindingId: expectedBindingId,
      artifactLabel: expectedArtifactLabel,
      mode: node.getAttribute('data-source-window-mode'),
      exists: true,
      clipped,
      width: rect.width,
      height: rect.height,
      hasVisibleMedia: visibleMedia,
      hasReadableText: text.length >= 12,
      hasReachableClose,
      hasVisibleClose,
      closeOverRawCard,
      captionVisible,
      captionOverMedia,
      titleVisible,
      mediaAreaRatio: rect.width > 0 && rect.height > 0 ? largestMediaArea / (rect.width * rect.height) : 0,
      sourceVisualMode,
      sourceVisualImageUrl,
      hasAmbientFill,
    }
  }, { expectedBindingId: bindingId, expectedArtifactLabel: artifactLabel })
}

for (const viewport of mobileViewports) {
  test(`current edition remains image-led and tappable on ${viewport.name}`, async ({ page }) => {
    test.setTimeout(120_000)
    fs.mkdirSync(reportRoot, { recursive: true })
    await page.setViewportSize({ width: viewport.width, height: viewport.height })

    const popups: string[] = []
    page.on('popup', async (popup) => {
      popups.push(popup.url())
      await popup.close().catch(() => undefined)
    })

    await gotoLiveEdition(page)
    await page.screenshot({ path: path.join(reportRoot, `${viewport.name}-live.png`), fullPage: false })

    const stageState = await collectStageState(page)
    expect(stageState.plate?.complete).toBe(true)
    expect(stageState.plate?.naturalWidth).toBeGreaterThan(0)
    expect(stageState.plate?.naturalHeight).toBeGreaterThan(0)
    expect(stageState.stage?.width).toBeGreaterThanOrEqual(viewport.width - 2)
    expect(stageState.stage?.height).toBeGreaterThanOrEqual(viewport.height - 2)
    expect(stageState.documentWidth).toBeLessThanOrEqual(viewport.width + 1)
    expect(stageState.debugChrome).toBe(0)

    const artifactCount = await page.locator('button.artifact').count()
    expect(artifactCount).toBeGreaterThanOrEqual(MIN_SOURCE_WINDOWS)
    expect(artifactCount).toBeLessThanOrEqual(MAX_SOURCE_WINDOWS)

    const sourceBindings = readEditionJson<{ bindings: SourceBindingRecord[] }>(currentEdition, 'source-bindings.json')
    const artifactMap = readEditionJson<{ artifacts: ArtifactRecord[] }>(currentEdition, 'artifact-map.json')
    const metrics: MobileWindowMetric[] = []
    const failures: string[] = []
    let primaryMetric: MobileWindowMetric | null = null

    for (const binding of sourceBindings.bindings) {
      const artifactIndex = artifactMap.artifacts.findIndex((artifact) => artifact.id === binding.artifact_id)
      const artifact = artifactMap.artifacts[artifactIndex]
      if (artifactIndex < 0 || !artifact) {
        failures.push(`${viewport.name} / ${binding.artifact_id}: source binding has no artifact`)
        continue
      }
      const label = artifact.label

      await gotoLiveEdition(page)
      const artifactButton = page.locator('button.artifact').nth(artifactIndex)
      await artifactButton.focus()
      await page.waitForTimeout(250)
      await waitForSourceWindowSettle(page, binding.id)

      let metric = await collectWindowMetric(page, binding.id, label)
      if (!metric.exists) {
        await page.evaluate((index) => {
          const button = document.querySelectorAll('button.artifact')[index]
          button?.dispatchEvent(new FocusEvent('focus', { bubbles: true }))
          button?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
        }, artifactIndex)
        await page.waitForTimeout(350)
        await waitForSourceWindowSettle(page, binding.id)
        metric = await collectWindowMetric(page, binding.id, label)
      }

      metrics.push(metric)
      if (!metric.exists) failures.push(`${viewport.name} / ${label}: source window did not open from focus/tap preview`)
      const minimumReadableWidth = Math.min(240, viewport.width - 24)
      if (metric.width < minimumReadableWidth - 1) failures.push(`${viewport.name} / ${label}: source window too narrow for readable source card (${Math.round(metric.width)}px < ${minimumReadableWidth}px)`)
      if (metric.clipped) failures.push(`${viewport.name} / ${label}: source window clipped by mobile viewport`)
      if (!metric.hasReachableClose) failures.push(`${viewport.name} / ${label}: source window close control is not reachable on mobile`)
      if (!metric.hasVisibleClose) failures.push(`${viewport.name} / ${label}: source window close control is not visibly on top of the source surface`)
      if (!metric.closeOverRawCard) failures.push(`${viewport.name} / ${label}: close control is not anchored to the raw-media card`)
      if (metric.captionOverMedia) failures.push(`${viewport.name} / ${label}: source title overlaps and obscures the media surface`)
      if (metric.sourceVisualMode && !metric.titleVisible) failures.push(`${viewport.name} / ${label}: image-backed preview has no readable source title`)
      if (!metric.hasVisibleMedia && !metric.hasReadableText) failures.push(`${viewport.name} / ${label}: source window has no visible media or readable fallback`)
      if (metric.hasVisibleMedia && metric.mediaAreaRatio < 0.22) failures.push(`${viewport.name} / ${label}: source media is too small in the mobile source window (${metric.mediaAreaRatio.toFixed(2)} < 0.22)`)
      const descriptor = getSourceWindowDescriptor(binding as RuntimeBinding)
      // YouTube uses an image preview; audio descriptors mount the real player in both modes.
      const nativePlayer = ['bandcamp-embed', 'soundcloud-embed'].includes(descriptor.kind)
      if (nativePlayer) {
        const iframe = page.locator(`.stage-overlay-windows--live .source-window[data-binding-id="${binding.id}"] iframe`)
        await waitForNativeAudioReady(iframe, descriptor.kind)
        const box = await iframe.boundingBox()
        expect(box!.width).toBeGreaterThanOrEqual(240)
        expect(box!.height).toBeGreaterThanOrEqual(80)
        expect(box!.x).toBeGreaterThanOrEqual(0)
        expect(box!.y).toBeGreaterThanOrEqual(0)
        expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1)
        expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1)
        await page.screenshot({ path: path.join(reportRoot, `${viewport.name}-${sanitizePathPart(binding.id)}-player.png`) })
      }
      if (viewport.name === 'mobile-landscape' && !nativePlayer && binding.source_media_type !== 'video' && (binding.source_media_url || binding.source_image_url)) {
        if (metric.sourceVisualMode !== 'raw') failures.push(`${viewport.name} / ${label}: still-image source must use contained raw media in short landscape (mode=${metric.sourceVisualMode})`)
        if (!metric.hasAmbientFill) failures.push(`${viewport.name} / ${label}: contained landscape source is missing blurred ambient fill`)
        const expectedRawImageUrl = expectedOriginalUrl(binding)
        if (expectedRawImageUrl && metric.sourceVisualImageUrl !== expectedRawImageUrl) failures.push(`${viewport.name} / ${label}: landscape still must render the original source image, not its poster crop`)
        if (metric.sourceVisualMode === 'raw' && metric.height < viewport.height * 0.55) failures.push(`${viewport.name} / ${label}: landscape source aperture is too short to show the image (${Math.round(metric.height)}px < ${Math.round(viewport.height * 0.55)}px)`)
      }

      if (metrics.length === 1 && metric.exists) {
        await page.screenshot({ path: path.join(reportRoot, `${viewport.name}-window-open.png`), fullPage: false })
      }
    }

    const primaryBinding = sourceBindings.bindings[0]
    if (primaryBinding) {
      const primaryArtifactIndex = artifactMap.artifacts.findIndex((artifact) => artifact.id === primaryBinding.artifact_id)
      if (primaryArtifactIndex < 0) {
        failures.push(`${viewport.name} / ${primaryBinding.artifact_id}: primary source binding has no artifact`)
      } else {
        await gotoLiveEdition(page)
        const primaryArtifactButton = page.locator('button.artifact').nth(primaryArtifactIndex)
        // Short-landscape full-width plates scroll by design; a mark below the
        // fold is reachable once the reader scrolls to it.
        await primaryArtifactButton.scrollIntoViewIfNeeded()
        const point = await primaryArtifactButton.evaluate((node) => {
          const element = node as HTMLElement
          const rect = element.getBoundingClientRect()
          for (const xStep of [0.5, 0.35, 0.65, 0.2, 0.8]) {
            for (const yStep of [0.5, 0.35, 0.65, 0.2, 0.8]) {
              const x = rect.left + rect.width * xStep
              const y = rect.top + rect.height * yStep
              const hit = document.elementFromPoint(x, y)
              if (hit === element || element.contains(hit)) return { x, y }
            }
          }
          return null
        })
        if (!point) {
          failures.push(`${viewport.name} / ${primaryBinding.artifact_id}: no visible hit point to open primary source window`)
        } else {
          await page.mouse.click(point.x, point.y)
          const primaryWindow = page.locator(`.stage-overlay-windows--live .source-window[data-binding-id="${primaryBinding.id}"]`)
          await expect(primaryWindow).toHaveAttribute('data-source-window-mode', 'primary', { timeout: 8_000 })
          await waitForSourceWindowSettle(page, primaryBinding.id)
          primaryMetric = await collectWindowMetric(page, primaryBinding.id, primaryBinding.title || primaryBinding.artifact_id)
          if (!primaryMetric.exists) failures.push(`${viewport.name} / primary source: clicked source window did not open`)
          if (primaryMetric.clipped) failures.push(`${viewport.name} / primary source: clicked source window is clipped by mobile viewport`)
          if (primaryMetric.width < Math.min(240, viewport.width - 24)) failures.push(`${viewport.name} / primary source: clicked source window is too narrow (${Math.round(primaryMetric.width)}px)`)
          if (!primaryMetric.hasVisibleMedia || primaryMetric.mediaAreaRatio < 0.22) failures.push(`${viewport.name} / primary source: clicked source window does not keep media dominant (${primaryMetric.mediaAreaRatio.toFixed(2)})`)
          if (!primaryMetric.titleVisible) failures.push(`${viewport.name} / primary source: compact source title is not fully visible`)
          if (!primaryMetric.hasReachableClose || !primaryMetric.hasVisibleClose) failures.push(`${viewport.name} / primary source: close control is not visible and reachable`)
          if (!primaryMetric.closeOverRawCard) failures.push(`${viewport.name} / primary source: close control is not anchored over the media card`)
          // A YouTube thumbnail is image metadata, not the opened player's
          // media type. Require the native iframe instead of a raw poster.
          const primaryDescriptor = getSourceWindowDescriptor(primaryBinding as RuntimeBinding)
          if (['youtube-embed', 'bandcamp-embed', 'soundcloud-embed'].includes(primaryDescriptor.kind) && 'embedUrl' in primaryDescriptor) {
            await expect(primaryWindow.locator('iframe')).toHaveAttribute('src', primaryDescriptor.embedUrl)
            await expect(primaryWindow.locator('iframe')).toBeVisible()
            const player = await primaryWindow.locator('iframe').boundingBox()
            expect(player).not.toBeNull()
            expect(player!.x).toBeGreaterThanOrEqual(0)
            expect(player!.y).toBeGreaterThanOrEqual(0)
            expect(player!.x + player!.width).toBeLessThanOrEqual(viewport.width)
            expect(player!.y + player!.height).toBeLessThanOrEqual(viewport.height)
            if (viewport.name === 'mobile-landscape') expect(primaryMetric.height).toBeGreaterThanOrEqual(viewport.height * 0.55)
          } else if (viewport.name === 'mobile-landscape' && primaryBinding.source_media_type !== 'video') {
            if (primaryMetric.sourceVisualMode !== 'raw' || !primaryMetric.hasAmbientFill) failures.push(`${viewport.name} / primary source: short-landscape raw media mode/ambient fill is missing`)
            const expectedRawImageUrl = expectedOriginalUrl(primaryBinding)
            if (expectedRawImageUrl && primaryMetric.sourceVisualImageUrl !== expectedRawImageUrl) failures.push(`${viewport.name} / primary source: landscape still must render the original source image, not its poster crop`)
            if (primaryMetric.height < viewport.height * 0.55) failures.push(`${viewport.name} / primary source: clicked source aperture is too short (${Math.round(primaryMetric.height)}px < ${Math.round(viewport.height * 0.55)}px)`)
          }
          await page.screenshot({ path: path.join(reportRoot, `${viewport.name}-primary-open.png`), fullPage: false })
        }
      }
    }

    fs.writeFileSync(
      path.join(reportRoot, `${viewport.name}-report.json`),
      `${JSON.stringify({ viewport, edition: currentEdition.edition_id, metrics, primaryMetric, failures, popups }, null, 2)}\n`,
    )

    expect(failures).toEqual([])
  })
}

// Audit classifier contracts: a scrollable provider document is not a clipped
// player. Exercise the same collector as current-edition QA, without networking.
for (const scenario of [
  { name: 'scrollable provider document', media: 'provider', clipped: false },
  { name: 'provider aperture outside shell', media: 'provider', clipped: true, apertureHeight: 280 },
  { name: 'provider document horizontal overflow', media: 'provider', clipped: true, mediaWidth: 340 },
  { name: 'provider title outside shell', media: 'provider', clipped: true, titleOffset: 100 },
  { name: 'non-scrollable provider document', media: 'provider', clipped: true, overflow: 'hidden' },
  { name: 'scrolled provider document', media: 'provider', clipped: false, scrollTop: 300 },
  { name: 'native iframe', media: 'native', clipped: false },
  { name: 'native iframe overflow', media: 'native', clipped: true, mediaHeight: 280 },
  { name: 'direct video', media: 'video', clipped: false },
  { name: 'direct video overflow', media: 'video', clipped: true, mediaHeight: 280 },
]) {
  test(`mobile audit measures ${scenario.name}`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 })
    const mediaStyle = `display:block;border:0;width:${scenario.mediaWidth || 300}px;height:${scenario.mediaHeight || 180}px`
    const media = scenario.media === 'provider'
      ? `<div class="provider-video-scroll" style="width:300px;height:${scenario.apertureHeight || 180}px;overflow-y:${scenario.overflow || 'auto'}"><iframe data-video-fallback="provider" style="${mediaStyle};height:800px" srcdoc="<p>Scrollable full provider post</p>"></iframe></div>`
      : scenario.media === 'video' ? `<video style="${mediaStyle}"></video>` : `<iframe style="${mediaStyle}" srcdoc="<p>Native player</p>"></iframe>`
    await page.setContent(`<style>body{margin:0}.source-window{position:absolute;left:10px;top:60px;width:300px;height:220px;overflow:hidden}.visual-source-card__figure{margin:0;width:300px;height:180px}.visual-source-card__edge-title{position:relative;top:${scenario.titleOffset || 0}px;font-size:12px;height:20px;width:300px}</style>
      <div class="stage-overlay-windows--live"><div class="source-window" data-binding-id="audit-fixture" data-source-window-mode="preview"><article class="visual-source-card" data-source-visual-mode="raw"><figure class="visual-source-card__figure">${media}</figure><div class="visual-source-card__edge-title">Readable source identity</div></article></div></div>`)
    if (scenario.scrollTop) {
      const scrollTop = await page.locator('.provider-video-scroll').evaluate((element, offset) => {
        element.scrollTop = offset
        return element.scrollTop
      }, scenario.scrollTop)
      expect(scrollTop).toBe(scenario.scrollTop)
    }
    const metric = await collectWindowMetric(page, 'audit-fixture', scenario.name)
    expect(metric.clipped).toBe(scenario.clipped)
    expect(metric.titleVisible).toBe(!scenario.clipped)
  })
}
