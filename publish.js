// Publishes the built translations to the Connect IQ store.
//
//   node publish.js [--dry-run] [--delay <s>] [code...]   (no codes: all translations)
//
// --dry-run    opens each update page and fills it in, but does not submit.
// --delay <s>  minimum seconds between two submissions (default: publishDelay
//              in config.js, else 30).

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import puppeteer from 'puppeteer'
import config from './config.js'
import allTranslations from './translations.json' with { type: 'json' }

const PAGE_TIMEOUT_S = 120
const STORE = 'https://apps.garmin.com'

// Use the real, installed Chrome (not Puppeteer's Chrome for Testing) with a
// persistent profile, and attach over the DevTools port instead of launching
// it through Puppeteer. This avoids the automation flags Cloudflare detects,
// and keeps the Cloudflare clearance and Garmin login cookies between runs.
const CHROME_PATH = config.chromePath ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE_DIR = config.chromeProfile ?? join(homedir(), '.cache', 'abouttime-publish-chrome')
const DEBUG_PORT = 9222

const startChrome = async () => {
  spawn(CHROME_PATH, [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`, // Chrome 136+ refuses remote debugging on the default profile
    '--no-first-run',
    '--no-default-browser-check',
    // Keep pages rendering while the window is in the background or covered
    // (puppeteer.launch sets these too); otherwise the store's update page can
    // stay unrendered after a long --delay.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ], { stdio: 'ignore', detached: true }).unref()

  for (let i = 0; i < 50; i++) {
    try {
      return await puppeteer.connect({ browserURL: `http://127.0.0.1:${DEBUG_PORT}`, defaultViewport: null })
    } catch {
      await sleep(200)
    }
  }
  throw new Error('Could not connect to Chrome')
}

// If Cloudflare shows a challenge, give the user time to solve it by hand.
const waitForCloudflare = async (page) => {
  const isChallenge = () => /just a moment|attention required/i.test(document.title)
  if (await page.evaluate(isChallenge)) {
    console.log('Cloudflare challenge: solve it in the browser window…')
    await page.waitForFunction(`!(${isChallenge})()`, { timeout: 0 })
    await page.waitForNetworkIdle().catch(() => {})
  }
}

// The store redirects to the Garmin SSO page when not signed in. Fill in the
// credentials if the form looks familiar; otherwise (or with MFA, captcha etc.)
// the user finishes the sign-in by hand. Either way, wait until we're back.
const signInIfNeeded = async (page) => {
  if (page.url().startsWith(STORE)) return
  console.log('Signing in…')
  const USER = '#email, input[type=email], input[name=username]'
  const PASSWORD = '#password, input[type=password]'
  if (await page.$(USER) && await page.$(PASSWORD)) {
    // fill() replaces what is there; Chrome may have autofilled the saved login
    await page.locator(USER).fill(config.username)
    await page.locator(PASSWORD).fill(config.password)
    await page.click('button[type=submit]').catch(() => {})
  } else {
    console.log('Finish signing in in the browser window…')
  }
  while (!page.url().startsWith(STORE)) {
    const rejected = await page.evaluate(() => /invalid sign in/i.test(document.body?.innerText ?? '')).catch(() => false)
    if (rejected) throw new Error('Garmin rejected the username or password in config.js')
    await sleep(500)
  }
  await page.waitForNetworkIdle().catch(() => {})
  await waitForCloudflare(page)
}

const acceptCookies = async (page) => {
  const consent = await page.$('#truste-consent-button')
  if (await consent?.isVisible()) await consent.click()
}

// The page sometimes never finishes rendering (seen right after a publish);
// loading it again helps.
const openUpdatePage = async (page, uuid, attempts = 3) => {
  for (let attempt = 1; ; attempt++) {
    await page.bringToFront()
    await page.goto(`${STORE}/en-US/developer/${config.dev}/apps/${uuid}/update`, { waitUntil: 'networkidle2' })
    await waitForCloudflare(page)
    await signInIfNeeded(page)
    await acceptCookies(page)
    try {
      await page.waitForSelector('#app-version', { timeout: 30_000 })
      return
    } catch (e) {
      if (attempt === attempts) throw e
      console.log(`Update page did not load, trying again (${attempt}/${attempts - 1})…`)
    }
  }
}

const latestVersion = (page) =>
  page.evaluate(() => document.body.innerText.match(/Latest app version: ([\d.]+)/)?.[1])

// Visible messages after submitting, for reporting a failure.
const messages = (page) => page.evaluate(() =>
  [...document.querySelectorAll('[role=alert], [role=status], [class*=error], [class*=success], [class*=alert], [class*=toast]')]
    .map((e) => e.innerText.trim()).filter(Boolean))

let lastSubmit = 0 // for spacing submissions by delayMs

// Returns true if the translation was published, false if it was skipped or failed.
const publish = async (page, uuid, code, dryRun) => {
  const { version } = config
  const file = `./releases/AboutTime-${code}.iq`
  if (!existsSync(file)) throw new Error(`${file} not found`)

  await openUpdatePage(page, uuid)
  const latest = await latestVersion(page)
  if (latest === version) {
    console.log(`Skipping ${code}: version ${latest} is already published`)
    return false
  }

  const input = await page.waitForSelector('input[type=file]')
  await input.uploadFile(file)
  await page.type('#app-version', version)
  const submit = await page.waitForSelector('::-p-xpath(//button[normalize-space()="Upload and publish"])')
  await page.waitForFunction((b) => !b.disabled, {}, submit)
  if (dryRun) {
    console.log(`Dry run: ${code} filled in (latest published: ${latest ?? 'unknown'}), not submitted`)
    return false
  }

  const wait = lastSubmit + delayMs - Date.now()
  if (wait > 0) {
    console.log(`Waiting ${Math.ceil(wait / 1_000)} s before submitting ${code}…`)
    await sleep(wait)
  }
  lastSubmit = Date.now()
  await submit.click()
  // After the upload the page shows the verified file's details ("Status: Verified")
  // or an error message.
  await page.waitForFunction(
    () => /Status:/.test(document.body.innerText) ||
      document.querySelector('[role=alert], [class*=error], [class*=danger]'),
    { timeout: PAGE_TIMEOUT_S * 1_000, polling: 500 })
  await page.waitForNetworkIdle().catch(() => {})
  const shown = await messages(page)

  // The store's latest version is what counts.
  try {
    await openUpdatePage(page, uuid)
  } catch {
    console.warn(`Submitted ${code}, but could not reload its update page to confirm. Check it in the store.`)
    return false
  }
  if (await latestVersion(page) === version) {
    console.log(`Published version ${version} of ${code}`)
    return true
  }
  console.warn(`Error publishing v. ${version} of ${code}${shown.length ? `:\n${shown.join('\n')}` : ''}`)
  return false
}

const { values: options, positionals: codes } = parseArgs({
  allowPositionals: true,
  options: {
    'dry-run': { type: 'boolean', default: false },
    delay: { type: 'string', default: String(config.publishDelay ?? 30) },
  },
})
const dryRun = options['dry-run']
const delayMs = Number(options.delay) * 1_000
if (!(delayMs >= 0)) throw new Error(`--delay must be a number of seconds, got '${options.delay}'`)

const translations = Object.entries(allTranslations)
  .filter(([, code]) => codes.length === 0 || codes.includes(code))

const browser = await startChrome()
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(PAGE_TIMEOUT_S * 1_000)
  page.on('dialog', (dialog) => dialog.accept()) // e.g. "leave this page?" after a dry run

  let count = 0
  for (const [uuid, code] of translations) {
    try {
      if (await publish(page, uuid, code, dryRun)) count++
    } catch (e) {
      throw new Error(`Error publishing v. ${config.version} of ${code} (at ${page.url()})`, { cause: e })
    }
  }
  console.log(`Published ${count} translation${count === 1 ? '' : 's'}.`)
  if (dryRun) await browser.disconnect() // leave the filled-in form visible
  else await browser.close()
} catch (e) {
  // Leave Chrome open on the failing page so it can be inspected.
  await browser.disconnect()
  console.error(`Chrome left open (DevTools port ${DEBUG_PORT}) on the page that failed.`)
  throw e
}
