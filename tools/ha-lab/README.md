# HA lab

On-prem high availability, measured ([docs/high-availability.md](../../docs/high-availability.md)). The lab is one site of [Boat](https://boat.dev) VMs: cameras, two
gateway agents, two show publishers and a stand-in for the platform. Faults are injected on the site, and the
programme the platform receives is watched until it recovers. The relays, the controlplane and the studio API are
taken as working: nothing here faults them.

```text
 cam ── 4 RTSP cameras (ffmpeg test pictures, wall clock burned in)
  │                                            site LAN: WireGuard mesh, 10.99.0.0/24
 gw-a ── active agent: the network's MediaMTX gateway pulls the cameras (and publishes them to the relays)
 gw-b ── standby agent on the same network
  │
 out-a ── show publisher: native renderer (Vignette, software Vulkan), reads the cameras from the site gateway,
  │        forwards the programme to the lab's RTMP channel
 out-b ── standby publisher: same image, no output
  ╎ (beyond the site's uplink)
 sink ── the "platform": MediaMTX takes the RTMP forward; sinkmon decodes it small and logs, every half second,
         whether frames arrive and whether each camera's quarter of the 2x2 grid moves
```

The cameras' test pictures always move, so a quarter that stands still is a camera frozen or replaced by an offline
card. The whole picture standing still is the renderer gone (the forward carries the offline segment), and no
frames at all means the forward is down.

## Running it

The lab uses this worktree's studio API and agent, so changes to either can be tried:

- `dev/api.sh` runs the API on port 6521 against a database of its own (`dev/docker-compose.yml`), using staging's
  gatekeeper and relays. Publish it somewhere the VMs reach (they can join a tailnet: `lab tailnet`, with an auth key
  in the file `HALAB_TAILSCALE_KEY_FILE` names).
- `dev/build-agent.sh` builds the agent for the VMs into `.state/build/ctv-agent`. Serve that file over HTTP.
- `dev/sign-in.sh` signs the lab's account in and keeps its session in `.state/dev-token`.

Settings come from the environment or `~/.config/conservationtv/boat-ha-lab.env` (`NAME=value` lines):

| Setting                  | Meaning                                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BOAT_API_KEY`           | a Boat key with `sandbox.create`, `sandbox.read`, `sandbox.update`, `sandbox.stop`, `sandbox.delete-own`, `exec`, `file.read`, `file.write` and `account.read` |
| `HALAB_API_URL`          | where the VMs and the harness reach the lab's API                                                                                                              |
| `HALAB_AGENT_BINARY_URL` | where the VMs fetch the built agent                                                                                                                            |
| `HALAB_WEB_ORIGIN`       | an origin the API trusts, for `dev/sign-in.sh`                                                                                                                 |

```sh
pnpm --filter @conservationtv/ha-lab lab up        # the VMs, the mesh, the cameras, the sink, a new organisation, the agents
pnpm --filter @conservationtv/ha-lab lab agents    # run the newly built agent on the VMs
pnpm --filter @conservationtv/ha-lab lab status    # the VMs, and whether the programme is steady at the sink
HALAB_RUN=my-run pnpm --filter @conservationtv/ha-lab experiments [-t 'publisher machine dies']
pnpm --filter @conservationtv/ha-lab report my-run # results/my-run/report.md
pnpm --filter @conservationtv/ha-lab lab down      # delete the VMs
```

`dev/meter-window.sh <seconds>` counts the API's requests, database statements and CPU over a window, for projecting
what the agents cost.

`lab up` records what it makes in `.state/lab.json` and carries on from there when rerun. Other `lab` commands:
`exec <node> <cmd>`, `logs <node> [n]`, `sink [seconds]`, `sinkmon` (push the monitor again), `extend <hours>`.

## Experiments

Each experiment is a Vitest test running `HALAB_TRIALS` trials (default 2). A trial waits for a steady programme,
injects the fault, undoes its cause and plays the operator if the experiment says so, watches until the programme has
looked right for 10 s (or the watch runs out), records, and puts the lab back (`baseline`). The expectations in
`src/targets.ts` are what on-prem HA should achieve; a failed one is a place the system falls flat. The measurements
are in `results/<run>/trials.jsonl` either way.

| Fault         | How                                                                                    |
| ------------- | -------------------------------------------------------------------------------------- |
| Agent crash   | `kill -9` of the agent's process; Docker restarts it                                   |
| Machine death | `docker kill` of the agent; nothing restarts it                                        |
| Power loss    | an immediate reboot (`sysrq b`: no shutdown, nothing synced)                           |
| Cable pulled  | nftables drops everything but Boat's own tunnel                                        |
| Uplink down   | the same, except the site LAN                                                          |
| Process death | `pkill -9` of the renderer, a MediaMTX, or a publisher; `SIGSTOP` for a hang           |
| Camera gone   | its ffmpeg stopped                                                                     |
| Operator      | `networks.setActiveAgent` / `outputs.setDevice`, at once or once health flags the node |

Fault rules remove themselves after 15 minutes, so a harness that dies mid-trial can't leave a VM cut off.

## Lab quirks

- The agent registers its gateway at the address its default route leaves from. On a Boat VM that is a NAT
  address no other VM reaches, so the mesh routes that probe's destination (1.1.1.1) instead, and the VMs resolve
  DNS through 8.8.8.8 and 9.9.9.9. On site, the default route is the LAN and none of this is needed.
- Boat reaches its VMs through a WireGuard tunnel of its own (`wg0`, and UDP to its endpoint). Fault rules keep both
  open: without them a VM drops off Boat.
- The publishers render without a GPU (Mesa's software Vulkan), using about three of the eight cores at 720p30.
