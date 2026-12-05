import { defineConfig } from 'vite'
import { ORDER_SEO_METADATA, renderSeoMetadata, SEO_PAGES } from './shared/seo.js'
import { renderLandingPage } from './src/landing-page.js'

export default defineConfig({
  plugins: [{
    name: 'seo-development-html',
    transformIndexHtml(html, context) {
      if (!context.server) return html
      const pathname = new URL(context.originalUrl || '/', 'http://localhost').pathname.replace(/\/$/, '') || '/'
      const page = SEO_PAGES[pathname]
      const metadata = pathname === '/order/complete' ? ORDER_SEO_METADATA : renderSeoMetadata(page ? pathname : '/', page || SEO_PAGES['/'])
      const result = html.replace(/<!-- SEO:START -->[\s\S]*?<!-- SEO:END -->/, metadata)
      return pathname === '/' ? result.replace('<div id="app"></div>', `<div id="app">${renderLandingPage()}</div>`) : result
    },
  }],
})