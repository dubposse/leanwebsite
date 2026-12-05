export const SEO_ORIGIN = 'https://leanwebsite-studio.matthiasbrehm.de'

export const SEO_PAGES = {
  '/': {
    title: 'LeanWebsite Studio – Deine Website. Dein Musik-Loop.',
    description: 'Erstelle deine eigene Website oder gestalte individuelle Musik-Loops mit Nutzungslizenz. Für Künstler, Selbstständige und Content Creator.',
  },
  '/builder/artist-band': {
    title: 'Artist & Band Website erstellen – LeanWebsite Studio',
    description: 'Gestalte eine eigene Website für deine Musik und Kunst mit Bio, Tracks, Gigs und Links.',
  },
  '/builder/business': {
    title: 'Business Website erstellen – LeanWebsite Studio',
    description: 'Erstelle eine Website für dein Unternehmen mit Leistungen, Kontaktinformationen und eigenem Design.',
  },
  '/builder/social-audio': {
    title: 'Social Audio: Musik-Loop erstellen – LeanWebsite Studio',
    description: 'Gestalte und höre deinen eigenen Musik-Loop für deine Inhalte. Beim Kauf erhältst du eine Nutzungslizenz.',
  },
  '/datenschutz': {
    title: 'Datenschutzerklärung – LeanWebsite Studio',
    description: 'Informationen zum Datenschutz und zur Verarbeitung personenbezogener Daten bei LeanWebsite Studio.',
  },
  '/widerruf': {
    title: 'Widerruf – LeanWebsite Studio',
    description: 'Informationen zum Widerrufsrecht und zum elektronischen Widerruf bei LeanWebsite Studio.',
  },
  '/musiknutzungsrechte': {
    title: 'Musiknutzungsrechte – Social Audio | LeanWebsite Studio',
    description: 'Die Musiknutzungsrechte für mit Social Audio erstellte Musik-Loops im Überblick.',
  },
}

export function seoOutputPath(path) {
  return path === '/' ? '/index.html' : `/seo${path}.html`
}

export function escapeSeoText(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

export function renderSeoMetadata(path, page) {
  const url = `${SEO_ORIGIN}${path}`
  return [
    `<title>${escapeSeoText(page.title)}</title>`,
    `<meta name="description" content="${escapeSeoText(page.description)}">`,
    `<link rel="canonical" href="${escapeSeoText(url)}">`,
    '<meta property="og:type" content="website">',
    `<meta property="og:title" content="${escapeSeoText(page.title)}">`,
    `<meta property="og:description" content="${escapeSeoText(page.description)}">`,
    `<meta property="og:url" content="${escapeSeoText(url)}">`,
  ].join('\n    ')
}

export const ORDER_SEO_METADATA = '<title>Bestellabschluss – LeanWebsite Studio</title>\n    <meta name="robots" content="noindex">'