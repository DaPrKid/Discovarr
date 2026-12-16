import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const constantPath = resolve(root, 'src/constants.js')
const packagePath = resolve(root, 'package.json')
const readmePath = resolve(root, 'README.md')
const templatePath = resolve(root, 'templates/discovarr.xml')

const SEMVER = /^\d+\.\d+\.\d+$/

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function currentVersion() {
  const source = readFileSync(constantPath, 'utf8')
  const match = source.match(/export const APP_VERSION = '([^']+)'/)
  if (!match) throw new Error('APP_VERSION was not found in src/constants.js')
  return match[1]
}

function nextVersion(current, spec) {
  if (SEMVER.test(spec)) return spec

  const [major, minor, patch] = current.split('.').map(Number)
  if (spec === 'major') return `${major + 1}.0.0`
  if (spec === 'minor') return `${major}.${minor + 1}.0`
  if (spec === 'patch') return `${major}.${minor}.${patch + 1}`
  throw new Error(`Unknown version "${spec}". Use patch, minor, major or x.y.z.`)
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function check() {
  const version = currentVersion()
  const pkg = readJson(packagePath)
  if (pkg.version !== version) {
    throw new Error(`package.json is ${pkg.version}, but src/constants.js is ${version}`)
  }

  const template = readFileSync(templatePath, 'utf8')
  if (!template.includes(`<Changes>${version}: `)) {
    throw new Error(`templates/discovarr.xml has no Changes entry for ${version}`)
  }

  console.log(`Version ${version} is in sync`)
  return version
}

function release(spec, note) {
  const previous = check()
  const version = nextVersion(previous, spec)
  if (version === previous) throw new Error(`Version ${version} is already current`)

  const constantSource = readFileSync(constantPath, 'utf8')
  writeFileSync(
    constantPath,
    constantSource.replace(
      /export const APP_VERSION = '[^']+'/,
      `export const APP_VERSION = '${version}'`
    )
  )

  const pkg = readJson(packagePath)
  pkg.version = version
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)

  // README install commands carry the current version. Historical notes that
  // name an older release ("2.0.0 adds...") are left as written.
  const readme = readFileSync(readmePath, 'utf8')
  writeFileSync(readmePath, readme.replaceAll(`/discovarr:${previous}`, `/discovarr:${version}`))

  let template = readFileSync(templatePath, 'utf8')
  const day = new Date().toISOString().slice(0, 10)
  template = template.replace(/<Date>[^<]*<\/Date>/, `<Date>${day}</Date>`)
  const summary = xmlEscape(note?.trim() || 'See GitHub releases for details.')
  template = template.replace(
    `<Changes>${previous}: `,
    `<Changes>${version}: ${summary}; ${previous}: `
  )
  writeFileSync(templatePath, template)

  if (process.env.GITHUB_ENV) {
    appendFileSync(process.env.GITHUB_ENV, `RELEASED_VERSION=${version}\n`)
  }
  console.log(`Released ${version}`)
}

const args = process.argv.slice(2)
try {
  if (args[0] === '--check') check()
  else release(args[0] ?? 'patch', args[1] ?? '')
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
