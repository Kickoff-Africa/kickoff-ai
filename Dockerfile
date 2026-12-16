FROM node:24-bookworm-slim

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --include=dev
RUN npx playwright install --with-deps chromium

COPY . .
RUN npm run build \
    && npm prune --omit=dev \
    && chown -R node:node /app /ms-playwright

USER node

EXPOSE 3000

CMD ["sh", "-c", "node dist/migrate.js && exec node dist/index.js"]
