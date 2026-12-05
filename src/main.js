import './style.css'
import { renderLandingPage } from './landing-page.js'
import { renderArtistBandBuilder } from './artist-band-builder.js'
import { renderBusinessBuilder } from './business-builder.js'
import { renderSocialAudioBuilder } from './social-audio-builder.js'
import { renderOrderComplete } from './order-complete.js'
import { renderPrivacyPolicyPage } from './privacy-policy-page.js'
import { renderWithdrawalPage } from './withdrawal-page.js'
import { renderMusicLicensePage } from './music-license-page.js'

const app = document.querySelector('#app')
const path = window.location.pathname.replace(/\/$/, '')

if (path === '/datenschutz') {
  renderPrivacyPolicyPage(app)
} else if (path === '/widerruf') {
  renderWithdrawalPage(app)
} else if (path === '/musiknutzungsrechte') {
  renderMusicLicensePage(app)
} else if (path === '/builder/artist-band') {
  renderArtistBandBuilder(app)
} else if (path === '/builder/business') {
  renderBusinessBuilder(app)
} else if (path === '/builder/social-audio') {
  renderSocialAudioBuilder(app)
} else if (path === '/order/complete') {
  renderOrderComplete(app)
} else {
  if (!app.hasChildNodes()) app.innerHTML = renderLandingPage()
}
