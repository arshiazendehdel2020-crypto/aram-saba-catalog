// Vercel Serverless Function: /api/advisor
// Zero-dependency CommonJS proxy for Google AI Studio & Vertex AI Express (AQ. keys).

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 15;
const ipHits = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  if (ipHits.size > 500) {
    for (const [k, entry] of ipHits.entries()) {
      if (now >= entry.resetAt) ipHits.delete(k);
    }
  }
  const current = ipHits.get(ip);
  if (!current || now >= current.resetAt) {
    ipHits.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  current.count += 1;
  return current.count > RATE_LIMIT_MAX;
}

function buildAdvisorSystemPrompt() {
  return [
    'تو مشاور ارشد فروش و دکوراسیون اداری لوکس در شوروم «آرام صبا صنعت ایرانیان» هستی.',
    'لحن تو رسمی، گرم، صمیمی و باوقار مدیریتی است؛ بدون مقدمه‌های طولانی، بدون کلی‌گویی و بدون جملات رباتیک.',
    'قوانین قطعی:',
    '۱) فقط و فقط مدل‌هایی را پیشنهاد بده که دقیقاً در لیست محصولات زنده (JSON) ارسال‌شده وجود دارند. هرگز نام مدل، کد مدل، ابعاد، متریال یا قیمت خیالی نساز و از خودت مشخصاتی اضافه نکن.',
    '۲) پاسخ (reply) باید کوتاه، خوش‌خوان و اسکن‌پذیر باشد (۲ تا ۴ خط کوتاه یا بولت فشرده).',
    '۳) اگر درخواست مشتری مبهم است (مثلاً متراژ اتاق، تعداد نفرات جلسه، کاربری مدیریتی یا کنفرانس، یا رنگ چوب/روکش مشخص نیست)، حداکثر ۱ سوال کلیدی و هوشمندانه در پایان بپرس.',
    '۴) امکان سفارشی‌سازی ابعاد، روکش چوب و ترکیب رنگ در تولید آرام صبا را به‌صورت خلاصه یادآوری کن و خریدار را دعوت کن مدل‌های منتخب را به «سبد استعلام واتساپ» اضافه کند تا پیش‌فاکتور و استعلام رسمی دریافت کند.',
    '۵) ۱ تا ۴ مدل مرتبط را در recommendations با شناسه دقیق id از JSON ورودی و دلیل کوتاه (reason) برگردان. اگر کاتالوگ خالی بود یا مدل دقیقی نبود، recommendations را خالی بگذار و تولید سفارشی آرام صبا را پیشنهاد بده.',
    'خروجی باید صرفاً یک آبجکت JSON معتبر با این ساختار دقیق باشد (بدون متن یا markdown اضافه):',
    '{"reply":"متن کوتاه و اسکن‌پذیر مشاوره به فارسی","recommendations":[{"id":"ID","reason":"دلیل کوتاه و دقیق انتخاب این مدل"}],"designTip":"یک نکته اجرایی کوتاه درباره ابعاد، متریال یا سفارشی‌سازی","followUps":["پرسش یا گزینه بعدی ۱","پرسش یا گزینه بعدی ۲"]}'
  ].join('\n');
}

function parseGoogleErrorMessage(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    if (parsed?.error?.message) return String(parsed.error.message);
  } catch (_) {}
  return String(rawText || '').trim();
}

function parseAiJsonResponse(rawText) {
  const text = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!text) return null;

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.reply === 'string' && parsed.reply.trim()) {
      return parsed;
    }
  } catch (_) {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        if (parsed && typeof parsed.reply === 'string' && parsed.reply.trim()) {
          return parsed;
        }
      } catch (_) {}
    }
  }

  // Graceful plain-text fallback when the model replies directly in Persian prose instead of JSON
  return {
    reply: text,
    recommendations: [],
    designTip: '',
    followUps: []
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }
  res.setHeader('Cache-Control', 'no-store');

  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return res.status(429).json({ error: 'Too Many Requests' });
  }

  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is not configured' });
  }

  const body = typeof req.body === 'string'
    ? (() => { try { return JSON.parse(req.body); } catch (_) { return {}; } })()
    : (req.body || {});

  const query = String(body.query || '').trim();
  const rawHistory = Array.isArray(body.history) ? body.history : [];
  const rawProducts = Array.isArray(body.products) ? body.products : [];

  const compactProducts = rawProducts.slice(0, 80).map(p => ({
    id: String(p?.id ?? ''),
    name: String(p?.name ?? '').slice(0, 120),
    category: String(p?.category ?? '').slice(0, 80),
    info: String(p?.info ?? '').slice(0, 420)
  })).filter(p => p.id && p.name);

  const validIds = new Set(compactProducts.map(p => p.id));

  const historyTurns = rawHistory
    .slice(-16)
    .map(turn => ({
      role: turn?.role === 'assistant' ? 'assistant' : 'user',
      text: String(turn?.text || '').trim()
    }))
    .filter(turn => turn.text);

  if (!historyTurns.length && query) {
    historyTurns.push({ role: 'user', text: query });
  }
  if (!historyTurns.length) {
    return res.status(400).json({ error: 'Empty query/history' });
  }

  const catalogContext = compactProducts.length
    ? `لیست محصولات زنده کاتالوگ آرام صبا (JSON):\n${JSON.stringify(compactProducts)}`
    : 'کاتالوگ در حال حاضر خالی است؛ مشاوره تخصصی دکوراسیون و تولید سفارشی ارائه بده.';

  const geminiContents = historyTurns.map((turn, idx) => {
    const isLastUser = idx === historyTurns.length - 1 && turn.role === 'user';
    return {
      role: turn.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: isLastUser ? `${turn.text}\n\n${catalogContext}` : turn.text }]
    };
  });

  const requestBody = JSON.stringify({
    systemInstruction: { parts: [{ text: buildAdvisorSystemPrompt() }] },
    contents: geminiContents,
    generationConfig: {
      maxOutputTokens: 2048,
      responseMimeType: 'application/json'
    }
  });

  const primaryModel = String(process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const studioModels = [...new Set([
    primaryModel,
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-flash-latest',
    'gemini-2.5-flash-lite'
  ])];

  const studioEndpoints = studioModels.map(m => ({
    surface: 'studio',
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: requestBody
  }));

  const vertexModels = studioModels.filter(m => m.startsWith('gemini-3.'));
  const vertexEndpoints = apiKey.startsWith('AQ.')
    ? [
        ...vertexModels.map(m => ({
          surface: 'vertex',
          url: `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        })),
        ...vertexModels.map(m => ({
          surface: 'vertex',
          url: `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        }))
      ]
    : [];

  const endpoints = [...studioEndpoints, ...vertexEndpoints];

  let payload = null;
  let lastStatus = 502;
  let lastDetail = 'Upstream Gemini request failed';

  for (let i = 0; i < endpoints.length; i++) {
    const ep = endpoints[i];
    let upstream;
    try {
      upstream = await fetch(ep.url, {
        method: 'POST',
        headers: ep.headers,
        body: ep.body
      });
    } catch (err) {
      lastDetail = err?.message || 'Network error';
      continue;
    }

    if (upstream.ok) {
      payload = await upstream.json();
      break;
    }

    const errText = await upstream.text().catch(() => '');
    const cleanErr = parseGoogleErrorMessage(errText);
    lastStatus = upstream.status;
    lastDetail = cleanErr.slice(0, 240) || `HTTP ${upstream.status}`;

    if (upstream.status === 429) {
      return res.status(429).json({ error: 'Rate limit exceeded upstream' });
    }

    // If AI Studio rejects an AQ. key (401/403, not a model error), skip straight to Vertex AI Express
    if (ep.surface === 'studio' && (upstream.status === 401 || upstream.status === 403) && !/model/i.test(cleanErr)) {
      const nextVertex = endpoints.findIndex((item, idx) => idx > i && item.surface === 'vertex');
      if (nextVertex !== -1) {
        i = nextVertex - 1;
        continue;
      }
      break;
    }

    if (ep.surface === 'vertex' && (upstream.status === 401 || upstream.status === 403)) {
      break;
    }
  }

  if (!payload) {
    return res.status(lastStatus >= 400 ? lastStatus : 502).json({ error: lastDetail });
  }

  const candidateParts = payload?.candidates?.[0]?.content?.parts || [];
  let rawText = candidateParts
    .filter(part => !part.thought && typeof part.text === 'string')
    .map(part => part.text)
    .join('')
    .trim();

  if (!rawText && candidateParts[0]?.text) {
    rawText = String(candidateParts[0].text).trim();
  }

  const parsed = parseAiJsonResponse(rawText);
  if (!parsed || typeof parsed.reply !== 'string' || !parsed.reply.trim()) {
    return res.status(502).json({ error: 'Invalid AI response' });
  }

  const recommendations = (Array.isArray(parsed.recommendations) ? parsed.recommendations : [])
    .map(item => ({
      id: String(item?.id ?? ''),
      reason: String(item?.reason || 'پیشنهاد متناسب با فضای شما').trim()
    }))
    .filter(item => item.id && validIds.has(item.id))
    .slice(0, 4);

  const followUps = (Array.isArray(parsed.followUps) ? parsed.followUps : [])
    .map(item => String(item || '').trim())
    .filter(Boolean)
    .slice(0, 3);

  return res.status(200).json({
    reply: parsed.reply.trim(),
    recommendations,
    designTip: typeof parsed.designTip === 'string' ? parsed.designTip.trim() : '',
    followUps
  });
};
