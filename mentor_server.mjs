#!/usr/bin/env node
/**
 * PERSONAL AI PLACEMENT MENTOR + PRACTICE IMPORTER — LOCAL SECURE PROXY
 *
 * Runs locally on http://127.0.0.1:3014
 * - Reads API keys strictly from local .env (never sent to browser, HTML, LocalStorage, or ZIP)
 * - Uses official Google Gemini v1beta REST API with x-goog-api-key header (never in URL strings)
 * - Enforces structured JSON Schema + URL hallucination guard for Practice Library imports
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = __dirname;
const PORT = Number(process.env.AIM_PORT || 3014);

function loadEnv() {
  const envPaths = [
    path.join(ROOT_DIR, '.env'),
    path.join(ROOT_DIR, '.env.local')
  ];
  const env = { ...process.env };
  for (const envPath of envPaths) {
    if (fs.existsSync(envPath)) {
      try {
        const content = fs.readFileSync(envPath, 'utf8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const idx = trimmed.indexOf('=');
          if (idx !== -1) {
            const key = trimmed.slice(0, idx).trim();
            let val = trimmed.slice(idx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1);
            }
            if (!env[key]) env[key] = val;
          }
        }
      } catch (e) {
        console.warn(`[MentorServer] Could not read ${path.basename(envPath)}:`, e.message);
      }
    }
  }
  return env;
}

const ENV = loadEnv();
const GEMINI_FALLBACK_MODELS = [
  ENV.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.8-flash'
].filter((v, i, a) => v && a.indexOf(v) === i);

let cachedGeminiHealth = {
  checkedAt: 0,
  result: null
};

function sanitizeSecretFromText(text) {
  let out = String(text || '');
  if (ENV.GEMINI_API_KEY && out.includes(ENV.GEMINI_API_KEY)) {
    out = out.split(ENV.GEMINI_API_KEY).join('[REDACTED_KEY]');
  }
  if (ENV.OPENAI_API_KEY && out.includes(ENV.OPENAI_API_KEY)) {
    out = out.split(ENV.OPENAI_API_KEY).join('[REDACTED_KEY]');
  }
  return out;
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 1024 * 512) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request payload exceeds maximum limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

async function callGeminiGenerateContent(bodyPayload, timeoutMs = 25000) {
  const apiKey = (ENV.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured in local .env');
    err.code = 'missing_key';
    throw err;
  }

  let lastErr = null;
  for (const model of GEMINI_FALLBACK_MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal
      });

      const rawText = await res.text();
      if (res.ok) {
        const parsed = JSON.parse(rawText);
        return { data: parsed, model };
      }

      let errMsg = `Gemini API HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(rawText);
        if (errJson?.error?.message) errMsg = sanitizeSecretFromText(errJson.error.message);
      } catch (e) {}

      const err = new Error(errMsg);
      err.statusCode = res.status;
      err.model = model;
      lastErr = err;

      // Retry next fallback model only on transient unavailable/rate-limit/model-retired errors
      if ([404, 429, 500, 503].includes(res.status)) {
        continue;
      }
      throw err;
    } catch (e) {
      if (e.name === 'AbortError') {
        lastErr = new Error(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s on ${model}`);
        lastErr.statusCode = 504;
      } else {
        lastErr = e;
      }
      if ([401, 403].includes(e.statusCode)) throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('All configured Gemini models failed');
}

async function verifyGeminiLiveConnectivity(forceRefresh = false) {
  const apiKey = (ENV.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return {
      connected: false,
      configured: false,
      reason: 'missing_key',
      model: ENV.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      message: 'GEMINI_API_KEY is not configured in local .env file.',
      verifiedAt: new Date().toISOString()
    };
  }

  const now = Date.now();
  if (!forceRefresh && cachedGeminiHealth.result && (now - cachedGeminiHealth.checkedAt) < 45000) {
    return cachedGeminiHealth.result;
  }

  const t0 = Date.now();
  try {
    const { data, model } = await callGeminiGenerateContent({
      contents: [{ role: 'user', parts: [{ text: 'Respond with OK' }] }],
      generationConfig: { maxOutputTokens: 8, temperature: 0 }
    }, 15000);
    const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const okResult = {
      connected: true,
      configured: true,
      provider: 'gemini',
      model,
      latencyMs: Date.now() - t0,
      message: `Connected & verified via ${model} (${Date.now() - t0} ms)`,
      verifiedAt: new Date().toISOString(),
      sampleOk: reply.trim().length > 0
    };
    cachedGeminiHealth = { checkedAt: now, result: okResult };
    return okResult;
  } catch (e) {
    const failResult = {
      connected: false,
      configured: true,
      provider: 'gemini',
      reason: 'api_error',
      statusCode: e.statusCode || 500,
      model: e.model || ENV.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      message: sanitizeSecretFromText(e.message || 'Failed to verify Gemini API connection'),
      verifiedAt: new Date().toISOString()
    };
    cachedGeminiHealth = { checkedAt: 0, result: failResult };
    return failResult;
  }
}

const PRACTICE_IMPORT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    collectionTitle: { type: 'STRING' },
    suggestedDefaultTopic: { type: 'STRING' },
    groups: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          whatYouLearn: { type: 'STRING' },
          questions: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                title: { type: 'STRING' },
                platform: { type: 'STRING' },
                problemNumber: { type: 'STRING' },
                difficulty: { type: 'STRING' },
                suggestedTopic: { type: 'STRING' },
                suggestedSubsection: { type: 'STRING' },
                patternTags: { type: 'ARRAY', items: { type: 'STRING' } },
                problemUrl: { type: 'STRING' },
                youtubeUrl: { type: 'STRING' },
                extraUrls: { type: 'ARRAY', items: { type: 'STRING' } },
                individualNote: { type: 'STRING' },
                checklistStatus: { type: 'STRING' }
              },
              required: ['title', 'difficulty', 'patternTags']
            }
          }
        },
        required: ['title', 'questions']
      }
    },
    checklistItems: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          checked: { type: 'BOOLEAN' },
          count: { type: 'INTEGER' }
        },
        required: ['name', 'checked']
      }
    }
  },
  required: ['collectionTitle', 'groups']
};

function sanitizeAndVerifyGeminiImportResult(rawParsed, sourceRawText) {
  if (!rawParsed || typeof rawParsed !== 'object' || !Array.isArray(rawParsed.groups)) {
    throw new Error('Gemini response did not match expected groups schema');
  }
  const sourceLower = String(sourceRawText || '').toLowerCase();
  const verifyUrlInSource = (rawUrl) => {
    const u = String(rawUrl || '').trim();
    if (!u || (!u.startsWith('http://') && !u.startsWith('https://'))) return '';
    // Only keep URLs literally present in pasted text — NEVER allow fabricated/guessed URLs!
    if (sourceLower.includes(u.toLowerCase())) return u;
    const noTrail = u.replace(/\/+$/, '').toLowerCase();
    if (sourceLower.includes(noTrail)) return u;
    return '';
  };

  const allowedDiffs = new Set(['Easy', 'Medium', 'Hard', 'Unspecified']);
  const groups = [];
  for (const g of rawParsed.groups) {
    if (!g || !Array.isArray(g.questions) || g.questions.length === 0) continue;
    const cleanQuestions = [];
    for (const q of g.questions) {
      if (!q || !String(q.title || '').trim()) continue;
      const diffNorm = String(q.difficulty || 'Unspecified').trim();
      const capDiff = diffNorm.charAt(0).toUpperCase() + diffNorm.slice(1).toLowerCase();
      cleanQuestions.push({
        title: String(q.title).trim(),
        platform: String(q.platform || '').trim(),
        problemNumber: String(q.problemNumber || '').replace(/^#/, '').trim(),
        difficulty: allowedDiffs.has(capDiff) ? capDiff : 'Unspecified',
        suggestedTopic: String(q.suggestedTopic || '').trim(),
        suggestedSubsection: String(q.suggestedSubsection || '').trim(),
        patternTags: Array.isArray(q.patternTags) ? q.patternTags.map(t => String(t).trim()).filter(Boolean) : [],
        problemUrl: verifyUrlInSource(q.problemUrl),
        youtubeUrl: verifyUrlInSource(q.youtubeUrl),
        extraUrls: Array.isArray(q.extraUrls) ? q.extraUrls.map(verifyUrlInSource).filter(Boolean) : [],
        individualNote: String(q.individualNote || '').trim(),
        checklistStatus: ['solved', 'in_progress', 'needs_revision'].includes(String(q.checklistStatus || '').toLowerCase())
          ? String(q.checklistStatus).toLowerCase()
          : 'not_started'
      });
    }
    if (cleanQuestions.length > 0) {
      groups.push({
        title: String(g.title || `Group ${groups.length + 1}`).trim(),
        whatYouLearn: String(g.whatYouLearn || '').trim(),
        questions: cleanQuestions
      });
    }
  }

  if (groups.length === 0) {
    throw new Error('Gemini extracted 0 valid question groups from pasted text');
  }

  return {
    collectionTitle: String(rawParsed.collectionTitle || 'Imported Practice Collection').trim(),
    suggestedDefaultTopic: String(rawParsed.suggestedDefaultTopic || '').trim(),
    groups,
    checklistItems: Array.isArray(rawParsed.checklistItems) ? rawParsed.checklistItems : []
  };
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/api/gemini/health' && req.method === 'GET') {
    const force = url.searchParams.get('force') === '1';
    const health = await verifyGeminiLiveConnectivity(force);
    sendJson(res, 200, health);
    return;
  }

  if (url.pathname === '/api/status' && req.method === 'GET') {
    const force = url.searchParams.get('force') === '1';
    const geminiHealth = await verifyGeminiLiveConnectivity(force);
    sendJson(res, 200, {
      online: true,
      port: PORT,
      configured: geminiHealth.connected,
      geminiConnected: geminiHealth.connected,
      model: geminiHealth.model,
      message: geminiHealth.message,
      realProviders: geminiHealth.connected ? ['gemini'] : [],
      timestamp: new Date().toISOString()
    });
    return;
  }

  if (url.pathname === '/api/practice-import/parse' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const rawText = String(body.rawText || '').trim();
      if (!rawText) {
        sendJson(res, 400, { ok: false, error: 'empty_input', message: 'Pasted text is empty.' });
        return;
      }
      const existingCatalogPatterns = Array.isArray(body.existingCatalogPatterns) ? body.existingCatalogPatterns.slice(0, 120) : [];
      const existingTopics = Array.isArray(body.existingTopics) ? body.existingTopics.slice(0, 50) : [];
      const defaultTopicTitle = String(body.defaultTopicTitle || '').trim();

      const prompt = [
        'You are a structured DSA curriculum extraction engine.',
        'Extract the pasted ChatGPT DSA question sheet strictly according to the JSON schema.',
        'RULES:',
        '1. Extract EVERY pattern group and EVERY question row without omitting any question.',
        '2. Separate clean question title from platform ("LeetCode", "GeeksforGeeks", "CodeStudio", etc.) and numeric problemNumber (e.g. "242", "443").',
        '3. Normalize difficulty strictly to one of: Easy, Medium, Hard, Unspecified.',
        '4. Match patternTags to the user existing catalog patterns whenever a clear match exists; propose a concise pattern name only if none fits.',
        '5. Put group-level "What you learn: ..." explanations ONLY inside group.whatYouLearn. Do NOT copy group explanations into individualNote. Populate individualNote ONLY if the question itself has explicit per-question notes.',
        '6. Extract ONLY exact URLs that literally appear in the pasted text into problemUrl, youtubeUrl, or extraUrls. Leave missing URLs as "" — NEVER invent, guess, or construct URLs.',
        '7. Do NOT turn trailing "Pattern Coverage Checklist" or summary sections into question groups; place checklist entries in checklistItems.',
        `User Existing Pattern Catalog: ${JSON.stringify(existingCatalogPatterns)}`,
        `User Existing Topics: ${JSON.stringify(existingTopics.map(t => t.title || t))}`,
        `Default Fallback Topic Hint: ${JSON.stringify(defaultTopicTitle)}`,
        '',
        'PASTED_CONTENT:',
        rawText
      ].join('\n');

      const t0 = Date.now();
      const { data, model } = await callGeminiGenerateContent({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: PRACTICE_IMPORT_RESPONSE_SCHEMA,
          temperature: 0.1
        }
      }, 35000);

      const textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (!textOut) {
        throw new Error('Gemini returned empty structured output');
      }
      const rawParsed = JSON.parse(textOut);
      const verified = sanitizeAndVerifyGeminiImportResult(rawParsed, rawText);

      sendJson(res, 200, {
        ok: true,
        provider: 'gemini',
        model,
        latencyMs: Date.now() - t0,
        extracted: verified
      });
    } catch (e) {
      sendJson(res, e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 502, {
        ok: false,
        provider: 'gemini',
        error: e.code || 'gemini_parse_failed',
        message: sanitizeSecretFromText(e.message || 'Failed to parse via Gemini API')
      });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not_found', message: 'Endpoint not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[MentorServer] Secure Gemini Proxy listening on http://127.0.0.1:${PORT} (API key configured: ${Boolean(ENV.GEMINI_API_KEY)})`);
});
