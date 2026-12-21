# GaggiMate MCP Server

A small Model Context Protocol (MCP) server for querying and managing brew profiles on a GaggiMate espresso machine on your local network. It uses the device's documented `/ws` WebSocket interface and `/api/history/recent.bin` endpoint.

> This is an independent integration. It does not modify firmware and has not been tested against a physical machine. Device behavior is covered by mocked integration tests.

## Safety and privacy

- The server communicates only with the configured device address, and only over HTTP/WebSocket.
- The configured address must be a private/link-local IP address or `localhost`; public Internet addresses, URL credentials, path prefixes, HTTPS, redirects, and other hosts are rejected.
- The default MCP entrypoint uses **stdio** and does not open a listening port. An optional Streamable HTTP server (`src/http.js` / Docker image) opens a listening port; leave `MCP_AUTH_TOKEN` unset only on a trusted LAN, and always set a strong `MCP_AUTH_TOKEN` before exposing it through a tunnel or reverse proxy.
- Tools declare MCP `readOnlyHint` and `destructiveHint` annotations. No physical actuator, brew, flush, heater, steam, grind, settings, OTA flashing, autotune, or bulk history deletion commands are exposed. Utility profiles (such as descale and backflush) cannot be modified or deleted.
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

Read-only:
- `get_machine_status`: merges partial `evt:status` WebSocket frames into a current status snapshot.
- `list_profiles`: retrieves profile IDs, labels, and utility flags using `req:profiles:list` with `minimal: true`.
- `get_profile`: retrieves one profile through `req:profiles:load`.
- `list_recent_shots`: parses the device's binary `recent.bin` shot index and returns metadata only (up to 50 entries). It does not read raw shot log files or tasting notes.

Profile management (writes validate against the GaggiMate profile schema and block utility profiles):
- `save_profile`: creates a new brew profile (omit `id`) or updates an existing non-utility profile (`id` set) via `req:profiles:save`.
- `select_profile`: switches the active brew profile via `req:profiles:select`.
- `favorite_profile` / `unfavorite_profile`: updates touchscreen favorites via `req:profiles:favorite` / `req:profiles:unfavorite`.
- `reorder_profiles`: sets display order via `req:profiles:reorder`.
- `delete_profile` (`destructiveHint: true`): deletes a non-utility profile via `req:profiles:delete`.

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
