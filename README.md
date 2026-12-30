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

To install first, run `sudo bash install-node.sh --force`. Enter a node ID
and press Enter at the secret prompt to generate a key. The installer prints
the registration template and a command to read the key privately. Submit
the completed body as a super admin in Swagger using
`POST /api/v3/admin/world-servers/nodes`. Use the node's real public IPv4.
The daemon retries automatically. The default UDP range is 30000–31999
with five server slots. Set `GAME_PORT_START`, `GAME_PORT_END` and
`NODE_MAX_SERVERS` via sudo to override these values.

For a registered node, enter the node ID and secret from the Admin Panel. The installer verifies the
registered public IPv4 and downloads the UDP range, server limit, and engine
image over HTTPS. Confirm SSH access when prompted. For a custom SSH port
use `sudo SSH_PORT=2222 bash install-node.sh`.

The installer supports Debian and Ubuntu, installs Docker when necessary,
pre-pulls the daemon and world-server images, configures the restricted daemon
and UDP firewall rules, and starts the daemon with outbound heartbeats enabled.
It also maintains a configurable pool of running Godot server processes. Those
processes initialize the engine and core services, then wait for an authenticated
world assignment from the daemon.
The daemon receives commands and returns results through outbound HTTPS on
TCP 443. Its local health probe listens on loopback TCP 18443. The host
firewall permits SSH and the configured game UDP range. A systemd timer
anonymously pulls new images every five minutes,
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

The local API is served under `/api` and provides health, port
allocation, container lifecycle, status, and log endpoints. All control-plane
requests use the node's bearer secret. `/api/health` is the only unauthenticated
endpoint and contains no sensitive configuration.

## Security notes

- Deploy the updated backend to Core and all regions before using the new
  installer. Existing installations retain their local TLS health probe.
  Close any old inbound daemon rule at the provider firewall after upgrading.
- Use the same WORLD_NODE_SECRET_ENCRYPTION_KEY and shared MySQL on every API
  and Core. Use a shared CORE_REDIS_URL for commands and readiness events.
- Set NODE_TRUSTED_PROXY_IPS to the exact Nginx socket peer seen by Bun on
  each host. For Docker this is usually the host bridge gateway. Nginx must
  overwrite X-Real-IP and accept CF-Connecting-IP only from Cloudflare.
  Keep the backend listener private and handle node routes at the receiving API.
- Core schedules rotations. The daemon saves a pending key from its heartbeat
  response and confirms it on the following heartbeat. The old key is accepted
  for local daemon calls during the grace period only.
- Expose only the configured UDP game-port range to players.
- Keep `/etc/brickverse/node.env` root-only and rotate the node through the
  Admin Panel if its secret is exposed. Normal secrets rotate automatically;
  the daemon persists current and grace-period credentials in its protected
  `/app/data` volume.
- Drain a node before engine updates or removal.
