#!/usr/bin/env node
/**
 * The publish gate. Same job as the parent seed's: refuse to publish an output
 * that would 404, link nowhere, or leak the machine it was built on.
 */
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { readState } from './rotation-state.mjs'

const DIST = 'dist'
const failures = []
const notes = []
const fail = (check, detail) => failures.push({ check, detail })

const walk = async (dir) => {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else out.push(full)
  }
  return out
}

const readText = (file) => readFile(file, 'utf8').catch(() => '')
const files = await walk(DIST)
const rel = files.map((file) => relative(DIST, file))
const protectedPages = JSON.parse((await readText('protected/manifest.json')) || '{"pages":[]}').pages
const protectedRoutes = ['protected', ...protectedPages.map((page) => `protected/${page.slug}`)]

// 1. base path agrees with package.json homepage
const pkg = JSON.parse(await readText('package.json'))
const expectedBase = new URL(pkg.homepage).pathname
const indexHtml = await readText(join(DIST, 'index.html'))
if (!indexHtml.includes(`${expectedBase}assets/`)) {
  fail('base-path', `index.html does not load assets from ${expectedBase}assets/`)
}
if (!indexHtml.includes('FICTION / ANTI-PATTERN FIXTURE')) {
  fail('fiction', 'index.html does not label the Office as fiction / an anti-pattern fixture')
}

// 2. no placeholders, secrets or machine paths
const placeholder = /\b(?:TODO|FIXME|lorem ipsum)\b|example\.com/i
const secrets = [
  [/\/Users\/[A-Za-z0-9._-]+/, 'an absolute macOS home path'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS key id'],
  [/\b(?:password|secret|token)\s*[:=]\s*["'][^"']{8,}["']/i, 'a hardcoded credential'],
]
for (const file of rel.filter((name) => name.endsWith('.html'))) {
  const html = await readText(join(DIST, file))
  if (placeholder.test(html)) fail('placeholder', `${file} contains placeholder text`)
  for (const [pattern, what] of secrets) if (pattern.test(html)) fail('secret', `${file} contains ${what}`)
}
for (const file of rel.filter((name) => name.endsWith('.map'))) fail('sourcemap', `${file} is a source map`)

// 3. every page has its own shell, and the shell carries the page
const contentFiles = (await walk('src/content')).filter((file) => file.endsWith('.md'))
const routes = [
  ...new Set(contentFiles.map((file) => relative('src/content', file).split('/')[0])),
  ...contentFiles.map((file) => relative('src/content', file).replace(/\.md$/, '')),
  ...protectedRoutes,
]
for (const route of routes) {
  try {
    await access(join(DIST, route, 'index.html'))
  } catch {
    fail('route-shell', `dist/${route}/index.html is missing`)
  }
}
for (const route of ['index.html', '404.html']) {
  const html = await readText(join(DIST, route))
  if (!/<h1[\s>]/i.test(html)) fail('prerender', `dist/${route} has no <h1> in the initial HTML`)
}
for (const route of routes) {
  const html = await readText(join(DIST, route, 'index.html'))
  if (!/<h1[\s>]/i.test(html)) fail('prerender', `dist/${route}/index.html has no <h1>`)
}

// 4. internal links resolve
const known = new Set(['/', ...routes.map((route) => `/${route}`)])
const llms = await readText(join(DIST, 'llms.txt'))
if (!llms.includes('Fiction / anti-pattern fixture')) {
  fail('fiction', 'llms.txt does not label the Office as fiction / an anti-pattern fixture')
}
for (const file of contentFiles) {
  const source = await readText(file)
  for (const match of source.matchAll(/\]\((\/[^)\s]*)\)/g)) {
    const target = match[1].replace(/#.*$/, '').replace(/\/$/, '') || '/'
    if (!known.has(target)) fail('link', `${file} links to ${match[1]}, which is not a route`)
  }
}

// 5. llms.txt lists every page
for (const file of contentFiles) {
  const route = relative('src/content', file).replace(/\.md$/, '')
  const title = /^title:\s*(.+)$/m.exec(await readText(file))?.[1]?.trim().replace(/^["']|["']$/g, '')
  if (title && !llms.includes(title)) fail('llms', `${file} ("${title}") is not in llms.txt`)
  if (!llms.includes(`/${route}/`)) fail('llms', `${route} is not listed in llms.txt`)
}

// 6. the upstream rules are vendored, hashed, and overridden on the record
const { createHash } = await import('node:crypto')
const rules = await readText('upstream/rules.md')
const manifest = JSON.parse((await readText('upstream/manifest.json')) || 'null')
if (!rules) {
  fail('rules', 'upstream/rules.md is missing — run node scripts/sync-upstream.mjs')
} else {
  const ids = new Set([...rules.matchAll(/^- (RULES-\d+):/gm)].map((match) => match[1]))
  if (!ids.size) fail('rules', 'upstream/rules.md defines no rules')
  if (!manifest) {
    fail('rules', 'upstream/manifest.json is missing')
  } else {
    const hash = createHash('sha256').update(rules).digest('hex')
    if (hash !== manifest.sha256) fail('rules', 'upstream/rules.md does not match its manifest hash')
  }
  const overrides = await readText('upstream/overrides.md')
  for (const match of overrides.matchAll(/^- (RULES-\d+):\s*(.+)$/gm)) {
    if (!ids.has(match[1])) fail('rules', `override names ${match[1]}, which upstream does not define`)
    if (match[2].trim().length < 20) fail('rules', `override for ${match[1]} has no reason`)
  }
  if (!(await readText(join(DIST, 'rules.md')))) fail('rules', 'dist/rules.md is not published')
}

// 7. protected pages are sealed, and their plaintext is nowhere in the build
const privateDir = 'private/pages'
const privateFiles = (await walk(privateDir)).filter((file) => file.endsWith('.md'))
const slugOf = (file) => relative(privateDir, file).replace(/\.md$/, '')
const manifestSlugs = protectedPages.map((page) => page.slug).sort()
const sourceSlugs = privateFiles.map(slugOf).sort()
if (manifestSlugs.join() !== sourceSlugs.join()) {
  fail('protected', 'protected/manifest.json does not match private/pages/ — run node scripts/protected-manifest.mjs')
}
if (!(await readText('keys/zb-public.pem')).includes('BEGIN PUBLIC KEY')) {
  fail('protected', 'keys/zb-public.pem is missing')
}
const mirroredKey = await readText(join(DIST, 'protected', 'zb-private-key.pem'))
if (!mirroredKey.includes('BEGIN PRIVATE KEY')) {
  fail('protected', 'dist/protected/zb-private-key.pem is missing — the unlock button will not work')
} else {
  const { createPrivateKey, createPublicKey } = await import('node:crypto')
  const derived = createPublicKey(createPrivateKey(mirroredKey))
    .export({ type: 'spki', format: 'pem' })
    .trim()
  if (derived !== (await readText('keys/zb-public.pem')).trim()) {
    fail('protected', 'the mirrored key does not match keys/zb-public.pem')
  }
}
for (const page of protectedPages) {
  const source = await readText(join(privateDir, `${page.slug}.md`))
  const title = /^title:\s*(.+)$/m.exec(source)?.[1]?.trim().replace(/^["']|["']$/g, '')
  if (title !== page.title) fail('protected', `manifest title for ${page.slug} does not match its source`)
  if (!(await readText(join(DIST, 'protected', `${page.slug}.json`)))) {
    fail('protected', `dist/protected/${page.slug}.json is missing — run node scripts/protect.mjs`)
  }
}

const builtText = (
  await Promise.all(
    rel
      .filter((file) => /\.(?:html|js|json|txt|xml)$/.test(file))
      .map((file) => readText(join(DIST, file))),
  )
).join('\n')
for (const file of privateFiles) {
  const source = await readText(file)
  const body = source.replace(/^---[\s\S]*?---\r?\n/, '')
  const sample = body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 40 && !line.startsWith('-'))
    .slice(0, 3)
  for (const line of sample) {
    if (builtText.includes(line)) {
      fail('protected', `${file} leaks plaintext into the build: "${line.slice(0, 48)}…"`)
    }
  }
}

// 8. the rotation record is served, and it is the ledger's state
// The seed decides its updates from `upstream/rotations.jsonl`. Publishing that
// decision is what makes "this seed manages its own updates" checkable rather
// than asserted, and comparing it here means the page and the ledger cannot
// disagree about the rung.
const ledger = readState()
const published = JSON.parse((await readText(join(DIST, 'rotations.json'))) || 'null')
if (!published) {
  fail('rotation', 'dist/rotations.json is not published — the build did not copy the record')
} else {
  if (published.state !== ledger.state) {
    fail('rotation', `the site publishes ${published.state} while the ledger derives ${ledger.state}`)
  }
  if ((published.head ?? null) !== (ledger.head ?? null)) {
    fail('rotation', `the site publishes head ${published.head ?? 'none'} while the ledger is at ${ledger.head ?? 'none'}`)
  }
  if (published.rotations !== ledger.rotations) {
    fail('rotation', `the site publishes ${published.rotations} rotation(s) while the ledger holds ${ledger.rotations}`)
  }
  if (ledger.gaps.length) fail('rotation', `the id sequence has a gap: ${ledger.gaps.join(', ')}`)
}

// 9. size sanity
const total = (await Promise.all(files.map(async (file) => (await stat(file)).size))).reduce((a, b) => a + b, 0)
if (total > 8 * 1024 * 1024) fail('size', `dist/ is ${(total / 1024 / 1024).toFixed(1)}MB, over 8MB`)
notes.push(`${rel.length} files, ${(total / 1024).toFixed(0)}KB total`)

if (failures.length) {
  console.error('guard: refused to publish\n')
  for (const { check, detail } of failures) console.error(`  [${check}] ${detail}`)
  console.error('\nNothing was published. Fix the checks above and rebuild.')
  process.exit(1)
}

console.log(`guard: clean — ${notes.join(' · ')}`)
