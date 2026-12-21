const puppeteer = require('puppeteer')
const { spawn } = require('child_process')
const os = require('os')
const path = require('path')
const config = require('./config.js')
const allTranslations = require('./translations.json')

const PAGE_TIMEOUT_S = 120
// Use the real, installed Chrome (not Puppeteer's Chrome for Testing) with a
// persistent profile, and attach over the DevTools port instead of launching
// it through Puppeteer. This avoids the automation flags Cloudflare detects,
// and keeps the Cloudflare clearance and Garmin login cookies between runs.
const CHROME_PATH = config.chromePath || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE_DIR = config.chromeProfile || path.join(os.homedir(), '.cache', 'abouttime-publish-chrome')
const DEBUG_PORT = 9222

async function startChrome() {
  const chrome = spawn(CHROME_PATH, [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`, // Chrome 136+ refuses remote debugging on the default profile
    '--no-first-run',
    '--no-default-browser-check',
  ], { stdio: 'ignore', detached: true })
  chrome.unref()
  for (let i = 0; i < 50; i++) {
    try {
      return await puppeteer.connect({ browserURL: `http://127.0.0.1:${DEBUG_PORT}`, defaultViewport: null })
    } catch {
      await new Promise(r => setTimeout(r, 200))
    }
  }
  throw new Error('Could not connect to Chrome')
}

// If Cloudflare shows a challenge, give the user time to solve it by hand.
async function waitForCloudflare(page) {
  const isChallenge = () => /just a moment|attention required/i.test(document.title)
  if (await page.evaluate(isChallenge)) {
    console.log('Cloudflare challenge: solve it in the browser window…')
    await page.waitForFunction(`!(${isChallenge})()`, { timeout: 0 })
    await page.waitForNetworkIdle().catch(() => {})
  }
}

let translations = allTranslations
if (process.argv.length > 2) {
  const tk = process.argv.slice(2)
  translations = Object.fromEntries(Object.entries(allTranslations).filter((e) => tk.includes(e[1])))
}

const loginPage = 'https://apps.garmin.com/login';

(async () => {
  const browser = await startChrome()
  const page = await browser.newPage()
  page.setDefaultNavigationTimeout(PAGE_TIMEOUT_S * 1000)
  await page.goto(loginPage, {waitUntil: 'networkidle2'})
  await waitForCloudflare(page)

  await new Promise(r => setTimeout(r, 2 * 1000))
  const consentHandle = await page.$('#truste-consent-button')
  if (consentHandle) {
    await page.click('#truste-consent-button')
    await new Promise(r => setTimeout(r, 4 * 1000))
  }

  const elementHandle = await page.$('#gauth-widget-frame-gauth-widget')
  if (elementHandle) { // else assume we're authenticated
    const frame = await elementHandle.contentFrame()
    await frame.type('#username', config.username)
    await frame.type('#password', config.password)
    await Promise.all([page.waitForNavigation(), frame.click('#login-btn-signin')])
    await waitForCloudflare(page)
  }

  let counter = 0
  for (uuid in translations) {
    try {
      const url = `https://apps.garmin.com/en-US/developer/${config.dev}/apps/${uuid}/update`
      await page.goto(url, {waitUntil: 'networkidle2'})
      await waitForCloudflare(page)

      // page.$x was removed in Puppeteer 22
      const versionElement = await page.$('::-p-xpath(//span[contains(text(), "Latest app version: ")])')
      const versionText = versionElement && await page.evaluate(el => el.textContent, versionElement)
      if (versionText) {
        const match = versionText.match(/: ([\d\.]+)/)
        if (match[1] == config.version) {
          console.log(`Skipping ${translations[uuid]} ${versionText}`)
          continue;
        }
      }
      const input = await page.$('input[name=file]')
      await input.uploadFile(`./releases/AboutTime-${translations[uuid]}.iq`)
      await new Promise(r => setTimeout(r, 1 * 1000))
      await page.type('#app-version', config.version)
      await Promise.all([page.waitForNavigation(), page.click('button[name="submit"]')])
      await waitForCloudflare(page)

      const successtHandle = await page.$('.text-success')
      if (successtHandle) {
        console.log(`Published version ${config.version} of ${translations[uuid]}`)
        ++counter
      }
      else {
        console.warn(`Error publishing v. ${config.version} of ${translations[uuid]}`)
        const alertHandle = await page.$('.alert-danger')
        if (alertHandle) {
          let value = await page.evaluate(el => el.textContent, alertHandle)
          console.log(value)
        }
      }
    }
    catch(e) {
      console.error(`Error publishing v. ${config.version} of ${translations[uuid]}`)
      throw new Error(e)
    }
  }
  console.log(`Published ${counter} translation${counter != 1 ? 's' : ''}.`)
  await browser.close();
})()
