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
REGISTRY=$(ask 'Registry URL (e.g. registry.example.com): ')
REGISTRY=${REGISTRY#https://}; REGISTRY=${REGISTRY%/}
[[ $REGISTRY =~ ^[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || fail 'Use a registry hostname, optionally with a port, without a repository path.'
REPO=$(ask 'Repository prefix (e.g. brickverse/engine; blank for none): ')
REPO=${REPO%/}
[[ -z $REPO || $REPO =~ ^[a-z0-9][a-z0-9._/-]*$ ]] || fail 'Invalid repository prefix'
BASE="$REGISTRY${REPO:+/$REPO}"
DAEMON_TAG=$(ask 'Daemon tag [latest]: '); DAEMON_TAG=${DAEMON_TAG:-latest}
WORLD_TAG=$(ask 'World server tag [latest]: '); WORLD_TAG=${WORLD_TAG:-latest}
for tag in "$DAEMON_TAG" "$WORLD_TAG"; do [[ $tag =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]] || fail 'Invalid image tag'; done
DAEMON_IMAGE="$BASE/$NAME:$DAEMON_TAG"
WORLD_IMAGE="$BASE/world-server:$WORLD_TAG"
API_IP=$(ask 'BrickVerse API public IPv4 (required): ')
SSH_PORT=$(ask 'SSH port [22]: '); SSH_PORT=${SSH_PORT:-22}
PORT_START=$(ask 'Game UDP port start [30000]: '); PORT_START=${PORT_START:-30000}
PORT_END=$(ask 'Game UDP port end [31999]: '); PORT_END=${PORT_END:-31999}
read -r -s -p 'Node secret (from API/admin; blank to generate): ' NODE_SECRET <&3; echo
[[ $NODE_SECRET != *$'\r'* ]] || fail 'Invalid node secret'
apt-get update
packages=(ca-certificates openssl nftables python3 iproute2)
command -v docker >/dev/null || packages+=(docker.io)
DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
python3 - "$API_IP" "$SSH_PORT" "$PORT_START" "$PORT_END" <<'VALIDATE'
import ipaddress, sys
ipaddress.IPv4Address(sys.argv[1])
ssh, lo, hi = map(int, sys.argv[2:])
assert 1 <= ssh <= 65535 and ssh != 8080 and 1024 <= lo <= hi <= 65535, 'Invalid ports'
VALIDATE
# Normalize numeric values before interpolating into nftables.
SSH_PORT=$((10#$SSH_PORT)); PORT_START=$((10#$PORT_START)); PORT_END=$((10#$PORT_END))
systemctl enable --now docker
docker info >/dev/null
if docker container inspect "$NAME" >/dev/null 2>&1; then
  fail 'Daemon already exists. Drain and remove it before reinstalling.'
fi
[[ ! -e /etc/brickverse/node.env ]] || fail 'Existing node.env found.'
if [[ -z $NODE_SECRET ]]; then NODE_SECRET=$(openssl rand -hex 32); fi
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
     ip saddr $API_IP tcp dport 8080 accept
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
printf 'NODE_SECRET=%s\nWORLD_SERVER_IMAGE=%s\n' "$NODE_SECRET" "$WORLD_IMAGE" > "$ENV_FILE"
chmod 0600 "$ENV_FILE"
# Existing daemon contract: host network and access to Docker socket.
if ! docker run -d --restart unless-stopped --network host \
  -v /var/run/docker.sock:/var/run/docker.sock \
  --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  --env-file "$ENV_FILE" --name "$NAME" "$DAEMON_IMAGE"; then
  echo "Daemon launch failed; inspect Docker and $ENV_FILE before retrying." >&2
  exit 1
fi
sleep 3
[[ $(docker inspect -f '{{.State.Running}}' "$NAME") == true ]] || fail 'Daemon is not running; inspect docker logs.'
printf '\nBrickVerse daemon installed.\nDaemon: %s\nWorld: %s\nNode secret: %s (root-only file; register securely in API)\n' "$DAEMON_IMAGE" "$WORLD_IMAGE" "$ENV_FILE"
echo "Firewall: SSH TCP $SSH_PORT; daemon TCP 8080 from $API_IP; games UDP $PORT_START-$PORT_END."
echo 'Configure the API/daemon allocator to use this exact UDP range before enabling matchmaking.'
echo 'Verify daemon health from the API and game UDP connectivity externally.' 
echo 'Images pulled anonymously from the public registry.'
echo "Logs: docker logs -f $NAME"
