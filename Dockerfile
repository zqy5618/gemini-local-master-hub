FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

RUN apk add --no-cache tini

WORKDIR /app

COPY hub/package.json hub/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY hub/server.mjs hub/run-all.mjs hub/ask-gemini-mcp.mjs hub/local-tools.mjs hub/security-core.mjs hub/oauth2.mjs hub/admin-console.mjs hub/cua-bridge.mjs hub/devtools-bridge.mjs hub/mcp-hub.mjs hub/doctor.mjs hub/winrt-ocr.ps1 hub/template-match.ps1 hub/win32-desktop.ps1 hub/gemini-action.ps1 hub/gemini-macos-ax.js hub/config.example.json hub/tunnel-config.example.yml ./
COPY hub/lib ./lib
COPY hub/tools ./tools

RUN mkdir -p /home/node/.gemini-local-master-hub && chown -R node:node /home/node/.gemini-local-master-hub && chmod 700 /home/node/.gemini-local-master-hub

USER node

ENV GEMINI_HUB_DATA_DIR=/home/node/.gemini-local-master-hub
ENV MCP_TRANSPORT=stdio

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/app/server.mjs", "--stdio"]
