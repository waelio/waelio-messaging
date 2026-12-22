import 'mocha';
import { expect } from 'chai';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { MessagingHub } from '../src/index.js';
import { createSiteBridge } from '../src/sdk/SiteBridge.js';

if (typeof globalThis.WebSocket === 'undefined') {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = WebSocket;
}

async function startHub(options: ConstructorParameters<typeof MessagingHub>[1] = {}) {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    const hub = new MessagingHub(server, { heartbeatIntervalMs: 0, ...options });
    await hub.ready;
    return {
        server,
        hub,
        port,
        url: `ws://127.0.0.1:${port}`,
        async stop() {
            await hub.shutdown();
            if (server.listening) {
                await new Promise<void>((resolve) => server.close(() => resolve()));
            }
        },
    };
}

describe('SiteBridge — Cross-Site Data Sharing & RPC', () => {
    it('shares live state between two websites and auto-syncs late joiners', async () => {
        const ctx = await startHub();
        const siteA = createSiteBridge(ctx.url, {
            site: 'storefront',
            channel: 'session-42',
            reconnect: false,
            heartbeatInterval: 0,
        });
        const siteB = createSiteBridge(ctx.url, {
            site: 'checkout',
            channel: 'session-42',
            reconnect: false,
            heartbeatInterval: 0,
        });

        try {
            await siteA.connect();
            // Site A shares data BEFORE Site B even opens
            await siteA.share('cart', { items: ['keyboard'], total: 120 });

            // Site B connects later and should automatically hydrate 'cart'
            await siteB.connect();
            expect(siteB.getShared('cart')).to.deep.equal({ items: ['keyboard'], total: 120 });

            // Live updates flow immediately to listeners
            const liveUpdate = new Promise<{ data: any; fromSite: string }>((resolve) => {
                siteB.onShared('theme', (data, meta) => resolve({ data, fromSite: meta.fromSite }), {
                    immediate: false,
                });
            });

            await siteA.share('theme', { mode: 'dark' });
            const received = await liveUpdate;
            expect(received).to.deep.equal({
                data: { mode: 'dark' },
                fromSite: 'storefront',
            });
        } finally {
            siteA.disconnect();
            siteB.disconnect();
            await ctx.stop();
        }
    });

    it('performs typed cross-site request/response RPC and propagates errors', async () => {
        const ctx = await startHub();
        const storefront = createSiteBridge(ctx.url, {
            site: 'storefront',
            channel: 'rpc-demo',
            reconnect: false,
            heartbeatInterval: 0,
        });
        const billing = createSiteBridge(ctx.url, {
            site: 'billing',
            channel: 'rpc-demo',
            reconnect: false,
            heartbeatInterval: 0,
        });

        try {
            await Promise.all([storefront.connect(), billing.connect()]);

            billing.respond<{ userId: string }, { plan: string; active: boolean }>(
                'get-subscription',
                async (params, meta) => {
                    expect(meta.fromSite).to.equal('storefront');
                    if (params.userId === 'missing') {
                        throw new Error('Subscription not found');
                    }
                    return { plan: 'pro', active: true };
                },
            );

            const sub = await storefront.request<{ plan: string; active: boolean }>(
                'get-subscription',
                { userId: 'u-123' },
                { targetSite: 'billing' },
            );
            expect(sub).to.deep.equal({ plan: 'pro', active: true });

            // Responder errors propagate cleanly to caller
            let caughtMessage = '';
            try {
                await storefront.request('get-subscription', { userId: 'missing' });
            } catch (err) {
                caughtMessage = err instanceof Error ? err.message : String(err);
            }
            expect(caughtMessage).to.equal('Subscription not found');

            // Timeout triggers if no responder exists
            let timeoutMessage = '';
            try {
                await storefront.request('unhandled-action', {}, { timeoutMs: 250 });
            } catch (err) {
                timeoutMessage = err instanceof Error ? err.message : String(err);
            }
            expect(timeoutMessage).to.include('timed out');
        } finally {
            storefront.disconnect();
            billing.disconnect();
            await ctx.stop();
        }
    });

    it('delivers cross-site one-way events', async () => {
        const ctx = await startHub();
        const siteA = createSiteBridge(ctx.url, {
            site: 'portal',
            channel: 'events-demo',
            reconnect: false,
            heartbeatInterval: 0,
        });
        const siteB = createSiteBridge(ctx.url, {
            site: 'analytics',
            channel: 'events-demo',
            reconnect: false,
            heartbeatInterval: 0,
        });

        try {
            await Promise.all([siteA.connect(), siteB.connect()]);

            const gotEvent = new Promise<any>((resolve) => {
                siteB.onEvent('order-completed', (payload, meta) => resolve({ payload, meta }));
            });

            await siteA.emit('order-completed', { orderId: 'ORD-55', amount: 49 });
            const evt = await gotEvent;
            expect(evt.payload).to.deep.equal({ orderId: 'ORD-55', amount: 49 });
            expect(evt.meta.fromSite).to.equal('portal');
        } finally {
            siteA.disconnect();
            siteB.disconnect();
            await ctx.stop();
        }
    });

    it('enforces allowedOrigins on MessagingHub WebSocket handshakes', async () => {
        const ctx = await startHub({
            allowedOrigins: ['https://site-a.com', 'https://site-b.com'],
        });

        try {
            // Allowed origin connects cleanly
            await new Promise<void>((resolve, reject) => {
                const ws = new WebSocket(ctx.url, { headers: { Origin: 'https://site-a.com' } });
                ws.on('error', reject);
                ws.on('message', (data) => {
                    const msg = JSON.parse(data.toString());
                    if (msg.type === 'register-success') {
                        ws.close();
                        resolve();
                    }
                });
            });

            // Disallowed origin is rejected with 403
            await new Promise<void>((resolve, reject) => {
                const ws = new WebSocket(ctx.url, { headers: { Origin: 'https://evil-site.com' } });
                ws.on('open', () => reject(new Error('Disallowed origin should not connect')));
                ws.on('unexpected-response', (_req, res) => {
                    expect(res.statusCode).to.equal(403);
                    resolve();
                });
                ws.on('error', () => {
                    // ws also emits error after unexpected-response if unhandled
                });
            });
        } finally {
            await ctx.stop();
        }
    });
});
