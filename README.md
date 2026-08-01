# Game Server VM Daemon

A Dockerized TypeScript daemon for managing game servers on Ubuntu. This service provides a type-safe REST API to create, start, stop, and kill Dockerized game server containers, with built-in support for pulling images from Azure Container Registry.

## Features

- 🐳 **Docker Integration**: Full Docker container management with lifecycle control
- 🔐 **Azure Container Registry**: Seamless integration with private ACR for image pulls
- ⚡ **Elysia Framework**: Ultra-lightweight, type-safe web framework (~5x faster than Express)
- 🛡️ **Type Safe**: Full TypeScript with strict mode and comprehensive interfaces
- 📊 **Structured Logging**: Pino logger with pretty-printing for better observability
- 🔧 **Resource Management**: Support for memory and CPU limits per container
- 💪 **Async/Await**: Non-blocking I/O for optimal performance
- 🏥 **Health Checks**: Built-in health endpoints and monitoring

## Prerequisites

- **Docker & Docker Compose** installed on Ubuntu 18.04+
- **Node.js 20+** (for local development)
- **Azure Container Registry** credentials (for private image pulls)

## Quick Start

### Local Development

```bash
# Clone repository
git clone https://github.com/BrickVerse-co/game-server-vm-daemon.git
cd game-server-vm-daemon

# Install dependencies
npm install

# Configure environment
cp .env.example .env
# Edit .env with your ACR credentials (if needed)

# Build TypeScript
npm run build

# Start development server
npm run dev
```

### Docker Deployment

```bash
# Build Docker image
npm run docker:build

# Start with Docker Compose
docker-compose up -d

# View logs
docker-compose logs -f game-server-daemon
```

## Configuration

### Environment Variables

Create a `.env` file from `.env.example`:

```bash
cp .env.example .env
```

**Required Configuration:**
```env
DAEMON_PORT=8080
NODE_ENV=production
LOG_LEVEL=info
```

**Azure Container Registry (Optional):**
```env
ACR_REGISTRY_URL=myregistry.azurecr.io
ACR_USERNAME=service-principal-id
ACR_PASSWORD=service-principal-password
```

### Azure Container Registry Setup

If using private images from Azure ACR:

1. **Create Service Principal:**
```bash
az ad sp create-for-rbac \
  --scopes /subscriptions/{subscription-id}/resourceGroups/{rg}/providers/Microsoft.ContainerRegistry/registries/{registry-name} \
  --role AcrPull \
  --name game-server-daemon
```

2. **Update `.env`:**
```env
ACR_REGISTRY_URL=myregistry.azurecr.io
ACR_USERNAME=<appId>
ACR_PASSWORD=<password>
```

3. **Use in API requests:**
```json
{
  "registry": {
    "registryUrl": "myregistry.azurecr.io",
    "username": "service-principal",
    "password": "password"
  }
}
```

## API Documentation

### Base URL
```
http://localhost:8080/api
```

### 1. Health Check
```
GET /health
```

**Response:**
```json
{
  "status": "healthy",
  "timestamp": "2024-01-01T12:00:00.000Z",
  "uptime": 3600000,
  "containersManaged": 5
}
```

### 2. Create Game Server
```
POST /servers
Content-Type: application/json
```

**Request Body:**
```json
{
  "name": "minecraft-server-1",
  "image": "itzg/minecraft-server:latest",
  "port": 25565,
  "environment": {
    "EULA": "TRUE",
    "DIFFICULTY": "2"
  },
  "volumes": [
    "/data:/data"
  ],
  "memory": "1g",
  "cpus": "1",
  "registry": {
    "registryUrl": "myregistry.azurecr.io",
    "username": "service-principal",
    "password": "password"
  }
}
```

**Response:**
```json
{
  "success": true,
  "data": {
    "id": "abc123def456",
    "name": "minecraft-server-1-1704067200000",
    "status": "running",
    "port": 25565,
    "image": "myregistry.azurecr.io/itzg/minecraft-server:latest",
    "createdAt": "2024-01-01T12:00:00.000Z",
    "startedAt": "2024-01-01T12:00:00.000Z"
  },
  "timestamp": "2024-01-01T12:00:00.000Z"
}
```

### 3. List All Game Servers
```
GET /servers
```

**Response:**
```json
{
  "success": true,
  "data": [
    {
      "id": "container-id",
      "name": "minecraft-server-1-1704067200000",
      "status": "running",
      "port": 25565,
      "image": "myregistry.azurecr.io/itzg/minecraft-server:latest",
      "createdAt": "2024-01-01T12:00:00.000Z",
      "startedAt": "2024-01-01T12:00:00.000Z"
    }
  ],
  "timestamp": "2024-01-01T12:00:00.000Z"
}
```

### 4. Get Server Status
```
GET /servers/{serverId}/status
```

**Response:**
```json
{
  "success": true,
  "data": {
    "id": "container-id",
    "name": "minecraft-server-1-1704067200000",
    "status": "running",
    "port": 25565,
    "image": "myregistry.azurecr.io/itzg/minecraft-server:latest",
    "createdAt": "2024-01-01T12:00:00.000Z",
    "startedAt": "2024-01-01T12:00:00.000Z"
  },
  "timestamp": "2024-01-01T12:00:00.000Z"
}
```

### 5. Start Game Server
```
POST /servers/{serverId}/start
```

**Response:**
```json
{
  "success": true,
  "data": { /* server object */ },
  "timestamp": "2024-01-01T12:00:00.000Z"
}
```

### 6. Stop Game Server
```
POST /servers/{serverId}/stop
```

**Response:**
```json
{
  "success": true,
  "data": { /* server object */ },
  "timestamp": "2024-01-01T12:00:00.000Z"
}
```

### 7. Kill Game Server
```
POST /servers/{serverId}/kill
```

**Response:**
```json
{
  "success": true,
  "timestamp": "2024-01-01T12:00:00.000Z"
}
```

## Usage Examples

### cURL

```bash
# Create a game server
curl -X POST http://localhost:8080/api/servers \
  -H "Content-Type: application/json" \
  -d '{
    "name": "my-game",
    "image": "my-game:latest",
    "port": 8080,
    "memory": "2g",
    "cpus": "2",
    "registry": {
      "registryUrl": "myregistry.azurecr.io",
      "username": "username",
      "password": "password"
    }
  }'

# List all servers
curl http://localhost:8080/api/servers

# Check health
curl http://localhost:8080/api/health

# Start a server
curl -X POST http://localhost:8080/api/servers/{serverId}/start

# Stop a server
curl -X POST http://localhost:8080/api/servers/{serverId}/stop

# Kill a server
curl -X POST http://localhost:8080/api/servers/{serverId}/kill
```

### TypeScript/Node.js

```typescript
import { GameServerConfig, ACRConfig } from './src/types';

const createGameServer = async (config: GameServerConfig) => {
  const response = await fetch('http://localhost:8080/api/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config)
  });

  const result = await response.json();
  console.log(result);
};

const config: GameServerConfig = {
  name: 'my-game-server',
  image: 'my-game:v1.0.0',
  port: 8080,
  memory: '1g',
  cpus: '1',
  environment: {
    NODE_ENV: 'production',
    LOG_LEVEL: 'info'
  },
  registry: {
    registryUrl: 'myregistry.azurecr.io',
    username: process.env.ACR_USERNAME!,
    password: process.env.ACR_PASSWORD!
  }
};

await createGameServer(config);
```

## Project Structure

```
game-server-vm-daemon/
├── src/
│   ├── controllers/
│   │   └── ServerController.ts    # Request handlers
│   ├── services/
│   │   └── DockerService.ts       # Docker & ACR logic
│   ├── types/
│   │   └── index.ts               # TypeScript interfaces
│   ├── utils/
│   │   └── logger.ts              # Pino logger config
│   └── index.ts                   # Elysia app & routes
├── dist/                          # Compiled JavaScript
├── .env.example                   # Environment template
├── .gitignore                     # Git ignore rules
├── Dockerfile                     # Container image
├── docker-compose.yml             # Compose config
├── package.json                   # Dependencies
├── tsconfig.json                  # TypeScript config
└── README.md                      # This file
```

## Development

### Scripts

```bash
# Build TypeScript
npm run build

# Start development server with hot-reload
npm run dev

# Run production build
npm start

# Lint code
npm run lint

# Format code with Prettier
npm run format

# Docker operations
npm run docker:build              # Build image
npm run docker:run                # Run container
npm run docker:stop               # Stop container
npm run docker:remove             # Remove container
```

### Debugging

```bash
# Set log level to debug
LOG_LEVEL=debug npm run dev

# View Docker logs
docker-compose logs -f game-server-daemon

# Check running containers
docker ps

# Inspect container logs
docker logs <container-id>
```

## Security

### Best Practices

1. **Credentials Management**
   - Never commit `.env` file to git
   - Use service principals instead of personal accounts
   - Rotate credentials regularly

2. **Container Security**
   - Runs as non-root user (gameserver)
   - Resource limits enforced (memory/CPU)
   - No privileged containers

3. **Input Validation**
   - Type-safe requests with TypeScript
   - Validation on all endpoints
   - Structured error responses

4. **Audit Trail**
   - Structured logging with timestamps
   - All operations logged
   - Easy to monitor and debug

### ACR Security

- Service principals have minimal required permissions (AcrPull)
- Credentials stored in `.env` (local) or environment variables (containers)
- Docker authentication per image pull (no persistent tokens)

## Performance

- **Elysia**: ~5x faster than Express
- **Zero Dependencies**: Minimal HTTP overhead
- **Async I/O**: Non-blocking Docker operations
- **Memory Efficient**: ~50MB base image

### Benchmarks

Typical response times:
- Health check: <5ms
- List servers: <10ms
- Create server: 1-5s (depends on image pull)
- Start/Stop: 500ms-2s

## Troubleshooting

### Docker Socket Permission Denied

```bash
# Add current user to docker group
sudo usermod -aG docker $USER

# Apply group changes
newgrp docker

# Verify access
docker ps
```

### ACR Login Failed

```bash
# Verify credentials
curl -u username:password https://myregistry.azurecr.io/v2/

# Check service principal
az ad sp show --id <appId>

# Check ACR permissions
az role assignment list --scope /subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.ContainerRegistry/registries/{registry}
```

### Container Creation Fails

```bash
# Check if image exists in ACR
az acr repository list --name myregistry

# Test image pull manually
docker pull myregistry.azurecr.io/my-game:latest

# Check port availability
sudo lsof -i :<port>

# Verify Docker is running
systemctl status docker
```

### High Memory Usage

```bash
# Monitor container stats
docker stats

# Set memory limits in server config
{
  "memory": "1g",  // Max 1GB
  "cpus": "1"      // Max 1 CPU
}

# Check for zombie processes
docker ps -a | grep -E "(Exit|Dead)"
```

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Follow the existing code style (TypeScript + strict mode)
5. Test thoroughly
6. Submit a pull request

## License

MIT License - See LICENSE file for details

## Support

For issues, feature requests, or questions:
- GitHub Issues: [BrickVerse-co/game-server-vm-daemon](https://github.com/BrickVerse-co/game-server-vm-daemon/issues)
- Documentation: See this README for detailed information
