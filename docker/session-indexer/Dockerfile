FROM node:24.9.0-bookworm-slim
WORKDIR /app
COPY docker/session-indexer/package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY docker/platform/sessions.mjs ./sessions.mjs
COPY docker/session-indexer/indexer.mjs docker/session-indexer/server.mjs docker/session-indexer/001.sql ./
USER node
CMD ["node", "server.mjs"]
