FROM node:22-alpine

WORKDIR /app

# 仅拷贝运行 Desk Core 边缘中枢与 MCP 所需的最小文件集
COPY package.json server.js assistant.js edge-tts.js qr.js wol.js shared-ui.manifest.json ./
COPY src ./src
COPY public ./public
COPY mcp ./mcp
COPY scripts ./scripts

RUN mkdir -p /app/data && chown -R node:node /app
USER node

ENV NODE_ENV=production \
    DESK_CORE_PORT=8890 \
    DESK_CORE_DATA_DIR=/app/data

EXPOSE 8890

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.DESK_CORE_PORT || 8890) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
