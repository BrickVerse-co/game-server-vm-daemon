# BrickVerse Game Server Node Daemon

The node daemon manages Dockerized BrickVerse world servers on manually
provisioned dedicated servers and VPS nodes. Images are public and are pulled
anonymously; registry credentials are neither accepted by the API nor stored on
the node.

## Production installation

Create the node in the BrickVerse Admin Panel first. Copy its one-time secret,
then run:

```bash
curl -fsSL https://brickverse.cloud/install-node.sh -o install-node.sh
sudo bash install-node.sh
```

The installer supports Debian and Ubuntu, installs Docker when necessary,
pre-pulls the daemon and world-server images, configures the restricted daemon
and UDP firewall rules, and starts the daemon with outbound heartbeats enabled.
It also maintains a configurable pool of running Godot server processes. Those
processes initialize the engine and core services, then wait for an authenticated
world assignment from the daemon.
The host firewall accepts daemon control traffic only from the configured API
egress CIDRs. A systemd timer anonymously pulls new images every five minutes,
replaces idle warm runtimes after engine updates, and health-checks daemon
updates with automatic rollback.

Each node has one public IPv4 address. World containers bind dynamically
allocated UDP host ports (30000–31999 by default) to the engine's fixed internal
port. The control plane publishes the node hostname through Cloudflare DNS.

## Configuration

See `.env.example`. Production requires `NODE_ID`, `NODE_SECRET`,
`CONTROL_PLANE_URL`, and `WORLD_SERVER_IMAGE`. `GAME_PORT_START` and
`GAME_PORT_END` must match the range configured for the node in the Admin Panel.
`WARM_POOL_SIZE` controls how many idle Godot runtimes the node keeps ready.

## Local development

```bash
npm install
cp .env.example .env
npm run dev
```

The authenticated API is served under `/api` and provides health, port
allocation, container lifecycle, status, and log endpoints. All control-plane
requests use the node's bearer secret. `/api/health` is the only unauthenticated
endpoint and contains no sensitive configuration.

## Security notes

- Restrict TCP 8080 to the BrickVerse API egress address.
- Expose only the configured UDP game-port range to players.
- Keep `/etc/brickverse/node.env` root-only and rotate the node through the
  Admin Panel if its secret is exposed. Normal secrets rotate automatically;
  the daemon persists current and grace-period credentials in its protected
  `/app/data` volume.
- Drain a node before engine updates or removal.
