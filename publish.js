// Publishes the built translations to the Connect IQ store.
//
//   node publish.js [code...]   (no codes: all translations)

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import puppeteer from 'puppeteer'
import config from './config.js'
import allTranslations from './translations.json' with { type: 'json' }

const PAGE_TIMEOUT_S = 120
const LOGIN_PAGE = 'https://apps.garmin.com/login'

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

const textOf = (handle) => handle?.evaluate((el) => el.textContent)

const login = async (page) => {
  await page.goto(LOGIN_PAGE, { waitUntil: 'networkidle2' })
  await waitForCloudflare(page)
  await sleep(2_000)

  const consent = await page.$('#truste-consent-button')
  if (consent) {
    await consent.click()
    await sleep(4_000)
  }

  const widget = await page.$('#gauth-widget-frame-gauth-widget')
  if (!widget) return // already authenticated

  const frame = await widget.contentFrame()
  await frame.type('#username', config.username)
  await frame.type('#password', config.password)
  await Promise.all([page.waitForNavigation(), frame.click('#login-btn-signin')])
  await waitForCloudflare(page)
}

// Returns true if the translation was published, false if it was skipped or failed.
const publish = async (page, uuid, code) => {
  const { dev, version } = config
  await page.goto(`https://apps.garmin.com/en-US/developer/${dev}/apps/${uuid}/update`, { waitUntil: 'networkidle2' })
  await waitForCloudflare(page)

  const versionText = await textOf(await page.$('::-p-xpath(//span[contains(text(), "Latest app version: ")])'))
  if (versionText?.match(/: ([\d.]+)/)?.[1] === version) {
    console.log(`Skipping ${code} ${versionText}`)
    return false
  }

  const input = await page.$('input[name=file]')
  await input.uploadFile(`./releases/AboutTime-${code}.iq`)
  await sleep(1_000)
  await page.type('#app-version', version)
  await Promise.all([page.waitForNavigation(), page.click('button[name="submit"]')])
  await waitForCloudflare(page)

  if (await page.$('.text-success')) {
    console.log(`Published version ${version} of ${code}`)
    return true
  }
  console.warn(`Error publishing v. ${version} of ${code}`)
  const alert = await textOf(await page.$('.alert-danger'))
  if (alert) console.log(alert)
  return false
}

const codes = process.argv.slice(2)
const translations = Object.entries(allTranslations)
  .filter(([, code]) => codes.length === 0 || codes.includes(code))

const browser = await startChrome()
try {
  const page = await browser.newPage()
  page.setDefaultNavigationTimeout(PAGE_TIMEOUT_S * 1_000)
  await login(page)

  let count = 0
  for (const [uuid, code] of translations) {
    try {
      if (await publish(page, uuid, code)) count++
    } catch (e) {
      throw new Error(`Error publishing v. ${config.version} of ${code}`, { cause: e })
    }
  }
  console.log(`Published ${count} translation${count === 1 ? '' : 's'}.`)
} finally {
  await browser.close()
}
