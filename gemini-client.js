// Gemini 2026 Interactions API Client v3.1 (v1beta/interactions)
// Strictly stateless (store: false) with thinking_level: "low" + generous max_output_tokens (4096)
// so thinking tokens NEVER starve the JSON output!

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

const TRANSLATION_SCHEMA = {
  type: 'object',
  properties: {
    detected_speech: {
      type: 'boolean',
      description: 'True if any human speech is present; false ONLY if pure silence or non-speech noise.',
    },
    raw_transcript: {
      type: 'string',
      description: 'Literal phonetic transcription of what was heard in the source language before context repair.',
    },
    repaired_text: {
      type: 'string',
      description: 'Clean, natural, complete sentence in the source language after repairing weak/slurred/clipped words using caregiving context.',
    },
    was_repaired: {
      type: 'boolean',
      description: 'True if meaningful words were repaired, completed, or clarified compared to raw_transcript.',
    },
    translation: {
      type: 'string',
      description: 'Warm, clear, natural, respectful translation into the target language.',
    },
    transliteration: {
      type: 'string',
      description: 'If target uses non-Latin Indian script (Hindi, Malayalam, Tamil, etc.), easy Latin phonetic pronunciation; otherwise empty string.',
    },
    confidence: {
      type: 'string',
      enum: ['high', 'medium', 'low'],
    },
    clarification_note: {
      type: 'string',
      description: 'Optional short note in Hebrew ONLY if something remained genuinely ambiguous; otherwise empty string.',
    },
  },
  required: [
    'detected_speech',
    'raw_transcript',
    'repaired_text',
    'was_repaired',
    'translation',
    'confidence',
  ],
};

const ttsCache = new Map();
const MAX_TTS_CACHE = 60;

// Supports new steps[] schema, legacy outputs[] schema, and convenience output_text
function extractOutputText(interactionJson) {
  if (!interactionJson || typeof interactionJson !== 'object') return '';

  if (typeof interactionJson.output_text === 'string' && interactionJson.output_text.trim()) {
    return interactionJson.output_text.trim();
  }

  // New Interactions schema: steps[] -> { type: "model_output", content: [{ type: "text", text }] }
  if (Array.isArray(interactionJson.steps)) {
    const textParts = [];
    for (let i = interactionJson.steps.length - 1; i >= 0; i--) {
      const step = interactionJson.steps[i];
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            textParts.push(item.text);
          }
        }
        if (textParts.length > 0) return textParts.join('').trim();
      }
    }
    // Fallback: any text block inside any non-thought, non-user_input step
    for (let i = interactionJson.steps.length - 1; i >= 0; i--) {
      const step = interactionJson.steps[i];
      if (step?.type !== 'user_input' && step?.type !== 'thought' && Array.isArray(step?.content)) {
        for (const item of step.content) {
          if (typeof item?.text === 'string' && item.text.trim()) {
            textParts.push(item.text);
          }
        }
        if (textParts.length > 0) return textParts.join('').trim();
      }
    }
  }

  // Legacy Interactions schema fallback: outputs[] -> { type: "text", text }
  if (Array.isArray(interactionJson.outputs)) {
    const parts = [];
    for (const out of interactionJson.outputs) {
      if (out?.type === 'text' && typeof out.text === 'string') {
        parts.push(out.text);
      }
    }
    if (parts.length > 0) return parts.join('').trim();
  }

  return '';
}

function extractOutputAudioBase64(interactionJson) {
  if (!interactionJson || typeof interactionJson !== 'object') return null;

  if (interactionJson.output_audio?.data) {
    return interactionJson.output_audio.data;
  }

  if (Array.isArray(interactionJson.steps)) {
    for (let i = interactionJson.steps.length - 1; i >= 0; i--) {
      const step = interactionJson.steps[i];
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        for (let j = step.content.length - 1; j >= 0; j--) {
          const item = step.content[j];
          if (item?.type === 'audio' && typeof item.data === 'string' && item.data.length > 0) {
            return item.data;
          }
        }
      }
    }
  }

  if (Array.isArray(interactionJson.outputs)) {
    for (let i = interactionJson.outputs.length - 1; i >= 0; i--) {
      const out = interactionJson.outputs[i];
      if (out?.type === 'audio' && typeof out.data === 'string' && out.data.length > 0) {
        return out.data;
      }
    }
  }

  return null;
}

function describeEmptyResponse(interactionJson) {
  const status = interactionJson?.status || 'unknown';
  const stepTypes = Array.isArray(interactionJson?.steps)
    ? interactionJson.steps.map((s) => s?.type).join(', ')
    : Array.isArray(interactionJson?.outputs)
    ? `outputs(${interactionJson.outputs.length})`
    : Object.keys(interactionJson || {}).join(', ');
  const errMsg = interactionJson?.error?.message || '';
  return `סטטוס: ${status} | שלבים: [${stepTypes || 'ריק'}]${errMsg ? ' | ' + errMsg : ''}`;
}

function buildGenerationConfig(model) {
  // Always give a generous output budget so thinking tokens never cut off JSON!
  const cfg = { max_output_tokens: 4096 };
  // Use "low" thinking for fast, accurate speech repair & translation without overthinking
  if (model === 'gemini-3.5-flash-lite') {
    cfg.thinking_level = 'minimal';
  } else {
    cfg.thinking_level = 'low';
  }
  return cfg;
}

function parseJsonStrict(rawText) {
  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return JSON.parse(cleaned);
}

function formatApiError(status, bodyText) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message || parsed?.message || '';
  } catch {
    detail = bodyText.slice(0, 180);
  }

  if (status === 400 && /api[_ ]?key/i.test(detail)) {
    return new Error(`מפתח ה-Gemini API אינו תקין (HTTP 400). בדוק שהעתקת אותו במלואו בהגדרות. (${detail})`);
  }
  if (status === 401 || status === 403) {
    return new Error(`הגישה נדחתה — בדוק שמפתח ה-Gemini API תקין ופעיל (HTTP ${status}). ${detail}`);
  }
  if (status === 429) {
    return new Error(`חריגה ממכסת הבקשות החינמית כרגע (HTTP 429). המתן מספר שניות ונסה שוב. ${detail}`);
  }
  if (status >= 500) {
    return new Error(`תקלה זמנית בשרתי Google Gemini (HTTP ${status}). נסה שוב בעוד רגע.`);
  }
  return new Error(`שגיאת Gemini API (HTTP ${status}): ${detail || 'תגובה לא צפויה'}`);
}

function buildCaregivingSystemInstruction({ direction, caregiverLang, customGlossary = '' }) {
  const isHeToCaregiver = direction === 'he-to-caregiver';
  const sourceDesc = isHeToCaregiver
    ? 'Hebrew (spoken by an elderly Israeli father with Parkinson’s disease, or by his family)'
    : `${caregiverLang.nameEn} (${caregiverLang.nativeName}, spoken by an Indian home caregiver — may have an Indian accent or mix English with ${caregiverLang.nameEn})`;

  const targetDesc = isHeToCaregiver
    ? `${caregiverLang.nameEn} (${caregiverLang.nativeName})`
    : 'Hebrew (clear, warm, everyday natural Israeli Hebrew)';

  const glossaryBlock = customGlossary.trim()
    ? `\nCUSTOM HOUSEHOLD & MEDICATION GLOSSARY (strongly prefer these exact names/terms when speech sounds similar):\n${customGlossary.trim()}\n`
    : '';

  return `You are an expert medical & home-care speech interpreter connecting an elderly Israeli father (who has Parkinson's disease) with his Indian home caregiver.

TRANSLATION DIRECTION FOR THIS SINGLE TURN:
- Source speech/text: ${sourceDesc}
- Target translation: ${targetDesc}
${glossaryBlock}
CRITICAL RULES FOR SPEECH REPAIR & ACCURACY:
1. PARKINSON'S SPEECH (HEBREW): The father's voice may be very quiet (hypophonia), slow, hoarse, breathy, trembling, slurred, or missing syllables/word endings.
   - Listen with maximum sensitivity to phonetic clues and home-care context (water, toilet, pain, pills/medications, bed, sitting/standing, AC/blanket, food, tea/coffee, family, doctor, shower, clothes, TV, timing).
   - DO NOT output nonsense or broken gibberish in "repaired_text". Reconstruct the most logical, grammatical, natural sentence he meant to say.
   - Put what you literally heard in "raw_transcript", and the clean reconstructed sentence in "repaired_text". Set "was_repaired": true whenever you repaired or completed slurred/partial words.
   - If a key word is genuinely ambiguous (for example cold vs hot water), still choose the best guess in "repaired_text" and add a brief helpful note in Hebrew in "clarification_note".
2. INDIAN CAREGIVER SPEECH: Understand Indian English accents, Indian phrasing, and code-switching (e.g., Hinglish / Manglish / Tamil-English). Repair minor grammar/audio slips into a clear, polite, natural sentence in "repaired_text" and translate into warm, easy-to-read Israeli Hebrew in "translation".
3. STRICT ANTI-HALLUCINATION: Set "detected_speech": false ONLY if the audio contains literally no human voice (pure silence or constant static). If even 1–2 quiet words are audible, set "detected_speech": true and translate them. NEVER invent a random unrelated greeting like "hello" on silence.
4. TRANSLITERATION: ${
    isHeToCaregiver && caregiverLang.needsTransliteration
      ? `Because the target language is ${caregiverLang.nameEn} (${caregiverLang.nativeName}), provide a clean, easy-to-read Latin phonetic pronunciation in "transliteration".`
      : 'Set "transliteration" to an empty string "".'
  }
5. Respond ONLY with valid JSON matching the required schema.`;
}

export async function translateAudioWithGemini({
  apiKey,
  model = 'gemini-helium',
  wavBase64,
  direction,
  caregiverLang,
  customGlossary = '',
  sessionId,
  signal,
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('לא הוגדר מפתח Gemini API. פתח את ההגדרות (⚙️) והדבק את המפתח שלך.');
  }

  const systemInstruction = buildCaregivingSystemInstruction({
    direction,
    caregiverLang,
    customGlossary,
  });

  const turnPrompt =
    direction === 'he-to-caregiver'
      ? `[Fresh independent recording #${sessionId}] Listen carefully to this Hebrew audio (may be soft/slow Parkinson's speech). Transcribe, repair any slurred or clipped words logically for home care, and translate into ${caregiverLang.nameEn} (${caregiverLang.nativeName}).`
      : `[Fresh independent recording #${sessionId}] Listen carefully to this caregiver audio in ${caregiverLang.nameEn} (or Indian-accented English / code-switched ${caregiverLang.nameEn}). Transcribe, clean up if needed, and translate into clear natural Hebrew.`;

  const body = {
    model,
    store: false,
    system_instruction: systemInstruction,
    input: [
      {
        type: 'audio',
        data: wavBase64,
        mime_type: 'audio/wav',
      },
      {
        type: 'text',
        text: turnPrompt,
      },
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: TRANSLATION_SCHEMA,
    },
    generation_config: buildGenerationConfig(model),
  };

  let res;
  try {
    res = await fetch(INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim(),
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error('אין חיבור לאינטרנט או שהבקשה ל-Gemini נחסמה. בדוק Wi-Fi/אינטרנט סלולרי.');
  }

  const text = await res.text();
  if (!res.ok) {
    throw formatApiError(res.status, text);
  }

  const interaction = JSON.parse(text);
  const outputText = extractOutputText(interaction);
  if (!outputText) {
    throw new Error(`השרת החזיר תשובה ללא טקסט (${describeEmptyResponse(interaction)}). נסה להקליט שוב.`);
  }

  try {
    return parseJsonStrict(outputText);
  } catch {
    throw new Error(`לא ניתן לפענח את תשובת ה-AI: ${outputText.slice(0, 140)}`);
  }
}

export async function translateTextWithGemini({
  apiKey,
  model = 'gemini-helium',
  sourceText,
  direction,
  caregiverLang,
  customGlossary = '',
  fromVoiceTranscript = false,
  signal,
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('לא הוגדר מפתח Gemini API. פתח את ההגדרות (⚙️) והדבק את המפתח שלך.');
  }

  const systemInstruction = buildCaregivingSystemInstruction({
    direction,
    caregiverLang,
    customGlossary,
  });

  const prompt = fromVoiceTranscript
    ? `The browser's live speech recognition produced this rough transcript (which may have misheard slurred/quiet words): "${sourceText}". Repair it logically in the source language for home care, and translate into the target language.`
    : `Repair any minor typos if needed (otherwise keep exact meaning with was_repaired: false) and translate this text naturally and respectfully:\n"${sourceText}"`;

  const body = {
    model,
    store: false,
    system_instruction: systemInstruction,
    input: prompt,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: TRANSLATION_SCHEMA,
    },
    generation_config: buildGenerationConfig(model),
  };

  let res;
  try {
    res = await fetch(INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim(),
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error('אין חיבור לאינטרנט. בדוק את החיבור בטלפון ונסה שוב.');
  }

  const text = await res.text();
  if (!res.ok) {
    throw formatApiError(res.status, text);
  }

  const interaction = JSON.parse(text);
  const outputText = extractOutputText(interaction);
  if (!outputText) {
    throw new Error(`השרת החזיר תשובה ריקה (${describeEmptyResponse(interaction)}).`);
  }
  return parseJsonStrict(outputText);
}

export async function synthesizeGeminiTts({
  apiKey,
  text,
  voice = 'Kore',
  slow = false,
  signal,
}) {
  if (!apiKey || !apiKey.trim() || !text || !text.trim()) {
    return null;
  }

  const cacheKey = `${voice}|${slow ? 'slow' : 'norm'}|${text.trim()}`;
  if (ttsCache.has(cacheKey)) {
    return ttsCache.get(cacheKey);
  }

  const style = slow
    ? 'warm, very clear, slow and well-articulated for an elderly listener'
    : 'warm, clear, natural, friendly and well-articulated';

  const body = {
    model: 'gemini-3.8-flash-lite-tts',
    store: false,
    input: [
      {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: text.trim(),
            annotations: [
              {
                type: 'speech_metadata',
                style,
              },
            ],
          },
        ],
      },
    ],
    response_format: {
      type: 'audio',
    },
    generation_config: {
      speech_config: [{ voice }],
    },
  };

  const res = await fetch(INTERACTIONS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey.trim(),
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw formatApiError(res.status, errText);
  }

  const json = await res.json();
  const base64Audio = extractOutputAudioBase64(json);
  if (!base64Audio) {
    throw new Error('לא התקבל שמע ממודל ההקראה.');
  }

  const binary = atob(base64Audio);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const arrayBuffer = bytes.buffer;

  if (ttsCache.size >= MAX_TTS_CACHE) {
    const firstKey = ttsCache.keys().next().value;
    ttsCache.delete(firstKey);
  }
  ttsCache.set(cacheKey, arrayBuffer);
  return arrayBuffer;
}

export async function testGeminiConnection(apiKey, model = 'gemini-helium') {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('נא להדביק מפתח Gemini API קודם.');
  }

  const res = await fetch(INTERACTIONS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey.trim(),
    },
    body: JSON.stringify({
      model,
      store: false,
      input: 'Reply with only the single word: OK',
      generation_config: buildGenerationConfig(model),
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw formatApiError(res.status, text);
  }

  const json = JSON.parse(text);
  const out = extractOutputText(json);
  return { ok: true, model: json.model || model, reply: out || 'OK' };
}
