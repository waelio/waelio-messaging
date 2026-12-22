import type { PubSubAdapter, PubSubEnvelope } from './types.js';

/**
 * Default single-process in-memory PubSubAdapter.
 * Drop-in replaceable with a Redis/NATS PubSubAdapter for multi-instance deployments.
 */
export class LocalPubSubAdapter implements PubSubAdapter {
    private readonly channels = new Map<string, Set<(event: PubSubEnvelope) => void>>();

    async publish(channel: string, event: PubSubEnvelope): Promise<void> {
        const listeners = this.channels.get(channel);
        if (!listeners) return;
        for (const handler of listeners) {
            handler(event);
        }
    }

    async subscribe(
        channel: string,
        handler: (event: PubSubEnvelope) => void,
    ): Promise<() => void> {
        let listeners = this.channels.get(channel);
        if (!listeners) {
            listeners = new Set();
            this.channels.set(channel, listeners);
        }
        listeners.add(handler);
        return () => {
            listeners?.delete(handler);
            if (listeners?.size === 0) {
                this.channels.delete(channel);
            }
        };
    }

    async close(): Promise<void> {
        this.channels.clear();
    }
}
