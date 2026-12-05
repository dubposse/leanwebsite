import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { escapeSeoText, ORDER_SEO_METADATA, renderSeoMetadata, SEO_ORIGIN, SEO_PAGES, seoOutputPath } from '../shared/seo.js'
import { renderLandingPage } from '../src/landing-page.js'

const outputDirectory = process.argv[2] || 'dist'
const template = await readFile(join(outputDirectory, 'index.html'), 'utf8')
const metadataBlock = /<!-- SEO:START -->[\s\S]*?<!-- SEO:END -->/g
const appPlaceholder = '<div id="app"></div>'

if ([...template.matchAll(metadataBlock)].length !== 1 || template.split(appPlaceholder).length !== 2) {
  throw new Error('The built HTML must contain one SEO block and one app placeholder.')
}

for (const [path, page] of Object.entries(SEO_PAGES)) {
  const output = join(outputDirectory, seoOutputPath(path).slice(1))
  const previewRobots = process.env.VERCEL_ENV === 'preview' ? '\n    <meta name="robots" content="noindex">' : ''
  const content = template.replace(metadataBlock, renderSeoMetadata(path, page) + previewRobots)
  const html = path === '/' ? content.replace(appPlaceholder, `<div id="app">${renderLandingPage()}</div>`) : content
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, html)
}

const orderOutput = join(outputDirectory, 'seo/order-complete.html')
await writeFile(orderOutput, template.replace(metadataBlock, ORDER_SEO_METADATA))

const urls = Object.keys(SEO_PAGES).map(path => `  <url><loc>${escapeSeoText(`${SEO_ORIGIN}${path}`)}</loc></url>`).join('\n')
await writeFile(join(outputDirectory, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`)