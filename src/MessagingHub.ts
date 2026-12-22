import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger } from './logger.js';
import { createWebhookDispatcher, type HubWebhookEvent, type WebhookConfig } from './plugins/webhooks.js';
import {
    createClientMessageSchema,
    DEFAULT_MAX_PAYLOAD_BYTES,
    type ClientMessage,
    type HistoryQuery,
    type PresenceUser,
    type StoredMessage,
} from './protocol.js';
import { LocalPubSubAdapter } from './pubsub/local.js';
import type { PubSubAdapter, PubSubEnvelope } from './pubsub/types.js';
import { MemoryMessageStore } from './stores/memory.js';
import { MongoMessageStore } from './stores/mongo.js';
import type { MessageStore } from './stores/types.js';

const log = createLogger('MessagingHub');

// --- Type Definitions ---

export interface HubAuthResult {
    /** Stable user identifier (supports multiple simultaneous tabs/devices per userId). */
    userId: string;
    /** Optional presence metadata (displayName, avatar, role, status, etc.). */
    meta?: Record<string, unknown>;
}

export interface RateLimitOptions {
    /** Maximum messages allowed per window per socket. Default: 30. */
    maxMessages?: number;
    /** Sliding window length in milliseconds. Default: 10000 (10s). */
    windowMs?: number;
}

export interface HubOptions {
    /** Optional MongoDB connection string for persistence (shorthand for MongoMessageStore). */
    mongoURI?: string;
    /** Pluggable MessageStore adapter (overrides `mongoURI` when provided). */
    store?: MessageStore;
    /** Maximum messages stored in memory when using the default MemoryMessageStore. Default: 100. */
    inMemoryHistoryLimit?: number;
    /** Pluggable PubSubAdapter for horizontal multi-instance scaling. */
    pubsub?: PubSubAdapter;
    /** Pub/Sub channel name. Default: 'waelio:messaging'. */
    pubsubChannel?: string;
    /** Shared secret token required as `?token=<secret>` or `Authorization: Bearer <secret>`. */
    secret?: string;
    /** Optional allowlist of browser `Origin` headers permitted to connect (e.g. `['https://site-a.com', 'https://site-b.com']`). */
    allowedOrigins?: string[];
    /** Custom async authenticator returning `{ userId, meta? }` or `null` to reject with 401. */
    authenticate?: (req: IncomingMessage) => Promise<HubAuthResult | null> | HubAuthResult | null;
    /** Maximum serialized payload size in bytes. Default: 65536 (64 KB). */
    maxPayloadBytes?: number;
    /** Heartbeat ping interval in ms (0 disables). Default: 30000. */
    heartbeatIntervalMs?: number;
    /** Per-socket message rate limiting. */
    rateLimit?: RateLimitOptions;
    /** Optional WebSocket upgrade path (e.g. '/ws'). Omit to accept on any path. */
    path?: string;
    /** Optional outgoing webhooks for hub events (signed with HMAC-SHA256 when secret is set). */
    webhooks?: WebhookConfig | WebhookConfig[];
    /** Lifecycle hook called when a user connects (first active socket). */
    onConnect?: (user: PresenceUser) => void | Promise<void>;
    /** Lifecycle hook called when a user disconnects (last active socket closed). */
    onDisconnect?: (userId: string) => void | Promise<void>;
    /** Lifecycle hook called whenever a message is persisted and routed. */
    onMessage?: (message: StoredMessage) => void | Promise<void>;
}

interface ExtendedWebSocket extends WebSocket {
    clientId: string;
    socketId: string;
    activeRoomId: string | null;
    rooms: Set<string>;
    isAlive: boolean;
    msgCount: number;
    rateLimitWindowStart: number;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_RATE_LIMIT_MAX_MESSAGES = 30;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000;
const DEFAULT_IN_MEMORY_HISTORY_LIMIT = 100;
const DEFAULT_PUBSUB_CHANNEL = 'waelio:messaging';

function timingSafeTokenEquals(provided: string | null | undefined, expected: string): boolean {
    if (!provided) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function extractRequestToken(req: IncomingMessage): string | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
        const bearer = authHeader.slice(7).trim();
        if (bearer) return bearer;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    return url.searchParams.get('token');
}

export class MessagingHub {
    private readonly instanceId = crypto.randomUUID();
    private readonly options: HubOptions;
    private readonly maxPayloadBytes: number;
    private readonly heartbeatIntervalMs: number;
    private readonly rateLimitMaxMessages: number;
    private readonly rateLimitWindowMs: number;
    private readonly pubsubChannel: string;
    private readonly messageSchema: ReturnType<typeof createClientMessageSchema>;
    private readonly dispatchWebhook: ((event: HubWebhookEvent) => Promise<void>) | null;

    private store: MessageStore;
    private pubsub: PubSubAdapter;
    private unsubscribePubSub: (() => Promise<void> | void) | null = null;

    /** Supports multiple simultaneous connections (tabs/devices) per userId. */
    private socketsByUser = new Map<string, Set<ExtendedWebSocket>>();
    private userMeta = new Map<string, Record<string, unknown>>();
    private userConnectedAt = new Map<string, number>();

    /** Room membership: roomId -> Set of userIds. */
    private rooms = new Map<string, Set<string>>();
    /** Pair rooms created via legacy `{ with: partnerId }` so `partner-left-room` semantics stay intact. */
    private pairRooms = new Set<string>();

    private pendingAuth = new WeakMap<IncomingMessage, HubAuthResult>();
    private wss: WebSocketServer;
    private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
    public ready: Promise<void>;

    constructor(httpServer: HttpServer, options: HubOptions = {}) {
        if (!httpServer) {
            throw new Error('An HTTP server instance is required.');
        }

        this.options = options;
        this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
        this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
        this.rateLimitMaxMessages = options.rateLimit?.maxMessages ?? DEFAULT_RATE_LIMIT_MAX_MESSAGES;
        this.rateLimitWindowMs = options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
        this.pubsubChannel = options.pubsubChannel ?? DEFAULT_PUBSUB_CHANNEL;
        this.messageSchema = createClientMessageSchema(this.maxPayloadBytes);
        this.dispatchWebhook = options.webhooks ? createWebhookDispatcher(options.webhooks) : null;

        this.store = options.store ?? new MemoryMessageStore({
            maxMessages: options.inMemoryHistoryLimit ?? DEFAULT_IN_MEMORY_HISTORY_LIMIT,
        });
        this.pubsub = options.pubsub ?? new LocalPubSubAdapter();

        const hasAuth = Boolean(
            options.secret ||
            options.authenticate ||
            (options.allowedOrigins && options.allowedOrigins.length > 0),
        );
        const verifyClient = hasAuth
            ? (info: { req: IncomingMessage }, cb: (res: boolean, code?: number, message?: string) => void) => {
                void this._verifyClient(info.req, cb);
            }
            : undefined;

        this.wss = new WebSocketServer({
            server: httpServer,
            path: options.path,
            verifyClient,
        });

        this.ready = this._initialize();
    }

    private async _verifyClient(
        req: IncomingMessage,
        cb: (res: boolean, code?: number, message?: string) => void,
    ): Promise<void> {
        try {
            if (this.options.allowedOrigins && this.options.allowedOrigins.length > 0) {
                const origin = req.headers.origin;
                if (origin && !this.options.allowedOrigins.includes(origin)) {
                    log.warn({ origin }, 'Rejected connection from disallowed origin.');
                    cb(false, 403, 'Origin not allowed');
                    return;
                }
            }

            if (this.options.secret) {
                const token = extractRequestToken(req);
                if (!timingSafeTokenEquals(token, this.options.secret)) {
                    log.warn('Rejected unauthorized connection attempt.');
                    cb(false, 401, 'Unauthorized');
                    return;
                }
            }

            if (this.options.authenticate) {
                const authResult = await this.options.authenticate(req);
                if (!authResult || !authResult.userId) {
                    log.warn('Rejected connection via custom authenticator.');
                    cb(false, 401, 'Unauthorized');
                    return;
                }
                this.pendingAuth.set(req, authResult);
            }

            cb(true);
        } catch (err) {
            log.error({ err }, 'Authentication error during WebSocket handshake.');
            cb(false, 401, 'Unauthorized');
        }
    }

    private async _initialize(): Promise<void> {
        await this._setupPersistence();
        this.unsubscribePubSub = await this.pubsub.subscribe(this.pubsubChannel, (envelope) => {
            if (envelope.originId === this.instanceId) return;
            this._deliverEnvelopeLocally(envelope);
        });

        this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) =>
            this._handleConnection(ws as ExtendedWebSocket, req),
        );

        if (this.heartbeatIntervalMs > 0) {
            this.heartbeatInterval = setInterval(() => this._pingClients(), this.heartbeatIntervalMs);
            if (typeof this.heartbeatInterval.unref === 'function') {
                this.heartbeatInterval.unref();
            }
        }

        log.info('WebSocket server is attached and running.');
    }

    private async _setupPersistence(): Promise<void> {
        if (this.options.store) {
            if (this.options.store.ready) {
                await this.options.store.ready;
            }
            return;
        }

        if (this.options.mongoURI) {
            try {
                const mongoStore = new MongoMessageStore({ uri: this.options.mongoURI });
                await mongoStore.ready;
                this.store = mongoStore;
                return;
            } catch (err) {
                log.error({ err }, 'Could not connect to MongoDB. Falling back to in-memory store.');
            }
        } else {
            log.warn('No mongoURI provided. Running in IN-MEMORY mode.');
        }

        this.store = new MemoryMessageStore({
            maxMessages: this.options.inMemoryHistoryLimit ?? DEFAULT_IN_MEMORY_HISTORY_LIMIT,
        });
    }

    private _pingClients(): void {
        for (const sockets of this.socketsByUser.values()) {
            for (const ws of sockets) {
                if (!ws.isAlive) {
                    log.warn({ clientId: ws.clientId, socketId: ws.socketId }, 'Client did not respond to ping — terminating.');
                    ws.terminate();
                    continue;
                }
                ws.isAlive = false;
                if (ws.readyState === WebSocket.OPEN) {
                    ws.ping();
                }
            }
        }
    }

    private _send(ws: WebSocket, payload: string | Record<string, unknown>): boolean {
        if (ws.readyState !== WebSocket.OPEN) return false;
        try {
            const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
            ws.send(raw);
            return true;
        } catch (err) {
            log.warn({ err }, 'Failed to send WebSocket message.');
            return false;
        }
    }

    private _sendToUserLocal(userId: string, payload: string | Record<string, unknown>): boolean {
        const sockets = this.socketsByUser.get(userId);
        if (!sockets || sockets.size === 0) return false;
        const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
        let delivered = false;
        for (const ws of sockets) {
            if (this._send(ws, raw)) {
                delivered = true;
            }
        }
        return delivered;
    }

    private _sendToRoomLocal(
        roomId: string,
        payload: string | Record<string, unknown>,
        excludeUserId?: string,
    ): number {
        const members = this.rooms.get(roomId);
        if (!members || members.size === 0) return 0;
        const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
        let count = 0;
        for (const memberId of members) {
            if (excludeUserId && memberId === excludeUserId) continue;
            if (this._sendToUserLocal(memberId, raw)) {
                count++;
            }
        }
        return count;
    }

    private _broadcastLocal(payload: string | Record<string, unknown>, excludeUserId?: string): void {
        const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
        for (const userId of this.socketsByUser.keys()) {
            if (excludeUserId && userId === excludeUserId) continue;
            this._sendToUserLocal(userId, raw);
        }
    }

    private _deliverEnvelopeLocally(envelope: PubSubEnvelope): void {
        if (envelope.kind === 'direct' && envelope.target) {
            this._sendToUserLocal(envelope.target, envelope.message);
        } else if (envelope.kind === 'room' && envelope.target) {
            this._sendToRoomLocal(envelope.target, envelope.message, envelope.excludeUserId);
        } else if (envelope.kind === 'broadcast') {
            this._broadcastLocal(envelope.message, envelope.excludeUserId);
        }
    }

    private _publishRemote(envelope: Omit<PubSubEnvelope, 'originId'>): void {
        void this.pubsub
            .publish(this.pubsubChannel, { ...envelope, originId: this.instanceId })
            .catch((err) => log.error({ err }, 'PubSub publish failed.'));
    }

    private _emitWebhook(event: HubWebhookEvent['event'], data: Record<string, unknown>): void {
        if (!this.dispatchWebhook) return;
        void this.dispatchWebhook({
            event,
            timestamp: new Date().toISOString(),
            data,
        });
    }

    private _handleConnection(ws: ExtendedWebSocket, req: IncomingMessage): void {
        const auth = this.pendingAuth.get(req);
        const clientId = auth?.userId ?? crypto.randomUUID();
        const clientIp = req.socket.remoteAddress;

        ws.clientId = clientId;
        ws.socketId = crypto.randomUUID();
        ws.activeRoomId = null;
        ws.rooms = new Set<string>();
        ws.isAlive = true;
        ws.msgCount = 0;
        ws.rateLimitWindowStart = Date.now();

        const existingSockets = this.socketsByUser.get(clientId);
        const isFirstConnectionForUser = !existingSockets || existingSockets.size === 0;

        if (!existingSockets) {
            this.socketsByUser.set(clientId, new Set([ws]));
            this.userConnectedAt.set(clientId, Date.now());
        } else {
            existingSockets.add(ws);
        }

        if (auth?.meta) {
            this.userMeta.set(clientId, { ...(this.userMeta.get(clientId) ?? {}), ...auth.meta });
        }

        log.info({ clientId, socketId: ws.socketId, clientIp }, 'New client connected.');

        ws.on('pong', () => {
            ws.isAlive = true;
        });

        const meta = this.userMeta.get(clientId);
        this._send(ws, {
            type: 'register-success',
            id: clientId,
            ...(meta ? { meta } : {}),
        });

        this._broadcastClientList();

        if (isFirstConnectionForUser) {
            const ts = Date.now();
            this._broadcastLocal(
                { type: 'user-joined', id: clientId, ts, ...(meta ? { meta } : {}) },
                clientId,
            );
            this._emitWebhook('user-joined', { userId: clientId, meta });

            if (this.options.onConnect) {
                const presence = this.getPresence().find((p) => p.id === clientId);
                if (presence) {
                    void Promise.resolve(this.options.onConnect(presence)).catch((err) =>
                        log.error({ err }, 'onConnect hook error.'),
                    );
                }
            }
        }

        ws.on('message', (rawData) => {
            let parsed: unknown;
            try {
                parsed = JSON.parse(rawData.toString());
            } catch {
                this._send(ws, { type: 'error', message: 'Invalid JSON format.' });
                return;
            }

            // Application-level heartbeat pings bypass rate limiting
            if (
                typeof parsed === 'object' &&
                parsed !== null &&
                (parsed as { type?: unknown }).type === 'ping'
            ) {
                const ts = typeof (parsed as { ts?: unknown }).ts === 'number'
                    ? (parsed as { ts: number }).ts
                    : Date.now();
                ws.isAlive = true;
                this._send(ws, { type: 'pong', ts });
                return;
            }

            const now = Date.now();
            if (now - ws.rateLimitWindowStart > this.rateLimitWindowMs) {
                ws.msgCount = 0;
                ws.rateLimitWindowStart = now;
            }
            if (++ws.msgCount > this.rateLimitMaxMessages) {
                this._send(ws, { type: 'error', message: 'Rate limit exceeded. Slow down.' });
                return;
            }

            const result = this.messageSchema.safeParse(parsed);
            if (!result.success) {
                this._send(ws, {
                    type: 'error',
                    message: 'Invalid message format.',
                    details: result.error.issues.map((i) => i.message),
                });
                return;
            }

            this._handleClientMessage(ws, result.data);
        });

        ws.on('close', () => this._handleDisconnection(ws));
        ws.on('error', (err) => log.error({ err, clientId }, 'WebSocket error.'));
    }

    private _handleDisconnection(ws: ExtendedWebSocket): void {
        const clientId = ws.clientId;
        if (!clientId) return;

        const sockets = this.socketsByUser.get(clientId);
        if (sockets) {
            sockets.delete(ws);
        }

        // If user still has another active tab/device connected, keep them online
        if (sockets && sockets.size > 0) {
            log.info({ clientId, socketId: ws.socketId, remaining: sockets.size }, 'Client socket closed.');
            this._broadcastClientList();
            return;
        }

        this.socketsByUser.delete(clientId);
        this.userMeta.delete(clientId);
        this.userConnectedAt.delete(clientId);

        log.info({ clientId }, 'Client disconnected.');

        // Leave all rooms this user belonged to
        for (const [roomId, members] of Array.from(this.rooms.entries())) {
            if (!members.has(clientId)) continue;
            this._removeUserFromRoom(clientId, roomId, true);
        }

        this._broadcastClientList();
        this._broadcastLocal({ type: 'user-left', id: clientId, ts: Date.now() }, clientId);
        this._broadcastLocal({ type: 'user-stopped-typing', id: clientId }, clientId);

        this._emitWebhook('user-left', { userId: clientId });
        if (this.options.onDisconnect) {
            void Promise.resolve(this.options.onDisconnect(clientId)).catch((err) =>
                log.error({ err }, 'onDisconnect hook error.'),
            );
        }
    }

    private _removeUserFromRoom(userId: string, roomId: string, isDisconnect: boolean): void {
        const members = this.rooms.get(roomId);
        if (!members || !members.has(userId)) return;

        members.delete(userId);

        const userSockets = this.socketsByUser.get(userId);
        if (userSockets) {
            for (const s of userSockets) {
                s.rooms.delete(roomId);
                if (s.activeRoomId === roomId) {
                    s.activeRoomId = s.rooms.values().next().value ?? null;
                }
            }
        }

        const remainingMembers = Array.from(members);

        if (this.pairRooms.has(roomId)) {
            for (const otherId of remainingMembers) {
                this._sendToUserLocal(otherId, { type: 'partner-left-room', roomId });
                const otherSockets = this.socketsByUser.get(otherId);
                if (otherSockets) {
                    for (const s of otherSockets) {
                        s.rooms.delete(roomId);
                        if (s.activeRoomId === roomId) {
                            s.activeRoomId = null;
                        }
                    }
                }
            }
            this.rooms.delete(roomId);
            this.pairRooms.delete(roomId);
        } else {
            if (remainingMembers.length === 0) {
                this.rooms.delete(roomId);
            } else {
                this._sendToRoomLocal(roomId, {
                    type: 'room-user-left',
                    roomId,
                    id: userId,
                    members: remainingMembers,
                    ts: Date.now(),
                });
            }
        }

        this._emitWebhook('room-left', { userId, roomId, isDisconnect });
    }

    async shutdown(): Promise<void> {
        log.info('Shutting down gracefully...');
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }

        if (this.unsubscribePubSub) {
            await this.unsubscribePubSub();
            this.unsubscribePubSub = null;
        }

        const shutdownMessage = JSON.stringify({ type: 'info', message: 'Server is shutting down.' });
        for (const sockets of this.socketsByUser.values()) {
            for (const clientWs of sockets) {
                if (clientWs.readyState === WebSocket.OPEN) {
                    clientWs.send(shutdownMessage, () => clientWs.close(1000, 'Server Shutdown'));
                } else {
                    clientWs.terminate();
                }
            }
        }

        this.socketsByUser.clear();
        this.userMeta.clear();
        this.userConnectedAt.clear();
        this.rooms.clear();
        this.pairRooms.clear();

        if (this.store.close) {
            await this.store.close();
        }
        if (this.pubsub.close) {
            await this.pubsub.close();
        }

        await new Promise<void>((resolve) => {
            this.wss.close(() => {
                log.info('WebSocket server closed.');
                resolve();
            });
        });
    }

    private _broadcastClientList(): void {
        const users = this.getConnectedUsers();
        const presence = this.getPresence();
        this._broadcastLocal({ type: 'user-list', users, presence });
    }

    private _getPairRoomId(id1: string, id2: string): string {
        return [id1, id2].sort().join('-');
    }

    private _persistAndNotify(message: StoredMessage): void {
        void this.store
            .save(message)
            .catch((err: unknown) => log.error({ err }, 'Error saving message.'));

        this._emitWebhook('message', {
            id: message.id ?? message._id,
            senderId: message.senderId,
            recipientId: message.recipientId ?? null,
            roomId: message.roomId ?? null,
            payload: message.payload,
            isBroadcast: message.isBroadcast,
            timestamp: message.timestamp.toISOString(),
        });

        if (this.options.onMessage) {
            void Promise.resolve(this.options.onMessage(message)).catch((err) =>
                log.error({ err }, 'onMessage hook error.'),
            );
        }
    }

    private _handleClientMessage(ws: ExtendedWebSocket, message: ClientMessage): void {
        log.debug({ type: message.type, senderId: ws.clientId }, 'Received message.');
        const senderId = ws.clientId;

        switch (message.type) {
            case 'route': {
                const timestamp = new Date();
                const messageId = crypto.randomUUID();
                const outboundMessage = {
                    type: 'message',
                    id: messageId,
                    from: senderId,
                    to: message.to,
                    payload: message.payload,
                    timestamp: timestamp.toISOString(),
                };

                const deliveredLocally = this._sendToUserLocal(message.to, outboundMessage);
                if (!deliveredLocally) {
                    this._send(ws, {
                        type: 'error',
                        message: `Client '${message.to}' not found.`,
                        ...(message.ackId ? { ackId: message.ackId } : {}),
                    });
                    return;
                }

                this._publishRemote({ kind: 'direct', target: message.to, message: outboundMessage });
                this._persistAndNotify({
                    _id: messageId,
                    id: messageId,
                    senderId,
                    recipientId: message.to,
                    payload: message.payload,
                    isBroadcast: false,
                    timestamp,
                });

                if (message.ackId) {
                    this._send(ws, {
                        type: 'ack',
                        ackId: message.ackId,
                        ok: true,
                        messageId,
                        timestamp: timestamp.toISOString(),
                    });
                }
                break;
            }

            case 'broadcast': {
                const timestamp = new Date();
                const messageId = crypto.randomUUID();
                const broadcastMessage = {
                    type: 'message',
                    id: messageId,
                    from: senderId,
                    payload: message.payload,
                    isBroadcast: true,
                    timestamp: timestamp.toISOString(),
                };

                this._persistAndNotify({
                    _id: messageId,
                    id: messageId,
                    senderId,
                    payload: message.payload,
                    isBroadcast: true,
                    timestamp,
                });

                this._broadcastLocal(broadcastMessage, senderId);
                this._publishRemote({ kind: 'broadcast', excludeUserId: senderId, message: broadcastMessage });

                if (message.ackId) {
                    this._send(ws, {
                        type: 'ack',
                        ackId: message.ackId,
                        ok: true,
                        messageId,
                        timestamp: timestamp.toISOString(),
                    });
                }
                break;
            }

            case 'get-history': {
                if (!senderId) return;
                this.store
                    .getHistory({
                        userId: senderId,
                        roomId: message.roomId,
                        withUser: message.withUser,
                        before: message.before,
                        limit: message.limit,
                    })
                    .then((history) => {
                        this._send(ws, {
                            type: 'message-history',
                            history,
                            ...(message.ackId ? { ackId: message.ackId } : {}),
                        });
                    })
                    .catch((err: unknown) => {
                        log.error({ err, senderId }, 'Error fetching message history.');
                        this._send(ws, {
                            type: 'error',
                            message: 'Failed to retrieve message history.',
                            ...(message.ackId ? { ackId: message.ackId } : {}),
                        });
                    });
                break;
            }

            case 'start-typing': {
                const typingEvent = {
                    type: 'user-typing',
                    id: senderId,
                    ...(message.roomId ? { roomId: message.roomId } : {}),
                    ...(message.to ? { to: message.to } : {}),
                };
                if (message.to) {
                    this._sendToUserLocal(message.to, typingEvent);
                } else if (message.roomId) {
                    this._sendToRoomLocal(message.roomId, typingEvent, senderId);
                } else {
                    this._broadcastLocal(typingEvent, senderId);
                }
                break;
            }

            case 'stop-typing': {
                const stoppedEvent = {
                    type: 'user-stopped-typing',
                    id: senderId,
                    ...(message.roomId ? { roomId: message.roomId } : {}),
                    ...(message.to ? { to: message.to } : {}),
                };
                if (message.to) {
                    this._sendToUserLocal(message.to, stoppedEvent);
                } else if (message.roomId) {
                    this._sendToRoomLocal(message.roomId, stoppedEvent, senderId);
                } else {
                    this._broadcastLocal(stoppedEvent, senderId);
                }
                break;
            }

            case 'join-room': {
                // Multi-user named room mode: { type: 'join-room', room: 'general' }
                if (message.room) {
                    const roomId = message.room;
                    let members = this.rooms.get(roomId);
                    if (!members) {
                        members = new Set<string>();
                        this.rooms.set(roomId, members);
                    }
                    const alreadyMember = members.has(senderId);
                    members.add(senderId);

                    const senderSockets = this.socketsByUser.get(senderId);
                    if (senderSockets) {
                        for (const s of senderSockets) {
                            s.rooms.add(roomId);
                            s.activeRoomId = roomId;
                        }
                    }

                    const memberList = Array.from(members);
                    this._send(ws, {
                        type: 'joined-room',
                        roomId,
                        members: memberList,
                        ...(message.ackId ? { ackId: message.ackId } : {}),
                    });

                    if (!alreadyMember) {
                        this._sendToRoomLocal(
                            roomId,
                            {
                                type: 'room-user-joined',
                                roomId,
                                id: senderId,
                                members: memberList,
                                ts: Date.now(),
                            },
                            senderId,
                        );
                        this._emitWebhook('room-joined', { userId: senderId, roomId, members: memberList });
                    }
                    log.info({ senderId, roomId }, 'Client joined named room.');
                    break;
                }

                // Legacy 1:1 pair room mode: { type: 'join-room', with: partnerId }
                const partnerId = message.with;
                if (!partnerId || partnerId === senderId) {
                    this._send(ws, {
                        type: 'error',
                        message: 'Invalid partner ID.',
                        ...(message.ackId ? { ackId: message.ackId } : {}),
                    });
                    return;
                }
                if (!this.socketsByUser.has(partnerId)) {
                    this._send(ws, {
                        type: 'error',
                        message: `User '${partnerId}' is not online.`,
                        ...(message.ackId ? { ackId: message.ackId } : {}),
                    });
                    return;
                }

                const roomId = this._getPairRoomId(senderId, partnerId);
                this.pairRooms.add(roomId);
                this.rooms.set(roomId, new Set([senderId, partnerId]));

                for (const uid of [senderId, partnerId]) {
                    const userSockets = this.socketsByUser.get(uid);
                    if (userSockets) {
                        for (const s of userSockets) {
                            s.rooms.add(roomId);
                            s.activeRoomId = roomId;
                        }
                    }
                }

                const memberList = [senderId, partnerId];
                this._send(ws, {
                    type: 'joined-room',
                    roomId,
                    with: partnerId,
                    members: memberList,
                    ...(message.ackId ? { ackId: message.ackId } : {}),
                });
                this._sendToUserLocal(partnerId, {
                    type: 'joined-room',
                    roomId,
                    with: senderId,
                    members: memberList,
                });
                this._emitWebhook('room-joined', { userId: senderId, partnerId, roomId, members: memberList });
                log.info({ senderId, partnerId, roomId }, 'Clients joined room.');
                break;
            }

            case 'leave-room': {
                const roomId = message.roomId ?? ws.activeRoomId;
                if (!roomId || !this.rooms.get(roomId)?.has(senderId)) {
                    this._send(ws, {
                        type: 'error',
                        message: 'You are not in that room.',
                        ...(message.ackId ? { ackId: message.ackId } : {}),
                    });
                    return;
                }
                this._removeUserFromRoom(senderId, roomId, false);
                this._send(ws, {
                    type: 'left-room',
                    roomId,
                    ...(message.ackId ? { ackId: message.ackId } : {}),
                });
                break;
            }

            case 'room-message': {
                const roomId = message.roomId ?? ws.activeRoomId;
                if (!roomId || !this.rooms.get(roomId)?.has(senderId)) {
                    this._send(ws, {
                        type: 'error',
                        message: 'You are not in a room.',
                        ...(message.ackId ? { ackId: message.ackId } : {}),
                    });
                    return;
                }

                const timestamp = new Date();
                const messageId = crypto.randomUUID();
                const roomMessage = {
                    type: 'message',
                    id: messageId,
                    from: senderId,
                    payload: message.payload,
                    roomId,
                    isBroadcast: false,
                    timestamp: timestamp.toISOString(),
                };

                this._persistAndNotify({
                    _id: messageId,
                    id: messageId,
                    senderId,
                    roomId,
                    payload: message.payload,
                    isBroadcast: false,
                    timestamp,
                });

                this._sendToRoomLocal(roomId, roomMessage, senderId);
                this._publishRemote({ kind: 'room', target: roomId, excludeUserId: senderId, message: roomMessage });

                if (message.ackId) {
                    this._send(ws, {
                        type: 'ack',
                        ackId: message.ackId,
                        ok: true,
                        messageId,
                        roomId,
                        timestamp: timestamp.toISOString(),
                    });
                }
                break;
            }

            case 'update-presence': {
                const nextMeta = { ...(this.userMeta.get(senderId) ?? {}), ...message.meta };
                this.userMeta.set(senderId, nextMeta);
                const ts = Date.now();
                this._broadcastLocal({ type: 'presence-updated', id: senderId, meta: nextMeta, ts });
                this._broadcastClientList();

                if (message.ackId) {
                    this._send(ws, {
                        type: 'ack',
                        ackId: message.ackId,
                        ok: true,
                        timestamp: new Date(ts).toISOString(),
                    });
                }
                break;
            }

            case 'ping': {
                this._send(ws, { type: 'pong', ts: message.ts ?? Date.now() });
                break;
            }

            default: {
                const _exhaustive: never = message;
                void _exhaustive;
                this._send(ws, { type: 'error', message: 'Unknown message type.' });
            }
        }
    }

    // ── Programmatic Server API ──────────────────────────────────────────────

    /**
     * Send a direct message to a connected user by ID.
     * Returns true if delivered locally, false if user is not connected on this node.
     */
    async sendToClient(recipientId: string, payload: unknown, from: string = 'api'): Promise<boolean> {
        const timestamp = new Date();
        const messageId = crypto.randomUUID();
        const outboundMessage = {
            type: 'message',
            id: messageId,
            from,
            to: recipientId,
            payload,
            timestamp: timestamp.toISOString(),
        };

        const delivered = this._sendToUserLocal(recipientId, outboundMessage);
        this._publishRemote({ kind: 'direct', target: recipientId, message: outboundMessage });

        if (!delivered) return false;

        this._persistAndNotify({
            _id: messageId,
            id: messageId,
            senderId: from,
            recipientId,
            payload,
            isBroadcast: false,
            timestamp,
        });
        return true;
    }

    /**
     * Send a message to all members of a room (optionally excluding a user ID).
     */
    async sendToRoom(roomId: string, payload: unknown, from: string = 'api', excludeId?: string): Promise<number> {
        const timestamp = new Date();
        const messageId = crypto.randomUUID();
        const roomMessage = {
            type: 'message',
            id: messageId,
            from,
            roomId,
            payload,
            isBroadcast: false,
            timestamp: timestamp.toISOString(),
        };

        this._persistAndNotify({
            _id: messageId,
            id: messageId,
            senderId: from,
            roomId,
            payload,
            isBroadcast: false,
            timestamp,
        });

        const count = this._sendToRoomLocal(roomId, roomMessage, excludeId);
        this._publishRemote({ kind: 'room', target: roomId, excludeUserId: excludeId, message: roomMessage });
        return count;
    }

    /**
     * Broadcast a message to all connected users except optional excludeId.
     */
    async broadcast(payload: unknown, from: string = 'api', excludeId?: string): Promise<void> {
        const timestamp = new Date();
        const messageId = crypto.randomUUID();
        const broadcastMessage = {
            type: 'message',
            id: messageId,
            from,
            payload,
            isBroadcast: true,
            timestamp: timestamp.toISOString(),
        };

        this._persistAndNotify({
            _id: messageId,
            id: messageId,
            senderId: from,
            payload,
            isBroadcast: true,
            timestamp,
        });

        this._broadcastLocal(broadcastMessage, excludeId);
        this._publishRemote({ kind: 'broadcast', excludeUserId: excludeId, message: broadcastMessage });
    }

    /** Query persisted message history directly from server code. */
    async getHistory(query?: HistoryQuery): Promise<StoredMessage[]> {
        return this.store.getHistory(query);
    }

    /** Get the list of currently connected user IDs. */
    getConnectedUsers(): string[] {
        return Array.from(this.socketsByUser.keys());
    }

    /** Get rich presence metadata for all currently connected users. */
    getPresence(): PresenceUser[] {
        const list: PresenceUser[] = [];
        for (const [id, sockets] of this.socketsByUser.entries()) {
            const roomSet = new Set<string>();
            for (const s of sockets) {
                for (const r of s.rooms) roomSet.add(r);
            }
            list.push({
                id,
                meta: this.userMeta.get(id),
                rooms: Array.from(roomSet),
                connectedAt: this.userConnectedAt.get(id) ?? Date.now(),
                connections: sockets.size,
            });
        }
        return list;
    }

    /** Get the list of user IDs currently in a room. */
    getRoomMembers(roomId: string): string[] {
        return Array.from(this.rooms.get(roomId) ?? []);
    }

    /** Get all active room IDs. */
    getRooms(): string[] {
        return Array.from(this.rooms.keys());
    }
}
