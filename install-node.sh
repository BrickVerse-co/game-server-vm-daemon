#!/usr/bin/env bash
# BrickVerse compute node installer (Debian / Ubuntu, systemd).
set -Eeuo pipefail
umask 077
case "${1:-}" in
  --force) force=true ;;
  "") force=false ;;
  -h|--help)
    echo 'Usage: sudo bash install-node.sh [--force]'
    echo 'Use --force to install before registering the node in Swagger.'
    exit 0 ;;
  *) echo 'Usage: sudo bash install-node.sh [--force]' >&2; exit 2 ;;
esac
[[ $# -le 1 ]] || exit 2
[[ $EUID -eq 0 ]] || { echo 'Run with sudo bash install-node.sh'; exit 1; }
[[ -r /etc/os-release ]] || exit 1
. /etc/os-release
case "$ID" in debian|ubuntu) ;; *) echo 'Supported distributions: Debian and Ubuntu'; exit 1;; esac
command -v systemctl >/dev/null || { echo 'systemd is required'; exit 1; }
exec 3</dev/tty
ask() { local value; read -r -p "$1" value <&3; printf '%s' "$value"; }
fail() { echo "ERROR: $*" >&2; exit 1; }
NAME=game-server-vm-daemon
DAEMON_IMAGE=${DAEMON_IMAGE:-ghcr.io/brickverse-co/game-server-vm-daemon:latest}
CONTROL_PLANE_URL=${CONTROL_PLANE_URL:-https://api.brickverse.gg}
CONTROL_PLANE_URL=${CONTROL_PLANE_URL%/}
NODE_ID=${NODE_ID:-$(ask 'Node ID: ')}
[[ $CONTROL_PLANE_URL =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || fail 'HTTPS API origin required'
[[ $NODE_ID =~ ^[a-z0-9][a-z0-9-]{1,62}$ ]] || fail 'Invalid node ID'
if [[ $force == true ]]; then
  read -r -s -p 'Node secret (press Enter to generate one for Swagger): ' NODE_SECRET <&3; echo
else
  read -r -s -p 'Node secret from the Admin Panel: ' NODE_SECRET <&3; echo
fi
[[ -z $NODE_SECRET && $force == true || $NODE_SECRET =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid node secret'
apt-get update
packages=(ca-certificates nftables python3 iproute2 curl)
command -v docker >/dev/null || packages+=(docker.io)
DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
if [[ $force == true ]]; then
  if [[ -z $NODE_SECRET ]]; then NODE_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))'); fi
  config=$(python3 -c '
import json, sys
lo, hi, maximum, internal, image = sys.argv[1:]
print(json.dumps(dict(portStart=int(lo), portEnd=int(hi), maxServers=int(maximum),
                      internalPort=int(internal), worldImage=image)))
' "${GAME_PORT_START:-30000}" "${GAME_PORT_END:-31999}" "${NODE_MAX_SERVERS:-5}" \
    "${WORLD_SERVER_INTERNAL_PORT:-24221}" "${WORLD_SERVER_IMAGE:-ghcr.io/brickverse-co/world-server:latest}")
else
  # Pass the secret through stdin so it never appears in the curl argument list.
  config=$(printf 'Authorization: Bearer %s\n' "$NODE_SECRET" | curl --silent --show-error --fail \
    --max-time 15 --proto '=https' --header @- --header 'Content-Type: application/json' \
    --data '{}' "$CONTROL_PLANE_URL/api/v3/world-nodes/$NODE_ID/config") \
    || fail 'Registration failed. Check the node ID, secret and registered public IPv4.'
fi
settings=$(python3 -c '
import json, re, sys
config = json.load(sys.stdin)
lo, hi, maximum, internal = (config[key] for key in ("portStart", "portEnd", "maxServers", "internalPort"))
image = config["worldImage"]
if not all(type(n) is int for n in (lo, hi, maximum, internal)) or not (
    1024 <= lo <= hi <= 65535 and 1 <= maximum <= 100 and 1 <= internal <= 65535
):
    sys.exit("Invalid node settings")
if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:/-]*", image):
    sys.exit("Invalid world image")
print(lo, hi, maximum, internal, image)
' <<< "$config") || fail 'Invalid node configuration'
read -r PORT_START PORT_END NODE_MAX_SERVERS INTERNAL_PORT WORLD_IMAGE <<< "$settings"
WARM_POOL_SIZE=${WARM_POOL_SIZE:-2}
[[ $WARM_POOL_SIZE =~ ^[0-9]{1,3}$ ]] || fail 'Invalid warm pool size'
WARM_POOL_SIZE=$((10#$WARM_POOL_SIZE))
if (( WARM_POOL_SIZE > NODE_MAX_SERVERS )); then WARM_POOL_SIZE=$NODE_MAX_SERVERS; fi
SSH_SESSION=${SSH_CONNECTION:-}
SSH_PORT=${SSH_PORT:-${SSH_SESSION##* }}
SSH_PORT=${SSH_PORT:-22}
[[ $SSH_PORT =~ ^[0-9]{1,5}$ ]] && (( 10#$SSH_PORT >= 1 && 10#$SSH_PORT <= 65535 && 10#$SSH_PORT != 18443 )) || fail 'Invalid SSH port'
echo "Node $NODE_ID · UDP $PORT_START-$PORT_END · maximum $NODE_MAX_SERVERS servers"
# Normalize numeric values before interpolating into nftables.
SSH_PORT=$((10#$SSH_PORT)); PORT_START=$((10#$PORT_START)); PORT_END=$((10#$PORT_END))
systemctl enable --now docker
docker info >/dev/null
[[ -z $(ss -H -ltn 'sport = :18443') ]] || fail 'TCP 18443 is already in use.'
if docker container inspect "$NAME" >/dev/null 2>&1; then
  fail 'Daemon already exists. Drain and remove it before reinstalling.'
fi
[[ ! -e /etc/brickverse/node.env ]] || fail 'Existing node.env found.'
AUTH_DIR=$(mktemp -d)
trap 'unset NODE_SECRET; rm -rf -- "$AUTH_DIR"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Empty Docker configuration ensures anonymous pulls.
docker --config "$AUTH_DIR" pull "$DAEMON_IMAGE"
docker --config "$AUTH_DIR" pull "$WORLD_IMAGE"
# Detect public-facing interface; allow override for unusual networking.
DEFAULT_IF=$(ip -4 route show default | awk 'NR==1 {for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}')
WAN_IF=${WAN_IF:-$DEFAULT_IF}
[[ $WAN_IF =~ ^[a-zA-Z0-9_.:-]+$ ]] && ip link show "$WAN_IF" >/dev/null || fail 'Invalid network interface'
if [[ -n ${SSH_CONNECTION:-} ]]; then
  read -r _ _ _ CURRENT_SSH_PORT <<< "$SSH_CONNECTION"
  [[ $CURRENT_SSH_PORT == "$SSH_PORT" ]] || fail 'Configured SSH port differs from current SSH session.'
fi
install -d -m 0700 /etc/brickverse
cat > /etc/brickverse/firewall.nft <<RULES
 table inet brickverse_node {
   chain input {
     type filter hook input priority -10; policy drop;
     iifname "lo" accept
     ct state invalid drop
     ct state established,related accept
     ip protocol icmp accept
     meta l4proto ipv6-icmp accept
     udp sport 67 udp dport 68 accept
     udp sport 547 udp dport 546 accept
     tcp dport $SSH_PORT accept
     udp dport $PORT_START-$PORT_END accept
   }
   chain forward {
     type filter hook forward priority -10; policy accept;
     iifname "$WAN_IF" ct state invalid drop
     iifname "$WAN_IF" ct state established,related accept
     iifname "$WAN_IF" meta l4proto udp ct status dnat ct original proto-dst $PORT_START-$PORT_END accept
     iifname "$WAN_IF" drop
   }
 }
RULES
# Replace only our own table atomically; never flush Docker or host rules.
cat > /etc/brickverse/apply-firewall.sh <<'FIREWALL'
#!/bin/bash
set -euo pipefail
{ if nft list table inet brickverse_node >/dev/null 2>&1; then
    echo 'delete table inet brickverse_node'
  fi
  cat /etc/brickverse/firewall.nft
} | nft -f -
FIREWALL
chmod 0700 /etc/brickverse/apply-firewall.sh
cat > /etc/systemd/system/brickverse-firewall.service <<'UNIT'
[Unit]
Description=BrickVerse node firewall
After=local-fs.target nftables.service
Before=docker.service
[Service]
Type=oneshot
ExecStart=/etc/brickverse/apply-firewall.sh
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
UNIT
# Check syntax before activating. Keep an emergency rollback timer for SSH.
nft -c -f /etc/brickverse/firewall.nft
systemctl daemon-reload
systemd-run --unit=brickverse-firewall-rollback --on-active=180s /bin/bash -c 'systemctl disable --now brickverse-firewall.service; nft delete table inet brickverse_node || true'
systemctl enable --now brickverse-firewall.service
printf '\nFirewall active. Open a SECOND SSH session to verify access.\n'
read -r -t 150 -p 'Type YES after verifying SSH (otherwise firewall rolls back): ' CONFIRM <&3 || fail 'Firewall confirmation timed out; rollback scheduled.'
[[ $CONFIRM == YES ]] || fail 'Firewall not confirmed; rollback scheduled.'
systemctl stop brickverse-firewall-rollback.timer
install -d -m 0700 /etc/brickverse
ENV_FILE=/etc/brickverse/node.env
[[ ! -e $ENV_FILE ]] || fail 'Existing node.env found; preserve or remove it manually before reinstalling.'
printf 'DAEMON_PORT=18443\nNODE_ID=%s\nNODE_SECRET=%s\nCONTROL_PLANE_URL=%s\nWORLD_SERVER_IMAGE=%s\nGAME_PORT_START=%s\nGAME_PORT_END=%s\nWARM_POOL_SIZE=%s\nNODE_MAX_SERVERS=%s\nWORLD_SERVER_INTERNAL_PORT=%s\nAUTH_STATE_PATH=/app/data/node-auth.json\n' \
  "$NODE_ID" "$NODE_SECRET" "$CONTROL_PLANE_URL" "$WORLD_IMAGE" "$PORT_START" "$PORT_END" "$WARM_POOL_SIZE" "$NODE_MAX_SERVERS" "$INTERNAL_PORT" > "$ENV_FILE"
chmod 0600 "$ENV_FILE"
# Node authentication is bound to the registered public IPv4.
printf '%s\n' 'NODE_OPTIONS=--dns-result-order=ipv4first --no-network-family-autoselection' >> "$ENV_FILE"
install -d -m 0700 -o 10001 -g 10001 /var/lib/brickverse-daemon
cat > /usr/local/sbin/brickverse-run-daemon <<RUNDAEMON
#!/bin/bash
set -euo pipefail
DAEMON_IMAGE_OVERRIDE=\${1:-"$DAEMON_IMAGE"}
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --restart unless-stopped --network host \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v /var/lib/brickverse-daemon:/app/data \\
  --group-add "\$(stat -c '%g' /var/run/docker.sock)" \\
  --env-file "$ENV_FILE" --name "$NAME" "\$DAEMON_IMAGE_OVERRIDE"
RUNDAEMON
chmod 0700 /usr/local/sbin/brickverse-run-daemon

cat > /usr/local/sbin/brickverse-node-update <<UPDATE
#!/bin/bash
set -euo pipefail
AUTH_DIR=\$(mktemp -d)
trap 'rm -rf -- "\$AUTH_DIR"' EXIT
old_world=\$(docker image inspect -f '{{.Id}}' "$WORLD_IMAGE" 2>/dev/null || true)
docker --config "\$AUTH_DIR" pull "$WORLD_IMAGE" >/dev/null
new_world=\$(docker image inspect -f '{{.Id}}' "$WORLD_IMAGE")
if [[ -n \$old_world && \$old_world != \$new_world ]]; then
  while read -r container; do
    [[ \$container == brickverse-warm-* ]] && docker rm -f "\$container" >/dev/null
  done < <(docker ps -a --filter label=brickverse.warm-runtime=true --format '{{.Names}}')
fi
docker --config "\$AUTH_DIR" pull "$DAEMON_IMAGE" >/dev/null
running_daemon=\$(docker inspect -f '{{.Image}}' "$NAME" 2>/dev/null || true)
latest_daemon=\$(docker image inspect -f '{{.Id}}' "$DAEMON_IMAGE")
if [[ \$running_daemon != \$latest_daemon ]]; then
  healthy=false
  if /usr/local/sbin/brickverse-run-daemon >/dev/null; then
  for attempt in {1..30}; do
    if curl --fail --silent --max-time 3 http://127.0.0.1:18443/api/health >/dev/null; then
      healthy=true
      break
    fi
    sleep 1
  done
  fi
  if [[ \$healthy != true ]]; then
    echo 'Updated daemon failed health checks; rolling back.' >&2
    if [[ -n \$running_daemon ]]; then
      /usr/local/sbin/brickverse-run-daemon "\$running_daemon" >/dev/null
    fi
    exit 1
  fi
fi
UPDATE
chmod 0700 /usr/local/sbin/brickverse-node-update

cat > /etc/systemd/system/brickverse-node-update.service <<'UNIT'
[Unit]
Description=Update BrickVerse node images
After=docker.service network-online.target
Requires=docker.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/brickverse-node-update
UNIT
cat > /etc/systemd/system/brickverse-node-update.timer <<'UNIT'
[Unit]
Description=Periodically update BrickVerse node images
[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
RandomizedDelaySec=60
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now brickverse-node-update.timer

if ! /usr/local/sbin/brickverse-run-daemon; then
  echo "Daemon launch failed; inspect Docker and $ENV_FILE before retrying." >&2
  exit 1
fi
sleep 3
[[ $(docker inspect -f '{{.State.Running}}' "$NAME") == true ]] || fail 'Daemon is not running; inspect docker logs.'
printf '\nBrickVerse daemon installed.\nDaemon: %s\nWorld: %s\nConfiguration: %s (root-only file)\n' "$DAEMON_IMAGE" "$WORLD_IMAGE" "$ENV_FILE"
echo "Firewall: SSH TCP $SSH_PORT; outbound HTTPS control; games UDP $PORT_START-$PORT_END."
if [[ $force == true ]]; then
  echo "Register this node in $CONTROL_PLANE_URL/swagger using POST /api/v3/admin/world-servers/nodes."
  echo "Use the actual public IPv4, region and provider. Match these settings:"
  printf '{"id":"%s","ipAddress":"<public IPv4>","region":"us-west-1","provider":"other","maxServers":%s,"portStart":%s,"portEnd":%s,"secret":"<node secret>"}\n' \
    "$NODE_ID" "$NODE_MAX_SERVERS" "$PORT_START" "$PORT_END"
  echo "Read the secret privately with sudo sed -n 's/^NODE_SECRET=//p' $ENV_FILE"
  echo 'The daemon retries automatically after registration.'
fi
echo 'Check the node status in the Admin Panel.'
echo 'Images pulled anonymously from the public registry.'
echo "Logs: docker logs -f $NAME"
