import licenseMarkdown from '../shared/music-licenses/1.0.md?raw'
import { SEO_PAGES } from '../shared/seo.js'
import { renderMarkdown } from './markdown.js'

export function renderMusicLicensePage(app) {
  document.title = SEO_PAGES['/musiknutzungsrechte'].title
  app.classList.remove('app-builder', 'business-builder')
  app.innerHTML = `
    <div class="privacy-page">
      <header class="site-header">
        <a class="brand" href="/" aria-label="LeanWebsite Startseite">
          <span class="brand-mark" aria-hidden="true">L</span>
          <span>LeanWebsite</span>
        </a>
        <a class="header-link" href="/builder/social-audio">Zum Social Audio Builder <span aria-hidden="true">↗</span></a>
      </header>
      <main class="privacy-content">
        <article class="privacy-document">
          ${renderMarkdown(licenseMarkdown)}
        </article>
      </main>
      <footer class="site-footer">
        <a class="brand footer-brand" href="/" aria-label="LeanWebsite Startseite">
          <span class="brand-mark" aria-hidden="true">L</span>
          <span>LeanWebsite</span>
        </a>
        <nav class="privacy-footer-links" aria-label="Rechtliche Informationen">
          <a href="https://matthiasbrehm.de/impressum" target="_blank" rel="noopener noreferrer">Impressum</a>
          <a href="/datenschutz">Datenschutzerklärung</a>
          <a href="/widerruf">Widerruf</a>
          <a href="/musiknutzungsrechte" aria-current="page">Musiknutzungsrechte</a>
          <a href="https://github.com/dubposse/leanwebsite/blob/main/LICENSING.md" target="_blank" rel="noopener noreferrer">Softwarelizenz</a>
        </nav>
      </footer>
    </div>
  `
}
