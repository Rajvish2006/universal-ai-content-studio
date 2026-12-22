export const ROUTING_MODES = [
  'intelligent',
  'gemini_only',
  'ollama_preferred',
  'ollama_only',
];

const LEGACY_ROUTING_MODE_MAP = {
  ollama_first: 'ollama_preferred',
  cloud_only: 'gemini_only',
  local_only: 'ollama_only',
  hybrid: 'intelligent',
};

export const ROUTING_MODE_OPTIONS = [
  { value: 'intelligent', label: 'Intelligent Cloud-First (Gemini primary)' },
  { value: 'gemini_only', label: 'Gemini Cloud Only (recommended)' },
  { value: 'ollama_preferred', label: 'Legacy Ollama Preferred (with Gemini fallback)' },
  { value: 'ollama_only', label: 'Legacy Ollama Only (local/dev only)' },
];

export function normalizeRoutingMode(raw, fallback = 'intelligent') {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim().toLowerCase();
  if (ROUTING_MODES.includes(clean)) return clean;
  if (Object.prototype.hasOwnProperty.call(LEGACY_ROUTING_MODE_MAP, clean)) {
    return LEGACY_ROUTING_MODE_MAP[clean];
  }
  return fallback;
}
