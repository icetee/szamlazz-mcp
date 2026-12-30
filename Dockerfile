# Build: TypeScript -> dist/ (the image does not depend on a dist/ built on the host).
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npx tsc && rm -rf dist/__tests__

# Runtime: production dependencies only, runs as the unprivileged "node" user (uid 1000).
FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# stdio mode: the config (~/.szamlazz-mcp) and the PDFs (~/Szamlak). Web mode: /data (state.json).
# Created up front so a volume mounted on them is initialised with the node user as owner.
RUN mkdir -p /home/node/.szamlazz-mcp /home/node/Szamlak /data \
 && chown -R node:node /home/node /data \
 && chmod 700 /home/node/.szamlazz-mcp /data
USER node
# Default: the MCP stdio server; the client starts it and talks over stdin/stdout (docker run -i).
# Web mode (setup page + /mcp over HTTP on port 8080): command node dist/http.js, see examples/web.
EXPOSE 8080
CMD ["node", "dist/index.js"]
