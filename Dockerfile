FROM oven/bun:1.1.38

WORKDIR /app

# Copy package files and lockfile
COPY package.json bun.lock ./

# Install dependencies
RUN bun install

# Copy source code
COPY src ./src

# Copy ambient audio assets
COPY assets ./assets

# Expose WebSocket port
EXPOSE 8002

# Start the server
CMD ["bun", "src/index.ts"]
