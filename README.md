# GaggiMate MCP Server

A small Model Context Protocol (MCP) server for querying and managing brew profiles on a GaggiMate espresso machine on your local network. It uses the device's documented `/ws` WebSocket interface and `/api/history/recent.bin` endpoint.

> This is an independent integration. It does not modify firmware and has not been tested against a physical machine. Device behavior is covered by mocked integration tests.

## Safety and privacy

- The server communicates only with the configured device address, and only over HTTP/WebSocket.
- The configured address must be a private/link-local IP address or `localhost`; public Internet addresses, URL credentials, path prefixes, HTTPS, redirects, and other hosts are rejected.
- The default MCP entrypoint uses **stdio** and does not open a listening port. An optional Streamable HTTP server (`src/http.js` / Docker image) opens a listening port; leave `MCP_AUTH_TOKEN` unset only on a trusted LAN, and always set a strong `MCP_AUTH_TOKEN` before exposing it through a tunnel or reverse proxy.
- Tools declare MCP `readOnlyHint` and `destructiveHint` annotations. `set_machine_mode` allows safe preheat and standby mode transitions (`standby`, `brew`, `steam`, `water`) guarded by readiness, active-process, and error-warning checks. On single-boiler machines, firmware arms `SteamProcess` (pump-assist capped by the pressure cutoff until the wand valve is opened) once at steam temp; `set_machine_mode` allows switching out of that armed `SteamProcess` while still blocking active brew/flush, grind, and hot-water dispensing processes. No brew, flush, pump, valve, grind, settings, OTA flashing, autotune, or bulk history deletion commands are exposed. Utility profiles (such as descale and backflush) cannot be modified, deleted, or selected for preheating.
- The server deliberately does not call `GET /api/settings`: that firmware endpoint returns saved Wi-Fi and Home Assistant credentials among other settings.
- GaggiMate's local API has no authentication in the protocol inspected. Keep the machine on a trusted LAN and secure the MCP host; do not expose its network to untrusted clients.

## Requirements

- Node.js 20 or newer
- A GaggiMate display reachable on the same trusted LAN
- The machine's private IP address (resolve any `.local` name to a private IP before configuring)

## Install and run

```sh
npm install
GAGGIMATE_URL=http://192.168.1.50 npm start
```

The process speaks MCP over standard input/output. Configure your MCP client to launch it directly, for example:

```json
{
  "mcpServers": {
    "gaggimate": {
      "command": "node",
      "args": ["/absolute/path/to/gaggimate-mcp/src/index.js"],
      "env": {
        "GAGGIMATE_URL": "http://192.168.1.50",
        "GAGGIMATE_TIMEOUT_MS": "5000"
      }
    }
  }
}
```

Do not put device credentials in the MCP configuration; this server does not use any. A normal residential private address such as `192.168.x.x`, `10.x.x.x`, or `172.16.x.x`–`172.31.x.x` is accepted. Link-local addresses are accepted when directly reachable. `.env.example` documents the supported variable names; the server intentionally does not load local env files.

## Docker / Streamable HTTP (LAN-only)

For running as a local-network service (for example on Unraid or another LAN Docker host), this repository also includes a stateless Streamable HTTP server (`src/http.js`) and publishes a multi-arch (`linux/amd64`, `linux/arm64`) image to GHCR:

```
ghcr.io/nolanfoster/gaggimate-mcp:latest
```

Run directly with Node:

```sh
GAGGIMATE_URL=http://gaggimate.local npm run start:http
```

Or with Docker Compose (`docker-compose.yml`, hardened with read-only rootfs, `cap_drop: [ALL]`, `no-new-privileges:true`, and a 128 MB memory limit):

```sh
docker compose up -d
```

Unraid users can import `unraid/my-gaggimate-mcp.xml` into `/boot/config/plugins/dockerMan/templates-user/my-gaggimate-mcp.xml` and add the container from the **Docker** tab.

HTTP mode defaults to `GAGGIMATE_URL=http://gaggimate.local` and resolves `.local` hostnames dynamically to a private IP before validating against the same origin/private-IP rules:
1. OS DNS lookup for the configured hostname.
2. On fallback for `.local` names: bare-name router DHCP DNS lookup (for Docker `bridge` networks) and direct multicast mDNS (`224.0.0.251:5353`, for `host` networking).

If your router does not serve DHCP hostnames in DNS, either use `network_mode: host` (Unraid **Host** network) for direct mDNS, or set `GAGGIMATE_URL` to a reserved private IP such as `http://192.168.1.50`.

Endpoints:
- `GET /healthz`: unauthenticated liveness check (`{"status":"ok"}`)
- `POST /mcp` and `POST /mcp/gaggimate` (configurable comma-separated `MCP_PATH`): stateless Streamable HTTP MCP endpoint

Authentication (required for tunnels / remote agents):
- Set `MCP_AUTH_TOKEN` (minimum 16 characters; recommended `openssl rand -hex 32`) to require `Authorization: Bearer <token>` on all MCP routes using constant-time comparison. `/healthz` remains unauthenticated.

MCP client configuration:

```json
{
  "mcpServers": {
    "gaggimate": {
      "url": "http://<host-ip>:8095/mcp"
    }
  }
}
```

## Tools

All tools return concise, LLM-friendly Markdown in `content[0].text` alongside semantic `structuredContent` for programmatic clients.

Read-only:
- `get_machine_status`: decoded machine state, active profile, live telemetry (with units), scale weight, water level, process progress, and active warnings. Always live.
- `get_machine_info`: hardware, display/controller firmware versions, update availability, and Bluetooth scale info.
- `list_profiles`: brew and utility profiles grouped for quick selection.
- `get_profile`: plain-English phase-by-phase recipe view for one profile.
- `list_recent_shots`: scannable Markdown table of recent shot summaries (up to 50 entries).
- `analyze_shot`: full shot diagnosis from `.slog` telemetry + notes (defaults to latest shot; metrics, phase breakdown, observations, and optional downsampled curve).
- `search_shots`: filter full shot history (`index.bin`) by profile, rating, date, or completion with aggregate averages.

Machine control (live-only, guarded):
- `set_machine_mode`: switch between `standby` (heater off), `brew` (wake/preheat for espresso, with optional non-utility `profileId` selection), `steam` (preheat for steaming; remaps to `brew` on dual-boiler machines), and `water` (hot water temp; remaps to `brew` on dual-boiler machines). Waits for firmware status confirmation and returns heating progress. Refuses to change mode when not ready or while a brew/flush/grind/water process is active (allows leaving an armed `SteamProcess`), refuses waking out of standby on error-level warnings, and excludes `grind`.

Tasting notes:
- `log_shot_notes`: merge or replace bean info, dose/yield (auto-computes brew ratio), grind setting, taste balance, rating, and tasting notes for a shot (defaults to latest shot).

Profile management (validated strictly against the GaggiMate profile schema; utility profiles are protected):
- `upsert_profile`: create a new profile, patch an existing profile (`id` + `changes`), or clone and tweak a base profile (`cloneFromId` + `changes`), with optional `select` and `favorite` flags in one call.
- `manage_profile`: `select`, `favorite`, `unfavorite`, or `reorder` profiles.
- `delete_profile` (`destructiveHint: true`): deletes a non-utility profile.

## Optional Offline Cache

When the GaggiMate is powered off daily, setting `CACHE_DIR` (for example `/data` mounted as a writable volume in Docker/Unraid) enables atomic snapshot caching (`snapshot.json`) with optional background sync (`CACHE_SYNC_INTERVAL_MS`, default `300000` ms, `0` disables):
- Read tools (`list_profiles`, `get_profile`, `list_recent_shots`, `analyze_shot`, `search_shots`, and firmware info in `get_machine_info`) fall back to the cached snapshot when the machine is unreachable, clearly marking `cached: true`, `machineReachable: false`, and an offline banner with the snapshot timestamp.
- `get_machine_status`, `set_machine_mode`, and all write/delete tools never return cached data or silently succeed offline.

## Configuration

- `GAGGIMATE_URL` (required): origin only, for example `http://192.168.1.50`.
- `GAGGIMATE_TIMEOUT_MS` (optional): request timeout, 1,000–30,000 ms; defaults to 5,000 ms.

## Development

```sh
npm install
npm run check
npm test
```

Tests launch local mock HTTP and WebSocket endpoints to exercise the same public read-only paths. They do not communicate with actual GaggiMate hardware.

## Protocol references

Implementation behavior is based on [NolanFoster/gaggimate](https://github.com/NolanFoster/gaggimate), specifically `docs/websocket-api.yaml`, `docs/shot-notes-api.md`, `src/display/plugins/WebSocketHandler.cpp`, `src/display/plugins/WebUIPlugin.cpp`, and the web app's binary shot-index parser. This project is separate and does not change the firmware repository.
