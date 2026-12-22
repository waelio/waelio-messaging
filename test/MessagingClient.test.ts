import 'mocha';
import { expect } from 'chai';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket as NodeWebSocket } from 'ws';

if (typeof globalThis.WebSocket === 'undefined') {
    (globalThis as unknown as { WebSocket: typeof NodeWebSocket }).WebSocket = NodeWebSocket;
}
import {
    MessagingHub,
    MemoryMessageStore,
    LocalPubSubAdapter,
    createRealDBStore,
    createWebhookDispatcher,
    verifyWebhookSignature,
    type RealDBCollectionLike,
    type RealDBMessageRecord,
} from '../src/index.js';
import { MessagingClient } from '../src/sdk/index.js';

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

describe('MessagingClient & Upgraded MessagingHub', () => {
    it('connects via @waelio/sockets, sends DMs and broadcasts with ACKs', async () => {
        const ctx = await startHub();
        const a = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0 });
        const b = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0 });

        try {
            const [aId, bId] = await Promise.all([a.connect(), b.connect()]);
            expect(aId).to.be.a('string').with.length.greaterThan(0);
            expect(bId).to.not.equal(aId);

            const receivedDm = new Promise<any>((resolve) => {
                b.on('message', (msg) => {
                    if (!msg.isBroadcast) resolve(msg);
                });
            });

            const dmAck = await a.send(bId, { text: 'hello direct' });
            expect(dmAck.ok).to.equal(true);
            expect(dmAck.messageId).to.be.a('string');

            const dm = await receivedDm;
            expect(dm.from).to.equal(aId);
            expect(dm.payload).to.deep.equal({ text: 'hello direct' });
            expect(b.messages.length).to.equal(1);

            const receivedBroadcast = new Promise<any>((resolve) => {
                b.on('message', (msg) => {
                    if (msg.isBroadcast) resolve(msg);
                });
            });
            const bAck = await a.broadcast({ announcement: 'hi all' });
            expect(bAck.ok).to.equal(true);

            const bc = await receivedBroadcast;
            expect(bc.payload).to.deep.equal({ announcement: 'hi all' });
        } finally {
            a.disconnect();
            b.disconnect();
            await ctx.stop();
        }
    });

    it('supports named multi-user rooms, member notifications, and leaveRoom', async () => {
        const ctx = await startHub();
        const a = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0 });
        const b = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0 });
        const c = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0 });

        try {
            const [aId, bId, cId] = await Promise.all([a.connect(), b.connect(), c.connect()]);

            const aJoin = await a.joinRoom('engineering');
            expect(aJoin.roomId).to.equal('engineering');
            expect(aJoin.members).to.deep.equal([aId]);

            const userJoinedRoom = new Promise<any>((resolve) => a.on('room-user-joined', resolve));
            await b.joinRoom('engineering');
            const joinedEvt = await userJoinedRoom;
            expect(joinedEvt.id).to.equal(bId);
            expect(joinedEvt.members).to.include.members([aId, bId]);

            await c.joinRoom('engineering');

            const bMsgPromise = new Promise<any>((resolve) => b.on('message', resolve));
            const cMsgPromise = new Promise<any>((resolve) => c.on('message', resolve));
            await a.sendToRoom('engineering', { text: 'hello team' });

            const [bMsg, cMsg] = await Promise.all([bMsgPromise, cMsgPromise]);
            expect(bMsg.roomId).to.equal('engineering');
            expect(bMsg.payload).to.deep.equal({ text: 'hello team' });
            expect(cMsg.payload).to.deep.equal({ text: 'hello team' });

            const userLeftRoom = new Promise<any>((resolve) => a.on('room-user-left', resolve));
            const left = await c.leaveRoom('engineering');
            expect(left.roomId).to.equal('engineering');
            const leftEvt = await userLeftRoom;
            expect(leftEvt.id).to.equal(cId);
            expect(ctx.hub.getRoomMembers('engineering')).to.have.members([aId, bId]);
        } finally {
            a.disconnect();
            b.disconnect();
            c.disconnect();
            await ctx.stop();
        }
    });

    it('queues messages sent while offline and flushes them on connect', async () => {
        const ctx = await startHub();
        const receiver = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0 });
        const sender = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0, queueOffline: true });

        try {
            await receiver.connect();
            const gotBroadcast = new Promise<any>((resolve) => receiver.on('message', resolve));

            // Enqueue BEFORE connecting
            const ackPromise = sender.broadcast({ offline: true, seq: 1 });
            expect(sender.pendingOutboxCount).to.equal(1);

            await sender.connect();
            const ack = await ackPromise;
            expect(ack.ok).to.equal(true);
            expect(sender.pendingOutboxCount).to.equal(0);

            const received = await gotBroadcast;
            expect(received.payload).to.deep.equal({ offline: true, seq: 1 });
        } finally {
            sender.disconnect();
            receiver.disconnect();
            await ctx.stop();
        }
    });

    it('supports custom authenticate(), presence metadata, and multi-tab users', async () => {
        const ctx = await startHub({
            authenticate: (req) => {
                const url = new URL(req.url ?? '/', 'http://localhost');
                const user = url.searchParams.get('token');
                if (!user || !user.startsWith('user:')) return null;
                return { userId: user.slice(5), meta: { role: 'member' } };
            },
        });

        const aliceTab1 = new MessagingClient(ctx.url, { token: 'user:alice', reconnect: false, heartbeatInterval: 0 });
        const aliceTab2 = new MessagingClient(ctx.url, { token: 'user:alice', reconnect: false, heartbeatInterval: 0 });
        const bob = new MessagingClient(ctx.url, { token: 'user:bob', reconnect: false, heartbeatInterval: 0 });

        try {
            expect(await aliceTab1.connect()).to.equal('alice');
            expect(await aliceTab2.connect()).to.equal('alice');
            expect(await bob.connect()).to.equal('bob');

            expect(ctx.hub.getConnectedUsers()).to.have.members(['alice', 'bob']);
            const alicePresence = ctx.hub.getPresence().find((p) => p.id === 'alice');
            expect(alicePresence?.connections).to.equal(2);
            expect(alicePresence?.meta).to.deep.equal({ role: 'member' });

            // Direct message from Bob reaches BOTH of Alice's tabs
            const t1Msg = new Promise<any>((resolve) => aliceTab1.on('message', resolve));
            const t2Msg = new Promise<any>((resolve) => aliceTab2.on('message', resolve));
            await bob.send('alice', 'multi-tab hello');
            expect((await t1Msg).payload).to.equal('multi-tab hello');
            expect((await t2Msg).payload).to.equal('multi-tab hello');

            // Presence update propagates
            const presenceUpdated = new Promise<any>((resolve) => bob.on('presence-updated', resolve));
            await aliceTab1.updatePresence({ status: 'busy' });
            const evt = await presenceUpdated;
            expect(evt.id).to.equal('alice');
            expect(evt.meta).to.deep.equal({ role: 'member', status: 'busy' });

            // Closing one tab does NOT fire user-left while the second tab stays open
            let aliceLeft = false;
            bob.on('user-left', (e) => {
                if (e.id === 'alice') aliceLeft = true;
            });
            aliceTab1.disconnect();
            await new Promise((r) => setTimeout(r, 80));
            expect(aliceLeft).to.equal(false);
            expect(ctx.hub.getConnectedUsers()).to.include('alice');
        } finally {
            aliceTab1.disconnect();
            aliceTab2.disconnect();
            bob.disconnect();
            await ctx.stop();
        }
    });

    it('returns the LATEST N messages in chronological order (fixes oldest-N bug)', async () => {
        const store = new MemoryMessageStore({ maxMessages: 20 });
        for (let i = 1; i <= 10; i++) {
            await store.save({
                senderId: 'alice',
                payload: `msg-${i}`,
                isBroadcast: true,
                timestamp: new Date(1_700_000_000_000 + i * 1000),
            });
        }

        const latest3 = await store.getHistory({ userId: 'alice', limit: 3 });
        expect(latest3.map((m) => m.payload)).to.deep.equal(['msg-8', 'msg-9', 'msg-10']);

        const beforeMsg8 = await store.getHistory({
            userId: 'alice',
            before: latest3[0].timestamp,
            limit: 2,
        });
        expect(beforeMsg8.map((m) => m.payload)).to.deep.equal(['msg-6', 'msg-7']);
    });

    it('persists and queries messages through RealDBMessageStore adapter', async () => {
        const docs: Array<RealDBMessageRecord & { id: string }> = [];
        const fakeRealDBCollection: RealDBCollectionLike<RealDBMessageRecord> = {
            async insert(data) {
                const record = { ...(data as RealDBMessageRecord), id: `doc-${docs.length + 1}` };
                docs.push(record);
                return record;
            },
            async findAll() {
                return [...docs];
            },
        };

        const store = createRealDBStore(fakeRealDBCollection);
        const ctx = await startHub({ store });
        const client = new MessagingClient(ctx.url, { reconnect: false, heartbeatInterval: 0 });

        try {
            await client.connect();
            await client.joinRoom('sync-room');
            await client.sendToRoom('sync-room', { key: 'v1' });
            await client.sendToRoom('sync-room', { key: 'v2' });

            const history = await client.getHistory({ roomId: 'sync-room', limit: 10 });
            expect(history.map((h) => h.payload)).to.deep.equal([{ key: 'v1' }, { key: 'v2' }]);
        } finally {
            client.disconnect();
            await ctx.stop();
        }
    });

    it('fans out room messages across two MessagingHub nodes via shared PubSubAdapter', async () => {
        const pubsub = new LocalPubSubAdapter();
        const nodeA = await startHub({ pubsub });
        const nodeB = await startHub({ pubsub });

        const clientA = new MessagingClient(nodeA.url, { reconnect: false, heartbeatInterval: 0 });
        const clientB = new MessagingClient(nodeB.url, { reconnect: false, heartbeatInterval: 0 });

        try {
            await Promise.all([clientA.connect(), clientB.connect()]);
            await Promise.all([clientA.joinRoom('global-room'), clientB.joinRoom('global-room')]);

            const gotOnNodeB = new Promise<any>((resolve) => clientB.on('message', resolve));
            await clientA.sendToRoom('global-room', { crossNode: true });

            const msg = await gotOnNodeB;
            expect(msg.roomId).to.equal('global-room');
            expect(msg.payload).to.deep.equal({ crossNode: true });
        } finally {
            clientA.disconnect();
            clientB.disconnect();
            await nodeA.stop();
            await nodeB.stop();
        }
    });

    it('dispatches HMAC-SHA256 signed webhooks for hub events', async () => {
        let receivedBody = '';
        let receivedSig = '';
        let receivedEventHeader = '';

        const webhookServer = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                receivedBody = Buffer.concat(chunks).toString('utf8');
                receivedSig = String(req.headers['x-webhook-signature'] ?? '');
                receivedEventHeader = String(req.headers['x-waelio-event'] ?? '');
                res.writeHead(200);
                res.end('ok');
            });
        });
        await new Promise<void>((resolve) => webhookServer.listen(0, resolve));
        const whPort = (webhookServer.address() as AddressInfo).port;

        try {
            const dispatch = createWebhookDispatcher({
                url: `http://127.0.0.1:${whPort}/hook`,
                secret: 'wh-secret-123',
                events: ['message'],
            });

            await dispatch({
                event: 'message',
                timestamp: new Date().toISOString(),
                data: { text: 'signed payload' },
            });

            expect(receivedEventHeader).to.equal('message');
            expect(verifyWebhookSignature(receivedBody, receivedSig, 'wh-secret-123')).to.equal(true);
            expect(verifyWebhookSignature(receivedBody, receivedSig, 'wrong-secret')).to.equal(false);
        } finally {
            await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
        }
    });
});
