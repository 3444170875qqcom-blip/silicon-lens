FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json LICENSE README.md ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY bin/ ./bin/
COPY extension/lib/ ./extension/lib/
COPY landing/engine/kicad-pins.js landing/engine/exporter.js ./landing/engine/

ENTRYPOINT ["node", "bin/siliconlens-mcp.mjs"]
