// CareBridge Audio Engine v3.1
// Crystal-clear 24kHz Mono WAV capture (no blurry WebRTC AEC artifacts, no tanh fuzz)
// + clean linear peak normalization + separate clean playback for mic monitoring vs boosted TTS playback.

export class WavMicRecorder {
  constructor() {
    this.audioContext = null;
    this.mediaStream = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.scriptNode = null;
    this.chunks = [];
    this.sampleRate = 48000;
    this.isRecording = false;
    this.startTime = 0;
    this.maxDbPercent = 0;
    this.rawPeak = 0;
    this.liveGain = 4.0;
    this.basePreampGain = 4.0;
    this.onLevel = null;
    this.sessionId = 0;
    this.activeMicLabel = '';
  }

  static async listInputDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((d) => d.kind === 'audioinput');
    } catch {
      return [];
    }
  }

  async start({
    deviceId = '',
    preampGain = 4.0,
    disableNoiseSuppression = true,
    onLevel = null,
  } = {}) {
    this.abort();
    this.sessionId += 1;
    const currentSession = this.sessionId;
    this.chunks = [];
    this.maxDbPercent = 0;
    this.rawPeak = 0;
    this.basePreampGain = Math.max(1.5, Number(preampGain) || 4.0);
    this.liveGain = this.basePreampGain;
    this.onLevel = onLevel;
    this.activeMicLabel = '';

    if (!window.isSecureContext) {
      throw new Error(
        'הדפדפן חוסם את המיקרופון כי הדף לא נפתח בכתובת מאובטחת (HTTPS או localhost).'
      );
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('הדפדפן הזה אינו תומך בהקלטת מיקרופון (getUserMedia).');
    }

    // Keep autoGainControl: true for strong mic pickup,
    // keep echoCancellation: false to avoid blurry/underwater WebRTC spectral artifacts!
    const audioConstraints = {
      channelCount: 1,
      autoGainControl: true,
      echoCancellation: false,
      noiseSuppression: !disableNoiseSuppression,
    };
    if (deviceId) {
      audioConstraints.deviceId = { exact: deviceId };
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    } catch (err) {
      if (deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        delete audioConstraints.deviceId;
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      } else if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        throw new Error(
          'אין הרשאת מיקרופון. לחץ על סמל המנעול/ההגדרות בשורת הכתובת ואשר גישה למיקרופון.'
        );
      } else if (err.name === 'NotFoundError') {
        throw new Error('לא נמצא מיקרופון מחובר במכשיר.');
      } else {
        throw new Error(`שגיאת פתיחת מיקרופון: ${err.message || err.name}`);
      }
    }

    if (currentSession !== this.sessionId) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    const track = stream.getAudioTracks()[0];
    this.activeMicLabel = track?.label || 'מיקרופון ברירת מחדל';

    this.mediaStream = stream;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioContext = new AudioCtx();
    if (this.audioContext.state === 'suspended') {
      await this.audioContext.resume();
    }
    this.sampleRate = this.audioContext.sampleRate;
    this.sourceNode = this.audioContext.createMediaStreamSource(stream);

    // Gentle 1-pole DC removal for accurate live meter
    let hpPrevX = 0;
    let hpPrevY = 0;
    const hpAlpha = 0.99;

    const handlePcmBuffer = (floatSamples) => {
      if (!this.isRecording || currentSession !== this.sessionId) return;
      this.chunks.push(floatSamples);

      let sumSqRaw = 0;
      let chunkPeak = 0;
      const len = floatSamples.length;
      for (let i = 0; i < len; i++) {
        const x = floatSamples[i];
        const y = hpAlpha * (hpPrevY + x - hpPrevX);
        hpPrevX = x;
        hpPrevY = y;
        const absY = Math.abs(y);
        if (absY > chunkPeak) chunkPeak = absY;
        sumSqRaw += y * y;
      }

      if (chunkPeak > this.rawPeak) this.rawPeak = chunkPeak;
      const rawRms = Math.sqrt(sumSqRaw / len);

      // Smooth adaptive meter gain so normal speech reads 50%-85% naturally
      if (chunkPeak > 0.001) {
        const desiredGain = Math.min(20.0, Math.max(this.basePreampGain, 0.5 / chunkPeak));
        const rate = desiredGain < this.liveGain ? 0.35 : 0.1;
        this.liveGain = this.liveGain + (desiredGain - this.liveGain) * rate;
      }

      const boostedPeak = Math.min(1, chunkPeak * this.liveGain);
      const boostedRms = Math.min(1, rawRms * this.liveGain);
      const effective = Math.max(boostedRms * 2.0, boostedPeak * 0.85);

      const db = effective > 1e-6 ? 20 * Math.log10(effective) : -100;
      const normalized = Math.max(0, Math.min(1, (db + 52) / 48));
      const pct = Math.round(normalized * 100);
      if (pct > this.maxDbPercent) this.maxDbPercent = pct;

      if (this.onLevel) {
        this.onLevel(normalized, pct);
      }
    };

    let workletAttached = false;
    if (this.audioContext.audioWorklet) {
      try {
        await this.audioContext.audioWorklet.addModule('./pcm-worklet.js?v=3.1');
        const worklet = new AudioWorkletNode(this.audioContext, 'pcm-capture-processor');
        worklet.port.onmessage = (event) => {
          if (event.data instanceof Float32Array) {
            handlePcmBuffer(event.data);
          }
        };
        this.sourceNode.connect(worklet);
        const silentSink = this.audioContext.createGain();
        silentSink.gain.value = 0;
        worklet.connect(silentSink);
        silentSink.connect(this.audioContext.destination);
        this.workletNode = worklet;
        workletAttached = true;
      } catch (workletErr) {
        console.warn('AudioWorklet fallback to ScriptProcessor:', workletErr);
      }
    }

    if (!workletAttached) {
      const processor = this.audioContext.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const copy = new Float32Array(input.length);
        copy.set(input);
        handlePcmBuffer(copy);
      };
      this.sourceNode.connect(processor);
      const silentSink = this.audioContext.createGain();
      silentSink.gain.value = 0;
      processor.connect(silentSink);
      silentSink.connect(this.audioContext.destination);
      this.scriptNode = processor;
    }

    this.isRecording = true;
    this.startTime = performance.now();
  }

  stop() {
    if (!this.isRecording) {
      return null;
    }
    this.isRecording = false;
    const durationSec = Math.max(0.1, (performance.now() - this.startTime) / 1000);
    const capturedChunks = this.chunks;
    const sourceSampleRate = this.sampleRate;
    const basePreampGain = this.basePreampGain;
    const peakPercent = this.maxDbPercent;
    const rawPeak = this.rawPeak;
    const rawPeakDb = rawPeak > 1e-6 ? Math.round(20 * Math.log10(rawPeak)) : -100;
    const micLabel = this.activeMicLabel;

    this._cleanupNodes();
    this.chunks = [];

    if (!capturedChunks.length) {
      return {
        wavBlob: null,
        wavBase64: '',
        durationSec,
        peakPercent: 0,
        rawPeak: 0,
        rawPeakDb: -100,
        appliedGain: 1,
        micLabel,
        sizeKb: 0,
      };
    }

    const merged = mergeFloat32(capturedChunks);
    // Keep crisp 24kHz (preserves full Hebrew consonants up to 12kHz with clean linear resampling!)
    const targetRate = sourceSampleRate >= 24000 ? 24000 : sourceSampleRate;
    const resampled = resampleLinear(merged, sourceSampleRate, targetRate);
    const { samples: cleanSamples, appliedGain } = normalizeCleanLinear(resampled, basePreampGain);
    const wavBytes = encodeWav16BitMono(cleanSamples, targetRate);
    const wavBlob = new Blob([wavBytes], { type: 'audio/wav' });
    const wavBase64 = uint8ToBase64(wavBytes);

    return {
      wavBlob,
      wavBase64,
      durationSec,
      peakPercent,
      rawPeak,
      rawPeakDb,
      appliedGain,
      micLabel,
      sizeKb: Math.max(1, Math.round(wavBytes.byteLength / 1024)),
    };
  }

  abort() {
    this.isRecording = false;
    this.chunks = [];
    this._cleanupNodes();
  }

  _cleanupNodes() {
    try {
      if (this.workletNode) {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      }
    } catch {}
    try {
      if (this.scriptNode) {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
      }
    } catch {}
    try {
      if (this.sourceNode) this.sourceNode.disconnect();
    } catch {}
    try {
      if (this.mediaStream) {
        this.mediaStream.getTracks().forEach((t) => t.stop());
      }
    } catch {}
    try {
      if (this.audioContext && this.audioContext.state !== 'closed') {
        this.audioContext.close();
      }
    } catch {}

    this.workletNode = null;
    this.scriptNode = null;
    this.sourceNode = null;
    this.mediaStream = null;
    this.audioContext = null;
  }
}

function mergeFloat32(chunks) {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const result = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    result.set(c, offset);
    offset += c.length;
  }
  return result;
}

// Crisp linear interpolation resampler (avoids muffled boxcar artifacts!)
function resampleLinear(buffer, inputRate, targetRate) {
  if (inputRate === targetRate) return buffer;
  const ratio = inputRate / targetRate;
  const newLength = Math.max(1, Math.floor(buffer.length / ratio));
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const srcIdx = i * ratio;
    const idx0 = Math.floor(srcIdx);
    const idx1 = Math.min(buffer.length - 1, idx0 + 1);
    const frac = srcIdx - idx0;
    result[i] = buffer[idx0] * (1 - frac) + buffer[idx1] * frac;
  }
  return result;
}

// Clean linear peak normalization (ZERO nonlinear tanh distortion / ZERO muddiness!)
function normalizeCleanLinear(samples, maxPreampPref) {
  const n = samples.length;
  const filtered = new Float32Array(n);

  // Gentle 55Hz high-pass removes DC offset & low rumble without thinning the voice
  const alpha = 0.986;
  let prevX = 0;
  let prevY = 0;
  let peak = 0;

  for (let i = 0; i < n; i++) {
    const x = samples[i];
    const y = alpha * (prevY + x - prevX);
    prevX = x;
    prevY = y;
    filtered[i] = y;
    const absY = Math.abs(y);
    if (absY > peak) peak = absY;
  }

  // Cap automatic gain to keep noise floor clean & voice sharp (max 14x for normal, up to 22x for whisper mode)
  const maxAllowedGain = Math.min(24.0, Math.max(12.0, maxPreampPref * 2.5));
  let appliedGain = 1.0;
  if (peak > 0.0008) {
    // Pure linear scale so peaks sit cleanly at 0.85 (-1.4 dBFS) with ZERO clipping or fuzz!
    appliedGain = Math.min(maxAllowedGain, 0.85 / peak);
  }

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = filtered[i] * appliedGain;
    out[i] = v > 0.98 ? 0.98 : v < -0.98 ? -0.98 : v;
  }
  return { samples: out, appliedGain: Number(appliedGain.toFixed(1)) };
}

function encodeWav16BitMono(samples, sampleRate) {
  const dataLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

export function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

// Audio Player: Clean neutral playback for user's own recording + Master Boosted playback for TTS
export class BoostedAudioPlayer {
  constructor() {
    this.ctx = null;
    this.activeSource = null;
    this.activeHtmlAudio = null;
    this.playToken = 0;
  }

  _ensureContext() {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    return this.ctx;
  }

  unlock() {
    try {
      const ctx = this._ensureContext();
      if (ctx.state === 'suspended') {
        ctx.resume();
      }
    } catch {}
  }

  stop() {
    this.playToken += 1;
    try {
      if (this.activeSource) {
        this.activeSource.onended = null;
        this.activeSource.stop();
        this.activeSource.disconnect();
      }
    } catch {}
    this.activeSource = null;

    try {
      if (this.activeHtmlAudio) {
        this.activeHtmlAudio.pause();
        this.activeHtmlAudio.src = '';
      }
    } catch {}
    this.activeHtmlAudio = null;

    try {
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch {}
  }

  // Pure neutral playback (zero EQ/compression) for playing back user's own microphone recording
  async playBlobClean(blob) {
    this.stop();
    const token = this.playToken;
    const ctx = this._ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const ab = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(ab.slice(0));
    if (token !== this.playToken) return;

    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.connect(ctx.destination);
    this.activeSource = source;
    return new Promise((resolve) => {
      source.onended = () => {
        if (this.activeSource === source) this.activeSource = null;
        resolve();
      };
      source.start(0);
    });
  }

  async playArrayBuffer(arrayBuffer, { boostLevel = 2, playbackRate = 1.0 } = {}) {
    this.stop();
    const token = this.playToken;
    const ctx = this._ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    if (token !== this.playToken) return;

    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.playbackRate.value = playbackRate;

    const highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 90;

    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 2800;
    presence.Q.value = 1.1;
    presence.gain.value = 3.0;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -16;
    compressor.knee.value = 18;
    compressor.ratio.value = 5;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.15;

    const gainNode = ctx.createGain();
    const gainMap = { 1: 1.0, 2: 1.75, 3: 2.6 };
    gainNode.gain.value = gainMap[boostLevel] || 1.75;

    source.connect(highpass);
    highpass.connect(presence);
    presence.connect(compressor);
    compressor.connect(gainNode);
    gainNode.connect(ctx.destination);

    this.activeSource = source;
    return new Promise((resolve) => {
      source.onended = () => {
        if (this.activeSource === source) {
          this.activeSource = null;
        }
        resolve();
      };
      source.start(0);
    });
  }

  async playBlob(blob, opts = {}) {
    const ab = await blob.arrayBuffer();
    return this.playArrayBuffer(ab, opts);
  }

  speakBrowserFallback(text, bcp47, { slow = false } = {}) {
    this.stop();
    if (!('speechSynthesis' in window)) return Promise.resolve();
    return new Promise((resolve) => {
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = bcp47;
      utter.rate = slow ? 0.78 : 0.96;
      utter.volume = 1.0;

      const voices = window.speechSynthesis.getVoices();
      const langPrefix = bcp47.split('-')[0].toLowerCase();
      const exactVoice = voices.find((v) => v.lang.toLowerCase() === bcp47.toLowerCase());
      const prefixVoice = voices.find((v) => v.lang.toLowerCase().startsWith(langPrefix));
      if (exactVoice || prefixVoice) {
        utter.voice = exactVoice || prefixVoice;
      }

      utter.onend = () => resolve();
      utter.onerror = () => resolve();
      window.speechSynthesis.speak(utter);
    });
  }
}
