FROM node:20-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh \
  && mkdir -p /app/data \
  && chown -R node:node /app

ENV PORT=3000 \
    NODE_ENV=production \
    TRUST_PROXY=1

EXPOSE 3000

ENTRYPOINT ["./docker-entrypoint.sh"]
