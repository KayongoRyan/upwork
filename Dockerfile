
# -----------------------------------------------------------------------------
# Dependencies
# -----------------------------------------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps --ignore-scripts

# -----------------------------------------------------------------------------
# Build (Next.js)
# -----------------------------------------------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Next.js production build (uses existing npm run build / custom server setup)
RUN npm run build

# -----------------------------------------------------------------------------
# Production runtime (custom multi-portal server.js)
# -----------------------------------------------------------------------------
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOST=0.0.0.0
ENV CPMIS_BIND_HOST=0.0.0.0
ENV PORTAL_PORTS=3000,3001,3002,3003,3030

# Non-root runtime user
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs

COPY --from=builder --chown=nextjs:nodejs /app/package.json ./package.json
COPY --from=builder --chown=nextjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nextjs:nodejs /app/.next ./.next
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/server.js ./server.js
COPY --from=builder --chown=nextjs:nodejs /app/next.config.ts ./next.config.ts

# Next.js image optimizer writes to .next/cache/images at runtime; create a mountpoint
# so compose can mount a writable tmpfs for that specific path on a read-only rootfs.
RUN mkdir -p /app/.next/cache/images && chown -R nextjs:nodejs /app/.next/cache/images

USER nextjs

EXPOSE 3000 3001 3002 3003 3030

# Preserve the custom server.js startup architecture (5 portal ports).
CMD ["node", "server.js"]

