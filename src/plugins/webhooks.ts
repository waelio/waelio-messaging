import crypto from 'node:crypto';
import { createLogger } from '../logger.js';

const log = createLogger('Webhooks');

export type HubWebhookEventType =
    | 'message'
    | 'user-joined'
    | 'user-left'
    | 'room-joined'
    | 'room-left';

export interface HubWebhookEvent {
    event: HubWebhookEventType;
    timestamp: string;
    data: Record<string, unknown>;
}

export interface WebhookConfig {
    /** Destination URL that receives HTTP POST JSON payloads. */
    url: string;
    /** Optional HMAC-SHA256 secret sent in the `x-webhook-signature: sha256=...` header. */
    secret?: string;
    /** Optional list of event types to forward. Omit to forward all events. */
    events?: HubWebhookEventType[];
    /** Extra HTTP headers to attach to every request. */
    headers?: Record<string, string>;
    /** Request timeout in milliseconds. Default: 5000. */
    timeoutMs?: number;
    /** Optional error handler instead of logging warnings. */
    onError?: (error: unknown, event: HubWebhookEvent) => void;
}

/**
 * Compute an HMAC-SHA256 webhook signature (`sha256=<hex>`).
 */
export function signWebhookPayload(body: string, secret: string): string {
    return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

/**
 * Verify an HMAC-SHA256 webhook signature using constant-time comparison.
 */
export function verifyWebhookSignature(
    rawBody: string | Buffer,
    signatureHeader: string | undefined,
    secret: string,
): boolean {
    if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
        return false;
    }
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    const a = Buffer.from(signatureHeader);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Creates a reusable fire-and-forget webhook dispatcher for MessagingHub events.
 */
export function createWebhookDispatcher(configs: WebhookConfig | WebhookConfig[]) {
    const list = (Array.isArray(configs) ? configs : [configs]).filter((c) => Boolean(c.url));

    return async function dispatch(event: HubWebhookEvent): Promise<void> {
        if (list.length === 0) return;

        const body = JSON.stringify(event);

        await Promise.all(
            list.map(async (cfg) => {
                if (cfg.events && cfg.events.length > 0 && !cfg.events.includes(event.event)) {
                    return;
                }

                const headers: Record<string, string> = {
                    'Content-Type': 'application/json',
                    'x-waelio-event': event.event,
                    ...cfg.headers,
                };

                if (cfg.secret) {
                    headers['x-webhook-signature'] = signWebhookPayload(body, cfg.secret);
                }

                try {
                    const signal =
                        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
                            ? AbortSignal.timeout(cfg.timeoutMs ?? 5000)
                            : undefined;

                    const res = await fetch(cfg.url, {
                        method: 'POST',
                        headers,
                        body,
                        signal,
                    });

                    if (!res.ok) {
                        const err = new Error(`Webhook POST to ${cfg.url} failed with status ${res.status}`);
                        if (cfg.onError) cfg.onError(err, event);
                        else log.warn({ url: cfg.url, status: res.status, event: event.event }, err.message);
                    }
                } catch (err) {
                    if (cfg.onError) cfg.onError(err, event);
                    else log.warn({ err, url: cfg.url, event: event.event }, 'Webhook POST error.');
                }
            }),
        );
    };
}
