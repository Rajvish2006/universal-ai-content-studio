import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { assertSafeExternalHttpUrl, safeFetchExternalUrl } from '../security.ts';
import {
  DEFAULT_CHARACTER_DESIGN,
  type CharacterDesignConfig,
} from './training.ts';
import type { CharacterAction, SceneEmotion } from './llm.ts';

export interface SceneTimingSegment {
  index: number;
  start: number;
  end: number;
  main: string;
  cue: string;
  imageSearchQuery?: string;
  visualMotif?: string;
  visualMode?: 'photo' | 'character';
  keyTerm?: string;
  termExplanation?: string;
  relevantExample?: string;
  emotion?: SceneEmotion;
  action?: CharacterAction;
  voiceStyle?: string;
}

export interface RenderedSceneVisual {
  index: number;
  start: number;
  end: number;
  imagePath: string;
  framePaths?: string[];
  sourceType: 'openverse_photo' | 'wikimedia_photo' | 'character_explainer';
  query: string;
  label: string;
}

export interface PhotoCandidate {
  url: string;
  title: string;
  source: 'openverse_photo' | 'wikimedia_photo';
  width?: number;
  height?: number;
  tags?: string[];
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'about', 'what', 'when',
  'how', 'why', 'who', 'where', 'will', 'have', 'just', 'more', 'most', 'very', 'here', 'there',
  'scene', 'visual', 'show', 'card', 'clip', 'video', 'short', 'shorts', 'reel', 'reels', 'camera',
  'close', 'shot', 'wide', 'angle', 'explains', 'wraps', 'cleanly', 'text', 'overlay',
  'abstract', 'concept', 'concepts', 'background', 'wallpaper', 'modern', 'future', 'futuristic',
  'innovation', 'innovative', 'success', 'successful', 'growth', 'solution', 'solutions', 'blue',
]);

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
let cachedFontsDir: string | null | undefined;
let cachedFontFiles: string[] | null = null;

export function resolveBundledFontsDir(): string | null {
  if (cachedFontsDir !== undefined) return cachedFontsDir;
  const dirCandidates = [
    path.resolve(MODULE_DIR, '../assets/fonts'),
    path.resolve(process.cwd(), 'server/assets/fonts'),
    '/usr/share/fonts/truetype/dejavu',
    '/usr/share/fonts/truetype/liberation',
    '/usr/share/fonts/truetype/noto',
    'C:\\Windows\\Fonts',
  ];
  for (const dir of dirCandidates) {
    try {
      if (fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir);
        if (entries.some((f) => /\.(ttf|otf)$/i.test(f))) {
          cachedFontsDir = dir;
          return dir;
        }
      }
    } catch {
      // check next directory
    }
  }
  cachedFontsDir = null;
  return null;
}

export function resolveVisualFontFiles(): string[] {
  if (cachedFontFiles) return cachedFontFiles;
  const candidates = [
    path.resolve(MODULE_DIR, '../assets/fonts/DejaVuSans.ttf'),
    path.resolve(MODULE_DIR, '../assets/fonts/DejaVuSans-Bold.ttf'),
    path.resolve(process.cwd(), 'server/assets/fonts/DejaVuSans.ttf'),
    path.resolve(process.cwd(), 'server/assets/fonts/DejaVuSans-Bold.ttf'),
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
    'C:\\Windows\\Fonts\\arialbd.ttf',
    'C:\\Windows\\Fonts\\segoeui.ttf',
  ];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) {
        const real = fs.realpathSync(fp);
        if (!seen.has(real)) {
          seen.add(real);
          resolved.push(real);
        }
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  cachedFontFiles = resolved;
  return resolved;
}

export function resolveResvgFontOptions(): {
  fontFiles: string[];
  loadSystemFonts: boolean;
  defaultFontFamily: string;
} {
  return {
    fontFiles: resolveVisualFontFiles(),
    loadSystemFonts: true,
    defaultFontFamily: 'DejaVu Sans',
  };
}

function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeHtmlEntities(str: string): string {
  return String(str || '')
    .replace(/&#8217;|&#x2019;|&rsquo;/gi, "'")
    .replace(/&#8216;|&#x2018;|&lsquo;/gi, "'")
    .replace(/&#8220;|&#8221;|&#x201c;|&#x201d;|&ldquo;|&rdquo;/gi, '"')
    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/gi, '-')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

export function truncateAtWordBoundary(str: string, maxChars: number, withEllipsis = false): string {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const reserve = withEllipsis ? 3 : 0;
  const sliceLimit = Math.max(8, maxChars - reserve);
  const clipped = clean.slice(0, sliceLimit);
  const lastSpace = clipped.lastIndexOf(' ');
  const candidate = lastSpace >= Math.floor(sliceLimit * 0.45) ? clipped.slice(0, lastSpace) : clipped;
  const trimmed = candidate.replace(/[.,;:!?'"\-–—]+$/, '').trim() || clipped.trim();
  return withEllipsis ? `${trimmed}...` : trimmed;
}

function wrapSvgTextLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const words = decodeHtmlEntities(String(text || ''))
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';
  let usedWords = 0;
  for (const w of words) {
    if (!current) {
      current = w;
      usedWords++;
    } else if (current.length + 1 + w.length <= maxCharsPerLine) {
      current += ` ${w}`;
      usedWords++;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) {
        current = '';
        break;
      }
      current = w;
      usedWords++;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === maxLines && usedWords < words.length) {
    lines[maxLines - 1] = truncateAtWordBoundary(lines[maxLines - 1], maxCharsPerLine, true);
  }
  return lines;
}

export function buildSceneSearchQuery(seg: SceneTimingSegment, topic: string): string {
  const raw = (seg.imageSearchQuery || '').trim()
    || seg.cue.replace(/^visual:\s*/i, '').trim()
    || seg.main
    || topic;
  const words = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  const picked = Array.from(new Set(words)).slice(0, 4);
  if (picked.length >= 2) return picked.join(' ');
  const fallbackWords = `${topic} ${raw}`
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  const merged = Array.from(new Set([...picked, ...fallbackWords])).slice(0, 4);
  return merged.join(' ') || 'documentary closeup photo';
}

function isValidImageBuffer(buf: Buffer): { valid: boolean; mime: 'image/jpeg' | 'image/png' | null } {
  if (buf.length < 256) return { valid: false, mime: null };
  // JPEG magic: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { valid: true, mime: 'image/jpeg' };
  }
  // PNG magic: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { valid: true, mime: 'image/png' };
  }
  return { valid: false, mime: null };
}

async function fetchJsonWithTimeout(url: string, fetchFn: typeof fetch, timeoutMs = 5500): Promise<unknown> {
  assertSafeExternalHttpUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await safeFetchExternalUrl(
      url,
      {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'UniversalAIContentStudio/1.0 (+https://ai.studio)',
          Accept: 'application/json',
        },
      },
      { fetchFn, label: 'Visual API URL', maxRedirects: 2 },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadPhotoBuffer(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs = 6000,
): Promise<{ buffer: Buffer; mime: 'image/jpeg' | 'image/png' } | null> {
  try {
    const parsed = assertSafeExternalHttpUrl(url);
    if (parsed.protocol !== 'https:') return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await safeFetchExternalUrl(
        parsed.toString(),
        {
          signal: ctrl.signal,
          headers: {
            'User-Agent': 'UniversalAIContentStudio/1.0',
            Accept: 'image/jpeg,image/png,*/*',
          },
        },
        { fetchFn, requireHttps: true, label: 'Photo URL', maxRedirects: 3 },
      );
      if (!res.ok) return null;
      const contentLen = Number(res.headers.get('content-length') || 0);
      if (contentLen > 8_000_000) return null;
      const ab = await res.arrayBuffer();
      if (ab.byteLength > 8_000_000) return null;
      const buf = Buffer.from(ab);
      const checked = isValidImageBuffer(buf);
      if (!checked.valid || !checked.mime) return null;
      return { buffer: buf, mime: checked.mime };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function searchOpenversePhotos(query: string, fetchFn: typeof fetch): Promise<PhotoCandidate[]> {
  const endpoint = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query)}&page_size=12&mature=false&category=photograph`;
  const data = (await fetchJsonWithTimeout(endpoint, fetchFn, 3800)) as {
    results?: Array<{
      url?: string;
      thumbnail?: string;
      title?: string;
      width?: number;
      height?: number;
      filetype?: string;
      tags?: Array<{ name?: string } | string>;
    }>;
  } | null;
  if (!data?.results) return [];
  const candidates: PhotoCandidate[] = [];
  for (const r of data.results) {
    const rawUrl = String(r.url || r.thumbnail || '').trim();
    const lowerUrl = rawUrl.toLowerCase();
    const ft = String(r.filetype || '').toLowerCase();
    if (!rawUrl.startsWith('https://')) continue;
    if (ft.includes('svg') || ft.includes('gif') || lowerUrl.endsWith('.svg') || lowerUrl.endsWith('.gif')) continue;
    if (r.width && r.width < 320 && !r.thumbnail) continue;
    const tags = Array.isArray(r.tags)
      ? r.tags
          .map((t) => (typeof t === 'string' ? t : t?.name || ''))
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 12)
      : [];
    candidates.push({
      url: rawUrl,
      title: String(r.title || query).slice(0, 120),
      source: 'openverse_photo',
      width: r.width,
      height: r.height,
      tags,
    });
  }
  return candidates;
}

async function searchWikimediaPhotos(query: string, fetchFn: typeof fetch): Promise<PhotoCandidate[]> {
  const endpoint = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(query)}&gsrlimit=10&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1280&format=json`;
  const data = (await fetchJsonWithTimeout(endpoint, fetchFn, 3800)) as {
    query?: {
      pages?: Record<string, {
        title?: string;
        imageinfo?: Array<{ thumburl?: string; url?: string; mime?: string; width?: number; height?: number }>;
      }>;
    };
  } | null;
  const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
  const candidates: PhotoCandidate[] = [];
  for (const p of pages) {
    const info = p.imageinfo?.[0];
    if (!info) continue;
    const mime = String(info.mime || '').toLowerCase();
    if (mime !== 'image/jpeg' && mime !== 'image/png') continue;
    const chosen = String(info.thumburl || info.url || '').trim();
    if (!chosen.startsWith('https://')) continue;
    candidates.push({
      url: chosen,
      title: String(p.title || query).replace(/^File:/i, '').slice(0, 120),
      source: 'wikimedia_photo',
      width: info.width,
      height: info.height,
    });
  }
  return candidates;
}

const LOW_RELEVANCE_ASSET_RE =
  /\b(logo|icon|flag|coat of arms|emblem|seal|signature|wordmark|favicon|placeholder|blank|map of|pdf|scan|diagram|chart|graph|screenshot|infographic|poster|flyer|banner|brochure|book cover|album cover|statue|gravestone|memorial|stamp|coin|receipt|clipart|vector|template|mockup|meme|wallpaper|abstract)\b/i;

function extractCandidateSearchText(candidate: PhotoCandidate): string {
  let pathPart = '';
  try {
    pathPart = decodeURIComponent(new URL(candidate.url).pathname);
  } catch {
    pathPart = candidate.url;
  }
  const tagsPart = Array.isArray(candidate.tags) ? candidate.tags.join(' ') : '';
  return `${candidate.title} ${tagsPart} ${pathPart}`.toLowerCase();
}

function tokenizeRelevanceTerms(s: string): string[] {
  return Array.from(
    new Set(
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !STOP_WORDS.has(w)),
    ),
  );
}

function tokenAppearsInText(textLower: string, token: string): boolean {
  if (!token) return false;
  if (textLower.includes(token)) return true;
  if (token.length >= 5) {
    const stem = token.slice(0, token.length - 1);
    return textLower.includes(stem);
  }
  return false;
}

export function scorePhotoCandidate(
  candidate: PhotoCandidate,
  query: string,
  topic: string,
  preferLandscape = false,
): number {
  const titleLower = extractCandidateSearchText(candidate);
  if (LOW_RELEVANCE_ASSET_RE.test(titleLower)) {
    return -50;
  }
  const queryTokens = tokenizeRelevanceTerms(query);
  const topicTokens = tokenizeRelevanceTerms(topic);

  let score = candidate.source === 'openverse_photo' ? 3 : 2;
  let queryMatchCount = 0;
  for (const qt of queryTokens) {
    if (tokenAppearsInText(titleLower, qt)) {
      score += 12;
      queryMatchCount++;
    }
  }
  if (queryMatchCount >= 2) score += 12;
  for (const tt of topicTokens) {
    if (tokenAppearsInText(titleLower, tt)) score += 6;
  }
  if (candidate.width && candidate.width >= 800) score += 2;
  if (candidate.height && candidate.width) {
    if (preferLandscape && candidate.width > candidate.height) score += 3;
    else if (!preferLandscape && candidate.height >= candidate.width) score += 2;
  }
  return score;
}

export function isPhotoCandidateRelevant(candidate: PhotoCandidate, query: string, topic: string): boolean {
  const searchText = extractCandidateSearchText(candidate);
  if (LOW_RELEVANCE_ASSET_RE.test(searchText)) return false;
  if ((candidate.width && candidate.width < 400) || (candidate.height && candidate.height < 300)) {
    return false;
  }
  const queryTokens = tokenizeRelevanceTerms(query);
  const topicTokens = tokenizeRelevanceTerms(topic);
  const queryMatches = queryTokens.filter((qt) => tokenAppearsInText(searchText, qt)).length;
  const topicMatches = topicTokens.filter((tt) => tokenAppearsInText(searchText, tt)).length;

  if (queryTokens.length >= 2) {
    return queryMatches >= 2 || (queryMatches >= 1 && topicMatches >= 1);
  }
  if (queryTokens.length === 1) {
    return queryMatches >= 1;
  }
  return topicMatches >= 1;
}

export function isConceptualExplanatoryScene(seg: SceneTimingSegment, query: string): boolean {
  if (seg.visualMode === 'character') return true;
  if (seg.visualMode === 'photo') return false;
  const queryTokens = tokenizeRelevanceTerms(query);
  if (queryTokens.length === 0) return true;
  const combined = `${seg.main} ${seg.cue}`.toLowerCase();
  if (
    /\b(example|for instance|rule|formula|percent|step \d|first|second|third|mistake|avoid|means|definition|difference between|instead of|vs\.?|versus|compare|subscribe|follow|comment)\b|%|\$\d+/.test(
      combined,
    )
  ) {
    return true;
  }
  return Boolean(seg.keyTerm || seg.relevantExample);
}

export function rankPhotoCandidates(
  candidates: PhotoCandidate[],
  query: string,
  topic: string,
  preferLandscape = false,
): PhotoCandidate[] {
  return candidates
    .map((cand) => ({ cand, score: scorePhotoCandidate(cand, query, topic, preferLandscape) }))
    .filter((entry) => entry.score > -20)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.cand);
}

interface CampaignVisualPreset {
  bgTop: string;
  bgBottom: string;
  accent: string;
  accentSoft: string;
  vignetteStrength: number;
}

export function detectCampaignVisualPreset(campaignStyle?: string, sceneIndex = 0): CampaignVisualPreset {
  const s = String(campaignStyle || '').toLowerCase();
  if (/news|breaking|current|update/.test(s)) {
    return { bgTop: '#060c1a', bgBottom: '#0f172a', accent: '#38bdf8', accentSoft: '#f43f5e', vignetteStrength: 0.78 };
  }
  if (/listicle|tips|top\s?\d|ranking/.test(s)) {
    return { bgTop: '#041411', bgBottom: '#064e3b', accent: '#34d399', accentSoft: '#fbbf24', vignetteStrength: 0.72 };
  }
  if (/myth|fact|debate|versus|vs/.test(s)) {
    return { bgTop: '#160d05', bgBottom: '#451a03', accent: '#f59e0b', accentSoft: '#22d3ee', vignetteStrength: 0.75 };
  }
  if (/story|narrative|documentary|cinema/.test(s)) {
    return { bgTop: '#13081a', bgBottom: '#3b0764', accent: '#f472b6', accentSoft: '#fb923c', vignetteStrength: 0.80 };
  }
  if (/tutorial|how-to|guide|workflow/.test(s)) {
    return { bgTop: '#0b0d1f', bgBottom: '#312e81', accent: '#818cf8', accentSoft: '#2dd4bf', vignetteStrength: 0.74 };
  }
  if (/product|tool|review|spotlight/.test(s)) {
    return { bgTop: '#070b18', bgBottom: '#1e1b4b', accent: '#60a5fa', accentSoft: '#a78bfa', vignetteStrength: 0.72 };
  }
  const rotating: CampaignVisualPreset[] = [
    { bgTop: '#0b1020', bgBottom: '#1e293b', accent: '#38bdf8', accentSoft: '#818cf8', vignetteStrength: 0.75 },
    { bgTop: '#0b1320', bgBottom: '#064e3b', accent: '#34d399', accentSoft: '#2dd4bf', vignetteStrength: 0.74 },
    { bgTop: '#181024', bgBottom: '#4c1d95', accent: '#f472b6', accentSoft: '#a78bfa', vignetteStrength: 0.76 },
    { bgTop: '#131622', bgBottom: '#312e81', accent: '#60a5fa', accentSoft: '#c084fc', vignetteStrength: 0.75 },
  ];
  return rotating[sceneIndex % rotating.length];
}

function buildPhotoSceneSvgFrame(params: {
  segmentIndex: number;
  campaignStyle?: string;
  photoDataUri: string;
  width?: number;
  height?: number;
}): string {
  const width = params.width || 1080;
  const height = params.height || 1920;
  const campaignPreset = detectCampaignVisualPreset(params.campaignStyle, params.segmentIndex);
  const scrimId = `s_${params.segmentIndex}`;
  const glowId = `glow_${params.segmentIndex}`;
  const topStrength = Math.min(0.48, Math.max(0.28, campaignPreset.vignetteStrength * 0.55));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <defs>
      <radialGradient id="${glowId}" cx="50%" cy="42%" r="72%">
        <stop offset="0%" stop-color="${campaignPreset.accent}" stop-opacity="0.06" />
        <stop offset="100%" stop-color="${campaignPreset.bgTop}" stop-opacity="0.45" />
      </radialGradient>
      <linearGradient id="${scrimId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#04060d" stop-opacity="${topStrength.toFixed(2)}" />
        <stop offset="22%" stop-color="#04060d" stop-opacity="0.04" />
        <stop offset="68%" stop-color="#04060d" stop-opacity="0.08" />
        <stop offset="100%" stop-color="#04060d" stop-opacity="0.80" />
      </linearGradient>
    </defs>
    <rect width="${width}" height="${height}" fill="${campaignPreset.bgTop}" />
    <image href="${params.photoDataUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="xMidYMid slice" />
    <rect width="${width}" height="${height}" fill="url(#${glowId})" opacity="0.22" />
    <rect width="${width}" height="${height}" fill="url(#${scrimId})" />
  </svg>`;
}

export function buildCharacterIllustrationGroup(
  design: CharacterDesignConfig,
  poseIndex: 0 | 1 | 2 | 3,
  mood?: { emotion?: SceneEmotion; action?: CharacterAction },
): string {
  const skin = escapeXml(design.skinTone || DEFAULT_CHARACTER_DESIGN.skinTone);
  const hair = escapeXml(design.hairColor || DEFAULT_CHARACTER_DESIGN.hairColor);
  const outfit = escapeXml(design.outfitColor || DEFAULT_CHARACTER_DESIGN.outfitColor);
  const accent = escapeXml(design.accentColor || DEFAULT_CHARACTER_DESIGN.accentColor);

  const emotion: SceneEmotion = mood?.emotion || 'confident';
  const action: CharacterAction = mood?.action || 'explaining';

  const baseBob = poseIndex === 1 ? -8 : poseIndex === 2 ? -4 : poseIndex === 3 ? -2 : 0;
  const bobY = emotion === 'excited' || action === 'celebrating' ? baseBob - 4 : baseBob;
  const baseTilt = poseIndex === 1 ? -1.8 : poseIndex === 2 ? 1.5 : 0;
  const headTilt =
    emotion === 'curious'
      ? baseTilt + 5.5
      : emotion === 'surprised'
        ? baseTilt - 3
        : emotion === 'serious'
          ? 0
          : baseTilt;
  const isBlinking = poseIndex === 3;

  // Dynamic speaking mouth modulated by emotion + mouth pose
  let mouthMarkup = '';
  if (emotion === 'surprised' && poseIndex !== 0) {
    mouthMarkup = `<ellipse cx="0" cy="34" rx="14" ry="16" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/><ellipse cx="0" cy="40" rx="7" ry="4" fill="#f87171"/>`;
  } else if (emotion === 'serious' || emotion === 'urgent') {
    mouthMarkup =
      poseIndex === 0
        ? `<line x1="-20" y1="32" x2="20" y2="32" stroke="#1e293b" stroke-width="5.5" stroke-linecap="round"/>`
        : poseIndex === 1
          ? `<rect x="-15" y="25" width="30" height="14" rx="7" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/>`
          : poseIndex === 2
            ? `<ellipse cx="0" cy="33" rx="18" ry="12" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/>`
            : `<line x1="-16" y1="32" x2="16" y2="30" stroke="#1e293b" stroke-width="5" stroke-linecap="round"/>`;
  } else if (emotion === 'curious') {
    mouthMarkup =
      poseIndex === 0
        ? `<path d="M -18 33 Q 0 28 20 35" fill="none" stroke="#1e293b" stroke-width="5" stroke-linecap="round"/>`
        : `<ellipse cx="2" cy="33" rx="${poseIndex === 2 ? 15 : 11}" ry="${poseIndex === 2 ? 11 : 8}" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/>`;
  } else if (emotion === 'excited' || emotion === 'warm') {
    mouthMarkup =
      poseIndex === 0
        ? `<path d="M -26 26 Q 0 46 26 26" fill="none" stroke="#1e293b" stroke-width="5.5" stroke-linecap="round"/>`
        : poseIndex === 1
          ? `<path d="M -22 25 Q 0 48 22 25 Z" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/><path d="M -14 27 Q 0 23 14 27" stroke="#f8fafc" stroke-width="4" stroke-linecap="round"/>`
          : poseIndex === 2
            ? `<ellipse cx="0" cy="33" rx="22" ry="16" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/><path d="M -14 26 Q 0 22 14 26" stroke="#f8fafc" stroke-width="4" stroke-linecap="round"/><ellipse cx="0" cy="42" rx="11" ry="5.5" fill="#f87171"/>`
            : `<path d="M -20 27 Q 0 42 20 27" fill="none" stroke="#1e293b" stroke-width="5" stroke-linecap="round"/>`;
  } else {
    mouthMarkup =
      poseIndex === 0
        ? `<path d="M -24 28 Q 0 42 24 28" fill="none" stroke="#1e293b" stroke-width="5.5" stroke-linecap="round"/>`
        : poseIndex === 1
          ? `<ellipse cx="0" cy="32" rx="16" ry="12" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/><path d="M -10 27 Q 0 24 10 27" stroke="#f8fafc" stroke-width="3.5" stroke-linecap="round"/>`
          : poseIndex === 2
            ? `<ellipse cx="0" cy="33" rx="20" ry="15" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/><path d="M -13 27 Q 0 24 13 27" stroke="#f8fafc" stroke-width="3.5" stroke-linecap="round"/><ellipse cx="0" cy="40" rx="10" ry="5" fill="#f87171"/>`
            : `<ellipse cx="0" cy="31" rx="13" ry="7" fill="#7f1d1d" stroke="#1e293b" stroke-width="4"/>`;
  }

  const eyeRadiusY = emotion === 'surprised' ? 16.5 : emotion === 'warm' || emotion === 'excited' ? 13.5 : 14;
  const eyeRadiusX = emotion === 'surprised' ? 13.5 : 12;
  const pupilOffsetX = poseIndex === 1 ? 2 : action === 'pointing_board' ? -3 : 0;
  const pupilOffsetY = action === 'thinking' ? -3 : -1;

  const eyeMarkup = isBlinking
    ? `
      <path d="M -42 -12 Q -28 -4 -14 -12" fill="none" stroke="#0f172a" stroke-width="5.5" stroke-linecap="round"/>
      <path d="M 14 -12 Q 28 -4 42 -12" fill="none" stroke="#0f172a" stroke-width="5.5" stroke-linecap="round"/>
    `
    : emotion === 'excited' && poseIndex === 0
      ? `
        <path d="M -40 -10 Q -28 -24 -16 -10" fill="none" stroke="#0f172a" stroke-width="6" stroke-linecap="round"/>
        <path d="M 16 -10 Q 28 -24 40 -10" fill="none" stroke="#0f172a" stroke-width="6" stroke-linecap="round"/>
      `
      : `
        <ellipse cx="-28" cy="-12" rx="${eyeRadiusX}" ry="${eyeRadiusY}" fill="#ffffff"/>
        <ellipse cx="28" cy="-12" rx="${eyeRadiusX}" ry="${eyeRadiusY}" fill="#ffffff"/>
        <circle cx="${-28 + pupilOffsetX}" cy="${-12 + pupilOffsetY}" r="${emotion === 'surprised' ? 6.5 : 7.5}" fill="#0f172a"/>
        <circle cx="${28 + pupilOffsetX}" cy="${-12 + pupilOffsetY}" r="${emotion === 'surprised' ? 6.5 : 7.5}" fill="#0f172a"/>
        <circle cx="${-31 + pupilOffsetX}" cy="${-16 + pupilOffsetY}" r="2.8" fill="#ffffff"/>
        <circle cx="${25 + pupilOffsetX}" cy="${-16 + pupilOffsetY}" r="2.8" fill="#ffffff"/>
      `;

  const eyebrowY = emotion === 'surprised' ? -39 : poseIndex === 1 || poseIndex === 2 ? -35 : -31;
  const eyebrowsMarkup =
    emotion === 'serious' || emotion === 'urgent'
      ? `
        <path d="M -46 ${eyebrowY - 4} L -12 ${eyebrowY + 2}" fill="none" stroke="#0f172a" stroke-width="6.5" stroke-linecap="round"/>
        <path d="M 12 ${eyebrowY + 2} L 46 ${eyebrowY - 4}" fill="none" stroke="#0f172a" stroke-width="6.5" stroke-linecap="round"/>
      `
      : emotion === 'curious'
        ? `
          <path d="M -46 ${eyebrowY - 8} Q -28 ${eyebrowY - 18} -12 ${eyebrowY - 6}" fill="none" stroke="#0f172a" stroke-width="6" stroke-linecap="round"/>
          <path d="M 12 ${eyebrowY + 2} Q 28 ${eyebrowY - 2} 46 ${eyebrowY + 2}" fill="none" stroke="#0f172a" stroke-width="6" stroke-linecap="round"/>
        `
        : `
          <path d="M -46 ${eyebrowY} Q -28 ${eyebrowY - 10} -12 ${eyebrowY}" fill="none" stroke="#0f172a" stroke-width="6" stroke-linecap="round"/>
          <path d="M 12 ${eyebrowY} Q 28 ${eyebrowY - 10} 46 ${eyebrowY}" fill="none" stroke="#0f172a" stroke-width="6" stroke-linecap="round"/>
        `;

  let hairBack = '';
  let hairFront = '';
  switch (design.hairStyle) {
    case 'wavy':
      hairBack = `<path d="M -98 -28 Q -114 45 -86 105 L 86 105 Q 114 45 98 -28 Q 92 -118 0 -122 Q -92 -118 -98 -28 Z" fill="${hair}"/>`;
      hairFront = `<path d="M -88 -36 Q -42 -106 8 -96 Q 68 -102 88 -34 Q 54 -62 0 -54 Q -52 -64 -88 -36 Z" fill="${hair}"/>`;
      break;
    case 'bun':
      hairBack = `<circle cx="0" cy="-126" r="42" fill="${hair}"/><ellipse cx="0" cy="-35" rx="92" ry="86" fill="${hair}"/>`;
      hairFront = `<path d="M -84 -32 Q -38 -96 0 -86 Q 42 -96 84 -32 Q 44 -58 0 -54 Q -46 -58 -84 -32 Z" fill="${hair}"/>`;
      break;
    case 'spiky':
      hairBack = `<ellipse cx="0" cy="-36" rx="90" ry="82" fill="${hair}"/>`;
      hairFront = `<path d="M -88 -26 L -74 -92 L -36 -74 L -8 -124 L 24 -76 L 68 -108 L 88 -26 Q 44 -58 0 -54 Q -46 -58 -88 -26 Z" fill="${hair}"/>`;
      break;
    case 'hijab':
      hairBack = `<path d="M -102 -20 Q -112 78 -78 135 L 78 135 Q 112 78 102 -20 Q 94 -120 0 -122 Q -94 -120 -102 -20 Z" fill="${accent}"/>`;
      hairFront = `<path d="M -86 -20 Q -74 -100 0 -104 Q 74 -100 86 -20 Q 52 -58 0 -58 Q -52 -58 -86 -20 Z" fill="${accent}"/>`;
      break;
    case 'short':
    default:
      hairBack = `<ellipse cx="0" cy="-42" rx="90" ry="76" fill="${hair}"/>`;
      hairFront = `<path d="M -84 -30 Q -52 -96 4 -94 Q 62 -92 84 -30 Q 44 -56 0 -52 Q -46 -56 -84 -30 Z" fill="${hair}"/>`;
      break;
  }

  let accessoryMarkup = '';
  if (design.accessories === 'glasses') {
    accessoryMarkup = `
      <g fill="none" stroke="#e2e8f0" stroke-width="5">
        <rect x="-56" y="-29" width="48" height="34" rx="10" fill="#38bdf8" fill-opacity="0.10"/>
        <rect x="8" y="-29" width="48" height="34" rx="10" fill="#38bdf8" fill-opacity="0.10"/>
        <line x1="-8" y1="-14" x2="8" y2="-14"/>
      </g>`;
  } else if (design.accessories === 'headset') {
    accessoryMarkup = `
      <g>
        <path d="M -88 -16 A 90 96 0 0 1 88 -16" fill="none" stroke="${accent}" stroke-width="11" stroke-linecap="round"/>
        <rect x="-98" y="-28" width="22" height="48" rx="10" fill="#1e293b" stroke="${accent}" stroke-width="4"/>
        <rect x="76" y="-28" width="22" height="48" rx="10" fill="#1e293b" stroke="${accent}" stroke-width="4"/>
        <path d="M 86 14 Q 62 46 22 42" fill="none" stroke="#cbd5e1" stroke-width="5" stroke-linecap="round"/>
        <circle cx="18" cy="42" r="7" fill="${accent}"/>
      </g>`;
  }

  const collarMicMarkup =
    design.accessories === 'collar_mic'
      ? `<g transform="translate(46, 178)">
           <rect x="-10" y="-16" width="20" height="32" rx="6" fill="#0f172a" stroke="${accent}" stroke-width="3"/>
           <circle cx="0" cy="-4" r="3.5" fill="#22c55e"/>
         </g>`
      : '';

  // Expressive arm poses & props keyed to character action + talking beat
  let rightArmMarkup = '';
  let leftArmMarkup = '';
  let actionPropMarkup = '';

  if (action === 'celebrating') {
    rightArmMarkup = `<path d="M 118 145 Q 204 82 222 -36" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
       <circle cx="224" cy="-50" r="26" fill="${skin}"/>`;
    leftArmMarkup = `<path d="M -118 145 Q -204 82 -222 -36" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
       <circle cx="-224" cy="-50" r="26" fill="${skin}"/>`;
    actionPropMarkup = `
      <g fill="${accent}" opacity="0.9">
        <circle cx="-248" cy="-125" r="8"/>
        <circle cx="248" cy="-125" r="8"/>
        <polygon points="0,-165 7,-145 -7,-145" fill="#fbbf24"/>
        <circle cx="-185" cy="-155" r="6" fill="#34d399"/>
        <circle cx="185" cy="-155" r="6" fill="#f472b6"/>
      </g>`;
  } else if (action === 'thinking') {
    rightArmMarkup = `<path d="M 118 145 Q 190 190 95 110 Q 52 72 28 56" fill="none" stroke="${outfit}" stroke-width="44" stroke-linecap="round"/>
       <circle cx="24" cy="52" r="24" fill="${skin}"/>`;
    leftArmMarkup = `<path d="M -118 145 Q -170 210 -80 230" fill="none" stroke="${outfit}" stroke-width="46" stroke-linecap="round"/>
       <circle cx="-68" cy="230" r="24" fill="${skin}"/>`;
    actionPropMarkup = `
      <g transform="translate(175, -135)">
        <circle cx="-48" cy="68" r="8" fill="${accent}" opacity="0.5"/>
        <circle cx="-26" cy="40" r="12" fill="${accent}" opacity="0.72"/>
        <circle cx="12" cy="0" r="30" fill="#fbbf24" fill-opacity="0.22" stroke="#fbbf24" stroke-width="3.5"/>
        <path d="M 2 -6 Q 12 -22 22 -6 Q 22 6 16 12 L 8 12 Q 2 6 2 -6 Z" fill="#fbbf24"/>
        <rect x="6" y="14" width="12" height="5" rx="2" fill="#e2e8f0"/>
      </g>`;
  } else if (action === 'warning_hand') {
    rightArmMarkup = `<path d="M 118 145 Q 195 112 204 -4" fill="none" stroke="${outfit}" stroke-width="46" stroke-linecap="round"/>
       <rect x="180" y="-44" width="48" height="44" rx="18" fill="${skin}"/>
       <path d="M 186 -40 L 186 -64 M 198 -44 L 198 -72 M 210 -44 L 210 -70 M 222 -40 L 222 -60" stroke="${skin}" stroke-width="9.5" stroke-linecap="round"/>`;
    leftArmMarkup = `<path d="M -118 145 Q -184 180 -178 260" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
       <circle cx="-176" cy="264" r="25" fill="${skin}"/>`;
    actionPropMarkup = `
      <g transform="translate(220, -135)">
        <polygon points="0,-24 24,18 -24,18" fill="#f59e0b" fill-opacity="0.25" stroke="#fbbf24" stroke-width="3.5"/>
        <line x1="0" y1="-10" x2="0" y2="4" stroke="#fef3c7" stroke-width="4" stroke-linecap="round"/>
        <circle cx="0" cy="11" r="2.5" fill="#fef3c7"/>
      </g>`;
  } else if (action === 'thumbs_up') {
    rightArmMarkup = `<path d="M 118 145 Q 200 120 206 16" fill="none" stroke="${outfit}" stroke-width="46" stroke-linecap="round"/>
       <circle cx="206" cy="4" r="25" fill="${skin}"/>
       <path d="M 204 -8 L 204 -44" stroke="${skin}" stroke-width="15" stroke-linecap="round"/>`;
    leftArmMarkup = `<path d="M -118 145 Q -184 180 -178 260" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
       <circle cx="-176" cy="264" r="25" fill="${skin}"/>`;
  } else if (action === 'presenting_data') {
    rightArmMarkup = `<path d="M 118 145 Q 198 118 216 24" fill="none" stroke="${outfit}" stroke-width="46" stroke-linecap="round"/>
       <circle cx="218" cy="14" r="25" fill="${skin}"/>
       <line x1="216" y1="6" x2="275" y2="-86" stroke="#e2e8f0" stroke-width="6" stroke-linecap="round"/>
       <circle cx="277" cy="-89" r="7" fill="${accent}"/>`;
    leftArmMarkup = `<path d="M -118 145 Q -198 125 -208 48" fill="none" stroke="${outfit}" stroke-width="46" stroke-linecap="round"/>
       <circle cx="-210" cy="36" r="25" fill="${skin}"/>`;
    actionPropMarkup = `
      <g transform="translate(-260, -90)">
        <rect x="0" y="0" width="76" height="58" rx="10" fill="#0f172a" fill-opacity="0.86" stroke="${accent}" stroke-width="2.5"/>
        <rect x="14" y="32" width="10" height="16" rx="2" fill="${accent}"/>
        <rect x="32" y="20" width="10" height="28" rx="2" fill="#34d399"/>
        <rect x="50" y="10" width="10" height="38" rx="2" fill="#fbbf24"/>
      </g>`;
  } else if (action === 'pointing_board') {
    rightArmMarkup = `<path d="M 118 145 Q 204 102 184 -42" fill="none" stroke="${outfit}" stroke-width="46" stroke-linecap="round"/>
       <circle cx="182" cy="-54" r="25" fill="${skin}"/>
       <path d="M 178 -68 L 154 -116" stroke="${skin}" stroke-width="14" stroke-linecap="round"/>`;
    leftArmMarkup = `<path d="M -118 145 Q -196 112 -184 -24" fill="none" stroke="${outfit}" stroke-width="46" stroke-linecap="round"/>
       <circle cx="-184" cy="-36" r="25" fill="${skin}"/>
       <path d="M -184 -50 L -184 -92" stroke="${skin}" stroke-width="14" stroke-linecap="round"/>`;
  } else {
    rightArmMarkup =
      poseIndex === 1
        ? `<path d="M 118 145 Q 198 115 215 10" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
           <circle cx="218" cy="-4" r="26" fill="${skin}"/>
           <path d="M 218 -14 L 222 -52" stroke="${skin}" stroke-width="15" stroke-linecap="round"/>`
        : poseIndex === 2
          ? `<path d="M 118 145 Q 204 128 228 36" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
             <circle cx="230" cy="22" r="27" fill="${skin}"/>
             <path d="M 225 6 L 246 -28" stroke="${skin}" stroke-width="14" stroke-linecap="round"/>`
          : `<path d="M 118 145 Q 186 175 182 260" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
             <circle cx="180" cy="264" r="25" fill="${skin}"/>`;
    leftArmMarkup =
      poseIndex === 2
        ? `<path d="M -118 145 Q -198 125 -208 42" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
           <circle cx="-210" cy="28" r="26" fill="${skin}"/>`
        : `<path d="M -118 145 Q -184 180 -178 260" fill="none" stroke="${outfit}" stroke-width="48" stroke-linecap="round"/>
           <circle cx="-176" cy="264" r="25" fill="${skin}"/>`;
  }

  const moodGlow =
    emotion === 'excited' || action === 'celebrating'
      ? `<circle cx="0" cy="-10" r="165" fill="${accent}" opacity="0.08"/>`
      : '';

  return `
    <g transform="translate(540, ${1180 + bobY})">
      ${moodGlow}
      <!-- Soft studio floor shadow -->
      <ellipse cx="0" cy="315" rx="220" ry="30" fill="#020617" opacity="0.55"/>

      <!-- Left & Right Arms -->
      ${leftArmMarkup}
      ${rightArmMarkup}
      ${actionPropMarkup}

      <!-- Torso / Studio Jacket -->
      <path d="M -154 310 L -132 142 Q -122 104 -60 96 L 60 96 Q 122 104 132 142 L 154 310 Z" fill="${outfit}"/>
      <!-- Inner shirt + collar -->
      <path d="M -46 96 L 0 198 L 46 96 Z" fill="#f8fafc" opacity="0.92"/>
      <path d="M -78 100 L -24 205 L -62 214 Z" fill="${accent}" opacity="0.90"/>
      <path d="M 78 100 L 24 205 L 62 214 Z" fill="${accent}" opacity="0.90"/>
      ${collarMicMarkup}

      <!-- Neck -->
      <rect x="-28" y="42" width="56" height="72" rx="24" fill="${skin}"/>
      <path d="M -28 62 Q 0 78 28 62 L 28 48 L -28 48 Z" fill="#0f172a" opacity="0.14"/>

      <!-- Head & Facial Expressions -->
      <g transform="rotate(${headTilt} 0 -10)">
        ${hairBack}
        <circle cx="-82" cy="-4" r="18" fill="${skin}"/>
        <circle cx="82" cy="-4" r="18" fill="${skin}"/>
        <rect x="-78" y="-92" width="156" height="170" rx="74" fill="${skin}"/>
        <!-- Friendly cheek warmth -->
        <ellipse cx="-48" cy="14" rx="15" ry="8" fill="#fb7185" opacity="${emotion === 'warm' || emotion === 'excited' ? '0.32' : '0.20'}"/>
        <ellipse cx="48" cy="14" rx="15" ry="8" fill="#fb7185" opacity="${emotion === 'warm' || emotion === 'excited' ? '0.32' : '0.20'}"/>
        <!-- Eyebrows -->
        ${eyebrowsMarkup}
        <!-- Eyes -->
        ${eyeMarkup}
        <!-- Nose -->
        <path d="M -2 2 Q 8 12 -2 18" fill="none" stroke="#0f172a" stroke-opacity="0.28" stroke-width="4.5" stroke-linecap="round"/>
        <!-- Talking Mouth -->
        ${mouthMarkup}
        ${hairFront}
        ${accessoryMarkup}
      </g>
    </g>
  `;
}

function stripStageDirectionPrefix(raw: string): string {
  return decodeHtmlEntities(String(raw || ''))
    .replace(/\[[^\]]{1,80}\]/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^(?:scene\s*\d+|card\s*\d+|visual\s*:|report\s*:)\s*/i, '')
    .replace(/\s*\((?:educational explainer|news breakdown|top tips|listicle|storytelling|product & tool spotlight)\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isRoboticStageCue(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return !lower || /^(card\s*\d+|scene\s*\d+|short-form draft|presenter|character\s+(explains|introduces|breaks down|wraps|shows))/.test(lower);
}

function deriveDistinctPhrase(sentence: string, fallbackTopic: string): string {
  const clean = stripStageDirectionPrefix(sentence);
  if (!clean) return truncateAtWordBoundary(fallbackTopic, 44);
  const parts = clean.split(/[,:;—–-]\s+/).map((p) => p.trim()).filter(Boolean);
  const fillerRe = /^(first|second|third|fourth|next|then|finally|however|meanwhile|now|today|here|so|plus|also|wait|step\s*\d+|in\s+fact|actually|basically)$/i;
  const meaningful = parts.find((p) => p.split(/\s+/).length >= 2 && !fillerRe.test(p)) || parts.find((p) => !fillerRe.test(p)) || clean;
  const words = meaningful.split(/\s+/).filter(Boolean);
  if (words.length <= 6 && meaningful.length <= 44) return meaningful;
  return truncateAtWordBoundary(words.slice(0, 6).join(' '), 44);
}

export function deriveSceneTeachingContent(
  segment: SceneTimingSegment,
  topic: string,
): {
  headerBadge: string;
  keyTerm: string;
  termExplanation: string;
  relevantExample: string;
} {
  const cleanMain = stripStageDirectionPrefix(segment.main || '');
  const cleanCue = stripStageDirectionPrefix(segment.cue || '');
  const cleanTopic = stripStageDirectionPrefix(topic || 'Key Insight') || 'Key Insight';
  const sentences = cleanMain.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);

  const explicitKeyTerm = stripStageDirectionPrefix(segment.keyTerm || '');
  const motifKeyTerm =
    segment.visualMotif && !/^(tech|science|media|general|summary|intro)$/i.test(segment.visualMotif.trim())
      ? stripStageDirectionPrefix(segment.visualMotif)
      : '';
  const fallbackKeyTerm =
    segment.index > 0 && sentences[0]
      ? deriveDistinctPhrase(sentences[0], cleanTopic)
      : truncateAtWordBoundary(cleanTopic, 44);
  const keyTerm = truncateAtWordBoundary(explicitKeyTerm || motifKeyTerm || fallbackKeyTerm, 44);

  let termExplanation = stripStageDirectionPrefix(segment.termExplanation || '');
  if (!termExplanation) {
    const firstSentence = sentences[0] || cleanMain || cleanTopic;
    termExplanation = truncateAtWordBoundary(firstSentence, 155, firstSentence.length > 155);
  }

  let relevantExample = stripStageDirectionPrefix(segment.relevantExample || '');
  if (!relevantExample) {
    const exampleSentence = sentences.find((s) =>
      /\b(example|for instance|such as|like|e\.g\.|suppose|imagine|means|compare|instead|jaise|matlab|kyunki)\b|\d+%|\$\d+/i.test(s),
    );
    if (exampleSentence && exampleSentence !== termExplanation) {
      relevantExample = truncateAtWordBoundary(exampleSentence, 170, exampleSentence.length > 170);
    } else if (sentences.length > 1) {
      const rest = sentences.slice(1).join(' ');
      relevantExample = truncateAtWordBoundary(rest, 170, rest.length > 170);
    } else if (cleanCue && !isRoboticStageCue(cleanCue) && cleanCue.toLowerCase() !== termExplanation.toLowerCase()) {
      relevantExample = truncateAtWordBoundary(cleanCue, 170, cleanCue.length > 170);
    } else {
      const refSubject = truncateAtWordBoundary(cleanTopic, 58);
      relevantExample = `Real-world takeaway: apply this ${refSubject} step right away to see faster results.`;
    }
  }

  const headerBadge = segment.relevantExample
    ? 'KEY TERM & EXAMPLE'
    : /\b(example|for instance|suppose|imagine|real-world|\d+%|\$\d+)\b/i.test(relevantExample)
      ? 'TERM & EXAMPLE'
      : 'CONCEPT BREAKDOWN';

  return {
    headerBadge,
    keyTerm,
    termExplanation: truncateAtWordBoundary(termExplanation, 165, termExplanation.length > 165),
    relevantExample: truncateAtWordBoundary(relevantExample, 180, relevantExample.length > 180),
  };
}

export function buildCharacterExplainerFrameSvg(params: {
  segment: SceneTimingSegment;
  totalSegments: number;
  topic: string;
  campaignStyle?: string;
  design?: CharacterDesignConfig;
  poseIndex: 0 | 1 | 2 | 3;
  width?: number;
  height?: number;
}): string {
  const width = params.width || 1080;
  const height = params.height || 1920;
  const isLandscape = width > height;
  const design = params.design || DEFAULT_CHARACTER_DESIGN;
  const campaignPreset = detectCampaignVisualPreset(params.campaignStyle, params.segment.index);
  const bgTop = design.bgColor || campaignPreset.bgTop;
  const accent = design.accentColor || campaignPreset.accent;
  const bgBottom = campaignPreset.bgBottom;

  const fallbackActions: CharacterAction[] = ['pointing_board', 'explaining', 'presenting_data', 'thinking', 'thumbs_up'];
  const fallbackEmotions: SceneEmotion[] = ['confident', 'curious', 'excited', 'warm', 'serious'];
  const effectiveAction: CharacterAction = params.segment.action || fallbackActions[params.segment.index % fallbackActions.length];
  const effectiveEmotion: SceneEmotion = params.segment.emotion || fallbackEmotions[params.segment.index % fallbackEmotions.length];

  const teaching = deriveSceneTeachingContent(params.segment, params.topic);
  const sceneCounter = `SCENE ${String(params.segment.index + 1).padStart(2, '0')} / ${String(Math.max(1, params.totalSegments)).padStart(2, '0')}`;
  const actionLabel = effectiveAction
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
  const emotionLabel = effectiveEmotion.replace(/\b\w/g, (c) => c.toUpperCase());
  const moodTag = `${emotionLabel} · ${actionLabel}`;
  const rawCharacterBadge = truncateAtWordBoundary(
    `${design.characterName || 'Alex'}${design.roleTitle ? ` · ${design.roleTitle}` : ''}`,
    30,
  );
  const badgeLine = truncateAtWordBoundary(`${rawCharacterBadge} · ${moodTag}`, 58);
  const pulseWidth = 96 + params.poseIndex * 24;

  if (isLandscape) {
    const termLines = wrapSvgTextLines(teaching.keyTerm, 28, 2);
    const explanationLines = wrapSvgTextLines(teaching.termExplanation, 44, 3);
    const exampleLines = wrapSvgTextLines(teaching.relevantExample, 44, 3);
    const termStartY = 250;
    const explainStartY = termStartY + Math.max(1, termLines.length) * 52 + 16;
    const exampleCardY = 580;

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <defs>
        <linearGradient id="studioBg" x1="0" y1="0" x2="0.8" y2="1">
          <stop offset="0%" stop-color="${escapeXml(bgTop)}" />
          <stop offset="65%" stop-color="${escapeXml(bgBottom)}" />
          <stop offset="100%" stop-color="#04060d" />
        </linearGradient>
        <radialGradient id="stageGlow" cx="76%" cy="54%" r="48%">
          <stop offset="0%" stop-color="${escapeXml(accent)}" stop-opacity="0.22" />
          <stop offset="100%" stop-color="${escapeXml(bgTop)}" stop-opacity="0" />
        </radialGradient>
      </defs>
      <rect width="${width}" height="${height}" fill="url(#studioBg)" />
      <rect width="${width}" height="${height}" fill="url(#stageGlow)" />
      <g stroke="#ffffff" stroke-opacity="0.045" stroke-width="1">
        <line x1="480" y1="0" x2="480" y2="${height}" />
        <line x1="960" y1="0" x2="960" y2="${height}" />
        <line x1="1440" y1="0" x2="1440" y2="${height}" />
        <line x1="0" y1="360" x2="${width}" y2="360" />
        <line x1="0" y1="720" x2="${width}" y2="720" />
      </g>

      <!-- Left Teaching Board (16:9 Wide) -->
      <rect x="76" y="108" width="1100" height="752" rx="28" fill="#090d16" fill-opacity="0.92" stroke="${escapeXml(accent)}" stroke-opacity="0.52" stroke-width="2.5" />
      <rect x="76" y="108" width="1100" height="72" rx="28" fill="${escapeXml(accent)}" fill-opacity="0.14" />
      <circle cx="118" cy="144" r="7" fill="${escapeXml(accent)}" />
      <text x="140" y="153" fill="${escapeXml(accent)}" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="24" font-weight="700" letter-spacing="1.6">${escapeXml(teaching.headerBadge)} · ${escapeXml(sceneCounter)}</text>
      <rect x="980" y="139" width="${pulseWidth}" height="10" rx="5" fill="${escapeXml(accent)}" fill-opacity="0.72" />

      ${termLines.map((line, idx) => `<text x="116" y="${termStartY + idx * 52}" fill="#ffffff" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="46" font-weight="800">${escapeXml(line)}</text>`).join('\n')}
      ${explanationLines.map((line, idx) => `<text x="116" y="${explainStartY + idx * 42}" fill="#cbd5e1" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="32" font-weight="500">${escapeXml(line)}</text>`).join('\n')}

      <rect x="112" y="${exampleCardY}" width="1028" height="224" rx="18" fill="${escapeXml(accent)}" fill-opacity="0.10" stroke="${escapeXml(accent)}" stroke-opacity="0.32" stroke-width="1.5" />
      <rect x="112" y="${exampleCardY}" width="10" height="224" rx="5" fill="${escapeXml(accent)}" />
      <text x="144" y="${exampleCardY + 42}" fill="${escapeXml(accent)}" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="22" font-weight="700" letter-spacing="1.5">RELEVANT EXAMPLE</text>
      ${exampleLines.map((line, idx) => `<text x="144" y="${exampleCardY + 88 + idx * 40}" fill="#f8fafc" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="30" font-weight="600">${escapeXml(line)}</text>`).join('\n')}

      <!-- Right Stage Animated Explainer Character -->
      <g transform="translate(1030, -560) scale(0.95)">
        ${buildCharacterIllustrationGroup(design, params.poseIndex, { emotion: effectiveEmotion, action: effectiveAction })}
      </g>
      <rect x="1180" y="882" width="680" height="52" rx="12" fill="#090d16" fill-opacity="0.88" stroke="${escapeXml(accent)}" stroke-opacity="0.45" stroke-width="1.5" />
      <circle cx="1212" cy="908" r="7" fill="${escapeXml(accent)}" />
      <text x="1234" y="916" fill="#e2e8f0" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="20" font-weight="600">${escapeXml(badgeLine)}</text>
    </svg>`;
  }

  const termLines = wrapSvgTextLines(teaching.keyTerm, 24, 2);
  const explanationLines = wrapSvgTextLines(teaching.termExplanation, 38, 3);
  const exampleLines = wrapSvgTextLines(teaching.relevantExample, 38, 3);

  const termStartY = 278;
  const termTextElements = termLines
    .map(
      (line, idx) =>
        `<text x="116" y="${termStartY + idx * 54}" fill="#ffffff" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="44" font-weight="800">${escapeXml(line)}</text>`,
    )
    .join('\n');

  const explainStartY = termStartY + Math.max(1, termLines.length) * 54 + 14;
  const explainTextElements = explanationLines
    .map(
      (line, idx) =>
        `<text x="116" y="${explainStartY + idx * 44}" fill="#cbd5e1" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="33" font-weight="500">${escapeXml(line)}</text>`,
    )
    .join('\n');

  const exampleCardY = 588;
  const exampleTextElements = exampleLines
    .map(
      (line, idx) =>
        `<text x="142" y="${exampleCardY + 86 + idx * 40}" fill="#f8fafc" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="30" font-weight="600">${escapeXml(line)}</text>`,
    )
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920" viewBox="0 0 1080 1920">
    <defs>
      <linearGradient id="studioBg" x1="0" y1="0" x2="0.8" y2="1">
        <stop offset="0%" stop-color="${escapeXml(bgTop)}" />
        <stop offset="65%" stop-color="${escapeXml(bgBottom)}" />
        <stop offset="100%" stop-color="#04060d" />
      </linearGradient>
      <radialGradient id="stageGlow" cx="50%" cy="62%" r="54%">
        <stop offset="0%" stop-color="${escapeXml(accent)}" stop-opacity="0.22" />
        <stop offset="100%" stop-color="${escapeXml(bgTop)}" stop-opacity="0" />
      </radialGradient>
    </defs>

    <!-- Studio Backdrop -->
    <rect width="1080" height="1920" fill="url(#studioBg)" />
    <rect width="1080" height="1920" fill="url(#stageGlow)" />
    <g stroke="#ffffff" stroke-opacity="0.045" stroke-width="1">
      <line x1="180" y1="0" x2="180" y2="1920" />
      <line x1="540" y1="0" x2="540" y2="1920" />
      <line x1="900" y1="0" x2="900" y2="1920" />
      <line x1="0" y1="480" x2="1080" y2="480" />
      <line x1="0" y1="960" x2="1080" y2="960" />
      <line x1="0" y1="1440" x2="1080" y2="1440" />
    </g>

    <!-- Upper-Stage Term & Relevant Example Board -->
    <rect x="72" y="148" width="936" height="692" rx="28" fill="#090d16" fill-opacity="0.90" stroke="${escapeXml(accent)}" stroke-opacity="0.52" stroke-width="2.5" />
    <rect x="72" y="148" width="936" height="72" rx="28" fill="${escapeXml(accent)}" fill-opacity="0.14" />
    <line x1="72" y1="220" x2="1008" y2="220" stroke="${escapeXml(accent)}" stroke-opacity="0.30" stroke-width="1.5" />
    <circle cx="114" cy="184" r="7" fill="${escapeXml(accent)}" />
    <text x="134" y="193" fill="${escapeXml(accent)}" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="24" font-weight="700" letter-spacing="1.6">${escapeXml(teaching.headerBadge)} · ${escapeXml(sceneCounter)}</text>
    <rect x="816" y="179" width="${pulseWidth}" height="10" rx="5" fill="${escapeXml(accent)}" fill-opacity="0.72" />

    ${termTextElements}
    ${explainTextElements}

    <!-- Highlighted Relevant Example Card -->
    <rect x="108" y="${exampleCardY}" width="864" height="218" rx="18" fill="${escapeXml(accent)}" fill-opacity="0.10" stroke="${escapeXml(accent)}" stroke-opacity="0.32" stroke-width="1.5" />
    <rect x="108" y="${exampleCardY}" width="10" height="218" rx="5" fill="${escapeXml(accent)}" />
    <text x="142" y="${exampleCardY + 42}" fill="${escapeXml(accent)}" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="22" font-weight="700" letter-spacing="1.5">RELEVANT EXAMPLE</text>
    ${exampleTextElements}

    <!-- Subtle Presenter Stage & Animated Explainer Character -->
    ${buildCharacterIllustrationGroup(design, params.poseIndex, { emotion: effectiveEmotion, action: effectiveAction })}

    <!-- Clean Presenter Identification Bar -->
    <rect x="140" y="1456" width="800" height="52" rx="12" fill="#090d16" fill-opacity="0.86" stroke="${escapeXml(accent)}" stroke-opacity="0.45" stroke-width="1.5" />
    <circle cx="174" cy="1482" r="7" fill="${escapeXml(accent)}" />
    <text x="196" y="1490" fill="#e2e8f0" font-family="DejaVu Sans, Noto Sans, sans-serif" font-size="20" font-weight="600">${escapeXml(badgeLine)}</text>
  </svg>`;
}

export function generateVideoThumbnailPng(params: {
  outputPath: string;
  title: string;
  kicker?: string;
  campaignStyle?: string;
  design?: CharacterDesignConfig;
  aspectRatio?: '16:9' | '9:16';
}): string {
  const isVertical = params.aspectRatio === '9:16';
  const width = isVertical ? 1080 : 1280;
  const height = isVertical ? 1920 : 720;
  const design = params.design || DEFAULT_CHARACTER_DESIGN;
  const preset = detectCampaignVisualPreset(params.campaignStyle, 0);
  const accent = design.accentColor || preset.accent;
  const titleLines = wrapSvgTextLines(params.title || 'AI Creator Video', isVertical ? 18 : 22, 3);
  const kicker = escapeXml((params.kicker || params.campaignStyle || 'FEATURED').toUpperCase().slice(0, 36));

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <defs>
      <linearGradient id="thumbBg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${escapeXml(design.bgColor || preset.bgTop)}" />
        <stop offset="65%" stop-color="${escapeXml(preset.bgBottom)}" />
        <stop offset="100%" stop-color="#030712" />
      </linearGradient>
    </defs>
    <rect width="${width}" height="${height}" fill="url(#thumbBg)" />
    <circle cx="${Math.round(width * 0.8)}" cy="${Math.round(height * 0.48)}" r="${Math.round(height * 0.45)}" fill="${escapeXml(accent)}" fill-opacity="0.16" />
    <rect x="68" y="72" width="${Math.round(width * 0.56)}" height="48" rx="10" fill="${escapeXml(accent)}" fill-opacity="0.18" stroke="${escapeXml(accent)}" stroke-width="2" />
    <text x="92" y="104" fill="${escapeXml(accent)}" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="24" font-weight="800" letter-spacing="1.8">${kicker}</text>
    ${titleLines
      .map(
        (line, idx) =>
          `<text x="68" y="${Math.round(height * (isVertical ? 0.24 : 0.34)) + idx * (isVertical ? 88 : 82)}" fill="#ffffff" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="${isVertical ? 72 : 66}" font-weight="900">${escapeXml(line)}</text>`,
      )
      .join('\n')}
    <g transform="${isVertical ? 'translate(0, 120)' : 'translate(430, -560) scale(0.76)'}">
      ${buildCharacterIllustrationGroup(design, 1)}
    </g>
  </svg>`;

  fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });
  const pngBuf = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: resolveResvgFontOptions(),
  })
    .render()
    .asPng();
  fs.writeFileSync(params.outputPath, pngBuf);
  return params.outputPath;
}

export function generateScenePreviewPngBuffer(params: {
  segment: SceneTimingSegment;
  totalSegments: number;
  topic: string;
  campaignStyle?: string;
  design?: CharacterDesignConfig;
  aspectRatio?: '16:9' | '9:16';
  outputWidth?: number;
}): Buffer {
  const isVertical = params.aspectRatio === '9:16';
  const width = isVertical ? 1080 : 1920;
  const height = isVertical ? 1920 : 1080;
  const svg = buildCharacterExplainerFrameSvg({
    segment: params.segment,
    totalSegments: Math.max(1, params.totalSegments),
    topic: params.topic,
    campaignStyle: params.campaignStyle,
    design: params.design || DEFAULT_CHARACTER_DESIGN,
    poseIndex: 1,
    width,
    height,
  });
  return Buffer.from(
    new Resvg(svg, {
      fitTo: { mode: 'width', value: params.outputWidth || (isVertical ? 360 : 640) },
      font: resolveResvgFontOptions(),
    })
      .render()
      .asPng(),
  );
}

export async function generateSynchronizedSceneVisuals(params: {
  workDir: string;
  topic: string;
  title?: string;
  campaignStyle?: string;
  presenterMode?: 'auto' | 'character_only' | 'photo_first';
  characterDesign?: CharacterDesignConfig;
  segments: SceneTimingSegment[];
  width?: number;
  height?: number;
  fetchFn?: typeof fetch;
  enableExternalPhotoSearch?: boolean;
  onSceneProgress?: (done: number, total: number, sourceType: string) => void;
}): Promise<RenderedSceneVisual[]> {
  fs.mkdirSync(params.workDir, { recursive: true });
  const width = params.width || 1080;
  const height = params.height || 1920;
  const preferLandscape = width > height;
  const fetchFn = params.fetchFn || fetch;
  const allowExternal = params.enableExternalPhotoSearch !== false;
  const presenterMode = params.presenterMode || 'auto';
  const characterDesign = params.characterDesign || DEFAULT_CHARACTER_DESIGN;
  const segments = params.segments.length > 0
    ? params.segments
    : [{ index: 0, start: 0, end: 10, main: params.title || params.topic, cue: params.topic }];

  const usedUrls = new Set<string>();
  const photoMap = new Map<number, { dataUri: string; source: 'openverse_photo' | 'wikimedia_photo'; query: string; label: string }>();

  // Only search external photos when the scene genuinely wants a concrete real-world photo;
  // explanatory/term/example scenes or ungrounded queries cleanly route to the animated character explainer.
  if (allowExternal && presenterMode !== 'character_only') {
    const photoEligibleSegments = segments.filter((seg) => {
      if (presenterMode === 'photo_first') return true;
      const q = buildSceneSearchQuery(seg, params.topic);
      return !isConceptualExplanatoryScene(seg, q);
    });

    await Promise.all(
      photoEligibleSegments.map(async (seg) => {
        const q = buildSceneSearchQuery(seg, params.topic);
        const label = (seg.visualMotif || q).slice(0, 34);
        const [openverseCands, wikiCands] = await Promise.all([
          searchOpenversePhotos(q, fetchFn),
          searchWikimediaPhotos(q, fetchFn),
        ]);
        let rankedCandidates = rankPhotoCandidates([...openverseCands, ...wikiCands], q, params.topic, preferLandscape).filter(
          (cand) => isPhotoCandidateRelevant(cand, q, params.topic),
        );
        if (rankedCandidates.length === 0) {
          const fallbackQuery = buildSceneSearchQuery(
            { ...seg, imageSearchQuery: `${params.topic} ${seg.visualMotif || seg.keyTerm || ''}` },
            params.topic,
          );
          if (fallbackQuery && fallbackQuery !== q) {
            const [ov2, wk2] = await Promise.all([
              searchOpenversePhotos(fallbackQuery, fetchFn),
              searchWikimediaPhotos(fallbackQuery, fetchFn),
            ]);
            rankedCandidates = rankPhotoCandidates([...ov2, ...wk2], fallbackQuery, params.topic, preferLandscape).filter(
              (cand) => scorePhotoCandidate(cand, fallbackQuery, params.topic, preferLandscape) >= 12,
            );
          }
        }
        for (const cand of rankedCandidates) {
          if (usedUrls.has(cand.url)) continue;
          usedUrls.add(cand.url);
          const downloaded = await downloadPhotoBuffer(cand.url, fetchFn, 4500);
          if (downloaded) {
            photoMap.set(seg.index, {
              dataUri: `data:${downloaded.mime};base64,${downloaded.buffer.toString('base64')}`,
              source: cand.source,
              query: q,
              label,
            });
            return;
          }
        }
      }),
    );
  }

  const visuals: RenderedSceneVisual[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const q = buildSceneSearchQuery(seg, params.topic);
    const label = (seg.visualMotif || q).slice(0, 34);
    const photo = photoMap.get(seg.index);

    if (photo) {
      const svg = buildPhotoSceneSvgFrame({
        segmentIndex: seg.index,
        campaignStyle: params.campaignStyle,
        photoDataUri: photo.dataUri,
        width,
        height,
      });
      const pngBuf = new Resvg(svg, {
        fitTo: { mode: 'width', value: width },
        font: resolveResvgFontOptions(),
      })
        .render()
        .asPng();
      const outPath = path.join(params.workDir, `scene-${String(i).padStart(2, '0')}.png`);
      fs.writeFileSync(outPath, pngBuf);

      visuals.push({
        index: i,
        start: seg.start,
        end: seg.end,
        imagePath: outPath,
        sourceType: photo.source,
        query: q,
        label,
      });
      params.onSceneProgress?.(i + 1, segments.length, photo.source);
    } else {
      // No stock photo needed or matched -> animated 4-frame explainer character explains details clearly
      const framePaths: string[] = [];
      const resvgFont = resolveResvgFontOptions();
      for (const pose of [0, 1, 2, 3] as const) {
        const frameSvg = buildCharacterExplainerFrameSvg({
          segment: seg,
          totalSegments: segments.length,
          topic: params.topic,
          campaignStyle: params.campaignStyle,
          design: characterDesign,
          poseIndex: pose,
          width,
          height,
        });
        const frameBuf = new Resvg(frameSvg, {
          fitTo: { mode: 'width', value: width },
          font: resvgFont,
        })
          .render()
          .asPng();
        const frameOut = path.join(params.workDir, `scene-${String(i).padStart(2, '0')}-f${pose}.png`);
        fs.writeFileSync(frameOut, frameBuf);
        framePaths.push(frameOut);
      }

      visuals.push({
        index: i,
        start: seg.start,
        end: seg.end,
        imagePath: framePaths[0],
        framePaths,
        sourceType: 'character_explainer',
        query: q,
        label: characterDesign.characterName || 'Character Explainer',
      });
      params.onSceneProgress?.(i + 1, segments.length, 'character_explainer');
    }
  }

  return visuals;
}
