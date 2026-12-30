# Use official Node.js image as base (Alpine for smaller image size)
FROM node:24-alpine AS builder

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY tsconfig.json ./

# Install all dependencies (including devDependencies for build)
RUN npm ci

# Copy source code
COPY src ./src

# Build TypeScript
RUN npm run build

# ============================================
# Production stage
# ============================================
FROM node:24-alpine

WORKDIR /app

# Install Docker CLI and curl (needed to manage containers)
RUN apk add --no-cache docker-cli curl

# Copy package files
COPY package*.json ./

# Install dependencies (production only)
RUN npm ci --omit=dev && npm cache clean --force
RUN node -e "Promise.all([import('@elysiajs/node'), import('srvx')])"

# Copy compiled TypeScript from builder
COPY --from=builder /app/dist ./dist

# Create non-root user for security
RUN adduser -D -u 10001 gameserver && \
	mkdir -p /app/data && \
    chown -R gameserver:gameserver /app

USER gameserver

# Expose API port
EXPOSE 18443

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD scheme=http; if [ -n "$NODE_ID" ]; then scheme=https; fi; curl -kf "$scheme://127.0.0.1:${DAEMON_PORT:-18443}/api/health" || exit 1

# Start the daemon
CMD ["node", "dist/index.js"]
