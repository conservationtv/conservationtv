import { AGENT_BINARY_URL, CAMERAS, MEDIAMTX_VERSION, NODES, SINK_KEY, SITE_LAN, STUDIO_API_URL } from './config.ts';
import type { Vm } from './state.ts';

// The scripts the lab runs on its VMs, as bash. Each is idempotent: running it again converges, so `lab up` can be
// rerun after a failure.

/** Packages, time sync, and the site mesh (wg-lab), with this VM's firewall opened to the mesh only. */
export function baseScript(vm: Vm, peers: Vm[], extraPackages: string[]): string {
  const peerBlocks = peers
    .map(
      peer => `[Peer]
# ${peer.name}
PublicKey = ${peer.wgPublic}
AllowedIPs = ${peer.lan}/32
Endpoint = [${peer.ipv6}]:51820
PersistentKeepalive = 15`
    )
    .join('\n\n');
  // The agent registers its gateway at the address its default route leaves from (a UDP connect to 1.1.1.1). On site
  // that is the machine's LAN address; on a Boat VM it is a NAT address no other VM reaches. Routing that one probe's
  // destination through the mesh makes the agent pick its mesh address, as on site. Nothing sends to 1.1.1.1 here: the
  // resolver is checked below.
  const agentRoute = NODES[vm.name].role === 'gateway' || NODES[vm.name].role === 'output';
  return `
export DEBIAN_FRONTEND=noninteractive
if ! command -v wg >/dev/null || ! command -v chronyc >/dev/null ${extraPackages.map(p => `|| ! dpkg -s ${p} >/dev/null 2>&1`).join(' ')}; then
  sudo apt-get update -qq
  sudo apt-get install -y -qq wireguard-tools chrony jq ${extraPackages.join(' ')} >/dev/null
fi
sudo systemctl enable --now chrony >/dev/null 2>&1 || true
sudo systemctl enable docker >/dev/null 2>&1 || true
sudo hostnamectl set-hostname ${vm.name} || true

# Boat's resolver is 1.1.1.1 first, which the mesh route below would swallow: resolve through others instead.
sudo install -d /etc/systemd/resolved.conf.d
printf '[Resolve]\nDNS=\nDNS=8.8.8.8 9.9.9.9\nFallbackDNS=8.8.4.4\n' | sudo tee /etc/systemd/resolved.conf.d/zz-halab.conf >/dev/null
sudo systemctl restart systemd-resolved
if resolvectl dns | grep -q '1\\.1\\.1\\.1'; then echo "Still resolving through 1.1.1.1" >&2; exit 1; fi

sudo install -d -m 700 /etc/wireguard
sudo tee /etc/wireguard/wg-lab.conf >/dev/null <<'WG'
[Interface]
PrivateKey = ${vm.wgPrivate}
Address = ${vm.lan}/32
ListenPort = 51820
${agentRoute ? `PostUp = ip route replace 1.1.1.1/32 dev wg-lab src ${vm.lan}\nPreDown = ip route del 1.1.1.1/32 dev wg-lab || true` : ''}

${peerBlocks}
WG
sudo chmod 600 /etc/wireguard/wg-lab.conf
sudo systemctl enable wg-quick@wg-lab >/dev/null 2>&1
sudo systemctl restart wg-quick@wg-lab

sudo ufw allow 51820/udp >/dev/null
sudo ufw allow in on wg-lab >/dev/null
sudo install -d -m 755 /opt/halab /var/lib/halab
sudo chown "$(id -u):$(id -g)" /var/lib/halab
echo ok
`;
}

function mediamtxInstall(): string {
  return `
if ! /opt/mediamtx/mediamtx --version 2>/dev/null | grep -q '${MEDIAMTX_VERSION}'; then
  sudo install -d /opt/mediamtx
  curl -fsSL https://github.com/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}/mediamtx_${MEDIAMTX_VERSION}_linux_amd64.tar.gz | sudo tar -xz -C /opt/mediamtx mediamtx
fi
`;
}

function mediamtxService(config: string): string {
  return `
sudo tee /opt/mediamtx/mediamtx.yml >/dev/null <<'YML'
${config}
YML
sudo tee /etc/systemd/system/mediamtx.service >/dev/null <<'UNIT'
[Unit]
Description=MediaMTX
After=network-online.target
[Service]
ExecStart=/opt/mediamtx/mediamtx /opt/mediamtx/mediamtx.yml
Restart=always
RestartSec=1
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable mediamtx >/dev/null 2>&1
sudo systemctl restart mediamtx
`;
}

/** Four cameras: a moving test picture each, its name and the wall clock burned in, and a tone, over RTSP. */
export function cameraScript(): string {
  return `
${mediamtxInstall()}
${mediamtxService(`logLevel: warn
rtspAddress: :8554
rtmp: no
hls: no
webrtc: no
srt: no
api: yes
apiAddress: 127.0.0.1:9997
paths:
  all_others:`)}

sudo tee /opt/halab/camera.sh >/dev/null <<'SH'
#!/bin/bash
# One camera: $1 is its name (cam1..cam4).
n="$1"; i="\${n#cam}"
font=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf
exec ffmpeg -hide_banner -loglevel warning -re \\
  -f lavfi -i "testsrc2=size=960x540:rate=25" \\
  -f lavfi -i "sine=frequency=$((300 + i * 110)):sample_rate=48000" \\
  -vf "drawtext=fontfile=$font:fontsize=96:fontcolor=white:box=1:boxcolor=black@0.6:x=40:y=40:text='\${n^^}',drawtext=fontfile=$font:fontsize=64:fontcolor=yellow:box=1:boxcolor=black@0.6:x=40:y=h-110:text='%{localtime\\:%X}'" \\
  -c:v libx264 -preset ultrafast -tune zerolatency -g 50 -b:v 1500k -pix_fmt yuv420p \\
  -c:a aac -b:a 96k -ar 48000 \\
  -f rtsp -rtsp_transport tcp "rtsp://127.0.0.1:8554/$n"
SH
sudo chmod 755 /opt/halab/camera.sh
sudo tee /etc/systemd/system/halab-camera@.service >/dev/null <<'UNIT'
[Unit]
Description=Lab camera %i
After=mediamtx.service
[Service]
ExecStart=/opt/halab/camera.sh %i
Restart=always
RestartSec=1
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
for c in ${CAMERAS.join(' ')}; do sudo systemctl enable halab-camera@$c >/dev/null 2>&1; sudo systemctl restart halab-camera@$c; done
sleep 4
curl -fsS http://127.0.0.1:9997/v3/paths/list | jq -r '.items[] | "\\(.name) ready=\\(.ready)"'
`;
}

/** The sink: RTMP in from the show publisher's forward, and sinkmon watching what arrives. */
export function sinkScript(monitor: string): string {
  return `
${mediamtxInstall()}
${mediamtxService(`logLevel: warn
rtspAddress: 127.0.0.1:8554
rtmpAddress: :1935
hls: no
webrtc: no
srt: no
api: yes
apiAddress: 127.0.0.1:9997
paths:
  all_others:`)}

sudo tee /opt/halab/sinkmon.py >/dev/null <<'PY'
${monitor}
PY
sudo tee /etc/systemd/system/halab-sinkmon.service >/dev/null <<'UNIT'
[Unit]
Description=Lab programme monitor
After=mediamtx.service
[Service]
User=${'$'}SINK_USER
ExecStart=/usr/bin/python3 -u /opt/halab/sinkmon.py rtsp://127.0.0.1:8554/live/${SINK_KEY} /var/lib/halab/sink.jsonl
Restart=always
RestartSec=1
[Install]
WantedBy=multi-user.target
UNIT
sudo sed -i "s/\\$SINK_USER/$(id -un)/" /etc/systemd/system/halab-sinkmon.service
sudo systemctl daemon-reload
sudo systemctl enable halab-sinkmon >/dev/null 2>&1
sudo systemctl restart halab-sinkmon
echo ok
`;
}

/** Joins the tailnet, to reach the lab's API on it. DNS is left alone: devnet's names resolve publicly. */
export function tailnetScript(name: string, authKey: string): string {
  return `
command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sudo sh >/dev/null 2>&1
sudo tailscale up --auth-key=${authKey} --hostname=halab-${name} --accept-dns=false --accept-routes=false >/dev/null 2>&1
tailscale ip -4
curl -s -o /dev/null -w '%{http_code}\n' --max-time 20 ${STUDIO_API_URL}/openapi.json
`;
}

/** What `agentScript` runs: the image, the node's name, its device key, and anything to add to the environment. */
export interface AgentScriptOptions {
  image: string;
  name: string;
  secretHex: string;
  env?: Record<string, string>;
}

/**
 * The agent in Docker on the host network, restarted by Docker when it exits (as a site would run it): the released
 * image, with the agent built from this worktree mounted over its binary. \`env\` adds to its environment.
 */
export function agentScript(options: AgentScriptOptions): string {
  const env = Object.entries(options.env ?? {})
    .map(([key, value]) => `  -e ${key}=${value} \\\n`)
    .join('');
  return `
docker pull -q ${options.image} >/dev/null
docker volume create ctv-data >/dev/null
sudo chown $(id -u) /opt/halab
curl -fsS --max-time 300 -o /opt/halab/ctv-agent.new ${AGENT_BINARY_URL}
chmod 755 /opt/halab/ctv-agent.new
docker rm -f ctv-agent >/dev/null 2>&1 || true
mv /opt/halab/ctv-agent.new /opt/halab/ctv-agent
docker run -d --name ctv-agent --network host --restart unless-stopped \\
  --log-opt max-size=50m --log-opt max-file=3 \\
  -e STUDIO_API_URL=${STUDIO_API_URL}/ \\
  -e AGENT_SECRET_KEY=${options.secretHex} \\
  -e AGENT_NAME=${options.name} \\
  -e RUST_LOG=warn,ctv=info \\
${env}  -v ctv-data:/app/data \\
  -v /opt/halab/ctv-agent:/usr/local/bin/ctv-agent:ro \\
  ${options.image} >/dev/null
sha256sum /opt/halab/ctv-agent | cut -c1-12
docker ps --filter name=ctv-agent --format '{{.Status}}'
`;
}

/** The site's firewall rules for a fault, in an nftables table of their own that `clear` removes. */
export function firewallScript(kind: 'isolate' | 'uplink' | 'clear'): string {
  if (kind === 'clear') return 'sudo nft delete table inet halab 2>/dev/null || true';
  // Boat's own control path stays open, or the harness loses the VM: its wg0 tunnel (inside, and its UDP to Boat's
  // endpoint outside) and its daemon on 8911.
  const lan =
    kind === 'uplink'
      ? `
    iifname "wg-lab" ip saddr ${SITE_LAN} accept
    ip6 nexthdr udp udp dport 51820 accept
    ip6 nexthdr udp udp sport 51820 accept`
      : '';
  const lanOut =
    kind === 'uplink'
      ? `
    oifname "wg-lab" ip daddr ${SITE_LAN} accept
    ip6 nexthdr udp udp dport 51820 accept
    ip6 nexthdr udp udp sport 51820 accept`
      : '';
  return `
boat=$(sudo wg show wg0 endpoints | awk '{print $2}' | sed 's/:[0-9]*$//' | head -1)
[ -n "$boat" ] || { echo "No Boat tunnel endpoint" >&2; exit 1; }
sudo nft delete table inet halab 2>/dev/null || true
sudo nft -f - <<NFT
table inet halab {
  chain input {
    type filter hook input priority -10; policy drop;
    iifname "lo" accept
    iifname "wg0" accept
    ip saddr $boat accept
    tcp dport 8911 accept${lan}
  }
  chain output {
    type filter hook output priority -10; policy drop;
    oifname "lo" accept
    oifname "wg0" accept
    ip daddr $boat accept
    tcp sport 8911 accept${lanOut}
  }
}
NFT
# A dead-man switch: the rules remove themselves after 15 minutes whatever happens to the harness.
sudo systemd-run --quiet --on-active=900 /usr/sbin/nft delete table inet halab >/dev/null 2>&1 || true
`;
}
