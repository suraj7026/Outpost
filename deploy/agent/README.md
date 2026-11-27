# Private Outpost agent: deployed two-server architecture

This supersedes the original sandbox-only workspace description for the Outpost agent. Normal interactive development remains non-root; **the configured agent can deliberately execute arbitrary root commands on both hosts**.

## Current layout

Current release: `evidence-order-20261031T055909Z`. Execution-evidence handling preserves error explanations and separates past failed attempts from later successful outcomes without rewriting history. Strict model access and action handling block unverified provider/method combinations and restore remote tool schemas. Root host execution remains enabled through the existing gate; the worker remains non-root without sudo. OpenAI account-model verification filters ChatGPT choices for the shared worker and CLI, failing closed when authenticated discovery cannot verify access. The pinned Ollama provider is explicitly loaded for worker and CLI; general package management remains disabled. OpenAI has a narrow desktop callback-capture path, not a general callback proxy.

- `surajhomeserver`: K3s control plane, existing Ollama daemon, existing Docker applications/runners, authenticated `host-main` root executor.
- `surajhomeserver2`: K3s worker, persistent `pi-workspace` pod with **three containers** (`workspace`, `coordinator`, and restricted `pi-worker`), local Chrome-X11 browser runtime, authenticated `host-worker` executor.
- Home volume: `/srv/remotejobs/pi-workspace` on worker → `/home/node` in workspace/coordinator. The Pi worker mounts only profile, sessions, task workspaces and read-only runtime subsets, not the full home or ledger. Projects: `/workspace`. Outpost data: `/home/node/.outpost`.
- Selected runtime: `/home/node/.outpost/releases/evidence-order-20261031T055909Z`, mounted read-only at `/opt/outpost`. Both worker and managed CLI use this release and `/home/node/.pi/agent`. Run `pi --outpost-runtime` for identity. `/home/node/outpost-runtime` is retained as the previous runtime, not the active source.
- Current browser source: direct Pi + Chrome-X11 (`Xvfb` + `openbox` + desktop Google Chrome + `xdotool` + passive zero-JS CDP + `x11vnc`), with the locked engine under `server/browser-engine`. Existing server releases migrate cleanly via the unified sequence-9 server update.
- Pi 1.4.0 routes through the registered `outpost_action` tool. `tools: ['outpost_action']` is intentional: an empty array also disables custom tools in this SDK version. Startup verifies activation.
- Ollama: `http://192.168.1.37:11434/v1`, default `glm-5.3-flash:cloud`. Exact per-task model names are preserved. No substitute models downloaded.
- Private app path: Tauri/Rust → Mac loopback SSH forward → server-1 user port-forward service → pod loopback 4318. No public root/browser endpoint.

## Authority and limits

Executors run privileged with host PID visibility and use `nsenter` into host PID 1's namespaces/root. They require a private token and are exposed through ClusterIP services and a workspace ingress policy. Missing authentication was tested to return 401. Both nodes returned UID 0 and the expected hostname for authenticated read-only commands.

This is **not** an isolation boundary against the agent. Root can read secrets, alter workloads, escape cooperative timeouts, and tamper with logs. Untrusted websites can influence models. The current source offers Full control and Auto. Auto requires approval for financial, destructive, security-sensitive and unknown actions, and disables native extensions/subagents that bypass the coordinator. Existing installations require a server update to adopt this policy; authentication, recovery holds and configured host boundaries remain in effect. Cloud-selected inference sends task/tool/page context to Ollama Cloud, even though the browser is self-hosted.

Local volumes are retained, not replicated or automatically backed up. Pod replacement preserves files, not running processes. No unrelated Docker application migration or CI deployment was performed. Host executors do not pool RAM; existing Ollama still uses its own node.

## Daily commands (server 1)

```sh
~/.local/bin/cluster status
~/.local/bin/workspace
# Detach tmux without stopping work: Ctrl-b, then d
~/.local/bin/workspace exec hostname
~/.local/bin/kubectl -n pi-workspace logs deploy/pi-workspace -c coordinator --tail=100
systemctl --user status outpost-workspace-forward.service
curl -fsS http://127.0.0.1:4318/health
```

**`workspace stop` and deployment/pod restarts also stop Outpost.** The launcher explicitly selects `-c workspace` for interactive commands and logs. Use `-c coordinator` for agent logs. Avoid running the old `provision-main.sh` or applying the original workspace manifest without reapplying this integration patch: they describe the base workspace, not the complete runtime.

Before a planned restart, use the checkpoint-aware `Tasks.prepareMaintenance()` / `finishMaintenance()` workflow; merely seeing no running model is insufficient to preserve review-stage task state. A coordinator-only restart avoids killing the interactive workspace container:

```sh
~/.local/bin/kubectl -n pi-workspace exec deploy/pi-workspace -c coordinator -- /bin/kill -TERM 1
# Kubernetes restarts this container. Do not use rollout restart just to reload TypeScript.
```

Interrupted/uncertain effects are not blindly replayed. Inspect evidence before resuming a recovered task. A restart can mark review-stage tasks interrupted under the existing conservative recovery policy.

## Managed Pi update

The current source pins Pi **1.5.2** and bundles `pi-subagents` **0.88.1** alongside `pi-ollama-cloud` **0.13.1**. This does not change the historical deployed layout above. Compatible native installations can update through the Mac app's **Pi & extensions → Check Pi + bundled extensions** flow after rebuilding the app. Containers and older native layouts still need separate migration qualification.

Installed release extensions are enabled automatically in worker sessions and the managed CLI. `pi-subagents` exposes its native tools and child agents; `pi-ollama-cloud` exposes its tools/hooks as well as its provider. They run with worker permissions, without individual action approvals. Installation is the trust decision—there is no separate enable switch. Coordinator tools still use `outpost_action` and retain their gates. Native background work is tracked for draining and cancellation; unresolved restart receipts require reconciliation before maintenance can declare the worker idle.

## Reprovisioning / source updates

`install.sh` expects staging under `~/outpost-agent` on server 1, `hosts.json` rendered by `render-hosts.mjs`, an existing workspace, its runtime source/dependencies already uploaded, and the original pairing token file. Do not print or commit token files. It creates authenticated executors and patches the workspace deployment, which **replaces the pod**.

The coordinator currently runs TypeScript and dependencies from a versioned persistent release, not an immutable application image. Do not edit the active release in place or upload updates to the old `/home/node/outpost-runtime`. Stage a new release, validate the CLI/worker installation identity and worker-only source subset, prepare the maintenance checkpoint, then activate matching read-only mounts. `provider-worker-patch.mjs RELEASE_ID` renders the patch; review and server-side dry-run it before applying. The Chrome-X11 browser engine source belongs to that versioned runtime at `/home/node/outpost-runtime/server/browser-engine`. The deployment's private `uv` environment may live at `/home/node/server/browser-engine`; keep its manifest and lockfile synchronized with the release. Provision `xvfb`, `openbox`, `xdotool`, `xclip`, `x11vnc`, and `google-chrome-stable` before activating it. Use:

```sh
/home/node/.local/bin/uv sync --frozen --project /home/node/server/browser-engine --index-url https://pypi.org/simple
```

The original stopped `outpost/outpost-coordinator` deployment, PVC, image, secret, and `~/outpost-cluster/pre-integration-data.tar.gz` remain for recovery. They are **not** a continuously updated backup of the new ledger. Do not run two coordinators against the same data directory.

## Emergency stop

On server 1:

```sh
# Immediately remove the root executors, and stop the agent/workspace.
~/.local/bin/kubectl -n outpost-hosts scale deployment host-main host-worker --replicas=0
~/.local/bin/kubectl -n pi-workspace scale deployment pi-workspace --replicas=0
systemctl --user stop outpost-workspace-forward.service
```

This does not undo completed actions or guarantee termination of host processes deliberately detached by root. Do not use K3s killall/uninstall on these shared hosts; it can disrupt unrelated networking/services. Restore only after reviewing command evidence and the retained storage. Rotate the executor secret in both namespaces together if exposed.

## Recorded validation, not monitoring

- Signed API → Pi → workspace write/read/command → root `id -u; hostname` on each node → the previous browser controller on `https://example.com`: historical evidence recorded.
- Browser completion and agent-reported success were true; visited URLs and three PNG captures were retained. Two model action-format errors occurred before recovery, and remain in the JSON artifact. This is one qualified task/model combination, not universal browser reliability.
- The new Rust client's real signed transport passed task creation, idempotent retry and a second Pi turn reading the previously written file.
- Backend regression suite: 37 tests, including active custom tools, inference errors, host opt-in and browser subprocess failures/cancellation. Browser Python: Ruff passed; three contract tests passed using the persistent `uv` environment.
- These results do not prove PR publishing, GitHub credential setup, interactive browser takeover, physical-iPhone connectivity, restore/reboot resilience or automatic backups.
