
# -----------------------------------------------------------------------------
# Dependencies (production) - installed at repo root (shared imports)
# -----------------------------------------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --legacy-peer-deps --ignore-scripts

# -----------------------------------------------------------------------------
# Runtime (Express API + shared root lib via tsx)
# -----------------------------------------------------------------------------
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000

# Non-root runtime user
RUN addgroup -S nodejs && adduser -S appuser -G nodejs

COPY --from=deps --chown=appuser:nodejs /app/package.json ./package.json
COPY --from=deps --chown=appuser:nodejs /app/node_modules ./node_modules

# Backend source + shared root code imported by backend (e.g. @/lib/server/*)
COPY --chown=appuser:nodejs backend ./backend
COPY --chown=appuser:nodejs lib ./lib
COPY --chown=appuser:nodejs types ./types
COPY --chown=appuser:nodejs tsconfig.json ./tsconfig.json

# Persistent local upload storage (mounted as a volume in Compose)
RUN mkdir -p /app/data/uploads && chown -R appuser:nodejs /app/data/uploads

USER appuser

EXPOSE 4000

# Express binds 0.0.0.0 by default when no host is provided.
CMD ["node_modules/.bin/tsx", "backend/src/index.js"]

