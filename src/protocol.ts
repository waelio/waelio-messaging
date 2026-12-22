import { z } from 'zod';

export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024; // 64 KB

export interface StoredMessage {
    _id?: string;
    id?: string;
    senderId: string;
    recipientId?: string;
    roomId?: string;
    payload: unknown;
    isBroadcast: boolean;
    timestamp: Date;
    meta?: Record<string, unknown>;
}

export interface SerializedMessage extends Omit<StoredMessage, 'timestamp'> {
    timestamp: string;
}

export interface PresenceUser {
    id: string;
    meta?: Record<string, unknown>;
    rooms: string[];
    connectedAt: number;
    connections: number;
}

export interface HistoryQuery {
    userId?: string;
    roomId?: string;
    withUser?: string;
    before?: Date | string;
    limit?: number;
}

export function createSafePayloadSchema(maxPayloadBytes: number = DEFAULT_MAX_PAYLOAD_BYTES) {
    return z.unknown().superRefine((val, ctx) => {
        try {
            const serialized = JSON.stringify(val);
            if (serialized === undefined) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Payload is required.' });
                return;
            }
            if (serialized.length > maxPayloadBytes) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Payload exceeds maximum size.' });
            }
        } catch {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Payload is not serializable.' });
        }
    });
}

export function createClientMessageSchema(maxPayloadBytes: number = DEFAULT_MAX_PAYLOAD_BYTES) {
    const SafePayload = createSafePayloadSchema(maxPayloadBytes);
    const idString = z.string().min(1).max(128);
    const optionalAckId = z.string().min(1).max(128).optional();

    return z.discriminatedUnion('type', [
        z.object({
            type: z.literal('route'),
            to: idString,
            payload: SafePayload,
            ackId: optionalAckId,
        }),
        z.object({
            type: z.literal('broadcast'),
            payload: SafePayload,
            ackId: optionalAckId,
        }),
        z.object({
            type: z.literal('get-history'),
            limit: z.number().int().min(1).max(1000).optional(),
            before: z.string().min(1).max(64).optional(),
            roomId: idString.optional(),
            withUser: idString.optional(),
            ackId: optionalAckId,
        }),
        z.object({
            type: z.literal('join-room'),
            with: idString.optional(),
            room: idString.optional(),
            ackId: optionalAckId,
        }),
        z.object({
            type: z.literal('leave-room'),
            roomId: idString.optional(),
            ackId: optionalAckId,
        }),
        z.object({
            type: z.literal('room-message'),
            roomId: idString.optional(),
            payload: SafePayload,
            ackId: optionalAckId,
        }),
        z.object({
            type: z.literal('start-typing'),
            roomId: idString.optional(),
            to: idString.optional(),
        }),
        z.object({
            type: z.literal('stop-typing'),
            roomId: idString.optional(),
            to: idString.optional(),
        }),
        z.object({
            type: z.literal('update-presence'),
            meta: z.record(z.unknown()),
            ackId: optionalAckId,
        }),
        z.object({
            type: z.literal('ping'),
            ts: z.number().optional(),
        }),
    ]);
}

export const ClientMessageSchema = createClientMessageSchema();

export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export type ServerMessage =
    | { type: 'register-success'; id: string; meta?: Record<string, unknown> }
    | { type: 'user-list'; users: string[]; presence: PresenceUser[] }
    | { type: 'user-joined'; id: string; ts: number; meta?: Record<string, unknown> }
    | { type: 'user-left'; id: string; ts: number }
    | { type: 'presence-updated'; id: string; meta: Record<string, unknown>; ts: number }
    | {
        type: 'message';
        id: string;
        from: string;
        to?: string;
        roomId?: string;
        payload: unknown;
        isBroadcast?: boolean;
        timestamp: string;
    }
    | { type: 'message-history'; history: SerializedMessage[]; ackId?: string }
    | { type: 'joined-room'; roomId: string; with?: string; members: string[]; ackId?: string }
    | { type: 'left-room'; roomId: string; ackId?: string }
    | { type: 'room-user-joined'; roomId: string; id: string; members: string[]; ts: number }
    | { type: 'room-user-left'; roomId: string; id: string; members: string[]; ts: number }
    | { type: 'partner-left-room'; roomId: string }
    | { type: 'user-typing'; id: string; roomId?: string; to?: string }
    | { type: 'user-stopped-typing'; id: string; roomId?: string; to?: string }
    | { type: 'ack'; ackId: string; ok: true; messageId?: string; roomId?: string; timestamp: string }
    | { type: 'pong'; ts: number }
    | { type: 'info'; message: string }
    | { type: 'error'; message: string; details?: string[]; ackId?: string };
