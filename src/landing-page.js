import { builders } from './data/builders.js'

export function renderLandingPage() {
  return `
  <header class="site-header">
    <a class="brand" href="/" aria-label="LeanWebsite Startseite">
      <span class="brand-mark" aria-hidden="true">L</span>
      <span>LeanWebsite Studio</span>
    </a>
    <a class="header-link" href="#builder">Builder entdecken <span aria-hidden="true">↘</span></a>
  </header>

  <main>
    <section class="hero" aria-labelledby="hero-title">
      <div class="hero-copy">
        <p class="eyebrow"><span class="eyebrow-dot"></span> Einfach online gehen</p>
        <h1 id="hero-title">Deine Website.<br /><span>Dein Musik-Loop.</span></h1>
        <p class="hero-description">
          Wähle den Builder, der zu dir passt – für deinen Webauftritt oder deinen eigenen Sound.
        </p>
        <a class="primary-link" href="#builder">
          Passenden Builder finden <span aria-hidden="true">↓</span>
        </a>
      </div>
      <div class="hero-art" aria-hidden="true">
        <div class="art-orbit orbit-one"></div>
        <div class="art-orbit orbit-two"></div>
        <div class="art-sun"></div>
        <div class="art-panel">
          <div class="art-panel-top"><span></span><span></span><span></span></div>
          <div class="art-panel-content">
            <div class="art-line art-line-short"></div>
            <div class="art-line art-line-long"></div>
            <div class="art-preview">
              <div class="art-preview-block"></div>
              <div class="art-preview-copy">
                <span></span><span></span><span></span>
              </div>
            </div>
          </div>
        </div>
        <span class="art-label">Dein Auftritt, dein Anfang.</span>
      </div>
    </section>

    <section class="builder-section" id="builder" aria-labelledby="builder-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Finde deinen Einstieg</p>
          <h2 id="builder-title">Was möchtest du gestalten?</h2>
        </div>
        <p class="section-note">Drei Wege. Ein klarer Start.</p>
      </div>
      <div class="builder-grid" id="builder-list">${builders.map((builder, index) => `
        <a class="builder-card" data-builder-id="${builder.id}" href="${builder.url}">
          <span class="card-topline">
            <span class="card-number">0${index + 1}</span>
            <span class="card-icon" aria-hidden="true">${builder.icon}</span>
          </span>
          <span class="card-content">
            <span class="card-category">${builder.category}</span>
            <span class="card-title">${builder.name}</span>
            <span class="card-description">${builder.description}</span>
            ${builder.price ? `<span class="card-price">${builder.price}</span>` : ''}
          </span>
          <span class="card-bottom">
            <span class="card-audience">${builder.audience}</span>
            <span class="card-action">Auswählen <span aria-hidden="true">↗</span></span>
          </span>
        </a>`).join('')}
      </div>
    </section>

    <section class="closing-note" aria-label="Über LeanWebsite">
      <span class="closing-mark" aria-hidden="true">L</span>
      <p>Ein guter Anfang für deinen Webauftritt.</p>
    </section>
  </main>

  <footer class="site-footer">
    <a class="brand footer-brand" href="/" aria-label="LeanWebsite Startseite">
      <span class="brand-mark" aria-hidden="true">L</span>
      <span>LeanWebsite Studio</span>
    </a>
    <p></p>
    <nav class="site-footer-links" aria-label="Rechtliche Informationen">
      <a href="/datenschutz">Datenschutz</a>
      <a href="/widerruf">Widerruf</a>
      <a href="https://matthiasbrehm.de/impressum" target="_blank" rel="noopener noreferrer">Impressum</a>
      <a href="https://github.com/dubposse/leanwebsite/blob/main/LICENSING.md" target="_blank" rel="noopener noreferrer">Lizenz</a>
    </nav>
  </footer>
`
}