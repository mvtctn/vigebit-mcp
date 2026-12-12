FROM node:20-alpine
WORKDIR /app
COPY package.json LICENSE README.md server.json ./
COPY bin ./bin
COPY dist ./dist
USER node
ENTRYPOINT ["node", "/app/bin/vigebit-mcp.mjs"]
