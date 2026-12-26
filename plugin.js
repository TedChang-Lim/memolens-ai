import { createGMPlugin } from './vendor/gm-plugin-web-sdk.esm.js';
import { compressLz4 } from './lz4.js';
import {
  GLASS_W,
  GLASS_H,
  DEFAULT_SETTINGS,
  buildAutoPhotoPrompt,
  sanitizeSettings,
  createSessionManager,
  buildGeminiRequest,
  parseGeminiResponse,
  paginateForGlasses,
  rgbaToGray4,
  extractGray4Region,
  bytesToBase64,
  formatRemaining
} from './core.js';

const STORAGE_SETTINGS_KEY = 'memolens:photo-only:settings';
const STORAGE_LEGACY_V2_KEY = 'memolens:settings:v2';
const STORAGE_SESSION_KEY = 'memolens:photo-only:session';
const STORAGE_LAST_CARD_KEY = 'memolens:photo-only:card';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const canvas = $('#glassesCanvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

// Pure-black optical waveguide monochrome emerald palette
const COL_BG = '#000000';
const COL_BRIGHT = '#a8ffcb';
const COL_MAIN = '#56f097';
const COL_SOFT = '#2db86a';
const COL_LINE = '#19693b';
const COL_DIM = '#114a29';

let gm = null;
let bridgeReady = false;
let deviceConnected = false;
let pageCreated = false;
let lz4Available = true;
let atomicFrameAvailable = false;
let nextFrameId = 1;
let presenting = false;
let pendingPresent = false;
let busy = false;
let settings = sanitizeSettings(DEFAULT_SETTINGS);
let sessionMgr = createSessionManager();
let pendingPhoto = null;
let cachedThumbImg = null;
let cachedThumbSrc = '';

let currentCard = {
  kind: 'home',
  mode: 'MemoLens',
  question: '',
  statusText: '',
  metaText: '',
  pages: [['']],
  pageIndex: 0,
  showThumb: false,
  thumbLayout: 'landscape-compact',
  photoAspect: 1
};

// -------------------- Storage helpers --------------------

async function storageGet(key, fallback = null) {
  try {
    if (bridgeReady && gm) {
      const res = await gm.storage.get(key);
      return res?.value ?? fallback;
    }
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch { return fallback; }
}

async function storageSet(key, value) {
  try {
    if (bridgeReady && gm) await gm.storage.set(key, value);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch { /* ignore */ }
}

// -------------------- UI helpers --------------------

function nowHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function setStatus(message, kind = '') {
  const line = $('#statusLine');
  line.textContent = message;
  line.classList.toggle('error', kind === 'error');
  line.classList.toggle('ok', kind === 'ok');
}

function setDeviceStatus(connected, label) {
  deviceConnected = connected;
  $('#devicePill').classList.toggle('ready', connected);
  $('#deviceLabel').textContent = label;
}

function switchTab(tabName) {
  $$('.tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $$('.panel').forEach((panel) => {
    const active = panel.id === `panel-${tabName}`;
    panel.classList.toggle('active', active);
    panel.hidden = !active;
  });
}

function ensureThumbLoaded(dataUrl) {
  if (!dataUrl) { cachedThumbImg = null; cachedThumbSrc = ''; return; }
  if (dataUrl === cachedThumbSrc && cachedThumbImg) return;
  cachedThumbSrc = dataUrl;
  const img = new Image();
  img.onload = () => {
    if (cachedThumbSrc === dataUrl) {
      cachedThumbImg = img;
      renderGlassesCanvas();
      if (currentCard.showThumb) void presentToGlasses();
    }
  };
  img.src = dataUrl;
}

function updateSessionBadges() {
  const st = sessionMgr.getState();
  const rem = sessionMgr.remainingMs(Date.now(), settings.sessionTimeoutMin);
  const active = rem > 0 && st.hasImage && Boolean(st.imageDataUrl);
  const badge = $('#sessionBadge');
  badge.classList.toggle('active', active);
  if (active) {
    badge.textContent = `사진 기억 · ${formatRemaining(rem)}`;
    $('#followupForm').hidden = false;
    $('#followupMeta').textContent = `${formatRemaining(rem)} 남음 · 같은 사진에 추가 질문 가능`;
  } else {
    badge.textContent = settings.apiKey ? '대기' : '키 필요';
    $('#followupForm').hidden = true;
  }
  $('#modelBadge').textContent = settings.model;
}

function updateCardControls() {
  const total = Math.max(1, currentCard.pages.length);
  $('#pageIndicator').textContent = `${currentCard.pageIndex + 1} / ${total}`;
  $('#prevPageBtn').disabled = currentCard.kind === 'home' || total <= 1 || currentCard.pageIndex <= 0;
  $('#nextPageBtn').disabled = currentCard.kind === 'home' || total <= 1 || currentCard.pageIndex >= total - 1;
}

// -------------------- Optical HUD Renderer (600x350 GRAY_4) --------------------

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawKeyHint(x, keyLabel, descLabel, align = 'left') {
  if (!keyLabel && !descLabel) return;
  ctx.font = 'bold 16px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  const kw = keyLabel ? ctx.measureText(keyLabel).width : 0;
  ctx.font = '16px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  const dw = descLabel ? ctx.measureText(descLabel).width : 0;
  const gap = keyLabel && descLabel ? 6 : 0;
  const totalW = kw + gap + dw;
  const startX = align === 'right' ? x - totalW : align === 'center' ? x - totalW / 2 : x;

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  if (keyLabel) {
    ctx.font = 'bold 16px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
    ctx.fillStyle = COL_BRIGHT;
    ctx.fillText(keyLabel, startX, GLASS_H - 22);
  }
  if (descLabel) {
    ctx.font = '16px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
    ctx.fillStyle = COL_SOFT;
    ctx.fillText(descLabel, startX + kw + gap, GLASS_H - 22);
  }
}

function drawHeader({ leftLabel, rightLabel, dotFilled = true }) {
  const M = 28;
  ctx.beginPath();
  ctx.arc(M + 6, 26, 5, 0, Math.PI * 2);
  if (dotFilled) { ctx.fillStyle = COL_BRIGHT; ctx.fill(); }
  else { ctx.strokeStyle = COL_SOFT; ctx.lineWidth = 2; ctx.stroke(); }

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = 'bold 19px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  ctx.fillStyle = COL_MAIN;
  ctx.fillText(leftLabel, M + 20, 26);

  ctx.textAlign = 'right';
  ctx.font = 'bold 18px "Apple SD Gothic Neo", "Noto Sans KR", ui-monospace, monospace';
  ctx.fillStyle = COL_SOFT;
  ctx.fillText(rightLabel, GLASS_W - M, 26);

  ctx.fillStyle = COL_LINE;
  ctx.fillRect(M, 48, GLASS_W - M * 2, 1);
}

function drawFooter(hints) {
  const M = 28;
  ctx.fillStyle = COL_LINE;
  ctx.fillRect(M, GLASS_H - 44, GLASS_W - M * 2, 1);
  if (hints[0]) drawKeyHint(M, hints[0][0], hints[0][1], 'left');
  if (hints[1]) drawKeyHint(GLASS_W / 2, hints[1][0], hints[1][1], 'center');
  if (hints[2]) drawKeyHint(GLASS_W - M, hints[2][0], hints[2][1], 'right');
}

function drawPageDots(cx, y, total, index) {
  if (total <= 1) return;
  const maxDots = Math.min(total, 7);
  const gap = 14;
  const startX = cx - ((maxDots - 1) * gap) / 2;
  for (let i = 0; i < maxDots; i += 1) {
    const active = i === Math.min(index, maxDots - 1);
    ctx.beginPath();
    ctx.arc(startX + i * gap, y, active ? 4 : 3, 0, Math.PI * 2);
    if (active) { ctx.fillStyle = COL_BRIGHT; ctx.fill(); }
    else { ctx.strokeStyle = COL_DIM; ctx.lineWidth = 1.5; ctx.stroke(); }
  }
}

function drawHomeScreen() {
  drawHeader({ leftLabel: 'MemoLens AI', rightLabel: nowHHMM(), dotFilled: deviceConnected });

  const cx = GLASS_W / 2;
  const boxW = 360;
  const boxH = 158;
  const boxX = (GLASS_W - boxW) / 2;
  const boxY = 84;
  roundRect(boxX, boxY, boxW, boxH, 18);
  ctx.strokeStyle = COL_BRIGHT;
  ctx.lineWidth = 3;
  ctx.stroke();

  // Camera viewfinder glyph
  ctx.strokeStyle = COL_BRIGHT;
  ctx.lineWidth = 3;
  roundRect(cx - 32, boxY + 24, 64, 46, 9);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, boxY + 47, 12, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = COL_BRIGHT;
  ctx.fillRect(cx + 15, boxY + 32, 7, 5);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.font = 'bold 28px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  ctx.fillStyle = COL_BRIGHT;
  ctx.fillText(settings.apiKey ? '사진 자동 분석 대기' : 'Gemini 키 입력 필요', cx, boxY + 84);

  ctx.font = '18px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  ctx.fillStyle = COL_SOFT;
  ctx.fillText(
    settings.apiKey ? '폰에서 사진만 고르면 바로 해석해 드립니다' : '폰 설정 탭에서 키를 한 번만 저장해 주세요',
    cx,
    boxY + 122
  );

  ctx.font = '16px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  ctx.fillStyle = COL_SOFT;
  ctx.fillText(`${settings.model}  ·  사진 기억 ${settings.sessionTimeoutMin}분  ·  맥북 불필요`, cx, 266);

  drawFooter([['한 번', '다음'], ['두 번', '이전'], ['길게', '초기화']]);
}

function drawLoadingScreen() {
  drawHeader({ leftLabel: '사진 분석', rightLabel: nowHHMM(), dotFilled: false });
  const cx = GLASS_W / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  if (currentCard.question) {
    ctx.font = '19px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
    ctx.fillStyle = COL_SOFT;
    ctx.fillText(`Q. ${currentCard.question.slice(0, 26)}`, cx, 94);
  }
  ctx.font = 'bold 30px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  ctx.fillStyle = COL_BRIGHT;
  ctx.fillText(currentCard.statusText || '사진을 읽고 있습니다…', cx, 146);

  const bw = 240;
  const bx = cx - bw / 2;
  ctx.fillStyle = COL_DIM;
  ctx.fillRect(bx, 206, bw, 6);
  ctx.fillStyle = COL_BRIGHT;
  ctx.fillRect(bx, 206, bw * 0.62, 6);

  ctx.font = '18px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
  ctx.fillStyle = COL_SOFT;
  ctx.fillText(settings.model, cx, 228);

  drawFooter([['', ''], ['잠시만 기다려 주세요', ''], ['', '']]);
}

function wrapParagraphByWidth(paragraph, maxWidth, font) {
  ctx.font = font;
  const trimmed = paragraph.trim();
  if (!trimmed) return [''];
  const lines = [];
  let current = '';
  const tokens = trimmed.split(/(\s+)/);
  for (const token of tokens) {
    if (!token) continue;
    if (/^\s+$/.test(token)) {
      if (current && ctx.measureText(current + ' ').width <= maxWidth) current += ' ';
      continue;
    }
    if (ctx.measureText(current + token).width <= maxWidth) {
      current += token;
    } else if (ctx.measureText(token).width > maxWidth) {
      if (current) { lines.push(current.trimEnd()); current = ''; }
      for (const ch of token) {
        if (ctx.measureText(current + ch).width > maxWidth && current) {
          lines.push(current);
          current = ch;
        } else {
          current += ch;
        }
      }
    } else {
      if (current) lines.push(current.trimEnd());
      current = token;
    }
  }
  if (current) lines.push(current.trimEnd());
  return lines;
}

function getThumbMetrics(thumbLayout) {
  if (thumbLayout === 'portrait') {
    return { w: 124, h: 176, gap: 20, sideOnly: true, label: '기억 중인 사진' };
  }
  if (thumbLayout === 'landscape-large') {
    return { w: 148, h: 100, gap: 18, sideOnly: false, label: '' };
  }
  return { w: 96, h: 68, gap: 16, sideOnly: false, label: '' };
}

function paginateMeasured(text, { hasThumb = false, hasQuestion = false, thumbLayout = 'landscape-compact' } = {}) {
  const M = 24;
  const fullW = GLASS_W - M * 2;
  const tm = hasThumb ? getThumbMetrics(thumbLayout) : null;
  const sideW = hasThumb ? (fullW - tm.w - tm.gap) : fullW;
  const bodyFont = '600 22px "Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", sans-serif';
  const lineStep = 31;
  const topY = 60;
  const bodyStartY = hasQuestion ? topY + 26 : topY;
  const maxLines = tm?.sideOnly ? (hasQuestion ? 6 : 7) : 7;

  const cleaned = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return [['표시할 내용이 없습니다.']];

  const paragraphs = cleaned.split('\n');
  const sideLimit = !hasThumb
    ? 0
    : tm.sideOnly
      ? maxLines
      : Math.max(1, Math.ceil((topY + tm.h + 6 - bodyStartY) / lineStep));

  const pages = [];
  let page = [];
  const lineMaxWidth = (lineIndex) => (lineIndex < sideLimit ? sideW : fullW);

  ctx.font = bodyFont;
  let pi = 0;
  while (pi < paragraphs.length) {
    const raw = paragraphs[pi].trim();
    pi += 1;
    if (!raw) {
      if (page.length === 0) continue;
      if (page.length >= maxLines - 1) { pages.push(page); page = []; continue; }
      page.push('');
      continue;
    }
    let remaining = raw;
    while (remaining.length > 0) {
      const mw = lineMaxWidth(page.length);
      const wrapped = wrapParagraphByWidth(remaining, mw, bodyFont);
      const take = wrapped[0];
      page.push(take);
      const idx = remaining.indexOf(take);
      remaining = idx === 0 ? remaining.slice(take.length).trimStart() : wrapped.slice(1).join(' ').trimStart();
      if (page.length >= maxLines) {
        while (page.length > 0 && page[page.length - 1] === '') page.pop();
        if (page.length > 0) pages.push(page);
        page = [];
      }
    }
  }
  while (page.length > 0 && page[page.length - 1] === '') page.pop();
  if (page.length > 0) pages.push(page);
  return pages.length ? pages : [['표시할 내용이 없습니다.']];
}

function chooseAutoLayout(text, { hasThumb = false, hasQuestion = false, photoAspect = 1 } = {}) {
  if (!hasThumb) {
    return { thumbLayout: 'landscape-compact', pages: paginateMeasured(text, { hasThumb: false, hasQuestion }) };
  }
  if (photoAspect < 0.9) {
    return { thumbLayout: 'portrait', pages: paginateMeasured(text, { hasThumb: true, hasQuestion, thumbLayout: 'portrait' }) };
  }
  const largePages = paginateMeasured(text, { hasThumb: true, hasQuestion, thumbLayout: 'landscape-large' });
  if (largePages.length <= 3) return { thumbLayout: 'landscape-large', pages: largePages };
  return { thumbLayout: 'landscape-compact', pages: paginateMeasured(text, { hasThumb: true, hasQuestion, thumbLayout: 'landscape-compact' }) };
}

function drawAnswerScreen() {
  const M = 24;
  const pages = currentCard.pages.length ? currentCard.pages : [['표시할 내용이 없습니다.']];
  const idx = Math.max(0, Math.min(currentCard.pageIndex, pages.length - 1));
  currentCard.pageIndex = idx;
  const lines = pages[idx];

  const rem = sessionMgr.remainingMs(Date.now(), settings.sessionTimeoutMin);
  const rightParts = [];
  if (rem > 0) rightParts.push(formatRemaining(rem));
  rightParts.push(`${idx + 1}/${pages.length}`);
  drawHeader({ leftLabel: currentCard.mode || '사진 분석', rightLabel: rightParts.join(' · '), dotFilled: true });

  const hasThumb = Boolean(currentCard.showThumb && cachedThumbImg);
  const hasQuestion = Boolean(currentCard.question);
  const tm = hasThumb ? getThumbMetrics(currentCard.thumbLayout || 'landscape-compact') : null;
  const sideX = hasThumb ? M + tm.w + tm.gap : M;
  const sideMaxW = GLASS_W - M - sideX;
  const fullMaxW = GLASS_W - M * 2;
  const topY = 60;

  if (hasThumb) {
    roundRect(M, topY, tm.w, tm.h, 10);
    ctx.save();
    ctx.clip();
    const img = cachedThumbImg;
    const scale = Math.max(tm.w / img.width, tm.h / img.height);
    ctx.drawImage(img, M + (tm.w - img.width * scale) / 2, topY + (tm.h - img.height * scale) / 2, img.width * scale, img.height * scale);
    ctx.restore();
    roundRect(M, topY, tm.w, tm.h, 10);
    ctx.strokeStyle = COL_MAIN;
    ctx.lineWidth = 2;
    ctx.stroke();

    if (tm.label) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.font = '14px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
      ctx.fillStyle = COL_SOFT;
      ctx.fillText(tm.label, M + tm.w / 2, topY + tm.h + 10);
    }
  }

  let bodyStartY = topY;
  if (hasQuestion) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = 'bold 17px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
    ctx.fillStyle = COL_SOFT;
    ctx.fillText(`Q. ${currentCard.question}`, sideX, topY, sideMaxW);
    bodyStartY = topY + 26;
  }

  const fontSize = 22;
  const lineStep = 31;
  const sideLineLimit = !hasThumb
    ? 0
    : tm.sideOnly
      ? lines.length
      : Math.max(1, Math.ceil((topY + tm.h + 6 - bodyStartY) / lineStep));

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `600 ${fontSize}px "Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", sans-serif`;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const isSide = i < sideLineLimit;
    const lx = isSide ? sideX : M;
    const mw = isSide ? sideMaxW : fullMaxW;
    const belowThumbY = hasThumb && !tm.sideOnly ? (topY + tm.h + 14) : bodyStartY;
    const ly = isSide ? (bodyStartY + i * lineStep) : (belowThumbY + (i - sideLineLimit) * lineStep);
    const isLead = /^(\d+[.)]|•|-|\[)/.test(line);
    ctx.fillStyle = isLead ? COL_BRIGHT : (i === 0 && !hasQuestion ? COL_BRIGHT : COL_MAIN);
    ctx.fillText(line, lx, ly, mw);
  }

  if (pages.length > 1) drawPageDots(GLASS_W / 2, GLASS_H - 60, pages.length, idx);
  if (currentCard.statusText) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '14px "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
    ctx.fillStyle = COL_SOFT;
    ctx.fillText(currentCard.statusText, M, GLASS_H - 60);
  }

  drawFooter([
    pages.length > 1 ? ['한 번', idx < pages.length - 1 ? '다음' : '처음'] : ['한 번', '대기'],
    ['두 번', pages.length > 1 && idx > 0 ? '이전' : '초기화'],
    ['길게', '처음']
  ]);
}

function renderGlassesCanvas() {
  ctx.fillStyle = COL_BG;
  ctx.fillRect(0, 0, GLASS_W, GLASS_H);
  if (currentCard.kind === 'home') drawHomeScreen();
  else if (currentCard.kind === 'loading') drawLoadingScreen();
  else drawAnswerScreen();
  updateCardControls();
}

function showCard(patch, { autoSend = settings.autoSend } = {}) {
  const isText = Boolean(patch.text);
  const hasThumb = Boolean(patch.showThumb && sessionMgr.getState().hasImage && sessionMgr.getState().imageDataUrl);
  const aspect = patch.photoAspect || (pendingPhoto && pendingPhoto.height ? pendingPhoto.width / pendingPhoto.height : (cachedThumbImg && cachedThumbImg.height ? cachedThumbImg.width / cachedThumbImg.height : 1));
  const auto = isText
    ? chooseAutoLayout(patch.text, { hasThumb, hasQuestion: Boolean(patch.question), photoAspect: aspect })
    : { thumbLayout: 'landscape-compact', pages: patch.pages || [['']] };
  currentCard = {
    kind: patch.kind || 'answer',
    mode: patch.mode || '사진 분석',
    question: patch.question || '',
    statusText: patch.statusText || '',
    metaText: patch.metaText || '',
    pages: auto.pages,
    pageIndex: 0,
    showThumb: hasThumb,
    thumbLayout: auto.thumbLayout,
    photoAspect: aspect
  };
  if (hasThumb) ensureThumbLoaded(sessionMgr.getState().imageDataUrl);
  renderGlassesCanvas();
  void storageSet(STORAGE_LAST_CARD_KEY, { ...currentCard, kind: currentCard.kind === 'loading' ? 'home' : currentCard.kind });
  if (autoSend) void presentToGlasses();
}

function stepPage(delta) {
  const total = currentCard.pages.length;
  if (currentCard.kind === 'home' || total <= 1) return;
  const next = Math.max(0, Math.min(currentCard.pageIndex + delta, total - 1));
  if (next === currentCard.pageIndex) return;
  currentCard.pageIndex = next;
  renderGlassesCanvas();
  void presentToGlasses();
}

// -------------------- Display transport (LZ4 tiled) --------------------

async function presentRawFallback(frame, geometry) {
  const maxH = 175;
  for (let ry = 0; ry < geometry.height; ry += maxH) {
    const h = Math.min(maxH, geometry.height - ry);
    const tile = extractGray4Region(frame, geometry.width, 0, ry, geometry.width, h);
    await gm.display.updateImage({
      x: geometry.x, y: geometry.y + ry, width: geometry.width, height: h,
      stride: Math.ceil(geometry.width / 2), dataBase64: bytesToBase64(tile)
    });
  }
}

async function presentToGlasses() {
  if (!bridgeReady || !gm || !deviceConnected) return;
  if (presenting) { pendingPresent = true; return; }
  presenting = true;
  try {
    if (!pageCreated) { await gm.display.createPage(); pageCreated = true; }
    const imageData = ctx.getImageData(0, 0, GLASS_W, GLASS_H);
    const frame = rgbaToGray4(imageData.data, GLASS_W, GLASS_H);
    const tiles = [
      { x: 0, y: 0, width: GLASS_W, height: 175 },
      { x: 0, y: 175, width: GLASS_W, height: 175 }
    ].map((geom) => {
      const raw = extractGray4Region(frame, GLASS_W, geom.x, geom.y, geom.width, geom.height);
      return { geom, raw, compressed: compressLz4(raw) };
    });

    if (atomicFrameAvailable && lz4Available) {
      const frameId = nextFrameId;
      nextFrameId = nextFrameId >= 0xffffffff ? 1 : nextFrameId + 1;
      try {
        await gm.display.beginFrame({ frameId, tileCount: tiles.length });
        for (let i = 0; i < tiles.length; i += 1) {
          const t = tiles[i];
          await gm.display.updateFrameImageLz4({
            frameId, tileIndex: i, ...t.geom,
            stride: Math.ceil(t.geom.width / 2), decodedSize: t.raw.length,
            dataBase64: bytesToBase64(t.compressed)
          });
        }
        return;
      } catch (error) {
        if (!['METHOD_NOT_FOUND', 'CAPABILITY_UNAVAILABLE'].includes(error?.code)) throw error;
        atomicFrameAvailable = false;
      }
    }
    if (lz4Available) {
      try {
        for (const t of tiles) {
          await gm.display.updateImageLz4({
            ...t.geom, stride: Math.ceil(t.geom.width / 2),
            decodedSize: t.raw.length, dataBase64: bytesToBase64(t.compressed)
          });
        }
        return;
      } catch (error) {
        if (!['METHOD_NOT_FOUND', 'CAPABILITY_UNAVAILABLE', 'TIMEOUT'].includes(error?.code)) throw error;
        lz4Available = false;
      }
    }
    await presentRawFallback(frame, { x: 0, y: 0, width: GLASS_W, height: GLASS_H });
  } catch (error) {
    setStatus(`안경 전송 오류: ${error?.message || error?.code || '알 수 없음'}`, 'error');
  } finally {
    presenting = false;
    if (pendingPresent) { pendingPresent = false; void presentToGlasses(); }
  }
}

// -------------------- Photo loading & Gemini analysis --------------------

async function readPickedFileBytes(fileId) {
  const retries = [100, 300];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const opened = await gm.files.openRead(fileId);
      const reader = opened.stream.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          chunks.push(value); total += value.length;
        }
      } finally { reader.releaseLock(); }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) { merged.set(c, offset); offset += c.length; }
      return merged;
    } catch (error) {
      if (error?.code !== 'INTERNAL_ERROR' ||
          !/Host file stream failed: HTTP 404\b/u.test(error?.message || '') ||
          attempt >= retries.length) throw error;
      await new Promise((r) => setTimeout(r, retries[attempt]));
    }
  }
}

function detectMime(bytes) {
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 2 && bytes[0] === 66 && bytes[1] === 77) return 'image/bmp';
  if (bytes.length >= 12 && [82, 73, 70, 70].every((b, i) => bytes[i] === b) &&
      [87, 69, 66, 80].every((b, i) => bytes[i + 8] === b)) return 'image/webp';
  return 'image/jpeg';
}

async function compressImageBlob(blob, label = '사진') {
  let source = null;
  let natW = 0;
  let natH = 0;
  try {
    source = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    natW = source.width; natH = source.height;
  } catch {
    const objUrl = URL.createObjectURL(blob);
    try {
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('이미지를 불러오지 못했습니다.'));
        img.src = objUrl;
      });
      natW = source.naturalWidth; natH = source.naturalHeight;
    } finally { URL.revokeObjectURL(objUrl); }
  }
  const maxSide = settings.maxImageSide || 1280;
  const scale = Math.min(1, maxSide / Math.max(natW, natH));
  const targetW = Math.max(1, Math.round(natW * scale));
  const targetH = Math.max(1, Math.round(natH * scale));
  const work = document.createElement('canvas');
  work.width = targetW; work.height = targetH;
  work.getContext('2d').drawImage(source, 0, 0, targetW, targetH);
  source.close?.();
  const dataUrl = work.toDataURL('image/jpeg', settings.imageQuality || 0.82);
  return { dataUrl, label, width: targetW, height: targetH, bytes: Math.round((dataUrl.length * 3) / 4) };
}

async function callGemini({ history, userText, imageDataUrl }) {
  const req = buildGeminiRequest({ settings, history, userText, imageDataUrl });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  const t0 = performance.now();
  try {
    const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal: ctrl.signal });
    const raw = await res.text();
    let payload;
    try { payload = JSON.parse(raw); } catch { throw new Error(`HTTP ${res.status}: 응답 오류`); }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${payload?.error?.message || raw.slice(0, 140)}`);
    return { ...parseGeminiResponse(payload), elapsedMs: Math.round(performance.now() - t0) };
  } finally {
    clearTimeout(timer);
  }
}

async function persistSession() {
  const snap = sessionMgr.snapshot();
  const keepImg = Boolean(snap.imageDataUrl && snap.imageDataUrl.length <= 280000);
  await storageSet(STORAGE_SESSION_KEY, { ...snap, hasImage: keepImg, imageDataUrl: keepImg ? snap.imageDataUrl : '' });
}

function showResult(title, text) {
  $('#resultTitle').textContent = title;
  $('#resultText').textContent = text;
  $('#resultCard').hidden = false;
}

function resetPhoto() {
  pendingPhoto = null;
  cachedThumbImg = null;
  cachedThumbSrc = '';
  sessionMgr.reset(Date.now());
  $('#photoPreviewCard').hidden = true;
  $('#photoPreviewImg').removeAttribute('src');
  $('#resultCard').hidden = true;
  void persistSession();
  updateSessionBadges();
  setStatus('사진을 비웠습니다. 새 사진을 골라 주세요.');
  showCard({ kind: 'home' });
}

async function analyzePhoto(photo, extraQuestion = '', isFollowup = false) {
  if (!photo || busy) return;
  if (!settings.apiKey) {
    switchTab('settings');
    setStatus('먼저 설정 탭에서 Gemini API 키를 저장해 주세요.', 'error');
    return;
  }
  busy = true;
  const autoPrompt = buildAutoPhotoPrompt(settings);
  const userText = isFollowup
    ? extraQuestion
    : (extraQuestion ? `${autoPrompt}\n\n추가 질문: ${extraQuestion}` : autoPrompt);

  const { state } = sessionMgr.ensureActive({
    now: Date.now(),
    timeoutMin: settings.sessionTimeoutMin,
    forceNew: !isFollowup
  });

  setStatus(`${settings.model}로 사진 분석 중…`);
  showCard({
    kind: 'loading',
    question: extraQuestion || '자동 파악 중',
    statusText: isFollowup ? '사진을 다시 보고 있습니다…' : '사진을 읽고 있습니다…'
  });

  try {
    const res = await callGemini({
      history: isFollowup ? state.messages : [],
      userText,
      imageDataUrl: photo.dataUrl
    });
    sessionMgr.pushExchange({
      userText: isFollowup ? extraQuestion : '[사진 자동 분석]',
      assistantText: res.text,
      imageDataUrl: photo.dataUrl,
      imageLabel: photo.label,
      now: Date.now(),
      maxTurns: settings.maxTurns
    });
    await persistSession();
    updateSessionBadges();

    const turns = Math.floor(sessionMgr.getState().messages.length / 2);
    setStatus(`분석 완료 · ${settings.model} (${(res.elapsedMs / 1000).toFixed(1)}초)`, 'ok');
    showResult(isFollowup ? `추가 답변 (${(res.elapsedMs / 1000).toFixed(1)}초)` : `사진 분석 완료 (${(res.elapsedMs / 1000).toFixed(1)}초)`, res.text);
    showCard({
      kind: 'answer',
      mode: '사진 분석',
      question: extraQuestion,
      statusText: `${settings.model} · ${turns}/${settings.maxTurns}`,
      text: res.text,
      showThumb: true
    });
  } catch (error) {
    setStatus(error.message, 'error');
    showResult('오류', error.message);
    showCard({ kind: 'answer', mode: '오류', statusText: '다시 시도해 주세요', text: error.message });
  } finally {
    busy = false;
  }
}

function setPendingPhoto(photo) {
  pendingPhoto = photo;
  $('#photoPreviewImg').src = photo.dataUrl;
  $('#photoMetaText').textContent = `${photo.label} · ${photo.width}×${photo.height} · 약 ${Math.round(photo.bytes / 1024)}KB`;
  $('#photoPreviewCard').hidden = false;
  if (settings.autoAnalyzePhoto) void analyzePhoto(photo);
  else setStatus('사진 준비 완료 · 아래 질문 칸에 입력해 주세요.', 'ok');
}

async function handlePickPhoto() {
  try {
    if (bridgeReady && gm?.files?.pick) {
      const picked = await gm.files.pick({
        extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'],
        allowMultiple: false
      });
      const file = picked.files?.[0];
      if (!file) return;
      setStatus('사진 읽는 중…');
      const bytes = await readPickedFileBytes(file.fileId);
      const photo = await compressImageBlob(new Blob([bytes], { type: detectMime(bytes) }), file.name || '선택한 사진');
      setPendingPhoto(photo);
      return;
    }
    setStatus('이 앱 환경에서는 사진 고르기(gm.files.pick)만 지원됩니다.', 'error');
  } catch (error) {
    setStatus(`사진 선택 오류: ${error?.message || error?.code || '취소됨'}`, 'error');
  }
}

// -------------------- Settings UI --------------------

function syncSettingsForm() {
  $('#apiKeyInput').value = settings.apiKey;
  $('#modelSelect').value = ['gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-3.1-flash-lite'].includes(settings.model)
    ? settings.model : 'gemini-2.5-flash';
  $('#timeoutSelect').value = String(settings.sessionTimeoutMin);
  $('#autoAnalyzeSelect').value = String(settings.autoAnalyzePhoto);
  $('#userTitleInput').value = settings.userTitle || '';
  $('#toneSelect').value = settings.tone || 'polite';
  $('#autoSendCheck').checked = settings.autoSend;
  updateSessionBadges();
}

function readSettingsForm() {
  return sanitizeSettings({
    apiKey: $('#apiKeyInput').value,
    model: $('#modelSelect').value,
    sessionTimeoutMin: Number($('#timeoutSelect').value),
    autoAnalyzePhoto: $('#autoAnalyzeSelect').value === 'true',
    userTitle: $('#userTitleInput').value,
    tone: $('#toneSelect').value,
    autoSend: $('#autoSendCheck').checked
  });
}

function showDiag(text) {
  const box = $('#diagBox');
  box.textContent = text;
  box.hidden = false;
}

async function handleSaveSettings() {
  settings = readSettingsForm();
  await storageSet(STORAGE_SETTINGS_KEY, settings);
  syncSettingsForm();
  renderGlassesCanvas();
  setStatus('설정이 폰 비공개 저장소에 저장되었습니다.', 'ok');
}

async function handleTestConnection() {
  settings = readSettingsForm();
  await storageSet(STORAGE_SETTINGS_KEY, settings);
  syncSettingsForm();
  showDiag('Google Gemini 연결 테스트 중…');
  try {
    const pingMsg = settings.userTitle
      ? `연결 테스트입니다. "${settings.userTitle}, 연결 성공입니다."라고만 답하세요.`
      : '연결 테스트입니다. "연결 성공입니다."라고만 답하세요.';
    const res = await callGemini({ history: [], userText: pingMsg, imageDataUrl: '' });
    const msg = `✅ 연결 성공 (${res.elapsedMs}ms)\n모델: ${settings.model}\n응답: ${res.text}`;
    showDiag(msg);
    setStatus(`연결 성공 (${res.elapsedMs}ms)`, 'ok');
    showCard({ kind: 'answer', mode: '연결 확인', statusText: `${settings.model} · ${res.elapsedMs}ms`, text: res.text });
  } catch (error) {
    showDiag(`❌ 실패\n${error.message}`);
    setStatus('연결 테스트 실패', 'error');
  }
}

// -------------------- Bridge initialization --------------------

async function initBridge() {
  try {
    gm = createGMPlugin({ timeoutMs: 12000 });
    await gm.ready();
    bridgeReady = true;
    const caps = await gm.runtime.getCapabilities();
    atomicFrameAvailable = caps.display?.includes('atomic-framed-lz4') === true;

    let savedSettings = await storageGet(STORAGE_SETTINGS_KEY, null);
    // Automatically migrate Gemini key if user had saved it in v0.2/v0.3 backup slot
    if (!savedSettings) {
      const legacy = await storageGet(STORAGE_LEGACY_V2_KEY, null);
      if (legacy?.backupApiKey) {
        savedSettings = { apiKey: legacy.backupApiKey, model: legacy.backupModel || 'gemini-2.5-flash' };
        await storageSet(STORAGE_SETTINGS_KEY, sanitizeSettings(savedSettings));
      }
    }
    if (savedSettings) settings = sanitizeSettings(savedSettings);

    const savedSession = await storageGet(STORAGE_SESSION_KEY, null);
    if (savedSession?.hasImage && savedSession?.imageDataUrl) {
      sessionMgr = createSessionManager(savedSession);
      pendingPhoto = { dataUrl: savedSession.imageDataUrl, label: savedSession.imageLabel || '사진' };
      $('#photoPreviewImg').src = pendingPhoto.dataUrl;
      $('#photoMetaText').textContent = `${pendingPhoto.label} (기억 중)`;
      $('#photoPreviewCard').hidden = false;
    }

    const savedCard = await storageGet(STORAGE_LAST_CARD_KEY, null);
    if (savedCard?.kind === 'answer' && savedCard?.pages?.length) currentCard = savedCard;

    syncSettingsForm();
    renderGlassesCanvas();

    gm.device.onButton?.((ev) => {
      if (ev.action === 'single') {
        if (currentCard.pages.length > 1) {
          if (currentCard.pageIndex < currentCard.pages.length - 1) stepPage(1);
          else { currentCard.pageIndex = 0; renderGlassesCanvas(); void presentToGlasses(); }
        }
      } else if (ev.action === 'double') {
        if (currentCard.pages.length > 1 && currentCard.pageIndex > 0) stepPage(-1);
        else resetPhoto();
      } else if (ev.action === 'long') {
        resetPhoto();
      }
    });
    gm.device.onGesture?.((ev) => {
      if (!ev.active) return;
      if (ev.gesture === 'right' || ev.gesture === 'nod') stepPage(1);
      else if (ev.gesture === 'left') stepPage(-1);
    });
    gm.device.onConnection?.((ev) => {
      pageCreated = false;
      setDeviceStatus(Boolean(ev.connected), ev.connected ? '안경 연결됨' : '안경 끊김');
      if (ev.connected) void presentToGlasses();
    });

    await gm.device.subscribeEvents(['button', 'imuGesture', 'connection']);
    try {
      const info = await gm.device.getInfo();
      setDeviceStatus(Boolean(info.connected), info.connected ? '안경 연결됨' : '안경 대기 중');
    } catch { setDeviceStatus(true, 'Bridge 연결됨'); }

    if (deviceConnected) void presentToGlasses();
    setStatus(settings.apiKey ? `준비 완료 · ${settings.model}` : '설정 탭에서 Gemini API 키를 한 번만 저장해 주세요.', settings.apiKey ? 'ok' : '');
  } catch {
    const savedSettings = await storageGet(STORAGE_SETTINGS_KEY, null);
    if (savedSettings) settings = sanitizeSettings(savedSettings);
    syncSettingsForm();
    renderGlassesCanvas();
    setDeviceStatus(false, '미리보기');
    setStatus('Studio/브라우저 미리보기 모드');
  }
}

// -------------------- Wire events --------------------

$$('.tab').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
$('#prevPageBtn').addEventListener('click', () => stepPage(-1));
$('#nextPageBtn').addEventListener('click', () => stepPage(1));
$('#resendBtn').addEventListener('click', () => void presentToGlasses());

$('#pickPhotoBtn').addEventListener('click', () => void handlePickPhoto());
$('#clearPhotoBtn').addEventListener('click', () => resetPhoto());

$('#followupForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#followupInput').value.trim();
  const activePhoto = pendingPhoto || (sessionMgr.getState().imageDataUrl ? { dataUrl: sessionMgr.getState().imageDataUrl, label: sessionMgr.getState().imageLabel } : null);
  if (!q || !activePhoto) return;
  $('#followupInput').value = '';
  void analyzePhoto(activePhoto, q, true);
});

$('#saveSettingsBtn').addEventListener('click', () => void handleSaveSettings());
$('#testConnBtn').addEventListener('click', () => void handleTestConnection());
$('#clearKeyBtn').addEventListener('click', async () => {
  $('#apiKeyInput').value = '';
  settings.apiKey = '';
  await storageSet(STORAGE_SETTINGS_KEY, settings);
  updateSessionBadges();
  renderGlassesCanvas();
  setStatus('Gemini API 키를 삭제했습니다.');
});

window.addEventListener('pagehide', () => gm?.close?.());

renderGlassesCanvas();
void initBridge();
setInterval(() => {
  updateSessionBadges();
  if (currentCard.kind === 'home') renderGlassesCanvas();
}, 15000);
