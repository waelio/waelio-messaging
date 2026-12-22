# @waelio/messaging

[![npm version](https://img.shields.io/npm/v/%40waelio%2Fmessaging?logo=npm)](https://www.npmjs.com/package/@waelio/messaging)
[![npm downloads](https://img.shields.io/npm/dm/%40waelio%2Fmessaging?logo=npm)](https://www.npmjs.com/package/@waelio/messaging)
[![CI](https://github.com/waelio/waelio-messaging/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/waelio/waelio-messaging/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**Type-safe cross-site data bridge & real-time messaging hub for Node.js and browsers.**

Share live state, hand off sessions, and perform real-time **request/response RPC between independent websites** (across domains, tabs, or devices) — backed by a hardened WebSocket hub with named rooms, presence, offline outbox queueing, Zod validation, and pluggable storage.

> Browsers block `localStorage`, `BroadcastChannel`, and `window.postMessage` across different origins and devices. `@waelio/messaging` bridges websites cleanly in a few lines of TypeScript.

---

## Install

```bash
npm install @waelio/messaging
```

Requires **Node.js >= 20**.

---

## 1. Cross-Site Data Sharing & Request/Response Bridge (`SiteBridge`)

Connect any two websites — even on different domains or different devices — through a shared channel.

### Server (5 lines)

```ts
import http from 'node:http';
import { MessagingHub } from '@waelio/messaging';

const server = http.createServer();
const hub = new MessagingHub(server, {
  allowedOrigins: ['https://site-a.com', 'https://site-b.com'],
  secret: process.env.HUB_SECRET,
});

await hub.ready;
server.listen(8080);
```

### Website B — Provide Data & Share Live State

```ts
import { createSiteBridge } from '@waelio/messaging/bridge';

const bridge = createSiteBridge('wss://hub.example.com', {
  site: 'checkout',
  channel: 'session-42',
  token: 'my-secret',
});

await bridge.connect();

// Answer live requests from other websites
bridge.respond('get-cart', () => ({
  items: [{ sku: 'BOOK-1', qty: 1 }],
  total: 29.99,
}));

// Share live state (late-joining websites automatically sync the latest value)
await bridge.share('theme', { mode: 'dark', accent: '#3b82f6' });
```

### Website A — Request Information & Subscribe to Shared State

```ts
import { createSiteBridge } from '@waelio/messaging/bridge';

const bridge = createSiteBridge('wss://hub.example.com', {
  site: 'storefront',
  channel: 'session-42',
  token: 'my-secret',
});

await bridge.connect();

// Request data from Website B and await its response
const cart = await bridge.request('get-cart');
console.log(cart.total); // 29.99

// Receive shared state updates (and immediately get the latest value on join)
bridge.onShared('theme', (theme, meta) => {
  console.log(`Theme from ${meta.fromSite}:`, theme);
});

// Emit or listen to cross-site events
await bridge.emit('checkout-started', { orderId: 'ORD-99' });
```

---

## 2. Real-Time Messaging Client (`@waelio/messaging/client`)

Built on [`@waelio/sockets`](https://www.npmjs.com/package/@waelio/sockets), `MessagingClient` works in both **browsers** and **Node.js (20+)** with:

- Automatic reconnect with exponential backoff & `ping`/`pong` heartbeats
- Promise-based server acknowledgements (`send`, `broadcast`, `joinRoom`, `sendToRoom`, `getHistory`)
- **Offline outbox queue** — messages sent while disconnected flush automatically on reconnect
- Automatic room re-join on reconnect
- Reactive local message cache (`client.messages`, `client.users`, `client.presence`)

```ts
import { MessagingClient } from '@waelio/messaging/client';

const client = new MessagingClient('ws://localhost:8080', {
  token: 'my-secret',
  queueOffline: true,
});

client.on('message', (msg) => {
  console.log(`[${msg.roomId ?? 'direct'}] ${msg.from}:`, msg.payload);
});

client.on('user-list', ({ users, presence }) => {
  console.log('Online:', users, presence);
});

const myId = await client.connect();

// Named multi-user rooms
await client.joinRoom('engineering');
await client.sendToRoom('engineering', { text: 'Deploy finished!' });

// Direct messages & broadcasts with delivery ACKs
await client.send(otherUserId, { text: 'Hey!' });
await client.broadcast({ announcement: 'Maintenance at 02:00 UTC' });

// Presence metadata & cursor-paginated history
await client.updatePresence({ displayName: 'Wael', status: 'online' });
const history = await client.getHistory({ roomId: 'engineering', limit: 50 });
```

---

## 3. Production Server Features (`MessagingHub`)

### Custom Auth, Multi-Tab Users & Origin Allowlist

```ts
import { MessagingHub } from '@waelio/messaging';

const hub = new MessagingHub(server, {
  allowedOrigins: ['https://app.example.com', 'https://admin.example.com'],
  authenticate: async (req) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const session = await verifyJwt(url.searchParams.get('token'));
    if (!session) return null; // Rejects with 401
    return {
      userId: session.sub, // Multiple tabs with the same userId stay synced
      meta: { name: session.name, role: session.role },
    };
  },
  rateLimit: { maxMessages: 60, windowMs: 10_000 },
  maxPayloadBytes: 64 * 1024,
  webhooks: [
    {
      url: 'https://api.example.com/webhooks/messaging',
      secret: process.env.WEBHOOK_SECRET, // Adds HMAC-SHA256 `x-webhook-signature`
      events: ['message', 'user-joined'],
    },
  ],
});
```

### Pluggable Persistence Adapters

By default, `MessagingHub` uses a bounded `MemoryMessageStore` with proper latest-N chronological history. Swap in any storage backend via `store`:

```ts
// MongoDB adapter (indexed, latest-N chronological queries)
import { MongoMessageStore } from '@waelio/messaging/adapters/mongo';
const store = new MongoMessageStore({ uri: process.env.MONGO_URI! });
const hub = new MessagingHub(server, { store });
```

```ts
// @waelio/realdb adapter (works with any RealDB Collection)
import { createRealDBStore } from '@waelio/messaging/adapters/realdb';
const store = createRealDBStore(db.collection('messages'));
const hub = new MessagingHub(server, { store });
```

Or implement the 2-method `MessageStore` interface (`save` + `getHistory`) for PostgreSQL, SQLite, Redis, or Cloudflare D1.

### Horizontal Scaling (`PubSubAdapter`)

Pass a custom `PubSubAdapter` (e.g. Redis Pub/Sub or NATS) via `new MessagingHub(server, { pubsub })` to fan out direct messages, room messages, and broadcasts across multiple server instances.

---

## 4. Declarative Web Component (`<waelio-message>`)

Even static HTML pages can send and listen to cross-site messages declaratively:

```html
<script type="module">
  import '@waelio/messaging/web-component';
</script>

<waelio-message
  ws-url="wss://hub.example.com"
  room="site-sync"
  token="my-secret"
  message="hello from site A"
></waelio-message>
```

Attributes: `ws-url`, `token`, `room`, `target`, `message`, `broadcast`, `send-on` (`connect` | `manual` | `click`), `reconnect`.  
Events: `connected`, `disconnected`, `sent`, `message`, `user-list`, `room-joined`, `error`.

---

## Package Exports

| Import Path | Contents |
| --- | --- |
| `@waelio/messaging` | `MessagingHub`, `MemoryMessageStore`, `RealDBMessageStore`, `LocalPubSubAdapter`, `createWebhookDispatcher`, Zod protocol schemas & types |
| `@waelio/messaging/client` | `MessagingClient`, `createMessagingClient`, `SiteBridge`, `createSiteBridge` |
| `@waelio/messaging/bridge` | `SiteBridge`, `createSiteBridge` (cross-site data sharing & RPC) |
| `@waelio/messaging/adapters/mongo` | `MongoMessageStore` |
| `@waelio/messaging/adapters/realdb` | `RealDBMessageStore`, `createRealDBStore` |
| `@waelio/messaging/web-component` | `WaelioMessageElement` (`<waelio-message>`) |
| `@waelio/messaging/feathers` | `createFeathersApp` (legacy Socket.io + Feathers channels server) |

---

## Self-Hosting & Demo Server

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for running the bundled demo PWA (`npm run dev`), Docker setup, Render deployment, and GitHub webhook sync endpoints.

## License

MIT — see [LICENSE](LICENSE) for details.
