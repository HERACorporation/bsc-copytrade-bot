# Railway finds this file in the repo root and builds the service with it (no setting needed).
# The code is the same as the Cloudflare Worker: src/ is copied unchanged, railway/ is the thin Node wrapper
# (a timer instead of the cron triggers, a SQLite file instead of D1).
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

# Dependencies first, so a change in the code alone reuses the cached layer.
# Node >= 22.18 runs the .ts files directly: there is no build step, and TypeScript / wrangler are not needed.
# Only viem (the signer of the live mode) is installed.
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY railway ./railway
COPY migrations ./migrations

# Runs as root on purpose: a Railway Volume is mounted owned by root, and another user could not write the database file there.
CMD ["node", "--disable-warning=ExperimentalWarning", "railway/server.ts"]
