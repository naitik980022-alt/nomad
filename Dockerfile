# Nomad — one container, no browser binary to download, no telemetry.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY bench ./bench
COPY scripts ./scripts
COPY types ./types
COPY assets ./assets
COPY LICENSE README.md ./

# Zero runtime dependencies: nothing to install.
RUN node scripts/check.js

EXPOSE 9222 3000
USER node
CMD ["node", "bin/nomad.js", "serve", "--host", "0.0.0.0", "--port", "9222"]
