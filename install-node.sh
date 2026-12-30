#!/usr/bin/env bash
# BrickVerse compute node installer (Debian / Ubuntu, systemd).
set -Eeuo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo 'Run with sudo bash install-node.sh'; exit 1; }
[[ -r /etc/os-release ]] || exit 1
. /etc/os-release
case "$ID" in debian|ubuntu) ;; *) echo 'Supported distributions: Debian and Ubuntu'; exit 1;; esac
command -v systemctl >/dev/null || { echo 'systemd is required'; exit 1; }
exec 3</dev/tty
ask() { local value; read -r -p "$1" value <&3; printf '%s' "$value"; }
fail() { echo "ERROR: $*" >&2; exit 1; }
NAME=game-server-vm-daemon
BASE=$(ask 'Public image repository [ghcr.io/brickverse-co]: '); BASE=${BASE:-ghcr.io/brickverse-co}
BASE=${BASE#https://}; BASE=${BASE%/}
[[ $BASE =~ ^[a-zA-Z0-9.-]+(:[0-9]+)?/[a-z0-9][a-z0-9._/-]*$ ]] || fail 'Use a public registry/repository path.'
DAEMON_TAG=$(ask 'Daemon tag [latest]: '); DAEMON_TAG=${DAEMON_TAG:-latest}
WORLD_TAG=$(ask 'World server tag [latest]: '); WORLD_TAG=${WORLD_TAG:-latest}
for tag in "$DAEMON_TAG" "$WORLD_TAG"; do [[ $tag =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]] || fail 'Invalid image tag'; done
DAEMON_IMAGE="$BASE/$NAME:$DAEMON_TAG"
WORLD_IMAGE="$BASE/world-server:$WORLD_TAG"
API_CIDRS=$(ask 'BrickVerse API egress IPv4/CIDRs, comma-separated (required): ')
CONTROL_PLANE_URL=$(ask 'BrickVerse API URL [https://api.brickverse.gg]: '); CONTROL_PLANE_URL=${CONTROL_PLANE_URL:-https://api.brickverse.gg}; CONTROL_PLANE_URL=${CONTROL_PLANE_URL%/}
NODE_ID=$(ask 'Node ID created in the Admin Panel (required): ')
NODE_IP=$(ask 'Registered public IPv4: ')
[[ $CONTROL_PLANE_URL =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || fail 'HTTPS API origin required'
[[ $NODE_ID =~ ^[a-z0-9][a-z0-9-]{1,62}$ ]] || fail 'Invalid node ID'
SSH_PORT=$(ask 'SSH port [22]: '); SSH_PORT=${SSH_PORT:-22}
PORT_START=$(ask 'Game UDP port start [30000]: '); PORT_START=${PORT_START:-30000}
PORT_END=$(ask 'Game UDP port end [31999]: '); PORT_END=${PORT_END:-31999}
WARM_POOL_SIZE=$(ask 'Pre-warmed runtime count [2]: '); WARM_POOL_SIZE=${WARM_POOL_SIZE:-2}
NODE_MAX_SERVERS=$(ask 'Maximum server processes (match Admin Panel) [5]: '); NODE_MAX_SERVERS=${NODE_MAX_SERVERS:-5}
read -r -s -p 'Node secret from the Admin Panel (required): ' NODE_SECRET <&3; echo
[[ ${#NODE_SECRET} -ge 32 && $NODE_SECRET != *$'\r'* ]] || fail 'Invalid node secret'
apt-get update
packages=(ca-certificates openssl nftables python3 iproute2 curl)
command -v docker >/dev/null || packages+=(docker.io)
DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
python3 - "$API_CIDRS" "$SSH_PORT" "$PORT_START" "$PORT_END" "$WARM_POOL_SIZE" "$NODE_MAX_SERVERS" "$NODE_IP" <<'VALIDATE'
import ipaddress, sys
ipaddress.IPv4Address(sys.argv.pop())
cidrs = [value.strip() for value in sys.argv[1].split(',') if value.strip()]
assert cidrs, 'At least one API egress address is required'
for value in cidrs:
    assert ipaddress.IPv4Network(value, strict=True).prefixlen > 0, 'Refusing unrestricted API access'
ssh, lo, hi, warm, maximum = map(int, sys.argv[2:])
assert 1 <= ssh <= 65535 and ssh != 18443 and 1024 <= lo <= hi <= 65535, 'Invalid ports'
assert 0 <= warm <= 100, 'Invalid warm pool size'
assert 1 <= maximum <= 100 and warm <= maximum, 'Invalid maximum server count'
VALIDATE
API_CIDRS_NFT=$(printf '%s' "$API_CIDRS" | sed 's/,/, /g')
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
WAN_IF=$(ask "Public network interface [$DEFAULT_IF]: "); WAN_IF=${WAN_IF:-$DEFAULT_IF}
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
     ip saddr { $API_CIDRS_NFT } tcp dport 18443 accept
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
printf 'DAEMON_PORT=18443\nNODE_ID=%s\nNODE_SECRET=%s\nCONTROL_PLANE_URL=%s\nWORLD_SERVER_IMAGE=%s\nGAME_PORT_START=%s\nGAME_PORT_END=%s\nWARM_POOL_SIZE=%s\nNODE_MAX_SERVERS=%s\nWORLD_SERVER_INTERNAL_PORT=24221\nAUTH_STATE_PATH=/app/data/node-auth.json\n' \
  "$NODE_ID" "$NODE_SECRET" "$CONTROL_PLANE_URL" "$WORLD_IMAGE" "$PORT_START" "$PORT_END" "$WARM_POOL_SIZE" "$NODE_MAX_SERVERS" > "$ENV_FILE"
chmod 0600 "$ENV_FILE"
install -d -m 0700 -o 10001 -g 10001 /var/lib/brickverse-daemon
openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=$NODE_ID" \
  -addext "subjectAltName=IP:$NODE_IP" -addext 'basicConstraints=critical,CA:FALSE' \
  -keyout /var/lib/brickverse-daemon/node.key -out /var/lib/brickverse-daemon/node.crt
chown 10001:10001 /var/lib/brickverse-daemon/node.{key,crt}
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
    if curl --fail --silent --max-time 3 --cacert /var/lib/brickverse-daemon/node.crt \
      --connect-to "$NODE_IP:18443:127.0.0.1:18443" https://$NODE_IP:18443/api/health >/dev/null; then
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
printf '\nBrickVerse daemon installed.\nDaemon: %s\nWorld: %s\nNode secret: %s (root-only file; register securely in API)\n' "$DAEMON_IMAGE" "$WORLD_IMAGE" "$ENV_FILE"
echo "Firewall: SSH TCP $SSH_PORT; daemon TCP 18443 from $API_CIDRS; games UDP $PORT_START-$PORT_END."
echo 'Configure the API/daemon allocator to use this exact UDP range before enabling matchmaking.'
echo 'Verify daemon health from the API and game UDP connectivity externally.' 
echo 'Images pulled anonymously from the public registry.'
echo "Logs: docker logs -f $NAME"
