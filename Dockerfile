# Igris dashboard. Runs TypeScript directly on Node (no build step).
FROM node:24-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY web ./web
# The decision logs are written here; the app runs as the unprivileged node user.
RUN mkdir logs && chown node:node logs

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    TRUST_PROXY=1
EXPOSE 3000

# Set COINGECKO_API_KEY (and COINGECKO_PLAN) in the host's environment, never in this file.
# Live swaps stay off unless IGRIS_ALLOW_LIVE=1 and AGENT_SECRET_KEY are both set.
USER node
CMD ["node", "src/server.ts"]
