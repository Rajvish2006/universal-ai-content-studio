export const ROUTING_MODES = [
  'intelligent',
  'gemini_only',
  'ollama_preferred',
  'ollama_only',
] as const;

export type RoutingMode = (typeof ROUTING_MODES)[number];

const LEGACY_ROUTING_MODE_MAP: Record<string, RoutingMode> = {
  ollama_first: 'ollama_preferred',
  cloud_only: 'gemini_only',
  local_only: 'ollama_only',
  hybrid: 'intelligent',
};

export function isValidRoutingModeInput(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const clean = raw.trim().toLowerCase();
  return (
    (ROUTING_MODES as readonly string[]).includes(clean) ||
    Object.prototype.hasOwnProperty.call(LEGACY_ROUTING_MODE_MAP, clean)
  );
}

export function normalizeRoutingMode(
  raw: unknown,
  fallback: RoutingMode = 'intelligent',
): RoutingMode {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim().toLowerCase();
  if ((ROUTING_MODES as readonly string[]).includes(clean)) {
    return clean as RoutingMode;
  }
  if (Object.prototype.hasOwnProperty.call(LEGACY_ROUTING_MODE_MAP, clean)) {
    return LEGACY_ROUTING_MODE_MAP[clean];
  }
  return fallback;
}

export function describeRoutingMode(mode: RoutingMode): string {
  switch (mode) {
    case 'gemini_only':
      return 'Gemini Cloud Only (recommended for cloud operation)';
    case 'ollama_only':
      return 'Legacy Local Ollama Only (requires ENABLE_LEGACY_OLLAMA=true)';
    case 'ollama_preferred':
      return 'Legacy Local Ollama Preferred (with Gemini Cloud fallback)';
    case 'intelligent':
    default:
      return 'Intelligent Cloud-First (Gemini primary, optional legacy Ollama)';
  }
}
