"use strict";

const SAMPLE_RATE = 44100;
const DURATION = 8;
const STEP = 0.125;
const CEILING = 10 ** (-1 / 20);
const kits = {
  punchy: { kick: "kick/Kick 1.wav", snare: "clap/Clap Hall.wav", hat: "hihat/HH.wav" },
  soft: { kick: "kick/Sub_aroun.wav", snare: "snare/Snare 2.wav", hat: "hihat/dbh_sha.wav" },
  analog: { kick: "kick/Kick 2.wav", snare: "snare/Snare 1.wav", hat: "hihat/808_attac.wav" },
  digital: { kick: "kick/Snappy_B.wav", snare: "clap/SnClapRSanal.wav", hat: "hihat/ChicHatswav.wav" },
  lofi: { kick: "kick/Sub_nonon.wav", snare: "snare/dh_desert.wav", hat: "hihat/th_dirtya.wav" },
  clean: { kick: "kick/Sub_offer.wav", snare: "snare/dh_disco.wav", hat: "hihat/dbh_slope.wav" }
};
const melodySounds = Object.fromEntries([
    ["BabyDoctor.wav", 36, 0], ["AtlPcC5.wav", 72], ["BaliOrC4.wav", 60], ["FmDanceF1.wav", 29],
    ["BriAG1C2.wav", 36], ["ChordSiD4.wav", 62], ["CleanGtC2.wav", 36],
    ["CoBaz2C1.wav", 24], ["DigiEnsA2.wav", 45],
    ["FmBaz1C0.wav", 12], ["FmBaz2C1.wav", 24],
    ["HousOrgB0.wav", 23], ["JazOrgB0.wav", 23],
    ["Mono EP V-Dist G1.aif", 31],
    ["MuteGt2C1.wav", 24], ["OanniKnock.wav", 60], ["MetoneF0.wav", 17],
    ["RezBaz1F0.wav", 17], ["SinBazC0.wav", 12],
    ["SweEP1C3.wav", 60], ["SynOrgB0.wav", 23], ["TablaG4.wav", 67],
    ["TGunC2.wav", 36], ["Timpa1G4.wav", 67], ["Timpa2D5.wav", 74], ["TrumpC3.wav", 48], ["TyphC3.wav", 48],
    ["Uniglide G long.wav", 31], ["ViolinC3.wav", 48], ["Wigg.wav", 60]
  ].map(([name, root, transpose = 0]) => [name, {
    label: name,
    sample: `/social-audio/drum-supply/keys/${name.replace(/\.aif$/, ".wav")}${name === "SynOrgB0.wav" ? "?v=2" : ""}`,
    root,
    transpose
  }]));
const rhythms = {
  bounce: {
    root: 45, scale: [0, 3, 5, 7, 10, 12],
    kick: [0, 6, 10, 16, 22, 26], snare: [4, 12, 20, 28],
    hat: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30],
    extras: [3, 7, 11, 15, 19, 23, 27, 31],
    bass: [0, 6, 10, 16, 22, 26], notes: [0, 2, 4, 3, 2, 5, 4, 1]
  },
  flow: {
    root: 41, scale: [0, 3, 5, 7, 10, 12], melodyOffset: 1, melodyLength: 0.4,
    kick: [0, 7, 14, 16, 23, 30], snare: [4, 12, 20, 28],
    hat: [0, 3, 6, 8, 11, 14, 16, 19, 22, 24, 27, 30], extras: [7, 15, 23, 31],
    bass: [0, 7, 14, 16, 23, 30], notes: [0, 3, 2, 4, 3, 2, 1, 0]
  },
  rush: {
    root: 43, scale: [0, 2, 3, 7, 10, 12],
    kick: [0, 6, 8, 14, 16, 22, 24, 30], snare: [4, 12, 20, 28],
    hat: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30], extras: [3, 7, 11, 15, 19, 23, 27, 31],
    bass: [0, 4, 6, 8, 14, 16, 20, 22, 24, 30], notes: [0, 4, 2, 5, 3, 4, 2, 1]
  },
  house: {
    root: 45, scale: [0, 3, 5, 7, 10, 12],
    kick: [0, 4, 8, 12, 16, 20, 24, 28], snare: [4, 12, 20, 28],
    hat: [2, 6, 10, 14, 18, 22, 26, 30], extras: [3, 7, 11, 15, 19, 23, 27, 31],
    bass: [2, 6, 10, 14, 18, 22, 26, 30], notes: [0, 2, 3, 4, 0, 2, 5, 4]
  },
  trap: {
    root: 41, scale: [0, 3, 5, 7, 10, 12], melodyLength: 0.35,
    kick: [0, 6, 11, 16, 22, 27, 30], snare: [8, 24],
    hat: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 30], extras: [],
    bass: [0, 6, 11, 16, 22, 27, 30], notes: [0, 4, 3, 1, 0, 2, 4, 3],
    hatRolls: [{ bar: 0, step: 7 }, { bar: 1, step: 31 }]
  },
  breakbeat: {
    root: 43, scale: [0, 3, 5, 7, 10, 12],
    kick: [0, 6, 11, 16, 22, 25, 30], snare: [4, 12, 19, 28],
    hat: [0, 2, 5, 6, 8, 10, 13, 14, 16, 18, 21, 22, 24, 26, 29, 30], extras: [3, 7, 15, 23, 27, 31],
    bass: [0, 6, 11, 16, 22, 25, 30], notes: [0, 3, 2, 4, 1, 3, 5, 2]
  },
  afro: {
    root: 48, scale: [0, 2, 4, 7, 9, 12], melodyOffset: 1,
    kick: [0, 6, 10, 16, 22, 27], snare: [4, 11, 20, 27],
    hat: [0, 3, 6, 8, 11, 14, 16, 19, 22, 24, 27, 30], extras: [2, 7, 15, 18, 23, 31],
    bass: [0, 6, 10, 16, 22, 27], notes: [0, 2, 4, 2, 3, 1, 4, 2]
  },
  garage: {
    root: 45, scale: [0, 2, 3, 7, 10, 12], melodyOffset: 1,
    kick: [0, 6, 10, 15, 16, 22, 26, 31], snare: [4, 12, 20, 28],
    hat: [0, 2, 3, 6, 8, 10, 11, 14, 16, 18, 19, 22, 24, 26, 27, 30], extras: [5, 7, 13, 15, 21, 23, 29, 31],
    bass: [0, 6, 10, 15, 16, 22, 26, 30], notes: [0, 3, 1, 4, 2, 3, 5, 1]
  },
  jersey: {
    root: 45, scale: [0, 3, 5, 7, 10, 12],
    kick: [0, 4, 8, 11, 14, 16, 20, 24, 27, 30], snare: [4, 12, 20, 28],
    hat: [2, 6, 10, 14, 18, 22, 26, 30], extras: [3, 7, 15, 19, 23, 31],
    bass: [0, 8, 11, 14, 16, 24, 27, 30], notes: [0, 3, 2, 4, 0, 3, 5, 2]
  },
  dembow: {
    root: 45, scale: [0, 2, 3, 7, 10, 12],
    kick: [0, 4, 8, 12, 16, 20, 24, 28], snare: [3, 6, 11, 14, 19, 22, 27, 30],
    hat: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30], extras: [5, 13, 21, 29],
    bass: [0, 6, 8, 14, 16, 22, 24, 30], notes: [0, 2, 3, 4, 0, 3, 2, 1]
  }
};

const rhythmFamilies = {
  bounce: { symbol: "◒", kicks: [[0, 10, 16, 26], [0, 7, 10, 16, 23, 27], [0, 6, 10, 14, 16, 22, 26, 30]] },
  flow: { symbol: "≈", kicks: [[0, 14, 16, 30], [0, 6, 15, 16, 24, 30], [0, 7, 10, 14, 16, 23, 26, 30]] },
  rush: { symbol: "»", kicks: [[0, 8, 16, 24], [0, 7, 10, 16, 23, 26, 30], [0, 4, 6, 8, 14, 16, 20, 22, 24, 30]] },
  house: { symbol: "◆", kicks: [[0, 8, 16, 24], [0, 4, 8, 14, 16, 20, 24, 30], [0, 4, 7, 8, 12, 16, 20, 23, 24, 28]] },
  trap: { symbol: "☾", kicks: [[0, 11, 16, 27], [0, 5, 10, 16, 19, 26, 30], [0, 6, 11, 14, 16, 19, 22, 27, 30]] },
  breakbeat: { symbol: "↯", kicks: [[0, 11, 16, 25], [0, 7, 10, 16, 23, 27], [0, 6, 10, 11, 16, 22, 25, 30]] },
  afro: { symbol: "☀", kicks: [[0, 10, 16, 27], [0, 7, 11, 16, 23, 26], [0, 6, 10, 14, 16, 22, 27, 30]] },
  garage: { symbol: "◇", kicks: [[0, 10, 16, 26], [0, 7, 11, 15, 16, 23, 27, 31], [0, 6, 10, 14, 15, 16, 22, 26, 30, 31]] },
  jersey: { label: "Jersey Club", symbol: "⚡", kicks: [[0, 8, 11, 14, 16, 24, 27, 30], [0, 4, 8, 11, 14, 16, 20, 23, 27, 30], [0, 4, 7, 8, 11, 14, 16, 20, 23, 24, 27, 30]] },
  dembow: { label: "Dembow", symbol: "🌴", kicks: [[0, 8, 16, 24], [0, 6, 8, 12, 16, 22, 24, 28], [0, 4, 6, 8, 12, 16, 20, 22, 24, 28]] }
};
const rhythmVariantNames = ["Air", "Switch", "Drive", "Intro", "Outro", "Fill"];
Object.entries(rhythmFamilies).forEach(([id, family]) => {
  const original = rhythms[id];
  family.kicks.forEach((kick, index) => {
    rhythms[`${id}-${rhythmVariantNames[index].toLowerCase()}`] = {
      ...original,
      kick,
      bass: kick,
      hat: index === 0 ? original.hat.filter((_, position) => position % 2 === 0) : original.hat,
      extras: index === 0 ? [] : original.extras,
      snare: index === 1 && id !== "trap"
        ? original.snare.map((step, position) => position % 2 === 1 ? (step + 1) % 32 : step).sort((a, b) => a - b)
        : original.snare
    };
  });
  ["intro", "outro", "fill"].forEach(section => {
    rhythms[`${id}-${section}`] = { ...original, section };
  });
});

rhythms["trap-air"].hatRolls = [];
rhythms["trap-switch"].hatRolls = [{ bar: 0, step: 23 }, { bar: 1, step: 15 }];
rhythms["trap-drive"].hatRolls = [{ bar: 0, step: 7 }, { bar: 1, step: 23 }, { bar: 1, step: 31 }];

const controls = Object.fromEntries(["energy", "bass", "space", "melody", "saturation", "release"].map(id => [id, document.getElementById(id)]));
const pitch = document.getElementById("pitch");
const pitchValue = document.getElementById("pitch-value");
const pitchReset = document.getElementById("pitch-reset");
const pitchTargets = document.querySelectorAll('input[name="pitch-target"]');
const pitchMode = document.getElementById("pitch-mode");
const pitchUnit = document.getElementById("pitch-unit");
const pitchSaved = document.getElementById("pitch-saved");
const pitchMin = document.getElementById("pitch-min");
const pitchMax = document.getElementById("pitch-max");
let kitPitch = 0;
let vibrato = 0;
const rhythmPickerToggle = document.getElementById("rhythm-picker-toggle");
const rhythmPickerPanel = document.getElementById("rhythm-picker-panel");
const rhythmOptions = document.getElementById("rhythm-options");
const rhythmGroup = document.getElementById("rhythm-group");
const rhythmPrev = document.getElementById("rhythm-prev");
const rhythmNext = document.getElementById("rhythm-next");
const rhythmPageLabel = document.getElementById("rhythm-page");
const rhythmName = document.getElementById("rhythm-name");
const rhythmSymbol = document.getElementById("rhythm-symbol");
const kitInputs = document.querySelectorAll('input[name="kit"]');
const melodyModeInputs = document.querySelectorAll('input[name="melody-mode"]');
const soundPickerToggle = document.getElementById("sound-picker-toggle");
const soundPickerPanel = document.getElementById("sound-picker-panel");
const soundOptions = document.getElementById("sound-options");
const soundGroup = document.getElementById("sound-group");
const soundTrackName = document.getElementById("sound-track-name");
const soundTrackSymbol = document.getElementById("sound-track-symbol");
const playButton = document.getElementById("play");
const downloadButton = document.getElementById("download");
const wavPreviewButton = document.getElementById("prepare-wav-preview");
const wavPreviewPanel = document.getElementById("wav-preview-panel");
const wavPlayButton = document.getElementById("wav-play");
const wavCurrent = document.getElementById("wav-current");
const wavTotal = document.getElementById("wav-total");
const wavVolume = document.getElementById("wav-volume");
const wavLoopButton = document.getElementById("wav-loop");
const wavWaveform = document.getElementById("wav-waveform");
const wavCanvas = document.getElementById("wav-waveform-canvas");
const wavPlayhead = document.getElementById("wav-waveform-playhead");
const message = document.getElementById("message");
const shuffleButton = document.getElementById("shuffle");
const shuffleIcon = shuffleButton.querySelector(".shuffle-icon");
const randomModeInput = document.getElementById("random-mode");
const cleanupButton = document.getElementById("cleanup");
const chordButton = document.getElementById("chord-button");
const chordName = document.getElementById("chord-name");
const chordModes = [
  { label: "Aus", intervals: [] },
  { label: "Moll", intervals: [0, 3, 7] },
  { label: "Dur", intervals: [0, 4, 7] },
  { label: "Sus2", intervals: [0, 2, 7] },
  { label: "Sus4", intervals: [0, 5, 7] }
];
const repeatRates = [
  { symbol: "¹⁄₁₆", label: "Sechzehntel", intervals: [0.125] },
  { symbol: "¹⁄₈", label: "Achtel", intervals: [0.25] },
  { symbol: "¹⁄₄", label: "Viertel", intervals: [0.5] },
  { symbol: "♫", label: "gemischt", intervals: [0.125, 0.25, 0.5] }
];
const repeatCounts = [0, 1, 2, 4, 8];
const numberSymbols = ["⓪", "①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧"];
const repeatButtons = {
  rate: document.getElementById("repeat-rate"),
  step: document.getElementById("repeat-step"),
  count: document.getElementById("repeat-count")
};
let repeatRate = 0;
let repeatStep = 0;
let repeatCount = 0;
let chordMode = 0;
let selectedRhythm = "bounce";
let melodySound = Object.keys(melodySounds)[0];
let melodySeed = 1 + Math.floor(Math.random() * 124);
let audioContext;
let bufferCache = new Map();
const sampleGainCache = new WeakMap();
const crushedSampleCache = new WeakMap();
let renderedBuffer;
let renderedWav;
// Preview transport. The rendered WAV is played from an AudioBuffer by an
// AudioBufferSourceNode so that looping happens inside the audio graph.
const wavPreview = {
  buffer: null,
  revision: -1,
  player: null,
  gain: null,
  offset: 0,
  startedAt: 0,
  playing: false,
  loop: true,
  generation: 0
};
let wavWaveformData;
let wavWaveformFrame;
let source;
let sourceGain;
let startedAt = 0;
let frame;
let busy = false;
let revision = 0;
let playbackGeneration = 0;
let updateTimer;
let switchTimer;
let updating = false;
let rhythmResumeMode = null;
const playingSources = new Set();

function selectedValue(name, label) {
  const selected = document.querySelector(`input[name="${name}"]:checked`);
  if (!selected) {
    throw new Error(`${label} ist nicht ausgewählt. Bitte wähle eine Option oder lade die Seite neu.`);
  }
  return selected.value;
}

function settings() {
  const kit = selectedValue("kit", "Das Sound-Kit");
  return {
    rhythm: selectedRhythm,
    kit,
    melodyMode: selectedValue("melody-mode", "Die Melodie-Folge"),
    melodySound,
    melodySeed,
    chordMode,
    cleanUp: cleanupButton.getAttribute("aria-pressed") === "true",
    repeatRate,
    repeatStep,
    repeatCount: repeatCounts[repeatCount],
    pitchTarget: selectedValue("pitch-target", "Das Pitch-Ziel"),
    kitPitch,
    vibrato,
    ...Object.fromEntries(Object.entries(controls).map(([key, input]) =>
      [key, key === "bass" && (kit === "digital" || kit === "lofi") ? 0 : Number(input.value) / 100]
    ))
  };
}

function setMessage(text) {
  message.textContent = text;
}

function updateSlider(input) {
  const percent = (Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min)) * 100;
  input.style.setProperty("--value", `${percent}%`);
  input.nextElementSibling.value = input.value;
}

function stopPlayback() {
  playbackGeneration++;
  clearTimeout(updateTimer);
  clearTimeout(switchTimer);
  for (const player of playingSources) {
    player.stop();
  }
  source = null;
  cancelAnimationFrame(frame);
  document.body.classList.remove("is-playing");
  playButton.setAttribute("aria-label", "Loop abspielen");
  playButton.querySelector("path").setAttribute("d", "M3 2 13 8 3 14Z");
  document.getElementById("player-title").textContent = "Ready when you are.";
  document.getElementById("player-subtitle").textContent = "Drück Play und hör rein.";
  document.getElementById("progress").style.width = "0%";
  document.getElementById("current-time").textContent = "0:00";
}

function invalidate() {
  revision++;
  renderedBuffer = null;
  renderedWav = null;
  resetWavPreview();
  wavPreviewPanel.hidden = true;
  wavWaveformData = null;
  setMessage("");
  if (source) {
    clearTimeout(updateTimer);
    clearTimeout(switchTimer);
    updateTimer = setTimeout(updatePlayback, 80);
  }
  if (typeof window.socialAudioSettingsChanged === "function") {
    window.socialAudioSettingsChanged(settings());
  }
}

cleanupButton.addEventListener("click", () => {
  const active = cleanupButton.getAttribute("aria-pressed") !== "true";
  cleanupButton.setAttribute("aria-pressed", String(active));
  invalidate();
});

chordButton.addEventListener("click", () => {
  chordMode = (chordMode + 1) % chordModes.length;
  const label = chordModes[chordMode].label;
  chordName.textContent = label.toUpperCase();
  chordButton.setAttribute("aria-label", `Akkord: ${label}. Klicken für nächsten Akkord.`);
  chordButton.title = `Akkord: ${label}`;
  chordButton.classList.toggle("active", chordMode !== 0);
  invalidate();
});

function updateRepeatButtons() {
  const rate = repeatRates[repeatRate];
  const count = repeatCounts[repeatCount];
  const buttons = [
    [repeatButtons.rate, `♬ ${rate.symbol}`, `Wiederholungsabstand: ${rate.label}`],
    [repeatButtons.step, `◆ ${numberSymbols[repeatStep + 1]}`, `Melodie-Step: ${repeatStep + 1} von 8`],
    [repeatButtons.count, `↻ ${numberSymbols[count]}`, `Wiederholungen: ${count || "aus"}`]
  ];
  buttons.forEach(([button, symbol, label]) => {
    button.querySelector("span").textContent = symbol;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.classList.toggle("active", count > 0);
  });
}

repeatButtons.rate.addEventListener("click", () => {
  repeatRate = (repeatRate + 1) % repeatRates.length;
  updateRepeatButtons();
  invalidate();
});
repeatButtons.step.addEventListener("click", () => {
  repeatStep = (repeatStep + 1) % 8;
  updateRepeatButtons();
  invalidate();
});
repeatButtons.count.addEventListener("click", () => {
  repeatCount = (repeatCount + 1) % repeatCounts.length;
  updateRepeatButtons();
  invalidate();
});

Object.values(controls).forEach(input => {
  updateSlider(input);
  input.addEventListener("input", () => {
    updateSlider(input);
    invalidate();
  });
});

function updatePitch() {
  const isKit = selectedValue("pitch-target", "Das Pitch-Ziel") === "kit";
  pitch.min = isKit ? "-7" : "0";
  pitch.max = isKit ? "7" : "100";
  pitch.value = String(isKit ? kitPitch : vibrato);
  const value = Number(pitch.value);
  const label = `${isKit && value > 0 ? "+" : ""}${value}`;
  pitchMode.textContent = isKit ? "KIT PITCH" : "VIBRATO";
  pitchValue.textContent = label;
  pitchUnit.textContent = isKit ? "HALBTÖNE" : "PROZENT";
  pitchUnit.dataset.short = isKit ? "HT" : "%";
  pitchSaved.textContent = isKit ? `VIBRATO ${vibrato}%` : `KIT ${kitPitch > 0 ? "+" : ""}${kitPitch} HT`;
  pitchMin.textContent = isKit ? "−7" : "0";
  pitchMax.textContent = isKit ? "+7" : "100";
  pitch.setAttribute("aria-label", isKit ? "Sound-Kit Transposition" : "Melodie Vibrato-Stärke");
  pitch.setAttribute("aria-valuetext", isKit ? `${label} Halbtöne` : `${label} Prozent`);
}

updatePitch();
pitch.addEventListener("input", () => {
  if (selectedValue("pitch-target", "Das Pitch-Ziel") === "kit") kitPitch = Number(pitch.value);
  else vibrato = Number(pitch.value);
  updatePitch();
  invalidate();
});
pitchReset.addEventListener("click", () => {
  if (selectedValue("pitch-target", "Das Pitch-Ziel") === "kit") {
    if (kitPitch === 0) return;
    kitPitch = 0;
  } else {
    if (vibrato === 0) return;
    vibrato = 0;
  }
  updatePitch();
  invalidate();
});
pitchTargets.forEach(input => input.addEventListener("change", updatePitch));

function updateTrackName() {
  const trackName = document.getElementById("track-name");
  trackName.replaceChildren(document.createTextNode(rhythmLabel(selectedRhythm).toUpperCase() + " "));
  const kitName = document.createElement("em");
  kitName.textContent = `/ ${selectedValue("kit", "Das Sound-Kit").toUpperCase()}`;
  trackName.append(kitName);
}

function beginRhythmSelection() {
  if (rhythmResumeMode) return;
  if (source) {
    rhythmResumeMode = "loop";
    stopPlayback();
  } else if (wavPreview.playing) {
    rhythmResumeMode = "wav";
    pauseWavPreview();
  }
}

function resumeAfterRhythmSelection(changed) {
  const mode = rhythmResumeMode;
  rhythmResumeMode = null;
  if (mode === "loop") playButton.click();
  if (mode === "wav") {
    if (changed) prepareWavPreview(true);
    else playWavPreview();
  }
}

function rhythmLabel(id) {
  const [family, variant] = id.split("-");
  const name = rhythmFamilies[family].label || family.charAt(0).toUpperCase() + family.slice(1);
  return `${name} · ${variant ? variant.charAt(0).toUpperCase() + variant.slice(1) : "Original"}`;
}

function closeRhythmPicker() {
  rhythmPickerPanel.hidden = true;
  rhythmPickerToggle.setAttribute("aria-expanded", "false");
}

const compactPickers = window.matchMedia("(max-width: 1024px)");
const rhythmFamiliesPerPage = 5;
const rhythmFamilyIds = Object.keys(rhythmFamilies);
const rhythmPageCount = Math.ceil(rhythmFamilyIds.length / rhythmFamiliesPerPage);
let rhythmPage = 0;

function updatePickerGroups() {
  rhythmOptions.querySelectorAll(".sound-option").forEach(button => {
    button.hidden = compactPickers.matches
      ? button.dataset.group !== rhythmGroup.value
      : Number(button.dataset.page) !== rhythmPage;
  });
  soundOptions.querySelectorAll(".sound-option").forEach(button => {
    button.hidden = compactPickers.matches && button.dataset.group !== soundGroup.value;
  });
  rhythmPageLabel.textContent = `SEITE ${rhythmPage + 1} / ${rhythmPageCount}`;
  rhythmPrev.disabled = rhythmPage === 0;
  rhythmNext.disabled = rhythmPage === rhythmPageCount - 1;
}

Object.entries(rhythmFamilies).forEach(([family, data], familyIndex) => {
  const groupOption = document.createElement("option");
  groupOption.value = family;
  groupOption.textContent = data.label || family.charAt(0).toUpperCase() + family.slice(1);
  rhythmGroup.append(groupOption);
  const ids = [family, ...rhythmVariantNames.map(name => `${family}-${name.toLowerCase()}`)];
  ids.forEach((id, variantIndex) => {
    const button = document.createElement("button");
    const label = rhythmLabel(id);
    button.type = "button";
    button.className = "sound-option";
    button.dataset.rhythm = id;
    button.dataset.group = family;
    button.dataset.page = String(Math.floor(familyIndex / rhythmFamiliesPerPage));
    button.style.setProperty("--rhythm-column", String(familyIndex % rhythmFamiliesPerPage + 1));
    button.style.setProperty("--rhythm-row", String(variantIndex + 1));
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(id === selectedRhythm));
    const symbol = document.createElement("span");
    symbol.className = "sound-option-symbol";
    symbol.setAttribute("aria-hidden", "true");
    symbol.textContent = data.symbol;
    const name = document.createElement("span");
    name.className = "rhythm-option-name";
    name.textContent = label;
    button.append(symbol, name);
    rhythmOptions.append(button);
    button.addEventListener("click", () => {
      const changed = selectedRhythm !== id;
      selectedRhythm = id;
      rhythmOptions.querySelectorAll(".sound-option").forEach(option => {
        option.setAttribute("aria-pressed", String(option === button));
      });
      rhythmName.textContent = label;
      rhythmSymbol.textContent = data.symbol;
      closeRhythmPicker();
      rhythmPickerToggle.focus();
      if (changed) {
        updateTrackName();
        invalidate();
      }
      resumeAfterRhythmSelection(changed);
    });
  });
});
rhythmPickerToggle.addEventListener("click", () => {
  if (rhythmPickerPanel.hidden) {
    beginRhythmSelection();
    rhythmGroup.value = selectedRhythm.split("-")[0];
    rhythmPage = Math.floor(rhythmFamilyIds.indexOf(rhythmGroup.value) / rhythmFamiliesPerPage);
    updatePickerGroups();
    rhythmPickerPanel.hidden = false;
    rhythmPickerToggle.setAttribute("aria-expanded", "true");
    if (phoneLayout.matches) rhythmPickerPanel.scrollIntoView({ block: "nearest", behavior: "instant" });
  } else {
    closeRhythmPicker();
    resumeAfterRhythmSelection(false);
  }
});
rhythmGroup.addEventListener("change", updatePickerGroups);
function changeRhythmPage(delta) {
  rhythmPage = Math.max(0, Math.min(rhythmPageCount - 1, rhythmPage + delta));
  if (rhythmPage === 0 && document.activeElement === rhythmPrev) {
    rhythmNext.disabled = false;
    rhythmNext.focus({ preventScroll: true });
  } else if (rhythmPage === rhythmPageCount - 1 && document.activeElement === rhythmNext) {
    rhythmPrev.disabled = false;
    rhythmPrev.focus({ preventScroll: true });
  }
  updatePickerGroups();
}
rhythmPrev.addEventListener("click", () => changeRhythmPage(-1));
rhythmNext.addEventListener("click", () => changeRhythmPage(1));
compactPickers.addEventListener("change", () => {
  const focused = document.activeElement;
  if (!rhythmPickerPanel.hidden) {
    if (compactPickers.matches) {
      const family = focused.dataset.group;
      if (family && rhythmFamilyIds.includes(family)) rhythmGroup.value = family;
      else if (rhythmFamilyIds.indexOf(rhythmGroup.value) < rhythmPage * rhythmFamiliesPerPage ||
               rhythmFamilyIds.indexOf(rhythmGroup.value) >= (rhythmPage + 1) * rhythmFamiliesPerPage) {
        rhythmGroup.value = rhythmFamilyIds[rhythmPage * rhythmFamiliesPerPage];
      }
    } else {
      rhythmPage = Math.floor(rhythmFamilyIds.indexOf(rhythmGroup.value) / rhythmFamiliesPerPage);
    }
  }
  updatePickerGroups();
  if (!rhythmPickerPanel.hidden &&
      ((focused.matches(".sound-option") && focused.hidden) ||
       (compactPickers.matches && (focused === rhythmPrev || focused === rhythmNext)))) {
    rhythmPickerToggle.focus({ preventScroll: true });
  }
});
rhythmPickerPanel.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  closeRhythmPicker();
  rhythmPickerToggle.focus();
  resumeAfterRhythmSelection(false);
});
rhythmPickerToggle.addEventListener("keydown", event => {
  if (event.key !== "Escape" || rhythmPickerPanel.hidden) return;
  event.preventDefault();
  closeRhythmPicker();
  resumeAfterRhythmSelection(false);
});
function leaveRhythmPicker(event) {
  if (compactPickers.matches && event.relatedTarget === null) return;
  setTimeout(() => {
    if (rhythmPickerPanel.hidden || document.activeElement === rhythmPickerToggle ||
        rhythmPickerPanel.contains(document.activeElement)) return;
    closeRhythmPicker();
    resumeAfterRhythmSelection(false);
  }, 0);
}
rhythmPickerToggle.addEventListener("focusout", leaveRhythmPicker);
rhythmPickerPanel.addEventListener("focusout", leaveRhythmPicker);
document.addEventListener("pointerdown", event => {
  if (!compactPickers.matches || rhythmPickerPanel.hidden ||
      rhythmPickerPanel.contains(event.target) || rhythmPickerToggle.contains(event.target)) return;
  closeRhythmPicker();
  resumeAfterRhythmSelection(false);
});
const bassHint = controls.bass.closest(".slider-row").querySelector(".slider-label small");
const defaultBassHint = bassHint.textContent;
function updateBassForKit(kit, reset) {
  const disabled = kit === "digital" || kit === "lofi";
  controls.bass.disabled = disabled;
  if (disabled) controls.bass.value = "0";
  else if (reset) controls.bass.value = controls.bass.defaultValue;
  bassHint.textContent = disabled ? "Bei diesem Kit ausgeschaltet" : defaultBassHint;
  updateSlider(controls.bass);
}
updateBassForKit(selectedValue("kit", "Das Sound-Kit"), false);
kitInputs.forEach(input => input.addEventListener("change", () => {
  if (input.checked) updateBassForKit(input.value, true);
  updateTrackName();
  invalidate();
}));
melodyModeInputs.forEach(input => input.addEventListener("change", () => {
  shuffleButton.setAttribute("aria-pressed", String(randomModeInput.checked));
  invalidate();
}));
function soundSymbol(name) {
  if (name === "ViolinC3.wav") return "🎻";
  if (["Wigg.wav", "BabyDoctor.wav", "OanniKnock.wav"].includes(name)) return "👄";
  if (["TyphC3.wav", "ChordSiD4.wav"].includes(name)) return "✨";
  if (["BaliOrC4.wav", "AtlPcC5.wav"].includes(name)) return "🌍";
  if (/gt/i.test(name)) return "🎸";
  if (/baz|bas/i.test(name)) return "〰";
  if (/org|ep/i.test(name)) return "🎹";
  if (/tabla|timpa/i.test(name)) return "🥁";
  if (/trump/i.test(name)) return "🎺";
  return "✦";
}

function soundFamily(name) {
  if (["Uniglide G long.wav", "TGunC2.wav", "BriAG1C2.wav", "DigiEnsA2.wav", "FmDanceF1.wav", "MetoneF0.wav"].includes(name)) return "bass";
  if (/baz|bas/i.test(name)) return "bass";
  if (/gt/i.test(name)) return "guitar";
  if (/org|ep/i.test(name)) return "keys";
  if (/tabla|timpa/i.test(name)) return "percussion";
  return "other";
}

function setSoundPickerOpen(open, restoreFocus = false) {
  if (open) {
    soundGroup.value = soundFamily(melodySound);
    updatePickerGroups();
  }
  soundPickerPanel.hidden = !open;
  soundPickerToggle.setAttribute("aria-expanded", String(open));
  if (open && phoneLayout.matches) soundPickerPanel.scrollIntoView({ block: "nearest", behavior: "instant" });
  if (restoreFocus) soundPickerToggle.focus();
}

const phoneLayout = window.matchMedia("(max-width: 560px)");
const soundTrack = soundPickerToggle.closest(".sound-track");
const pitchPanel = document.querySelector(".pitch-panel");
const recordDeck = document.querySelector(".record-deck");
const recordModes = document.querySelector(".record-modes");
const mobilePickerActions = document.querySelector(".mobile-picker-actions");
const repeatControls = document.querySelector(".repeat-controls");
const rhythmSelector = document.querySelector(".rhythm-selector");
const controlsPanel = document.querySelector(".controls");
const controlsDivider = controlsPanel.querySelector(".divider");
const trackName = document.getElementById("track-name");
const nowPlayingInfo = trackName.parentElement;

function updatePickerLocations() {
  const focused = document.activeElement;
  const restoreFocus = soundTrack.contains(focused) || pitchPanel.contains(focused) || soundPickerPanel.contains(focused) ||
    rhythmSelector.contains(focused) || rhythmPickerPanel.contains(focused);
  mobilePickerActions.hidden = !phoneLayout.matches;
  if (phoneLayout.matches) {
    nowPlayingInfo.append(trackName);
    mobilePickerActions.append(rhythmSelector, soundTrack);
    recordModes.insertBefore(rhythmPickerPanel, soundPickerPanel);
    recordModes.insertBefore(pitchPanel, repeatControls);
  } else {
    nowPlayingInfo.append(trackName);
    controlsPanel.insertBefore(rhythmSelector, controlsDivider);
    rhythmSelector.append(rhythmPickerPanel);
    soundTrack.append(pitchPanel);
    recordDeck.append(soundTrack);
    recordModes.insertBefore(soundPickerPanel, repeatControls);
  }
  if (restoreFocus) focused.focus({ preventScroll: true });
}
updatePickerLocations();
phoneLayout.addEventListener("change", updatePickerLocations);

[
  ["keys", "Keys & Orgel"],
  ["bass", "Bass & Synth"],
  ["guitar", "Gitarren"],
  ["percussion", "Percussion"],
  ["other", "Weitere Sounds"]
].forEach(([value, name]) => {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = name;
  soundGroup.append(option);
});
soundGroup.addEventListener("change", updatePickerGroups);

Object.entries(melodySounds).forEach(([id, sound], index) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sound-option";
  button.dataset.sound = id;
  button.dataset.group = soundFamily(id);
  button.title = sound.label;
  button.setAttribute("aria-label", sound.label);
  button.setAttribute("aria-pressed", String(id === melodySound));
  const symbol = document.createElement("span");
  symbol.className = "sound-option-symbol";
  symbol.setAttribute("aria-hidden", "true");
  symbol.textContent = soundSymbol(id);
  const number = document.createElement("span");
  number.className = "sound-option-number";
  number.textContent = String(index + 1).padStart(2, "0");
  const name = document.createElement("span");
  name.className = "sound-option-name";
  name.textContent = sound.label.replace(/\.(wav|aif)$/i, "");
  button.append(symbol, number, name);
  soundOptions.append(button);
  button.addEventListener("click", () => {
    melodySound = id;
    soundOptions.querySelectorAll(".sound-option").forEach(option => {
      option.setAttribute("aria-pressed", String(option === button));
    });
    updatePickerGroups();
    soundTrackName.textContent = sound.label;
    soundTrackSymbol.textContent = soundSymbol(id);
    setSoundPickerOpen(false, true);
    invalidate();
  });
});
soundTrackName.textContent = melodySounds[melodySound].label;
soundTrackSymbol.textContent = soundSymbol(melodySound);
soundPickerToggle.addEventListener("click", () => {
  setSoundPickerOpen(soundPickerPanel.hidden);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !soundPickerPanel.hidden) {
    setSoundPickerOpen(false, true);
  }
});
shuffleButton.addEventListener("click", () => {
  if (randomModeInput.checked) {
    melodySeed = 1 + (melodySeed - 1 + 1 + Math.floor(Math.random() * 123)) % 124;
  } else {
    randomModeInput.checked = true;
    shuffleButton.setAttribute("aria-pressed", "true");
  }
  shuffleButton.classList.remove("shuffle-feedback");
  getComputedStyle(shuffleIcon).animationName;
  shuffleButton.classList.add("shuffle-feedback");
  invalidate();
});

function melodyNotes(pattern, mode, seed) {
  const notes = pattern.notes;
  switch (mode) {
    case "original":
      return [...notes];
    case "reverse":
      return [...notes].reverse();
    case "alternate": {
      const sorted = [...notes].sort((a, b) => a - b);
      return sorted.map((_, index) => sorted[index % 2 === 0 ? index / 2 : sorted.length - 1 - Math.floor(index / 2)]);
    }
    case "skip":
      return notes.map((_, index) => notes[(index * 2) % notes.length]);
    case "single":
      return notes.map(() => 0);
    case "up":
      return [...notes].sort((a, b) => a - b);
    case "down":
      return [...notes].sort((a, b) => b - a);
    case "random": {
      // Three scale degrees plus the root form a short motif repeated twice.
      const motif = [0, seed % 5, Math.floor(seed / 5) % 5, Math.floor(seed / 25) % 5];
      return [...motif, ...motif];
    }
    default:
      throw new Error(`Unbekannter Melodie-Modus: ${mode}`);
  }
}

async function loadSample(context, path) {
  if (!bufferCache.has(path)) {
    const request = fetch(path).then(response => {
      if (!response.ok) throw new Error(`Sample konnte nicht geladen werden: ${path} (${response.status})`);
      return response.arrayBuffer();
    }).then(data => context.decodeAudioData(data));
    bufferCache.set(path, request);
    request.catch(() => bufferCache.delete(path));
  }
  return bufferCache.get(path);
}

function crushSample(context, buffer) {
  if (crushedSampleCache.has(buffer)) return crushedSampleCache.get(buffer);
  const crushed = context.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  const steps = 512;
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const input = buffer.getChannelData(channel);
    const output = crushed.getChannelData(channel);
    for (let i = 0; i < input.length; i++) {
      output[i] = Math.round(input[i] * steps) / steps;
    }
  }
  crushedSampleCache.set(buffer, crushed);
  return crushed;
}

function sampleHit(context, bus, buffer, time, volume, duration, playbackRate = 1, endTime = DURATION) {
  const player = context.createBufferSource();
  const gain = context.createGain();
  player.buffer = buffer;
  player.playbackRate.value = playbackRate;
  player.connect(gain).connect(bus);
  gain.gain.setValueAtTime(volume, time);
  const length = Math.min(duration, buffer.duration / playbackRate, endTime - time);
  if (length <= 0) return;
  const fade = Math.min(0.025, length / 3);
  gain.gain.setValueAtTime(volume, time + length - fade);
  gain.gain.linearRampToValueAtTime(0, time + length);
  player.start(time);
  player.stop(time + length);
}

function sampleGain(buffer) {
  if (sampleGainCache.has(buffer)) return sampleGainCache.get(buffer);
  const size = Math.min(buffer.length, Math.ceil(buffer.sampleRate * 0.4));
  let energy = 0;
  let peak = 0;
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < size; i++) {
      energy += data[i] * data[i];
      peak = Math.max(peak, Math.abs(data[i]));
    }
  }
  const rms = Math.sqrt(energy / (size * buffer.numberOfChannels));
  if (!Number.isFinite(rms) || rms < 0.00001 || !Number.isFinite(peak)) {
    throw new Error("Das gewählte Keys-Sample enthält am Anfang kein hörbares Signal.");
  }
  const gain = Math.min(0.18 / rms, 1.5 / peak, 8);
  sampleGainCache.set(buffer, gain);
  return gain;
}

function saturationCurve(amount) {
  const drive = 1 + amount * 7;
  const curve = new Float32Array(4097);
  const normalizer = Math.tanh(drive);
  for (let i = 0; i < curve.length; i++) {
    curve[i] = Math.tanh((i / (curve.length - 1) * 2 - 1) * drive) / normalizer;
  }
  return curve;
}

function synthNote(context, bus, midi, time, length, volume, endTime = DURATION) {
  const oscillator = context.createOscillator();
  const filter = context.createBiquadFilter();
  const envelope = context.createGain();
  oscillator.type = "triangle";
  oscillator.frequency.value = 440 * 2 ** ((midi - 69) / 12);
  filter.type = "lowpass";
  filter.frequency.value = 600;
  filter.Q.value = 0.7;
  oscillator.connect(filter).connect(envelope).connect(bus);
  const end = Math.min(time + length, endTime);
  const attack = Math.min(0.012, (end - time) / 3);
  const release = Math.min(0.07, (end - time) / 3);
  envelope.gain.setValueAtTime(0, time);
  envelope.gain.linearRampToValueAtTime(volume, time + attack);
  envelope.gain.setValueAtTime(volume * 0.7, end - release);
  envelope.gain.linearRampToValueAtTime(0, end);
  oscillator.start(time);
  oscillator.stop(end);
}

function melodyEvents(pattern, melody, config) {
  const offset = (pattern.melodyOffset || 0) * STEP;
  const notes = Array.from({ length: 8 }, (_, index) => ({
    time: index + offset,
    degree: melody[index % 4]
  }));
  if (!config.repeatCount) return notes;

  const selected = notes[config.repeatStep];
  const intervals = repeatRates[config.repeatRate].intervals;
  let elapsed = 0;
  const repeats = Array.from({ length: config.repeatCount }, (_, index) => {
    elapsed += intervals[index % intervals.length];
    return { time: (selected.time + elapsed) % DURATION, degree: selected.degree };
  });
  return notes.filter((note, index) => {
    if (index === config.repeatStep) return true;
    const distance = (note.time - selected.time + DURATION) % DURATION;
    return distance > elapsed;
  }).concat(repeats).sort((a, b) => a.time - b.time);
}

function melodyChordEvents(pattern, melody, config) {
  const events = melodyEvents(pattern, melody, config);
  const intervals = chordModes[config.chordMode].intervals;
  if (!intervals.length) return events.map(event => ({ ...event, intervals: [0] }));
  const offset = (pattern.melodyOffset || 0) * STEP;
  const accents = [{ time: 1.875, noteIndex: 2 }, { time: 5.125, noteIndex: 5 }];
  const chordEvents = accents.map(({ time, noteIndex }) => {
    const note = events.find(event => event.time === noteIndex + offset);
    return { time, degree: note ? note.degree : melody[noteIndex % 4], intervals };
  });
  if (pattern.section !== "intro" && pattern.section !== "outro") {
    chordEvents.push({ ...chordEvents[1], time: 5.375, volume: 0.65 });
  }
  const replacedTimes = new Set([
    ...accents.map(accent => accent.noteIndex + offset),
    ...chordEvents.map(event => event.time)
  ]);
  return events.filter(event => !replacedTimes.has(event.time))
    .map(event => ({ ...event, intervals: [0] })).concat(chordEvents);
}

function createSpaceImpulse(context) {
  const length = Math.round(context.sampleRate * 1.6);
  const impulse = context.createBuffer(2, length, context.sampleRate);
  let seed = 37271;
  for (let channel = 0; channel < impulse.numberOfChannels; channel++) {
    const data = impulse.getChannelData(channel);
    for (let i = 0; i < length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const envelope = (1 - i / length) ** 3;
      data[i] = (seed / 0x80000000 - 1) * envelope;
    }
  }
  return impulse;
}

async function renderLoop(config) {
  const cycles = config.space > 0 ? 2 : 1;
  const context = new OfflineAudioContext(2, SAMPLE_RATE * DURATION * cycles, SAMPLE_RATE);
  const pattern = rhythms[config.rhythm];
  const kit = kits[config.kit];
  const sound = melodySounds[config.melodySound];
  const drumRate = 2 ** (config.kitPitch / 12);
  const drumHit = (bus, buffer, time, volume, duration, endTime) =>
    sampleHit(context, bus, buffer, time, volume, duration / drumRate, drumRate, endTime);
  const melody = melodyNotes(pattern, config.melodyMode, config.melodySeed);
  const noHat = config.kit === "digital";
  let vibratoOscillator;
  let vibratoDepth;
  if (config.vibrato > 0) {
    vibratoOscillator = context.createOscillator();
    vibratoOscillator.frequency.value = 5;
    vibratoDepth = context.createGain();
    vibratoDepth.gain.value = config.vibrato * 0.5;
    vibratoOscillator.connect(vibratoDepth);
    vibratoOscillator.start(0);
    vibratoOscillator.stop(DURATION * cycles);
  }
  const [kickSample, snareSample, hatSample, melodySample] = await Promise.all([
    loadSample(context, `/social-audio/drum-supply/${kit.kick}`),
    loadSample(context, `/social-audio/drum-supply/${kit.snare}`),
    noHat ? null : loadSample(context, `/social-audio/drum-supply/${kit.hat}`),
    loadSample(context, sound.sample)
  ]);
  const crushedKit = config.kit === "digital" || config.kit === "lofi";
  const [kick, snare, hat] = [kickSample, snareSample, hatSample].map(sample =>
    crushedKit && sample ? crushSample(context, sample) : sample
  );
  const compressor = context.createDynamicsCompressor();
  compressor.threshold.value = -12;
  compressor.knee.value = 4;
  compressor.ratio.value = 12;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.15;
  compressor.connect(context.destination);
  // Three drum buses, a bass synth bus, and a melody bus.
  const buses = Array.from({ length: 5 }, () => {
    const bus = context.createGain();
    bus.connect(compressor);
    return bus;
  });
  const [kickBus, snareBus, hatBus, bassBus, melodyBus] = buses;
  const drumLevel = 0.55 + config.energy * 0.30;
  kickBus.gain.value = drumLevel * 0.75;
  snareBus.gain.value = drumLevel * 0.52;
  hatBus.gain.value = drumLevel * (0.20 + config.energy * 0.14);
  bassBus.gain.value = config.bass * 0.36;
  melodyBus.disconnect(compressor);
  melodyBus.gain.value = 0.4 * sampleGain(melodySample);
  const melodyLevel = context.createGain();
  melodyLevel.gain.value = config.melody;
  melodyLevel.connect(compressor);
  if (config.saturation > 0) {
    const saturator = context.createWaveShaper();
    saturator.curve = saturationCurve(config.saturation);
    saturator.oversample = "4x";
    melodyBus.connect(saturator).connect(melodyLevel);
  } else {
    melodyBus.connect(melodyLevel);
  }

  if (config.space > 0) {
    const snareSend = context.createGain();
    const melodySend = context.createGain();
    const filter = context.createBiquadFilter();
    const reverb = context.createConvolver();
    const wet = context.createGain();
    snareSend.gain.value = 0.22;
    melodySend.gain.value = 0.7;
    filter.type = "highpass";
    filter.frequency.value = 250;
    reverb.buffer = createSpaceImpulse(context);
    wet.gain.value = config.space * 0.65;
    snareBus.connect(snareSend).connect(filter);
    melodyLevel.connect(melodySend).connect(filter);
    filter.connect(reverb).connect(wet).connect(compressor);
  }

  for (let cycle = 0; cycle < cycles; cycle++) {
  const cycleStart = cycle * DURATION;
  const cycleEnd = cycleStart + DURATION;
  for (let bar = 0; bar < 2; bar++) {
    const offset = cycle * 64 + bar * 32;
    const sparse = (pattern.section === "intro" && bar === 0) || (pattern.section === "outro" && bar === 1);
    const fill = pattern.section === "fill" && bar === 1;
    pattern.kick.forEach((step, index) => {
      if (sparse && index % 2 !== 0) return;
      drumHit(kickBus, kick, (offset + step) * STEP, 1, 0.35, cycleEnd);
    });
    pattern.snare.forEach((step, index) => {
      if ((sparse && index % 2 !== 0) || (fill && step >= 24)) return;
      drumHit(snareBus, snare, (offset + step) * STEP, 0.9, 0.28, cycleEnd);
    });
    if (fill) {
      [24, 28, 30, 31].forEach((step, index) =>
        drumHit(snareBus, snare, (offset + step) * STEP, index < 2 ? 0.7 : 0.4, 0.12, cycleEnd)
      );
    }
    if (!noHat) {
      pattern.hat.forEach((step, index) => {
        if ((config.cleanUp && index % 2 !== 0) || (sparse && index % 2 !== 0) || (fill && step >= 24)) return;
        const accent = step % 4 === 0;
        drumHit(hatBus, hat, (offset + step) * STEP, accent ? 0.7 : 0.46, 0.09, cycleEnd);
      });
      if (!config.cleanUp && config.energy >= 0.45) {
        pattern.extras.forEach(step => {
          if (sparse || (fill && step >= 24)) return;
          drumHit(hatBus, hat, (offset + step) * STEP, 0.22 + config.energy * 0.16, 0.055, cycleEnd);
        });
        if (!sparse && pattern.hatRolls) {
          pattern.hatRolls.forEach(roll => {
            if (roll.bar !== bar || (fill && roll.step >= 24)) return;
            [0, 0.5].forEach((substep, index) =>
              drumHit(hatBus, hat, (offset + roll.step + substep) * STEP, 0.23 + index * 0.1, 0.045, cycleEnd)
            );
          });
        }
      }
      if (fill) {
        const fillSteps = config.cleanUp ? [24, 26, 28, 30] : [24, 25, 26, 27, 28, 29, 30, 31];
        fillSteps.forEach(step => drumHit(hatBus, hat, (offset + step) * STEP, 0.38, 0.055, cycleEnd));
        if (pattern.hatRolls && !config.cleanUp && config.energy >= 0.45) {
          [30.5, 31.5].forEach((step, index) =>
            drumHit(hatBus, hat, (offset + step) * STEP, 0.24 + index * 0.08, 0.045, cycleEnd)
          );
        }
      }
    }
    if (config.energy >= 0.75 && !pattern.hatRolls) {
      [15, 31].forEach(step => {
        if (sparse || (fill && step >= 24)) return;
        drumHit(snareBus, snare, (offset + step) * STEP, 0.25, 0.12, cycleEnd);
      });
    }
    pattern.bass.forEach((step, index) => {
      if (sparse && index % 2 !== 0) return;
      const degree = index % 4 === 3 ? 3 : (bar === 1 && index % 4 === 2 ? 2 : 0);
      synthNote(context, bassBus, pattern.root + pattern.scale[degree], (offset + step) * STEP, 0.27, 0.9, cycleEnd);
    });
  }
  melodyChordEvents(pattern, melody, config).forEach(({ time, degree, intervals, volume = 1 }) => {
    let midi = pattern.root + 12 + pattern.scale[degree];
    midi += 12 * Math.round((sound.root - (pattern.root + 12)) / 12);
    intervals.forEach(interval => {
      const rate = 2 ** ((midi + interval - sound.root + sound.transpose) / 12);
      const duration = melodySample.duration / rate * config.release;
      for (let start = time; start + duration > 0; start -= DURATION) {
        const scheduledStart = cycleStart + Math.max(0, start);
        const scheduledEnd = cycleStart + start + duration;
        const player = context.createBufferSource();
        player.buffer = melodySample;
        player.playbackRate.value = rate;
        if (vibratoDepth) vibratoDepth.connect(player.detune);
        if (intervals.length > 1 || config.release < 1) {
          const gain = context.createGain();
          const level = volume / intervals.length;
          if (config.release < 1) {
            const fade = Math.min(0.04, duration / 2);
            const fadeStart = scheduledEnd - fade;
            gain.gain.setValueAtTime(level * Math.min(1, (scheduledEnd - scheduledStart) / fade), scheduledStart);
            if (fadeStart > scheduledStart) gain.gain.setValueAtTime(level, fadeStart);
            gain.gain.linearRampToValueAtTime(0, scheduledEnd);
          } else {
            gain.gain.value = level;
          }
          player.connect(gain).connect(melodyBus);
        } else {
          player.connect(melodyBus);
        }
        player.start(scheduledStart, Math.max(0, -start) * rate);
        if (config.release < 1 || cycles > 1) player.stop(Math.min(scheduledEnd, cycleEnd));
      }
    });
  });
  }
  const rendered = await context.startRendering();
  const result = cycles === 1 ? rendered : context.createBuffer(2, SAMPLE_RATE * DURATION, SAMPLE_RATE);
  if (cycles > 1) {
    for (let channel = 0; channel < result.numberOfChannels; channel++) {
      result.copyToChannel(rendered.getChannelData(channel).subarray(SAMPLE_RATE * DURATION), channel);
    }
  }
  // A short boundary fade prevents clicks; peak scaling enforces the export ceiling.
  let peak = 0;
  const fadeSamples = Math.round(SAMPLE_RATE * 0.005);
  for (let channel = 0; channel < result.numberOfChannels; channel++) {
    const data = result.getChannelData(channel);
    for (let i = 0; i < data.length; i++) {
      const fade = Math.min(1, i / fadeSamples, (data.length - 1 - i) / fadeSamples);
      data[i] *= fade;
      peak = Math.max(peak, Math.abs(data[i]));
    }
  }
  if (peak > CEILING) {
    const scale = CEILING / peak;
    for (let channel = 0; channel < result.numberOfChannels; channel++) {
      const data = result.getChannelData(channel);
      for (let i = 0; i < data.length; i++) data[i] *= scale;
    }
  }
  return result;
}

async function getLoop() {
  while (!renderedBuffer) {
    const currentRevision = revision;
    const result = await renderLoop(settings());
    if (currentRevision === revision) renderedBuffer = result;
  }
  return renderedBuffer;
}

function setBusy(value) {
  busy = value;
  playButton.disabled = value;
  downloadButton.disabled = value;
  wavPreviewButton.disabled = value;
  rhythmPickerToggle.disabled = value;
  rhythmOptions.querySelectorAll("button").forEach(button => {
    button.disabled = value;
  });
}

function makePlaybackSource(buffer) {
  const player = audioContext.createBufferSource();
  const gain = audioContext.createGain();
  player.buffer = buffer;
  player.loop = true;
  player.connect(gain).connect(audioContext.destination);
  playingSources.add(player);
  player.onended = () => {
    playingSources.delete(player);
    player.disconnect();
    gain.disconnect();
  };
  return { player, gain };
}

function schedulePlaybackUpdate(buffer, currentRevision, generation) {
  const beat = 0.5;
  const switchAt = startedAt + Math.ceil((audioContext.currentTime - startedAt + 0.05) / beat) * beat;
  const delay = Math.max(0, (switchAt - audioContext.currentTime - 0.03) * 1000);
  switchTimer = setTimeout(() => {
    if (!source || revision !== currentRevision || playbackGeneration !== generation) return;
    const time = audioContext.currentTime + 0.01 <= switchAt
      ? switchAt
      : startedAt + Math.ceil((audioContext.currentTime - startedAt + 0.01) / beat) * beat;
    const fade = 0.012;
    const next = makePlaybackSource(buffer);
    next.gain.gain.setValueAtTime(0, time);
    next.gain.gain.linearRampToValueAtTime(1, time + fade);
    next.player.start(time, (time - startedAt) % DURATION);
    sourceGain.gain.setValueAtTime(1, time);
    sourceGain.gain.linearRampToValueAtTime(0, time + fade);
    source.stop(time + fade);
    source = next.player;
    sourceGain = next.gain;
  }, delay);
}

async function updatePlayback() {
  if (updating || !source) return;
  updating = true;
  const generation = playbackGeneration;
  try {
    while (source && generation === playbackGeneration) {
      const currentRevision = revision;
      try {
        const buffer = renderedBuffer || await renderLoop(settings());
        if (!source || generation !== playbackGeneration) return;
        if (currentRevision !== revision) continue;
        renderedBuffer = buffer;
        schedulePlaybackUpdate(buffer, currentRevision, generation);
        return;
      } catch (error) {
        if (currentRevision !== revision) continue;
        setMessage(`Die Änderungen konnten nicht übernommen werden. ${error.message}`);
        return;
      }
    }
  } finally {
    updating = false;
    if (source && generation !== playbackGeneration) updatePlayback();
  }
}

function tick() {
  if (!source) return;
  const position = (audioContext.currentTime - startedAt) % DURATION;
  document.getElementById("progress").style.width = `${position / DURATION * 100}%`;
  document.getElementById("current-time").textContent = `0:0${Math.floor(position)}`;
  frame = requestAnimationFrame(tick);
}

playButton.addEventListener("click", async () => {
  if (busy) return;
  rhythmResumeMode = null;
  closeRhythmPicker();
  if (source) {
    stopPlayback();
    return;
  }
  pauseWavPreview();
  setBusy(true);
  setMessage("");
  try {
    audioContext ||= new AudioContext();
    // Resume inside the user gesture, before sample loading or offline rendering.
    const resumed = audioContext.resume();
    const buffer = await getLoop();
    await resumed;
    const playback = makePlaybackSource(buffer);
    source = playback.player;
    sourceGain = playback.gain;
    startedAt = audioContext.currentTime;
    source.start(startedAt);
    document.body.classList.add("is-playing");
    playButton.setAttribute("aria-label", "Wiedergabe stoppen");
    playButton.querySelector("path").setAttribute("d", "M3 3h10v10H3Z");
    document.getElementById("player-title").textContent = "Sounds like you.";
    document.getElementById("player-subtitle").textContent = "Dein Loop läuft auf Repeat.";
    tick();
  } catch (error) {
    setMessage(`Der Loop konnte nicht abgespielt werden. ${error.message}`);
  } finally {
    setBusy(false);
  }
});

function encodeWav(buffer) {
  const channels = buffer.numberOfChannels;
  const bytesPerSample = 2;
  const dataLength = buffer.length * channels * bytesPerSample;
  const wav = new ArrayBuffer(44 + dataLength);
  const view = new DataView(wav);
  const text = (offset, value) => [...value].forEach((character, i) => view.setUint8(offset + i, character.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, dataLength, true);
  const audio = Array.from({ length: channels }, (_, channel) => buffer.getChannelData(channel));
  let offset = 44;
  for (let i = 0; i < buffer.length; i++) {
    for (let channel = 0; channel < channels; channel++) {
      const value = Math.max(-1, Math.min(1, audio[channel][i]));
      view.setInt16(offset, value < 0 ? Math.round(value * 32768) : Math.round(value * 32767), true);
      offset += 2;
    }
  }
  return new Blob([wav], { type: "audio/wav" });
}

async function getWav() {
  while (true) {
    const currentRevision = revision;
    const buffer = await getLoop();
    if (currentRevision !== revision) continue;
    if (!renderedWav) renderedWav = encodeWav(buffer);
    return renderedWav;
  }
}

function drawWavWaveform() {
  if (!wavWaveformData || wavPreviewPanel.hidden) return;
  const width = Math.round(wavWaveform.clientWidth);
  if (!width) return;
  const height = 152;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  wavCanvas.width = Math.round(width * scale);
  wavCanvas.height = Math.round(height * scale);
  const context = wavCanvas.getContext("2d");
  if (!context) throw new Error("Die Wellenform kann in diesem Browser nicht dargestellt werden.");
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);
  const channels = wavWaveformData.getUint16(22, true);
  const frames = wavWaveformData.getUint32(40, true) / (channels * 2);
  const laneHeight = height / channels;
  for (let channel = 0; channel < channels; channel++) {
    const center = laneHeight * (channel + 0.5);
    context.fillStyle = "#4a5740";
    context.fillRect(0, center, width, 1);
    context.fillStyle = channel === 0 ? "#c8ef75" : "#86b95e";
    for (let x = 0; x < width; x++) {
      const start = Math.floor(x * frames / width);
      const end = Math.floor((x + 1) * frames / width);
      let min = 0, max = 0;
      for (let i = start; i < end; i++) {
        const sample = wavWaveformData.getInt16(44 + (i * channels + channel) * 2, true) / 32768;
        min = Math.min(min, sample);
        max = Math.max(max, sample);
      }
      const amplitude = laneHeight * 0.46;
      context.fillRect(x, center - max * amplitude, 1, Math.max(1, (max - min) * amplitude));
    }
  }
}

function formatWavTime(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function wavPreviewPosition() {
  const buffer = wavPreview.buffer;
  if (!buffer) return 0;
  if (!wavPreview.playing) return wavPreview.offset;
  const position = wavPreview.offset + (audioContext.currentTime - wavPreview.startedAt);
  return wavPreview.loop ? position % buffer.duration : Math.min(position, buffer.duration);
}

function updateWavPlayhead() {
  const duration = wavPreview.buffer ? wavPreview.buffer.duration : 0;
  const position = wavPreviewPosition();
  wavPlayhead.style.left = `${duration > 0 ? Math.max(0, Math.min(1, position / duration)) * 100 : 0}%`;
  wavCurrent.textContent = formatWavTime(position);
  wavTotal.textContent = formatWavTime(duration);
  wavWaveform.setAttribute("aria-valuemax", String(Math.round(duration)));
  wavWaveform.setAttribute("aria-valuenow", String(Math.floor(position)));
  wavWaveform.setAttribute("aria-valuetext", `${formatWavTime(position)} von ${formatWavTime(duration)}`);
}

function updateWavControls() {
  const playing = wavPreview.playing;
  wavPlayButton.setAttribute("aria-label", playing ? "Vorschau pausieren" : "Vorschau abspielen");
  wavPlayButton.querySelector("path").setAttribute("d", playing ? "M3 3h10v10H3Z" : "M3 2 13 8 3 14Z");
  wavLoopButton.classList.toggle("is-active", wavPreview.loop);
  wavLoopButton.setAttribute("aria-pressed", String(wavPreview.loop));
  updateWavPlayhead();
}

function animateWavPlayhead() {
  updateWavPlayhead();
  if (wavPreview.playing) {
    wavWaveformFrame = requestAnimationFrame(animateWavPlayhead);
  }
}

function releaseWavSource() {
  wavPreview.generation++;
  const { player, gain } = wavPreview;
  wavPreview.player = null;
  wavPreview.gain = null;
  if (!player) return;
  player.onended = null;
  try {
    player.stop();
  } catch {
    // A node that never started cannot be stopped.
  }
  player.disconnect();
  gain.disconnect();
}

function pauseWavPreview() {
  if (!wavPreview.playing) return;
  wavPreview.offset = wavPreviewPosition();
  wavPreview.playing = false;
  releaseWavSource();
  cancelAnimationFrame(wavWaveformFrame);
  updateWavControls();
}

function resetWavPreview() {
  releaseWavSource();
  cancelAnimationFrame(wavWaveformFrame);
  Object.assign(wavPreview, { buffer: null, revision: -1, offset: 0, startedAt: 0, playing: false });
  updateWavControls();
}

function startWavSource(offset) {
  releaseWavSource();
  const buffer = wavPreview.buffer;
  const player = audioContext.createBufferSource();
  const gain = audioContext.createGain();
  gain.gain.value = Number(wavVolume.value) / 100;
  player.buffer = buffer;
  player.loop = wavPreview.loop;
  player.loopStart = 0;
  player.loopEnd = buffer.duration;
  player.connect(gain).connect(audioContext.destination);
  const generation = wavPreview.generation;
  player.onended = () => {
    if (generation !== wavPreview.generation) return;
    wavPreview.player = null;
    wavPreview.gain = null;
    wavPreview.playing = false;
    wavPreview.offset = 0;
    player.disconnect();
    gain.disconnect();
    cancelAnimationFrame(wavWaveformFrame);
    updateWavControls();
  };
  wavPreview.player = player;
  wavPreview.gain = gain;
  wavPreview.offset = offset;
  wavPreview.startedAt = audioContext.currentTime;
  wavPreview.playing = true;
  player.start(0, offset);
}

async function playWavPreview() {
  if (!wavPreview.buffer) return;
  rhythmResumeMode = null;
  closeRhythmPicker();
  if (source) stopPlayback();
  const buffer = wavPreview.buffer;
  try {
    await audioContext.resume();
    if (wavPreview.buffer !== buffer || wavPreview.playing) return;
    startWavSource(wavPreview.offset >= buffer.duration ? 0 : wavPreview.offset);
    cancelAnimationFrame(wavWaveformFrame);
    animateWavPlayhead();
    updateWavControls();
  } catch (error) {
    setMessage(`Die WAV-Vorschau konnte nicht abgespielt werden. ${error.message}`);
  }
}

function seekWavPreview(fraction) {
  const buffer = wavPreview.buffer;
  if (!buffer) return;
  const offset = Math.max(0, Math.min(fraction, 1)) * buffer.duration;
  const target = offset >= buffer.duration ? 0 : offset;
  if (wavPreview.playing) {
    startWavSource(target);
  } else {
    wavPreview.offset = target;
  }
  updateWavControls();
}

function setWavPreviewLoop(loop) {
  if (wavPreview.playing) {
    // Rebase so the position stays correct when the wrap-around mode changes.
    wavPreview.offset = wavPreviewPosition();
    wavPreview.startedAt = audioContext.currentTime;
    wavPreview.player.loop = loop;
  }
  wavPreview.loop = loop;
  updateWavControls();
}

// Copies the 16-bit PCM of the rendered WAV 1:1 into an AudioBuffer. decodeAudioData
// is avoided because it would resample to the context rate before playback.
function wavToAudioBuffer(view) {
  const channels = view.getUint16(22, true);
  const rate = view.getUint32(24, true);
  const frames = view.getUint32(40, true) / (channels * 2);
  const buffer = audioContext.createBuffer(channels, frames, rate);
  for (let channel = 0; channel < channels; channel++) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < frames; i++) {
      data[i] = view.getInt16(44 + (i * channels + channel) * 2, true) / 32768;
    }
  }
  return buffer;
}

async function prepareWavPreview(autoPlay = false) {
  if (busy) return;
  rhythmResumeMode = null;
  closeRhythmPicker();
  setBusy(true);
  setMessage("");
  try {
    let wav;
    let bytes;
    let currentRevision;
    do {
      currentRevision = revision;
      wav = await getWav();
      bytes = await wav.arrayBuffer();
    } while (currentRevision !== revision);
    if (source) stopPlayback();
    audioContext ||= new AudioContext();
    wavWaveformData = new DataView(bytes);
    if (wavPreview.revision !== currentRevision || !wavPreview.buffer) {
      releaseWavSource();
      Object.assign(wavPreview, {
        buffer: wavToAudioBuffer(wavWaveformData),
        revision: currentRevision,
        offset: 0,
        playing: false
      });
    }
    wavPreviewPanel.hidden = false;
    drawWavWaveform();
    updateWavControls();
    wavPlayButton.focus();
    if (autoPlay) await playWavPreview();
  } catch (error) {
    setMessage(`Die WAV-Vorschau konnte nicht erstellt werden. ${error.message}`);
  } finally {
    setBusy(false);
  }
}

wavPreviewButton.addEventListener("click", () => prepareWavPreview());

wavPlayButton.addEventListener("click", () => {
  if (wavPreview.playing) pauseWavPreview();
  else playWavPreview();
});
wavLoopButton.addEventListener("click", () => setWavPreviewLoop(!wavPreview.loop));
wavVolume.addEventListener("input", () => {
  updateSlider(wavVolume);
  if (wavPreview.gain) wavPreview.gain.gain.value = Number(wavVolume.value) / 100;
});
wavWaveform.addEventListener("click", event => {
  const bounds = wavWaveform.getBoundingClientRect();
  seekWavPreview((event.clientX - bounds.left) / bounds.width);
});
wavWaveform.addEventListener("keydown", event => {
  const duration = wavPreview.buffer ? wavPreview.buffer.duration : 0;
  if (!duration) return;
  const steps = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
  let target;
  if (event.key in steps) target = wavPreviewPosition() + steps[event.key];
  else if (event.key === "Home") target = 0;
  else if (event.key === "End") target = duration - 1;
  else return;
  event.preventDefault();
  seekWavPreview(Math.max(0, Math.min(target, duration)) / duration);
});
window.addEventListener("resize", () => {
  try {
    drawWavWaveform();
  } catch (error) {
    setMessage(`Die Wellenform konnte nicht angezeigt werden. ${error.message}`);
  }
});

function wavFilename(config) {
  const soundName = config.melodySound.replace(/\.(wav|aif)$/i, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  const chordSuffix = config.chordMode ? `-chord-${chordModes[config.chordMode].label.toLowerCase()}` : "";
  return `social-audio-${config.rhythm}-${config.kit}-${soundName}-${config.melodyMode}${chordSuffix}.wav`;
}

function downloadWav(wav, config = settings()) {
  const url = URL.createObjectURL(wav);
  const link = document.createElement("a");
  link.href = url;
  link.download = wavFilename(config);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function applySocialAudioSettings(config) {
  if (!config || typeof config !== "object") {
    throw new Error("Die gespeicherte Loop-Konfiguration ist ungültig.");
  }
  const validModes = ["original", "reverse", "alternate", "skip", "single", "up", "down", "random"];
  if (!Object.hasOwn(rhythms, config.rhythm) || !Object.hasOwn(kits, config.kit) ||
      !Object.hasOwn(melodySounds, config.melodySound) || !validModes.includes(config.melodyMode) ||
      !["kit", "vibrato"].includes(config.pitchTarget) ||
      !Number.isInteger(config.melodySeed) || config.melodySeed < 1 || config.melodySeed > 124 ||
      !Number.isInteger(config.chordMode) || config.chordMode < 0 || config.chordMode >= chordModes.length ||
      !Number.isInteger(config.repeatRate) || config.repeatRate < 0 || config.repeatRate >= repeatRates.length ||
      !Number.isInteger(config.repeatStep) || config.repeatStep < 0 || config.repeatStep > 7 ||
      ![0, 1, 2, 4, 8].includes(config.repeatCount) ||
      !Number.isInteger(config.kitPitch) || config.kitPitch < -7 || config.kitPitch > 7 ||
      !Number.isInteger(config.vibrato) || config.vibrato < 0 || config.vibrato > 100 ||
      typeof config.cleanUp !== "boolean") {
    throw new Error("Die gespeicherte Loop-Konfiguration enthält ungültige Einstellungen.");
  }

  const sliderValues = ["energy", "bass", "space", "melody", "saturation", "release"];
  for (const key of sliderValues) {
    const min = key === "release" ? 0.05 : 0;
    if (!Number.isFinite(config[key]) || config[key] < min || config[key] > 1) {
      throw new Error(`Die gespeicherte Einstellung „${key}“ ist ungültig.`);
    }
  }

  selectedRhythm = config.rhythm;
  melodySound = config.melodySound;
  melodySeed = config.melodySeed;
  chordMode = config.chordMode;
  kitPitch = config.kitPitch;
  vibrato = config.vibrato;
  repeatRate = config.repeatRate;
  repeatStep = config.repeatStep;
  repeatCount = repeatCounts.indexOf(config.repeatCount);
  cleanupButton.setAttribute("aria-pressed", String(config.cleanUp));

  kitInputs.forEach(input => { input.checked = input.value === config.kit; });
  melodyModeInputs.forEach(input => { input.checked = input.value === config.melodyMode; });
  pitchTargets.forEach(input => { input.checked = input.value === config.pitchTarget; });
  for (const key of sliderValues) {
    controls[key].value = String(Math.round(config[key] * 100));
    updateSlider(controls[key]);
  }
  updateBassForKit(config.kit, false);
  updatePitch();
  updateTrackName();
  updateRepeatButtons();

  const rhythm = rhythmFamilies[config.rhythm.split("-")[0]];
  rhythmName.textContent = rhythmLabel(config.rhythm);
  rhythmSymbol.textContent = rhythm.symbol;
  rhythmOptions.querySelectorAll(".sound-option").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.rhythm === config.rhythm));
  });
  soundTrackName.textContent = melodySounds[config.melodySound].label;
  soundTrackSymbol.textContent = soundSymbol(config.melodySound);
  soundOptions.querySelectorAll(".sound-option").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.sound === config.melodySound));
  });

  const chord = chordModes[config.chordMode].label;
  chordName.textContent = chord.toUpperCase();
  chordButton.setAttribute("aria-label", `Akkord: ${chord}. Klicken für nächsten Akkord.`);
  chordButton.title = `Akkord: ${chord}`;
  chordButton.classList.toggle("active", config.chordMode !== 0);
  shuffleButton.setAttribute("aria-pressed", String(config.melodyMode === "random"));
  updatePickerGroups();
  invalidate();
}

window.socialAudio = Object.freeze({
  getSettings: settings,
  setSettings: applySocialAudioSettings,
  getWav,
  downloadWav,
  setMessage
});

downloadButton.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  const controls = [...document.querySelectorAll(".studio input, .studio select, .studio button")]
    .filter(control => control !== downloadButton);
  const originalDisabledStates = controls.map(control => control.disabled);
  controls.forEach(control => { control.disabled = true; });
  setMessage("");
  try {
    if (typeof window.socialAudioDownloadPaid === "function") {
      await window.socialAudioDownloadPaid();
      return;
    }
    const wav = await getWav();
    const config = settings();
    if (typeof window.socialAudioCheckout !== "function") {
      throw new Error("Der sichere Bezahlvorgang ist noch nicht verfügbar. Bitte lade die Seite neu.");
    }
    await window.socialAudioCheckout(config, wav);
  } catch (error) {
    const action = typeof window.socialAudioDownloadPaid === "function" ? "Der WAV-Download konnte nicht erstellt werden." : "Der Kauf konnte nicht gestartet werden.";
    setMessage(`${action} ${error.message}`);
  } finally {
    controls.forEach((control, index) => { control.disabled = originalDisabledStates[index]; });
    setBusy(false);
  }
});
