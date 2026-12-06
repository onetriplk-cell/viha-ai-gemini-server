require('dotenv').config();
const express = require('express');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');
const { EdgeTTS } = require('node-edge-tts');

const app = express();
const upload = multer({ dest: '/tmp/uploads/' });
const PORT = process.env.PORT || 3000;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'Viha AI Multi-Provider Voice Server (Gemini + Groq + Edge-TTS)',
    geminiConfigured: Boolean(GEMINI_API_KEY),
    groqConfigured: Boolean(GROQ_API_KEY)
  });
});

function hasSinhala(str) {
  return /[\u0D80-\u0DFF]/.test(str);
}

// Primary: Google Gemini API (Excellent Sinhala & English understanding)
async function askGemini(promptText, systemPrompt) {
  if (!GEMINI_API_KEY) return null;

  const geminiModels = [
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite'
  ];

  for (const model of geminiModels) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;
      const r = await axios.post(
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
          ],
          generationConfig: {
            temperature: 0.65,
            maxOutputTokens: 200
          }
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 15000
        }
      );

      const ans = r.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (ans) {
        console.log(`[GEMINI (${model})]: ${ans}`);
        return ans;
      }
    } catch (e) {
      console.warn(`[GEMINI WARN] ${model} failed: ${e.response?.status || e.message}`);
    }
  }
  return null;
}

// Fallback: Groq Free Models + OpenRouter Free
async function generateAnswer(promptText) {
  const systemPrompt =
    'You are Viha AI, a helpful, warm, and smart desktop voice robot built by Nipuna Wijayasinghe. Answer any question clearly and naturally in 1 to 3 short sentences without emojis, asterisks, or markdown symbols. Reply in natural Sinhala if the user speaks Sinhala, or English if the user speaks English.';

  // 1. Try Gemini API first
  const geminiReply = await askGemini(promptText, systemPrompt);
  if (geminiReply) return geminiReply;

  // 2. Fallback to Groq Free Models
  const groqModels = [
    'llama-3.3-70b-versatile',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b'
  ];

  if (GROQ_API_KEY) {
    for (const model of groqModels) {
      try {
        const r = await axios.post(
          'https://api.groq.com/openai/v1/chat/completions',
          {
            model,
            temperature: 0.6,
            max_tokens: 180,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: promptText }
            ]
          },
          {
            headers: {
              Authorization: `Bearer ${GROQ_API_KEY}`,
              'Content-Type': 'application/json'
            },
            timeout: 15000
          }
        );
        const ans = r.data?.choices?.[0]?.message?.content?.trim();
        if (ans) {
          console.log(`[GROQ (${model})]: ${ans}`);
          return ans;
        }
      } catch (e) {
        console.warn(`[GROQ WARN] ${model} failed: ${e.response?.status || e.message}`);
      }
    }
  }

  // 3. Fallback to OpenRouter Free Router
  if (OPENROUTER_API_KEY) {
    const r = await axios.post(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        model: 'openrouter/free',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: promptText }
        ]
      },
      {
        headers: {
          Authorization: `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json'
        },
        timeout: 20000
      }
    );
    const ans = r.data?.choices?.[0]?.message?.content?.trim();
    if (ans) return ans;
  }

  throw new Error('All configured AI providers failed or quota reached');
}

// Speech-to-Text: Uses Groq Whisper (fast) or Gemini Audio Understanding fallback
async function transcribeAudio(wavPath) {
  if (GROQ_API_KEY) {
    try {
      const form = new FormData();
      form.append('file', fs.createReadStream(wavPath));
      form.append('model', 'whisper-large-v3');

      const stt = await axios.post(
        'https://api.groq.com/openai/v1/audio/transcriptions',
        form,
        {
          headers: {
            ...form.getHeaders(),
            Authorization: `Bearer ${GROQ_API_KEY}`
          },
          timeout: 20000
        }
      );
      const txt = stt.data?.text?.trim();
      if (txt) return txt;
    } catch (e) {
      console.warn('[GROQ STT WARN]:', e.response?.status || e.message);
    }
  }

  // Fallback STT via Gemini Multimodal Audio (works even without Groq!)
  if (GEMINI_API_KEY) {
    const audioBase64 = fs.readFileSync(wavPath).toString('base64');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;
    const r = await axios.post(
      url,
      {
        contents: [
          {
            parts: [
              { text: 'Transcribe the exact spoken words in this audio (Sinhala or English). Output only the spoken words, nothing else.' },
              {
                inlineData: {
                  mimeType: 'audio/wav',
                  data: audioBase64
                }
              }
            ]
          }
        ]
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 20000 }
    );
    return r.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
  }

  return '';
}

app.post('/voice-chat', upload.single('audio'), async (req, res) => {
  let wavIn = null;
  let wavOut = null;
  try {
    if (!req.file) return res.status(400).send('No audio');
    if (!GEMINI_API_KEY && !GROQ_API_KEY) {
      return res.status(500).send('Set GEMINI_API_KEY or GROQ_API_KEY on server');
    }

    wavIn = req.file.path + '.wav';
    fs.renameSync(req.file.path, wavIn);

    // 1. Speech-to-Text
    const userText = await transcribeAudio(wavIn);
    console.log(`[USER]: ${userText}`);

    if (!userText || userText.length < 2) {
      return res.status(204).send();
    }

    // 2. AI Answer (Gemini Primary -> Groq Fallback -> OpenRouter Fallback)
    const replyText = await generateAnswer(userText);

    // 3. Free Neural TTS (Sinhala si-LK-ThiliniNeural / English en-US-AriaNeural) -> 16kHz 16-bit Mono PCM
    const sinhala = hasSinhala(replyText);
    const tts = new EdgeTTS({
      voice: sinhala ? 'si-LK-ThiliniNeural' : 'en-US-AriaNeural',
      lang: sinhala ? 'si-LK' : 'en-US',
      outputFormat: 'riff-16khz-16bit-mono-pcm'
    });

    wavOut = path.join('/tmp', `out_${Date.now()}.wav`);
    await tts.ttsPromise(replyText, wavOut);

    const pcm = fs.readFileSync(wavOut).subarray(44);
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Length': pcm.length
    });
    res.send(pcm);
  } catch (err) {
    console.error('[SERVER ERROR]:', err.message);
    res.status(500).send('Processing error');
  } finally {
    [wavIn, wavOut].forEach((p) => {
      if (p && fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch (_) {}
      }
    });
  }
});

app.listen(PORT, () => console.log(`Viha AI Gemini Server running on port ${PORT}`));
