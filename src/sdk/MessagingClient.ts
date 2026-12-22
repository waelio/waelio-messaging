import { WaelioSocket, type WaelioSocketOptions, type WsMessage } from '@waelio/sockets';
import type { HistoryQuery, PresenceUser, SerializedMessage } from '../protocol.js';
import type { RealDBCollectionLike, RealDBMessageRecord } from '../stores/realdb.js';

export interface IncomingMessageEvent {
    id: string;
    from: string;
    to?: string;
    roomId?: string;
    payload: unknown;
    isBroadcast?: boolean;
    timestamp: string;
}

export interface SendAck {
    ok: true;
    messageId?: string;
    roomId?: string;
    timestamp: string;
}

export interface JoinedRoomEvent {
    roomId: string;
    with?: string;
    members: string[];
}

export interface MessagingClientEvents {
    connected: { clientId: string; meta?: Record<string, unknown> };
    disconnected: { code?: number; reason?: string };
    message: IncomingMessageEvent;
    'messages-changed': IncomingMessageEvent[];
    'user-list': { users: string[]; presence: PresenceUser[] };
    'user-joined': { id: string; ts: number; meta?: Record<string, unknown> };
    'user-left': { id: string; ts: number };
    'presence-updated': { id: string; meta: Record<string, unknown>; ts: number };
    'room-joined': JoinedRoomEvent;
    'room-left': { roomId: string };
    'room-user-joined': { roomId: string; id: string; members: string[]; ts: number };
    'room-user-left': { roomId: string; id: string; members: string[]; ts: number };
    'partner-left-room': { roomId: string };
    typing: { id: string; roomId?: string; to?: string };
    'stopped-typing': { id: string; roomId?: string; to?: string };
    error: Error;
}

export type MessagingClientEventName = keyof MessagingClientEvents;

export interface MessagingClientOptions extends WaelioSocketOptions {
    /** Optional auth token appended as `?token=<token>` on the WebSocket URL. */
    token?: string;
    /** Auto-connect in constructor. Default: false (call `await client.connect()`). */
    autoConnect?: boolean;
    /** Queue outbound messages while offline and flush automatically on reconnect. Default: true. */
    queueOffline?: boolean;
    /** Maximum queued offline messages. Default: 200. */
    maxOutboxSize?: number;
    /** Maximum messages cached locally in `client.messages`. Default: 500. */
    maxLocalMessages?: number;
    /** Default timeout in ms for ACK-based operations. Default: 10000. */
    ackTimeoutMs?: number;
    /** Optional `@waelio/realdb` collection (or compatible adapter) to mirror messages reactively. */
    localStore?: RealDBCollectionLike<RealDBMessageRecord>;
}

interface PendingAck {
    resolve: (value: any) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

interface QueuedFrame {
    frame: Record<string, unknown>;
}

function createId(): string {
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function appendTokenToUrl(rawUrl: string, token?: string): string {
    if (!token) return rawUrl;
    const sep = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${sep}token=${encodeURIComponent(token)}`;
}

/**
 * Typed, local-first real-time messaging client powered by `@waelio/sockets`.
 * Works in browsers, Node.js (20+), and edge runtimes.
 *
 * Features:
 * - Automatic reconnect with exponential backoff and ping/pong heartbeat
 * - Promise-based acknowledgements for sends, broadcasts, room joins, and history
 * - Offline outbox queueing with automatic flush on reconnect
 * - Automatic room re-join on reconnect
 * - Reactive local message cache (plus optional `@waelio/realdb` persistence)
 */
export class MessagingClient {
    private readonly socket: WaelioSocket;
    private readonly queueOffline: boolean;
    private readonly maxOutboxSize: number;
    private readonly maxLocalMessages: number;
    private readonly ackTimeoutMs: number;
    private readonly localStore?: RealDBCollectionLike<RealDBMessageRecord>;

    private listeners = new Map<MessagingClientEventName, Set<(payload: any) => void>>();
    private pendingAcks = new Map<string, PendingAck>();
    private outbox: QueuedFrame[] = [];
    private joinedNamedRooms = new Set<string>();
    private connectWaiters: Array<{ resolve: (id: string) => void; reject: (err: Error) => void }> = [];

    private _clientId: string | null = null;
    private _registered = false;
    private _users: string[] = [];
    private _presence: PresenceUser[] = [];
    private _messages: IncomingMessageEvent[] = [];

    constructor(url: string, options: MessagingClientOptions = {}) {
        if (typeof globalThis.WebSocket === 'undefined') {
            throw new Error(
                'Global WebSocket is not available in this runtime. Use Node.js 22+, a browser, or assign `globalThis.WebSocket` from `ws`.',
            );
        }

        const finalUrl = appendTokenToUrl(url, options.token);

        this.queueOffline = options.queueOffline ?? true;
        this.maxOutboxSize = Math.max(1, options.maxOutboxSize ?? 200);
        this.maxLocalMessages = Math.max(1, options.maxLocalMessages ?? 500);
        this.ackTimeoutMs = Math.max(500, options.ackTimeoutMs ?? 10_000);
        this.localStore = options.localStore;

        this.socket = new WaelioSocket(finalUrl, {
            reconnect: options.reconnect ?? true,
            maxRetries: options.maxRetries ?? 10,
            retryDelay: options.retryDelay ?? 1000,
            heartbeatInterval: options.heartbeatInterval ?? 25_000,
        });

        this._bindSocketEvents();

        if (options.autoConnect) {
            this.socket.connect();
        }
    }

    // ── Reactive State Getters ───────────────────────────────────────────────

    /** Assigned user/client ID once connected and registered. */
    get clientId(): string | null {
        return this._clientId;
    }

    /** Whether the socket is open and registered with the hub. */
    get isConnected(): boolean {
        return this.socket.isConnected && this._registered;
    }

    /** Current online user IDs. */
    get users(): readonly string[] {
        return this._users;
    }

    /** Rich presence info for online users. */
    get presence(): readonly PresenceUser[] {
        return this._presence;
    }

    /** Currently joined named rooms. */
    get rooms(): readonly string[] {
        return Array.from(this.joinedNamedRooms);
    }

    /** Cached local message history (chronological). */
    get messages(): readonly IncomingMessageEvent[] {
        return this._messages;
    }

    /** Number of frames waiting in the offline outbox. */
    get pendingOutboxCount(): number {
        return this.outbox.length;
    }

    // ── Connection Lifecycle ─────────────────────────────────────────────────

    /**
     * Connect to the MessagingHub and resolve with the assigned `clientId`.
     */
    connect(timeoutMs: number = this.ackTimeoutMs): Promise<string> {
        if (this.isConnected && this._clientId) {
            return Promise.resolve(this._clientId);
        }

        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.connectWaiters = this.connectWaiters.filter((w) => w !== waiter);
                reject(new Error('Connection timed out waiting for registration.'));
            }, timeoutMs);
            if (typeof (timer as { unref?: () => void }).unref === 'function') {
                (timer as { unref: () => void }).unref();
            }

            const waiter = {
                resolve: (id: string) => {
                    clearTimeout(timer);
                    resolve(id);
                },
                reject: (err: Error) => {
                    clearTimeout(timer);
                    reject(err);
                },
            };

            this.connectWaiters.push(waiter);
            this.socket.connect();
        });
    }

    /**
     * Gracefully close the connection and cancel any pending ACK promises.
     */
    disconnect(): void {
        this._registered = false;
        this.socket.disconnect();
        const err = new Error('Client disconnected.');
        for (const [, pending] of this.pendingAcks) {
            clearTimeout(pending.timer);
            pending.reject(err);
        }
        this.pendingAcks.clear();

        for (const waiter of this.connectWaiters.splice(0)) {
            waiter.reject(err);
        }
    }

    // ── Messaging Operations ─────────────────────────────────────────────────

    /** Send a direct message to a specific user ID. */
    send(to: string, payload: unknown): Promise<SendAck> {
        return this._sendWithAck<SendAck>({ type: 'route', to, payload });
    }

    /** Broadcast a message to all other connected users. */
    broadcast(payload: unknown): Promise<SendAck> {
        return this._sendWithAck<SendAck>({ type: 'broadcast', payload });
    }

    /**
     * Join a named multi-user room (pass a room name string or `{ room }`),
     * or start a 1:1 pair room (`{ with: partnerId }`).
     */
    joinRoom(target: string | { room: string } | { with: string }): Promise<JoinedRoomEvent> {
        if (typeof target === 'string') {
            this.joinedNamedRooms.add(target);
            return this._sendWithAck<JoinedRoomEvent>({ type: 'join-room', room: target });
        }
        if ('room' in target) {
            this.joinedNamedRooms.add(target.room);
            return this._sendWithAck<JoinedRoomEvent>({ type: 'join-room', room: target.room });
        }
        return this._sendWithAck<JoinedRoomEvent>({ type: 'join-room', with: target.with });
    }

    /** Leave a room (defaults to active room on the server if omitted). */
    leaveRoom(roomId?: string): Promise<{ roomId: string }> {
        if (roomId) {
            this.joinedNamedRooms.delete(roomId);
        }
        return this._sendWithAck<{ roomId: string }>({
            type: 'leave-room',
            ...(roomId ? { roomId } : {}),
        });
    }

    /** Send a message to a room (defaults to active room if roomId is omitted). */
    sendToRoom(roomId: string, payload: unknown): Promise<SendAck> {
        return this._sendWithAck<SendAck>({ type: 'room-message', roomId, payload });
    }

    /** Fetch persisted history from the server (optionally filtered by room, user, cursor, or limit). */
    async getHistory(query: Omit<HistoryQuery, 'userId'> = {}): Promise<SerializedMessage[]> {
        const before = query.before instanceof Date ? query.before.toISOString() : query.before;
        const history = await this._sendWithAck<SerializedMessage[]>({
            type: 'get-history',
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
            ...(before ? { before } : {}),
            ...(query.roomId ? { roomId: query.roomId } : {}),
            ...(query.withUser ? { withUser: query.withUser } : {}),
        });

        // Merge into local reactive cache
        for (const item of history) {
            this._recordLocalMessage({
                id: item.id ?? item._id ?? createId(),
                from: item.senderId,
                to: item.recipientId,
                roomId: item.roomId,
                payload: item.payload,
                isBroadcast: item.isBroadcast,
                timestamp: item.timestamp,
            }, false);
        }
        if (history.length > 0) {
            this._emit('messages-changed', [...this._messages]);
        }
        return history;
    }

    /** Update your presence metadata (e.g., `{ displayName: 'Alice', status: 'away' }`). */
    updatePresence(meta: Record<string, unknown>): Promise<SendAck> {
        return this._sendWithAck<SendAck>({ type: 'update-presence', meta });
    }

    /** Emit a typing indicator (globally, to a specific room, or to a specific user). */
    startTyping(scope?: { roomId?: string; to?: string }): void {
        if (!this.isConnected) return;
        this.socket.send({
            type: 'start-typing',
            ...(scope?.roomId ? { roomId: scope.roomId } : {}),
            ...(scope?.to ? { to: scope.to } : {}),
        });
    }

    /** Stop a typing indicator. */
    stopTyping(scope?: { roomId?: string; to?: string }): void {
        if (!this.isConnected) return;
        this.socket.send({
            type: 'stop-typing',
            ...(scope?.roomId ? { roomId: scope.roomId } : {}),
            ...(scope?.to ? { to: scope.to } : {}),
        });
    }

    // ── Event Subscriptions ──────────────────────────────────────────────────

    /** Subscribe to a typed client event. Returns an unsubscribe function. */
    on<K extends MessagingClientEventName>(
        event: K,
        handler: (payload: MessagingClientEvents[K]) => void,
    ): () => void {
        let set = this.listeners.get(event);
        if (!set) {
            set = new Set();
            this.listeners.set(event, set);
        }
        set.add(handler);
        return () => this.off(event, handler);
    }

    /** Unsubscribe a handler from a client event. */
    off<K extends MessagingClientEventName>(
        event: K,
        handler: (payload: MessagingClientEvents[K]) => void,
    ): void {
        this.listeners.get(event)?.delete(handler);
    }

    // ── Internal Wiring ──────────────────────────────────────────────────────

    private _emit<K extends MessagingClientEventName>(event: K, payload: MessagingClientEvents[K]): void {
        const set = this.listeners.get(event);
        if (!set) return;
        for (const fn of set) {
            fn(payload);
        }
    }

    private _sendWithAck<T>(baseFrame: Record<string, unknown>): Promise<T> {
        const ackId = createId();
        const frame = { ...baseFrame, ackId };

        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingAcks.delete(ackId);
                reject(new Error(`Timed out waiting for server acknowledgement (${String(baseFrame.type)}).`));
            }, this.ackTimeoutMs);
            if (typeof (timer as { unref?: () => void }).unref === 'function') {
                (timer as { unref: () => void }).unref();
            }

            this.pendingAcks.set(ackId, { resolve, reject, timer });

            if (this.isConnected) {
                this.socket.send(frame);
            } else if (this.queueOffline) {
                if (this.outbox.length >= this.maxOutboxSize) {
                    this.outbox.shift();
                }
                this.outbox.push({ frame });
            } else {
                clearTimeout(timer);
                this.pendingAcks.delete(ackId);
                reject(new Error('Cannot send while disconnected (queueOffline is disabled).'));
            }
        });
    }

    private _resolveAck(ackId: string | undefined, value: unknown): boolean {
        if (!ackId) return false;
        const pending = this.pendingAcks.get(ackId);
        if (!pending) return false;
        clearTimeout(pending.timer);
        this.pendingAcks.delete(ackId);
        pending.resolve(value);
        return true;
    }

    private _rejectAck(ackId: string | undefined, err: Error): boolean {
        if (!ackId) return false;
        const pending = this.pendingAcks.get(ackId);
        if (!pending) return false;
        clearTimeout(pending.timer);
        this.pendingAcks.delete(ackId);
        pending.reject(err);
        return true;
    }

    private _flushOutboxAndRejoinRooms(): void {
        // Re-join any previously joined named rooms on reconnect
        for (const room of this.joinedNamedRooms) {
            this.socket.send({ type: 'join-room', room });
        }

        // Flush queued offline frames in FIFO order
        while (this.outbox.length > 0 && this.isConnected) {
            const item = this.outbox.shift();
            if (item) {
                this.socket.send(item.frame);
            }
        }
    }

    private _recordLocalMessage(msg: IncomingMessageEvent, emitChange: boolean = true): void {
        if (this._messages.some((m) => m.id === msg.id)) {
            return;
        }
        this._messages.push(msg);
        if (this._messages.length > this.maxLocalMessages) {
            this._messages.shift();
        }
        if (this.localStore) {
            void this.localStore
                .insert({
                    messageId: msg.id,
                    senderId: msg.from,
                    recipientId: msg.to,
                    roomId: msg.roomId,
                    payload: msg.payload,
                    isBroadcast: Boolean(msg.isBroadcast),
                    timestampMs: Date.parse(msg.timestamp) || Date.now(),
                })
                .catch(() => {
                    // Best-effort local persistence
                });
        }
        if (emitChange) {
            this._emit('messages-changed', [...this._messages]);
        }
    }

    private _bindSocketEvents(): void {
        this.socket.onClose((ev) => {
            this._registered = false;
            this._emit('disconnected', { code: ev?.code, reason: ev?.reason });
        });

        this.socket.onError(() => {
            const err = new Error('WebSocket connection error.');
            this._emit('error', err);
            if (!this._registered && this.connectWaiters.length > 0) {
                for (const waiter of this.connectWaiters.splice(0)) {
                    waiter.reject(err);
                }
            }
        });

        this.socket.on('register-success', (msg: WsMessage) => {
            const id = String(msg.id ?? '');
            const meta = msg.meta as Record<string, unknown> | undefined;
            this._clientId = id;
            this._registered = true;

            for (const waiter of this.connectWaiters.splice(0)) {
                waiter.resolve(id);
            }

            this._emit('connected', { clientId: id, meta });
            this._flushOutboxAndRejoinRooms();
        });

        this.socket.on('user-list', (msg: WsMessage) => {
            this._users = Array.isArray(msg.users) ? (msg.users as string[]) : [];
            this._presence = Array.isArray(msg.presence) ? (msg.presence as PresenceUser[]) : [];
            this._emit('user-list', { users: [...this._users], presence: [...this._presence] });
        });

        this.socket.on('user-joined', (msg: WsMessage) => {
            this._emit('user-joined', {
                id: String(msg.id),
                ts: Number(msg.ts ?? Date.now()),
                meta: msg.meta as Record<string, unknown> | undefined,
            });
        });

        this.socket.on('user-left', (msg: WsMessage) => {
            this._emit('user-left', { id: String(msg.id), ts: Number(msg.ts ?? Date.now()) });
        });

        this.socket.on('presence-updated', (msg: WsMessage) => {
            this._emit('presence-updated', {
                id: String(msg.id),
                meta: (msg.meta as Record<string, unknown>) ?? {},
                ts: Number(msg.ts ?? Date.now()),
            });
        });

        this.socket.on('message', (msg: WsMessage) => {
            const event: IncomingMessageEvent = {
                id: String(msg.id ?? createId()),
                from: String(msg.from ?? ''),
                to: typeof msg.to === 'string' ? msg.to : undefined,
                roomId: typeof msg.roomId === 'string' ? msg.roomId : undefined,
                payload: msg.payload,
                isBroadcast: Boolean(msg.isBroadcast),
                timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : new Date().toISOString(),
            };
            this._recordLocalMessage(event);
            this._emit('message', event);
        });

        this.socket.on('message-history', (msg: WsMessage) => {
            const history = Array.isArray(msg.history) ? (msg.history as SerializedMessage[]) : [];
            this._resolveAck(typeof msg.ackId === 'string' ? msg.ackId : undefined, history);
        });

        this.socket.on('joined-room', (msg: WsMessage) => {
            const event: JoinedRoomEvent = {
                roomId: String(msg.roomId),
                with: typeof msg.with === 'string' ? msg.with : undefined,
                members: Array.isArray(msg.members) ? (msg.members as string[]) : [],
            };
            this._resolveAck(typeof msg.ackId === 'string' ? msg.ackId : undefined, event);
            this._emit('room-joined', event);
        });

        this.socket.on('left-room', (msg: WsMessage) => {
            const roomId = String(msg.roomId);
            this.joinedNamedRooms.delete(roomId);
            this._resolveAck(typeof msg.ackId === 'string' ? msg.ackId : undefined, { roomId });
            this._emit('room-left', { roomId });
        });

        this.socket.on('room-user-joined', (msg: WsMessage) => {
            this._emit('room-user-joined', {
                roomId: String(msg.roomId),
                id: String(msg.id),
                members: Array.isArray(msg.members) ? (msg.members as string[]) : [],
                ts: Number(msg.ts ?? Date.now()),
            });
        });

        this.socket.on('room-user-left', (msg: WsMessage) => {
            this._emit('room-user-left', {
                roomId: String(msg.roomId),
                id: String(msg.id),
                members: Array.isArray(msg.members) ? (msg.members as string[]) : [],
                ts: Number(msg.ts ?? Date.now()),
            });
        });

        this.socket.on('partner-left-room', (msg: WsMessage) => {
            this._emit('partner-left-room', { roomId: String(msg.roomId) });
        });

        this.socket.on('user-typing', (msg: WsMessage) => {
            this._emit('typing', {
                id: String(msg.id),
                roomId: typeof msg.roomId === 'string' ? msg.roomId : undefined,
                to: typeof msg.to === 'string' ? msg.to : undefined,
            });
        });

        this.socket.on('user-stopped-typing', (msg: WsMessage) => {
            this._emit('stopped-typing', {
                id: String(msg.id),
                roomId: typeof msg.roomId === 'string' ? msg.roomId : undefined,
                to: typeof msg.to === 'string' ? msg.to : undefined,
            });
        });

        this.socket.on('ack', (msg: WsMessage) => {
            const ack: SendAck = {
                ok: true,
                messageId: typeof msg.messageId === 'string' ? msg.messageId : undefined,
                roomId: typeof msg.roomId === 'string' ? msg.roomId : undefined,
                timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : new Date().toISOString(),
            };
            this._resolveAck(typeof msg.ackId === 'string' ? msg.ackId : undefined, ack);
        });

        this.socket.on('error', (msg: WsMessage) => {
            const err = new Error(typeof msg.message === 'string' ? msg.message : 'MessagingHub error.');
            const handled = this._rejectAck(typeof msg.ackId === 'string' ? msg.ackId : undefined, err);
            if (!handled) {
                this._emit('error', err);
            }
        });
    }
}

/**
 * Convenience factory — creates and immediately connects a MessagingClient.
 */
export function createMessagingClient(
    url: string,
    options?: MessagingClientOptions,
): MessagingClient {
    return new MessagingClient(url, { ...options, autoConnect: true });
}
