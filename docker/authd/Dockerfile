# authd (docs/dsh_specs/dsh-login.md). Build context: the repository root.
FROM node:24.22.3-bookworm-slim
WORKDIR /app
COPY docker/authd/package.json docker/authd/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY docker/authd/authd.mjs ./
COPY docker/authd/schema ./schema
USER node
EXPOSE 8090
CMD ["node", "authd.mjs"]
