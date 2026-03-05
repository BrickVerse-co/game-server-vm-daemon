# Use official Node.js image as base
FROM node:20-ubuntu

WORKDIR /app

# Install Docker CLI (needed to manage containers)
RUN apt-get update && \
    apt-get install -y docker.io curl && \
    rm -rf /var/lib/apt/lists/*

# Copy package files
COPY package*.json ./

# Install dependencies (production only)
RUN npm ci --production && npm cache clean --force

# Copy TypeScript build output
COPY dist ./dist

# Create non-root user for security
RUN useradd -m -u 1000 gameserver && \
    chown -R gameserver:gameserver /app

USER gameserver

# Expose API port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:3000/api/health || exit 1

# Start the daemon
CMD ["node", "dist/index.js"]
