import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { renderMarkdown } from '../src/markdown.js'

test('public music license renders the entire archived version using the existing legal page renderer', async () => {
  const markdown = await readFile(new URL('../shared/music-licenses/1.0.md', import.meta.url), 'utf8')
  const html = renderMarkdown(markdown)
  assert.match(html, /Social Audio – Musiknutzungsrechte/)
  for (let section = 1; section <= 11; section += 1) {
    assert.match(html, new RegExp(`§ ${section} –`))
  }
  assert.match(html, /href="mailto:kontakt@matthiasbrehm\.de"/)
  assert.match(html, /zeitlich und räumlich unbeschränktes Nutzungsrecht/)
})

test('music license page is routed and linked separately from website builder legal texts', async () => {
  const [main, page, builder, config] = await Promise.all([
    readFile(new URL('../src/main.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/music-license-page.js', import.meta.url), 'utf8'),
    readFile(new URL('../public/social-audio/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../vercel.json', import.meta.url), 'utf8').then(JSON.parse),
  ])
  assert.match(main, /path === '\/musiknutzungsrechte'/)
  assert.match(page, /music-licenses\/1\.0\.md\?raw/)
  assert.match(builder, /href="\/musiknutzungsrechte"/)
  assert.ok(config.rewrites.some(rule => rule.source === '/musiknutzungsrechte'))
  assert.ok(config.rewrites.some(rule => rule.source === '/musiknutzungsrechte/'))
})
