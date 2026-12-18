import { expect, test, type Page } from '@playwright/test'

async function gotoEdition(page: Page, route: string) {
  await page.goto(route, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('button.artifact', { timeout: 15_000 })
}

test.describe('live-stage window UX baselines', () => {
  test('current edition top-right about button opens the plain-language edge note', async ({ page }) => {
    await gotoEdition(page, '/')

    const aboutButton = page.locator('button.about-unfurl__button', { hasText: 'About' })
    const aboutPanel = page.locator('#about-panel')

    await expect(aboutButton).toHaveAttribute('aria-expanded', 'false')
    await expect(aboutPanel).toBeHidden()

    await aboutButton.click({ force: true })

    await expect(aboutButton).toHaveAttribute('aria-expanded', 'true')
    await expect(aboutPanel).toBeVisible()
    await expect(aboutPanel).toContainText('About the Daily Frontpage')
    await expect(aboutPanel).toContainText('Tap or hover over parts of the page to see the content sources the design is inspired by.')
    await expect(aboutPanel).toContainText('This picture is called')
  })

  test('text-only tweet source opens as a quiet provenance edge note', async ({ page }) => {
    await gotoEdition(page, '/archive/nocturnal-observatory-plain-language-stars-v1')

    const artifact = page.getByRole('button', { name: 'Concealed-Egg Signal Vessel' })
    await artifact.hover({ force: true })
    await page.waitForTimeout(500)

    const previewWindow = page.locator('.stage-overlay-windows--live .source-window--preview')
    await expect(previewWindow).toHaveClass(/source-window--tweet-provenance/)
    await expect(previewWindow.locator('iframe')).toHaveCount(0)
    await expect(previewWindow.locator('.tweet-provenance-card')).toContainText('open source')
    await expect(previewWindow.locator('.source-window__close')).toBeVisible()

    await artifact.click({ force: true })
    await page.waitForTimeout(500)

    const primaryWindow = page.locator('.stage-overlay-windows--live .source-window--primary')
    await expect(primaryWindow).toHaveClass(/source-window--tweet-provenance/)
    await expect(primaryWindow.locator('iframe')).toHaveCount(0)
    await expect(primaryWindow.locator('.tweet-provenance-card')).toContainText('@atarutin grill-me write-a-prd tdd agent-browser')
  })

})
