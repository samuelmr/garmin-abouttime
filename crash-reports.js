// Prints the crash reports (ERA) of the translations as JSON.
//
//   CIQ_KEYFILE=<developer key> node crash-reports.js [code...]   (no codes: all translations)

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import allTranslations from './translations.json' with { type: 'json' }

const run = promisify(execFile)
const key = process.env.CIQ_KEYFILE
if (!key) {
  console.error('Set CIQ_KEYFILE to the path of your developer key.')
  process.exit(1)
}

const codes = process.argv.slice(2)
const translations = Object.entries(allTranslations)
  .filter(([, code]) => codes.length === 0 || codes.includes(code))

const results = {}
for (const [uuid, code] of translations) {
  const { stdout, stderr } = await run('era', ['-a', uuid, '-k', key])
  if (stderr) console.warn(`era -a ${uuid}:`, stderr)
  results[code] = JSON.parse(stdout)
}
console.log(JSON.stringify(results, null, 1))
