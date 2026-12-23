import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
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
  hasMore: boolean;
}

export type SignalStoreBackend = "redis" | "postgres" | "memory";

const ROOM_TTL_SEC = 24 * 60 * 60; // 24 hours
const QUEUE_TTL_SEC = 3600; // 1 hour
const PEER_STALE_MS = 120_000;
const PEER_ONLINE_MS = 45_000;
const REDIS_COOLDOWN_MS = 10 * 60_000; // 10 minutes circuit breaker on Redis quota/error
const MAX_DRAIN_BYTES = 1_650_000; // ~1.65MB per HTTP drain (safely under Vercel 4.5MB response cap)
const MAX_DRAIN_ITEMS = 64;
const RELAY_BACKPRESSURE_QUEUE_LEN = 6;
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

type SqlClient = NeonQueryFunction<false, false>;

const globalStore = globalThis as unknown as {
  __DROPBRIDGE_V2_ROOMS__?: Map<string, MemRoomState>;
  __DROPBRIDGE_V2_LOCKS__?: Map<string, Promise<unknown>>;
  __DROPBRIDGE_REDIS__?: Redis | null;
  __DROPBRIDGE_REDIS_DISABLED_UNTIL__?: number;
  __DROPBRIDGE_PG_SQL__?: SqlClient | null;
  __DROPBRIDGE_PG_READY__?: Promise<void> | null;
  __DROPBRIDGE_PG_DISABLED_UNTIL__?: number;
  __DROPBRIDGE_LAST_PG_CLEANUP__?: number;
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

function getHealthyRedis(): Redis | null {
  const redis = getRedis();
  if (!redis) return null;
  const disabledUntil = globalStore.__DROPBRIDGE_REDIS_DISABLED_UNTIL__ || 0;
  if (Date.now() < disabledUntil) return null;
  return redis;
}

function tripRedisCircuit(err: unknown): void {
  const now = Date.now();
  const prevUntil = globalStore.__DROPBRIDGE_REDIS_DISABLED_UNTIL__ || 0;
  globalStore.__DROPBRIDGE_REDIS_DISABLED_UNTIL__ = now + REDIS_COOLDOWN_MS;
  if (now >= prevUntil) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[signalStore] Redis circuit tripped for 10m, failing over: ${msg}`);
  }
}

function getPgSql(): SqlClient | null {
  const disabledUntil = globalStore.__DROPBRIDGE_PG_DISABLED_UNTIL__ || 0;
  if (Date.now() < disabledUntil) return null;

  if (globalStore.__DROPBRIDGE_PG_SQL__ !== undefined) {
    return globalStore.__DROPBRIDGE_PG_SQL__;
  }
  const connStr = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (connStr) {
    globalStore.__DROPBRIDGE_PG_SQL__ = neon(connStr);
  } else {
    globalStore.__DROPBRIDGE_PG_SQL__ = null;
  }
  return globalStore.__DROPBRIDGE_PG_SQL__;
}

function tripPgCircuit(err: unknown): void {
  const now = Date.now();
  const prevUntil = globalStore.__DROPBRIDGE_PG_DISABLED_UNTIL__ || 0;
  globalStore.__DROPBRIDGE_PG_DISABLED_UNTIL__ = now + 30_000;
  globalStore.__DROPBRIDGE_PG_READY__ = null;
  if (now >= prevUntil) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[signalStore] Postgres circuit tripped for 30s, falling back to memory: ${msg}`);
  }
}

async function ensurePgTables(sql: SqlClient): Promise<void> {
  if (!globalStore.__DROPBRIDGE_PG_READY__) {
    globalStore.__DROPBRIDGE_PG_READY__ = (async () => {
      await sql.query(`
        CREATE TABLE IF NOT EXISTS db_signal_peers (
          room_code TEXT NOT NULL,
          peer_id TEXT NOT NULL,
          device_id TEXT NOT NULL,
          device_json TEXT NOT NULL,
          joined_at BIGINT NOT NULL,
          last_seen BIGINT NOT NULL,
          PRIMARY KEY (room_code, peer_id)
        )
      `);
      await sql.query(`
        CREATE INDEX IF NOT EXISTS idx_db_signal_peers_room_seen
        ON db_signal_peers (room_code, last_seen)
      `);
      await sql.query(`
        CREATE TABLE IF NOT EXISTS db_signal_queue (
          id BIGSERIAL PRIMARY KEY,
          room_code TEXT NOT NULL,
          target_peer_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          payload_bytes INT NOT NULL,
          created_at BIGINT NOT NULL
        )
      `);
      await sql.query(`
        CREATE INDEX IF NOT EXISTS idx_db_signal_queue_target
        ON db_signal_queue (room_code, target_peer_id, id)
      `);
    })().catch((err) => {
      globalStore.__DROPBRIDGE_PG_READY__ = null;
      throw err;
    });
  }
  await globalStore.__DROPBRIDGE_PG_READY__;
}

export function getSignalStoreBackend(): SignalStoreBackend {
  if (getHealthyRedis()) return "redis";
  if (getPgSql()) return "postgres";
  return "memory";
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

// Single-command Lua scripts keep Redis usage ~6x leaner under free-tier request quotas.
const REDIS_DRAIN_SCRIPT = `
  local key = KEYS[1]
  local maxBytes = tonumber(ARGV[1])
  local maxItems = tonumber(ARGV[2])
  local listLen = redis.call('LLEN', key)
  if listLen == 0 then
    return {{}, 0}
  end
  local out = {}
  local totalBytes = 0
  local limit = math.min(listLen, maxItems)
  for i = 0, limit - 1 do
    local item = redis.call('LINDEX', key, i)
    if not item then break end
    local len = #item
    if i > 0 and (totalBytes + len > maxBytes) then
      break
    end
    out[#out + 1] = item
    totalBytes = totalBytes + len
  end
  local count = #out
  if count >= listLen then
    redis.call('DEL', key)
    return {out, 0}
  else
    redis.call('LTRIM', key, count, -1)
    return {out, listLen - count}
  end
`;

const REDIS_POLL_SCRIPT = `
  local pKey = KEYS[1]
  local sKey = KEYS[2]
  local qKey = KEYS[3]
  local peerId = ARGV[1]
  local now = tonumber(ARGV[2])
  local peerOnlineMs = tonumber(ARGV[3])
  local roomTtlSec = tonumber(ARGV[4])
  local maxBytes = tonumber(ARGV[5])
  local maxItems = tonumber(ARGV[6])

  if redis.call('HEXISTS', pKey, peerId) == 0 then
    return {0, 0, {}, 0}
  end

  local seenAll = redis.call('HGETALL', sKey)
  local peerOnline = 0
  for i = 1, #seenAll, 2 do
    local pid = seenAll[i]
    local ts = tonumber(seenAll[i + 1]) or 0
    if pid ~= peerId and (now - ts) < peerOnlineMs then
      peerOnline = 1
      break
    end
  end

  redis.call('HSET', sKey, peerId, tostring(now))
  redis.call('EXPIRE', pKey, roomTtlSec)
  redis.call('EXPIRE', sKey, roomTtlSec)

  local listLen = redis.call('LLEN', qKey)
  if listLen == 0 then
    return {1, peerOnline, {}, 0}
  end

  local out = {}
  local totalBytes = 0
  local limit = math.min(listLen, maxItems)
  for i = 0, limit - 1 do
    local item = redis.call('LINDEX', qKey, i)
    if not item then break end
    local len = #item
    if i > 0 and (totalBytes + len > maxBytes) then
      break
    end
    out[#out + 1] = item
    totalBytes = totalBytes + len
  end

  local count = #out
  local remaining = listLen - count
  if count >= listLen then
    redis.call('DEL', qKey)
    remaining = 0
  else
    redis.call('LTRIM', qKey, count, -1)
  end

  return {1, peerOnline, out, remaining}
`;

const REDIS_PUSH_SCRIPT = `
  local pKey = KEYS[1]
  local sKey = KEYS[2]
  local ownQKey = KEYS[3]
  local qPrefix = ARGV[1]
  local fromPeerId = ARGV[2]
  local msgJson = ARGV[3]
  local now = tonumber(ARGV[4])
  local peerStaleMs = tonumber(ARGV[5])
  local peerOnlineMs = tonumber(ARGV[6])
  local roomTtlSec = tonumber(ARGV[7])
  local queueTtlSec = tonumber(ARGV[8])
  local skipOwnDrain = tonumber(ARGV[9])
  local maxOwnBytes = tonumber(ARGV[10])
  local maxItems = tonumber(ARGV[11])

  if redis.call('HEXISTS', pKey, fromPeerId) == 0 then
    return {0, 0, 0, 0, {}, 0}
  end

  local peerKeys = redis.call('HKEYS', pKey)
  local otherPeerId = nil
  local peerOnline = 0
  for i = 1, #peerKeys do
    local pid = peerKeys[i]
    if pid ~= fromPeerId then
      local seenTs = tonumber(redis.call('HGET', sKey, pid) or '0') or 0
      if (now - seenTs) < peerStaleMs then
        otherPeerId = pid
        if (now - seenTs) < peerOnlineMs then
          peerOnline = 1
        end
        break
      end
    end
  end

  redis.call('HSET', sKey, fromPeerId, tostring(now))
  redis.call('EXPIRE', sKey, roomTtlSec)

  local delivered = 0
  local queueLen = 0
  if otherPeerId then
    local targetQKey = qPrefix .. otherPeerId
    queueLen = redis.call('RPUSH', targetQKey, msgJson)
    redis.call('EXPIRE', targetQKey, queueTtlSec)
    delivered = 1
  end

  if skipOwnDrain == 1 then
    return {1, delivered, queueLen, peerOnline, {}, 0}
  end

  local listLen = redis.call('LLEN', ownQKey)
  if listLen == 0 then
    return {1, delivered, queueLen, peerOnline, {}, 0}
  end

  local out = {}
  local totalBytes = 0
  local limit = math.min(listLen, maxItems)
  for i = 0, limit - 1 do
    local item = redis.call('LINDEX', ownQKey, i)
    if not item then break end
    local len = #item
    if i > 0 and (totalBytes + len > maxOwnBytes) then
      break
    end
    out[#out + 1] = item
    totalBytes = totalBytes + len
  end

  local count = #out
  local remaining = listLen - count
  if count >= listLen then
    redis.call('DEL', ownQKey)
    remaining = 0
  else
    redis.call('LTRIM', ownQKey, count, -1)
  end

  return {1, delivered, queueLen, peerOnline, out, remaining}
`;

async function drainRedisQueueBounded(
  redis: Redis,
  key: string,
  maxBytes = MAX_DRAIN_BYTES,
  maxItems = MAX_DRAIN_ITEMS
): Promise<{ messages: Record<string, unknown>[]; hasMore: boolean }> {
  const res = (await redis.eval(REDIS_DRAIN_SCRIPT, [key], [maxBytes, maxItems])) as
    | [unknown[], number]
    | null;
  const raw = Array.isArray(res?.[0]) ? res[0] : [];
  const remaining = Number(res?.[1] || 0);
  const messages: Record<string, unknown>[] = [];
  for (const item of raw) {
    const parsed = parseJsonValue<Record<string, unknown>>(item);
    if (parsed) messages.push(parsed);
  }
  return { messages, hasMore: remaining > 0 };
}

function parseRawMessages(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const messages: Record<string, unknown>[] = [];
  for (const item of raw) {
    const parsed = parseJsonValue<Record<string, unknown>>(item);
    if (parsed) messages.push(parsed);
  }
  return messages;
}

function drainMemQueueBounded(
  queue: Record<string, unknown>[],
  maxBytes = MAX_DRAIN_BYTES,
  maxItems = MAX_DRAIN_ITEMS
): { messages: Record<string, unknown>[]; hasMore: boolean } {
  if (queue.length === 0) return { messages: [], hasMore: false };
  const messages: Record<string, unknown>[] = [];
  let totalBytes = 0;
  const limit = Math.min(queue.length, maxItems);
  let count = 0;
  for (let i = 0; i < limit; i++) {
    const approxBytes = JSON.stringify(queue[i]).length;
    if (i > 0 && totalBytes + approxBytes > maxBytes) break;
    messages.push(queue[i]);
    totalBytes += approxBytes;
    count++;
  }
  queue.splice(0, count);
  return { messages, hasMore: queue.length > 0 };
}

async function drainPgQueueBounded(
  sql: SqlClient,
  code: string,
  targetPeerId: string,
  maxBytes = MAX_DRAIN_BYTES,
  maxItems = MAX_DRAIN_ITEMS
): Promise<{ messages: Record<string, unknown>[]; hasMore: boolean }> {
  const rows = (await sql.query(
    `
    WITH candidate AS (
      SELECT
        id,
        payload_json,
        payload_bytes,
        COUNT(*) OVER () AS total_cnt,
        ROW_NUMBER() OVER (ORDER BY id ASC) AS rn,
        SUM(payload_bytes) OVER (ORDER BY id ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_bytes
      FROM db_signal_queue
      WHERE room_code = $1 AND target_peer_id = $2
    ),
    picked AS (
      SELECT id, payload_json, total_cnt
      FROM candidate
      WHERE rn = 1 OR (rn <= $4 AND running_bytes <= $3)
    ),
    deleted AS (
      DELETE FROM db_signal_queue q
      USING picked p
      WHERE q.id = p.id
      RETURNING q.id, p.payload_json, p.total_cnt
    )
    SELECT payload_json, total_cnt
    FROM deleted
    ORDER BY id ASC
    `,
    [code, targetPeerId, maxBytes, maxItems]
  )) as { payload_json: string; total_cnt: string | number }[];

  if (!Array.isArray(rows) || rows.length === 0) {
    return { messages: [], hasMore: false };
  }

  const totalCnt = Number(rows[0].total_cnt || rows.length);
  const messages: Record<string, unknown>[] = [];
  for (const row of rows) {
    const parsed = parseJsonValue<Record<string, unknown>>(row.payload_json);
    if (parsed) messages.push(parsed);
  }
  return { messages, hasMore: totalCnt > rows.length };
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

  const redis = getHealthyRedis();
  if (redis) {
    try {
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
          hasMore: false,
        };
      }

      if (otherEntries.length >= 2 || (!wasAlreadyRegistered && peersMap.size >= 2)) {
        return {
          status: "full",
          code,
          displayCode,
          otherPeer: null,
          drainedMessages: [],
          hasMore: false,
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
      const drained = await drainRedisQueueBounded(redis, queueKey(code, params.peerId));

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
        drainedMessages: drained.messages,
        hasMore: drained.hasMore,
      };
    } catch (err) {
      tripRedisCircuit(err);
    }
  }

  const sql = getPgSql();
  if (sql) {
    try {
      await ensurePgTables(sql);

      // Opportunistic cleanup at most once every 5 minutes per container
      if (now - (globalStore.__DROPBRIDGE_LAST_PG_CLEANUP__ || 0) > 5 * 60_000) {
        globalStore.__DROPBRIDGE_LAST_PG_CLEANUP__ = now;
        void Promise.all([
          sql.query(`DELETE FROM db_signal_queue WHERE created_at < $1`, [now - QUEUE_TTL_SEC * 1000]),
          sql.query(`DELETE FROM db_signal_peers WHERE last_seen < $1`, [now - ROOM_TTL_SEC * 1000]),
        ]).catch(() => {});
      }

      const existingRows = (await sql.query(
        `
        SELECT peer_id, device_id, device_json, joined_at, last_seen
        FROM db_signal_peers
        WHERE room_code = $1
        `,
        [code]
      )) as {
        peer_id: string;
        device_id: string;
        device_json: string;
        joined_at: string | number;
        last_seen: string | number;
      }[];

      const activePeers: {
        peerId: string;
        device: PeerDevicePayload;
        joinedAt: number;
        lastSeen: number;
      }[] = [];
      const stalePeerIds: string[] = [];

      for (const row of existingRows || []) {
        const lastSeen = Number(row.last_seen || row.joined_at || 0);
        const device = parseJsonValue<PeerDevicePayload>(row.device_json);
        if (!device || now - lastSeen > PEER_STALE_MS) {
          stalePeerIds.push(row.peer_id);
          continue;
        }
        if (row.device_id === params.device.id && row.peer_id !== params.peerId) {
          stalePeerIds.push(row.peer_id);
          continue;
        }
        activePeers.push({
          peerId: row.peer_id,
          device,
          joinedAt: Number(row.joined_at || now),
          lastSeen,
        });
      }

      if (stalePeerIds.length > 0) {
        await Promise.all([
          sql.query(
            `DELETE FROM db_signal_peers WHERE room_code = $1 AND peer_id = ANY($2::text[])`,
            [code, stalePeerIds]
          ),
          sql.query(
            `DELETE FROM db_signal_queue WHERE room_code = $1 AND target_peer_id = ANY($2::text[])`,
            [code, stalePeerIds]
          ),
        ]);
      }

      const wasAlreadyRegistered = activePeers.some((p) => p.peerId === params.peerId);
      const otherEntries = activePeers.filter((p) => p.peerId !== params.peerId);

      if (!params.allowCreate && activePeers.length === 0) {
        return {
          status: "not_found",
          code,
          displayCode,
          otherPeer: null,
          drainedMessages: [],
          hasMore: false,
        };
      }

      if (otherEntries.length >= 2 || (!wasAlreadyRegistered && activePeers.length >= 2)) {
        return {
          status: "full",
          code,
          displayCode,
          otherPeer: null,
          drainedMessages: [],
          hasMore: false,
        };
      }

      await sql.query(
        `
        INSERT INTO db_signal_peers (room_code, peer_id, device_id, device_json, joined_at, last_seen)
        VALUES ($1, $2, $3, $4, $5, $5)
        ON CONFLICT (room_code, peer_id)
        DO UPDATE SET device_id = EXCLUDED.device_id, device_json = EXCLUDED.device_json, last_seen = EXCLUDED.last_seen
        `,
        [code, params.peerId, params.device.id, JSON.stringify(params.device), now]
      );

      const other = otherEntries[0] || null;
      if (other && !params.silent && !wasAlreadyRegistered) {
        const joinMsg = JSON.stringify({
          type: "peer-joined",
          peerId: params.peerId,
          device: params.device,
        });
        await sql.query(
          `
          INSERT INTO db_signal_queue (room_code, target_peer_id, payload_json, payload_bytes, created_at)
          VALUES ($1, $2, $3, $4, $5)
          `,
          [code, other.peerId, joinMsg, joinMsg.length, now]
        );
      }

      const drained = await drainPgQueueBounded(sql, code, params.peerId);
      return {
        status: "ok",
        code,
        displayCode,
        otherPeer: other
          ? {
              peerId: other.peerId,
              device: other.device,
              online: now - other.lastSeen < PEER_ONLINE_MS,
            }
          : null,
        drainedMessages: drained.messages,
        hasMore: drained.hasMore,
      };
    } catch (err) {
      tripPgCircuit(err);
    }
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
        hasMore: false,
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
        hasMore: false,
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
    const drained = drainMemQueueBounded(ownQueue);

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
      drainedMessages: drained.messages,
      hasMore: drained.hasMore,
    };
  });
}

export async function pollPeerQueue(
  codeRaw: string,
  peerId: string
): Promise<{
  registered: boolean;
  messages: Record<string, unknown>[];
  hasMore: boolean;
  peerOnline: boolean;
}> {
  const code = normalizeSignalCode(codeRaw);
  const now = Date.now();

  const redis = getHealthyRedis();
  if (redis) {
    try {
      const res = (await redis.eval(
        REDIS_POLL_SCRIPT,
        [peersKey(code), seenKey(code), queueKey(code, peerId)],
        [peerId, now, PEER_ONLINE_MS, ROOM_TTL_SEC, MAX_DRAIN_BYTES, MAX_DRAIN_ITEMS]
      )) as [number, number, unknown[], number] | null;

      if (!res || Number(res[0]) !== 1) {
        return { registered: false, messages: [], hasMore: false, peerOnline: false };
      }
      return {
        registered: true,
        peerOnline: Number(res[1]) === 1,
        messages: parseRawMessages(res[2]),
        hasMore: Number(res[3] || 0) > 0,
      };
    } catch (err) {
      tripRedisCircuit(err);
    }
  }

  const sql = getPgSql();
  if (sql) {
    try {
      await ensurePgTables(sql);
      const updated = (await sql.query(
        `
        UPDATE db_signal_peers
        SET last_seen = $3
        WHERE room_code = $1 AND peer_id = $2
        RETURNING peer_id
        `,
        [code, peerId, now]
      )) as { peer_id: string }[];

      if (!Array.isArray(updated) || updated.length === 0) {
        return { registered: false, messages: [], hasMore: false, peerOnline: false };
      }

      const [otherRows, drained] = await Promise.all([
        sql
          .query(
            `
            SELECT 1 AS online
            FROM db_signal_peers
            WHERE room_code = $1 AND peer_id <> $2 AND last_seen > $3
            LIMIT 1
            `,
            [code, peerId, now - PEER_ONLINE_MS]
          )
          .then((rows) => rows as { online: number }[]),
        drainPgQueueBounded(sql, code, peerId),
      ]);

      return {
        registered: true,
        peerOnline: Array.isArray(otherRows) && otherRows.length > 0,
        messages: drained.messages,
        hasMore: drained.hasMore,
      };
    } catch (err) {
      tripPgCircuit(err);
    }
  }

  return withMemLock(code, async () => {
    const room = memRooms.get(code);
    if (!room || !room.peers.has(peerId)) {
      return { registered: false, messages: [], hasMore: false, peerOnline: false };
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
    const drained = drainMemQueueBounded(q);
    return {
      registered: true,
      messages: drained.messages,
      hasMore: drained.hasMore,
      peerOnline,
    };
  });
}

export async function pushToOtherPeer(
  codeRaw: string,
  fromPeerId: string,
  message: Record<string, unknown>,
  options?: { skipOwnDrain?: boolean }
): Promise<{
  registered: boolean;
  delivered: boolean;
  queueLen: number;
  backpressure: boolean;
  drainedMessages: Record<string, unknown>[];
  hasMore: boolean;
  peerOnline: boolean;
}> {
  const code = normalizeSignalCode(codeRaw);
  const now = Date.now();
  const skipOwnDrain = Boolean(options?.skipOwnDrain);
  const msgJson = JSON.stringify(message);

  const redis = getHealthyRedis();
  if (redis) {
    try {
      const res = (await redis.eval(
        REDIS_PUSH_SCRIPT,
        [peersKey(code), seenKey(code), queueKey(code, fromPeerId)],
        [
          `db:v2:q:${code}:`,
          fromPeerId,
          msgJson,
          now,
          PEER_STALE_MS,
          PEER_ONLINE_MS,
          ROOM_TTL_SEC,
          QUEUE_TTL_SEC,
          skipOwnDrain ? 1 : 0,
          512_000,
          MAX_DRAIN_ITEMS,
        ]
      )) as [number, number, number, number, unknown[], number] | null;

      if (!res || Number(res[0]) !== 1) {
        return {
          registered: false,
          delivered: false,
          queueLen: 0,
          backpressure: false,
          drainedMessages: [],
          hasMore: false,
          peerOnline: false,
        };
      }

      const delivered = Number(res[1]) === 1;
      const queueLen = Number(res[2] || 0);
      const peerOnline = Number(res[3]) === 1;

      return {
        registered: true,
        delivered,
        queueLen,
        backpressure: queueLen >= RELAY_BACKPRESSURE_QUEUE_LEN,
        drainedMessages: skipOwnDrain ? [] : parseRawMessages(res[4]),
        hasMore: skipOwnDrain ? false : Number(res[5] || 0) > 0,
        peerOnline,
      };
    } catch (err) {
      tripRedisCircuit(err);
    }
  }

  const sql = getPgSql();
  if (sql) {
    try {
      await ensurePgTables(sql);
      const peerRows = (await sql.query(
        `
        SELECT peer_id, last_seen
        FROM db_signal_peers
        WHERE room_code = $1
        `,
        [code]
      )) as { peer_id: string; last_seen: string | number }[];

      if (!Array.isArray(peerRows) || !peerRows.some((r) => r.peer_id === fromPeerId)) {
        return {
          registered: false,
          delivered: false,
          queueLen: 0,
          backpressure: false,
          drainedMessages: [],
          hasMore: false,
          peerOnline: false,
        };
      }

      let otherPeerId: string | null = null;
      let peerOnline = false;
      for (const row of peerRows) {
        if (row.peer_id === fromPeerId) continue;
        const seenAt = Number(row.last_seen || 0);
        if (now - seenAt < PEER_STALE_MS) {
          otherPeerId = row.peer_id;
          peerOnline = now - seenAt < PEER_ONLINE_MS;
          break;
        }
      }

      const ops: Promise<unknown>[] = [
        sql.query(
          `UPDATE db_signal_peers SET last_seen = $3 WHERE room_code = $1 AND peer_id = $2`,
          [code, fromPeerId, now]
        ),
      ];

      let queueLen = 0;
      let delivered = false;

      if (otherPeerId) {
        delivered = true;
        const insertPromise = sql
          .query(
            `
            WITH ins AS (
              INSERT INTO db_signal_queue (room_code, target_peer_id, payload_json, payload_bytes, created_at)
              VALUES ($1, $2, $3, $4, $5)
              RETURNING id
            )
            SELECT COUNT(*)::int AS qlen
            FROM db_signal_queue
            WHERE room_code = $1 AND target_peer_id = $2
            `,
            [code, otherPeerId, msgJson, msgJson.length, now]
          )
          .then((rows) => rows as { qlen: number }[]);
        ops.push(insertPromise);
        const [, countRows] = (await Promise.all(ops)) as [unknown, { qlen: number }[]];
        queueLen = Number(countRows?.[0]?.qlen || 1);
      } else {
        await Promise.all(ops);
      }

      const backpressure = queueLen >= RELAY_BACKPRESSURE_QUEUE_LEN;
      if (skipOwnDrain) {
        return {
          registered: true,
          delivered,
          queueLen,
          backpressure,
          drainedMessages: [],
          hasMore: false,
          peerOnline,
        };
      }

      const own = await drainPgQueueBounded(sql, code, fromPeerId, 512_000, MAX_DRAIN_ITEMS);
      return {
        registered: true,
        delivered,
        queueLen,
        backpressure,
        drainedMessages: own.messages,
        hasMore: own.hasMore,
        peerOnline,
      };
    } catch (err) {
      tripPgCircuit(err);
    }
  }

  return withMemLock(code, async () => {
    const room = memRooms.get(code);
    if (!room || !room.peers.has(fromPeerId)) {
      return {
        registered: false,
        delivered: false,
        queueLen: 0,
        backpressure: false,
        drainedMessages: [],
        hasMore: false,
        peerOnline: false,
      };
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

    let queueLen = 0;
    if (otherPeerId) {
      const q = room.queues.get(otherPeerId) || [];
      q.push(message);
      room.queues.set(otherPeerId, q);
      queueLen = q.length;
    }

    const delivered = Boolean(otherPeerId);
    const backpressure = queueLen >= RELAY_BACKPRESSURE_QUEUE_LEN;

    if (skipOwnDrain) {
      return {
        registered: true,
        delivered,
        queueLen,
        backpressure,
        drainedMessages: [],
        hasMore: false,
        peerOnline,
      };
    }

    const ownQueue = room.queues.get(fromPeerId) || [];
    const own = drainMemQueueBounded(ownQueue, 512_000, MAX_DRAIN_ITEMS);
    return {
      registered: true,
      delivered,
      queueLen,
      backpressure,
      drainedMessages: own.messages,
      hasMore: own.hasMore,
      peerOnline,
    };
  });
}

export async function removePeerFromRoom(codeRaw: string, peerId: string): Promise<void> {
  const code = normalizeSignalCode(codeRaw);
  if (!code || !peerId) return;

  const redis = getHealthyRedis();
  if (redis) {
    try {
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
    } catch (err) {
      tripRedisCircuit(err);
    }
  }

  const sql = getPgSql();
  if (sql) {
    try {
      await ensurePgTables(sql);
      const now = Date.now();
      const rows = (await sql.query(
        `SELECT peer_id, device_id, device_json FROM db_signal_peers WHERE room_code = $1`,
        [code]
      )) as { peer_id: string; device_id: string; device_json: string }[];

      const leaving = rows?.find((r) => r.peer_id === peerId);
      if (!leaving) return;

      await Promise.all([
        sql.query(`DELETE FROM db_signal_peers WHERE room_code = $1 AND peer_id = $2`, [code, peerId]),
        sql.query(`DELETE FROM db_signal_queue WHERE room_code = $1 AND target_peer_id = $2`, [code, peerId]),
      ]);

      const remaining = (rows || []).filter((r) => r.peer_id !== peerId);
      const sameDeviceStillPresent = remaining.some((r) => r.device_id === leaving.device_id);
      if (sameDeviceStillPresent) return;

      const leavingDevice = parseJsonValue<PeerDevicePayload>(leaving.device_json);
      const msgJson = JSON.stringify({
        type: "peer-left",
        peerId,
        device: leavingDevice || null,
      });

      await Promise.all(
        remaining.map((r) =>
          sql.query(
            `
            INSERT INTO db_signal_queue (room_code, target_peer_id, payload_json, payload_bytes, created_at)
            VALUES ($1, $2, $3, $4, $5)
            `,
            [code, r.peer_id, msgJson, msgJson.length, now]
          )
        )
      );
      return;
    } catch (err) {
      tripPgCircuit(err);
    }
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

  const redis = getHealthyRedis();
  if (redis) {
    try {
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
    } catch (err) {
      tripRedisCircuit(err);
    }
  }

  const sql = getPgSql();
  if (sql) {
    try {
      await ensurePgTables(sql);
      const now = Date.now();
      const rows = (await sql.query(
        `SELECT peer_id FROM db_signal_peers WHERE room_code = $1`,
        [code]
      )) as { peer_id: string }[];
      if (!Array.isArray(rows) || rows.length === 0) return;

      const msgJson = JSON.stringify({ type: "inbox-updated", pairId });
      await Promise.all(
        rows.map((r) =>
          sql.query(
            `
            INSERT INTO db_signal_queue (room_code, target_peer_id, payload_json, payload_bytes, created_at)
            VALUES ($1, $2, $3, $4, $5)
            `,
            [code, r.peer_id, msgJson, msgJson.length, now]
          )
        )
      );
      return;
    } catch (err) {
      tripPgCircuit(err);
    }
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
