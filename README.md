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
The installer generates a TLS certificate for the registered public IPv4.
The first authenticated HTTPS heartbeat registers that certificate in MySQL.
Keep the certificate, private key and node-auth.json together in
/var/lib/brickverse-daemon across upgrades. Compose installations must supply
node.crt and node.key in ./data, readable by UID 10001.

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

- Include every regional API and Core egress IPv4 in the TCP 18443 allowlist.
- Set WORLD_NODE_DAEMON_PORT=18443 on the backend. Existing installations
  need the new port in the firewall, node.env and updater health probe.
  The installer applies a default-deny firewall. Add explicit rules for
  other services that need inbound access before confirming the firewall.
- Use the same WORLD_NODE_SECRET_ENCRYPTION_KEY and shared MySQL on every API
  and Core. Use a shared CORE_REDIS_URL for readiness events across regions.
- Set NODE_TRUSTED_PROXY_IPS to the exact Nginx socket peer seen by Bun on
  each host. For Docker this is usually the host bridge gateway. Nginx must
  overwrite X-Real-IP and accept CF-Connecting-IP only from Cloudflare.
  Keep the backend listener private and handle node routes at the receiving API.
- Core schedules rotations. The daemon saves a pending key from its heartbeat
  response and confirms it on the following heartbeat. The old key is accepted
  for inbound daemon calls during the grace period only.
- Expose only the configured UDP game-port range to players.
- Keep `/etc/brickverse/node.env` root-only and rotate the node through the
  Admin Panel if its secret is exposed. Normal secrets rotate automatically;
  the daemon persists current and grace-period credentials in its protected
  `/app/data` volume.
- Drain a node before engine updates or removal.
