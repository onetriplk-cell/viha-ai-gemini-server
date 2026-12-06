require('dotenv').config();
const express = require('express');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EdgeTTS } = require('node-edge-tts');

const app = express();
const uploadDir = path.join(os.tmpdir(), 'viha_uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({ dest: uploadDir });

const PORT = process.env.PORT || 3000;

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || '').trim();

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Health check route
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'Viha AI Multi-Provider Voice Server (Gemini + Groq + Edge-TTS)',
    geminiConfigured: Boolean(GEMINI_API_KEY),
    groqConfigured: Boolean(GROQ_API_KEY),
    openRouterConfigured: Boolean(OPENROUTER_API_KEY)
  });
});

function hasSinhala(str = '') {
  return /[\u0D80-\u0DFF]/.test(str);
}

function safeUnlink(filePath) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

function isAuthStyleKey(key = '') {
  return key.startsWith('AQ.');
}

// Speech-to-Text via Groq Whisper (when GROQ_API_KEY is configured)
async function transcribeWithGroq(filePath) {
  if (!GROQ_API_KEY || isAuthStyleKey(GROQ_API_KEY) || !filePath) {
    return null;
  }

  try {
    const form = new FormData();
    form.append('file', fs.createReadStream(filePath), {
      filename: 'audio.wav',
      contentType: 'audio/wav'
    });
    form.append('model', 'whisper-large-v3-turbo');

    const response = await axios.post(
      'https://api.groq.com/openai/v1/audio/transcriptions',
      form,
      {
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          ...form.getHeaders()
        },
        timeout: 25000
      }
    );

    const text = (response.data?.text || '').trim();
    return text || null;
  } catch (err) {
    const status = err.response?.status;
    console.warn(`[GROQ STT WARN] Failed (${status || err.message})`);
    return null;
  }
}

// Primary LLM: Google Gemini API (supports standard AIza... keys)
async function askGemini(promptText, systemPrompt) {
  if (!GEMINI_API_KEY || isAuthStyleKey(GEMINI_API_KEY)) {
    return null;
  }

  const geminiModels = [
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
    'gemini-1.5-flash'
  ];

  for (const model of geminiModels) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const response = await axios.post(
        url,
        {
          systemInstruction: {
            parts: [{ text: systemPrompt }]
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: promptText }]
            }
          ]
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 20000
        }
      );

      const replyText =
        response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (replyText) {
        return replyText;
      }
    } catch (err) {
      const status = err.response?.status;
      console.warn(`[GEMINI WARN] Model ${model} failed (${status || err.message})`);
    }
  }

  return null;
}

// Fallback LLM: Groq Chat Completions
async function askGroq(promptText, systemPrompt) {
  if (!GROQ_API_KEY || isAuthStyleKey(GROQ_API_KEY)) {
    return null;
  }

  try {
    const response = await axios.post(
      'https://api.groq.com/openai/v1/chat/completions',
      {
        model: 'llama-3.3-70b-versatile',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: promptText }
        ],
        temperature: 0.7
      },
      {
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 20000
      }
    );

    const replyText =
      response.data?.choices?.[0]?.message?.content?.trim();
    return replyText || null;
  } catch (err) {
    const status = err.response?.status;
    console.warn(`[GROQ LLM WARN] Failed (${status || err.message})`);
    return null;
  }
}

async function generateAIReply(userText) {
  const systemPrompt =
    'You are Viha, a helpful, concise voice assistant robot. Answer clearly and briefly. If the user speaks in Sinhala, reply in natural Sinhala; if in English, reply in English.';

  const geminiReply = await askGemini(userText, systemPrompt);
  if (geminiReply) return geminiReply;

  const groqReply = await askGroq(userText, systemPrompt);
  if (groqReply) return groqReply;

  return null;
}

async function synthesizeSpeechBase64(text) {
  const outPath = path.join(
    uploadDir,
    `tts_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`
  );

  try {
    const voice = hasSinhala(text) ? 'si-LK-ThiliniNeural' : 'en-US-AriaNeural';
    const tts = new EdgeTTS({
      voice,
      lang: hasSinhala(text) ? 'si-LK' : 'en-US',
      outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
    });
    await tts.ttsPromise(text, outPath);
    const audioBuffer = fs.readFileSync(outPath);
    return audioBuffer.toString('base64');
  } catch (err) {
    console.warn(`[TTS WARN] EdgeTTS failed (${err.message})`);
    return null;
  } finally {
    safeUnlink(outPath);
  }
}

// Text chat testing route (for typing & testing without microphone)
async function handleTextChat(req, res) {
  try {
    const message = (
      req.body?.message ||
      req.body?.text ||
      req.body?.prompt ||
      ''
    ).trim();

    if (!message) {
      return res.status(400).json({
        ok: false,
        error: 'Please provide a message field in JSON body.'
      });
    }

    console.log(`[USER TEXT]: ${message}`);
    const reply = await generateAIReply(message);

    if (!reply) {
      return res.status(502).json({
        ok: false,
        reply: 'No Reply',
        error:
          'No AI provider responded. Check GEMINI_API_KEY (AIza...) or GROQ_API_KEY (gsk_...).'
      });
    }

    console.log(`[AI REPLY]: ${reply}`);
    return res.json({
      ok: true,
      userText: message,
      reply
    });
  } catch (err) {
    console.error(`[SERVER ERROR]: ${err.message}`);
    return res.status(500).json({
      ok: false,
      error: err.message
    });
  }
}

app.post('/chat', handleTextChat);
app.post('/ask', handleTextChat);

// Voice chat route for ESP32-S3 audio upload
async function handleVoiceChat(req, res) {
  const uploadedPath = req.file?.path;
  try {
    let transcript = (req.body?.transcript || req.body?.text || '').trim();

    if (!transcript && uploadedPath) {
      transcript = (await transcribeWithGroq(uploadedPath)) || '';
    }

    if (!transcript) {
      return res.json({
        ok: false,
        transcript: '',
        reply: 'No Reply',
        reason: 'Transcription unavailable or empty audio'
      });
    }

    console.log(`[USER]: ${transcript}`);
    const reply = await generateAIReply(transcript);

    if (!reply) {
      return res.json({
        ok: false,
        transcript,
        reply: 'No Reply',
        reason: 'AI provider returned empty response'
      });
    }

    console.log(`[REPLY]: ${reply}`);
    const audioBase64 = await synthesizeSpeechBase64(reply);

    return res.json({
      ok: true,
      transcript,
      reply,
      audioBase64: audioBase64 || ''
    });
  } catch (err) {
    console.error(`[SERVER ERROR]: ${err.message}`);
    return res.status(500).json({
      ok: false,
      reply: 'No Reply',
      error: err.message
    });
  } finally {
    safeUnlink(uploadedPath);
  }
}

app.post('/voice-chat', upload.single('audio'), handleVoiceChat);
app.post('/api/voice', upload.single('audio'), handleVoiceChat);

app.listen(PORT, () => {
  console.log(`Viha AI Gemini Server running on port ${PORT}`);
});
