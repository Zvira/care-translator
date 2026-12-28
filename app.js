import { CAREGIVER_LANGUAGES, HEBREW_LANG, getCaregiverLanguage } from './languages.js?v=3.0';
import { DEFAULT_QUICK_NEEDS } from './quick-needs.js?v=3.0';
import { WavMicRecorder, BoostedAudioPlayer } from './audio-engine.js?v=3.0';
import {
  translateAudioWithGemini,
  translateTextWithGemini,
  synthesizeGeminiTts,
  testGeminiConnection,
} from './gemini-client.js?v=3.0';

const STORAGE_KEY = 'carebridge_settings_v1';
const CUSTOM_CARDS_KEY = 'carebridge_custom_cards_v1';
const HISTORY_KEY = 'carebridge_history_v1';

// Default persistent configuration
const DEFAULT_SETTINGS = {
  apiKey: '',
  caregiverLangCode: 'en-IN',
  boostLevel: 2, // 1 = normal, 2 = loud, 3 = extra loud
  slowSpeech: false,
  fontSize: 'large', // normal | large | xlarge
  micDeviceId: '',
  micPreampGain: 6.0,
  disableNoiseSuppression: true,
  recEngine: 'gemini-audio', // gemini-audio | browser-stt
  aiModel: 'gemini-helium',
  ttsEngine: 'gemini-tts', // gemini-tts | browser-tts
  customGlossary: '',
};

let settings = loadSettings();
let customCards = loadCustomCards();
let historyItems = loadHistory();

const recorder = new WavMicRecorder();
const player = new BoostedAudioPlayer();

// Runtime state (strictly isolated per recording session)
let activeRecordingDir = null; // null | 'he-to-caregiver' | 'caregiver-to-he'
let recordingSeq = 0;
let timerInterval = null;
let recordingStartedAt = 0;
let activeAbortController = null;
let browserRecognition = null;
let browserLiveTranscript = '';
let currentResult = null; // latest voice result object
let lastRawWavBlob = null;
let textDirection = 'he-to-caregiver';
let currentTextResult = null;
let editingItem = null;
let currentFlashcard = null;
let wakeLockSentinel = null;
let deferredInstallPrompt = null;

// DOM Elements
const el = {
  wakeBadge: document.getElementById('wake-badge'),
  installPwaBtn: document.getElementById('install-pwa-btn'),
  openSettingsBtn: document.getElementById('open-settings-btn'),
  langSelect: document.getElementById('caregiver-lang-select'),
  boostBtn: document.getElementById('boost-btn'),
  speedBtn: document.getElementById('speed-btn'),
  fontBtn: document.getElementById('font-btn'),

  tabs: [
    { btn: document.getElementById('tab-voice'), panel: document.getElementById('panel-voice') },
    { btn: document.getElementById('tab-text'), panel: document.getElementById('panel-text') },
    { btn: document.getElementById('tab-needs'), panel: document.getElementById('panel-needs') },
  ],

  apiSetupBanner: document.getElementById('api-setup-banner'),
  bannerOpenSettingsBtn: document.getElementById('banner-open-settings-btn'),
  insecureBanner: document.getElementById('insecure-banner'),

  // Voice stage cards
  stageIdle: document.getElementById('stage-idle'),
  caregiverIdleHint: document.getElementById('caregiver-idle-hint'),
  enginePill: document.getElementById('engine-pill'),
  stageRecording: document.getElementById('stage-recording'),
  recSpeakerLabel: document.getElementById('rec-speaker-label'),
  recTimer: document.getElementById('rec-timer'),
  meterBars: Array.from(document.querySelectorAll('#meter-bars .bar')),
  recLevelPct: document.getElementById('rec-level-pct'),
  liveSttPreview: document.getElementById('live-stt-preview'),
  cancelRecBtn: document.getElementById('cancel-rec-btn'),

  stageProcessing: document.getElementById('stage-processing'),
  processingTitle: document.getElementById('processing-title'),
  processingDiag: document.getElementById('processing-diag'),

  stageError: document.getElementById('stage-error'),
  errorMessage: document.getElementById('error-message'),
  errorDiag: document.getElementById('error-diag'),
  errorPlayRawBtn: document.getElementById('error-play-raw-btn'),
  errorOpenSettingsBtn: document.getElementById('error-open-settings-btn'),

  stageResult: document.getElementById('stage-result'),
  resultDirectionBadge: document.getElementById('result-direction-badge'),
  resultRepairedBadge: document.getElementById('result-repaired-badge'),
  resultDiag: document.getElementById('result-diag'),
  resultTargetLabel: document.getElementById('result-target-label'),
  resultTranslation: document.getElementById('result-translation'),
  resultTransliteration: document.getElementById('result-transliteration'),
  resultSourceLabel: document.getElementById('result-source-label'),
  resultRepaired: document.getElementById('result-repaired'),
  resultRaw: document.getElementById('result-raw'),
  resultClarification: document.getElementById('result-clarification'),
  replayTtsBtn: document.getElementById('replay-tts-btn'),
  stopAudioBtn: document.getElementById('stop-audio-btn'),
  editResultBtn: document.getElementById('edit-result-btn'),
  playRawRecordingBtn: document.getElementById('play-raw-recording-btn'),

  btnRecordHe: document.getElementById('btn-record-he'),
  btnRecordHeSub: document.getElementById('btn-record-he-sub'),
  btnRecordCg: document.getElementById('btn-record-cg'),
  btnRecordCgTitle: document.getElementById('btn-record-cg-title'),
  btnRecordCgSub: document.getElementById('btn-record-cg-sub'),

  historyList: document.getElementById('history-list'),
  clearHistoryBtn: document.getElementById('clear-history-btn'),

  // Text translator
  textDirHe: document.getElementById('text-dir-he'),
  textDirCg: document.getElementById('text-dir-cg'),
  textInputLabel: document.getElementById('text-input-label'),
  textInput: document.getElementById('text-input'),
  textTranslateBtn: document.getElementById('text-translate-btn'),
  textClearBtn: document.getElementById('text-clear-btn'),
  textOutputCard: document.getElementById('text-output-card'),
  textOutLabel: document.getElementById('text-out-label'),
  textRepairedBadge: document.getElementById('text-repaired-badge'),
  textOutputTranslation: document.getElementById('text-output-translation'),
  textOutputTransliteration: document.getElementById('text-output-transliteration'),
  textReplayBtn: document.getElementById('text-replay-btn'),
  textFullscreenBtn: document.getElementById('text-fullscreen-btn'),
  textCopyBtn: document.getElementById('text-copy-btn'),

  // Quick needs
  needsGrid: document.getElementById('needs-grid'),
  openAddCardBtn: document.getElementById('open-add-card-btn'),

  // Dialogs
  flashcardDialog: document.getElementById('flashcard-dialog'),
  flashcardEmoji: document.getElementById('flashcard-emoji'),
  flashcardTitle: document.getElementById('flashcard-title'),
  flashcardTarget: document.getElementById('flashcard-target'),
  flashcardTranslit: document.getElementById('flashcard-translit'),
  flashcardSpeakBtn: document.getElementById('flashcard-speak-btn'),

  editDialog: document.getElementById('edit-dialog'),
  editSourceInput: document.getElementById('edit-source-input'),
  editSubmitBtn: document.getElementById('edit-submit-btn'),

  addCardDialog: document.getElementById('add-card-dialog'),
  customCardEmoji: document.getElementById('custom-card-emoji'),
  customCardHe: document.getElementById('custom-card-he'),
  customCardTarget: document.getElementById('custom-card-target'),
  customCardUrgent: document.getElementById('custom-card-urgent'),
  addCardStatus: document.getElementById('add-card-status'),
  saveCustomCardBtn: document.getElementById('save-custom-card-btn'),

  settingsDialog: document.getElementById('settings-dialog'),
  apiKeyInput: document.getElementById('api-key-input'),
  toggleKeyVisBtn: document.getElementById('toggle-key-vis-btn'),
  testApiBtn: document.getElementById('test-api-btn'),
  apiTestStatus: document.getElementById('api-test-status'),
  micDeviceSelect: document.getElementById('mic-device-select'),
  refreshMicsBtn: document.getElementById('refresh-mics-btn'),
  micPreampSelect: document.getElementById('mic-preamp-select'),
  disableNsCheckbox: document.getElementById('disable-ns-checkbox'),
  micTestBtn: document.getElementById('mic-test-btn'),
  micTestMeter: document.getElementById('mic-test-meter'),
  micTestBar: document.getElementById('mic-test-bar'),
  micTestResult: document.getElementById('mic-test-result'),
  recEngineSelect: document.getElementById('rec-engine-select'),
  aiModelSelect: document.getElementById('ai-model-select'),
  ttsEngineSelect: document.getElementById('tts-engine-select'),
  glossaryInput: document.getElementById('glossary-input'),
  saveSettingsBtn: document.getElementById('save-settings-btn'),

  srPolite: document.getElementById('sr-polite'),
  srAssertive: document.getElementById('sr-assertive'),
};

function announce(msg, assertive = false) {
  const node = assertive ? el.srAssertive : el.srPolite;
  node.textContent = '';
  requestAnimationFrame(() => {
    node.textContent = msg;
  });
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {}
}

function loadCustomCards() {
  try {
    const raw = localStorage.getItem(CUSTOM_CARDS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveCustomCards() {
  try {
    localStorage.setItem(CUSTOM_CARDS_KEY, JSON.stringify(customCards));
  } catch {}
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(historyItems.slice(0, 25)));
  } catch {}
}

// ==================== INITIALIZATION ====================
function init() {
  populateLanguageSelector();
  setupDialogLightDismissFallback();
  bindEvents();
  applySettingsToUI();
  renderQuickNeeds();
  renderHistory();
  checkEnvironmentSecurity();
  initWakeLock();
  registerServiceWorker();
}

function populateLanguageSelector() {
  el.langSelect.innerHTML = '';
  for (const lang of CAREGIVER_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = `🇮🇳 ${lang.nameHe} — ${lang.nativeName}`;
    el.langSelect.appendChild(opt);
  }
}

// Fallback for Safari / older browsers without native <dialog closedby="any">
function setupDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

function checkEnvironmentSecurity() {
  if (!window.isSecureContext) {
    el.insecureBanner.hidden = false;
  }
}

async function initWakeLock() {
  const acquire = async () => {
    if (!('wakeLock' in navigator)) {
      el.wakeBadge.textContent = '📱 מומלץ להגדיר מסך דולק בטלפון';
      el.wakeBadge.classList.remove('active');
      return;
    }
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      el.wakeBadge.textContent = '☀️ מסך נשאר דולק';
      el.wakeBadge.classList.add('active');
      wakeLockSentinel.addEventListener('release', () => {
        el.wakeBadge.classList.remove('active');
      });
    } catch {
      el.wakeBadge.textContent = '☀️ לחץ על המסך להשארתו דולק';
      el.wakeBadge.classList.remove('active');
    }
  };

  await acquire();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      acquire();
    }
  });
  // First user interaction also unlocks Web Audio and Wake Lock on Android Chrome
  document.addEventListener(
    'pointerdown',
    () => {
      player.unlock();
      if (!wakeLockSentinel) acquire();
    },
    { once: true }
  );
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!reloaded) {
        reloaded = true;
        window.location.reload();
      }
    });
    navigator.serviceWorker
      .register('./sw.js?v=3.0')
      .then((reg) => {
        reg.update().catch(() => {});
      })
      .catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    el.installPwaBtn.hidden = false;
  });
}

// ==================== UI SYNC ====================
function applySettingsToUI() {
  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  document.documentElement.dataset.fontSize = settings.fontSize;
  el.langSelect.value = cg.code;

  // Boost button
  const boostLabels = { 1: '🔊 הגברה: רגיל', 2: '🔊 הגברה: חזק', 3: '🔊 הגברה: חזק מאוד' };
  el.boostBtn.textContent = boostLabels[settings.boostLevel] || boostLabels[2];
  el.boostBtn.setAttribute('aria-pressed', settings.boostLevel > 1 ? 'true' : 'false');

  // Speed button
  el.speedBtn.textContent = settings.slowSpeech ? '🐢 קצב: איטי וברור' : '🐢 קצב: רגיל';
  el.speedBtn.setAttribute('aria-pressed', settings.slowSpeech ? 'true' : 'false');

  // Font button
  const fontLabels = { normal: 'א רגיל', large: 'א+ גדול', xlarge: 'א++ ענק' };
  el.fontBtn.textContent = fontLabels[settings.fontSize] || 'א+ גדול';

  // Caregiver voice button labels (bilingual so caregiver immediately sees her language!)
  el.btnRecordCgTitle.textContent = `מטפלת / ${cg.nativeName}`;
  el.btnRecordCgSub.textContent = cg.tapToSpeakNative;
  el.btnRecordCgSub.lang = cg.bcp47;
  el.btnRecordCgSub.dir = cg.dir;

  el.caregiverIdleHint.innerHTML = `<strong>Caregiver (${cg.nativeName}):</strong> Tap the <span class="text-green">Green</span> button, speak, and tap again to stop.`;
  el.caregiverIdleHint.lang = cg.bcp47;

  // Engine pill
  el.enginePill.textContent =
    settings.recEngine === 'gemini-audio'
      ? `🎙️ מנוע: Gemini אודיו ישיר (${settings.aiModel})`
      : `⚡ מנוע: זיהוי Google חי + תיקון AI`;

  // Text translator direction buttons
  document.querySelectorAll('.cg-lang-short').forEach((n) => {
    n.textContent = cg.shortHe;
  });
  updateTextDirectionUI();

  // Setup banner visibility
  el.apiSetupBanner.hidden = Boolean(settings.apiKey && settings.apiKey.trim());

  // Sync Settings dialog inputs
  el.apiKeyInput.value = settings.apiKey;
  el.micPreampSelect.value = String(settings.micPreampGain);
  if (!el.micPreampSelect.value) {
    settings.micPreampGain = 6.0;
    el.micPreampSelect.value = '6.0';
    saveSettings();
  }
  el.disableNsCheckbox.checked = Boolean(settings.disableNoiseSuppression);
  el.recEngineSelect.value = settings.recEngine;
  el.aiModelSelect.value = settings.aiModel;
  el.ttsEngineSelect.value = settings.ttsEngine;
  el.glossaryInput.value = settings.customGlossary;
}

function updateTextDirectionUI() {
  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  const isHe = textDirection === 'he-to-caregiver';
  el.textDirHe.classList.toggle('active', isHe);
  el.textDirHe.setAttribute('aria-pressed', String(isHe));
  el.textDirCg.classList.toggle('active', !isHe);
  el.textDirCg.setAttribute('aria-pressed', String(!isHe));

  if (isHe) {
    el.textInputLabel.textContent = 'הקלד או הדבק הודעה בעברית:';
    el.textInput.dir = 'rtl';
    el.textInput.lang = 'he';
    el.textInput.placeholder = 'לדוגמה: בשעה 14:00 צריך לתת חצי כדור עם כוס מים...';
  } else {
    el.textInputLabel.textContent = `הקלד או הדבק הודעה ב${cg.shortHe} (${cg.nativeName}):`;
    el.textInput.dir = cg.dir;
    el.textInput.lang = cg.bcp47;
    el.textInput.placeholder = cg.typePlaceholderNative;
  }
}

function setVoiceStage(mode) {
  el.stageIdle.hidden = mode !== 'idle';
  el.stageRecording.hidden = mode !== 'recording';
  el.stageProcessing.hidden = mode !== 'processing';
  el.stageError.hidden = mode !== 'error';
  el.stageResult.hidden = mode !== 'result';
}

// ==================== VOICE RECORDING PIPELINE ====================
async function handleMicButtonClick(direction) {
  player.unlock();

  // If currently recording the SAME direction -> STOP and translate!
  if (activeRecordingDir === direction) {
    await stopRecordingAndTranslate();
    return;
  }

  // If recording the OTHER direction -> abort that one cleanly and start this one
  if (activeRecordingDir !== null) {
    cancelRecording();
  }

  await startRecording(direction);
}

async function startRecording(direction) {
  if (!settings.apiKey || !settings.apiKey.trim()) {
    openSettingsDialog();
    announce('יש להגדיר מפתח Gemini API לפני ההקלטה', true);
    return;
  }

  // Hard reset: stop any previous audio, abort any in-flight API call, increment sessionId
  player.stop();
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  recordingSeq += 1;
  lastRawWavBlob = null;
  browserLiveTranscript = '';
  el.liveSttPreview.textContent = '';
  el.liveSttPreview.hidden = true;

  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  activeRecordingDir = direction;

  // Update buttons & live stage
  const isHe = direction === 'he-to-caregiver';
  el.btnRecordHe.classList.toggle('is-recording', isHe);
  el.btnRecordHe.setAttribute('aria-pressed', String(isHe));
  el.btnRecordHeSub.textContent = isHe ? '⏹️ לחץ שוב לעצירה' : 'לחץ לדיבור';

  el.btnRecordCg.classList.toggle('is-recording', !isHe);
  el.btnRecordCg.setAttribute('aria-pressed', String(!isHe));
  el.btnRecordCgSub.textContent = !isHe ? `⏹️ ${cg.tapToStopNative}` : cg.tapToSpeakNative;

  el.recSpeakerLabel.textContent = isHe
    ? 'מקליט אבא / עברית — דבר עכשיו...'
    : `מקליט מטפלת (${cg.nativeName}) — Speak now...`;
  el.recTimer.textContent = '00:00';
  el.recLevelPct.textContent = '0%';
  updateMeterBars(0);
  setVoiceStage('recording');

  try {
    if (settings.recEngine === 'browser-stt') {
      startBrowserLiveStt(isHe ? HEBREW_LANG.bcp47 : cg.bcp47);
    }

    // Always capture real mic PCM simultaneously so we have real volume level + playback + WAV fallback!
    await recorder.start({
      deviceId: settings.micDeviceId,
      preampGain: Number(settings.micPreampGain) || 6.0,
      disableNoiseSuppression: settings.disableNoiseSuppression,
      onLevel: (level, pct) => {
        el.recLevelPct.textContent = `${pct}%`;
        updateMeterBars(level);
      },
    });

    recordingStartedAt = Date.now();
    clearInterval(timerInterval);
    timerInterval = setInterval(() => {
      const sec = Math.floor((Date.now() - recordingStartedAt) / 1000);
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      el.recTimer.textContent = `${mm}:${ss}`;
    }, 250);

    announce(isHe ? 'התחילה הקלטה בעברית' : 'התחילה הקלטה למטפלת');
  } catch (err) {
    resetMicButtons();
    showVoiceError(err.message || 'שגיאה בהפעלת המיקרופון.', '');
  }
}

function startBrowserLiveStt(bcp47) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    return;
  }
  try {
    const rec = new SR();
    rec.lang = bcp47;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (event) => {
      let full = '';
      for (let i = 0; i < event.results.length; i++) {
        full += event.results[i][0].transcript + ' ';
      }
      browserLiveTranscript = full.trim();
      if (browserLiveTranscript) {
        el.liveSttPreview.textContent = browserLiveTranscript;
        el.liveSttPreview.hidden = false;
      }
    };
    rec.onerror = () => {};
    rec.start();
    browserRecognition = rec;
  } catch {}
}

function stopBrowserLiveStt() {
  if (browserRecognition) {
    try {
      browserRecognition.onresult = null;
      browserRecognition.stop();
    } catch {}
    browserRecognition = null;
  }
}

function cancelRecording() {
  clearInterval(timerInterval);
  stopBrowserLiveStt();
  recorder.abort();
  resetMicButtons();
  setVoiceStage(currentResult ? 'result' : 'idle');
}

function resetMicButtons() {
  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  activeRecordingDir = null;
  el.btnRecordHe.classList.remove('is-recording');
  el.btnRecordHe.setAttribute('aria-pressed', 'false');
  el.btnRecordHeSub.textContent = 'לחץ לדיבור';

  el.btnRecordCg.classList.remove('is-recording');
  el.btnRecordCg.setAttribute('aria-pressed', 'false');
  el.btnRecordCgSub.textContent = cg.tapToSpeakNative;
}

function updateMeterBars(level) {
  const count = el.meterBars.length;
  const center = (count - 1) / 2;
  for (let i = 0; i < count; i++) {
    const dist = Math.abs(i - center) / center;
    const jitter = 0.72 + Math.random() * 0.45;
    const h = Math.max(10, Math.min(62, Math.round(10 + level * 56 * (1 - dist * 0.45) * jitter)));
    el.meterBars[i].style.height = `${h}px`;
  }
}

async function stopRecordingAndTranslate() {
  const direction = activeRecordingDir;
  const mySessionId = recordingSeq;
  clearInterval(timerInterval);
  stopBrowserLiveStt();
  const capture = recorder.stop();
  resetMicButtons();

  if (!capture || !capture.wavBlob) {
    showVoiceError('לא נקלט שמע מהמיקרופון. נסה ללחוץ על "בדיקת מיקרופון" בהגדרות.', '');
    return;
  }

  lastRawWavBlob = capture.wavBlob;
  const diagText = `הוקלטו ${capture.durationSec.toFixed(1)} שנ׳ • עוצמה ${capture.peakPercent}% • אות חומרה ${capture.rawPeakDb}dB • הגברה ×${capture.appliedGain || 1} • ${capture.micLabel || ''}`;

  if (capture.durationSec < 0.35) {
    showVoiceError('ההקלטה הייתה קצרה מדי (פחות מחצי שנייה). לחץ, דבר משפט, ואז לחץ שוב לעצירה.', diagText);
    return;
  }

  if (capture.rawPeak < 0.0002 && !browserLiveTranscript) {
    showVoiceError(
      'המיקרופון הקליט שקט דיגיטלי מוחלט (אין אות מהחומרה). בדוק שהמיקרופון לא מושתק במערכת או בחר מיקרופון אחר בהגדרות (⚙️).',
      diagText
    );
    return;
  }

  el.processingTitle.textContent =
    direction === 'he-to-caregiver'
      ? 'מפענח עברית, מתקן לפי הקשר ומתרגם...'
      : 'מפענח את דברי המטפלת ומתרגם לעברית...';
  el.processingDiag.textContent = diagText;
  setVoiceStage('processing');

  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  activeAbortController = new AbortController();

  try {
    let aiResult;
    if (settings.recEngine === 'browser-stt' && browserLiveTranscript.trim()) {
      aiResult = await translateTextWithGemini({
        apiKey: settings.apiKey,
        model: settings.aiModel,
        sourceText: browserLiveTranscript.trim(),
        direction,
        caregiverLang: cg,
        customGlossary: settings.customGlossary,
        fromVoiceTranscript: true,
        signal: activeAbortController.signal,
      });
    } else {
      aiResult = await translateAudioWithGemini({
        apiKey: settings.apiKey,
        model: settings.aiModel,
        wavBase64: capture.wavBase64,
        direction,
        caregiverLang: cg,
        customGlossary: settings.customGlossary,
        sessionId: mySessionId,
        signal: activeAbortController.signal,
      });
    }

    // Guard against stale async responses
    if (mySessionId !== recordingSeq) return;

    if (!aiResult.detected_speech || (!aiResult.repaired_text && !aiResult.translation)) {
      showVoiceError(
        'לא זוהה דיבור מובן בהקלטה הזו. תוכל ללחוץ למטה על "שמע מה המיקרופון הקליט" כדי לבדוק איך זה נשמע.',
        diagText
      );
      return;
    }

    const record = {
      id: Date.now(),
      direction,
      caregiverLangCode: cg.code,
      caregiverLangName: cg.nativeName,
      caregiverShortHe: cg.shortHe,
      rawTranscript: aiResult.raw_transcript || '',
      repairedText: aiResult.repaired_text || aiResult.raw_transcript || '',
      wasRepaired: Boolean(aiResult.was_repaired),
      translation: aiResult.translation || '',
      transliteration: aiResult.transliteration || '',
      clarificationNote: aiResult.clarification_note || '',
      diagText,
      timestamp: new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }),
    };

    currentResult = record;
    renderVoiceResult(record, Boolean(lastRawWavBlob));
    addToHistory(record);

    // Speak translated output aloud cleanly
    const targetBcp47 = direction === 'he-to-caregiver' ? cg.bcp47 : HEBREW_LANG.bcp47;
    const targetVoice = direction === 'he-to-caregiver' ? cg.ttsVoice : HEBREW_LANG.ttsVoice;
    await speakText(record.translation, targetBcp47, targetVoice);
  } catch (err) {
    if (err.name === 'AbortError') return;
    showVoiceError(err.message || 'אירעה שגיאה בתקשורת עם Gemini.', diagText);
  }
}

function renderVoiceResult(record, hasRawAudio) {
  const isHe = record.direction === 'he-to-caregiver';
  const cg = getCaregiverLanguage(record.caregiverLangCode);

  el.stageResult.classList.toggle('dir-he', isHe);
  el.stageResult.classList.toggle('dir-cg', !isHe);

  el.resultDirectionBadge.textContent = isHe
    ? `אבא (עברית) ← מטפלת (${cg.shortHe})`
    : `מטפלת (${cg.shortHe}) ← אבא (עברית)`;
  el.resultDirectionBadge.classList.toggle('cg', !isHe);

  el.resultRepairedBadge.hidden = !record.wasRepaired;
  el.resultDiag.textContent = record.diagText || record.timestamp;

  el.resultTargetLabel.textContent = isHe ? `תרגום ל${cg.shortHe} (${cg.nativeName}):` : 'תרגום לעברית:';
  el.resultTranslation.textContent = record.translation;
  el.resultTranslation.dir = isHe ? cg.dir : 'rtl';
  el.resultTranslation.lang = isHe ? cg.bcp47 : 'he';

  if (record.transliteration) {
    el.resultTransliteration.textContent = `הגייה: ${record.transliteration}`;
    el.resultTransliteration.hidden = false;
  } else {
    el.resultTransliteration.hidden = true;
  }

  el.resultSourceLabel.textContent = isHe ? 'מה אבא אמר (עברית):' : `מה המטפלת אמרה (${cg.shortHe}):`;
  el.resultRepaired.textContent = record.repairedText;
  el.resultRepaired.dir = isHe ? 'rtl' : cg.dir;
  el.resultRepaired.lang = isHe ? 'he' : cg.bcp47;

  if (record.wasRepaired && record.rawTranscript && record.rawTranscript.trim() !== record.repairedText.trim()) {
    el.resultRaw.textContent = `נשמע במקור: "${record.rawTranscript}"`;
    el.resultRaw.hidden = false;
  } else {
    el.resultRaw.hidden = true;
  }

  if (record.clarificationNote) {
    el.resultClarification.textContent = `💡 הערה: ${record.clarificationNote}`;
    el.resultClarification.hidden = false;
  } else {
    el.resultClarification.hidden = true;
  }

  el.playRawRecordingBtn.hidden = !hasRawAudio;
  setVoiceStage('result');
  announce(`תורגם: ${record.translation}`);
}

function showVoiceError(message, diagText) {
  el.errorMessage.textContent = message;
  el.errorDiag.textContent = diagText || '';
  el.errorPlayRawBtn.hidden = !lastRawWavBlob;
  setVoiceStage('error');
  announce(message, true);
}

// ==================== TEXT TRANSLATION TAB ====================
async function handleTextTranslate() {
  player.unlock();
  const sourceText = el.textInput.value.trim();
  if (!sourceText) {
    el.textInput.focus();
    return;
  }
  if (!settings.apiKey || !settings.apiKey.trim()) {
    openSettingsDialog();
    return;
  }

  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  const origLabel = el.textTranslateBtn.textContent;
  el.textTranslateBtn.disabled = true;
  el.textTranslateBtn.textContent = '⏳ מתרגם...';

  try {
    const res = await translateTextWithGemini({
      apiKey: settings.apiKey,
      model: settings.aiModel,
      sourceText,
      direction: textDirection,
      caregiverLang: cg,
      customGlossary: settings.customGlossary,
      fromVoiceTranscript: false,
    });

    const isHe = textDirection === 'he-to-caregiver';
    currentTextResult = {
      id: Date.now(),
      direction: textDirection,
      caregiverLangCode: cg.code,
      caregiverShortHe: cg.shortHe,
      rawTranscript: sourceText,
      repairedText: res.repaired_text || sourceText,
      wasRepaired: Boolean(res.was_repaired),
      translation: res.translation || '',
      transliteration: res.transliteration || '',
      timestamp: new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }),
    };

    el.textOutLabel.textContent = isHe ? `תרגום ל${cg.shortHe} (${cg.nativeName})` : 'תרגום לעברית';
    el.textOutLabel.classList.toggle('cg', !isHe);
    el.textRepairedBadge.hidden = !currentTextResult.wasRepaired;

    el.textOutputTranslation.textContent = currentTextResult.translation;
    el.textOutputTranslation.dir = isHe ? cg.dir : 'rtl';
    el.textOutputTranslation.lang = isHe ? cg.bcp47 : 'he';

    if (currentTextResult.transliteration) {
      el.textOutputTransliteration.textContent = `הגייה: ${currentTextResult.transliteration}`;
      el.textOutputTransliteration.hidden = false;
    } else {
      el.textOutputTransliteration.hidden = true;
    }

    el.textOutputCard.hidden = false;
    addToHistory(currentTextResult);

    const targetBcp47 = isHe ? cg.bcp47 : HEBREW_LANG.bcp47;
    const targetVoice = isHe ? cg.ttsVoice : HEBREW_LANG.ttsVoice;
    await speakText(currentTextResult.translation, targetBcp47, targetVoice);
  } catch (err) {
    alert(err.message || 'שגיאה בתרגום הטקסט.');
  } finally {
    el.textTranslateBtn.disabled = false;
    el.textTranslateBtn.textContent = origLabel;
  }
}

// ==================== SPEECH OUTPUT (GEMINI 3.8 TTS + MASTER BOOST + FALLBACK) ====================
async function speakText(text, bcp47, voice = 'Kore') {
  if (!text || !text.trim()) return;
  player.unlock();
  player.stop();

  const useGeminiTts = settings.ttsEngine === 'gemini-tts' && settings.apiKey && settings.apiKey.trim();
  if (useGeminiTts) {
    try {
      const wavBuffer = await synthesizeGeminiTts({
        apiKey: settings.apiKey,
        text,
        voice,
        slow: settings.slowSpeech,
      });
      if (wavBuffer) {
        await player.playArrayBuffer(wavBuffer, {
          boostLevel: settings.boostLevel,
          playbackRate: settings.slowSpeech ? 0.88 : 1.0,
        });
        return;
      }
    } catch (err) {
      console.warn('Gemini TTS fallback to device speechSynthesis:', err);
    }
  }

  await player.speakBrowserFallback(text, bcp47, { slow: settings.slowSpeech });
}

// ==================== QUICK NEEDS BOARD ====================
function getAllQuickNeeds() {
  return [...customCards, ...DEFAULT_QUICK_NEEDS];
}

function renderQuickNeeds() {
  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  const cards = getAllQuickNeeds();
  el.needsGrid.innerHTML = '';

  for (const card of cards) {
    const translated = card.translations?.[cg.code] || card.translations?.['en-IN'] || card.he;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `need-card${card.urgent ? ' urgent' : ''}`;
    btn.innerHTML = `
      <span class="need-emoji" aria-hidden="true">${escapeHtml(card.emoji || '💬')}</span>
      <span class="need-label-he">${escapeHtml(card.labelHe || card.he)}</span>
      <span class="need-label-target" dir="${cg.dir}" lang="${cg.bcp47}">${escapeHtml(translated)}</span>
    `;

    if (card.isCustom) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'need-delete-btn';
      del.setAttribute('aria-label', `מחק כרטיס ${card.labelHe || card.he}`);
      del.textContent = '✕';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        customCards = customCards.filter((c) => c.id !== card.id);
        saveCustomCards();
        renderQuickNeeds();
      });
      btn.appendChild(del);
    }

    btn.addEventListener('click', () => openFlashcard(card));
    el.needsGrid.appendChild(btn);
  }
}

async function openFlashcard(card) {
  player.unlock();
  const cg = getCaregiverLanguage(settings.caregiverLangCode);
  let targetText = card.translations?.[cg.code];
  let translit = card.transliterations?.[cg.code] || '';

  // If a custom card doesn't yet have a translation for the currently selected Indian language, translate it once!
  if (!targetText && settings.apiKey && settings.apiKey.trim()) {
    targetText = 'מתרגם...';
    showFlashcardModal({ emoji: card.emoji, he: card.he, targetText, translit: '', cg });
    try {
      const res = await translateTextWithGemini({
        apiKey: settings.apiKey,
        model: settings.aiModel,
        sourceText: card.he,
        direction: 'he-to-caregiver',
        caregiverLang: cg,
        customGlossary: settings.customGlossary,
      });
      targetText = res.translation || card.he;
      translit = res.transliteration || '';
      card.translations = card.translations || {};
      card.translations[cg.code] = targetText;
      if (translit) {
        card.transliterations = card.transliterations || {};
        card.transliterations[cg.code] = translit;
      }
      if (card.isCustom) saveCustomCards();
    } catch {
      targetText = card.translations?.['en-IN'] || card.he;
    }
  } else if (!targetText) {
    targetText = card.translations?.['en-IN'] || card.he;
  }

  showFlashcardModal({ emoji: card.emoji, he: card.he, targetText, translit, cg });
  await speakText(targetText, cg.bcp47, cg.ttsVoice);
}

function showFlashcardModal({ emoji, he, targetText, translit, cg }) {
  currentFlashcard = { text: targetText, bcp47: cg.bcp47, voice: cg.ttsVoice };
  el.flashcardEmoji.textContent = emoji || '💬';
  el.flashcardTitle.textContent = he;
  el.flashcardTarget.textContent = targetText;
  el.flashcardTarget.dir = cg.dir;
  el.flashcardTarget.lang = cg.bcp47;
  if (translit) {
    el.flashcardTranslit.textContent = `הגייה: ${translit}`;
    el.flashcardTranslit.hidden = false;
  } else {
    el.flashcardTranslit.hidden = true;
  }
  if (!el.flashcardDialog.open) {
    el.flashcardDialog.showModal();
  }
}

// ==================== HISTORY ====================
function addToHistory(item) {
  historyItems.unshift(item);
  if (historyItems.length > 25) historyItems = historyItems.slice(0, 25);
  saveHistory();
  renderHistory();
}

function renderHistory() {
  el.historyList.innerHTML = '';
  el.clearHistoryBtn.hidden = historyItems.length === 0;

  for (const item of historyItems.slice(0, 12)) {
    const isHe = item.direction === 'he-to-caregiver';
    const cg = getCaregiverLanguage(item.caregiverLangCode);
    const li = document.createElement('li');
    li.className = `history-item${isHe ? '' : ' cg'}`;

    li.innerHTML = `
      <div class="history-item-top">
        <span>${isHe ? `אבא ← ${cg.shortHe}` : `מטפלת (${cg.shortHe}) ← אבא`}</span>
        <span>${escapeHtml(item.timestamp || '')}</span>
      </div>
      <p class="history-translated" dir="${isHe ? cg.dir : 'rtl'}" lang="${isHe ? cg.bcp47 : 'he'}">${escapeHtml(item.translation)}</p>
      <p class="history-source" dir="${isHe ? 'rtl' : cg.dir}">${escapeHtml(item.repairedText)}</p>
    `;

    const actions = document.createElement('div');
    actions.className = 'history-actions';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'mini-btn';
    playBtn.textContent = '🔊 השמע';
    playBtn.addEventListener('click', () => {
      const bcp = isHe ? cg.bcp47 : HEBREW_LANG.bcp47;
      const voice = isHe ? cg.ttsVoice : HEBREW_LANG.ttsVoice;
      speakText(item.translation, bcp, voice);
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'mini-btn';
    editBtn.textContent = '✏️ ערוך';
    editBtn.addEventListener('click', () => openEditDialog(item));

    actions.append(playBtn, editBtn);
    li.appendChild(actions);
    el.historyList.appendChild(li);
  }
}

// ==================== EDIT & RE-TRANSLATE MODAL ====================
function openEditDialog(item) {
  editingItem = item;
  el.editSourceInput.value = item.repairedText || item.rawTranscript || '';
  const isHe = item.direction === 'he-to-caregiver';
  el.editSourceInput.dir = isHe ? 'rtl' : 'ltr';
  el.editDialog.showModal();
}

async function submitEditedTranslation() {
  if (!editingItem) return;
  const updatedText = el.editSourceInput.value.trim();
  if (!updatedText) return;

  const cg = getCaregiverLanguage(editingItem.caregiverLangCode || settings.caregiverLangCode);
  const direction = editingItem.direction;
  el.editSubmitBtn.disabled = true;
  el.editSubmitBtn.textContent = '⏳ מתרגם...';

  try {
    const res = await translateTextWithGemini({
      apiKey: settings.apiKey,
      model: settings.aiModel,
      sourceText: updatedText,
      direction,
      caregiverLang: cg,
      customGlossary: settings.customGlossary,
    });

    const record = {
      id: Date.now(),
      direction,
      caregiverLangCode: cg.code,
      caregiverShortHe: cg.shortHe,
      rawTranscript: updatedText,
      repairedText: res.repaired_text || updatedText,
      wasRepaired: false,
      translation: res.translation || '',
      transliteration: res.transliteration || '',
      clarificationNote: res.clarification_note || '',
      diagText: 'נערך ותורגם ידנית',
      timestamp: new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }),
    };

    currentResult = record;
    renderVoiceResult(record, false);
    addToHistory(record);
    el.editDialog.close();

    const isHe = direction === 'he-to-caregiver';
    await speakText(
      record.translation,
      isHe ? cg.bcp47 : HEBREW_LANG.bcp47,
      isHe ? cg.ttsVoice : HEBREW_LANG.ttsVoice
    );
  } catch (err) {
    alert(err.message || 'שגיאה בתרגום מחדש.');
  } finally {
    el.editSubmitBtn.disabled = false;
    el.editSubmitBtn.textContent = '✨ תרגם והשמע מחדש';
  }
}

// ==================== SETTINGS & LIVE 3-SEC MIC TEST ====================
async function openSettingsDialog() {
  applySettingsToUI();
  el.apiTestStatus.textContent = '';
  el.apiTestStatus.className = 'status-note';
  el.micTestResult.textContent = '';
  el.micTestResult.className = 'status-note';
  el.settingsDialog.showModal();
  await refreshMicDevices();
}

async function refreshMicDevices() {
  const devices = await WavMicRecorder.listInputDevices();
  const prev = settings.micDeviceId;
  el.micDeviceSelect.innerHTML = '<option value="">מיקרופון ברירת מחדל של המכשיר</option>';
  devices.forEach((d, idx) => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `מיקרופון #${idx + 1}`;
    el.micDeviceSelect.appendChild(opt);
  });
  if (prev && Array.from(el.micDeviceSelect.options).some((o) => o.value === prev)) {
    el.micDeviceSelect.value = prev;
  }
}

async function runThreeSecondMicTest() {
  player.unlock();
  el.micTestBtn.disabled = true;
  el.micTestMeter.hidden = false;
  el.micTestBar.style.width = '0%';
  el.micTestResult.className = 'status-note';
  el.micTestResult.textContent = '🔴 מקליט 3 שניות... דבר עכשיו (לדוגמה: "שלום, אחד שתיים שלוש")';

  const testRecorder = new WavMicRecorder();
  try {
    await testRecorder.start({
      deviceId: el.micDeviceSelect.value,
      preampGain: Number(el.micPreampSelect.value) || 6.0,
      disableNoiseSuppression: el.disableNsCheckbox.checked,
      onLevel: (_level, pct) => {
        el.micTestBar.style.width = `${pct}%`;
      },
    });

    await new Promise((r) => setTimeout(r, 3000));
    const cap = testRecorder.stop();
    await refreshMicDevices();

    if (!cap || !cap.wavBlob || cap.rawPeak < 0.00015) {
      el.micTestResult.className = 'status-note err';
      el.micTestResult.textContent = `⚠️ המיקרופון "${cap?.micLabel || 'ברירת מחדל'}" לא מעביר קול (${cap?.rawPeakDb ?? -100} dB). בחר מיקרופון אחר ברשימה למעלה או העלה עוצמת מיקרופון בהגדרות המכשיר.`;
    } else {
      el.micTestResult.className = 'status-note ok';
      el.micTestResult.textContent = `✅ נקלט מ-"${cap.micLabel}"! עוצמה: ${cap.peakPercent}% (חומרה ${cap.rawPeakDb}dB, הגברה ×${cap.appliedGain}). משמיע עכשיו...`;
      await player.playBlob(cap.wavBlob, { boostLevel: settings.boostLevel });
    }
  } catch (err) {
    testRecorder.abort();
    el.micTestResult.className = 'status-note err';
    el.micTestResult.textContent = `❌ ${err.message || 'שגיאה בבדיקת המיקרופון'}`;
  } finally {
    el.micTestBtn.disabled = false;
  }
}

// ==================== EVENTS ====================
function bindEvents() {
  // Tabs
  el.tabs.forEach(({ btn, panel }, idx) => {
    btn.addEventListener('click', () => {
      el.tabs.forEach((t, i) => {
        const active = i === idx;
        t.btn.classList.toggle('active', active);
        t.btn.setAttribute('aria-selected', String(active));
        t.panel.hidden = !active;
        t.panel.classList.toggle('active', active);
      });
    });
  });

  // Top controls
  el.langSelect.addEventListener('change', () => {
    settings.caregiverLangCode = el.langSelect.value;
    saveSettings();
    applySettingsToUI();
    renderQuickNeeds();
    renderHistory();
  });

  el.boostBtn.addEventListener('click', () => {
    settings.boostLevel = settings.boostLevel >= 3 ? 1 : settings.boostLevel + 1;
    saveSettings();
    applySettingsToUI();
  });

  el.speedBtn.addEventListener('click', () => {
    settings.slowSpeech = !settings.slowSpeech;
    saveSettings();
    applySettingsToUI();
  });

  el.fontBtn.addEventListener('click', () => {
    const order = ['normal', 'large', 'xlarge'];
    const nextIdx = (order.indexOf(settings.fontSize) + 1) % order.length;
    settings.fontSize = order[nextIdx];
    saveSettings();
    applySettingsToUI();
  });

  el.installPwaBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    el.installPwaBtn.hidden = true;
  });

  el.openSettingsBtn.addEventListener('click', openSettingsDialog);
  el.bannerOpenSettingsBtn.addEventListener('click', openSettingsDialog);
  el.errorOpenSettingsBtn.addEventListener('click', openSettingsDialog);

  // Voice recording buttons
  el.btnRecordHe.addEventListener('click', () => handleMicButtonClick('he-to-caregiver'));
  el.btnRecordCg.addEventListener('click', () => handleMicButtonClick('caregiver-to-he'));
  el.cancelRecBtn.addEventListener('click', cancelRecording);

  // Result card actions
  el.replayTtsBtn.addEventListener('click', () => {
    if (!currentResult) return;
    const isHe = currentResult.direction === 'he-to-caregiver';
    const cg = getCaregiverLanguage(currentResult.caregiverLangCode);
    speakText(
      currentResult.translation,
      isHe ? cg.bcp47 : HEBREW_LANG.bcp47,
      isHe ? cg.ttsVoice : HEBREW_LANG.ttsVoice
    );
  });

  el.stopAudioBtn.addEventListener('click', () => player.stop());
  el.editResultBtn.addEventListener('click', () => {
    if (currentResult) openEditDialog(currentResult);
  });

  const playLastRaw = () => {
    if (!lastRawWavBlob) return;
    player.unlock();
    player.playBlob(lastRawWavBlob, { boostLevel: settings.boostLevel });
  };
  el.playRawRecordingBtn.addEventListener('click', playLastRaw);
  el.errorPlayRawBtn.addEventListener('click', playLastRaw);

  el.clearHistoryBtn.addEventListener('click', () => {
    historyItems = [];
    saveHistory();
    renderHistory();
  });

  // Text translator events
  el.textDirHe.addEventListener('click', () => {
    textDirection = 'he-to-caregiver';
    updateTextDirectionUI();
  });
  el.textDirCg.addEventListener('click', () => {
    textDirection = 'caregiver-to-he';
    updateTextDirectionUI();
  });
  el.textTranslateBtn.addEventListener('click', handleTextTranslate);
  el.textClearBtn.addEventListener('click', () => {
    el.textInput.value = '';
    el.textOutputCard.hidden = true;
    el.textInput.focus();
  });
  el.textReplayBtn.addEventListener('click', () => {
    if (!currentTextResult) return;
    const isHe = currentTextResult.direction === 'he-to-caregiver';
    const cg = getCaregiverLanguage(currentTextResult.caregiverLangCode);
    speakText(
      currentTextResult.translation,
      isHe ? cg.bcp47 : HEBREW_LANG.bcp47,
      isHe ? cg.ttsVoice : HEBREW_LANG.ttsVoice
    );
  });
  el.textFullscreenBtn.addEventListener('click', () => {
    if (!currentTextResult) return;
    const cg = getCaregiverLanguage(currentTextResult.caregiverLangCode);
    const isHe = currentTextResult.direction === 'he-to-caregiver';
    showFlashcardModal({
      emoji: '💬',
      he: isHe ? currentTextResult.repairedText : currentTextResult.translation,
      targetText: isHe ? currentTextResult.translation : currentTextResult.repairedText,
      translit: currentTextResult.transliteration || '',
      cg,
    });
  });
  el.textCopyBtn.addEventListener('click', async () => {
    if (!currentTextResult) return;
    try {
      await navigator.clipboard.writeText(currentTextResult.translation);
      el.textCopyBtn.textContent = '✅ הועתק!';
      setTimeout(() => {
        el.textCopyBtn.textContent = '📋 העתק';
      }, 1500);
    } catch {}
  });

  // Flashcard modal
  el.flashcardSpeakBtn.addEventListener('click', () => {
    if (!currentFlashcard) return;
    speakText(currentFlashcard.text, currentFlashcard.bcp47, currentFlashcard.voice);
  });
  el.flashcardDialog.addEventListener('close', () => {
    el.flashcardDialog.returnValue = '';
    player.stop();
  });

  // Edit modal
  el.editSubmitBtn.addEventListener('click', submitEditedTranslation);
  el.editDialog.addEventListener('close', () => {
    el.editDialog.returnValue = '';
  });

  // Add custom card modal
  el.openAddCardBtn.addEventListener('click', () => {
    el.customCardEmoji.value = '💊';
    el.customCardHe.value = '';
    el.customCardTarget.value = '';
    el.customCardUrgent.checked = false;
    el.addCardStatus.textContent = '';
    el.addCardDialog.showModal();
  });

  el.saveCustomCardBtn.addEventListener('click', async () => {
    const he = el.customCardHe.value.trim();
    if (!he) {
      el.customCardHe.focus();
      return;
    }
    const emoji = el.customCardEmoji.value.trim() || '💬';
    const urgent = el.customCardUrgent.checked;
    const cg = getCaregiverLanguage(settings.caregiverLangCode);
    let manualTarget = el.customCardTarget.value.trim();
    let translit = '';

    if (!manualTarget && settings.apiKey && settings.apiKey.trim()) {
      el.saveCustomCardBtn.disabled = true;
      el.addCardStatus.textContent = '⏳ מתרגם אוטומטית...';
      try {
        const res = await translateTextWithGemini({
          apiKey: settings.apiKey,
          model: settings.aiModel,
          sourceText: he,
          direction: 'he-to-caregiver',
          caregiverLang: cg,
          customGlossary: settings.customGlossary,
        });
        manualTarget = res.translation || he;
        translit = res.transliteration || '';
      } catch {
        manualTarget = he;
      } finally {
        el.saveCustomCardBtn.disabled = false;
      }
    }

    const newCard = {
      id: `custom_${Date.now()}`,
      isCustom: true,
      emoji,
      urgent,
      he,
      labelHe: he.length > 22 ? he.slice(0, 22) + '…' : he,
      translations: manualTarget ? { [cg.code]: manualTarget } : {},
      transliterations: translit ? { [cg.code]: translit } : {},
    };
    customCards.unshift(newCard);
    saveCustomCards();
    renderQuickNeeds();
    el.addCardDialog.close();
  });

  el.addCardDialog.addEventListener('close', () => {
    el.addCardDialog.returnValue = '';
  });

  // Settings modal actions
  el.toggleKeyVisBtn.addEventListener('click', () => {
    const isPwd = el.apiKeyInput.type === 'password';
    el.apiKeyInput.type = isPwd ? 'text' : 'password';
    el.toggleKeyVisBtn.textContent = isPwd ? '🙈' : '👁️';
  });

  el.testApiBtn.addEventListener('click', async () => {
    const key = el.apiKeyInput.value.trim();
    const model = el.aiModelSelect.value;
    el.testApiBtn.disabled = true;
    el.apiTestStatus.className = 'status-note';
    el.apiTestStatus.textContent = '⏳ בודק חיבור ל-Gemini...';
    try {
      const res = await testGeminiConnection(key, model);
      settings.apiKey = key;
      settings.aiModel = model;
      saveSettings();
      applySettingsToUI();
      el.apiTestStatus.className = 'status-note ok';
      el.apiTestStatus.textContent = `✅ החיבור תקין! (${res.model})`;
    } catch (err) {
      el.apiTestStatus.className = 'status-note err';
      el.apiTestStatus.textContent = `❌ ${err.message}`;
    } finally {
      el.testApiBtn.disabled = false;
    }
  });

  el.refreshMicsBtn.addEventListener('click', refreshMicDevices);
  el.micTestBtn.addEventListener('click', runThreeSecondMicTest);

  el.saveSettingsBtn.addEventListener('click', () => {
    settings.apiKey = el.apiKeyInput.value.trim();
    settings.micDeviceId = el.micDeviceSelect.value;
    settings.micPreampGain = Number(el.micPreampSelect.value) || 6.0;
    settings.disableNoiseSuppression = el.disableNsCheckbox.checked;
    settings.recEngine = el.recEngineSelect.value;
    settings.aiModel = el.aiModelSelect.value;
    settings.ttsEngine = el.ttsEngineSelect.value;
    settings.customGlossary = el.glossaryInput.value;
    saveSettings();
    applySettingsToUI();
    el.settingsDialog.close();
    announce('ההגדרות נשמרו');
  });

  el.settingsDialog.addEventListener('close', () => {
    el.settingsDialog.returnValue = '';
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

init();
