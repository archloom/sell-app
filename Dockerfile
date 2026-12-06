# syntax=docker/dockerfile:1
# Sell App image: Node 22 on Debian slim (glibc, so the prebuilt better-sqlite3 and sharp
# binaries work). Data (SQLite db + photos) lives in the /data volume.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
# Build tools only in this stage, in case better-sqlite3 has to compile from source
# (no prebuilt binary for the platform). They are not copied into the final image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# onnxruntime (photo background removal): CPU only, and only the Linux binaries are kept.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm ci --omit=dev && npm cache clean --force \
 && rm -rf node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    BACKUP_DIR=/backups
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
COPY public ./public
COPY models ./models
COPY scripts ./scripts
# Run as the unprivileged "node" user (uid 1000) that ships with the official image.
RUN mkdir -p /data /backups && chown node:node /data /backups
USER node
# No VOLUME instruction: docker-compose.yml declares the volumes, and hosts such as Railway
# attach their own volume at /data.
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
