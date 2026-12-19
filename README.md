# GaggiMate MCP Server

A small, **read-only** Model Context Protocol (MCP) server for querying a GaggiMate espresso machine on your local network. It uses the device's documented `/ws` WebSocket interface and `/api/history/recent.bin` endpoint.

> This is an independent integration. It does not modify firmware and has not been tested against a physical machine. Device behavior is covered by mocked integration tests.

## Safety and privacy

- The server communicates only with the configured device address, and only over HTTP/WebSocket.
- The configured address must be a private/link-local IP address or `localhost`; public Internet addresses, URL credentials, path prefixes, HTTPS, redirects, and other hosts are rejected.
- The MCP server uses **stdio** and does not open a listening port.
- All exposed tools are read-only. No brew, flush, heater, settings, profile write/delete, OTA, or history mutation commands are exposed.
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

## Tools

- `get_machine_status`: merges partial `evt:status` WebSocket frames into a current status snapshot.
- `list_profiles`: retrieves profile IDs, labels, and utility flags using `req:profiles:list` with `minimal: true`.
- `get_profile`: retrieves one profile through `req:profiles:load`.
- `list_recent_shots`: parses the device's binary `recent.bin` shot index and returns metadata only (up to 50 entries). It does not read raw shot log files or tasting notes.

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
