# One attester, for hosting: the service bundled into a single Node file, run as an unprivileged user. Each attester is
# its own container with its own key and its own two Ethereum providers. Build from the repository root:
#   docker build -f protocol/gateway/attester/Dockerfile -t bitkoko-attester .
# Run with a volume at /data holding attester.json (see attester.mainnet.example.json), its key file (mode 0600, made
# with `node attester.mjs keygen /data/attester-key.json`), and room for its logs. Put TLS in front (the host's proxy).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/migration src/migration
COPY protocol/gateway/attester protocol/gateway/attester
RUN npx esbuild protocol/gateway/attester/main.ts --bundle --platform=node --target=node22 --format=esm \
      --outfile=dist/attester.mjs "--banner:js=import { createRequire } from 'module'; const require = createRequire(import.meta.url);"

FROM node:22-slim
WORKDIR /app
COPY --from=build /app/dist/attester.mjs .
USER node
EXPOSE 8787
CMD ["node", "attester.mjs", "serve", "/data/attester.json"]
