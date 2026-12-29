FROM oven/bun:1-alpine AS base
ENV NODE_ENV=production
ENV PORT=3000
ENV NEXT_TELEMETRY_DISABLED=1
USER root
RUN apk add --no-cache openssl nodejs npm
WORKDIR /app
RUN chown bun:bun /app
USER bun
COPY --chown=bun:bun package.json package-lock.json ./

FROM base AS build
RUN npm ci --include=dev --no-audit --no-fund
COPY --chown=bun:bun . .
RUN DATABASE_URL=mysql://user:pass@localhost:3306/dummy npm run build
RUN rm -rf .next/cache

FROM base AS dependencies
RUN npm ci --omit=dev --no-audit --no-fund

FROM base AS runtime
COPY --from=dependencies --chown=bun:bun /app/node_modules ./node_modules
COPY --from=build --chown=bun:bun /app/.next ./.next
COPY --from=build --chown=bun:bun /app/dist ./dist
# The custom Bun server resolves @/* through tsconfig, including the generated Prisma client.
COPY --from=build --chown=bun:bun /app/lib ./lib
COPY --from=build --chown=bun:bun /app/service ./service
COPY --from=build --chown=bun:bun /app/tsconfig.json /app/prisma.config.ts ./
COPY --from=build --chown=bun:bun /app/prisma ./prisma
COPY --from=build --chown=bun:bun /app/app/layout.tsx ./app/layout.tsx
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=5 \
  CMD wget -qO- http://127.0.0.1:${PORT}/healthcheck >/dev/null 2>&1 || exit 1
CMD ["bun", "run", "start:bun"]
