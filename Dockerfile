# Nomad — one container, no browser binary to download, no telemetry.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY bench ./bench
COPY assets ./assets
COPY LICENSE README.md ./

# Zero runtime dependencies: nothing to install.
RUN node --check bin/nomad.js && node --check src/cli.js

EXPOSE 9222 3000
USER node
CMD ["node", "bin/nomad.js", "serve", "--host", "0.0.0.0", "--port", "9222"]
