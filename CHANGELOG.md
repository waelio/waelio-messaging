# Changelog

All notable changes to `@waelio/messaging` will be documented in this file.

## [3.0.0] - 2026-12-22

### Added
- **Cross-Site Data Sharing & RPC Bridge (`@waelio/messaging/bridge`)**: `SiteBridge` and `createSiteBridge` allow independent websites across different domains, tabs, or devices to share live state (`share` / `onShared` with automatic late-joiner sync), emit cross-site events (`emit` / `onEvent`), and perform typed request/response RPC (`request` / `respond`).
- **Isomorphic Client SDK (`@waelio/messaging/client`)**: `MessagingClient` powered by `@waelio/sockets` with exponential-backoff auto-reconnect, `ping`/`pong` heartbeats, Promise-based server acknowledgements (`ackId`), offline outbox queueing, automatic room re-join, and a reactive local message cache.
- **Origin Allowlist & Pluggable Authentication**: `allowedOrigins` enforcement on WebSocket handshakes (HTTP `403`) and custom async `authenticate(req)` returning `{ userId, meta? }` with **multi-tab / multi-device support per user**.
- **Named Multi-User Rooms**: `join-room { room }`, `leave-room`, `room-user-joined`, `room-user-left`, `sendToRoom()`, `getRoomMembers()`, and `getRooms()` (while keeping legacy 1:1 `join-room { with }` rooms fully compatible).
- **Presence Metadata & Cursor Pagination**: `update-presence`, `presence-updated`, `getPresence()`, and cursor-filtered `get-history` (`roomId`, `withUser`, `before`, `limit`).
- **Pluggable Storage Adapters**: `MessageStore` interface with `MemoryMessageStore`, `MongoMessageStore` (`@waelio/messaging/adapters/mongo`), and `RealDBMessageStore` / `createRealDBStore` (`@waelio/messaging/adapters/realdb`).
- **Horizontal Scaling & Generic Webhooks**: `PubSubAdapter` / `LocalPubSubAdapter` for multi-node fan-out, and `createWebhookDispatcher` / `verifyWebhookSignature` for HMAC-SHA256 signed event webhooks.
- **Proper Package Subpath Exports**: Added `exports` map in `package.json` for `.`, `./client`, `./bridge`, `./adapters/mongo`, `./adapters/realdb`, `./feathers`, and `./web-component`.
- **Upgraded `<waelio-message>` Web Component**: Added `room` and `token` attributes, heartbeats, incoming `message`/`user-list`/`room-joined` events, and accurate `connected` `clientId` emission.

### Fixed
- Fixed `_pingClients()` heartbeat loop returning early instead of continuing when terminating an unresponsive socket.
- Fixed in-memory history ordering so `getHistory` returns the **latest** N messages in chronological order (both `MemoryMessageStore` and Feathers `MessagesService`).
- Replaced string equality token check with constant-time `crypto.timingSafeEqual`.
- Guarded `ws.send()` calls with `ws.readyState === WebSocket.OPEN`.
- Fixed duplicate npm publish race condition between `ci.yml` and `release.yml`, and aligned CI/engines on Node.js `>=20`.
- Patched high/critical transitive vulnerabilities (`ws`, `engine.io`, `socket.io-parser`, `body-parser`, `proxy-addr`, `@feathersjs/commons`).
