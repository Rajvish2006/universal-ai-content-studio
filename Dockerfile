# Universal AI Content Studio — CPU-only, FREE_TIER_ONLY production image
# No GPU drivers, no paid dependencies, non-root runtime user.

FROM node:22-bookworm-slim AS base

ENV FREE_TIER_ONLY=true \
    PORT=3000 \
    DATABASE_PATH=/app/data/studio.db

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      ca-certificates \
      fonts-dejavu-core \
      python3 \
      make \
      g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
COPY scripts/ ./scripts/
RUN npm ci --include=dev

COPY . .
RUN npm run build

ENV NODE_ENV=production

# Create writable data & backup directories owned by the unprivileged node user
RUN mkdir -p /app/data/exports /app/data/assets /app/.backups \
    && chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.ts"]
