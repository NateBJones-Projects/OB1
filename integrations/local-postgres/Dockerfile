# ⚠️ Deployment artifact — NOT used for local dev (local runs the server with `npm start`
# against Homebrew postgresql@17). Builds the Open Brain MCP server as a container image.
FROM node:22-slim

WORKDIR /app

# Install runtime deps against the lockfile (all deps are runtime; no devDependencies)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App source
COPY llm-factory ./llm-factory
COPY server.mjs setup-db.mjs schema.sql ./

ENV PORT=8787
EXPOSE 8787

# Apply schema (idempotent) then start the server. DATABASE_URL must be reachable —
# in compose, depends_on waits for the db healthcheck first.
CMD ["sh", "-c", "node setup-db.mjs && node server.mjs"]
