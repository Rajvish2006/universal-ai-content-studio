import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseAllowedHosts() {
  const hosts = new Set(['localhost', '127.0.0.1']);
  const candidates = [
    process.env.APP_URL || '',
    ...(process.env.CORS_ORIGINS || '').split(','),
  ];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const host = new URL(trimmed).hostname.toLowerCase();
      if (host) hosts.add(host);
    } catch {
      // ignore malformed URL entries
    }
  }
  for (const h of (process.env.VITE_ALLOWED_HOSTS || '').split(',')) {
    const trimmed = h.trim().toLowerCase();
    if (trimmed && trimmed !== '*') hosts.add(trimmed);
  }
  return Array.from(hosts);
}

export default defineConfig({
  root: __dirname,
  publicDir: path.resolve(__dirname, '../public'),
  plugins: [react()],
  css: {
    postcss: path.resolve(__dirname, 'postcss.config.js'),
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: parseAllowedHosts(),
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    sourcemap: false,
  },
});
