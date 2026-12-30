/**
 * First visit: one line on what this is and one tap to the ISS over the visitor's sky.
 * Closed for good once dismissed (remembered in this browser). A link with ?sky=<city> skips it
 * and opens the Sky tab on that sample city instead.
 */
import { $, DEMO, store } from '../core.js';
import { SAMPLE_CITIES, sampleCity } from '../sky-plan.js';
import { leadWithIss, locateMe, renderSky, skyObserver, useSample } from '../sky.js';
import { openPanel, showTab } from './panels.js';

const SEEN = 'introSeen';
const OWN_SKY_LABEL = 'See the ISS from your sky';
const SAMPLE_LABEL = 'See the ISS over Chennai (sample)';

function openSky() {
  showTab('sky');
  renderSky();
  openPanel('left');
}

function closeIntro() {
  store.set(SEEN, true);
  $('intro')?.remove();
}

/* True when this site may already read the location, so asking shows no prompt. Never prompts itself. */
async function locationGranted() {
  try {
    return (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted';
  } catch {
    return false;
  }
}

/* The visitor's own sky when the location is already shared or allowed, else Chennai as a labelled sample. */
async function seeTheIss() {
  closeIntro();
  leadWithIss();
  if (skyObserver()) { openSky(); return; }
  if (await locationGranted()) {
    openSky();
    try {
      await locateMe();
      return;
    } catch {
      /* fall back to the sample below */
    }
  }
  useSample({ id: 'chennai', ...SAMPLE_CITIES.chennai });
  openSky();
}

function showIntro() {
  const box = document.createElement('section');
  box.id = 'intro';
  box.className = 'intro';
  box.setAttribute('aria-labelledby', 'introText');
  box.innerHTML = `
    <button class="intro-close" type="button" data-intro="close" aria-label="Close">&times;</button>
    <p class="intro-text" id="introText"><b>OSI</b> is a live globe of disasters, flights and satellites, with flood and cyclone alerts for Tamil Nadu.</p>
    <div class="intro-actions">
      <button class="btn on intro-go" type="button" data-intro="iss">${OWN_SKY_LABEL}</button>
      <button class="btn" type="button" data-intro="close">Explore the globe</button>
    </div>`;
  /* Escape closes the card only when the keyboard is in it, not while typing elsewhere. */
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeIntro(); });
  box.addEventListener('click', (e) => {
    const action = e.target.closest('[data-intro]')?.dataset.intro;
    if (action === 'iss') seeTheIss();
    else if (action === 'close') closeIntro();
  });
  $('topbar').after(box);
  /* The button promises the visitor's own sky only when that is what it will show. */
  const go = box.querySelector('[data-intro=iss]');
  if (!skyObserver()) {
    go.textContent = SAMPLE_LABEL;
    locationGranted().then((ok) => { if (ok && go.isConnected) go.textContent = OWN_SKY_LABEL; });
  }
}

/** Runs this module's start-up code; index.js calls every module's init in order. */
export function init() {
  if (DEMO) return;
  const city = sampleCity(location.search);
  if (city) {
    useSample(city);
    openSky();
    return;
  }
  if (!store.get(SEEN, false)) showIntro();
}
