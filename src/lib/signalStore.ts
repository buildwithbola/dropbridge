import { Redis } from "@upstash/redis";

export interface PeerDevicePayload {
  id: string;
  name: string;
  kind: "desktop" | "mobile" | "tablet";
  os: string;
}

interface StoredPeerRecord {
  peerId: string;
  device: PeerDevicePayload;
  joinedAt: number;
}

interface MemRoomState {
  peers: Map<string, StoredPeerRecord>;
  seen: Map<string, number>;
  queues: Map<string, Record<string, unknown>[]>;
  lastActivity: number;
}

export interface RegisterPeerResult {
  status: "ok" | "not_found" | "full";
  code: string;
  displayCode: string;
  otherPeer: {
    peerId: string;
    device: PeerDevicePayload;
    online: boolean;
  } | null;
  drainedMessages: Record<string, unknown>[];
}

const ROOM_TTL_SEC = 24 * 60 * 60; // 24 hours
const QUEUE_TTL_SEC = 3600; // 1 hour
const PEER_STALE_MS = 60_000;
const PEER_ONLINE_MS = 25_000;
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const globalStore = globalThis as unknown as {
  __DROPBRIDGE_V2_ROOMS__?: Map<string, MemRoomState>;
  __DROPBRIDGE_V2_LOCKS__?: Map<string, Promise<unknown>>;
  __DROPBRIDGE_REDIS__?: Redis | null;
};

const memRooms: Map<string, MemRoomState> =
  globalStore.__DROPBRIDGE_V2_ROOMS__ || (globalStore.__DROPBRIDGE_V2_ROOMS__ = new Map());
const memLocks: Map<string, Promise<unknown>> =
  globalStore.__DROPBRIDGE_V2_LOCKS__ || (globalStore.__DROPBRIDGE_V2_LOCKS__ = new Map());

async function withMemLock<T>(roomKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = memLocks.get(roomKey) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  memLocks.set(roomKey, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (memLocks.get(roomKey) === chained) {
      memLocks.delete(roomKey);
    }
  }
}

function getRedis(): Redis | null {
  if (globalStore.__DROPBRIDGE_REDIS__ !== undefined) {
    return globalStore.__DROPBRIDGE_REDIS__;
  }
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) {
    globalStore.__DROPBRIDGE_REDIS__ = new Redis({ url, token });
  } else {
    globalStore.__DROPBRIDGE_REDIS__ = null;
  }
  return globalStore.__DROPBRIDGE_REDIS__;
}

export function normalizeSignalCode(raw: string): string {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
}

export function formatSignalDisplayCode(normalized: string): string {
  if (normalized.length <= 5) return normalized;
  return `${normalized.slice(0, 5)}-${normalized.slice(5, 8)}`;
}

export function generateSignalRoomCode(): string {
  let digits = "";
  for (let i = 0; i < 5; i++) digits += String(Math.floor(Math.random() * 10));
  let suffix = "";
  for (let i = 0; i < 3; i++) suffix += ALPHA[Math.floor(Math.random() * ALPHA.length)];
  return `${digits}${suffix}`;
}

function parseJsonValue<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object") {
    return raw as T;
  }
  return null;
}

function peersKey(code: string): string {
  return `db:v2:peers:${code}`;
}

function seenKey(code: string): string {
  return `db:v2:seen:${code}`;
}

function queueKey(code: string, peerId: string): string {
  return `db:v2:q:${code}:${peerId}`;
}

async function drainRedisQueue(redis: Redis, key: string): Promise<Record<string, unknown>[]> {
  const script = `
    local msgs = redis.call('LRANGE', KEYS[1], 0, -1)
    if #msgs > 0 then
      redis.call('DEL', KEYS[1])
    end
    return msgs
  `;
  const raw = (await redis.eval(script, [key], [])) as unknown[];
  if (!Array.isArray(raw)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of raw) {
    const parsed = parseJsonValue<Record<string, unknown>>(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export async function registerPeerInRoom(params: {
  code: string;
  peerId: string;
  device: PeerDevicePayload;
  allowCreate: boolean;
  silent?: boolean;
}): Promise<RegisterPeerResult> {
  const code = normalizeSignalCode(params.code);
  const displayCode = formatSignalDisplayCode(code);
  const now = Date.now();
  const redis = getRedis();

  if (redis) {
    const pKey = peersKey(code);
    const sKey = seenKey(code);

    const [rawPeers, rawSeen] = await Promise.all([
      redis.hgetall<Record<string, unknown>>(pKey),
      redis.hgetall<Record<string, unknown>>(sKey),
    ]);

    const peersMap = new Map<string, StoredPeerRecord>();
    const seenMap = new Map<string, number>();
    const stalePeerIds: string[] = [];

    if (rawPeers) {
      for (const [pid, val] of Object.entries(rawPeers)) {
        const rec = parseJsonValue<StoredPeerRecord>(val);
        const lastSeen = Number(rawSeen?.[pid] ?? rec?.joinedAt ?? 0);
        if (!rec || now - lastSeen > PEER_STALE_MS) {
          stalePeerIds.push(pid);
          continue;
        }
        if (rec.device?.id === params.device.id && pid !== params.peerId) {
          stalePeerIds.push(pid);
          continue;
        }
        peersMap.set(pid, rec);
        seenMap.set(pid, lastSeen);
      }
    }

    if (stalePeerIds.length > 0) {
      await Promise.all([
        redis.hdel(pKey, ...stalePeerIds),
        redis.hdel(sKey, ...stalePeerIds),
        ...stalePeerIds.map((pid) => redis.del(queueKey(code, pid))),
      ]);
    }

    const wasAlreadyRegistered = peersMap.has(params.peerId);
    const otherEntries = Array.from(peersMap.values()).filter((p) => p.peerId !== params.peerId);

    if (!params.allowCreate && peersMap.size === 0) {
      return {
        status: "not_found",
        code,
        displayCode,
        otherPeer: null,
        drainedMessages: [],
      };
    }

    if (otherEntries.length >= 2 || (!wasAlreadyRegistered && otherEntries.length >= 2)) {
      return {
        status: "full",
        code,
        displayCode,
        otherPeer: null,
        drainedMessages: [],
      };
    }
    if (!wasAlreadyRegistered && peersMap.size >= 2) {
      return {
        status: "full",
        code,
        displayCode,
        otherPeer: null,
        drainedMessages: [],
      };
    }

    const record: StoredPeerRecord = {
      peerId: params.peerId,
      device: params.device,
      joinedAt: peersMap.get(params.peerId)?.joinedAt || now,
    };

    const writeOps: Promise<unknown>[] = [
      redis.hset(pKey, { [params.peerId]: JSON.stringify(record) }),
      redis.hset(sKey, { [params.peerId]: String(now) }),
      redis.expire(pKey, ROOM_TTL_SEC),
      redis.expire(sKey, ROOM_TTL_SEC),
    ];

    const other = otherEntries[0] || null;
    if (other && !params.silent && !wasAlreadyRegistered) {
      const qk = queueKey(code, other.peerId);
      writeOps.push(
        redis.rpush(
          qk,
          JSON.stringify({
            type: "peer-joined",
            peerId: params.peerId,
            device: params.device,
          })
        ),
        redis.expire(qk, QUEUE_TTL_SEC)
      );
    }

    await Promise.all(writeOps);
    const drainedMessages = await drainRedisQueue(redis, queueKey(code, params.peerId));

    return {
      status: "ok",
      code,
      displayCode,
      otherPeer: other
        ? {
            peerId: other.peerId,
            device: other.device,
            online: now - (seenMap.get(other.peerId) || 0) < PEER_ONLINE_MS,
          }
        : null,
      drainedMessages,
    };
  }

  return withMemLock(code, async () => {
    let room = memRooms.get(code) || null;
    if (room && now - room.lastActivity > ROOM_TTL_SEC * 1000) {
      memRooms.delete(code);
      room = null;
    }

    if (room) {
      for (const [pid, rec] of Array.from(room.peers.entries())) {
        const lastSeen = room.seen.get(pid) ?? rec.joinedAt;
        if (now - lastSeen > PEER_STALE_MS || (rec.device?.id === params.device.id && pid !== params.peerId)) {
          room.peers.delete(pid);
          room.seen.delete(pid);
          room.queues.delete(pid);
        }
      }
    }

    if (!params.allowCreate && (!room || room.peers.size === 0)) {
      return {
        status: "not_found",
        code,
        displayCode,
        otherPeer: null,
        drainedMessages: [],
      };
    }

    if (!room) {
      room = {
        peers: new Map(),
        seen: new Map(),
        queues: new Map(),
        lastActivity: now,
      };
      memRooms.set(code, room);
    }

    const wasAlreadyRegistered = room.peers.has(params.peerId);
    if (!wasAlreadyRegistered && room.peers.size >= 2) {
      return {
        status: "full",
        code,
        displayCode,
        otherPeer: null,
        drainedMessages: [],
      };
    }

    room.peers.set(params.peerId, {
      peerId: params.peerId,
      device: params.device,
      joinedAt: room.peers.get(params.peerId)?.joinedAt || now,
    });
    room.seen.set(params.peerId, now);
    room.lastActivity = now;

    let other: StoredPeerRecord | null = null;
    for (const [pid, rec] of room.peers.entries()) {
      if (pid !== params.peerId) {
        other = rec;
        break;
      }
    }

    if (other && !params.silent && !wasAlreadyRegistered) {
      const q = room.queues.get(other.peerId) || [];
      q.push({
        type: "peer-joined",
        peerId: params.peerId,
        device: params.device,
      });
      room.queues.set(other.peerId, q);
    }

    const ownQueue = room.queues.get(params.peerId) || [];
    const drainedMessages = ownQueue.splice(0, ownQueue.length);

    return {
      status: "ok",
      code,
      displayCode,
      otherPeer: other
        ? {
            peerId: other.peerId,
            device: other.device,
            online: now - (room.seen.get(other.peerId) || 0) < PEER_ONLINE_MS,
          }
        : null,
      drainedMessages,
    };
  });
}

export async function pollPeerQueue(
  codeRaw: string,
  peerId: string
): Promise<{
  registered: boolean;
  messages: Record<string, unknown>[];
  peerOnline: boolean;
}> {
  const code = normalizeSignalCode(codeRaw);
  const now = Date.now();
  const redis = getRedis();

  if (redis) {
    const pKey = peersKey(code);
    const sKey = seenKey(code);
    const [rawPeers, rawSeen] = await Promise.all([
      redis.hgetall<Record<string, unknown>>(pKey),
      redis.hgetall<Record<string, unknown>>(sKey),
    ]);

    if (!rawPeers || !rawPeers[peerId]) {
      return { registered: false, messages: [], peerOnline: false };
    }

    let peerOnline = false;
    for (const pid of Object.keys(rawPeers)) {
      if (pid === peerId) continue;
      const otherSeen = Number(rawSeen?.[pid] ?? 0);
      if (now - otherSeen < PEER_ONLINE_MS) {
        peerOnline = true;
        break;
      }
    }

    const [, , , messages] = await Promise.all([
      redis.hset(sKey, { [peerId]: String(now) }),
      redis.expire(pKey, ROOM_TTL_SEC),
      redis.expire(sKey, ROOM_TTL_SEC),
      drainRedisQueue(redis, queueKey(code, peerId)),
    ]);

    return { registered: true, messages, peerOnline };
  }

  return withMemLock(code, async () => {
    const room = memRooms.get(code);
    if (!room || !room.peers.has(peerId)) {
      return { registered: false, messages: [], peerOnline: false };
    }

    room.seen.set(peerId, now);
    room.lastActivity = now;

    let peerOnline = false;
    for (const pid of room.peers.keys()) {
      if (pid === peerId) continue;
      const otherSeen = room.seen.get(pid) || 0;
      if (now - otherSeen < PEER_ONLINE_MS) {
        peerOnline = true;
        break;
      }
    }

    const q = room.queues.get(peerId) || [];
    const messages = q.splice(0, q.length);
    return { registered: true, messages, peerOnline };
  });
}

export async function pushToOtherPeer(
  codeRaw: string,
  fromPeerId: string,
  message: Record<string, unknown>
): Promise<{
  registered: boolean;
  drainedMessages: Record<string, unknown>[];
  peerOnline: boolean;
}> {
  const code = normalizeSignalCode(codeRaw);
  const now = Date.now();
  const redis = getRedis();

  if (redis) {
    const pKey = peersKey(code);
    const sKey = seenKey(code);
    const [rawPeers, rawSeen] = await Promise.all([
      redis.hgetall<Record<string, unknown>>(pKey),
      redis.hgetall<Record<string, unknown>>(sKey),
    ]);

    if (!rawPeers || !rawPeers[fromPeerId]) {
      return { registered: false, drainedMessages: [], peerOnline: false };
    }

    let otherPeerId: string | null = null;
    let peerOnline = false;
    for (const pid of Object.keys(rawPeers)) {
      if (pid === fromPeerId) continue;
      const seenAt = Number(rawSeen?.[pid] ?? 0);
      if (now - seenAt < PEER_STALE_MS) {
        otherPeerId = pid;
        peerOnline = now - seenAt < PEER_ONLINE_MS;
        break;
      }
    }

    const ops: Promise<unknown>[] = [
      redis.hset(sKey, { [fromPeerId]: String(now) }),
      redis.expire(sKey, ROOM_TTL_SEC),
    ];

    if (otherPeerId) {
      const qk = queueKey(code, otherPeerId);
      ops.push(redis.rpush(qk, JSON.stringify(message)), redis.expire(qk, QUEUE_TTL_SEC));
    }

    await Promise.all(ops);
    const drainedMessages = await drainRedisQueue(redis, queueKey(code, fromPeerId));
    return { registered: true, drainedMessages, peerOnline };
  }

  return withMemLock(code, async () => {
    const room = memRooms.get(code);
    if (!room || !room.peers.has(fromPeerId)) {
      return { registered: false, drainedMessages: [], peerOnline: false };
    }

    room.seen.set(fromPeerId, now);
    room.lastActivity = now;

    let otherPeerId: string | null = null;
    let peerOnline = false;
    for (const pid of room.peers.keys()) {
      if (pid === fromPeerId) continue;
      const seenAt = room.seen.get(pid) || 0;
      if (now - seenAt < PEER_STALE_MS) {
        otherPeerId = pid;
        peerOnline = now - seenAt < PEER_ONLINE_MS;
        break;
      }
    }

    if (otherPeerId) {
      const q = room.queues.get(otherPeerId) || [];
      q.push(message);
      room.queues.set(otherPeerId, q);
    }

    const ownQueue = room.queues.get(fromPeerId) || [];
    const drainedMessages = ownQueue.splice(0, ownQueue.length);
    return { registered: true, drainedMessages, peerOnline };
  });
}

export async function removePeerFromRoom(codeRaw: string, peerId: string): Promise<void> {
  const code = normalizeSignalCode(codeRaw);
  if (!code || !peerId) return;
  const redis = getRedis();

  if (redis) {
    const pKey = peersKey(code);
    const sKey = seenKey(code);
    const rawPeers = await redis.hgetall<Record<string, unknown>>(pKey);
    if (!rawPeers || !rawPeers[peerId]) return;

    const leavingRec = parseJsonValue<StoredPeerRecord>(rawPeers[peerId]);
    await Promise.all([
      redis.hdel(pKey, peerId),
      redis.hdel(sKey, peerId),
      redis.del(queueKey(code, peerId)),
    ]);

    const remainingPeers = Object.entries(rawPeers)
      .filter(([pid]) => pid !== peerId)
      .map(([pid, val]) => ({ pid, rec: parseJsonValue<StoredPeerRecord>(val) }));

    // If a newer peerId for the exact same device.id already exists, do not emit peer-left
    const sameDeviceStillPresent = Boolean(
      leavingRec?.device?.id &&
        remainingPeers.some((entry) => entry.rec?.device?.id === leavingRec.device.id)
    );
    if (sameDeviceStillPresent) return;

    await Promise.all(
      remainingPeers.map(({ pid }) => {
        const qk = queueKey(code, pid);
        return Promise.all([
          redis.rpush(
            qk,
            JSON.stringify({
              type: "peer-left",
              peerId,
              device: leavingRec?.device || null,
            })
          ),
          redis.expire(qk, QUEUE_TTL_SEC),
        ]);
      })
    );
    return;
  }

  await withMemLock(code, async () => {
    const room = memRooms.get(code);
    if (!room) return;
    const leavingRec = room.peers.get(peerId);
    if (!leavingRec) return;

    room.peers.delete(peerId);
    room.seen.delete(peerId);
    room.queues.delete(peerId);

    const sameDeviceStillPresent = Array.from(room.peers.values()).some(
      (entry) => entry.device?.id === leavingRec.device?.id
    );
    if (sameDeviceStillPresent) return;

    for (const remainingPid of room.peers.keys()) {
      const q = room.queues.get(remainingPid) || [];
      q.push({
        type: "peer-left",
        peerId,
        device: leavingRec.device || null,
      });
      room.queues.set(remainingPid, q);
    }
  });
}

export async function notifyRoomInboxUpdated(codeRaw: string, pairId: string): Promise<void> {
  const code = normalizeSignalCode(codeRaw);
  if (!code || !pairId) return;
  const redis = getRedis();

  if (redis) {
    const rawPeers = await redis.hgetall<Record<string, unknown>>(peersKey(code));
    if (!rawPeers) return;
    await Promise.all(
      Object.keys(rawPeers).map((pid) => {
        const qk = queueKey(code, pid);
        return Promise.all([
          redis.rpush(qk, JSON.stringify({ type: "inbox-updated", pairId })),
          redis.expire(qk, QUEUE_TTL_SEC),
        ]);
      })
    );
    return;
  }

  await withMemLock(code, async () => {
    const room = memRooms.get(code);
    if (!room) return;
    for (const pid of room.peers.keys()) {
      const q = room.queues.get(pid) || [];
      q.push({ type: "inbox-updated", pairId });
      room.queues.set(pid, q);
    }
  });
}
