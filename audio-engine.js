// Rock-solid Web Audio PCM 16kHz Mono WAV Recorder + Master Boosted Speech Audio Player
// Tuned specifically for soft/weak Parkinson's speech, quiet PC/Android mics, and loud caregiver playback.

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
    this.onLevel = null;
    this.preampGain = 4.0;
    this.sessionId = 0;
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
    // Cleanly stop any previous capture and allocate brand-new state
    this.abort();
    this.sessionId += 1;
    const currentSession = this.sessionId;
    this.chunks = [];
    this.maxDbPercent = 0;
    this.rawPeak = 0;
    this.preampGain = preampGain;
    this.onLevel = onLevel;

    if (!window.isSecureContext) {
      throw new Error(
        'הדפדפן חוסם את המיקרופון כי הדף לא נפתח בכתובת מאובטחת (HTTPS או localhost).'
      );
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('הדפדפן הזה אינו תומך בהקלטת מיקרופון (getUserMedia).');
    }

    // CRITICAL: Keep autoGainControl: true so OS/hardware mic preamp amplifies quiet speech!
    // Disable aggressive noiseSuppression when requested so weak/hoarse Parkinson's voices aren't gated out.
    const audioConstraints = {
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: !disableNoiseSuppression,
      autoGainControl: true,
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

    this.mediaStream = stream;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioContext = new AudioCtx();
    if (this.audioContext.state === 'suspended') {
      await this.audioContext.resume();
    }
    this.sampleRate = this.audioContext.sampleRate;
    this.sourceNode = this.audioContext.createMediaStreamSource(stream);

    const handlePcmBuffer = (floatSamples) => {
      if (!this.isRecording || currentSession !== this.sessionId) return;
      this.chunks.push(floatSamples);

      // Compute RMS & peak in logarithmic dBFS (realistic human voice sensitivity!)
      let sumSq = 0;
      let chunkRawPeak = 0;
      const gain = this.preampGain;
      for (let i = 0; i < floatSamples.length; i += 2) {
        const rawAbs = Math.abs(floatSamples[i]);
        if (rawAbs > chunkRawPeak) chunkRawPeak = rawAbs;
        const boosted = Math.min(1, rawAbs * gain);
        sumSq += boosted * boosted;
      }
      if (chunkRawPeak > this.rawPeak) this.rawPeak = chunkRawPeak;

      const rms = Math.sqrt(sumSq / (floatSamples.length / 2));
      // Convert RMS to perceptual dBFS scale: -58 dB => 0%, -6 dB => 100%
      const db = rms > 1e-6 ? 20 * Math.log10(rms) : -100;
      const normalized = Math.max(0, Math.min(1, (db + 58) / 52));
      const pct = Math.round(normalized * 100);
      if (pct > this.maxDbPercent) this.maxDbPercent = pct;

      if (this.onLevel) {
        this.onLevel(normalized, pct);
      }
    };

    // Prefer AudioWorkletNode; cleanly fall back to ScriptProcessorNode if needed
    let workletAttached = false;
    if (this.audioContext.audioWorklet) {
      try {
        await this.audioContext.audioWorklet.addModule('./pcm-worklet.js');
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
    const preampGain = this.preampGain;
    const peakPercent = this.maxDbPercent;
    const rawPeak = this.rawPeak;

    this._cleanupNodes();
    this.chunks = [];

    if (!capturedChunks.length) {
      return {
        wavBlob: null,
        wavBase64: '',
        durationSec,
        peakPercent: 0,
        rawPeak: 0,
        appliedGain: 1,
        sizeKb: 0,
      };
    }

    const merged = mergeFloat32(capturedChunks);
    const downsampled = downsampleTo16k(merged, sourceSampleRate);
    const { samples: normalizedSamples, appliedGain } = normalizeSpeechAudio(downsampled, preampGain);
    const wavBytes = encodeWav16BitMono(normalizedSamples, 16000);
    const wavBlob = new Blob([wavBytes], { type: 'audio/wav' });
    const wavBase64 = uint8ToBase64(wavBytes);

    return {
      wavBlob,
      wavBase64,
      durationSec,
      peakPercent,
      rawPeak,
      appliedGain,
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

function downsampleTo16k(buffer, inputRate) {
  const targetRate = 16000;
  if (inputRate === targetRate) return buffer;
  const ratio = inputRate / targetRate;
  const newLength = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.min(buffer.length, Math.round((offsetResult + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += buffer[i];
      count++;
    }
    result[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

// High-pass DC/rumble removal + automatic studio-level peak normalization (up to 35x for very quiet voices!)
function normalizeSpeechAudio(samples, minPreampGain) {
  const n = samples.length;
  const filtered = new Float32Array(n);

  // 1-pole high-pass filter (~80 Hz at 16 kHz) removes DC offset and AC/fan hum before boosting
  const alpha = 0.969;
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

  // Automatically normalize quiet speech to ~0.88 peak (up to 35x gain!), without boosting dead zero
  let appliedGain = minPreampGain;
  if (peak > 0.0005) {
    const targetGain = 0.88 / peak;
    appliedGain = Math.min(35.0, Math.max(minPreampGain, targetGain));
  }

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    // Soft tanh limiter gives loud, punchy, clipping-free speech
    out[i] = Math.tanh(filtered[i] * appliedGain);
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

// Master-bus boosted audio playback with speech presence EQ + DynamicsCompressor + Gain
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
    presence.gain.value = 3.5;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -18;
    compressor.knee.value = 18;
    compressor.ratio.value = 6;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.15;

    const gainNode = ctx.createGain();
    const gainMap = { 1: 1.0, 2: 1.85, 3: 2.85 };
    gainNode.gain.value = gainMap[boostLevel] || 1.85;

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
