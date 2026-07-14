const noteNames = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

const ragas = {
  yaman: {
    label: "Yaman",
    rootMidi: 60,
    scale: [0, 2, 4, 6, 7, 9, 11, 12],
    vadi: 6,
    samvadi: 2,
  },
  bhairav: {
    label: "Bhairav",
    rootMidi: 58,
    scale: [0, 1, 4, 5, 7, 8, 11, 12],
    vadi: 0,
    samvadi: 5,
  },
  kafi: {
    label: "Kafi",
    rootMidi: 60,
    scale: [0, 2, 3, 5, 7, 9, 10, 12],
    vadi: 3,
    samvadi: 0,
  },
  bageshri: {
    label: "Bageshri",
    rootMidi: 57,
    scale: [0, 2, 3, 5, 7, 8, 10, 12],
    vadi: 3,
    samvadi: 6,
  },
};

class TinyMoodModel {
  constructor() {
    this.arousal = 0.2;
    this.brightness = 0.25;
    this.noiseFlux = 0;
  }

  update(rms, centroidNorm, fluxNorm, calmness) {
    const calmBias = 1 - calmness;
    this.arousal = this.smooth(this.arousal, rms * (0.7 + calmBias * 0.5), 0.08);
    this.brightness = this.smooth(this.brightness, centroidNorm, 0.08);
    this.noiseFlux = this.smooth(this.noiseFlux, fluxNorm, 0.1);

    return {
      arousal: clamp(this.arousal, 0, 1),
      brightness: clamp(this.brightness, 0, 1),
      flux: clamp(this.noiseFlux, 0, 1),
    };
  }

  smooth(prev, next, alpha) {
    return prev * (1 - alpha) + next * alpha;
  }
}

const ui = {
  ragaSelect: document.getElementById("ragaSelect"),
  tempo: document.getElementById("tempo"),
  tempoOut: document.getElementById("tempoOut"),
  calmness: document.getElementById("calmness"),
  calmnessOut: document.getElementById("calmnessOut"),
  drone: document.getElementById("drone"),
  droneOut: document.getElementById("droneOut"),
  startBtn: document.getElementById("startBtn"),
  stopBtn: document.getElementById("stopBtn"),
  status: document.getElementById("status"),
  meterFill: document.getElementById("meterFill"),
  moodText: document.getElementById("moodText"),
  phraseText: document.getElementById("phraseText"),
  noteText: document.getElementById("noteText"),
};

let audioContext;
let analyser;
let micStream;
let micSource;
let fxInput;
let reverb;
let delay;
let master;
let melodyGain;
let droneGain;
let intervalId;
let rafId;
let prevSpectrum;
let lastMidi = null;
let droneOscillators = [];
const moodModel = new TinyMoodModel();

const freqBins = 1024;
const timeBins = 2048;
const freqData = new Uint8Array(freqBins);
const timeData = new Uint8Array(timeBins);

ui.tempo.addEventListener("input", () => {
  ui.tempoOut.textContent = ui.tempo.value;
  restartSchedulerIfRunning();
});

ui.calmness.addEventListener("input", () => {
  ui.calmnessOut.textContent = ui.calmness.value;
});

ui.drone.addEventListener("input", () => {
  ui.droneOut.textContent = ui.drone.value;
  if (droneGain && audioContext) {
    const level = Number(ui.drone.value) / 100;
    droneGain.gain.setTargetAtTime(level * 0.18, audioContext.currentTime, 0.25);
  }
});

ui.startBtn.addEventListener("click", startEngine);
ui.stopBtn.addEventListener("click", stopEngine);
ui.ragaSelect.addEventListener("change", () => {
  lastMidi = null;
  if (audioContext) {
    setupDroneForCurrentRaga();
  }
});

async function startEngine() {
  if (audioContext) return;

  try {
    setStatus("Requesting microphone permission...");
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    audioContext = new (window.AudioContext || window.webkitAudioContext)();

    analyser = audioContext.createAnalyser();
    analyser.fftSize = timeBins;
    analyser.smoothingTimeConstant = 0.75;

    micSource = audioContext.createMediaStreamSource(micStream);

    master = audioContext.createGain();
    master.gain.value = 0.65;

    melodyGain = audioContext.createGain();
    melodyGain.gain.value = 0.52;

    droneGain = audioContext.createGain();
    droneGain.gain.value = (Number(ui.drone.value) / 100) * 0.18;

    fxInput = audioContext.createGain();
    delay = createDelay(audioContext);
    reverb = createConvolver(audioContext);

    micSource.connect(analyser);

    melodyGain.connect(fxInput);
    fxInput.connect(delay);
    fxInput.connect(reverb);
    delay.connect(master);
    reverb.connect(master);
    droneGain.connect(master);
    master.connect(audioContext.destination);

    prevSpectrum = new Float32Array(freqBins);
    setupDroneForCurrentRaga();
    startScheduler();
    startAnalysisLoop();

    ui.startBtn.disabled = true;
    ui.stopBtn.disabled = false;
    setStatus("Listening and generating raga phrases...");
  } catch (error) {
    console.error(error);
    setStatus("Microphone access failed. Check browser permissions and try again.");
    await cleanup();
  }
}

function startScheduler() {
  clearInterval(intervalId);
  const bpm = Number(ui.tempo.value);
  const beatMs = (60_000 / bpm) * 0.5;

  intervalId = setInterval(() => {
    if (!audioContext || !analyser) return;

    const features = sampleFeatures();
    const calmness = Number(ui.calmness.value) / 100;
    const state = moodModel.update(features.rms, features.centroidNorm, features.fluxNorm, calmness);
    const chosen = chooseRagaNote(state, calmness);

    if (!chosen) return;

    const noteFreq = midiToFrequency(chosen.midi);
    const length = 0.25 + (1 - state.arousal) * 0.65 + calmness * 0.35;
    playVoice(noteFreq, length, state.brightness);

    ui.noteText.textContent = chosen.noteName;
    ui.phraseText.textContent = chosen.phrase;
    ui.moodText.textContent = describeMood(state, calmness);
  }, beatMs);
}

function restartSchedulerIfRunning() {
  if (intervalId) {
    startScheduler();
  }
}

function startAnalysisLoop() {
  const step = () => {
    if (!analyser) return;
    analyser.getByteTimeDomainData(timeData);

    let sumSquares = 0;
    for (let i = 0; i < timeData.length; i += 1) {
      const v = (timeData[i] - 128) / 128;
      sumSquares += v * v;
    }

    const rms = Math.sqrt(sumSquares / timeData.length);
    const meter = clamp(rms * 260, 0, 100);
    ui.meterFill.style.width = `${meter}%`;

    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
}

function sampleFeatures() {
  analyser.getByteTimeDomainData(timeData);
  analyser.getByteFrequencyData(freqData);

  let sumSquares = 0;
  for (let i = 0; i < timeData.length; i += 1) {
    const value = (timeData[i] - 128) / 128;
    sumSquares += value * value;
  }
  const rms = Math.sqrt(sumSquares / timeData.length);

  let weightedFreq = 0;
  let magSum = 0;
  let flux = 0;
  const nyquist = audioContext.sampleRate / 2;

  for (let i = 0; i < freqData.length; i += 1) {
    const magnitude = freqData[i] / 255;
    const freq = (i / freqData.length) * nyquist;

    weightedFreq += freq * magnitude;
    magSum += magnitude;

    const delta = magnitude - prevSpectrum[i];
    if (delta > 0) flux += delta;
    prevSpectrum[i] = magnitude;
  }

  const centroid = magSum > 0 ? weightedFreq / magSum : 0;
  const centroidNorm = clamp(centroid / 5500, 0, 1);
  const fluxNorm = clamp(flux / 120, 0, 1);

  return {
    rms: clamp(rms * 2.7, 0, 1),
    centroidNorm,
    fluxNorm,
  };
}

function chooseRagaNote(state, calmness) {
  const raga = ragas[ui.ragaSelect.value];
  const scale = raga.scale;

  const tension = state.arousal * 0.6 + state.flux * 0.4;
  const targetPos = Math.round(clamp((state.brightness * 0.7 + tension * 0.3) * (scale.length - 1), 0, scale.length - 1));

  const weights = scale.map((_, idx) => {
    const distance = Math.abs(idx - targetPos);
    const melodicPull = Math.exp(-(distance * distance) / (2.8 + calmness * 4));
    const vadiBoost = idx === raga.vadi ? 1.5 : idx === raga.samvadi ? 1.3 : 1;

    if (lastMidi !== null) {
      const candidate = raga.rootMidi + scale[idx];
      const jump = Math.abs(candidate - lastMidi);
      const smoothness = 1 / (1 + jump * (0.28 + (1 - calmness) * 0.18));
      return melodicPull * vadiBoost * smoothness;
    }

    return melodicPull * vadiBoost;
  });

  const choiceIndex = weightedRandomIndex(weights);
  const midi = raga.rootMidi + scale[choiceIndex];

  lastMidi = midi;

  return {
    midi,
    noteName: midiToName(midi),
    phrase: `${raga.label} phrase ${choiceIndex + 1}`,
  };
}

function describeMood(state, calmness) {
  if (state.arousal < 0.25 && calmness > 0.65) return "Deep Calm";
  if (state.arousal < 0.45) return "Gentle Flow";
  if (state.arousal < 0.65) return "Meditative Motion";
  return "Vibrant but Balanced";
}

function playVoice(freq, seconds, brightness) {
  const now = audioContext.currentTime;

  const oscMain = audioContext.createOscillator();
  oscMain.type = "triangle";
  oscMain.frequency.setValueAtTime(freq, now);

  const oscAir = audioContext.createOscillator();
  oscAir.type = "sine";
  oscAir.frequency.setValueAtTime(freq * 2, now);

  const amp = audioContext.createGain();
  const airAmp = audioContext.createGain();

  const attack = 0.03;
  const decay = Math.max(0.14, seconds);

  amp.gain.setValueAtTime(0.0001, now);
  amp.gain.exponentialRampToValueAtTime(0.22 + brightness * 0.14, now + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, now + attack + decay);

  airAmp.gain.setValueAtTime(0.0001, now);
  airAmp.gain.exponentialRampToValueAtTime(0.06 + brightness * 0.08, now + attack * 1.2);
  airAmp.gain.exponentialRampToValueAtTime(0.0001, now + attack + decay * 0.8);

  oscMain.connect(amp);
  oscAir.connect(airAmp);
  amp.connect(melodyGain);
  airAmp.connect(melodyGain);

  oscMain.start(now);
  oscAir.start(now);
  oscMain.stop(now + attack + decay + 0.03);
  oscAir.stop(now + attack + decay + 0.03);
}

function setupDroneForCurrentRaga() {
  if (!audioContext || !droneGain) return;

  droneOscillators.forEach((node) => {
    try {
      node.stop();
    } catch {
      // Node may already be stopped.
    }
  });
  droneOscillators = [];

  const raga = ragas[ui.ragaSelect.value];
  const root = midiToFrequency(raga.rootMidi - 12);
  const fifth = root * 1.5;

  const osc1 = audioContext.createOscillator();
  const osc2 = audioContext.createOscillator();
  const osc3 = audioContext.createOscillator();

  osc1.type = "sine";
  osc2.type = "triangle";
  osc3.type = "sine";

  osc1.frequency.value = root;
  osc2.frequency.value = root * 2;
  osc3.frequency.value = fifth;

  const g1 = audioContext.createGain();
  const g2 = audioContext.createGain();
  const g3 = audioContext.createGain();

  g1.gain.value = 0.08;
  g2.gain.value = 0.03;
  g3.gain.value = 0.07;

  osc1.connect(g1);
  osc2.connect(g2);
  osc3.connect(g3);

  g1.connect(droneGain);
  g2.connect(droneGain);
  g3.connect(droneGain);

  osc1.start();
  osc2.start();
  osc3.start();

  droneOscillators = [osc1, osc2, osc3];
}

function createDelay(ctx) {
  const input = ctx.createGain();
  const dly = ctx.createDelay(1.2);
  const fb = ctx.createGain();
  const wet = ctx.createGain();

  dly.delayTime.value = 0.32;
  fb.gain.value = 0.28;
  wet.gain.value = 0.22;

  input.connect(dly);
  dly.connect(fb);
  fb.connect(dly);
  dly.connect(wet);

  return chainOutput(input, wet);
}

function createConvolver(ctx) {
  const convolver = ctx.createConvolver();
  const wet = ctx.createGain();
  wet.gain.value = 0.18;

  convolver.buffer = createImpulseResponse(ctx, 1.6, 2.2);
  convolver.connect(wet);

  return chainOutput(convolver, wet);
}

function chainOutput(inputNode, outputNode) {
  inputNode.connect = (destination) => {
    outputNode.connect(destination);
  };
  return inputNode;
}

function createImpulseResponse(ctx, duration, decay) {
  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * duration);
  const impulse = ctx.createBuffer(2, length, sampleRate);

  for (let channel = 0; channel < impulse.numberOfChannels; channel += 1) {
    const data = impulse.getChannelData(channel);
    for (let i = 0; i < length; i += 1) {
      const t = i / length;
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay);
    }
  }

  return impulse;
}

function midiToFrequency(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function midiToName(midi) {
  const note = noteNames[midi % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${note}${octave}`;
}

function weightedRandomIndex(weights) {
  const total = weights.reduce((acc, value) => acc + value, 0);
  if (total <= 0) return 0;

  let threshold = Math.random() * total;
  for (let i = 0; i < weights.length; i += 1) {
    threshold -= weights[i];
    if (threshold <= 0) return i;
  }

  return weights.length - 1;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function setStatus(message) {
  ui.status.textContent = message;
}

async function stopEngine() {
  await cleanup();
  setStatus("Stopped. Tap start to listen again.");
}

async function cleanup() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }

  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }

  if (droneOscillators.length) {
    droneOscillators.forEach((osc) => {
      try {
        osc.stop();
      } catch {
        // Safe stop.
      }
    });
    droneOscillators = [];
  }

  if (micStream) {
    micStream.getTracks().forEach((track) => track.stop());
    micStream = null;
  }

  if (audioContext) {
    await audioContext.close();
  }

  audioContext = null;
  analyser = null;
  micSource = null;
  fxInput = null;
  reverb = null;
  delay = null;
  master = null;
  melodyGain = null;
  droneGain = null;
  prevSpectrum = null;
  lastMidi = null;

  ui.startBtn.disabled = false;
  ui.stopBtn.disabled = true;
  ui.noteText.textContent = "-";
  ui.phraseText.textContent = "-";
  ui.moodText.textContent = "Calm";
  ui.meterFill.style.width = "0%";
}
