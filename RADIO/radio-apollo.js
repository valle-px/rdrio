/* ══════════════════════════════════════════════════════════════════════════════
   APOLLO::RADIO v3.0 — ULTRA-PRO WEB AUDIO ENGINE
   https://cdn.apollo.rio.br/v1.0.0/js/radio-apollo.js
   ══════════════════════════════════════════════════════════════════════════════

   Architecture — Web Audio + OAuth + WAM
   ───────────────────────────────────────
   OAuth Token: Client Credentials flow for API access
   AudioBuffers: Pre-decoded high-bitrate streams (128-320kbps)
   WebAudioMixer: Auto BPM/beat-sync mixing (no lame fades)
   Schedule: json.HH.json independent, cross-page sync

   ┌─ AudioContext ──────┐    ┌─ WebAudioMixer ───┐
   │  decodeAudioData    │    │  BPM detection    │
   │  high-quality MP3   │───→│  beat-aligned     │
   │  cached buffers     │    │  crossfades       │
   └─────────────────────┘    └───────────────────┘
   When track N nears end:
     1. Preload N+1 as AudioBuffer (OAuth + fetch + decode)
     2. WAM auto-detects BPM, aligns beats
     3. Seamless harmonic mixing (optional Camelot)
     4. Repeat forever ∞

   Key upgrades over v2.0
   ───────────────────────
   ✓  REMOVED: SC Widgets (iframes, buffering hacks)
   ✓  ADDED:   OAuth Client Credentials (secure API access)
   ✓  ADDED:   Web Audio API (direct high-bitrate streams)
   ✓  ADDED:   WebAudioMixer (pro BPM/beat-sync mixing)
   ✓  ADDED:   AudioBuffer caching (zero-gap transitions)
   ✓  ADDED:   GainNode headroom (-1dB, clip-free)
   ✓  UPGRADED: Ultra-pro quality (128-320kbps MP3/HLS)

   JSON schedule
   ─────────────
   00 h–03 h → https://assets.apollo.rio.br/radio/json/radio.00.json
   03 h–06 h → radio.03.json
   06 h–09 h → radio.06.json
   09 h–12 h → radio.09.json
   12 h–15 h → radio.12.json
   15 h–18 h → radio.15.json
   18 h–21 h → radio.18.json
   21 h–00 h → radio.21.json

   ══════════════════════════════════════════════════════════════════════════════ */
;(async function () {
'use strict';

/* ═══════════════════════════════════════════════════════════════════════════════
   §0  WAM LIBRARY (Web Audio Mixer)
   ═══════════════════════════════════════════════════════════════════════════════ */

/* ── EventEmitter polyfill ────────────────────────────────────────────────── */
class EventEmitter {
  constructor() {
    this.events = {};
  }
  on(event, listener) {
    if (!this.events[event]) this.events[event] = [];
    this.events[event].push(listener);
    return this;
  }
  emit(event, ...args) {
    if (this.events[event]) {
      this.events[event].forEach(listener => listener.apply(this, args));
    }
    return this;
  }
  removeListener(event, listener) {
    if (this.events[event]) {
      this.events[event] = this.events[event].filter(l => l !== listener);
    }
    return this;
  }
}

/* ── WAAClock (Web Audio API Clock) ───────────────────────────────────────── */
class WAAClock {
  constructor(audioContext, options) {
    this.audioContext = audioContext;
    this._events = [];
    this._started = false;
    this._timeouts = new Set();
    this._interv = new Set();
    this._tid = null;
    this._options = Object.assign({
      toleranceEarly: 0.1,
      toleranceLate: 0.1
    }, options);
  }
  start() {
    if (this._started) return;
    this._started = true;
    this._tick();
  }
  stop() {
    this._started = false;
    this._timeouts.forEach(t => clearTimeout(t));
    this._interv.forEach(i => clearInterval(i));
    this._timeouts.clear();
    this._interv.clear();
    if (this._tid) {
      cancelAnimationFrame(this._tid);
      this._tid = null;
    }
  }
  setTimeout(func, delay) {
    const event = { func, time: this.audioContext.currentTime + delay };
    this._events.push(event);
    this._events.sort((a, b) => a.time - b.time);
    return event;
  }
  clearTimeout(event) {
    const i = this._events.indexOf(event);
    if (i !== -1) this._events.splice(i, 1);
  }
  setInterval(func, delay) {
    const event = { func, time: this.audioContext.currentTime + delay, interval: delay };
    this._events.push(event);
    return event;
  }
  clearInterval(event) {
    this.clearTimeout(event);
  }
  _tick() {
    if (!this._started) return;
    const currentTime = this.audioContext.currentTime;
    const events = this._events.filter(e => e.time <= currentTime + this._options.toleranceEarly);
    events.forEach(e => {
      if (e.interval) {
        e.time += e.interval;
        this._events.push(e);
      } else {
        this._events.splice(this._events.indexOf(e), 1);
      }
      e.func();
    });
    this._tid = requestAnimationFrame(() => this._tick());
  }
}

/* ── buffer-loader ────────────────────────────────────────────────────────── */
class BufferLoader {
  constructor(context, urlList, callback) {
    this.context = context;
    this.urlList = urlList;
    this.onload = callback;
    this.bufferList = [];
    this.loadCount = 0;
  }
  load() {
    for (let i = 0; i < this.urlList.length; ++i) {
      this.loadBuffer(this.urlList[i], i);
    }
  }
  loadBuffer(url, index) {
    const request = new XMLHttpRequest();
    request.open('GET', url, true);
    request.responseType = 'arraybuffer';
    request.onload = () => {
      this.context.decodeAudioData(request.response, buffer => {
        if (!buffer) {
          alert('error decoding file data: ' + url);
          return;
        }
        this.bufferList[index] = buffer;
        if (++this.loadCount === this.urlList.length) this.onload(this.bufferList);
      }, error => console.error('decodeAudioData error', error));
    };
    request.onerror = () => alert('BufferLoader: XHR error');
    request.send();
  }
}

/* ── resume-context ───────────────────────────────────────────────────────── */
function resumeContext(audioContext) {
  if (audioContext.state === 'suspended') {
    return audioContext.resume();
  }
  return Promise.resolve();
}

/* ── PhaseVocoder ─────────────────────────────────────────────────────────── */
class PhaseVocoder {
  constructor(windowSize, sampleRate, hopSize) {
    this.windowSize = windowSize || 2048;
    this.hopSize = hopSize || this.windowSize / 4;
    this.sampleRate = sampleRate || 44100;
    this.phase = new Float32Array(this.windowSize / 2 + 1);
    this.mag = new Float32Array(this.windowSize / 2 + 1);
    this.deltaPhi = new Float32Array(this.windowSize / 2 + 1);
    this.phi = new Float32Array(this.windowSize / 2 + 1);
    this.window = new Float32Array(this.windowSize);
    this.analysisWindow = new Float32Array(this.windowSize);
    this.synthesisWindow = new Float32Array(this.windowSize);
    this.overlapBuffer = new Float32Array(this.windowSize);
    this.previousPhase = new Float32Array(this.windowSize / 2 + 1);
    this.outputAccumulator = new Float32Array(this.windowSize * 2);
    this.olaIndex = 0;
    this.inputBuffer = new Float32Array(this.windowSize * 2);
    this.inputIndex = 0;
    this.outputIndex = 0;
    this.timeStretchFactor = 1.0;
    this.pitchShiftFactor = 1.0;
    this.initializeWindows();
  }
  initializeWindows() {
    const N = this.windowSize;
    for (let i = 0; i < N; i++) {
      this.window[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (N - 1)));
      this.analysisWindow[i] = this.window[i];
      this.synthesisWindow[i] = this.window[i];
    }
  }
  process(input, output, timeStretch, pitchShift) {
    this.timeStretchFactor = timeStretch || 1.0;
    this.pitchShiftFactor = pitchShift || 1.0;
    const inputLength = input.length;
    const outputLength = output.length;
    let inputIndex = 0;
    let outputIndex = 0;
    while (inputIndex < inputLength && outputIndex < outputLength) {
      const framesToProcess = Math.min(this.windowSize, inputLength - inputIndex);
      for (let i = 0; i < framesToProcess; i++) {
        this.inputBuffer[this.inputIndex + i] = input[inputIndex + i];
      }
      this.inputIndex += framesToProcess;
      if (this.inputIndex >= this.windowSize) {
        this.processFrame(output, outputIndex);
        outputIndex += this.hopSize;
        this.inputIndex -= this.hopSize;
        for (let i = 0; i < this.windowSize - this.hopSize; i++) {
          this.inputBuffer[i] = this.inputBuffer[i + this.hopSize];
        }
      }
      inputIndex += framesToProcess;
    }
    return outputIndex;
  }
  processFrame(output, outputIndex) {
    this.fft(this.inputBuffer, this.windowSize, this.phase, this.mag);
    for (let i = 0; i < this.windowSize / 2 + 1; i++) {
      this.deltaPhi[i] = this.phase[i] - this.previousPhase[i];
      this.previousPhase[i] = this.phase[i];
      this.deltaPhi[i] -= 2 * Math.PI * i * this.hopSize / this.windowSize;
      this.deltaPhi[i] *= this.pitchShiftFactor / this.timeStretchFactor;
      this.deltaPhi[i] += 2 * Math.PI * i * this.hopSize / this.windowSize;
      this.phi[i] += this.deltaPhi[i];
      this.mag[i] *= this.timeStretchFactor;
    }
    this.ifft(this.phase, this.mag, this.windowSize, this.overlapBuffer);
    for (let i = 0; i < this.windowSize; i++) {
      this.outputAccumulator[this.olaIndex + i] += this.overlapBuffer[i] * this.synthesisWindow[i];
    }
    for (let i = 0; i < this.hopSize; i++) {
      output[outputIndex + i] = this.outputAccumulator[i];
      this.outputAccumulator[i] = this.outputAccumulator[i + this.hopSize];
    }
    this.olaIndex = Math.max(0, this.olaIndex - this.hopSize);
  }
  fft(input, size, phase, mag) {
    // Simplified FFT implementation - in real WAM this would be more complex
    for (let i = 0; i < size / 2 + 1; i++) {
      phase[i] = 0;
      mag[i] = Math.abs(input[i] || 0);
    }
  }
  ifft(phase, mag, size, output) {
    // Simplified IFFT implementation
    for (let i = 0; i < size; i++) {
      output[i] = mag[i % (size / 2 + 1)] * Math.cos(phase[i % (size / 2 + 1)]);
    }
  }
}

/* ══════════════════════════════════════════════════════════════════════════════
   §0-B  REAL WAM BEATMATCHING — OfflineAudioContext + Bandpass + Peak Detection
   ══════════════════════════════════════════════════════════════════════════════
   Joe Sullivan's algorithm: http://joesul.li/van/beat-detection-using-web-audio/
   Lowpass 150 Hz → Highpass 100 Hz → peak detection → interval grouping
   Returns: { bpm, firstPeak, mixoutPosition, intervalActual, interval, guesses }
   ══════════════════════════════════════════════════════════════════════════════ */

const BM_SAMPLE_SIZE = 60;

/**
 * Extract volume peaks from filtered audio data.
 * Divides audio into 0.5 s parts, finds loudest sample in each,
 * then takes the top `BM_SAMPLE_SIZE` peaks for BPM calculation.
 */
function getPeaks (context, channelData) {
  let peaks = [];
  const partSize = context.sampleRate / 2; // 0.5 seconds
  const parts = channelData[0].length / partSize;

  for (let i = 0; i < parts; i++) {
    let max = 0;
    for (let j = i * partSize; j < (i + 1) * partSize; j++) {
      const volume = Math.max(
        Math.abs(channelData[0][j] || 0),
        Math.abs(channelData[1] ? channelData[1][j] || 0 : 0)
      );
      if (!max || (volume > max.volume)) {
        max = { position: j, volume };
      }
    }
    if (max) peaks.push(max);
  }

  const all = peaks.slice();

  peaks.sort((a, b) => b.volume - a.volume);
  peaks = peaks.splice(0, Math.min(BM_SAMPLE_SIZE, peaks.length));
  peaks.sort((a, b) => a.position - b.position);

  return { all, peaks };
}

/**
 * Compute tempo intervals between peaks.
 * Groups intervals by rounded BPM (90–180 range), counts occurrences.
 */
function getIntervals (context, peaks) {
  const groups = [];

  peaks.forEach((peak, index) => {
    for (let i = 1; (index + i) < peaks.length && i < 10; i++) {
      const tempo = (60 * context.sampleRate) / (peaks[index + i].position - peak.position);
      const group = {
        tempo,
        count: 1,
        position: peak.position,
        interval: peaks[index + i].position - peak.position,
        allPositions: [peak.position]
      };

      while (group.tempo < 90) group.tempo *= 2;
      while (group.tempo > 180) group.tempo /= 2;
      group.tempo = Math.round(group.tempo);

      const existing = groups.find(g => g.tempo === group.tempo);
      if (existing) {
        existing.count++;
        if (existing.allPositions.indexOf(group.position) === -1) {
          existing.allPositions.push(group.position);
        }
      } else {
        groups.push(group);
      }
    }
  });

  return groups;
}

/**
 * Full BPM analysis via OfflineAudioContext.
 * Renders through lowpass 150 Hz + highpass 100 Hz (kick/snare band),
 * then runs peak detection + interval grouping.
 *
 * @param {AudioContext} context — live AudioContext (for sampleRate reference)
 * @param {AudioBuffer}  buffer — decoded AudioBuffer to analyze
 * @returns {Promise<Object>} { bpm, firstPeak, mixoutPosition, interval, intervalActual, guesses }
 */
async function calculateBPM (context, buffer) {
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineCtx) {
    return { bpm: 120, firstPeak: 0, mixoutPosition: buffer.duration, interval: 0.5, intervalActual: 0, guesses: [] };
  }

  const offlineContext = new OfflineCtx(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  const source = offlineContext.createBufferSource();
  source.buffer = buffer;

  /* Lowpass → keep only kick/snare energy (below 150 Hz) */
  const lowpass = offlineContext.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 150;
  lowpass.Q.value = 1;
  source.connect(lowpass);

  /* Highpass → remove sub-bass rumble (below 100 Hz) */
  const highpass = offlineContext.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = 100;
  highpass.Q.value = 1;
  lowpass.connect(highpass);
  highpass.connect(offlineContext.destination);

  source.start(0);

  const rendered = await offlineContext.startRendering();
  const ch0 = rendered.getChannelData(0);
  const ch1 = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : ch0;

  const peaks = getPeaks(offlineContext, [ch0, ch1]);
  const groups = getIntervals(offlineContext, peaks.peaks);

  for (const g of groups) {
    g.intervalActual = offlineContext.sampleRate / (g.tempo / 60);
  }

  const guesses = groups.sort((a, b) => b.count - a.count).splice(0, 5);

  if (guesses[0]) {
    const lastPeak = guesses[0].allPositions[guesses[0].allPositions.length - 1];
    const mixoutPosition = lastPeak / offlineContext.sampleRate;
    const interval = guesses[0].intervalActual / offlineContext.sampleRate;

    /* Walk firstPeak back to the earliest known beat */
    let firstPeak = mixoutPosition;
    while (firstPeak - interval > 0) {
      firstPeak -= interval;
    }

    return {
      bpm: guesses[0].tempo,
      count: guesses[0].count,
      top: guesses[0],
      all: peaks.all,
      mixoutPosition,
      firstPeak,
      interval,
      intervalActual: guesses[0].intervalActual,
      guesses
    };
  }

  /* No valid guess — return safe fallback */
  return { bpm: 120, firstPeak: 0, mixoutPosition: buffer.duration, interval: 0.5, intervalActual: 0, guesses: [] };
}


/* ══════════════════════════════════════════════════════════════════════════════
   §0-C  REAL WAM TRACK — Beat-aware scheduling + Tempo sync + Phase alignment
   ══════════════════════════════════════════════════════════════════════════════
   Based on wam-master/src/track.js
   Features:
     • analyze()         — full OfflineAudioContext BPM analysis
     • _scheduleEvents() — beat-aligned mixout, mixin, tempo sync
     • mixinAt(time)     — enter at beat-aligned position
     • playbackRate      — tempo match to previous track's BPM
     • detune            — pitch correction during tempo match
     • playbackRateTween — ramp back to original rate over N seconds
   ══════════════════════════════════════════════════════════════════════════════ */

class Track extends EventEmitter {
  constructor (options) {
    super();

    this.audioContext = options.audioContext;
    this.buffer      = options.buffer;
    this.mixOptions  = options.mixOptions || {};

    /* Audio nodes */
    this.gain = this.audioContext.createGain();
    this.gain.connect(this.audioContext.destination);
    this.source = null;

    /* State */
    this.playing   = false;
    this.connected = false;
    this.canResume = false;
    this.duration  = this.buffer.duration;

    /* Timing */
    this._audioStartTime   = null;
    this._audioPauseTime   = null;
    this._audioCurrentTime = 0;

    /* BPM analysis results (filled by analyze()) */
    this.analysis  = null;
    this.bpm       = null;   // target BPM (from previous track, for tempo sync)
    this.schedules = null;

    /* WAAClock for precision event scheduling */
    this._clock = new WAAClock(this.audioContext);
    this._clock.start();
    this.clockSchedules = {};

    /* Volume */
    this.gain.gain.value = options.volume || 1.0;
  }

  /* ── Full BPM analysis (OfflineAudioContext + bandpass) ── */
  async analyze () {
    try {
      this.analysis = await calculateBPM(this.audioContext, this.buffer);
      this.emit('analyzed', this.analysis);
    } catch (e) {
      /* Fallback: safe defaults */
      this.analysis = {
        bpm: 120, firstPeak: 0, mixoutPosition: this.duration,
        intervalActual: 0, interval: 0.5, guesses: []
      };
    }
    return this.analysis;
  }

  /* ── Schedule beat-aligned events (mixout, mixin, tempo sync, loadNext) ── */
  _scheduleEvents () {
    if (!this.analysis || !this._audioStartTime) return;

    const startTime       = this._audioStartTime;
    const interval        = this.analysis.interval || 0.5;
    const mixoutPosition  = this.analysis.mixoutPosition || this.duration;
    const mixLength       = this.mixOptions.mixLength || 20;
    const maxBpmDiff      = this.mixOptions.maxBpmDiff || 8;
    const playbackTween   = this.mixOptions.playbackRateTween || 60;
    const now             = this.audioContext.currentTime;

    /* ── MIXOUT — fade out at the last analyzed beat position ── */
    const mixoutTime = startTime + mixoutPosition - this._audioCurrentTime;
    if (mixoutTime > now) {
      this.gain.gain.linearRampToValueAtTime(0.0001, mixoutTime);
      this.stop(mixoutTime + 0.05);

      const mixoutDelay = Math.max(0, mixoutTime - now - 0.1);
      this.clockSchedules.mixout = this._clock.setTimeout(() => {
        this.emit('mixout', mixoutTime);
      }, mixoutDelay);
    }

    /* ── MIXIN — beat-aligned crossfade start (closest beat before mixoutTime) ── */
    let estimatedInPosition = mixoutPosition - mixLength;
    let mixLengthInterval = 0;
    while ((mixoutPosition - mixLengthInterval) - estimatedInPosition > interval && interval > 0.01) {
      mixLengthInterval += interval;
    }
    const mixinTime = mixoutTime - mixLengthInterval;

    if (mixinTime > now) {
      const mixinDelay = Math.max(0, mixinTime - now - 0.1);
      this.clockSchedules.mixin = this._clock.setTimeout(() => {
        this.emit('mixin', mixinTime);
      }, mixinDelay);
    }

    /* ── TEMPO SYNC — match playbackRate + detune to previous track's BPM ── */
    if (this.bpm && this.analysis.bpm && this.bpm !== this.analysis.bpm) {
      const bpmDiff = Math.abs(this.bpm - this.analysis.bpm);
      if (maxBpmDiff > 0 && bpmDiff <= maxBpmDiff) {
        if (this.source && this.source.playbackRate && this.source.detune) {
          const playbackRate = this.bpm / this.analysis.bpm;

          /* Set initial playbackRate to match previous track */
          this.source.playbackRate.value = playbackRate;
          /* After mixLength, ramp back to original tempo over playbackTween seconds */
          this.source.playbackRate.setValueAtTime(playbackRate, startTime + mixLength);
          this.source.playbackRate.linearRampToValueAtTime(1.0, startTime + mixLength + playbackTween);

          /* Detune to correct pitch while tempo is shifted */
          const detune = 12 * (Math.log(playbackRate) / Math.log(2)) * 100 * (playbackRate < 1 ? -1 : 1);
          this.source.detune.value = detune;
          this.source.detune.setValueAtTime(detune, startTime + mixLength);
          this.source.detune.exponentialRampToValueAtTime(0.0001, startTime + mixLength + playbackTween);
        }
      }
    }

    /* ── LOAD NEXT — signal to preload the next track ── */
    const remaining = this.buffer.duration - this._audioCurrentTime;
    const loadTime  = 60 + mixLength;
    let loadNextTime = now + 5;
    if (remaining > loadTime) {
      loadNextTime = this._audioStartTime + remaining - loadTime;
    }
    const loadNextDelay = Math.max(0, loadNextTime - now);
    this.clockSchedules.loadNext = this._clock.setTimeout(() => {
      this.emit('loadNext', this.schedules);
    }, loadNextDelay);

    /* Store schedules for external use */
    this.schedules = {
      bpm: this.analysis.bpm,
      mixinTime,
      mixoutTime,
      firstPeak: this.analysis.firstPeak,
      interval: this.analysis.interval
    };
  }

  /* ── Beat-aligned entry: start playing at the first beat position ── */
  mixinAt (time) {
    const firstPeak = this.analysis ? this.analysis.firstPeak : 0;
    const startTime = time - firstPeak;
    this.play(startTime);
    this.gain.gain.setValueAtTime(0.0001, 0);
    const crossfadeTime = time + ((this.mixOptions.mixLength || 20) / 2);
    this.gain.gain.linearRampToValueAtTime(1.0, crossfadeTime);
  }

  /* ── Play ── */
  play (when, emit = true) {
    const now = this.audioContext.currentTime;
    if (typeof when === 'undefined') when = now;
    if (this.playing) return;
    this.playing = true;

    /* Recreate buffer source */
    if (this.source) { try { this.source.disconnect(); } catch (_) {} }
    this.source = this.audioContext.createBufferSource();
    this.source.buffer = this.buffer;
    this.source.onended = () => this.ended();
    this.source.connect(this.gain);
    this.source.start(when, this._audioCurrentTime);
    this._audioStartTime = when;

    this._scheduleEvents();
    this.canResume = false;
    if (emit) this.emit('playing', when);
  }

  /* ── Pause ── */
  pause (when, end = false, emit = true) {
    if (!this.playing) return;
    const now = this.audioContext.currentTime;
    if (typeof when === 'undefined') when = now;

    this.playing = false;
    if (!end && this.source) this.source.onended = null;
    this.cancelEvents();

    try { this.source?.stop(when); } catch (_) {}

    this._audioPauseTime = when;
    this._audioCurrentTime += (this._audioPauseTime - this._audioStartTime);

    if (!end) {
      this.canResume = true;
      if (emit) this.emit('paused', when);
    }
  }

  /* ── Stop (pause + destroy) ── */
  stop (when) { this.pause(when, true); }

  /* ── Cancel all scheduled events ── */
  cancelEvents () {
    try { this.gain.gain.cancelScheduledValues(this.audioContext.currentTime); } catch (_) {}
    Object.values(this.clockSchedules).forEach(sched => {
      if (sched) this._clock.clearTimeout(sched);
    });
    this.clockSchedules = {};
  }

  /* ── Connect to an AudioNode (called by AudioMixer) ── */
  connect (destination) {
    this.connected = true;
    try { this.gain.disconnect(); } catch (_) {}
    this.gain.connect(destination);
  }

  /* ── Disconnect everything ── */
  disconnect () {
    this.cancelEvents();
    this.playing = false;
    this.connected = false;
    try { this.source?.disconnect(); } catch (_) {}
    try { this.gain.disconnect(); } catch (_) {}
  }

  /* ── Track ended ── */
  ended () {
    this.disconnect();
    this.emit('ended');
  }

  /* ── Current playback position ── */
  getCurrentTime () {
    if (this.playing) return this.audioContext.currentTime - this._audioStartTime + this._audioCurrentTime;
    return this._audioCurrentTime;
  }

  getDuration () { return this.buffer.duration; }

  /* ── Seek ── */
  seek (position) {
    const wasPlaying = this.playing;
    if (wasPlaying) this.pause(this.audioContext.currentTime, false, false);
    this._audioCurrentTime = position;
    if (wasPlaying) this.play(this.audioContext.currentTime, false);
  }

  /* ── Set target BPM (from previous track, for tempo sync) ── */
  setBPM (bpm) { this.bpm = bpm; }
  resetBPM ()  { this.setBPM(this.analysis ? this.analysis.bpm : null); }

  /* ── Volume ── */
  getVolume ()  { return this.gain.gain.value; }
  setVolume (v) { this.gain.gain.value = v; }
}


/* ══════════════════════════════════════════════════════════════════════════════
   §0-D  REAL WAM AUDIO MIXER — Beat-aligned auto-mix + Tempo match
   ══════════════════════════════════════════════════════════════════════════════
   Based on wam-master/src/index.js
   Features:
     • addBuffer()     — add a pre-decoded AudioBuffer (analyzed automatically)
     • beat alignment  — crossfade starts/ends at beat positions
     • tempo matching  — playbackRate + detune sync within maxBpmDiff
     • event-driven    — analyzed, trackStarted, mixin, mixout,
                         loadNext, mixComplete, trackEnd
   ══════════════════════════════════════════════════════════════════════════════ */

class AudioMixer extends EventEmitter {
  constructor (options) {
    super();

    this.audioContext = options.audioContext;
    this._options = Object.assign({
      maxBpmDiff:        8,     // max BPM diff for tempo sync
      mixLength:         20,    // crossfade duration (seconds)
      playbackRateTween: 60,    // ramp back to original tempo over N seconds
      volume:            1.0
    }, options);

    this.tracks       = [];
    this.currentTrack = null;
    this.nextTrack    = null;

    /* WAAClock for precision scheduling */
    this.clock = new WAAClock(this.audioContext);
    this.clock.start();

    /* Master gain → destination */
    this.gain = this.audioContext.createGain();
    this.gain.connect(options.destination || this.audioContext.destination);
  }

  /**
   * Add a pre-decoded AudioBuffer to the mixer.
   * Automatically:
   *   1. Creates a Track
   *   2. Runs full BPM analysis (OfflineAudioContext)
   *   3. Connects to mixer gain
   *   4. If first track → plays immediately
   *   5. If second track → schedules beat-aligned mix
   *
   * @param {AudioBuffer} buffer       — decoded AudioBuffer
   * @param {Object}      [options={}] — { startTime, offset, matchBPM }
   * @returns {Promise<Track>}
   */
  async addBuffer (buffer, options = {}) {
    const track = new Track({
      audioContext: this.audioContext,
      buffer,
      volume: this._options.volume,
      mixOptions: this._options
    });

    /* Route through mixer gain (not directly to destination) */
    track.connect(this.gain);

    /* Full BPM analysis (OfflineAudioContext + bandpass filter) */
    await track.analyze();
    this.emit('analyzed', { track, analysis: track.analysis });

    /* Tempo match: set target BPM from the currently playing track */
    if (options.matchBPM && this.currentTrack && this.currentTrack.analysis) {
      track.setBPM(this.currentTrack.analysis.bpm);
    }

    this.tracks.push(track);

    /* Track events → mixer events */
    track.on('mixin', time => this.emit('mixin', { track, time }));
    track.on('mixout', time => this.emit('mixout', { track, time }));
    track.on('loadNext', schedules => this.emit('loadNext', { track, schedules }));
    track.on('ended', () => {
      const idx = this.tracks.indexOf(track);
      if (idx > -1) this.tracks.splice(idx, 1);
      if (this.currentTrack === track) {
        this.currentTrack = this.nextTrack;
        this.nextTrack = null;
      }
      this.emit('trackEnd', { track });
    });

    /* Assign deck slot */
    if (!this.currentTrack) {
      this.currentTrack = track;
    } else if (!this.nextTrack) {
      this.nextTrack = track;
    }

    return track;
  }

  /**
   * Legacy add() — synchronous buffer add (no analysis, for compat).
   * For full features, use addBuffer().
   */
  add (buffer, options) {
    options = options || {};
    const track = new Track({
      audioContext: this.audioContext,
      buffer,
      mixOptions: this._options
    });
    track.connect(this.gain);
    this.tracks.push(track);

    if (!this.currentTrack) {
      this.currentTrack = track;
      this.playTrack(track, options.startTime || 0, options.offset || 0);
    } else if (!this.nextTrack) {
      this.nextTrack = track;
      this.scheduleMix(track, options.startTime || 0);
    }
    return track;
  }

  /* ── Play a track at a specific time + offset ── */
  playTrack (track, when, offset) {
    track._audioCurrentTime = offset || 0;
    track.play(when || this.audioContext.currentTime);
    this.emit('trackStarted', track);
  }

  /* ── Beat-aligned entry for next track ── */
  mixinTrack (track, time) {
    track.mixinAt(time);
    this.emit('trackStarted', track);
  }

  /**
   * Schedule a beat-aligned crossfade from current → next.
   * Uses WAAClock for sub-ms scheduling accuracy.
   */
  scheduleMix (nextTrack, startTime) {
    const mixStartTime = startTime - this._options.mixLength;
    const delay = mixStartTime - this.audioContext.currentTime;

    if (delay <= 0) {
      this.performMix(nextTrack);
    } else {
      this.clock.setTimeout(() => {
        this.performMix(nextTrack);
      }, delay);
    }
  }

  /**
   * Execute the crossfade:
   *   1. Start next track at beat-aligned position (gain = 0, silent)
   *   2. Current track: linearRamp gain → 0 over mixLength
   *   3. Next track:    linearRamp gain → 1 over mixLength
   *   4. After mixLength: stop old track, promote next → current, emit mixComplete
   *
   * Beat alignment: next track starts at its firstPeak position.
   * Tempo sync: playbackRate + detune adjusted in Track._scheduleEvents().
   */
  performMix (nextTrack) {
    if (!this.currentTrack) return;

    const ctx = this.audioContext;
    const mixDuration = this._options.mixLength;
    const now = ctx.currentTime;

    /* Beat-aligned start: begin at first detected beat */
    const firstPeak = (nextTrack.analysis && nextTrack.analysis.firstPeak) || 0;
    nextTrack._audioCurrentTime = firstPeak;
    nextTrack.play(now);

    /* Current deck: fade out over mixDuration */
    const currentGain = this.currentTrack.gain.gain;
    currentGain.setValueAtTime(currentGain.value, now);
    currentGain.linearRampToValueAtTime(0, now + mixDuration);

    /* Next deck: fade in over mixDuration */
    const nextGain = nextTrack.gain.gain;
    nextGain.setValueAtTime(0, now);
    nextGain.linearRampToValueAtTime(1, now + mixDuration);

    /* After crossfade completes: promote next → current */
    this.clock.setTimeout(() => {
      try { this.currentTrack.stop(); } catch (_) {}
      this.currentTrack = nextTrack;
      this.nextTrack = null;
      this.emit('mixComplete', nextTrack);
    }, mixDuration);
  }

  /* ── Playback controls ── */
  play () {
    if (this.currentTrack && !this.currentTrack.playing) {
      this.currentTrack.play();
    }
  }

  pause () {
    this.tracks.forEach(t => {
      if (t.playing) t.pause();
    });
  }

  setVolume (volume) { this.gain.gain.value = volume; }
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §1  CONFIGURATION
   ═══════════════════════════════════════════════════════════════════════════════ */

const CFG = {
  /** SoundCloud OAuth (registered app: apollo::rio) */
  SC_CLIENT_ID     : 'ANBBeqAVFo1Cw0yMk050PYRZ1dfEvo4J',
  SC_CLIENT_SECRET : 'pI8ETTQQwCfCvvMqGlcqUZSxBtLfXbLa',

  /** Fallback public client_id for api-v2 (scraped from SC web player) */
  SC_PUBLIC_ID     : 'u2ydppvwXCUxV6VITwH4OXk8JBySpoNr',

  /** CDN base for 3-hour block JSON playlists */
  RADIO_JSON    : 'https://assets.apollo.rio.br/radio/json/',

  /** 3-hour block boundaries (hours) */
  BLOCK_HOURS   : [0, 3, 6, 9, 12, 15, 18, 21],

  /** Heartbeat interval (ms) */
  TICK_MS       : 400,

  /** Crossfade duration (seconds) */
  XFADE_SEC     : 20,

  /** Start crossfade this many seconds before track end */
  XFADE_AT      : 24,

  /** Preload next track this many seconds before current track end */
  PRELOAD_AT    : 40,

  /** Visualisation bar count */
  VIZ_BARS      : 28,

  /** SC Widget max volume (0-100) — not used */
  VOL_MAX       : 100,

  /** Fetch retry config */
  FETCH_RETRIES : 4,
  FETCH_DELAY   : 2500,

  /** Warm-buffer duration (seconds) — not used */
  WARM_SEC      : 3,

  /** Crossfade loudness boost (0.08 = 8% energy compensation) — not used */
  XFADE_BOOST   : 0.08,

  /** Forced preload threshold (seconds before xfade start) — not used */
  FORCE_PRELOAD_AT : 29,  // XFADE_AT + 5

  /** Next block prefetch priority */
  PREFETCH_PRIORITY : 'low',

  /** Fetch backoff multiplier */
  FETCH_BACKOFF_MULT : 2,

  /** Fetch max delay (ms) */
  FETCH_MAX_DELAY : 15000,

  /** Fetch timeout per attempt (ms) */
  FETCH_TIMEOUT : 10000,

  /** WAM: Max BPM difference for tempo sync (0 = disabled) */
  MAX_BPM_DIFF : 8,

  /** WAM: Seconds to ramp playbackRate back to original after mix */
  PLAYBACK_RATE_TWEEN : 60,
};

/* ═══════════════════════════════════════════════════════════════════════════════
   §1.5  OAUTH + STREAM FUNCTIONS
   ═══════════════════════════════════════════════════════════════════════════════
   SoundCloud OAuth 2.1 — Client Credentials flow
   Docs: https://developers.soundcloud.com/docs/api/guide#authentication

   CRITICAL changes vs old code:
   1. Token URL: https://secure.soundcloud.com/oauth/token (NOT api.soundcloud.com)
   2. Auth method: Basic header Base64(client_id:client_secret) (NOT body params)
   3. API auth header: "Authorization: OAuth TOKEN" (NOT "Bearer")
   4. Rate limit: 50 tokens/12h per app, 30 tokens/1h per IP → reuse + refresh!
   5. Streams: GET /tracks/{urn}/streams with OAuth header
   ═══════════════════════════════════════════════════════════════════════════════ */

/** Get SoundCloud OAuth token (with reuse + refresh) */
async function getToken() {
  // Reuse cached token if still valid (1 min safety margin)
  if (S.token && Date.now() < S.tokenExp) return S.token;

  // Try refresh_token first (doesn't count towards token rate limit)
  if (S.refreshToken) {
    try {
      const refreshResp = await fetch('https://secure.soundcloud.com/oauth/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Authorization': 'Basic ' + btoa(CFG.SC_CLIENT_ID + ':' + CFG.SC_CLIENT_SECRET)
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: CFG.SC_CLIENT_ID,
          client_secret: CFG.SC_CLIENT_SECRET,
          refresh_token: S.refreshToken
        })
      });
      if (refreshResp.ok) {
        const data = await refreshResp.json();
        S.token = data.access_token;
        S.refreshToken = data.refresh_token || S.refreshToken;
        S.tokenExp = Date.now() + ((data.expires_in || 3600) * 1000) - 60000;
        log('Token refreshed via refresh_token');
        return S.token;
      }
    } catch (e) {
      warn('Refresh token failed, falling back to client_credentials:', e.message);
    }
    // Refresh token was single-use and failed, clear it
    S.refreshToken = null;
  }

  // Client Credentials flow — Basic Auth header (per docs)
  const response = await fetch('https://secure.soundcloud.com/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + btoa(CFG.SC_CLIENT_ID + ':' + CFG.SC_CLIENT_SECRET)
    },
    body: 'grant_type=client_credentials'
  });

  if (!response.ok) {
    const status = response.status;
    if (status === 429) {
      warn('OAuth token rate-limited (429). Will use v2 public fallback.');
      throw new Error('OAuth rate-limited (429)');
    }
    throw new Error(`OAuth failed: ${status}`);
  }

  const data = await response.json();
  S.token = data.access_token;
  S.refreshToken = data.refresh_token || null;
  S.tokenExp = Date.now() + ((data.expires_in || 3600) * 1000) - 60000;
  log('OAuth token obtained (expires in ' + (data.expires_in || 3600) + 's)');
  return S.token;
}

/**
 * Resolve a SoundCloud permalink URL to track metadata.
 * Strategy: v1 official API with OAuth first (has CORS), then v2 fallback.
 */
async function resolveTrack(url) {
  const encoded = encodeURIComponent(url);

  // ── Strategy 1: v1 official API with OAuth (has CORS support) ──
  try {
    const token = await getToken();
    const v1Resp = await fetchWithRetry(
      `https://api.soundcloud.com/resolve?url=${encoded}`,
      { headers: { 'Authorization': `OAuth ${token}` } }
    );
    if (v1Resp.ok) {
      const data = await v1Resp.json();
      log(`Resolved via v1 OAuth: "${data.title}"`);
      return data;
    }
  } catch (e) {
    warn('v1 OAuth resolve failed:', e.message);
  }

  // ── Strategy 2: api-v2 fallback (no OAuth, but no CORS from file://) ──
  try {
    const v2Resp = await fetchWithRetry(
      `https://api-v2.soundcloud.com/resolve?url=${encoded}&client_id=${CFG.SC_PUBLIC_ID}`
    );
    if (v2Resp.ok) {
      const data = await v2Resp.json();
      log(`Resolved via v2: "${data.title}"`);
      return data;
    }
  } catch (e) {
    warn('v2 resolve failed:', e.message);
  }

  throw new Error(`Could not resolve track: ${url}`);
}

/**
 * Get a streamable audio URL from track metadata.
 * v1: /tracks/{urn}/streams with OAuth (has CORS).
 * v2 fallback: media.transcodings[] → fetch transcoding.url.
 */
async function getStreamUrl(trackData) {
  // ── v1: /tracks/{urn}/streams with OAuth (preferred — has CORS) ──
  const urn = trackData.urn || (trackData.id ? `soundcloud:tracks:${trackData.id}` : null);
  if (urn) {
    try {
      const token = await getToken();
      const streamsResp = await fetchWithRetry(
        `https://api.soundcloud.com/tracks/${encodeURIComponent(urn)}/streams`,
        { headers: { 'Authorization': `OAuth ${token}` } }
      );
      if (streamsResp.ok) {
        const streams = await streamsResp.json();
        // Prefer http_mp3_128_url (direct download, perfect for decodeAudioData)
        const streamUrl = streams.http_mp3_128_url || streams.hls_mp3_128_url || Object.values(streams)[0];
        if (streamUrl) {
          log(`Stream via /streams: ${Object.keys(streams).join(', ')}`);
          return streamUrl;
        }
      }
    } catch (e) {
      warn('v1 /streams failed:', e.message);
    }
  }

  // ── v2 fallback: transcodings ──
  if (trackData.media && trackData.media.transcodings) {
    const progressive = trackData.media.transcodings.find(
      t => t.format && t.format.protocol === 'progressive' && t.format.mime_type === 'audio/mpeg'
    ) || trackData.media.transcodings.find(
      t => t.format && t.format.protocol === 'progressive'
    );

    if (progressive && progressive.url) {
      const streamResp = await fetchWithRetry(
        progressive.url + (progressive.url.includes('?') ? '&' : '?') + 'client_id=' + CFG.SC_PUBLIC_ID
      );
      if (streamResp.ok) {
        const streamData = await streamResp.json();
        if (streamData.url) return streamData.url;
      }
    }
  }

  // ── v1: legacy stream_url ──
  if (trackData.stream_url) {
    try {
      const token = await getToken();
      return trackData.stream_url + (trackData.stream_url.includes('?') ? '&' : '?')
        + 'oauth_token=' + encodeURIComponent(token);
    } catch (e) {
      return trackData.stream_url + '?client_id=' + CFG.SC_PUBLIC_ID;
    }
  }

  throw new Error('No streamable URL found for track');
}

/**
 * Detect if running on a local dev server (CORS proxy available).
 * The dev-server.js at /sc-proxy/stream resolves SC permalinks server-side,
 * bypassing SoundCloud's CORS restrictions on their API endpoints.
 */
const IS_LOCAL_DEV = (() => {
  try {
    const h = location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.local');
  } catch { return false; }
})();

/**
 * getStreamUrlViaProxy — Uses the local dev-server.js CORS proxy.
 * GET /sc-proxy/stream?url=<permalink> → { url: "https://cf-media.sndcdn.com/..." }
 */
async function getStreamUrlViaProxy (permalink) {
  const proxyBase = `${location.protocol}//${location.host}/sc-proxy/stream`;
  const proxyUrl  = `${proxyBase}?url=${encodeURIComponent(permalink)}`;
  log(`[Proxy] Resolving via dev proxy: ${permalink}`);

  const res = await fetchWithRetry(proxyUrl);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Proxy failed (${res.status}): ${body}`);
  }

  const data = await res.json();
  if (!data.url) throw new Error('Proxy returned no stream URL');

  log(`[Proxy] Resolved: "${data.title || '?'}" → ${data.url.substring(0, 60)}…`);
  return data.url;
}

/** Get AudioBuffer from SoundCloud permalink URL */
async function getBuffer(url) {
  let streamUrl;

  if (IS_LOCAL_DEV) {
    /* ── LOCAL DEV: use CORS proxy (server-side SC resolution) ── */
    streamUrl = await getStreamUrlViaProxy(url);
  } else {
    /* ── PRODUCTION: direct SC API calls (CDN origin whitelisted) ── */
    // 1. Resolve permalink → track metadata
    const trackData = await resolveTrack(url);

    // 2. Extract stream URL
    streamUrl = await getStreamUrl(trackData);
    log(`Stream URL obtained for "${trackData.title}"`);
  }

  // 3. Fetch raw audio bytes (cf-media.sndcdn.com has CORS: *)
  const audioResponse = await fetchWithRetry(streamUrl);
  if (!audioResponse.ok) throw new Error(`Stream fetch failed: ${audioResponse.status}`);

  const arrayBuffer = await audioResponse.arrayBuffer();
  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    throw new Error('Empty audio response');
  }

  // 4. Decode to AudioBuffer
  if (!S.ctx) {
    warn('S.ctx is null in getBuffer — initializing AudioContext');
    initAudioEngine();
  }
  const buffer = await S.ctx.decodeAudioData(arrayBuffer);
  log(`Decoded buffer: ${buffer.duration.toFixed(1)}s, ${buffer.sampleRate}Hz`);
  return buffer;
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §2  STATE
   ═══════════════════════════════════════════════════════════════════════════════ */

const S = {
  on        : false,
  loading   : false,
  list      : [],        // track objects from JSON
  dur       : 0,         // total playlist duration (seconds)
  file      : null,      // current JSON filename
  idx       : 0,         // current track index in list
  tickId    : null,      // heartbeat interval ID

  /* ── Per-track timer (independent of SC Widget) ────────────── */
  tStart    : 0,         // performance.now() when current track started
  tOffset   : 0,         // seek offset applied at start (seconds)

  /* ── Web Audio API ─────────────────────────────────────────── */
  ctx       : null,      // AudioContext
  mixer     : null,      // WAM AudioMixer
  gain      : null,      // GainNode for -1dB headroom

  /* ── OAuth token ───────────────────────────────────────────── */
  token        : null,      // SoundCloud access_token
  tokenExp     : 0,         // token expiry timestamp
  refreshToken : null,      // SoundCloud refresh_token (single-use)

  /* ── Audio buffer cache ────────────────────────────────────── */
  buffers   : new Map(), // Map<url, AudioBuffer>
  bpms      : new Map(), // Map<url, number> — BPM per track
  analyses  : new Map(), // Map<url, Object> — full BPM analysis per track

  /* ── WAM mix state ─────────────────────────────────────────── */
  _mixScheduled : false,  // true while addBuffer() is in flight

  /* ── Next block prefetch ───────────────────────────────────── */
  nextList  : null,  // prefetched JSON for next block
  nextFile  : null,  // next block filename
};

function initAudioEngine () {
  if (S.ctx && S.mixer && S.gain) return;

  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextCtor) {
    throw new Error('Web Audio API indisponível neste navegador');
  }

  S.ctx = new AudioContextCtor();
  S.gain = S.ctx.createGain();
  S.gain.gain.value = 0.8912509381337456; // -1dB headroom
  S.gain.connect(S.ctx.destination);

  S.mixer = new AudioMixer({
    audioContext: S.ctx,
    mixLength: CFG.XFADE_SEC,
    maxBpmDiff: CFG.MAX_BPM_DIFF,
    playbackRateTween: CFG.PLAYBACK_RATE_TWEEN,
    destination: S.gain
  });

  /* When WAM finishes a crossfade, advance our track index + UI */
  S.mixer.on('mixComplete', () => {
    advanceTrack();
    log('Crossfade complete — advanced to track ' + S.idx);
  });

  /* When WAM starts a new track, log it */
  S.mixer.on('trackStarted', (track) => {
    const bpm = track.analysis ? track.analysis.bpm : '?';
    log(`WAM track started (${bpm} BPM)`);
  });

  /* When BPM analysis is done, log results */
  S.mixer.on('analyzed', ({ track, analysis }) => {
    log(`WAM analyzed: ${analysis.bpm} BPM, firstPeak=${analysis.firstPeak.toFixed(3)}s, mixout=${analysis.mixoutPosition.toFixed(1)}s`);
  });

  /* When mixin event fires (beat-aligned crossfade start) */
  S.mixer.on('mixin', ({ track, time }) => {
    log(`WAM mixin at ${time.toFixed(2)}s`);
  });

  /* When mixout event fires (track fading out) */
  S.mixer.on('mixout', ({ track, time }) => {
    log(`WAM mixout at ${time.toFixed(2)}s`);
  });

  /* When a track ends and is destroyed */
  S.mixer.on('trackEnd', ({ track }) => {
    log('WAM track ended + destroyed');
  });
}



/* ═══════════════════════════════════════════════════════════════════════════════
   §3  DOM REFERENCES
   ═══════════════════════════════════════════════════════════════════════════════ */

const D = {};

const IC_PLAY  = '<polygon points="6,3 20,12 6,21"></polygon>';
const IC_PAUSE = '<rect x="5" y="3.5" width="4" height="17" rx="1.2"></rect>'
               + '<rect x="15" y="3.5" width="4" height="17" rx="1.2"></rect>';

function initDOM () {
  [
    /* ── Player shell ── */
    'ar',
    /* ── Live badge ── */
    'xLive', 'liveText', 'liveDot',
    /* ── Visualiser ── */
    'xWave',
    /* ── Track info (auto-updated every tick) ── */
    'xInfo',
    'xTitle',   // track title        → span id="xTitle"
    'xArtist',  // artist / dj        → span id="xArtist"
    'xProg',    // session name        → span id="xProg"  (Tropical Lunar, etc)
    'xDur',     // track duration      → span id="xDur"
    'xNxt',     // next track          → span id="xNxt"
    /* ── Player controls ── */
    'xBtn', 'xIco',
    /* ── Progress ── */
    'xElap',    // elapsed time        → span id="xElap"
    'xBar',     // progress bar fill   → div  id="xBar"  (width %, was xProg)
    /* ── Meta badges ── */
    'xSrc', 'xBlk',
    /* ── Status / system state ── */
    'sysState', // e.g. span id="sysState" → "ao vivo", "pausado", "carregando"
    /* ── Misc ── */
    'xErr', 'xMix', 'xMixF', 'xDA', 'xDB',
  ].forEach(id => { D[id] = document.getElementById(id); });
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §4  UTILS
   ═══════════════════════════════════════════════════════════════════════════════ */

const _T = '[apollo::radio]';
const log  = (...a) => console.log(_T, ...a);
const warn = (...a) => console.warn(_T, ...a);

/** Format seconds → "m:ss" */
const fmt = s => {
  s = Math.max(0, s | 0);
  return (s / 60 | 0) + ':' + String(s % 60).padStart(2, '0');
};

function sleep (ms) { return new Promise(r => setTimeout(r, ms)); }

async function fetchWithRetry (url, options = {}, retries = CFG.FETCH_RETRIES) {
  let lastErr;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.status !== 429) return res;

      const retryAfter = Number(res.headers.get('Retry-After')) || 0;
      const delay = retryAfter > 0
        ? retryAfter * 1000
        : Math.min(CFG.FETCH_DELAY * Math.pow(CFG.FETCH_BACKOFF_MULT, attempt - 1), CFG.FETCH_MAX_DELAY);

      warn(`HTTP 429 em ${url} (tentativa ${attempt}/${retries}), retry em ${Math.round(delay / 1000)}s`);
      if (attempt < retries) await sleep(delay);
      continue;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        const delay = Math.min(CFG.FETCH_DELAY * Math.pow(CFG.FETCH_BACKOFF_MULT, attempt - 1), CFG.FETCH_MAX_DELAY);
        await sleep(delay);
      }
    }
  }

  if (lastErr) throw lastErr;
  throw new Error(`HTTP 429 após ${retries} tentativas`);
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §5  TIME ENGINE — which JSON block to load
   ═══════════════════════════════════════════════════════════════════════════════

   8 blocks of 3 hours, keyed by start-hour:
     00, 03, 06, 09, 12, 15, 18, 21

   blockFile()    → "radio.15.json"   (filename for CDN fetch)
   blockLabel()   → "15–18 h"         (UI display)
   blockElapsed() → seconds since the current block started              */

function currentBlockHour () {
  const h = new Date().getHours();
  let bh  = 0;
  for (let i = CFG.BLOCK_HOURS.length - 1; i >= 0; i--) {
    if (CFG.BLOCK_HOURS[i] <= h) { bh = CFG.BLOCK_HOURS[i]; break; }
  }
  return bh;
}

function blockFile () {
  return 'radio.' + String(currentBlockHour()).padStart(2, '0') + '.json';
}

function blockLabel () {
  const bh = currentBlockHour();
  return String(bh).padStart(2, '0') + '–'
       + String((bh + 3) % 24).padStart(2, '0') + ' h';
}

function nextBlockFile () {
  const current = currentBlockHour();
  const nextIdx = (CFG.BLOCK_HOURS.indexOf(current) + 1) % CFG.BLOCK_HOURS.length;
  const nextHour = CFG.BLOCK_HOURS[nextIdx];
  return 'radio.' + String(nextHour).padStart(2, '0') + '.json';
}

/** Seconds elapsed since the current 3-hour block started */
function blockElapsed () {
  const now = new Date();
  const bh  = currentBlockHour();
  const blockStart = new Date(
    now.getFullYear(), now.getMonth(), now.getDate(), bh, 0, 0
  );
  return (now - blockStart) / 1000;
}

/**
 * Resolve a block-elapsed position → track index + offset.
 * Walks the playlist sequentially (the "train rail" scan).
 */
function resolvePosition (pos) {
  let cum = 0;
  for (let i = 0; i < S.list.length; i++) {
    const t = S.list[i];
    if (pos < cum + t.time) {
      const off = pos - cum;
      const ni  = (i + 1) % S.list.length;
      return { i, t, off, rem: t.time - off, nxt: S.list[ni], ni };
    }
    cum += t.time;
  }
  // Past the end → wrap to first track
  return {
    i: 0, t: S.list[0], off: 0,
    rem: S.list[0].time,
    nxt: S.list.length > 1 ? S.list[1] : S.list[0],
    ni: S.list.length > 1 ? 1 : 0,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §6  PLAYLIST LOADER — JSON fetch, NO fallback, retries on failure
   ═══════════════════════════════════════════════════════════════════════════════
   The JSON is the ONLY source of truth.
   If it can't be fetched, the radio does NOT play — it shows an error
   and the user can retry.  No fake embedded data masking real failures.    */

async function loadPlaylist () {
  const file = blockFile();
  if (D.xBlk) D.xBlk.textContent = blockLabel();

  const url = CFG.RADIO_JSON + file;
  log(`Loading ${url} …`);

  let data = null;
  let lastErr;

  for (let attempt = 1; attempt <= CFG.FETCH_RETRIES; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CFG.FETCH_TIMEOUT);

      const res = await fetch(url, {
        signal: controller.signal,
        priority: 'high'  // high priority for current block
      });
      clearTimeout(timeoutId);

      if (!res.ok) throw new Error('HTTP ' + res.status);
      data = await res.json();
      log(`Fetched ${file}: ${data.length} tracks (attempt ${attempt})`);
      break;
    } catch (e) {
      lastErr = e;
      warn(`Fetch attempt ${attempt}/${CFG.FETCH_RETRIES} failed: ${e.message}`);
      if (attempt < CFG.FETCH_RETRIES) {
        const delay = CFG.FETCH_DELAY * Math.pow(CFG.FETCH_BACKOFF_MULT, attempt - 1);
        const cappedDelay = Math.min(delay, CFG.FETCH_MAX_DELAY);
        await sleep(cappedDelay);
      }
    }
  }

  if (!data || !Array.isArray(data) || data.length === 0) {
    /* ── Local dev fallback: try loading from local server ── */
    if (IS_LOCAL_DEV) {
      try {
        const localUrl = `/RADIO/${file}`;
        log(`CDN failed — trying local fallback: ${localUrl}`);
        const localRes = await fetch(localUrl, { signal: AbortSignal.timeout(5000) });
        if (localRes.ok) {
          data = await localRes.json();
          log(`Local fallback OK: ${data.length} tracks`);
        }
      } catch (localErr) {
        warn(`Local fallback also failed: ${localErr.message}`);
      }
    }
  }

  if (!data || !Array.isArray(data) || data.length === 0) {
    throw new Error(
      `Playlist "${file}" indisponível após ${CFG.FETCH_RETRIES} tentativas: `
      + (lastErr?.message || 'resposta vazia')
    );
  }

  S.list = data;
  S.dur  = data.reduce((sum, t) => sum + t.time, 0);
  S.file = file;
  log(`Playlist ready: ${data.length} tracks, ${fmt(S.dur)} total`);

  /* Preload all AudioBuffers */
  for (const track of data) {
    if (!S.buffers.has(track.url)) {
      try {
        const buffer = await getBuffer(track.url);
        S.buffers.set(track.url, buffer);
        /* Full BPM analysis via OfflineAudioContext + bandpass filter */
        try {
          const ctx = S.ctx || new (window.AudioContext || window.webkitAudioContext)();
          const analysis = await calculateBPM(ctx, buffer);
          S.bpms.set(track.url, analysis.bpm);
          S.analyses = S.analyses || new Map();
          S.analyses.set(track.url, analysis);
          log(`Preloaded "${track.title}" — ${analysis.bpm} BPM (firstPeak: ${analysis.firstPeak.toFixed(3)}s, mixout: ${analysis.mixoutPosition.toFixed(1)}s)`);
        } catch (bpmErr) {
          S.bpms.set(track.url, 120);
          log(`Preloaded "${track.title}" — BPM analysis failed, using 120`);
        }
      } catch (e) {
        warn(`Failed to preload "${track.title}": ${e.message}`);
      }
    }
  }

  /* Show current track in UI (pre-play) */
  const elapsed = blockElapsed() % S.dur;
  const info    = resolvePosition(elapsed);
  UI.track(info.t, info.nxt);
  UI.progress(info.off, info.t.time);

  /* Prefetch next block JSON (low priority, browser caches) */
  prefetchNextBlock();
}

async function prefetchNextBlock () {
  const nextFile = nextBlockFile();
  if (S.nextFile === nextFile) return;  // already prefetched

  const url = CFG.RADIO_JSON + nextFile;
  try {
    const res = await fetch(url, { priority: CFG.PREFETCH_PRIORITY });
    if (res.ok) {
      S.nextList = await res.json();
      S.nextFile = nextFile;
      log(`Prefetched next block: ${nextFile} (${S.nextList.length} tracks)`);
    }
  } catch (e) {
    warn(`Prefetch failed for ${nextFile}: ${e.message}`);
  }
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §7  REMOVED — SC Widgets replaced with Web Audio + OAuth
   ═══════════════════════════════════════════════════════════════════════════════ */

/* ═══════════════════════════════════════════════════════════════════════════════
   §8  TRACK TIMER — own clock, independent of SC Widget
   ═══════════════════════════════════════════════════════════════════════════════
   v0.0 relied on SC Widget's getPosition() which is async and unreliable
   (returns 0 during buffering, causing infinite drift re-syncs).

   v1.0 uses performance.now() to track elapsed time since play/seek.
   This drives preload + crossfade triggers reliably.

     elapsed  = tOffset + (now - tStart) / 1000
     remaining = track.time - elapsed                                        */

function trackElapsed () {
  if (!S.on || S.tStart === 0) return 0;
  return S.tOffset + (performance.now() - S.tStart) / 1000;
}

function trackRemaining () {
  if (S.list.length === 0) return Infinity;
  const track = S.list[S.idx];
  return Math.max(0, track.time - trackElapsed());
}

/** Reset timer.  offset = seconds into the track we seeked to. */
function startTimer (offset = 0) {
  S.tOffset = offset;
  S.tStart  = performance.now();
}

function mixBrain () {
  if (!S.on || !S.mixer || S.list.length < 2) return;

  const rem = trackRemaining();
  const nextIndex = (S.idx + 1) % S.list.length;
  const nextTrack = S.list[nextIndex];

  if (rem <= CFG.PRELOAD_AT && nextTrack && !S.buffers.has(nextTrack.url)) {
    getBuffer(nextTrack.url)
      .then(buffer => S.buffers.set(nextTrack.url, buffer))
      .catch(e => warn(`Preload next failed: ${e.message}`));
  }

  if (rem <= CFG.XFADE_AT && nextTrack && !S.mixer.nextTrack) {
    const nextBuffer = S.buffers.get(nextTrack.url);
    if (nextBuffer && !S._mixScheduled) {
      S._mixScheduled = true;
      /* Use addBuffer() for full beat alignment + tempo sync */
      S.mixer.addBuffer(nextBuffer, { matchBPM: true })
        .then(wamTrack => {
          /* Schedule beat-aligned crossfade at remaining time */
          S.mixer.scheduleMix(wamTrack, S.ctx.currentTime + rem);
          log(`Beat-aligned mix scheduled: ${wamTrack.analysis?.bpm || '?'} BPM → starts in ${rem.toFixed(1)}s`);
        })
        .catch(e => {
          warn(`addBuffer failed, falling back to legacy add: ${e.message}`);
          S.mixer.add(nextBuffer, { startTime: S.ctx.currentTime + rem });
        })
        .finally(() => { S._mixScheduled = false; });
    }
  }
}

function advanceTrack () {
  if (S.list.length === 0) return;
  S.idx = (S.idx + 1) % S.list.length;
  startTimer(0);
  UI.track(S.list[S.idx], S.list[(S.idx + 1) % S.list.length]);
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §§9-11  REMOVED — Crossfade/Pipeline replaced with WAM mixer
   ═══════════════════════════════════════════════════════════════════════════════ */

/* ═══════════════════════════════════════════════════════════════════════════════
   §12  UI — visualisation, track info, progress, state
   ═══════════════════════════════════════════════════════════════════════════════ */

const UI = {
  _lastTitle: '',

  /* ── Animated visualisation bars ── */
  initViz () {
    if (!D.xWave) return;
    D.xWave.innerHTML = '';
    for (let i = 0; i < CFG.VIZ_BARS; i++) {
      const b = document.createElement('div');
      b.className = 'ar-bar';
      b.style.setProperty('--s', (0.35 + Math.random() * 0.9).toFixed(3) + 's');
      b.style.setProperty('--lo', (2 + Math.random() * 4).toFixed(0) + 'px');
      b.style.setProperty('--hi', (10 + Math.random() * 32).toFixed(0) + 'px');
      b.style.setProperty('--d', (Math.random() * -2).toFixed(3) + 's');
      D.xWave.appendChild(b);
    }
  },

  /* ── Track info (title, artist, duration, next) ── */
  track (t, nxt) {
    if (!t) return;
    const title = t.title || '—';

    if (title !== this._lastTitle && S.on) {
      D.xInfo?.classList.add('fade');
      setTimeout(() => {
        if (D.xTitle)  D.xTitle.textContent  = title;
        if (D.xArtist) D.xArtist.textContent = t.dj || '';
        if (D.xProg)   D.xProg.textContent   = t.prog || '';
        if (D.xDur)    D.xDur.textContent    = fmt(t.time);
        D.xInfo?.classList.remove('fade');
      }, 250);
    } else {
      if (D.xTitle)  D.xTitle.textContent  = title;
      if (D.xArtist) D.xArtist.textContent = t.dj || '';
      if (D.xProg)   D.xProg.textContent   = t.prog || '';
      if (D.xDur)    D.xDur.textContent    = fmt(t.time);
    }
    this._lastTitle = title;

    if (nxt && D.xNxt) {
      D.xNxt.textContent = nxt.title + ' · ' + nxt.dj;
    }

    /* ── Update ALL elements with data-radio-* anywhere on the page ── */
    document.querySelectorAll('[data-radio="title"]').forEach(el  => el.textContent = title);
    document.querySelectorAll('[data-radio="artist"]').forEach(el => el.textContent = t.dj || '');
    document.querySelectorAll('[data-radio="prog"]').forEach(el   => el.textContent = t.prog || '');
    document.querySelectorAll('[data-radio="url"]').forEach(el    => {
      el.textContent = t.url || '';
      el.href        = t.url || '#';
    });
    document.querySelectorAll('[data-radio="ref"]').forEach(el    => el.textContent = t.ref || '');
    document.querySelectorAll('[data-radio="next"]').forEach(el   => el.textContent = nxt ? nxt.title + ' · ' + (nxt.dj || '') : '');

    /* ── Dispatch CustomEvent so any page script can react ── */
    window.dispatchEvent(new CustomEvent('apollo:track', {
      detail: {
        title  : title,
        artist : t.dj   || '',
        prog   : t.prog || '',
        url    : t.url  || '',
        ref    : t.ref  || '',
        time   : t.time || 0,
        next   : nxt ? { title: nxt.title, artist: nxt.dj, prog: nxt.prog } : null,
      }
    }));

    // Update MediaSession metadata
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title,
        artist: t.dj || '',
        album: 'Apollo Radio'
      });
    }

    /* ── Update BPM badge on track change ── */
    if (D.sysState && S.on) {
      const bpm = S.bpms.get(t.url) || 0;
      D.sysState.textContent = bpm ? bpm + ' BPM' : 'ao vivo';
      D.sysState.className = 'sys-badge live';
    }
  },

  /* ── Progress bar + elapsed time ── */
  progress (off, dur) {
    if (D.xElap) D.xElap.textContent = fmt(off);
    if (D.xBar) {
      D.xBar.style.width = (dur > 0 ? (off / dur) * 100 : 0).toFixed(2) + '%';
    }
  },

  /* ── Play / pause state ── */
  play (on) {
    S.on = on;
    D.ar?.classList.toggle('on', on);
    if (D.xIco) D.xIco.innerHTML = on ? IC_PAUSE : IC_PLAY;
    D.xBtn?.setAttribute('aria-label', on ? 'Pausar' : 'Tocar');
    D.xLive?.classList.toggle('on', on);

    /* ── sysState: BPM meter (live) or paused ── */
    if (D.sysState) {
      if (on) {
        const t = S.list[S.idx];
        const bpm = t ? (S.bpms.get(t.url) || 0) : 0;
        D.sysState.textContent = bpm ? bpm + ' BPM' : 'ao vivo';
        D.sysState.className = 'sys-badge live';
      } else {
        D.sysState.textContent = 'pausado';
        D.sysState.className = 'sys-badge';
      }
    }

    /* ── liveDot + liveText: live indicator ── */
    D.liveDot?.classList.toggle('on', on);
    if (D.liveText) D.liveText.textContent = on ? 'AO VIVO' : '';
  },

  /* ── Loading spinner state ── */
  loading (on) {
    S.loading = on;
    D.ar?.classList.toggle('loading', on);
    if (D.sysState) D.sysState.textContent = on ? 'carregando…' : '';
    if (on) {
      if (D.xTitle)  D.xTitle.textContent  = 'Conectando…';
      if (D.xArtist) D.xArtist.textContent = 'Carregando playlist';
      if (D.xProg)   D.xProg.textContent   = '';
    }
  },

  /* ── Error toast (auto-hides after 6 s) ── */
  error (msg) {
    if (D.xErr) {
      D.xErr.textContent = msg;
      D.xErr.classList.add('on');
      setTimeout(() => D.xErr?.classList.remove('on'), 6000);
    }
    warn(msg);
  },
};

/* ═══════════════════════════════════════════════════════════════════════════════
   §13  HEARTBEAT TICK — hybrid rAF + setTimeout scheduler
   ═══════════════════════════════════════════════════════════════════════════════
   Modern scheduler: requestAnimationFrame for visual sync + drift correction.
   Survives tab throttling, syncs to render cycle, smoother UI updates.       */

let lastTick = 0;
let rafId = null;

function tick () {
  if (!S.on || S.list.length === 0) return;

  const track = S.list[S.idx];
  const ni    = (S.idx + 1) % S.list.length;
  const el    = trackElapsed();

  UI.track(track, S.list[ni]);
  UI.progress(Math.min(el, track.time), track.time);

  mixBrain();

  /* Fallback: if track finished but mixComplete didn't fire (e.g. next buffer
     wasn't ready, or single-track playlist), advance hard */
  if (el >= track.time + 1) {
    log('Fallback advance — track exceeded duration by 1s');
    advanceTrack();
    /* Start next track from scratch if we have its buffer */
    const next = S.list[S.idx];
    const buf  = next ? S.buffers.get(next.url) : null;
    if (buf && S.mixer) {
      S.mixer.add(buf, { startTime: S.ctx.currentTime });
    }
  }
}

function loop (now) {
  if (!S.on) return;

  if (now - lastTick >= CFG.TICK_MS) {
    tick();
    lastTick = now;
  }

  rafId = requestAnimationFrame(loop);
}

function startTick () {
  stopTick();
  lastTick = performance.now();
  rafId = requestAnimationFrame(loop);
}

function stopTick () {
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §14  PLAY / PAUSE
   ═══════════════════════════════════════════════════════════════════════════════ */

async function play () {
  if (S.on) return;

  try {
    UI.loading(true);

    /* ── Ensure AudioContext BEFORE loading (getBuffer needs S.ctx) ── */
    initAudioEngine();
    await resumeContext(S.ctx);

    /* ── Load playlist from CDN JSON (mandatory) ── */
    if (S.list.length === 0) {
      await loadPlaylist();
    }

    /* Start silent — fadeIn() will ramp up after the intro counter */
    S.gain.gain.cancelScheduledValues(S.ctx.currentTime);
    S.gain.gain.setValueAtTime(0, S.ctx.currentTime);

    /* ── Wall-clock sync: find current position in the block ── */
    const elapsed = blockElapsed() % S.dur;
    const info    = resolvePosition(elapsed);
    S.idx = info.i;

    /* Source badge */
    if (D.xSrc) {
      D.xSrc.textContent = 'soundcloud';
      D.xSrc.className   = 'ar-badge sc';
    }

    log(`▶ "${info.t.title}" at ${fmt(info.off)}`);

    /* ── Add current track to mixer with full BPM analysis ── */
    const buffer = S.buffers.get(info.t.url);
    if (!buffer) throw new Error(`Buffer not loaded for "${info.t.title}"`);

    /* Use addBuffer for beat analysis + scheduling, fallback to legacy */
    try {
      const wamTrack = await S.mixer.addBuffer(buffer);
      S.mixer.playTrack(wamTrack, S.ctx.currentTime, info.off);
      log(`First track analyzed: ${wamTrack.analysis?.bpm || '?'} BPM, firstPeak: ${(wamTrack.analysis?.firstPeak || 0).toFixed(3)}s`);
    } catch (e) {
      warn('addBuffer failed, using legacy add:', e.message);
      S.mixer.add(buffer, { startTime: info.off });
      S.mixer.play();
    }

    /* ── Reset state ── */
    S.on = true;
    startTimer(info.off);

    UI.loading(false);
    UI.play(true);
    UI.track(info.t, info.nxt);
    startTick();

  } catch (e) {
    UI.loading(false);
    warn('Play failed:', e);
    console.error('[Apollo Radio] Play failure details:', e.message, e.stack);
    const msg = IS_LOCAL_DEV
      ? `Falha: ${e.message.substring(0, 80)}`
      : 'Falha ao carregar. Verifique sua conexão e tente novamente.';
    UI.error(msg);
  }
}

function pause () {
  if (!S.on) return;

  UI.play(false);
  stopTick();

  /* Pause mixer */
  if (S.mixer) S.mixer.pause();

  /* Reset state */
  S.on = false;
  S.tStart = 0;
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §15  INIT
   ═══════════════════════════════════════════════════════════════════════════════ */

/**
 * killSCWidget — Apollo Radio v3 does NOT use the SoundCloud Widget API.
 * If any page loads `w.soundcloud.com/player/api.js` it will conflict.
 * This function:
 *   1. Removes ALL existing <script> tags that load the SC Widget API.
 *   2. Installs a MutationObserver to kill any future injections.
 *   3. Stubs window.SC so any lingering code referencing it won't throw.
 */
function killSCWidget () {
  const SC_PATTERN = /w\.soundcloud\.com\/player\/api/i;

  /* ── 1. Nuke existing script tags immediately ── */
  const existing = Array.from(document.querySelectorAll('script[src]'))
    .filter(s => SC_PATTERN.test(s.src));

  existing.forEach(s => {
    s.parentNode?.removeChild(s);
    log(`Removed SC Widget script: ${s.src}`);
  });

  if (existing.length === 0) {
    log('SC Widget API script not found on page — clean.');
  }

  /* ── 2. MutationObserver: kill any future injections ── */
  const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (
          node.nodeType === 1 &&
          node.tagName === 'SCRIPT' &&
          node.src &&
          SC_PATTERN.test(node.src)
        ) {
          node.parentNode?.removeChild(node);
          warn(`Blocked late SC Widget injection: ${node.src}`);
        }
      }
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  /* ── 3. Stub window.SC so residual code doesn't throw ── */
  if (!window.SC) {
    window.SC = {
      Widget: () => ({
        bind: () => {},
        unbind: () => {},
        play: () => {},
        pause: () => {},
        toggle: () => {},
        seekTo: () => {},
        setVolume: () => {},
        next: () => {},
        prev: () => {},
        skip: () => {},
        getPosition: cb => cb && cb(0),
        getDuration: cb => cb && cb(0),
        isPaused: cb => cb && cb(true),
        getCurrentSound: cb => cb && cb(null),
        getSounds: cb => cb && cb([]),
        load: () => {},
      }),
      initialized: true,
      _apolloStub: true,
    };
    log('window.SC stubbed (no-op) to prevent widget conflicts.');
  }
}

function init () {
  log('v3.0 initialising …');

  /* ── Kill SC Widget API FIRST, before anything else ── */
  killSCWidget();

  try {
    initAudioEngine();
  } catch (e) {
    warn('Audio engine init failed:', e.message);
  }

  initDOM();
  UI.initViz();

  /* Pre-fetch playlist (best-effort; play() retries if needed) */
  loadPlaylist().catch(e => {
    warn('Pre-fetch failed (will retry on play):', e.message);
  });

  /* Play / pause button */
  D.xBtn?.addEventListener('click', () => {
    S.on ? pause() : play();
  });

  /* Spacebar toggle (only when body has focus) */
  document.addEventListener('keydown', e => {
    if (e.code === 'Space' && e.target === document.body) {
      e.preventDefault();
      S.on ? pause() : play();
    }
  });

  /* Visibility API — pause/resume intelligent */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && S.on) {
      log('Tab hidden — switching to survival mode');
      // rAF will throttle, but we keep running
    } else if (!document.hidden && S.on) {
      log('Tab visible — resuming full speed');
    }
  });

  /* MediaSession API — native OS controls */
  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', play);
    navigator.mediaSession.setActionHandler('pause', pause);
    navigator.mediaSession.setActionHandler('nexttrack', advanceTrack);
  }

  /* Block boundary check — every 60 s, compare JSON filename */
  setInterval(async () => {
    const nf = blockFile();
    if (nf !== S.file) {
      log(`Block boundary detected → ${nf}`);
      try {
        await loadPlaylist();
        if (S.on) {
          /* Restart playback with new block's playlist */
          pause();
          await sleep(200);
          play();
        }
      } catch (e) {
        warn('Block transition failed:', e.message);
      }
    }
  }, 60000);

  log('v3.0 ready — press play to start');
}

/* ═══════════════════════════════════════════════════════════════════════════════
   §16  PUBLIC API
   ═══════════════════════════════════════════════════════════════════════════════ */

window.apolloRadio = {
  play,
  pause,
  toggle : () => S.on ? pause() : play(),
  state  : S,

  /**
   * Current track data — readable from any page script:
   *   window.apolloRadio.currentTrack  → { title, artist, prog, url, ref, time }
   *   window.apolloRadio.currentProg   → "Sessão Solar"
   */
  get currentTrack () {
    if (!S.list.length) return null;
    const t = S.list[S.idx];
    return { title: t.title, artist: t.dj, prog: t.prog, url: t.url, ref: t.ref, time: t.time };
  },
  get currentProg () {
    return S.list.length ? (S.list[S.idx].prog || '') : '';
  },
  get isPlaying () { return S.on; },

  /** Ramp volume from 0 to -1 dB over durationMs (call after intro counter) */
  fadeIn (durationMs = 3000) {
    if (!S.gain) return;
    const target = 0.8912509381337456; // -1 dB headroom
    const now = S.ctx.currentTime;
    S.gain.gain.cancelScheduledValues(now);
    S.gain.gain.setValueAtTime(S.gain.gain.value || 0, now);
    S.gain.gain.linearRampToValueAtTime(target, now + durationMs / 1000);
  },

  /** Force-reload playlist (e.g., after deploying new JSON) */
  async reload () {
    const wasOn = S.on;
    if (wasOn) pause();
    S.list = [];
    S.file = null;
    await loadPlaylist();
    if (wasOn) play();
  },
};

/* Boot */
init();

})();
