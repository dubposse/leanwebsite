import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { escapeSeoText, SEO_ORIGIN, SEO_PAGES, seoOutputPath } from '../shared/seo.js'
import { builders } from '../src/data/builders.js'

const root = new URL('..', import.meta.url)
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'))
const expectedPaths = ['/', '/builder/artist-band', '/builder/business', '/builder/social-audio', '/datenschutz', '/widerruf', '/musiknutzungsrechte']
let temporaryDirectory
let productionDirectory
let previewDirectory

before(() => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'leanwebsite-seo-'))
  const rawDirectory = join(temporaryDirectory, 'raw')
  productionDirectory = join(temporaryDirectory, 'production')
  previewDirectory = join(temporaryDirectory, 'preview')
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', rawDirectory, '--emptyOutDir'], { cwd: root, stdio: 'pipe' })
  cpSync(rawDirectory, productionDirectory, { recursive: true })
  cpSync(rawDirectory, previewDirectory, { recursive: true })
  for (const [directory, environment] of [[productionDirectory, 'production'], [previewDirectory, 'preview']]) {
    execFileSync(process.execPath, ['scripts/build-seo.js', directory], { cwd: root, env: { ...process.env, VERCEL_ENV: environment }, stdio: 'pipe' })
  }
})

after(() => {
  if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true })
})

function readOutput(directory, path) {
  return readFileSync(join(directory, path.slice(1)), 'utf8')
}

function count(html, pattern) {
  return [...html.matchAll(pattern)].length
}

describe('static SEO output', () => {
  it('generates one complete, consistent set of metadata for each public page', () => {
    assert.deepEqual(Object.keys(SEO_PAGES), expectedPaths)
    for (const [path, page] of Object.entries(SEO_PAGES)) {
      const html = readOutput(productionDirectory, seoOutputPath(path))
      const canonical = `${SEO_ORIGIN}${path}`
      assert.equal(count(html, /<title\b/gi), 1, path)
      assert.equal(count(html, /<meta\s+name="description"/gi), 1, path)
      assert.equal(count(html, /<link\s+rel="canonical"/gi), 1, path)
      for (const property of ['type', 'title', 'description', 'url']) {
        assert.equal(count(html, new RegExp(`<meta\\s+property="og:${property}"`, 'gi')), 1, `${path}: ${property}`)
      }
      assert.ok(html.includes(`<title>${escapeSeoText(page.title)}</title>`), path)
      assert.ok(html.includes(`<meta name="description" content="${escapeSeoText(page.description)}">`), path)
      assert.ok(html.includes(`<link rel="canonical" href="${canonical}">`), path)
      assert.ok(html.includes(`<meta property="og:type" content="website">`), path)
      assert.ok(html.includes(`<meta property="og:title" content="${escapeSeoText(page.title)}">`), path)
      assert.ok(html.includes(`<meta property="og:description" content="${escapeSeoText(page.description)}">`), path)
      assert.ok(html.includes(`<meta property="og:url" content="${canonical}">`), path)
      assert.doesNotMatch(html, /<meta name="robots" content="noindex">/)
      assert.match(readOutput(previewDirectory, seoOutputPath(path)), /<meta name="robots" content="noindex">/)
    }
  })

  it('lists only public canonical URLs in the sitemap', () => {
    const sitemap = readOutput(productionDirectory, '/sitemap.xml')
    const urls = [...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1])
    assert.deepEqual(urls, expectedPaths.map(path => `${SEO_ORIGIN}${path}`))
    assert.doesNotMatch(sitemap, /\/seo\/|\/order\/complete/)
  })

  it('includes the real builder links in the initial landing HTML', () => {
    const html = readOutput(productionDirectory, '/index.html')
    const cardLinks = [...html.matchAll(/<a class="builder-card" data-builder-id="([^"]+)" href="([^"]+)">/g)]
    assert.deepEqual(cardLinks.map(match => [match[1], match[2]]), builders.map(builder => [builder.id, builder.url]))
    assert.equal(cardLinks.length, 3)
    assert.doesNotMatch(html, /aria-pressed|selection-status|Builder öffnen|<button[^>]*class="builder-card"/)
    assert.match(html, /<h1 id="hero-title">/)
  })

  it('keeps order completion out of the index without a homepage canonical', () => {
    for (const directory of [productionDirectory, previewDirectory]) {
      const html = readOutput(directory, '/seo/order-complete.html')
      assert.match(html, /<meta name="robots" content="noindex">/)
      assert.doesNotMatch(html, /rel="canonical"|property="og:url"/)
    }
  })
})

describe('Vercel SEO routing', () => {
  it('rewrites both forms of every public route to its generated file', () => {
    for (const path of expectedPaths.filter(path => path !== '/')) {
      for (const source of [path, `${path}/`]) {
        assert.ok(vercel.rewrites.some(rule => rule.source === source && rule.destination === seoOutputPath(path)), source)
      }
    }
    for (const source of ['/order/complete', '/order/complete/']) {
      assert.ok(vercel.rewrites.some(rule => rule.source === source && rule.destination === '/seo/order-complete.html'), source)
    }
  })

  it('excludes non-production hosts and sensitive or technical paths', () => {
    const headerRule = vercel.headers.find(rule => rule.source === '/(.*)' && rule.missing?.[0]?.type === 'host')
    assert.ok(headerRule)
    assert.ok(headerRule.headers.some(header => header.key.toLowerCase() === 'x-robots-tag' && header.value === 'noindex'))
    const productionHost = new RegExp(`^${headerRule.missing[0].value}$`)
    assert.match('leanwebsite-studio.matthiasbrehm.de', productionHost)
    assert.doesNotMatch('preview.vercel.app', productionHost)
    assert.doesNotMatch('staging.example.com', productionHost)
    assert.doesNotMatch('leanwebsite-studioXmatthiasbrehm.de', productionHost)
    for (const path of ['/seo/:path*', '/order/complete', '/order/complete/', '/social-audio/index.html', '/social-audio', '/social-audio/']) {
      assert.ok(vercel.headers.some(rule => rule.source === path && rule.headers.some(header => header.key.toLowerCase() === 'x-robots-tag' && header.value === 'noindex')), path)
    }
    for (const search of ['?checkout=success&builder=business', '?checkout=cancelled&builder=social-audio']) {
      assert.equal(new URL(`/order/complete${search}`, SEO_ORIGIN).pathname, '/order/complete')
    }
  })
})