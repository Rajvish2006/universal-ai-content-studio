import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';
import { Resvg } from '@resvg/resvg-js';
import { config } from '../config.ts';
import { assertSafeExternalHttpUrl } from '../security.ts';

export interface SceneTimingSegment {
  index: number;
  start: number;
  end: number;
  main: string;
  cue: string;
  imageSearchQuery?: string;
  visualMotif?: string;
}

export interface RenderedSceneVisual {
  index: number;
  start: number;
  end: number;
  imagePath: string;
  sourceType: 'openverse_photo' | 'wikimedia_photo' | 'gemini_svg' | 'motif_svg';
  query: string;
  label: string;
}

interface PhotoCandidate {
  url: string;
  title: string;
  source: 'openverse_photo' | 'wikimedia_photo';
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'about', 'what', 'when',
  'how', 'why', 'who', 'where', 'will', 'have', 'just', 'more', 'most', 'very', 'here', 'there',
  'scene', 'visual', 'show', 'card', 'clip', 'video', 'short', 'shorts', 'reel', 'reels', 'camera',
  'close', 'shot', 'wide', 'angle', 'explains', 'wraps', 'cleanly', 'text', 'overlay',
]);

function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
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
  return merged.join(' ') || 'modern technology studio';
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
    const res = await fetchFn(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'UniversalAIContentStudio/1.0 (+https://ai.studio)',
        Accept: 'application/json',
      },
    });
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
      const res = await fetchFn(parsed.toString(), {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'UniversalAIContentStudio/1.0',
          Accept: 'image/jpeg,image/png,*/*',
        },
      });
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
  const endpoint = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query)}&page_size=6&mature=false`;
  const data = (await fetchJsonWithTimeout(endpoint, fetchFn, 3500)) as {
    results?: Array<{ url?: string; thumbnail?: string; title?: string; width?: number; height?: number; filetype?: string }>;
  } | null;
  if (!data?.results) return [];
  const candidates: PhotoCandidate[] = [];
  for (const r of data.results) {
    const rawUrl = String(r.url || r.thumbnail || '').trim();
    const lowerUrl = rawUrl.toLowerCase();
    const ft = String(r.filetype || '').toLowerCase();
    if (!rawUrl.startsWith('https://')) continue;
    if (ft.includes('svg') || ft.includes('gif') || lowerUrl.endsWith('.svg') || lowerUrl.endsWith('.gif')) continue;
    if ((r.width && r.width < 320) && !r.thumbnail) continue;
    candidates.push({
      url: rawUrl,
      title: String(r.title || query).slice(0, 60),
      source: 'openverse_photo',
    });
  }
  return candidates;
}

async function searchWikimediaPhotos(query: string, fetchFn: typeof fetch): Promise<PhotoCandidate[]> {
  const endpoint = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(query)}&gsrlimit=6&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1280&format=json`;
  const data = (await fetchJsonWithTimeout(endpoint, fetchFn, 3500)) as {
    query?: {
      pages?: Record<string, {
        title?: string;
        imageinfo?: Array<{ thumburl?: string; url?: string; mime?: string; width?: number }>;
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
      title: String(p.title || query).replace(/^File:/i, '').slice(0, 60),
      source: 'wikimedia_photo',
    });
  }
  return candidates;
}

interface MotifTheme {
  bgTop: string;
  bgBottom: string;
  accent: string;
  accentSoft: string;
  motif: 'tech' | 'finance' | 'sports' | 'science' | 'media' | 'global';
}

const SCENE_PALETTES: MotifTheme[] = [
  { bgTop: '#090d16', bgBottom: '#1e1b4b', accent: '#38bdf8', accentSoft: '#818cf8', motif: 'tech' },
  { bgTop: '#0b1320', bgBottom: '#064e3b', accent: '#34d399', accentSoft: '#2dd4bf', motif: 'finance' },
  { bgTop: '#181024', bgBottom: '#4c1d95', accent: '#f472b6', accentSoft: '#a78bfa', motif: 'media' },
  { bgTop: '#1c120d', bgBottom: '#7c2d12', accent: '#fb923c', accentSoft: '#fbbf24', motif: 'sports' },
  { bgTop: '#071422', bgBottom: '#0c4a6e', accent: '#22d3ee', accentSoft: '#38bdf8', motif: 'science' },
  { bgTop: '#131622', bgBottom: '#312e81', accent: '#60a5fa', accentSoft: '#c084fc', motif: 'global' },
];

function detectMotifTheme(query: string, index: number): MotifTheme {
  const q = query.toLowerCase();
  const base = SCENE_PALETTES[index % SCENE_PALETTES.length];
  if (/stock|market|money|finance|crypto|bank|profit|chart|economy|invest|business/.test(q)) {
    return { ...SCENE_PALETTES[1], motif: 'finance' };
  }
  if (/ai|code|software|robot|laptop|chip|gpu|tech|cyber|data|phone|app|server/.test(q)) {
    return { ...SCENE_PALETTES[0], motif: 'tech' };
  }
  if (/cricket|football|sport|stadium|match|goal|athlete|fitness|run|race|car/.test(q)) {
    return { ...SCENE_PALETTES[3], motif: 'sports' };
  }
  if (/space|rocket|science|health|medical|dna|solar|climate|energy|physics/.test(q)) {
    return { ...SCENE_PALETTES[4], motif: 'science' };
  }
  if (/movie|music|anime|game|gaming|creator|camera|studio|news/.test(q)) {
    return { ...SCENE_PALETTES[2], motif: 'media' };
  }
  return base;
}

function buildTopicVectorShapes(motif: MotifTheme['motif'], accent: string, accentSoft: string, seedIdx: number): string {
  const shift = (seedIdx % 3) * 28;
  switch (motif) {
    case 'finance':
      return `
        <g opacity="0.24" stroke="${accent}" stroke-width="4" fill="none">
          <rect x="130" y="640" width="90" height="320" rx="14" fill="${accent}" fill-opacity="0.16"/>
          <rect x="270" y="540" width="90" height="420" rx="14" fill="${accent}" fill-opacity="0.22"/>
          <rect x="410" y="450" width="90" height="510" rx="14" fill="${accent}" fill-opacity="0.28"/>
          <rect x="550" y="340" width="90" height="620" rx="14" fill="${accentSoft}" fill-opacity="0.34"/>
          <rect x="690" y="250" width="90" height="710" rx="14" fill="${accentSoft}" fill-opacity="0.42"/>
          <path d="M120 620 L315 510 L455 430 L595 310 L750 200 L890 160" stroke="${accent}" stroke-width="8" stroke-linecap="round"/>
          <circle cx="890" cy="160" r="18" fill="${accent}"/>
        </g>`;
    case 'tech':
      return `
        <g opacity="0.28" stroke="${accent}" stroke-width="3" fill="none">
          <rect x="260" y="310" width="560" height="560" rx="48" fill="${accent}" fill-opacity="0.08"/>
          <rect x="350" y="400" width="380" height="380" rx="32" stroke="${accentSoft}" stroke-width="4"/>
          <circle cx="540" cy="590" r="110" stroke="${accent}" stroke-width="6" fill="${accent}" fill-opacity="0.14"/>
          <path d="M120 460 H260 M120 590 H260 M120 720 H260 M820 460 H960 M820 590 H960 M820 720 H960" stroke-width="5"/>
          <path d="M400 170 V310 M540 170 V310 M680 170 V310 M400 870 V1010 M540 870 V1010 M680 870 V1010" stroke-width="5"/>
          <circle cx="540" cy="590" r="28" fill="${accentSoft}"/>
        </g>`;
    case 'sports':
      return `
        <g opacity="0.28" stroke="${accent}" stroke-width="5" fill="none">
          <ellipse cx="540" cy="600" rx="420" ry="260" fill="${accent}" fill-opacity="0.08"/>
          <ellipse cx="540" cy="600" rx="260" ry="150" stroke="${accentSoft}"/>
          <circle cx="540" cy="600" r="78" fill="${accent}" fill-opacity="0.22"/>
          <path d="M140 240 L460 510 M940 240 L620 510 M200 190 L480 480 M880 190 L600 480" stroke="${accentSoft}" stroke-width="4" opacity="0.7"/>
        </g>`;
    case 'science':
      return `
        <g opacity="0.28" stroke="${accent}" stroke-width="4" fill="none">
          <circle cx="540" cy="560" r="64" fill="${accent}" fill-opacity="0.25"/>
          <ellipse cx="540" cy="560" rx="370" ry="130" transform="rotate(28 540 560)"/>
          <ellipse cx="540" cy="560" rx="370" ry="130" transform="rotate(-28 540 560)" stroke="${accentSoft}"/>
          <ellipse cx="540" cy="560" rx="140" ry="370"/>
          <circle cx="860" cy="480" r="18" fill="${accentSoft}"/>
          <circle cx="240" cy="650" r="16" fill="${accent}"/>
        </g>`;
    case 'media':
      return `
        <g opacity="0.28" stroke="${accent}" stroke-width="5" fill="none">
          <rect x="170" y="310" width="740" height="500" rx="42" fill="${accent}" fill-opacity="0.09"/>
          <polygon points="470,460 470,660 660,560" fill="${accent}" fill-opacity="0.32"/>
          <circle cx="${300 + shift}" cy="240" r="38" stroke="${accentSoft}"/>
          <circle cx="${780 - shift}" cy="900" r="54" stroke="${accentSoft}"/>
        </g>`;
    default:
      return `
        <g opacity="0.26" stroke="${accent}" stroke-width="4" fill="none">
          <circle cx="540" cy="560" r="320" fill="${accent}" fill-opacity="0.08"/>
          <ellipse cx="540" cy="560" rx="320" ry="120"/>
          <ellipse cx="540" cy="560" rx="140" ry="320" stroke="${accentSoft}"/>
          <line x1="220" y1="560" x2="860" y2="560"/>
        </g>`;
  }
}

async function generateFreeGeminiSceneArtElements(
  segments: SceneTimingSegment[],
  topic: string,
): Promise<Map<number, { svgSnippet: string; palette?: string }>> {
  const out = new Map<number, { svgSnippet: string; palette?: string }>();
  if (!config.geminiApiKey || segments.length === 0) return out;
  try {
    const ai = new GoogleGenAI({
      apiKey: config.geminiApiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const sceneList = segments
      .map((s) => `Scene ${s.index + 1}: query="${s.imageSearchQuery || s.cue || s.main}"`)
      .join('\n');
    const prompt = [
      `Design minimal abstract SVG graphic elements (placed inside a 1080x1920 viewBox center zone y=280..1120) for a short-form video about "${topic}".`,
      sceneList,
      'Return JSON array "scenes" with index (0-based), hex_accent (e.g. "#38bdf8"), and clean_svg_elements (valid raw SVG child elements like <rect>, <circle>, <path>, <polygon> ONLY, no <svg> wrapper, no <script>, no text).',
    ].join('\n');

    const res = await Promise.race([
      ai.models.generateContent({
        model: config.geminiModel || config.geminiAgentModel || 'gemini-2.5-flash',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              scenes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    index: { type: Type.INTEGER },
                    hex_accent: { type: Type.STRING },
                    clean_svg_elements: { type: Type.STRING },
                  },
                  required: ['index', 'hex_accent', 'clean_svg_elements'],
                },
              },
            },
            required: ['scenes'],
          },
        },
      }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Gemini SVG scene timeout')), 6500)),
    ]);
    const parsed = JSON.parse((res.text || '{}').trim()) as {
      scenes?: Array<{ index?: number; hex_accent?: string; clean_svg_elements?: string }>;
    };
    for (const sc of parsed.scenes || []) {
      if (typeof sc.index === 'number' && typeof sc.clean_svg_elements === 'string') {
        const sanitized = sc.clean_svg_elements
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/on\w+\s*=/gi, '')
          .slice(0, 4000);
        if (sanitized.trim()) {
          out.set(sc.index, {
            svgSnippet: sanitized,
            palette: /^#[0-9a-f]{6}$/i.test(String(sc.hex_accent || '')) ? sc.hex_accent : undefined,
          });
        }
      }
    }
  } catch {
    // Non-fatal; fallback vector art is always ready
  }
  return out;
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
  const rotating = SCENE_PALETTES[sceneIndex % SCENE_PALETTES.length];
  return {
    bgTop: rotating.bgTop,
    bgBottom: rotating.bgBottom,
    accent: rotating.accent,
    accentSoft: rotating.accentSoft,
    vignetteStrength: 0.75,
  };
}

function buildSceneSvgFrame(params: {
  segment: SceneTimingSegment;
  totalSegments: number;
  query: string;
  campaignStyle?: string;
  photoDataUri?: string;
  customSvgElements?: string;
  customAccent?: string;
}): string {
  const topicTheme = detectMotifTheme(params.query, params.segment.index);
  const campaignPreset = detectCampaignVisualPreset(params.campaignStyle, params.segment.index);
  const bgTop = params.campaignStyle ? campaignPreset.bgTop : topicTheme.bgTop;
  const bgBottom = params.campaignStyle ? campaignPreset.bgBottom : topicTheme.bgBottom;
  const accent = params.customAccent || (params.campaignStyle ? campaignPreset.accent : topicTheme.accent);
  const accentSoft = params.campaignStyle ? campaignPreset.accentSoft : topicTheme.accentSoft;
  const gradId = `g_${params.segment.index}`;
  const scrimId = `s_${params.segment.index}`;
  const glowId = `glow_${params.segment.index}`;

  // Pure edge-to-edge full-bleed artwork (no static bordered picture frames or frozen scene text)
  // so FFmpeg zoompan + xfade creates genuine smooth motion video choreography.
  const backgroundLayer = params.photoDataUri
    ? `
      <rect width="1080" height="1920" fill="${bgTop}" />
      <image href="${params.photoDataUri}" x="0" y="0" width="1080" height="1920" preserveAspectRatio="xMidYMid slice" />
      <rect width="1080" height="1920" fill="url(#${glowId})" opacity="0.34" />
      <rect width="1080" height="1920" fill="url(#${scrimId})" />
    `
    : `
      <rect width="1080" height="1920" fill="url(#${gradId})" />
      <circle cx="860" cy="340" r="420" fill="${accent}" fill-opacity="0.16" />
      <circle cx="200" cy="1480" r="440" fill="${accentSoft}" fill-opacity="0.14" />
      <circle cx="540" cy="860" r="340" fill="${accent}" fill-opacity="0.09" />
      ${params.customSvgElements || buildTopicVectorShapes(topicTheme.motif, accent, accentSoft, params.segment.index)}
      <rect width="1080" height="1920" fill="url(#${scrimId})" />
    `;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920" viewBox="0 0 1080 1920">
    <defs>
      <linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${bgTop}" />
        <stop offset="55%" stop-color="${bgBottom}" />
        <stop offset="100%" stop-color="#04060d" />
      </linearGradient>
      <radialGradient id="${glowId}" cx="50%" cy="42%" r="70%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.10" />
        <stop offset="100%" stop-color="${bgTop}" stop-opacity="0.85" />
      </radialGradient>
      <linearGradient id="${scrimId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#04060d" stop-opacity="${campaignPreset.vignetteStrength}" />
        <stop offset="20%" stop-color="#04060d" stop-opacity="0.16" />
        <stop offset="68%" stop-color="#04060d" stop-opacity="0.18" />
        <stop offset="100%" stop-color="#04060d" stop-opacity="0.90" />
      </linearGradient>
    </defs>
    ${backgroundLayer}
  </svg>`;
}

export async function generateSynchronizedSceneVisuals(params: {
  workDir: string;
  topic: string;
  title?: string;
  campaignStyle?: string;
  segments: SceneTimingSegment[];
  fetchFn?: typeof fetch;
  enableExternalPhotoSearch?: boolean;
  onSceneProgress?: (done: number, total: number, sourceType: string) => void;
}): Promise<RenderedSceneVisual[]> {
  fs.mkdirSync(params.workDir, { recursive: true });
  const fetchFn = params.fetchFn || fetch;
  const allowExternal = params.enableExternalPhotoSearch !== false;
  const segments = params.segments.length > 0
    ? params.segments
    : [{ index: 0, start: 0, end: 10, main: params.title || params.topic, cue: params.topic }];

  const usedUrls = new Set<string>();
  const photoMap = new Map<number, { dataUri: string; source: 'openverse_photo' | 'wikimedia_photo'; query: string; label: string }>();

  // Fetch distinct synchronous photos in parallel (fast 5-6s cap)
  if (allowExternal) {
    await Promise.all(
      segments.map(async (seg) => {
        const q = buildSceneSearchQuery(seg, params.topic);
        const label = (seg.visualMotif || q).slice(0, 34);
        const [openverseCands, wikiCands] = await Promise.all([
          searchOpenversePhotos(q, fetchFn),
          searchWikimediaPhotos(q, fetchFn),
        ]);
        const candidates = [...openverseCands, ...wikiCands];
        for (const cand of candidates) {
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

  // Any scene without a fetched stock photo can use free-tier Gemini SVG art + topic vector motif
  const missingSegments = segments.filter((s) => !photoMap.has(s.index));
  const aiSvgMap = missingSegments.length > 0 && allowExternal
    ? await generateFreeGeminiSceneArtElements(missingSegments, params.topic)
    : new Map();

  const visuals: RenderedSceneVisual[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const q = buildSceneSearchQuery(seg, params.topic);
    const label = (seg.visualMotif || q).slice(0, 34);
    const photo = photoMap.get(seg.index);
    const aiArt = aiSvgMap.get(seg.index);
    const sourceType: RenderedSceneVisual['sourceType'] = photo
      ? photo.source
      : aiArt
        ? 'gemini_svg'
        : 'motif_svg';

    const svg = buildSceneSvgFrame({
      segment: seg,
      totalSegments: segments.length,
      query: q,
      campaignStyle: params.campaignStyle,
      photoDataUri: photo?.dataUri,
      customSvgElements: aiArt?.svgSnippet,
      customAccent: aiArt?.palette,
    });

    const pngBuf = new Resvg(svg, { fitTo: { mode: 'width', value: 1080 } }).render().asPng();
    const outPath = path.join(params.workDir, `scene-${String(i).padStart(2, '0')}.png`);
    fs.writeFileSync(outPath, pngBuf);

    visuals.push({
      index: i,
      start: seg.start,
      end: seg.end,
      imagePath: outPath,
      sourceType,
      query: q,
      label,
    });
    params.onSceneProgress?.(i + 1, segments.length, sourceType);
  }

  return visuals;
}
