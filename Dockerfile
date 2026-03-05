# Use official Node.js image as base (Alpine for smaller image size)
FROM node:20-alpine AS builder

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY tsconfig.json ./

# Install all dependencies (including devDependencies for build)
RUN npm install

# Copy source code
COPY src ./src

# Build TypeScript
RUN npm run build

# ============================================
# Production stage
# ============================================
FROM node:20-alpine

WORKDIR /app

# Install Docker CLI and curl (needed to manage containers)
RUN apk add --no-cache docker-cli curl

# Copy package files
COPY package*.json ./

# Install dependencies (production only)
RUN npm install --production && npm cache clean --force

# Copy compiled TypeScript from builder
COPY --from=builder /app/dist ./dist

# Create non-root user for security
RUN adduser -D gameserver && \
    chown -R gameserver:gameserver /app

USER gameserver

# Expose API port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:3000/api/health || exit 1

# Start the daemon
CMD ["node", "dist/index.js"]
