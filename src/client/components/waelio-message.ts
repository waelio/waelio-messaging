/// <reference lib="dom" />
/**
 * <waelio-message> custom element
 * Declarative Web Component for sending and receiving real-time messages
 * over WebSockets with MessagingHub.
 *
 * Attributes:
 *  - target: recipient client ID (omit & use broadcast or room to target others)
 *  - room: named room to automatically join and send messages to
 *  - message: message text/payload
 *  - broadcast: boolean attribute to broadcast to all connected users
 *  - ws-url: override WebSocket URL (defaults to same origin)
 *  - token: optional auth token appended as `?token=...`
 *  - send-on: "connect" (default), "manual", or "click"
 *  - reconnect: boolean attribute to auto-reconnect with exponential backoff
 *
 * Methods:
 *  - send(message?: string, target?: string, opts?: { broadcast?: boolean; room?: string })
 *  - joinRoom(room: string)
 *  - leaveRoom(room?: string)
 *  - connect()
 *  - disconnect()
 *
 * Events (CustomEvent):
 *  - connected { clientId }
 *  - disconnected { reason }
 *  - sent { clientId, to, room, payload, broadcast }
 *  - message { id, from, to, roomId, payload, isBroadcast, timestamp }
 *  - user-list { users, presence }
 *  - room-joined { roomId, members }
 *  - error { error }
 */

interface WaelioMessageSendOptions {
    broadcast?: boolean;
    room?: string;
}

type SendOnMode = 'connect' | 'manual' | 'click';

interface HubRegisterSuccess {
    type: 'register-success';
    id: string;
}

type InboundHubMessage =
    | HubRegisterSuccess
    | { type: 'error'; message: string }
    | { type: string; [k: string]: unknown };

const RETRY_DELAYS = [1000, 2000, 5000, 10000, 20000];
const HEARTBEAT_INTERVAL_MS = 25_000;

class WaelioMessageElement extends HTMLElement {
    private ws: WebSocket | null = null;
    private clientId: string = '';
    private registered: boolean = false;
    private attempt = 0;
    private shouldReconnect = true;
    private pendingQueue: Array<() => void> = [];
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private clickHandler: (() => void) | null = null;

    static get observedAttributes() {
        return ['target', 'room', 'message', 'broadcast', 'ws-url', 'token', 'send-on', 'reconnect'];
    }

    get target() { return this.getAttribute('target') || ''; }
    set target(v: string) { this.setAttribute('target', v); }

    get room() { return this.getAttribute('room') || ''; }
    set room(v: string) { this.setAttribute('room', v); }

    get message() { return this.getAttribute('message') || ''; }
    set message(v: string) { this.setAttribute('message', v); }

    get token() { return this.getAttribute('token') || ''; }
    set token(v: string) { this.setAttribute('token', v); }

    get broadcast() { return this.hasAttribute('broadcast'); }
    set broadcast(v: boolean) { v ? this.setAttribute('broadcast', '') : this.removeAttribute('broadcast'); }

    get wsUrl() { return this.getAttribute('ws-url') || this._defaultWsUrl(); }
    set wsUrl(v: string) { this.setAttribute('ws-url', v); }

    get sendOn(): SendOnMode {
        const v = this.getAttribute('send-on');
        return (v === 'manual' || v === 'click') ? v : 'connect';
    }
    set sendOn(v: SendOnMode) { this.setAttribute('send-on', v); }

    get reconnect() { return this.hasAttribute('reconnect'); }
    set reconnect(v: boolean) { v ? this.setAttribute('reconnect', '') : this.removeAttribute('reconnect'); }

    connectedCallback() {
        this.shouldReconnect = true;
        if (!this.hasAttribute('reconnect')) this.reconnect = true;
        if (this.sendOn === 'click') {
            this.style.cursor = 'pointer';
            this.clickHandler = () => this.send();
            this.addEventListener('click', this.clickHandler);
        }
        this.connect();
    }

    disconnectedCallback() {
        this.shouldReconnect = false;
        if (this.clickHandler) {
            this.removeEventListener('click', this.clickHandler);
            this.clickHandler = null;
        }
        this.disconnect();
    }

    attributeChangedCallback() {
        // Getters reflect live attributes.
    }

    connect() {
        if (this.ws) return;
        const baseUrl = this.wsUrl;
        const url = this.token
            ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(this.token)}`
            : baseUrl;

        try {
            this.ws = new WebSocket(url);
        } catch (e) {
            this._emitError(e instanceof Error ? e : new Error(String(e)));
            return;
        }

        this.ws.onopen = () => {
            this.attempt = 0;
            this._startHeartbeat();
        };
        this.ws.onmessage = (ev) => this._handleInbound(ev.data);
        this.ws.onclose = (ev) => {
            const wasRegistered = this.registered;
            this.registered = false;
            this._stopHeartbeat();
            this.ws = null;
            this._emit('disconnected', { reason: ev.reason || 'closed' });
            if (wasRegistered && this.reconnect && this.shouldReconnect) {
                this._scheduleReconnect();
            }
        };
        this.ws.onerror = () => this._emitError(new Error('WebSocket error'));
    }

    disconnect() {
        this._stopHeartbeat();
        if (this.reconnectTimer !== null) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.ws) {
            this.ws.close(1000, 'component detached');
            this.ws = null;
        }
        this.registered = false;
    }

    joinRoom(room: string) {
        if (!room) return;
        this.room = room;
        this._sendRaw({ type: 'join-room', room });
    }

    leaveRoom(room?: string) {
        const targetRoom = room ?? this.room;
        if (!targetRoom) return;
        this._sendRaw({ type: 'leave-room', roomId: targetRoom });
    }

    send(messageOverride?: string, targetOverride?: string, opts: WaelioMessageSendOptions = {}) {
        const payload = (messageOverride ?? this.message).trim();
        const to = targetOverride ?? this.target;
        const room = opts.room ?? this.room;
        const broadcast = opts.broadcast ?? this.broadcast;

        if (!payload) return;
        if (!broadcast && !room && !to) {
            this._emitError(new Error('Missing target, room, or broadcast attribute for send'));
            return;
        }

        const attemptSend = () => {
            const msg = broadcast
                ? { type: 'broadcast', payload }
                : room
                    ? { type: 'room-message', roomId: room, payload }
                    : { type: 'route', to, payload };

            try {
                this.ws?.send(JSON.stringify(msg));
                this._emit('sent', {
                    clientId: this.clientId,
                    to: broadcast || room ? null : to,
                    room: room || null,
                    payload,
                    broadcast,
                });
            } catch (e) {
                this._emitError(e instanceof Error ? e : new Error(String(e)));
            }
        };

        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.registered) {
            this.pendingQueue.push(attemptSend);
            return;
        }
        attemptSend();
    }

    private _sendRaw(frame: Record<string, unknown>) {
        const run = () => {
            if (this.ws?.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify(frame));
            }
        };
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.registered) {
            this.pendingQueue.push(run);
            return;
        }
        run();
    }

    private _handleInbound(raw: unknown) {
        let msg: InboundHubMessage;
        try {
            msg = JSON.parse(String(raw)) as InboundHubMessage;
        } catch {
            return;
        }

        if (msg.type === 'register-success') {
            this.clientId = String(msg.id);
            this.registered = true;
            this._emit('connected', { clientId: this.clientId });

            if (this.room) {
                this.ws?.send(JSON.stringify({ type: 'join-room', room: this.room }));
            }

            if (this.pendingQueue.length > 0) {
                const queued = this.pendingQueue.splice(0);
                for (const fn of queued) fn();
            } else if (this.sendOn === 'connect' && this.message) {
                this.send();
            }
        } else if (msg.type === 'message') {
            this._emit('message', msg);
        } else if (msg.type === 'user-list') {
            this._emit('user-list', msg);
        } else if (msg.type === 'joined-room') {
            this._emit('room-joined', msg);
        } else if (msg.type === 'error') {
            this._emitError(new Error(String(msg.message || 'Hub error')));
        }
    }

    private _startHeartbeat() {
        this._stopHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
            }
        }, HEARTBEAT_INTERVAL_MS);
    }

    private _stopHeartbeat() {
        if (this.heartbeatTimer !== null) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    private _scheduleReconnect() {
        const delay = RETRY_DELAYS[Math.min(this.attempt, RETRY_DELAYS.length - 1)];
        this.attempt++;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.shouldReconnect) return;
            this.connect();
        }, delay);
    }

    private _defaultWsUrl() {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        return `${proto}//${location.host}`;
    }

    private _emit(name: string, detail: unknown) {
        this.dispatchEvent(new CustomEvent(name, { detail }));
    }

    private _emitError(error: Error) {
        this._emit('error', { error });
    }
}

declare global {
    interface HTMLElementTagNameMap {
        'waelio-message': WaelioMessageElement;
    }
}

if (typeof customElements !== 'undefined' && !customElements.get('waelio-message')) {
    customElements.define('waelio-message', WaelioMessageElement);
}

export { WaelioMessageElement };
