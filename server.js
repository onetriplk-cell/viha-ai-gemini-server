require('dotenv').config();
const express = require('express');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { EdgeTTS } = require('node-edge-tts');

const app = express();
const uploadDir = path.join(os.tmpdir(), 'viha_uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({ dest: uploadDir });

const PORT = process.env.PORT || 3000;

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'Viha AI Multi-Provider Voice Server (Raw PCM + Text Chat)',
    geminiConfigured: Boolean(GEMINI_API_KEY),
    groqConfigured: Boolean(GROQ_API_KEY)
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

async function transcribeWithGroq(filePath) {
  if (!GROQ_API_KEY || isAuthStyleKey(GROQ_API_KEY) || !filePath) return null;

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

    return (response.data?.text || '').trim() || null;
  } catch (err) {
    console.warn(`[GROQ STT WARN] Failed (${err.response?.status || err.message})`);
    return null;
  }
}

async function askGemini(promptText, systemPrompt) {
  if (!GEMINI_API_KEY || isAuthStyleKey(GEMINI_API_KEY)) return null;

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
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: promptText }] }]
        },
        { headers: { 'Content-Type': 'application/json' }, timeout: 20000 }
      );

      const replyText = response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (replyText) return replyText;
    } catch (err) {
      console.warn(`[GEMINI WARN] Model ${model} failed (${err.response?.status || err.message})`);
    }
  }
  return null;
}

async function askGroq(promptText, systemPrompt) {
  if (!GROQ_API_KEY || isAuthStyleKey(GROQ_API_KEY)) return null;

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

    return response.data?.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.warn(`[GROQ LLM WARN] Failed (${err.response?.status || err.message})`);
    return null;
  }
}

async function generateAIReply(userText) {
  const systemPrompt =
    'You are Viha, a friendly, concise voice assistant robot. Keep replies short (1-2 sentences). If the user speaks Sinhala, reply in Sinhala; if English, reply in English.';

  return (await askGemini(userText, systemPrompt)) || (await askGroq(userText, systemPrompt));
}

function convertMp3ToPcm16k(mp3Path, pcmPath) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-y', '-i', mp3Path, '-ar', '16000', '-ac', '1', '-f', 's16le', pcmPath],
      (err) => (err ? reject(err) : resolve())
    );
  });
}

async function synthesizePcmBuffer(text) {
  const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const mp3Path = path.join(uploadDir, `tts_${id}.mp3`);
  const pcmPath = path.join(uploadDir, `tts_${id}.pcm`);

  try {
    const voice = hasSinhala(text) ? 'si-LK-ThiliniNeural' : 'en-US-AriaNeural';
    const tts = new EdgeTTS({
      voice,
      lang: hasSinhala(text) ? 'si-LK' : 'en-US',
      outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
    });
    await tts.ttsPromise(text, mp3Path);
    await convertMp3ToPcm16k(mp3Path, pcmPath);
    return fs.readFileSync(pcmPath);
  } catch (err) {
    console.warn(`[TTS/FFMPEG WARN] ${err.message}`);
    return null;
  } finally {
    safeUnlink(mp3Path);
    safeUnlink(pcmPath);
  }
}

async function handleTextChat(req, res) {
  const message = (req.body?.message || req.body?.text || '').trim();
  if (!message) return res.status(400).json({ ok: false, error: 'Missing message' });

  console.log(`[USER TEXT]: ${message}`);
  const reply = await generateAIReply(message);
  if (!reply) return res.status(502).json({ ok: false, reply: 'No Reply' });

  console.log(`[AI REPLY]: ${reply}`);
  return res.json({ ok: true, userText: message, reply });
}

app.post('/chat', handleTextChat);
app.post('/ask', handleTextChat);

// Raw 16kHz 16-bit PCM stream for ESP32-S3
app.post('/voice-chat', upload.single('audio'), async (req, res) => {
  const uploadedPath = req.file?.path;
  try {
    const transcript = await transcribeWithGroq(uploadedPath);
    if (!transcript) {
      console.log('[VOICE]: Empty or failed transcription');
      return res.status(204).end();
    }

    console.log(`[USER VOICE]: ${transcript}`);
    const reply = await generateAIReply(transcript);
    if (!reply) {
      console.log('[AI]: No reply generated');
      return res.status(204).end();
    }

    console.log(`[AI REPLY]: ${reply}`);
    const pcmBuffer = await synthesizePcmBuffer(reply);
    if (!pcmBuffer || pcmBuffer.length === 0) {
      return res.status(204).end();
    }

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', pcmBuffer.length);
    return res.status(200).send(pcmBuffer);
  } catch (err) {
    console.error(`[SERVER ERROR]: ${err.message}`);
    return res.status(500).end();
  } finally {
    safeUnlink(uploadedPath);
  }
});

app.listen(PORT, () => {
  console.log(`Viha AI Gemini Server running on port ${PORT}`);
});
