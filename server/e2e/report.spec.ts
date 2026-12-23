import { execSync } from 'child_process'
import { createServer, type Server } from 'http'
import path from 'path'
import { expect, test, type Page } from '@playwright/test'

/**
 * Filing a problem from the game and from the page, against a stand-in for
 * Kaido on the port playwright.config.ts gives the server.
 */
const screen = (page: Page) => page.locator('.xterm-rows')

const received: { authorization?: string; body: Record<string, unknown> }[] = []
let kaido: Server

/** See uniqueCharacterName in portal.spec.ts for why there are no vowels. */
function uniqueCharacterName(): string {
  const letters = 'bcdfghjklmnpqrstvwxz'
  return `Rep${Array.from({ length: 7 }, () => letters[Math.floor(Math.random() * letters.length)]).join('')}`
}

test.describe('problem reports', () => {
  test.beforeAll(async () => {
    kaido = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        received.push({ authorization: req.headers.authorization, body: JSON.parse(raw) })
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ id: 'r1', issue: 4711, outcome: 'new' }))
      })
    })
    await new Promise<void>((resolve) => kaido.listen(4998, '127.0.0.1', resolve))
    // The game only needs to know that reports are on; the server sends them.
    execSync(path.join(__dirname, 'test-launch.sh'), {
      stdio: 'inherit',
      // eslint-disable-next-line no-restricted-syntax
      env: { ...process.env, KAIDO_URL: 'http://127.0.0.1:4998', KAIDO_API_KEY: 'unused' },
    })
  })

  test.afterAll(async () => {
    execSync(path.join(__dirname, 'test-cleanup.sh'), { stdio: 'inherit' })
    await new Promise((resolve) => kaido.close(resolve))
  })

  test.beforeEach(() => {
    received.length = 0
  })

  test('a guest on a phone can report a problem from the page', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    await page.getByTestId('portal-report-link').click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await page.getByTestId('report-text').fill('The map is upside down')
    await page.screenshot({ path: 'test-results/report-phone.png' })

    // Nothing sticks out at the side.
    const width = await page.evaluate(() => document.documentElement.scrollWidth)
    expect(width).toBeLessThanOrEqual(390)

    await page.getByTestId('report-submit').click()
    await expect(page.getByTestId('report-sent')).toContainText('4711')
    expect(received).toHaveLength(1)
    expect(received[0].authorization).toBe('Bearer e2e-kaido-key')
    expect(received[0].body.text).toBe('The map is upside down')
    expect(received[0].body).not.toHaveProperty('email')
  })

  test('the address of somebody signed in is filled in', async ({ page }) => {
    const email = `e2e-report-${Date.now()}@example.com`
    await page.goto('/')
    await page.getByTestId('email-toast-input').fill(email)
    await page.getByTestId('email-toast-submit').click()
    await expect(page.getByTestId('email-toast-sent')).toBeVisible()
    const { emails } = await (await page.request.get('/api/portal/test/magic-links')).json()
    await page.goto(emails[emails.length - 1].url)
    await expect(page.getByLabel(`Account: ${email}`)).toBeVisible()

    await page.getByTestId('portal-report-link').click()
    await expect(page.getByTestId('report-email')).toHaveValue(email)
    await page.getByTestId('report-text').fill('Hello')
    await page.getByTestId('report-submit').click()
    await expect(page.getByTestId('report-sent')).toBeVisible()
    expect(received[0].body).toMatchObject({ email, emailTrusted: true })
  })

  test('a player reports from inside the game and hears the number', async ({ page }) => {
    const name = uniqueCharacterName()
    await page.goto('/')
    await expect(screen(page)).toContainText('Character Login:', { timeout: 30000 })
    await page.getByRole('button', { name: 'Play as a guest' }).click()
    await page.locator('.xterm').click()

    await page.keyboard.type(`${name}\r`)
    for (const [prompt, reply] of [
      ['Did I get that right', 'Y\r'],
      ['Give me a password', 'e2epass1\r'],
      ['retype password', 'e2epass1\r'],
      ['gender', 'M\r'],
      ['Race:', '1\r'],
      ['Class:', 'w\r'],
      ['roll your stats', '\r'],
      ['Keep these stats', 'y\r'],
      ['PRESS RETURN', '\r'],
      ['Your Choice?', '1\r'],
      ["I knew you'd be back", 'bug the door here is stuck\r'],
      ['Its number is 4711', ''],
    ]) {
      await expect(screen(page)).toContainText(prompt, { timeout: 30000 })
      await page.keyboard.type(reply)
    }

    expect(received).toHaveLength(1)
    expect(received[0].body).toMatchObject({
      text: 'the door here is stuck',
      metadata: { source: 'game', kind: 'bug', character: name },
    })
    expect(JSON.stringify(received[0].body)).not.toContain('e2epass1')
  })
})
