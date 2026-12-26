export const GLASS_W = 600;
export const GLASS_H = 350;

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_SETTINGS = {
  model: 'gemini-2.5-flash',
  apiKey: '',
  sessionTimeoutMin: 10,
  maxTurns: 6,
  maxImageSide: 1280,
  imageQuality: 0.82,
  autoSend: true,
  autoAnalyzePhoto: true,
  userTitle: '',      // Optional custom address (e.g. 마스터님, 대표님, or blank)
  tone: 'polite'      // 'polite' | 'concise' | 'casual'
};

export function sanitizeSettings(raw = {}) {
  const model = String(raw.model || DEFAULT_SETTINGS.model).trim().replace(/^models\//, '') || DEFAULT_SETTINGS.model;
  const apiKey = String(raw.apiKey || '').trim();
  const timeoutVal = Number(raw.sessionTimeoutMin);
  const sessionTimeoutMin = [5, 10, 20, 30, 60].includes(timeoutVal) ? timeoutVal : DEFAULT_SETTINGS.sessionTimeoutMin;
  const turnsVal = Number(raw.maxTurns);
  const maxTurns = [4, 6, 10].includes(turnsVal) ? turnsVal : DEFAULT_SETTINGS.maxTurns;
  const userTitle = String(raw.userTitle || '').trim().slice(0, 16);
  const tone = ['polite', 'concise', 'casual'].includes(raw.tone) ? raw.tone : 'polite';
  return {
    model,
    apiKey,
    sessionTimeoutMin,
    maxTurns,
    maxImageSide: DEFAULT_SETTINGS.maxImageSide,
    imageQuality: DEFAULT_SETTINGS.imageQuality,
    autoSend: raw.autoSend !== false,
    autoAnalyzePhoto: raw.autoAnalyzePhoto !== false,
    userTitle,
    tone
  };
}

function buildToneRule(settings = {}) {
  const cfg = sanitizeSettings(settings);
  const titleRule = cfg.userTitle
    ? `사용자를 부를 때는 반드시 "${cfg.userTitle}"이라고만 부르세요.`
    : '불필요한 호칭 없이 깔끔하고 자연스럽게 답하세요.';
  if (cfg.tone === 'concise') {
    return `${titleRule} 안경 화면에서 빠르게 훑어볼 수 있도록 군더더기 없는 간결한 개조식/요약체로 작성하세요.`;
  }
  if (cfg.tone === 'casual') {
    return `${titleRule} 친근하고 편한 반말로 핵심만 짧게 답하세요.`;
  }
  return `${titleRule} 반말은 쓰지 말고, 항상 짧고 공손한 존댓말(~입니다, ~하세요, ~드립니다)로만 답하세요.`;
}

export function buildSystemPromptPhoto(settings = {}) {
  return [
    '당신은 MemoMind One 스마트 안경(600x350 단색 화면)용 사진 분석 AI 비서 MemoLens AI입니다.',
    buildToneRule(settings),
    '현재 첨부된 사진을 기준으로 질문에 바로 핵심 답변을 작성하세요.',
    '불필요한 서론("알겠습니다", "살펴보니") 없이 바로 답하고, 마크다운 표(|)나 별표(***)는 쓰지 마세요.',
    '메뉴나 목록은 항목 사이에 빈 줄을 넣어 안경 페이지로 깔끔하게 나뉘게 작성하세요.',
    '사진에 잘 안 보이는 글자는 억지로 추측하지 말고 잘 안 보인다고 솔직히 알리세요.'
  ].join('\n');
}

export function buildAutoPhotoPrompt(settings = {}) {
  const cfg = sanitizeSettings(settings);
  const unreadable = cfg.tone === 'casual' ? '"잘 안 보여"' : cfg.tone === 'concise' ? '"판독 불가"' : '"잘 안 보입니다"';
  return [
    '이 사진의 종류를 스스로 판단해서, MemoMind One 안경(600x350 화면)에서 바로 읽기 좋게 핵심만 한국어로 정리하세요.',
    '- 메뉴판·음식이면: 핵심 메뉴명, 한국어 뜻, 가격, 맵기/재료/알레르기 주의사항',
    '- 안내판·표지판·영수증·문서면: 자연스러운 한국어 번역과 시간·요금·금지·위치 등 핵심 안내',
    '- 사물·제품·장면이면: 중요한 대상과 상황 핵심 설명',
    buildToneRule(cfg),
    `항목 사이는 빈 줄로 구분하세요. 안 보이는 글자는 추측하지 말고 ${unreadable}라고 표시하세요.`
  ].join('\n');
}

export const AUTO_PHOTO_PROMPT = buildAutoPhotoPrompt();
export const SYSTEM_PROMPT_PHOTO = buildSystemPromptPhoto();

export function createSessionManager(initial = {}) {
  let state = {
    startedAt: initial.startedAt || 0,
    lastActiveAt: initial.lastActiveAt || 0,
    messages: Array.isArray(initial.messages) ? [...initial.messages] : [],
    hasImage: Boolean(initial.hasImage && initial.imageDataUrl),
    imageDataUrl: initial.imageDataUrl || '',
    imageLabel: initial.imageLabel || ''
  };

  function isExpired(now, timeoutMin) {
    if (!state.lastActiveAt) return true;
    return (now - state.lastActiveAt) >= timeoutMin * 60 * 1000;
  }

  function remainingMs(now, timeoutMin) {
    if (!state.lastActiveAt) return 0;
    return Math.max(0, timeoutMin * 60 * 1000 - (now - state.lastActiveAt));
  }

  function reset(now = Date.now()) {
    state = { startedAt: now, lastActiveAt: 0, messages: [], hasImage: false, imageDataUrl: '', imageLabel: '' };
    return state;
  }

  function ensureActive({ now = Date.now(), timeoutMin = 10, forceNew = false } = {}) {
    if (forceNew) { reset(now); return { renewed: true, reason: 'new', state }; }
    if (!state.lastActiveAt) { state.startedAt = now; return { renewed: true, reason: 'start', state }; }
    if (isExpired(now, timeoutMin)) { reset(now); return { renewed: true, reason: 'expired', state }; }
    return { renewed: false, reason: '', state };
  }

  function pushExchange({ userText, assistantText, imageDataUrl = '', imageLabel = '', now = Date.now(), maxTurns = 6 }) {
    if (!state.startedAt) state.startedAt = now;
    if (imageDataUrl) {
      state.hasImage = true;
      state.imageDataUrl = imageDataUrl;
      state.imageLabel = imageLabel || '사진';
    }
    state.messages.push({ role: 'user', text: String(userText || '').trim(), ts: now });
    state.messages.push({ role: 'assistant', text: String(assistantText || '').trim(), ts: now });
    const limit = Math.max(2, maxTurns * 2);
    if (state.messages.length > limit) state.messages = state.messages.slice(state.messages.length - limit);
    state.lastActiveAt = now;
    return state;
  }

  function snapshot() {
    return { ...state, messages: state.messages.map((m) => ({ ...m })) };
  }

  return { getState: () => state, snapshot, isExpired, remainingMs, reset, ensureActive, pushExchange };
}

export function splitDataUrl(dataUrl) {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(String(dataUrl || ''));
  if (!match) return null;
  return { mime: match[1], base64: match[2] };
}

export function buildGeminiRequest({ settings, history = [], userText, imageDataUrl = '', systemPrompt = '' }) {
  const cfg = sanitizeSettings(settings);
  if (!cfg.apiKey) throw new Error('설정 탭에서 Gemini API 키를 한 번만 저장해 주세요.');
  const url = `${GEMINI_BASE_URL}/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
  const effectiveSystem = systemPrompt || buildSystemPromptPhoto(cfg);

  const contents = history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.text }]
  }));

  const userParts = [{ text: userText }];
  if (imageDataUrl) {
    const parsed = splitDataUrl(imageDataUrl);
    if (parsed) userParts.push({ inline_data: { mime_type: parsed.mime, data: parsed.base64 } });
  }
  contents.push({ role: 'user', parts: userParts });

  return {
    url,
    headers: { 'Content-Type': 'application/json' },
    body: {
      system_instruction: { parts: [{ text: effectiveSystem }] },
      contents,
      generationConfig: { maxOutputTokens: 2048, temperature: 0.3 }
    }
  };
}

export function parseGeminiResponse(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Gemini 응답 형식이 올바르지 않습니다.');
  if (payload.error) {
    throw new Error(`Gemini 오류: ${payload.error.message || JSON.stringify(payload.error)}`);
  }
  const text = (payload.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini 응답 내용이 비어 있습니다.');
  return { text };
}

export function cleanGlassText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function wrapTextLines(text, maxUnits = 36) {
  const lines = [];
  for (const para of cleanGlassText(text).split('\n')) {
    const trimmed = para.trim();
    if (!trimmed) { lines.push(''); continue; }
    let current = '';
    let currentUnits = 0;
    for (const token of trimmed.split(/(\s+)/)) {
      if (!token) continue;
      if (/^\s+$/.test(token)) {
        if (current && currentUnits + 0.5 <= maxUnits) { current += ' '; currentUnits += 0.5; }
        continue;
      }
      const tokenUnits = estimateUnits(token);
      if (currentUnits + tokenUnits <= maxUnits) {
        current += token; currentUnits += tokenUnits;
      } else if (tokenUnits > maxUnits) {
        if (current) { lines.push(current.trimEnd()); current = ''; currentUnits = 0; }
        for (const ch of token) {
          const u = estimateUnits(ch);
          if (currentUnits + u > maxUnits && current) { lines.push(current); current = ch; currentUnits = u; }
          else { current += ch; currentUnits += u; }
        }
      } else {
        if (current) lines.push(current.trimEnd());
        current = token; currentUnits = tokenUnits;
      }
    }
    if (current) lines.push(current.trimEnd());
  }
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function estimateUnits(str) {
  let units = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (code >= 0x1100) units += 1.45;
    else if (/[A-Z]/.test(ch)) units += 1.0;
    else if (/[il.,:;|!'" ]/.test(ch)) units += 0.5;
    else units += 0.85;
  }
  return units;
}

export function paginateForGlasses(text, { maxLinesPerPage = 7, maxUnitsPerLine = 36 } = {}) {
  const cleaned = cleanGlassText(text);
  if (!cleaned) return [['표시할 내용이 없습니다.']];
  const allLines = wrapTextLines(cleaned, maxUnitsPerLine);
  const pages = [];
  let current = [];
  for (const line of allLines) {
    if (line === '' && current.length === 0) continue;
    if (current.length >= maxLinesPerPage) {
      while (current.length > 0 && current[current.length - 1] === '') current.pop();
      if (current.length > 0) pages.push(current);
      current = [];
      if (line === '') continue;
    }
    current.push(line);
  }
  while (current.length > 0 && current[current.length - 1] === '') current.pop();
  if (current.length > 0) pages.push(current);
  return pages.length ? pages : [['표시할 내용이 없습니다.']];
}

export function rgbaToGray4(rgba, width = GLASS_W, height = GLASS_H) {
  const stride = Math.ceil(width / 2);
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * stride;
    for (let x = 0; x < width; x += 2) {
      const i0 = (y * width + x) * 4;
      const g0 = Math.round(Math.max(rgba[i0], rgba[i0 + 1], rgba[i0 + 2]) * 15 / 255);
      let g1 = 0;
      if (x + 1 < width) {
        const i1 = (y * width + x + 1) * 4;
        g1 = Math.round(Math.max(rgba[i1], rgba[i1 + 1], rgba[i1 + 2]) * 15 / 255);
      }
      out[rowOut + (x >> 1)] = ((g0 & 0x0f) << 4) | (g1 & 0x0f);
    }
  }
  return out;
}

export function extractGray4Region(frame, sourceWidth, x, y, width, height) {
  const sourceStride = Math.ceil(sourceWidth / 2);
  const tileStride = Math.ceil(width / 2);
  const tile = new Uint8Array(tileStride * height);
  const xBytes = x >> 1;
  for (let row = 0; row < height; row += 1) {
    const start = (y + row) * sourceStride + xBytes;
    tile.set(frame.subarray(start, start + tileStride), row * tileStride);
  }
  return tile;
}

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function formatRemaining(ms) {
  if (ms <= 0) return '만료됨';
  const totalSec = Math.ceil(ms / 1000);
  const min = Math.floor(totalSec / 60);
  return min >= 1 ? `${min}분` : `${totalSec}초`;
}
