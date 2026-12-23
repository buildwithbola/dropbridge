import { upload as uploadToVercelBlob } from "@vercel/blob/client";
import { decryptBlobChunked, decryptBytes, decryptJson, encryptBlobChunked, encryptBytes, encryptJson } from "./cryptoBox";
import { soundEngine } from "./soundEngine";
import {
  clearAllTrustedDevices,
  getAutoRejoinEnabled,
  getOrCreatePermanentHostIdentity,
  getPrimaryTrustedDevice,
  loadTrustedDevices,
  rememberTrustedDevice,
  rotatePermanentHostIdentity,
} from "./trustedDevices";
import type {
  BridgeSnapshot,
  ClipboardItem,
  DeviceInfo,
  FileTransferItem,
  TransportMode,
  TrustedDevice,
} from "./types";
import {
  detectDeviceInfo,
  formatBytes,
  getPreviewType,
  isProbablyUrl,
  makeId,
  normalizeCode,
  splitDisplayCode,
  updateCrc32,
} from "./utils";

const SAFE_CHUNK_SIZE = 32 * 1024; // 32KB fallback for Relay & older Safari SCTP
const FAST_CHUNK_SIZE = 64 * 1024; // 64KB avoids UDP socket drops and SCTP cwnd collapse on Wi-Fi/LAN
const ULTRA_CHUNK_SIZE = 64 * 1024; // 64KB cap prevents Chromium dcSctp send-queue OperationError
const RELAY_HTTP_CHUNK_SIZE = 384 * 1024; // 384KB raw (~524KB Base64 JSON): fits Redis 1MB item cap & drains 3x per 1.65MB batch
const RELAY_MAX_CONCURRENT_POSTS = 3; // Pipeline 3 concurrent relay-bin POSTs to hide HTTP RTT on large files
const READ_WINDOW_SIZE = 4 * 1024 * 1024; // 4MB read-ahead window to keep Wi-Fi saturated
const BUFFER_HIGH_WATER = 512 * 1024; // 512KB SCTP high-water mark avoids bufferbloat and cwnd collapse
const BUFFER_LOW_WATER = 128 * 1024; // 128KB SCTP resume threshold
const INCOMING_BLOB_FLUSH_BYTES = 16 * 1024 * 1024; // Flush received chunks into an off-heap Blob every 16MB
const LARGE_FILE_WEBRTC_CRC_SKIP_BYTES = 50 * 1024 * 1024; // Skip JS CRC32 above 50MB over WebRTC (DTLS+SCTP verify wire)
const BINARY_FRAME_MAGIC_0 = 0xdb;
const BINARY_FRAME_MAGIC_1 = 0x01;
const WEBRTC_FALLBACK_TIMEOUT_MS = 10_000;
const ICE_DISCONNECT_GRACE_MS = 4500;
const DC_HEARTBEAT_INTERVAL_MS = 2500;
const DC_STALE_TIMEOUT_MS = 9500;
const DC_ACTIVE_TRANSFER_STALE_MS = 22_000;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

type Listener = (snapshot: BridgeSnapshot) => void;

interface IncomingBuffer {
  itemId: string;
  name: string;
  size: number;
  mimeType: string;
  chunksBySeq: Map<number, ArrayBuffer>;
  flushedBlob: Blob;
  pendingFlushParts: BlobPart[];
  pendingFlushBytes: number;
  bytesReceived: number;
  contiguousBytes: number;
  startedAt: number;
  lastUiTick: number;
  lastAckTick: number;
  nextExpectedSeq: number;
  runningCrc: number;
  headCrc: number | null;
  tailCrc: number | null;
  skipJsCrc: boolean;
  pendingComplete?: {
    expectedCrc?: number;
    totalChunks?: number;
    headCrc?: number;
    tailCrc?: number;
    retries: number;
    timer: ReturnType<typeof setTimeout> | null;
  };
}

interface OutgoingJob {
  itemId: string;
  file: File;
  offset: number;
  seq: number;
  crc: number;
  headCrc?: number;
  tailCrc?: number;
  skipJsCrc?: boolean;
  resumeRequested?: { offset: number; nextSeq: number };
  cancelled: boolean;
}

interface EncryptedInboxDrop {
  dropId: string;
  pairId: string;
  roomCode: string;
  senderDeviceId: string;
  senderName: string;
  createdAt: number;
  kind: "file" | "text";
  size: number;
  encryptedMeta: string;
  blobUrl?: string;
  metaUrl?: string;
}

function getIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
  ];

  const turnUrl = process.env.NEXT_PUBLIC_TURN_URL;
  const turnUser = process.env.NEXT_PUBLIC_TURN_USERNAME;
  const turnCred = process.env.NEXT_PUBLIC_TURN_CREDENTIAL;

  if (turnUrl && turnUser && turnCred) {
    servers.push({
      urls: turnUrl,
      username: turnUser,
      credential: turnCred,
    });
  }
  return servers;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  if (!hostname) return true;
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
  if (hostname.startsWith("192.168.") || hostname.startsWith("10.")) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)) return true;
  if (hostname.endsWith(".local")) return true;
  return false;
}

function shouldUseHttpSignaling(): boolean {
  const envUrl = process.env.NEXT_PUBLIC_SIGNALING_URL;
  if (envUrl && envUrl.trim()) return false;
  if (typeof window === "undefined") return false;
  return !isPrivateOrLocalHost(window.location.hostname);
}

function resolveSignalingUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_SIGNALING_URL;
  if (envUrl && envUrl.trim()) return envUrl.trim();
  if (typeof window === "undefined") return "ws://localhost:3001";
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.hostname || "localhost";
  const port = process.env.NEXT_PUBLIC_SIGNALING_PORT || "3001";
  return `${proto}//${host}:${port}`;
}

function encodeBinaryChunk(
  itemIdBytes: Uint8Array,
  seq: number,
  payload: Uint8Array
): ArrayBuffer {
  const idLen = Math.min(255, itemIdBytes.byteLength);
  const headerLen = 8 + idLen;
  const out = new Uint8Array(headerLen + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, BINARY_FRAME_MAGIC_0);
  view.setUint8(1, BINARY_FRAME_MAGIC_1);
  view.setUint8(2, idLen);
  view.setUint8(3, 0);
  view.setUint32(4, seq, false);
  out.set(itemIdBytes.subarray(0, idLen), 8);
  out.set(payload, headerLen);
  return out.buffer;
}

function decodeBinaryChunk(buffer: ArrayBuffer): {
  meta: { id: string; seq: number };
  payloadBuffer: ArrayBuffer;
} | null {
  if (buffer.byteLength < 6) return null;
  const view = new DataView(buffer);

  if (
    buffer.byteLength >= 9 &&
    view.getUint8(0) === BINARY_FRAME_MAGIC_0 &&
    view.getUint8(1) === BINARY_FRAME_MAGIC_1
  ) {
    const idLen = view.getUint8(2);
    const headerLen = 8 + idLen;
    if (idLen === 0 || headerLen > buffer.byteLength) return null;
    const seq = view.getUint32(4, false);
    const id = TEXT_DECODER.decode(new Uint8Array(buffer, 8, idLen));
    const payloadBuffer = buffer.slice(headerLen);
    return { meta: { id, seq }, payloadBuffer };
  }

  // Legacy JSON header fallback
  const metaLen = view.getUint32(0, false);
  if (metaLen <= 0 || 4 + metaLen > buffer.byteLength) return null;
  const metaBytes = new Uint8Array(buffer, 4, metaLen);
  const payloadBuffer = buffer.slice(4 + metaLen);
  try {
    const meta = JSON.parse(TEXT_DECODER.decode(metaBytes)) as { id: string; seq: number };
    return { meta, payloadBuffer };
  } catch {
    return null;
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export class DropBridgeEngine {
  private listeners = new Set<Listener>();
  private incomingCompleteCallback: ((item: FileTransferItem) => void) | null = null;
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;

  private signalingMode: "ws" | "http" = "ws";
  private remoteSignalStore: "redis" | "postgres" | "memory" | null = null;
  private httpPeerId = `p_${Math.random().toString(36).slice(2, 10)}`;
  private httpPollTimer: ReturnType<typeof setTimeout> | null = null;
  private httpSendChain: Promise<void> = Promise.resolve();
  private wsFailCount = 0;
  private lastReannounceAt = 0;
  private lastUserActivityAt = Date.now();
  private httpPollErrorStreak = 0;
  private httpConnectErrorStreak = 0;

  private hostIdentity = { roomCode: "", pairSecret: "" };
  private activeBond: TrustedDevice | null = null;
  private pendingPairSecret: string | null = null;
  private canonicalSecretOwner = false;
  private isRoomCreator = false;

  // Perfect Negotiation & anti-fluctuation state
  private remoteSignalPeerId: string | null = null;
  private pcCreatedAt = 0;
  private isPolitePeer = true;
  private makingOffer = false;
  private ignoreOffer = false;
  private lastDcRxAt = 0;
  private lastDcTxProgressAt = 0;
  private lastObservedBufferedAmount = 0;
  private dcHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private iceDisconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private peerLeftVerifyTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenAt = 0;

  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private outgoingIceBatch: RTCIceCandidateInit[] = [];
  private iceBatchTimer: ReturnType<typeof setTimeout> | null = null;
  private sdpSentForCurrentPc = false;
  private trustedReconnectTargetCode: string | null = null;

  private useRelayFallback = false;
  private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private tierRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private inboxPollTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingIntent: { action: "create" | "join"; code?: string } | null = null;

  private incomingBuffers = new Map<string, IncomingBuffer>();
  private dcMessageChain: Promise<void> = Promise.resolve();
  private dcBlobDecodePending = 0;
  private abortControllers = new Map<string, AbortController>();
  private outgoingQueue: OutgoingJob[] = [];
  private activeOutgoingJob: OutgoingJob | null = null;
  private isSendingLoopActive = false;
  private isSyncingInbox = false;
  private lastStandbyLiveProbeAt = 0;
  private processedDropIds = new Set<string>();
  private bootProbePending = false;
  private bootProbeTimer: ReturnType<typeof setTimeout> | null = null;

  private wakeLockSentinel: WakeLockSentinel | null = null;
  private lifecycleCleanup: (() => void) | null = null;
  private destroyed = false;

  private state: BridgeSnapshot = {
    connectionState: "booting",
    transportMode: "disconnected",
    roomCode: "",
    displayCode: "",
    localDevice: detectDeviceInfo(),
    remotePeer: null,
    items: [],
    errorMessage: null,
    wakeLockActive: false,
    signalingConnected: false,
    hasBond: false,
    pairSecret: "",
  };

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): BridgeSnapshot {
    return this.state;
  }

  public getHostPairSecret(): string {
    return (
      this.activeBond?.pairSecret ||
      this.pendingPairSecret ||
      this.hostIdentity.pairSecret ||
      getOrCreatePermanentHostIdentity().pairSecret
    );
  }

  private emit(partial?: Partial<BridgeSnapshot>): void {
    const next: BridgeSnapshot = partial ? { ...this.state, ...partial } : { ...this.state };
    next.hasBond = partial?.hasBond ?? Boolean(this.activeBond);
    next.pairSecret = partial?.pairSecret ?? this.getHostPairSecret();
    this.state = next;

    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  public start(initialJoinCode?: string | null, urlPairSecret?: string | null): void {
    this.destroyed = false;
    const localDevice = detectDeviceInfo();
    this.hostIdentity = getOrCreatePermanentHostIdentity();
    this.signalingMode = shouldUseHttpSignaling() ? "http" : "ws";

    const autoRejoin = getAutoRejoinEnabled();
    const existingBond = autoRejoin ? getPrimaryTrustedDevice() : null;
    const cleanJoin = initialJoinCode ? normalizeCode(initialJoinCode) : "";

    if (cleanJoin.length >= 4) {
      const matchedBond = loadTrustedDevices().find((d) => d.roomCode === cleanJoin) || null;
      this.pendingPairSecret = urlPairSecret || matchedBond?.pairSecret || null;
      this.activeBond = matchedBond;
      this.canonicalSecretOwner = Boolean(urlPairSecret);
      this.isRoomCreator = false;
      this.pendingIntent = { action: "join", code: cleanJoin };
      this.emit({
        localDevice,
        roomCode: cleanJoin,
        displayCode: splitDisplayCode(cleanJoin).full,
        remotePeer: matchedBond
          ? { id: matchedBond.id, name: matchedBond.name, kind: matchedBond.kind, os: matchedBond.os }
          : null,
        connectionState: "joining",
        errorMessage: null,
      });
    } else if (existingBond) {
      this.activeBond = existingBond;
      this.canonicalSecretOwner = existingBond.roomCode === this.hostIdentity.roomCode;
      this.isRoomCreator = true;
      this.bootProbePending = true;
      if (this.bootProbeTimer) clearTimeout(this.bootProbeTimer);
      this.bootProbeTimer = setTimeout(() => {
        this.bootProbePending = false;
        this.bootProbeTimer = null;
        this.drainOutgoingQueue();
      }, 5000);
      this.pendingIntent = { action: "create", code: existingBond.roomCode };
      this.emit({
        localDevice,
        roomCode: existingBond.roomCode,
        displayCode: splitDisplayCode(existingBond.roomCode).full,
        remotePeer: {
          id: existingBond.id,
          name: existingBond.name,
          kind: existingBond.kind,
          os: existingBond.os,
        },
        connectionState: "connected",
        transportMode: "standby-inbox",
        errorMessage: null,
      });
      void this.syncOfflineInbox();
    } else {
      this.canonicalSecretOwner = true;
      this.isRoomCreator = true;
      this.pendingIntent = { action: "create", code: this.hostIdentity.roomCode };
      this.emit({
        localDevice,
        roomCode: this.hostIdentity.roomCode,
        displayCode: splitDisplayCode(this.hostIdentity.roomCode).full,
        connectionState: "booting",
        errorMessage: null,
      });
    }

    this.installLifecycleListeners();
    this.scheduleInboxSafetySync();

    if (this.signalingMode === "http") {
      this.startHttpSignaling();
    } else {
      this.connectWebSocketSignaling();
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.clearTimers();
    for (const ac of this.abortControllers.values()) {
      ac.abort();
    }
    this.abortControllers.clear();
    if (this.lifecycleCleanup) {
      this.lifecycleCleanup();
      this.lifecycleCleanup = null;
    }
    this.closePeerConnection();
    this.releaseWakeLock();
    for (const item of this.state.items) {
      if (item.kind === "file" && item.blobUrl) {
        URL.revokeObjectURL(item.blobUrl);
      }
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  public onIncomingFileComplete(cb: ((item: FileTransferItem) => void) | null): void {
    this.incomingCompleteCallback = cb;
  }

  public updateLocalDeviceName(name: string): void {
    const clean = name.trim().slice(0, 32);
    if (!clean) return;
    const updated: DeviceInfo = { ...this.state.localDevice, name: clean };
    this.emit({ localDevice: updated });
    if (this.isLivePeerReady()) {
      this.sendControl({ type: "bridge-hello", device: updated });
    }
  }

  public removeItem(itemId: string): void {
    const target = this.state.items.find((i) => i.id === itemId);
    if (target && target.kind === "file" && target.blobUrl) {
      URL.revokeObjectURL(target.blobUrl);
    }
    this.emit({ items: this.state.items.filter((i) => i.id !== itemId) });
  }

  public createNewRoom(preferredCode?: string): void {
    this.closePeerConnection();
    this.remoteSignalPeerId = null;
    this.useRelayFallback = false;
    this.trustedReconnectTargetCode = null;
    this.isRoomCreator = true;
    this.lastUserActivityAt = Date.now();
    this.httpPollErrorStreak = 0;
    this.httpConnectErrorStreak = 0;

    if (!preferredCode) {
      this.hostIdentity = rotatePermanentHostIdentity();
      clearAllTrustedDevices();
      this.activeBond = null;
      this.pendingPairSecret = null;
      this.canonicalSecretOwner = true;
    }

    const targetCode = preferredCode || this.hostIdentity.roomCode;
    this.pendingIntent = { action: "create", code: targetCode };
    this.emit({
      roomCode: targetCode,
      displayCode: splitDisplayCode(targetCode).full,
      remotePeer: null,
      transportMode: "disconnected",
      connectionState: "waiting",
      errorMessage: null,
    });

    if (this.signalingMode === "http") {
      this.startHttpSignaling();
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignal({
        type: "create-room",
        device: this.state.localDevice,
        preferredCode: targetCode,
      });
    } else {
      this.connectWebSocketSignaling();
    }
  }

  public joinRoom(code: string): void {
    const clean = normalizeCode(code);
    if (clean.length < 4) {
      this.emit({ errorMessage: "Enter the pairing code shown on your other device." });
      return;
    }
    this.closePeerConnection();
    this.remoteSignalPeerId = null;
    this.useRelayFallback = false;
    this.isRoomCreator = false;
    this.lastUserActivityAt = Date.now();
    this.httpPollErrorStreak = 0;
    this.httpConnectErrorStreak = 0;
    this.pendingIntent = { action: "join", code: clean };
    this.emit({
      roomCode: clean,
      displayCode: splitDisplayCode(clean).full,
      connectionState: "joining",
      errorMessage: null,
    });

    if (this.signalingMode === "http") {
      this.startHttpSignaling();
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignal({
        type: "join-room",
        code: clean,
        device: this.state.localDevice,
      });
    } else {
      this.connectWebSocketSignaling();
    }
  }

  public reconnectTrustedRoom(code: string): void {
    const clean = normalizeCode(code);
    if (clean.length < 4) return;
    const match = loadTrustedDevices().find((d) => d.roomCode === clean) || null;
    if (match) {
      this.activeBond = match;
      this.pendingPairSecret = match.pairSecret;
    }
    this.trustedReconnectTargetCode = clean;
    this.joinRoom(clean);
  }

  public disconnectBridge(): void {
    clearAllTrustedDevices();
    this.activeBond = null;
    this.pendingPairSecret = null;
    this.remoteSignalPeerId = null;
    this.sendSignal({ type: "leave-room" });
    this.closePeerConnection();
    this.useRelayFallback = false;
    this.releaseWakeLock();
    this.createNewRoom();
  }

  public clearFeed(): void {
    for (const item of this.state.items) {
      if (item.kind === "file" && item.blobUrl) {
        URL.revokeObjectURL(item.blobUrl);
      }
    }
    this.emit({ items: [] });
  }

  public sendText(rawText: string): boolean {
    this.lastUserActivityAt = Date.now();
    const text = rawText.trim();
    if (!text) return false;
    if (!this.isTransportReady()) return false;

    const isLive = this.isLivePeerReady();
    const item: ClipboardItem = {
      kind: "text",
      id: makeId("clip"),
      text,
      isUrl: isProbablyUrl(text),
      direction: "outgoing",
      createdAt: Date.now(),
      deliveryMode: isLive ? "live" : "queued",
    };

    if (isLive) {
      this.sendControl({
        type: "clipboard-text",
        id: item.id,
        text: item.text,
        createdAt: item.createdAt,
      });
      this.emit({ items: [item, ...this.state.items] });
      soundEngine.playTap();
      return true;
    }

    if (this.activeBond) {
      this.emit({ items: [item, ...this.state.items] });
      soundEngine.playTap();
      void this.queueOfflineText(item, this.activeBond);
      return true;
    }

    return false;
  }

  public sendFiles(fileList: File[] | FileList): void {
    this.lastUserActivityAt = Date.now();
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (files.length === 0) return;

    const newItems: FileTransferItem[] = [];
    for (const file of files) {
      const id = makeId("file");
      const previewType = getPreviewType(file.type, file.name);
      const blobUrl = previewType === "image" || previewType === "video" ? URL.createObjectURL(file) : undefined;

      newItems.push({
        kind: "file",
        id,
        name: file.name,
        size: file.size,
        mimeType: file.type || "application/octet-stream",
        direction: "outgoing",
        status: "queued",
        progress: 0,
        bytesTransferred: 0,
        speedBps: 0,
        etaSeconds: null,
        createdAt: Date.now(),
        blobUrl,
        blob: file,
        previewType,
      });

      this.outgoingQueue.push({
        itemId: id,
        file,
        offset: 0,
        seq: 0,
        crc: 0,
        cancelled: false,
      });
    }

    this.emit({ items: [...newItems.reverse(), ...this.state.items] });
    soundEngine.playTap();
    this.drainOutgoingQueue();
  }

  public cancelTransfer(itemId: string): void {
    if (this.activeOutgoingJob && this.activeOutgoingJob.itemId === itemId) {
      this.activeOutgoingJob.cancelled = true;
    }
    const controller = this.abortControllers.get(itemId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(itemId);
    }
    this.clearIncomingBuffer(itemId);
    this.outgoingQueue = this.outgoingQueue.filter((j) => j.itemId !== itemId);
    if (this.isLivePeerReady()) {
      this.sendControl({ type: "file-cancel", id: itemId });
    } else if (this.state.roomCode && this.signalingMode === "http") {
      this.sendRelayNotice({ type: "cloud-transfer-cancel", id: itemId });
    }
    this.updateFileItem(itemId, { status: "cancelled", speedBps: 0, etaSeconds: null });
  }

  private clearIncomingBuffer(id: string): void {
    const buf = this.incomingBuffers.get(id);
    if (!buf) return;
    if (buf.pendingComplete?.timer) {
      clearTimeout(buf.pendingComplete.timer);
      buf.pendingComplete.timer = null;
    }
    buf.chunksBySeq.clear();
    buf.pendingFlushParts = [];
    buf.pendingFlushBytes = 0;
    this.incomingBuffers.delete(id);
  }

  private clearTimers(): void {
    for (const buf of this.incomingBuffers.values()) {
      if (buf.pendingComplete?.timer) {
        clearTimeout(buf.pendingComplete.timer);
        buf.pendingComplete.timer = null;
      }
    }
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.tierRecheckTimer) {
      clearTimeout(this.tierRecheckTimer);
      this.tierRecheckTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.httpPollTimer) {
      clearTimeout(this.httpPollTimer);
      this.httpPollTimer = null;
    }
    if (this.iceBatchTimer) {
      clearTimeout(this.iceBatchTimer);
      this.iceBatchTimer = null;
    }
    if (this.inboxPollTimer) {
      clearTimeout(this.inboxPollTimer);
      this.inboxPollTimer = null;
    }
    if (this.dcHeartbeatTimer) {
      clearInterval(this.dcHeartbeatTimer);
      this.dcHeartbeatTimer = null;
    }
    if (this.iceDisconnectedTimer) {
      clearTimeout(this.iceDisconnectedTimer);
      this.iceDisconnectedTimer = null;
    }
    if (this.peerLeftVerifyTimer) {
      clearTimeout(this.peerLeftVerifyTimer);
      this.peerLeftVerifyTimer = null;
    }
    if (this.bootProbeTimer) {
      clearTimeout(this.bootProbeTimer);
      this.bootProbeTimer = null;
    }
    this.bootProbePending = false;
  }

  private isDataChannelHealthy(): boolean {
    return Boolean(
      this.dc &&
        this.dc.readyState === "open" &&
        Date.now() - this.lastDcRxAt < DC_STALE_TIMEOUT_MS
    );
  }

  private isActivelyHandshaking(): boolean {
    if (this.bootProbePending) {
      return true;
    }
    if (this.state.connectionState === "handshaking" || this.state.connectionState === "joining") {
      return true;
    }
    if (
      this.pc &&
      this.state.transportMode !== "standby-inbox" &&
      (this.pc.iceConnectionState === "checking" || this.pc.iceConnectionState === "new")
    ) {
      return true;
    }
    return false;
  }

  private installLifecycleListeners(): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (this.lifecycleCleanup) {
      this.lifecycleCleanup();
    }

    const wakeBridge = () => {
      if (this.destroyed) return;
      this.lastUserActivityAt = Date.now();
      this.httpPollErrorStreak = 0;
      this.httpConnectErrorStreak = 0;
      if (this.activeBond) {
        void this.syncOfflineInbox();
      }
      if (this.isDataChannelHealthy()) {
        // Healthy direct P2P link stays untouched; send a quiet keepalive ping
        this.sendControl({ type: "dc-ping", ts: Date.now() });
        if (this.signalingMode === "http" && !this.httpPollTimer) {
          this.scheduleHttpPoll(0);
        }
        return;
      }
      if (
        this.signalingMode === "http" &&
        this.state.roomCode &&
        (!this.pc || this.pc.iceConnectionState === "failed" || this.pc.iceConnectionState === "closed")
      ) {
        this.pendingIntent = { action: "create", code: this.state.roomCode };
        void this.startHttpSignaling();
      } else if (this.signalingMode === "http" && !this.httpPollTimer) {
        this.scheduleHttpPoll(0);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        this.hiddenAt = Date.now();
        return;
      }
      if (document.visibilityState === "visible") {
        const awayMs = this.hiddenAt > 0 ? Date.now() - this.hiddenAt : 0;
        this.hiddenAt = 0;
        this.lastUserActivityAt = Date.now();
        this.httpPollErrorStreak = 0;
        this.httpConnectErrorStreak = 0;
        if (awayMs >= 3000) {
          wakeBridge();
        } else if (this.signalingMode === "http" && !this.httpPollTimer) {
          this.scheduleHttpPoll(0);
        }
      }
    };

    const onPageHide = (ev: PageTransitionEvent) => {
      if (
        !ev.persisted &&
        this.signalingMode === "http" &&
        this.state.roomCode &&
        typeof navigator !== "undefined" &&
        typeof navigator.sendBeacon === "function"
      ) {
        const blob = new Blob(
          [
            JSON.stringify({
              action: "peer-away",
              room: this.state.roomCode,
              peerId: this.httpPeerId,
            }),
          ],
          { type: "application/json" }
        );
        navigator.sendBeacon("/api/signal", blob);
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", wakeBridge);
    window.addEventListener("pagehide", onPageHide);

    this.lifecycleCleanup = () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", wakeBridge);
      window.removeEventListener("pagehide", onPageHide);
    };
  }

  private scheduleInboxSafetySync(): void {
    // Event-driven inbox sync only (start, visibilitychange, online, dc.onopen, bridge-hello, sync-inbox).
    // Never poll Vercel Blob list() on a timer so monthly Blob Advanced Operations stay near zero.
    if (this.inboxPollTimer) {
      clearTimeout(this.inboxPollTimer);
      this.inboxPollTimer = null;
    }
  }

  // ---------------- HTTP SIGNALING (Stateless fra1 Atomic Store) ----------------

  private async silentReannounceHttpPeer(): Promise<void> {
    if (this.destroyed || !this.state.roomCode) return;
    if (Date.now() - this.lastReannounceAt < 1500) return;
    this.lastReannounceAt = Date.now();

    try {
      await fetch("/api/signal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reannounce-peer",
          room: this.state.roomCode,
          peerId: this.httpPeerId,
          device: this.state.localDevice,
          silent: this.isDataChannelHealthy(),
        }),
      });
    } catch {
      // ignore transient keepalive error
    }
  }

  private async sendHttpSignalPost(
    body: Record<string, unknown>,
    retries = 0
  ): Promise<{
    ok: boolean;
    delivered: boolean;
    backpressure: boolean;
    reannounce: boolean;
    hasMore: boolean;
  }> {
    if (this.destroyed) {
      return { ok: false, delivered: false, backpressure: false, reannounce: false, hasMore: false };
    }
    const isRelayBin = body.action === "relay-bin";
    let sawReannounce = false;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch("/api/signal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, Math.min(1500, 150 * (attempt + 1))));
            continue;
          }
          return {
            ok: false,
            delivered: false,
            backpressure: false,
            reannounce: sawReannounce,
            hasMore: false,
          };
        }
        const data = (await res.json()) as {
          ok?: boolean;
          store?: string;
          delivered?: boolean;
          backpressure?: boolean;
          reannounce?: boolean;
          hasMore?: boolean;
          messages?: Record<string, unknown>[];
        };
        if (data.store === "redis" || data.store === "postgres" || data.store === "memory") {
          this.remoteSignalStore = data.store;
        }
        if (data.reannounce) {
          sawReannounce = true;
          if (this.isDataChannelHealthy() || isRelayBin || body.action === "relay-json") {
            this.lastReannounceAt = 0;
            await this.silentReannounceHttpPeer();
          } else if (Date.now() - this.lastReannounceAt > 1500) {
            this.lastReannounceAt = Date.now();
            void this.startHttpSignaling();
            return { ok: false, delivered: false, backpressure: false, reannounce: true, hasMore: false };
          }
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, Math.min(1500, 150 * (attempt + 1))));
            continue;
          }
          return { ok: false, delivered: false, backpressure: false, reannounce: true, hasMore: false };
        }
        if (Array.isArray(data.messages)) {
          for (const msg of data.messages) {
            await this.handleSignalingMessage(msg);
          }
        }
        if (isRelayBin && data.delivered === false) {
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, Math.min(1500, 200 * (attempt + 1))));
            continue;
          }
          return {
            ok: false,
            delivered: false,
            backpressure: Boolean(data.backpressure),
            reannounce: false,
            hasMore: Boolean(data.hasMore),
          };
        }
        return {
          ok: true,
          delivered: data.delivered !== false,
          backpressure: Boolean(data.backpressure),
          reannounce: false,
          hasMore: Boolean(data.hasMore),
        };
      } catch {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, Math.min(1500, 150 * (attempt + 1))));
          continue;
        }
      }
    }

    return {
      ok: false,
      delivered: false,
      backpressure: false,
      reannounce: sawReannounce,
      hasMore: false,
    };
  }

  private enqueueHttpPost(body: Record<string, unknown>): Promise<void> {
    const task = this.httpSendChain.then(async () => {
      const retries = body.action === "signal" || body.action === "relay-json" ? 1 : 0;
      await this.sendHttpSignalPost(body, retries);
    });
    this.httpSendChain = task.catch(() => {});
    return task;
  }

  private async startHttpSignaling(): Promise<void> {
    if (this.destroyed) return;
    this.lastUserActivityAt = Date.now();
    if (this.httpPollTimer) {
      clearTimeout(this.httpPollTimer);
      this.httpPollTimer = null;
    }

    try {
      const action = this.pendingIntent?.action === "join" ? "join-room" : "create-room";
      const body: Record<string, unknown> = {
        action,
        peerId: this.httpPeerId,
        device: this.state.localDevice,
      };
      if (action === "join-room") {
        body.code = this.pendingIntent?.code;
      } else {
        body.preferredCode = this.pendingIntent?.code || this.state.roomCode || undefined;
      }

      const res = await fetch("/api/signal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) throw new Error("Signaling HTTP error");
      const data = (await res.json()) as Record<string, unknown>;
      if (data.store === "redis" || data.store === "postgres" || data.store === "memory") {
        this.remoteSignalStore = data.store;
      }
      this.httpConnectErrorStreak = 0;
      this.httpPollErrorStreak = 0;
      this.emit({ signalingConnected: true, errorMessage: null });

      if (this.bootProbePending && typeof data.peerOnline === "boolean") {
        if (this.bootProbeTimer) {
          clearTimeout(this.bootProbeTimer);
        }
        const adjustedWaitMs = data.peerOnline ? 6500 : 900;
        this.bootProbeTimer = setTimeout(() => {
          this.bootProbePending = false;
          this.bootProbeTimer = null;
          this.drainOutgoingQueue();
        }, adjustedWaitMs);
      }

      if (data.peerId) {
        this.httpPeerId = String(data.peerId);
      }

      await this.handleSignalingMessage(data);

      if (Array.isArray(data.messages)) {
        for (const msg of data.messages) {
          await this.handleSignalingMessage(msg as Record<string, unknown>);
        }
      }

      this.scheduleHttpPoll(Boolean(data.hasMore) ? 0 : undefined);
    } catch {
      if (this.destroyed) return;
      this.httpConnectErrorStreak += 1;
      const backoffMs = Math.min(15_000, 1800 * Math.pow(2, Math.min(3, this.httpConnectErrorStreak - 1)));
      this.emit({
        signalingConnected: false,
        errorMessage: this.activeBond ? null : "Reconnecting to DropBridge signaling…",
      });
      this.reconnectTimer = setTimeout(() => this.startHttpSignaling(), backoffMs);
    }
  }

  private getPollDelayMs(): number {
    const isHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const hasActiveTransfer =
      this.incomingBuffers.size > 0 ||
      this.activeOutgoingJob !== null ||
      this.outgoingQueue.length > 0;

    if (this.useRelayFallback) {
      if (hasActiveTransfer) return 120;
      return isHidden ? 15_000 : 1200;
    }
    if (this.dc && this.dc.readyState === "open") {
      // WebRTC dc-ping handles 2.5s liveness; HTTP poll only keeps room presence warm.
      return isHidden ? 30_000 : 8000;
    }
    if (this.state.connectionState === "handshaking" || this.state.connectionState === "joining") {
      return 420;
    }
    if (isHidden) {
      return 30_000;
    }

    const idleMs = Date.now() - this.lastUserActivityAt;
    if (idleMs < 30_000) return 1500;
    if (idleMs < 180_000) return 3500;
    return 7500;
  }

  private scheduleHttpPoll(overrideDelayMs?: number): void {
    if (this.destroyed || this.signalingMode !== "http") return;
    if (this.httpPollTimer) {
      clearTimeout(this.httpPollTimer);
      this.httpPollTimer = null;
    }

    const isHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const hasActiveTransfer =
      this.incomingBuffers.size > 0 ||
      this.activeOutgoingJob !== null ||
      this.outgoingQueue.length > 0;

    // Pause idle background polling after 5 minutes hidden; visibilitychange/online wakes instantly.
    if (
      isHidden &&
      !hasActiveTransfer &&
      this.hiddenAt > 0 &&
      Date.now() - this.hiddenAt > 5 * 60_000
    ) {
      return;
    }

    const delayMs = typeof overrideDelayMs === "number" ? overrideDelayMs : this.getPollDelayMs();

    this.httpPollTimer = setTimeout(async () => {
      this.httpPollTimer = null;
      if (this.destroyed || this.signalingMode !== "http") return;
      if (!this.state.roomCode) {
        this.scheduleHttpPoll(1000);
        return;
      }

      let hasMore = false;
      let nextErrorDelay: number | undefined;
      try {
        const res = await fetch(
          `/api/signal?room=${encodeURIComponent(this.state.roomCode)}&peerId=${encodeURIComponent(this.httpPeerId)}`,
          { cache: "no-store" }
        );
        if (res.ok) {
          this.httpPollErrorStreak = 0;
          const data = (await res.json()) as {
            store?: string;
            reannounce?: boolean;
            hasMore?: boolean;
            messages?: Record<string, unknown>[];
          };
          if (data.store === "redis" || data.store === "postgres" || data.store === "memory") {
            this.remoteSignalStore = data.store;
          }
          hasMore = Boolean(data.hasMore);
          if (!this.state.signalingConnected) {
            this.emit({ signalingConnected: true, errorMessage: null });
          }
          if (data.reannounce) {
            if (this.isDataChannelHealthy()) {
              void this.silentReannounceHttpPeer();
            } else if (Date.now() - this.lastReannounceAt > 1500) {
              this.lastReannounceAt = Date.now();
              this.pendingIntent = { action: "create", code: this.state.roomCode };
              void this.startHttpSignaling();
              return;
            }
          }
          if (Array.isArray(data.messages)) {
            for (const msg of data.messages) {
              await this.handleSignalingMessage(msg);
            }
          }
        } else {
          this.httpPollErrorStreak += 1;
          if (this.httpPollErrorStreak >= 2 && !this.isDataChannelHealthy()) {
            this.emit({ signalingConnected: false });
          }
          nextErrorDelay = Math.min(15_000, 1800 * this.httpPollErrorStreak);
        }
      } catch {
        this.httpPollErrorStreak += 1;
        if (this.httpPollErrorStreak >= 2 && !this.isDataChannelHealthy()) {
          this.emit({ signalingConnected: false });
        }
        nextErrorDelay = Math.min(15_000, 1800 * this.httpPollErrorStreak);
      }

      this.scheduleHttpPoll(hasMore ? 0 : nextErrorDelay);
    }, delayMs);
  }

  // ---------------- WEBSOCKET SIGNALING (Local LAN / Custom WS) ----------------

  private connectWebSocketSignaling(): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const url = resolveSignalingUrl();
    try {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      ws.onopen = () => {
        if (this.destroyed) return;
        this.wsFailCount = 0;
        this.emit({ signalingConnected: true, errorMessage: null });

        if (this.pendingIntent?.action === "join" && this.pendingIntent.code) {
          this.sendSignal({
            type: "join-room",
            code: this.pendingIntent.code,
            device: this.state.localDevice,
          });
        } else {
          this.sendSignal({
            type: "create-room",
            device: this.state.localDevice,
            preferredCode: this.pendingIntent?.code || this.state.roomCode || undefined,
          });
        }
      };

      ws.onmessage = async (event) => {
        if (this.destroyed) return;

        if (event.data instanceof ArrayBuffer) {
          this.handleBinaryFrame(event.data);
          return;
        }
        if (event.data instanceof Blob) {
          const buf = await event.data.arrayBuffer();
          this.handleBinaryFrame(buf);
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }

        await this.handleSignalingMessage(msg);
      };

      ws.onclose = () => {
        if (this.destroyed || this.signalingMode === "http") return;
        this.emit({ signalingConnected: false });

        if (!this.isDataChannelHealthy()) {
          if (this.activeBond) {
            this.emitStandbyConnected();
          } else {
            this.emit({
              connectionState: this.state.remotePeer ? "reconnecting" : "waiting",
            });
          }
        }

        this.wsFailCount++;
        if (this.wsFailCount >= 2 && !process.env.NEXT_PUBLIC_SIGNALING_URL) {
          this.signalingMode = "http";
          this.startHttpSignaling();
          return;
        }

        this.reconnectTimer = setTimeout(() => {
          this.connectWebSocketSignaling();
        }, 1200);
      };

      ws.onerror = () => {
        if (this.destroyed) return;
        this.emit({ signalingConnected: false });
      };
    } catch {
      this.signalingMode = "http";
      this.startHttpSignaling();
    }
  }

  private sendSignal(payload: Record<string, unknown>): void {
    if (this.signalingMode === "http") {
      const action = String(payload.type || "");
      void this.enqueueHttpPost({
        action,
        room: this.state.roomCode,
        peerId: this.httpPeerId,
        payload: payload.payload,
      });
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private emitStandbyConnected(): void {
    const bond = this.activeBond;
    if (!bond) {
      this.emit({
        remotePeer: null,
        transportMode: "disconnected",
        connectionState: "waiting",
      });
      return;
    }

    this.emit({
      remotePeer: {
        id: bond.id,
        name: bond.name,
        kind: bond.kind,
        os: bond.os,
      },
      transportMode: "standby-inbox",
      connectionState: "connected",
      errorMessage: null,
    });
  }

  private applyBondRecord(device: DeviceInfo, roomCode: string, explicitSecret?: string): TrustedDevice | null {
    const updatedList = rememberTrustedDevice(
      device,
      roomCode,
      explicitSecret || this.pendingPairSecret || undefined
    );
    const saved = updatedList.find((d) => d.id === device.id) || updatedList[0] || null;
    if (saved) {
      this.activeBond = saved;
    }
    return saved;
  }

  private computeRoleAgainstPeer(remoteDevice: DeviceInfo | null, remotePeerId: string): {
    isPolite: boolean;
    shouldInitiate: boolean;
  } {
    const myKey = `${this.state.localDevice.id}:${this.httpPeerId}`;
    const theirKey = `${remoteDevice?.id || ""}:${remotePeerId || ""}`;
    const isPolite = myKey.localeCompare(theirKey) < 0;
    return {
      isPolite,
      shouldInitiate: !isPolite,
    };
  }

  private async handleSignalingMessage(msg: Record<string, unknown>): Promise<void> {
    switch (msg.type) {
      case "room-created": {
        const code = String(msg.code || "");
        const displayCode = String(msg.displayCode || splitDisplayCode(code).full);
        this.pendingIntent = { action: "create", code };

        const isLive = this.isDataChannelHealthy() || this.useRelayFallback;
        const nextConnectionState = isLive || this.activeBond ? "connected" : "waiting";
        const nextTransport = isLive
          ? this.state.transportMode
          : this.activeBond
          ? "standby-inbox"
          : "disconnected";

        this.emit({
          roomCode: code,
          displayCode,
          connectionState: nextConnectionState,
          transportMode: nextTransport,
          errorMessage: null,
        });
        break;
      }

      case "room-joined": {
        const code = String(msg.code || "");
        const displayCode = String(msg.displayCode || splitDisplayCode(code).full);
        const peer = msg.peer as { peerId?: string; device?: DeviceInfo } | null;
        this.trustedReconnectTargetCode = null;
        this.pendingIntent = { action: "join", code };

        const remotePeerId = String(peer?.peerId || "");
        this.remoteSignalPeerId = remotePeerId || null;

        if (peer?.device) {
          this.applyBondRecord(peer.device, code);
        }

        const role = this.computeRoleAgainstPeer(peer?.device || null, remotePeerId);
        this.isPolitePeer = role.isPolite;

        this.emit({
          roomCode: code,
          displayCode,
          remotePeer: peer?.device || this.state.remotePeer || null,
          connectionState: "handshaking",
          transportMode: "connecting",
          errorMessage: null,
        });

        this.setupWebRTC(role.shouldInitiate);
        this.scheduleHttpPoll(280);
        break;
      }

      case "peer-joined": {
        const incomingPeerId = String(msg.peerId || "");
        const device = msg.device as DeviceInfo;

        this.bootProbePending = false;
        if (this.bootProbeTimer) {
          clearTimeout(this.bootProbeTimer);
          this.bootProbeTimer = null;
        }

        if (this.peerLeftVerifyTimer) {
          clearTimeout(this.peerLeftVerifyTimer);
          this.peerLeftVerifyTimer = null;
        }

        // Ignore duplicate peer-joined notifications when our direct P2P channel to that peer is healthy
        if (this.isDataChannelHealthy() && incomingPeerId && incomingPeerId === this.remoteSignalPeerId) {
          return;
        }
        // Ignore rapid back-to-back peer-joined notifications within 1.8s for an in-flight handshake
        if (
          incomingPeerId &&
          incomingPeerId === this.remoteSignalPeerId &&
          this.pc &&
          this.pc.signalingState !== "closed" &&
          Date.now() - this.pcCreatedAt < 1800
        ) {
          return;
        }

        this.trustedReconnectTargetCode = null;
        this.remoteSignalPeerId = incomingPeerId || null;
        if (device && this.state.roomCode) {
          this.applyBondRecord(device, this.state.roomCode);
        }

        const role = this.computeRoleAgainstPeer(device, incomingPeerId);
        this.isPolitePeer = role.isPolite;

        this.emit({
          remotePeer: device,
          connectionState: "handshaking",
          transportMode: "connecting",
          errorMessage: null,
        });

        this.setupWebRTC(role.shouldInitiate);
        this.scheduleHttpPoll(280);
        break;
      }

      case "peer-left": {
        const leftPeerId = String(msg.peerId || "");
        if (leftPeerId && this.remoteSignalPeerId && leftPeerId !== this.remoteSignalPeerId) {
          return;
        }

        // Never drop a healthy live DataChannel blindly — ping first to verify peer actually left
        if (this.isDataChannelHealthy()) {
          const pingSentAt = Date.now();
          this.sendControl({ type: "dc-ping", ts: pingSentAt });
          if (this.peerLeftVerifyTimer) clearTimeout(this.peerLeftVerifyTimer);
          this.peerLeftVerifyTimer = setTimeout(() => {
            if (!this.destroyed && this.lastDcRxAt < pingSentAt) {
              this.handleConfirmedPeerLeft();
            }
          }, 1500);
          return;
        }

        this.handleConfirmedPeerLeft();
        break;
      }

      case "inbox-updated": {
        if (this.activeBond) {
          void this.syncOfflineInbox();
        }
        break;
      }

      case "signal": {
        const fromPeerId = String(msg.from || "");
        const payload = msg.payload as {
          sdp?: RTCSessionDescriptionInit;
          candidate?: RTCIceCandidateInit;
          candidates?: RTCIceCandidateInit[];
          fromPeerId?: string;
        };
        const effectiveSender = payload?.fromPeerId || fromPeerId;
        if (this.remoteSignalPeerId && effectiveSender && effectiveSender !== this.remoteSignalPeerId) {
          // Ignore stale signal frames from superseded browser sessions
          return;
        }
        await this.handleRtcSignal(payload);
        break;
      }

      case "relay-json": {
        const payload = msg.payload as Record<string, unknown>;
        if (!this.useRelayFallback && !this.isDataChannelHealthy()) {
          this.activateRelayFallback();
        }
        this.handleControlMessage(payload);
        break;
      }

      case "relay-bin": {
        const b64 = String(msg.payload || "");
        if (!b64) return;
        if (!this.useRelayFallback && !this.isDataChannelHealthy()) {
          this.activateRelayFallback();
        }
        this.handleBinaryFrame(base64ToArrayBuffer(b64));
        break;
      }

      case "error": {
        const errCode = String(msg.code || "");
        const message = String(msg.message || "Could not connect to bridge.");
        if (
          this.trustedReconnectTargetCode &&
          (errCode === "ROOM_NOT_FOUND" || message.toLowerCase().includes("not found"))
        ) {
          const target = this.trustedReconnectTargetCode;
          this.trustedReconnectTargetCode = null;
          this.createNewRoom(target);
          return;
        }
        this.trustedReconnectTargetCode = null;
        if (this.activeBond) {
          this.emitStandbyConnected();
        } else {
          this.emit({
            connectionState: "waiting",
            errorMessage: message,
          });
        }
        break;
      }
    }
  }

  private handleConfirmedPeerLeft(): void {
    this.remoteSignalPeerId = null;
    for (const [id, buf] of Array.from(this.incomingBuffers.entries())) {
      if (buf.pendingComplete?.timer) {
        clearTimeout(buf.pendingComplete.timer);
        buf.pendingComplete.timer = null;
      }
      if (buf.contiguousBytes < buf.size) {
        this.updateFileItem(id, {
          status: "failed",
          bytesTransferred: buf.contiguousBytes,
          speedBps: 0,
          etaSeconds: null,
          blob: undefined,
          blobUrl: undefined,
          verified: false,
          error: "Peer disconnected mid-transfer",
        });
      }
      this.clearIncomingBuffer(id);
    }
    this.closePeerConnection();
    this.useRelayFallback = false;
    this.releaseWakeLock();
    if (this.activeBond) {
      this.emitStandbyConnected();
    } else {
      this.emit({
        remotePeer: null,
        transportMode: "disconnected",
        connectionState: "waiting",
      });
    }
  }

  /**
   * Fast atomic ICE wait for HTTP signaling: resolves 220ms after the first host/srflx
   * candidate lands (capped at 450ms max), giving Windows adapters time to emit Wi-Fi LAN IPs.
   */
  private waitForIceGatheringComplete(pc: RTCPeerConnection, maxWaitMs = 450): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let fastSettleTimer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        pc.removeEventListener("icegatheringstatechange", onState);
        pc.removeEventListener("icecandidate", onCand);
        clearTimeout(hardTimer);
        if (fastSettleTimer) clearTimeout(fastSettleTimer);
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === "complete") done();
      };
      const onCand = (ev: RTCPeerConnectionIceEvent) => {
        if (!ev.candidate) {
          done();
          return;
        }
        if (!fastSettleTimer && (ev.candidate.type === "host" || ev.candidate.type === "srflx")) {
          fastSettleTimer = setTimeout(done, 220);
        }
      };
      const hardTimer = setTimeout(done, maxWaitMs);
      pc.addEventListener("icegatheringstatechange", onState);
      pc.addEventListener("icecandidate", onCand);
    });
  }

  private flushHttpIceBatch(): void {
    if (this.iceBatchTimer) {
      clearTimeout(this.iceBatchTimer);
      this.iceBatchTimer = null;
    }
    if (this.outgoingIceBatch.length === 0) return;
    const batch = this.outgoingIceBatch.splice(0, this.outgoingIceBatch.length);
    this.sendSignal({
      type: "signal",
      payload: { candidates: batch, fromPeerId: this.httpPeerId },
    });
  }

  private setupWebRTC(isInitiator: boolean): void {
    this.closePeerConnection();
    this.useRelayFallback = false;
    this.sdpSentForCurrentPc = false;
    this.ignoreOffer = false;
    this.makingOffer = false;
    this.pcCreatedAt = Date.now();

    const pc = new RTCPeerConnection({ iceServers: getIceServers() });
    this.pc = pc;

    this.fallbackTimer = setTimeout(() => {
      if (!this.destroyed && (!this.dc || this.dc.readyState !== "open") && this.state.remotePeer) {
        this.activateRelayFallback();
      }
    }, WEBRTC_FALLBACK_TIMEOUT_MS);

    pc.onicecandidate = (event) => {
      if (!event.candidate || this.pc !== pc) return;
      if (this.signalingMode === "ws") {
        this.sendSignal({
          type: "signal",
          payload: { candidate: event.candidate.toJSON(), fromPeerId: this.httpPeerId },
        });
      } else if (this.sdpSentForCurrentPc) {
        this.outgoingIceBatch.push(event.candidate.toJSON());
        if (!this.iceBatchTimer) {
          this.iceBatchTimer = setTimeout(() => this.flushHttpIceBatch(), 80);
        }
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const iceState = pc.iceConnectionState;

      if (iceState === "connected" || iceState === "completed") {
        if (this.iceDisconnectedTimer) {
          clearTimeout(this.iceDisconnectedTimer);
          this.iceDisconnectedTimer = null;
        }
        this.detectTransportTier();
      } else if (iceState === "disconnected") {
        // Give transient Wi-Fi roaming 4.5s grace before downgrading or renegotiating
        if (this.dc?.readyState === "open") {
          this.sendControl({ type: "dc-ping", ts: Date.now() });
        }
        if (!this.iceDisconnectedTimer) {
          this.iceDisconnectedTimer = setTimeout(() => {
            this.iceDisconnectedTimer = null;
            if (!this.destroyed && this.pc === pc && pc.iceConnectionState === "disconnected") {
              if (!this.isDataChannelHealthy()) {
                this.activateRelayFallback();
              }
            }
          }, ICE_DISCONNECT_GRACE_MS);
        }
      } else if (iceState === "failed") {
        if (this.iceDisconnectedTimer) {
          clearTimeout(this.iceDisconnectedTimer);
          this.iceDisconnectedTimer = null;
        }
        this.activateRelayFallback();
      }
    };

    if (isInitiator) {
      const dc = pc.createDataChannel("dropbridge-stream", { ordered: true });
      this.attachDataChannel(dc);
      this.makingOffer = true;
      pc.createOffer()
        .then((offer) => {
          if (this.pc !== pc) return;
          return pc.setLocalDescription(offer);
        })
        .then(async () => {
          if (this.pc !== pc) return;
          if (this.signalingMode === "http") {
            await this.waitForIceGatheringComplete(pc, 450);
          }
          if (pc.localDescription && !this.destroyed && this.pc === pc) {
            this.sdpSentForCurrentPc = true;
            this.sendSignal({
              type: "signal",
              payload: { sdp: pc.localDescription.toJSON(), fromPeerId: this.httpPeerId },
            });
          }
        })
        .catch(() => {
          if (this.pc === pc) {
            this.activateRelayFallback();
          }
        })
        .finally(() => {
          this.makingOffer = false;
        });
    } else {
      pc.ondatachannel = (event) => {
        if (this.pc === pc) {
          this.attachDataChannel(event.channel);
        }
      };
    }
  }

  private async flushPendingIceCandidates(pc: RTCPeerConnection): Promise<void> {
    if (this.pendingIceCandidates.length === 0) return;
    const queued = this.pendingIceCandidates.splice(0, this.pendingIceCandidates.length);
    for (const cand of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // ignore stale/incompatible candidate
      }
    }
  }

  private async handleRtcSignal(payload: {
    sdp?: RTCSessionDescriptionInit;
    candidate?: RTCIceCandidateInit;
    candidates?: RTCIceCandidateInit[];
  }): Promise<void> {
    if (!this.pc) {
      this.setupWebRTC(false);
    }
    const pc = this.pc;
    if (!pc) return;

    try {
      if (payload.sdp) {
        const offerCollision =
          payload.sdp.type === "offer" &&
          (this.makingOffer || pc.signalingState !== "stable");

        this.ignoreOffer = !this.isPolitePeer && offerCollision;
        if (this.ignoreOffer) {
          return;
        }

        if (offerCollision && this.isPolitePeer) {
          // Polite peer rolls back local offer cleanly to resolve glare
          await pc.setLocalDescription({ type: "rollback" } as RTCSessionDescriptionInit);
        }

        await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await this.flushPendingIceCandidates(pc);

        if (payload.sdp.type === "offer") {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          if (this.signalingMode === "http") {
            await this.waitForIceGatheringComplete(pc, 450);
          }
          if (pc.localDescription && !this.destroyed && this.pc === pc) {
            this.sdpSentForCurrentPc = true;
            this.sendSignal({
              type: "signal",
              payload: { sdp: pc.localDescription.toJSON(), fromPeerId: this.httpPeerId },
            });
          }
        }
      }

      const incomingCands: RTCIceCandidateInit[] = [];
      if (payload.candidate) incomingCands.push(payload.candidate);
      if (Array.isArray(payload.candidates)) incomingCands.push(...payload.candidates);

      for (const cand of incomingCands) {
        if (this.ignoreOffer) continue;
        if (!pc.remoteDescription || !pc.remoteDescription.type) {
          this.pendingIceCandidates.push(cand);
        } else {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch {
            // ignore mismatched ICE candidate
          }
        }
      }
    } catch {
      // Ignore late signal errors; Perfect Negotiation / Relay guard reliability
    }
  }

  private sendBridgeHello(): void {
    const canSharePairSync =
      this.state.roomCode &&
      (this.canonicalSecretOwner || this.isRoomCreator || Boolean(this.activeBond?.pairSecret));

    this.sendControl({
      type: "bridge-hello",
      device: this.state.localDevice,
      pairSync: canSharePairSync
        ? {
            roomCode: this.state.roomCode,
            pairSecret: this.getHostPairSecret(),
          }
        : undefined,
    });
  }

  private startDcHeartbeat(dc: RTCDataChannel): void {
    if (this.dcHeartbeatTimer) clearInterval(this.dcHeartbeatTimer);
    this.lastObservedBufferedAmount = dc.bufferedAmount;
    this.lastDcTxProgressAt = Date.now();
    this.dcHeartbeatTimer = setInterval(() => {
      if (this.destroyed || this.dc !== dc || dc.readyState !== "open") {
        if (this.dcHeartbeatTimer) {
          clearInterval(this.dcHeartbeatTimer);
          this.dcHeartbeatTimer = null;
        }
        return;
      }

      const now = Date.now();
      const transferActive = this.activeOutgoingJob !== null || this.incomingBuffers.size > 0;
      if (dc.bufferedAmount < this.lastObservedBufferedAmount) {
        this.lastDcTxProgressAt = now;
      }
      this.lastObservedBufferedAmount = dc.bufferedAmount;

      const lastAliveAt = transferActive
        ? Math.max(this.lastDcRxAt, this.lastDcTxProgressAt)
        : this.lastDcRxAt;
      const staleLimit = transferActive ? DC_ACTIVE_TRANSFER_STALE_MS : DC_STALE_TIMEOUT_MS;

      if (now - lastAliveAt > staleLimit) {
        // Real dead peer / sleep timeout after missed heartbeats & stalled buffers
        this.closePeerConnection();
        if (this.activeBond) {
          this.emitStandbyConnected();
        } else {
          this.emit({
            transportMode: "disconnected",
            connectionState: "reconnecting",
          });
        }
        this.scheduleHttpPoll(200);
        return;
      }

      try {
        // Do not pile control pings behind a full SCTP send queue during active transfers
        if (dc.bufferedAmount <= BUFFER_LOW_WATER) {
          dc.send(JSON.stringify({ type: "dc-ping", ts: now }));
        }
      } catch {
        // ignore send error on closing channel
      }
    }, DC_HEARTBEAT_INTERVAL_MS);
  }

  private attachDataChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = BUFFER_LOW_WATER;

    dc.onopen = () => {
      if (this.dc !== dc) return;
      this.lastDcRxAt = Date.now();

      if (this.fallbackTimer) {
        clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
      }
      if (this.iceDisconnectedTimer) {
        clearTimeout(this.iceDisconnectedTimer);
        this.iceDisconnectedTimer = null;
      }
      if (this.peerLeftVerifyTimer) {
        clearTimeout(this.peerLeftVerifyTimer);
        this.peerLeftVerifyTimer = null;
      }

      const wasLive =
        this.state.connectionState === "connected" && this.state.transportMode !== "standby-inbox";
      this.useRelayFallback = false;

      this.emit({
        connectionState: "connected",
        transportMode: "p2p-direct",
        errorMessage: null,
      });

      this.startDcHeartbeat(dc);
      this.detectTransportTier();
      if (this.tierRecheckTimer) clearTimeout(this.tierRecheckTimer);
      this.tierRecheckTimer = setTimeout(() => this.detectTransportTier(), 600);
      this.scheduleHttpPoll(3000); // Discover a freshly launched phone tab within <=3s

      if (!wasLive) {
        soundEngine.playConnected();
      }
      this.sendBridgeHello();
      this.requestPendingResumes();
      this.drainOutgoingQueue();
      if (this.activeBond) {
        void this.syncOfflineInbox();
      }
    };

    dc.onmessage = (event) => {
      this.lastDcRxAt = Date.now();
      if (this.iceDisconnectedTimer) {
        clearTimeout(this.iceDisconnectedTimer);
        this.iceDisconnectedTimer = null;
      }

      const processFrame = (data: unknown) => {
        if (data instanceof ArrayBuffer) {
          this.handleBinaryFrame(data);
        } else if (typeof data === "string") {
          try {
            const parsed = JSON.parse(data);
            this.handleControlMessage(parsed);
          } catch {
            // ignore malformed frames
          }
        }
      };

      if (event.data instanceof Blob) {
        const blob = event.data;
        this.dcBlobDecodePending += 1;
        this.dcMessageChain = this.dcMessageChain.then(async () => {
          try {
            this.handleBinaryFrame(await blob.arrayBuffer());
          } finally {
            this.dcBlobDecodePending = Math.max(0, this.dcBlobDecodePending - 1);
          }
        });
        return;
      }

      if (this.dcBlobDecodePending > 0) {
        const payload = event.data;
        this.dcMessageChain = this.dcMessageChain.then(() => processFrame(payload));
        return;
      }

      processFrame(event.data);
    };

    dc.onclose = () => {
      if (this.dc !== dc) return;
      if (this.dcHeartbeatTimer) {
        clearInterval(this.dcHeartbeatTimer);
        this.dcHeartbeatTimer = null;
      }
      if (!this.useRelayFallback) {
        if (this.activeBond) {
          this.emitStandbyConnected();
        } else if (this.state.remotePeer) {
          this.emit({
            transportMode: "disconnected",
            connectionState: "reconnecting",
          });
        }
        this.scheduleHttpPoll(320);
      }
    };
  }

  private activateRelayFallback(): void {
    if (this.useRelayFallback) return;
    if (this.isDataChannelHealthy()) return;
    if (this.signalingMode === "ws" && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) return;

    this.useRelayFallback = true;
    this.emit({
      connectionState: "connected",
      transportMode: "encrypted-relay",
      errorMessage: null,
    });
    soundEngine.playConnected();
    this.sendBridgeHello();
    this.requestPendingResumes();
    this.drainOutgoingQueue();
    this.scheduleHttpPoll(280);
  }

  private async detectTransportTier(): Promise<void> {
    if (!this.pc || this.useRelayFallback) return;
    try {
      const stats = await this.pc.getStats();
      let selectedPair: Record<string, unknown> | null = null;
      const candidates = new Map<string, Record<string, unknown>>();

      stats.forEach((report) => {
        if (report.type === "local-candidate" || report.type === "remote-candidate") {
          candidates.set(report.id, report as unknown as Record<string, unknown>);
        }
        if (
          report.type === "candidate-pair" &&
          (report.state === "succeeded" || report.nominated)
        ) {
          selectedPair = report as unknown as Record<string, unknown>;
        }
      });

      if (selectedPair) {
        const local = candidates.get(String((selectedPair as Record<string, unknown>).localCandidateId || ""));
        const remote = candidates.get(String((selectedPair as Record<string, unknown>).remoteCandidateId || ""));
        const lType = String(local?.candidateType || "");
        const rType = String(remote?.candidateType || "");

        let mode: TransportMode = "p2p-direct";
        if (lType === "relay" || rType === "relay") {
          mode = "encrypted-relay";
        } else if (lType === "host" && rType === "host") {
          mode = "lan-direct";
        }
        this.emit({ transportMode: mode });
      }
    } catch {
      // keep default p2p-direct
    }
  }

  private closePeerConnection(): void {
    this.pendingIceCandidates = [];
    this.outgoingIceBatch = [];
    this.sdpSentForCurrentPc = false;
    this.ignoreOffer = false;
    this.makingOffer = false;
    this.dcMessageChain = Promise.resolve();
    this.dcBlobDecodePending = 0;
    if (this.iceBatchTimer) {
      clearTimeout(this.iceBatchTimer);
      this.iceBatchTimer = null;
    }
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.tierRecheckTimer) {
      clearTimeout(this.tierRecheckTimer);
      this.tierRecheckTimer = null;
    }
    if (this.dcHeartbeatTimer) {
      clearInterval(this.dcHeartbeatTimer);
      this.dcHeartbeatTimer = null;
    }
    if (this.iceDisconnectedTimer) {
      clearTimeout(this.iceDisconnectedTimer);
      this.iceDisconnectedTimer = null;
    }
    if (this.dc) {
      const oldDc = this.dc;
      this.dc = null;
      try {
        oldDc.close();
      } catch {
        // ignore
      }
    }
    if (this.pc) {
      const oldPc = this.pc;
      this.pc = null;
      try {
        oldPc.close();
      } catch {
        // ignore
      }
    }
  }

  private isLivePeerReady(): boolean {
    if (this.dc && this.dc.readyState === "open") return true;
    if (this.useRelayFallback && this.state.transportMode === "encrypted-relay" && this.state.remotePeer) {
      if (this.signalingMode === "http") return true;
      if (this.ws && this.ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  private isTransportReady(): boolean {
    if (this.isLivePeerReady()) return true;
    return Boolean(this.activeBond);
  }

  private getOptimalChunkSize(): number {
    if (this.dc && this.dc.readyState === "open") {
      const maxMsg = this.pc?.sctp?.maxMessageSize || 0;
      if (maxMsg >= ULTRA_CHUNK_SIZE + 4096) {
        return ULTRA_CHUNK_SIZE;
      }
      if (maxMsg >= FAST_CHUNK_SIZE + 1024) {
        return FAST_CHUNK_SIZE;
      }
    }
    if (this.useRelayFallback && this.signalingMode === "http") {
      return RELAY_HTTP_CHUNK_SIZE;
    }
    return SAFE_CHUNK_SIZE;
  }

  private sendControl(payload: Record<string, unknown>): void {
    if (this.dc && this.dc.readyState === "open") {
      try {
        this.dc.send(JSON.stringify(payload));
      } catch {
        // ignore closed channel mid-write
      }
    } else if (this.useRelayFallback) {
      this.sendSignal({ type: "relay-json", payload });
    }
  }

  private async sendBinary(buffer: ArrayBuffer): Promise<boolean> {
    if (this.dc && this.dc.readyState === "open") {
      while (this.dc && this.dc.readyState === "open" && this.dc.bufferedAmount > BUFFER_HIGH_WATER) {
        await new Promise<void>((resolve) => {
          const dc = this.dc;
          if (!dc || dc.readyState !== "open" || dc.bufferedAmount <= BUFFER_HIGH_WATER) {
            resolve();
            return;
          }
          let done = false;
          let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = () => {
            if (done) return;
            done = true;
            dc.removeEventListener("bufferedamountlow", finish);
            if (fallbackTimer) clearTimeout(fallbackTimer);
            resolve();
          };
          dc.addEventListener("bufferedamountlow", finish);
          fallbackTimer = setTimeout(finish, 20);
        });
      }
      if (this.dc && this.dc.readyState === "open") {
        try {
          this.dc.send(buffer);
          this.lastDcTxProgressAt = Date.now();
          return true;
        } catch {
          await new Promise((r) => setTimeout(r, 20));
          if (this.dc && this.dc.readyState === "open") {
            try {
              this.dc.send(buffer);
              this.lastDcTxProgressAt = Date.now();
              return true;
            } catch {
              return false;
            }
          }
        }
      }
      return false;
    } else if (this.useRelayFallback) {
      if (this.signalingMode === "http") {
        const res = await this.sendHttpSignalPost(
          {
            action: "relay-bin",
            room: this.state.roomCode,
            peerId: this.httpPeerId,
            payload: arrayBufferToBase64(buffer),
          },
          4
        );
        return res.ok && res.delivered;
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (this.ws.bufferedAmount > BUFFER_HIGH_WATER) {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          try {
            this.ws.send(buffer);
            return true;
          } catch {
            return false;
          }
        }
      }
    }
    return false;
  }

  private requestPendingResumes(): void {
    for (const buf of this.incomingBuffers.values()) {
      if (buf.contiguousBytes < buf.size) {
        this.sendControl({
          type: "file-resume-req",
          id: buf.itemId,
          offset: buf.contiguousBytes,
          nextSeq: buf.nextExpectedSeq,
        });
      }
    }
  }

  // ---------------- OFFLINE ENCRYPTED INBOX ("PC IS AWAY") ----------------

  private async queueOfflineText(item: ClipboardItem, bond: TrustedDevice): Promise<void> {
    try {
      const encryptedMeta = await encryptJson(
        { text: item.text, createdAt: item.createdAt },
        bond.pairSecret
      );
      const res = await fetch("/api/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dropId: item.id,
          pairId: bond.pairId,
          roomCode: bond.roomCode,
          senderDeviceId: this.state.localDevice.id,
          senderName: this.state.localDevice.name,
          createdAt: item.createdAt,
          kind: "text",
          size: item.text.length,
          encryptedMeta,
        }),
      });
      if (res.ok && this.isLivePeerReady()) {
        this.sendControl({ type: "sync-inbox", pairId: bond.pairId });
      }
    } catch {
      // ignore transient network error
    }
  }

  private sendRelayNotice(payload: Record<string, unknown>): void {
    if (this.dc && this.dc.readyState === "open") {
      this.sendControl(payload);
    } else if (this.state.roomCode) {
      this.sendSignal({ type: "relay-json", payload });
    }
  }

  private async uploadEncryptedOfflineFile(job: OutgoingJob, bond: TrustedDevice): Promise<void> {
    const { file, itemId } = job;
    const startedAt = performance.now();
    const controller = new AbortController();
    this.abortControllers.set(itemId, controller);
    this.updateFileItem(itemId, { status: "transferring", progress: 2, deliveryMode: "queued" });

    try {
      const previewMeta = await encryptJson(
        {
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
        },
        bond.pairSecret
      );
      if (this.state.roomCode) {
        this.sendRelayNotice({
          type: "cloud-transfer-start",
          id: itemId,
          size: file.size,
          createdAt: Date.now(),
          encryptedMeta: previewMeta,
        });
      }

      const { encryptedBlob, crc } = await encryptBlobChunked(file, bond.pairSecret, {
        shouldCancel: () => job.cancelled || controller.signal.aborted || this.destroyed,
        onProgress: (frac) => {
          const pct = Math.min(15, Math.max(2, Math.round(2 + frac * 13)));
          this.updateFileItem(itemId, {
            status: "transferring",
            progress: pct,
            deliveryMode: "queued",
          });
        },
      });

      if (job.cancelled || controller.signal.aborted) {
        throw new DOMException("Upload cancelled", "AbortError");
      }

      const encryptedMeta = await encryptJson(
        {
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          crc,
        },
        bond.pairSecret
      );

      let lastUploadUiTick = 0;
      let lastRelayTick = 0;
      let uploadedBlobUrl = "";
      try {
        const result = await uploadToVercelBlob(
          `mailbox/${bond.pairId}/${itemId}.enc`,
          encryptedBlob,
          {
            access: "public",
            handleUploadUrl: "/api/inbox/upload",
            contentType: "application/octet-stream",
            multipart: encryptedBlob.size > 5 * 1024 * 1024,
            abortSignal: controller.signal,
            onUploadProgress: ({ percentage }) => {
              const now = performance.now();
              if (now - lastUploadUiTick < 90 && percentage < 100) return;
              lastUploadUiTick = now;
              const mapped = Math.min(96, Math.max(16, Math.round(16 + percentage * 0.8)));
              const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
              const bytesSent = Math.round((percentage / 100) * file.size);
              const speedBps = bytesSent / elapsedSec;
              const remaining = Math.max(0, file.size - bytesSent);
              this.updateFileItem(itemId, {
                status: "transferring",
                progress: mapped,
                bytesTransferred: bytesSent,
                speedBps,
                etaSeconds: speedBps > 0 ? remaining / speedBps : null,
                deliveryMode: "queued",
              });

              if (this.state.roomCode && now - lastRelayTick >= 1400 && percentage < 100) {
                lastRelayTick = now;
                this.sendRelayNotice({
                  type: "cloud-transfer-progress",
                  id: itemId,
                  progress: Math.min(50, Math.max(5, Math.round(5 + percentage * 0.45))),
                  bytesTransferred: bytesSent,
                  speedBps,
                });
              }
            },
          }
        );
        uploadedBlobUrl = result.url;
      } catch (uploadErr) {
        if (
          job.cancelled ||
          controller.signal.aborted ||
          (uploadErr instanceof DOMException && uploadErr.name === "AbortError")
        ) {
          throw new DOMException("Upload cancelled", "AbortError");
        }
        const canUseLocalServerFallback =
          (typeof window !== "undefined" && isPrivateOrLocalHost(window.location.hostname)) ||
          encryptedBlob.size <= 4 * 1024 * 1024;
        if (!canUseLocalServerFallback) {
          throw uploadErr;
        }
        const putRes = await fetch(
          `/api/inbox/upload?pairId=${encodeURIComponent(bond.pairId)}&dropId=${encodeURIComponent(itemId)}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: encryptedBlob,
            signal: controller.signal,
          }
        );
        if (!putRes.ok) throw new Error("Offline upload failed");
        const putData = (await putRes.json()) as { url: string };
        uploadedBlobUrl = putData.url;
      }

      if (job.cancelled || controller.signal.aborted) {
        throw new DOMException("Upload cancelled", "AbortError");
      }

      const regRes = await fetch("/api/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          dropId: itemId,
          pairId: bond.pairId,
          roomCode: bond.roomCode,
          senderDeviceId: this.state.localDevice.id,
          senderName: this.state.localDevice.name,
          createdAt: Date.now(),
          kind: "file",
          size: file.size,
          encryptedMeta,
          blobUrl: uploadedBlobUrl,
        }),
      });
      if (!regRes.ok) throw new Error("Inbox registration failed");
      if (this.isLivePeerReady()) {
        this.sendControl({ type: "sync-inbox", pairId: bond.pairId });
      } else if (this.state.roomCode) {
        this.sendRelayNotice({ type: "sync-inbox", pairId: bond.pairId });
      }

      const elapsedSec = Math.max(0.02, (performance.now() - startedAt) / 1000);
      const finalSpeed = file.size > 0 ? Math.round(file.size / elapsedSec) : 0;

      this.updateFileItem(itemId, {
        status: "completed",
        progress: 100,
        bytesTransferred: file.size,
        speedBps: finalSpeed,
        etaSeconds: null,
        verified: true,
        deliveryMode: "queued",
      });
      soundEngine.playTransferComplete();
    } catch (err) {
      if (
        job.cancelled ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        this.sendRelayNotice({ type: "cloud-transfer-cancel", id: itemId });
        this.updateFileItem(itemId, {
          status: "cancelled",
          speedBps: 0,
          etaSeconds: null,
        });
      } else {
        this.sendRelayNotice({ type: "cloud-transfer-failed", id: itemId });
        const rawDetail =
          err instanceof Error && err.message ? err.message : "Could not upload to encrypted queue";
        const detail = /suspended|inactive|quota|403|503/i.test(rawDetail)
          ? "Offline cloud storage is paused (monthly limit reached). Keep both devices open on the same Wi-Fi for Direct LAN."
          : rawDetail;
        this.updateFileItem(itemId, {
          status: "failed",
          speedBps: 0,
          etaSeconds: null,
          error: detail,
        });
      }
    } finally {
      this.abortControllers.delete(itemId);
    }
  }

  public async syncOfflineInbox(): Promise<void> {
    const bond = this.activeBond;
    if (!bond || this.isSyncingInbox || this.destroyed) return;

    this.isSyncingInbox = true;
    try {
      const res = await fetch(
        `/api/inbox?pairId=${encodeURIComponent(bond.pairId)}&excludeDeviceId=${encodeURIComponent(this.state.localDevice.id)}`,
        { cache: "no-store" }
      );
      if (!res.ok) return;
      const data = (await res.json()) as { drops?: EncryptedInboxDrop[] };
      const drops = Array.isArray(data.drops) ? data.drops : [];

      for (const drop of drops) {
        if (this.destroyed) break;
        if (this.processedDropIds.has(drop.dropId)) continue;
        this.processedDropIds.add(drop.dropId);

        try {
          if (drop.kind === "text") {
            const meta = await decryptJson<{ text?: string; createdAt?: number }>(
              drop.encryptedMeta,
              bond.pairSecret
            );
            const text = String(meta.text || "");
            if (text) {
              const clipItem: ClipboardItem = {
                kind: "text",
                id: drop.dropId,
                text,
                isUrl: isProbablyUrl(text),
                direction: "incoming",
                createdAt: Number(meta.createdAt || drop.createdAt || Date.now()),
                deliveryMode: "inbox",
              };
              if (!this.state.items.some((i) => i.id === drop.dropId)) {
                this.emit({ items: [clipItem, ...this.state.items] });
                soundEngine.playTransferComplete();
              }
            }
          } else if (drop.kind === "file" && drop.blobUrl) {
            const meta = await decryptJson<{
              name: string;
              mimeType: string;
              size: number;
              crc?: number;
            }>(drop.encryptedMeta, bond.pairSecret);

            const dlStartedAt = performance.now();
            const expectedSize = Number(meta.size || drop.size || 0);
            const hasExistingItem = this.state.items.some((i) => i.id === drop.dropId);
            if (!hasExistingItem) {
              const pendingItem: FileTransferItem = {
                kind: "file",
                id: drop.dropId,
                name: meta.name || "Untitled",
                size: expectedSize,
                mimeType: meta.mimeType || "application/octet-stream",
                direction: "incoming",
                status: "transferring",
                progress: 0,
                bytesTransferred: 0,
                speedBps: 0,
                etaSeconds: null,
                createdAt: drop.createdAt || Date.now(),
                previewType: getPreviewType(meta.mimeType || "", meta.name || ""),
                deliveryMode: "inbox",
              };
              this.emit({ items: [pendingItem, ...this.state.items] });
            }

            const binRes = await fetch(drop.blobUrl, { cache: "no-store" });
            if (!binRes.ok) {
              this.processedDropIds.delete(drop.dropId);
              continue;
            }

            const dlController = new AbortController();
            this.abortControllers.set(drop.dropId, dlController);
            let cipherBlob: Blob;
            const totalEncryptedBytes = Number(binRes.headers.get("content-length") || 0) || expectedSize + 64;
            const reader = binRes.body?.getReader();
            try {
              if (reader) {
                cipherBlob = new Blob([], { type: "application/octet-stream" });
                let batchParts: BlobPart[] = [];
                let receivedBytes = 0;
                let lastUiTick = 0;
                while (true) {
                  if (dlController.signal.aborted || this.destroyed) {
                    await reader.cancel().catch(() => {});
                    throw new DOMException("Download cancelled", "AbortError");
                  }
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (value && value.byteLength > 0) {
                    const partCopy = value.slice();
                    batchParts.push(partCopy.buffer as ArrayBuffer);
                    receivedBytes += value.byteLength;
                    if (batchParts.length >= 64) {
                      cipherBlob = new Blob([cipherBlob, ...batchParts], { type: "application/octet-stream" });
                      batchParts = [];
                    }
                    const now = performance.now();
                    if (now - lastUiTick >= 90) {
                      lastUiTick = now;
                      const elapsedSec = Math.max(0.02, (now - dlStartedAt) / 1000);
                      const speedBps = receivedBytes / elapsedSec;
                      const pct =
                        totalEncryptedBytes > 0
                          ? Math.min(92, Math.max(50, Math.round(50 + (receivedBytes / totalEncryptedBytes) * 42)))
                          : 70;
                      const rem = Math.max(0, totalEncryptedBytes - receivedBytes);
                      this.updateFileItem(drop.dropId, {
                        status: "transferring",
                        progress: pct,
                        bytesTransferred: Math.min(expectedSize || receivedBytes, receivedBytes),
                        speedBps,
                        etaSeconds: speedBps > 0 ? rem / speedBps : null,
                        deliveryMode: "inbox",
                      });
                    }
                  }
                }
                if (batchParts.length > 0) {
                  cipherBlob = new Blob([cipherBlob, ...batchParts], { type: "application/octet-stream" });
                }
              } else {
                cipherBlob = await binRes.blob();
              }

              const decrypted = await decryptBlobChunked(
                cipherBlob,
                bond.pairSecret,
                meta.mimeType || "application/octet-stream",
                {
                  shouldCancel: () => dlController.signal.aborted || this.destroyed,
                  onProgress: (frac) => {
                    const pct = Math.min(99, Math.max(92, Math.round(92 + frac * 7)));
                    this.updateFileItem(drop.dropId, {
                      status: "transferring",
                      progress: pct,
                      deliveryMode: "inbox",
                    });
                  },
                }
              );

              const verified = typeof meta.crc === "number" ? decrypted.crc === meta.crc : true;
              const finalSize = meta.size || decrypted.size;
              const elapsedSec = Math.max(0.02, (performance.now() - dlStartedAt) / 1000);
              const finalSpeedBps = finalSize > 0 ? Math.round(finalSize / elapsedSec) : 0;
              const blobUrl = URL.createObjectURL(decrypted.blob);

              this.updateFileItem(drop.dropId, {
                status: "completed",
                progress: 100,
                bytesTransferred: finalSize,
                speedBps: finalSpeedBps,
                etaSeconds: null,
                blob: decrypted.blob,
                blobUrl,
                verified,
                deliveryMode: "inbox",
              });
              const completed = this.state.items.find(
                (i): i is FileTransferItem => i.kind === "file" && i.id === drop.dropId
              );
              if (completed && this.incomingCompleteCallback) {
                this.incomingCompleteCallback(completed);
              }
              soundEngine.playTransferComplete();
            } finally {
              this.abortControllers.delete(drop.dropId);
            }
          }

          await fetch("/api/inbox", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              pairId: bond.pairId,
              dropId: drop.dropId,
              metaUrl: drop.metaUrl,
              blobUrl: drop.blobUrl,
            }),
          }).catch(() => {});
        } catch {
          // Leave in inbox if decryption/fetch transiently failed
        }
      }
    } finally {
      this.isSyncingInbox = false;
    }
  }

  private handleControlMessage(msg: Record<string, unknown>): void {
    switch (msg.type) {
      case "dc-ping": {
        this.sendControl({ type: "dc-pong", ts: msg.ts });
        break;
      }

      case "dc-pong":
      case "file-ack": {
        // lastDcRxAt already updated in dc.onmessage
        break;
      }

      case "sync-inbox": {
        if (this.activeBond) {
          void this.syncOfflineInbox();
        }
        break;
      }

      case "cloud-transfer-start": {
        const id = String(msg.id || "");
        const encryptedMeta = String(msg.encryptedMeta || "");
        const fallbackSize = Number(msg.size || 0);
        const createdAt = Number(msg.createdAt || Date.now());
        const secret = this.activeBond?.pairSecret;
        if (!id || !encryptedMeta || !secret) break;

        void decryptJson<{ name?: string; mimeType?: string; size?: number }>(encryptedMeta, secret)
          .then((meta) => {
            if (this.destroyed || this.state.items.some((i) => i.id === id)) return;
            const name = String(meta.name || "Untitled");
            const mimeType = String(meta.mimeType || "application/octet-stream");
            const size = Number(meta.size || fallbackSize || 0);
            const item: FileTransferItem = {
              kind: "file",
              id,
              name,
              size,
              mimeType,
              direction: "incoming",
              status: "transferring",
              progress: 2,
              bytesTransferred: 0,
              speedBps: 0,
              etaSeconds: null,
              createdAt,
              previewType: getPreviewType(mimeType, name),
              deliveryMode: "inbox",
            };
            this.emit({ items: [item, ...this.state.items] });
            this.acquireWakeLock();
          })
          .catch(() => {});
        break;
      }

      case "cloud-transfer-progress": {
        const id = String(msg.id || "");
        if (!id) break;
        const existing = this.state.items.find((i): i is FileTransferItem => i.kind === "file" && i.id === id);
        if (!existing || existing.status !== "transferring") break;
        const progress = Math.min(50, Math.max(existing.progress, Number(msg.progress || 0)));
        const bytesTransferred = Number(msg.bytesTransferred || existing.bytesTransferred || 0);
        const speedBps = Number(msg.speedBps || existing.speedBps || 0);
        const remaining = Math.max(0, existing.size - bytesTransferred);
        this.updateFileItem(id, {
          status: "transferring",
          progress,
          bytesTransferred,
          speedBps,
          etaSeconds: speedBps > 0 ? remaining / speedBps : null,
          deliveryMode: "inbox",
        });
        break;
      }

      case "cloud-transfer-cancel": {
        const id = String(msg.id || "");
        if (!id) break;
        const controller = this.abortControllers.get(id);
        if (controller) {
          controller.abort();
          this.abortControllers.delete(id);
        }
        this.updateFileItem(id, { status: "cancelled", speedBps: 0, etaSeconds: null });
        this.maybeReleaseWakeLock();
        break;
      }

      case "cloud-transfer-failed": {
        const id = String(msg.id || "");
        if (!id) break;
        this.updateFileItem(id, {
          status: "failed",
          speedBps: 0,
          etaSeconds: null,
          error: "Sender upload interrupted",
        });
        this.maybeReleaseWakeLock();
        break;
      }

      case "bridge-hello": {
        const device = msg.device as DeviceInfo | undefined;
        const pairSync = msg.pairSync as { roomCode?: string; pairSecret?: string } | undefined;
        const peerInfo = device || this.state.remotePeer;
        if (device) {
          this.emit({ remotePeer: device });
        }

        const adoptSecret =
          pairSync?.pairSecret && !this.canonicalSecretOwner && !this.pendingPairSecret
            ? pairSync.pairSecret
            : undefined;

        if (peerInfo && this.state.roomCode) {
          const bond = this.applyBondRecord(peerInfo, this.state.roomCode, adoptSecret);
          if (bond) {
            void this.syncOfflineInbox();
          }
        }
        break;
      }

      case "clipboard-text": {
        const id = String(msg.id || makeId("clip"));
        const text = String(msg.text || "");
        if (!text) return;
        const item: ClipboardItem = {
          kind: "text",
          id,
          text,
          isUrl: isProbablyUrl(text),
          direction: "incoming",
          createdAt: Number(msg.createdAt || Date.now()),
          deliveryMode: "live",
        };
        this.emit({ items: [item, ...this.state.items] });
        soundEngine.playTransferComplete();
        break;
      }

      case "file-meta": {
        const id = String(msg.id || "");
        const name = String(msg.name || "Untitled");
        const size = Number(msg.size || 0);
        const mimeType = String(msg.mimeType || "application/octet-stream");
        if (!id) return;

        if (!this.incomingBuffers.has(id)) {
          const skipJsCrc = Boolean(msg.skipCrc);
          this.incomingBuffers.set(id, {
            itemId: id,
            name,
            size,
            mimeType,
            chunksBySeq: new Map(),
            flushedBlob: new Blob([], { type: mimeType }),
            pendingFlushParts: [],
            pendingFlushBytes: 0,
            bytesReceived: 0,
            contiguousBytes: 0,
            startedAt: performance.now(),
            lastUiTick: 0,
            lastAckTick: 0,
            nextExpectedSeq: 0,
            runningCrc: 0,
            headCrc: null,
            tailCrc: null,
            skipJsCrc,
          });

          const newItem: FileTransferItem = {
            kind: "file",
            id,
            name,
            size,
            mimeType,
            direction: "incoming",
            status: size === 0 ? "completed" : "transferring",
            progress: size === 0 ? 100 : 0,
            bytesTransferred: 0,
            speedBps: 0,
            etaSeconds: null,
            createdAt: Date.now(),
            previewType: getPreviewType(mimeType, name),
            deliveryMode: "live",
          };
          this.emit({ items: [newItem, ...this.state.items] });
          this.acquireWakeLock();
        }
        break;
      }

      case "file-complete": {
        const id = String(msg.id || "");
        const expectedCrc = typeof msg.crc === "number" ? msg.crc : undefined;
        const totalChunks = typeof msg.totalChunks === "number" ? msg.totalChunks : undefined;
        const headCrc = typeof msg.headCrc === "number" ? msg.headCrc : undefined;
        const tailCrc = typeof msg.tailCrc === "number" ? msg.tailCrc : undefined;
        const buf = this.incomingBuffers.get(id);
        if (!buf) return;

        if (buf.pendingComplete?.timer) {
          clearTimeout(buf.pendingComplete.timer);
        }
        buf.pendingComplete = {
          expectedCrc,
          totalChunks,
          headCrc,
          tailCrc,
          retries: 0,
          timer: null,
        };
        this.finalizeIncomingFile(id);
        break;
      }

      case "file-cancel": {
        const id = String(msg.id || "");
        this.clearIncomingBuffer(id);
        this.updateFileItem(id, {
          status: "cancelled",
          speedBps: 0,
          etaSeconds: null,
        });
        this.maybeReleaseWakeLock();
        break;
      }

      case "file-resume-req": {
        const id = String(msg.id || "");
        const offset = Number(msg.offset || 0);
        const rawNextSeq = msg.nextSeq;
        const nextSeq =
          typeof rawNextSeq === "number" && Number.isFinite(rawNextSeq) ? rawNextSeq : null;
        const targetJob =
          this.activeOutgoingJob && this.activeOutgoingJob.itemId === id
            ? this.activeOutgoingJob
            : this.outgoingQueue.find((j) => j.itemId === id);
        if (targetJob && offset >= 0 && offset <= targetJob.file.size) {
          if (nextSeq !== null && nextSeq >= 0) {
            targetJob.resumeRequested = { offset, nextSeq };
          } else if (targetJob !== this.activeOutgoingJob) {
            targetJob.offset = offset;
          }
        }
        break;
      }
    }
  }

  private finalizeIncomingFile(id: string): void {
    const buf = this.incomingBuffers.get(id);
    if (!buf || !buf.pendingComplete) return;

    const meta = buf.pendingComplete;
    const allChunksContiguous =
      buf.contiguousBytes === buf.size &&
      buf.chunksBySeq.size === 0 &&
      (meta.totalChunks === undefined || buf.nextExpectedSeq === meta.totalChunks);

    if (!allChunksContiguous) {
      if (meta.retries < 10) {
        if (meta.retries === 0 || meta.retries === 3 || meta.retries === 6) {
          this.sendControl({
            type: "file-resume-req",
            id: buf.itemId,
            offset: buf.contiguousBytes,
            nextSeq: buf.nextExpectedSeq,
          });
        }
        meta.retries += 1;
        if (meta.timer) clearTimeout(meta.timer);
        meta.timer = setTimeout(() => {
          if (!this.destroyed) {
            this.finalizeIncomingFile(id);
          }
        }, 300);
        return;
      }

      this.clearIncomingBuffer(id);
      this.updateFileItem(id, {
        status: "failed",
        bytesTransferred: buf.contiguousBytes,
        speedBps: 0,
        etaSeconds: null,
        blob: undefined,
        blobUrl: undefined,
        verified: false,
        error: `Transfer incomplete (${formatBytes(buf.contiguousBytes)} of ${formatBytes(buf.size)} received). Send again to avoid a corrupted file.`,
      });
      this.maybeReleaseWakeLock();
      return;
    }

    if (meta.timer) {
      clearTimeout(meta.timer);
      meta.timer = null;
    }

    const blob = new Blob([buf.flushedBlob, ...buf.pendingFlushParts], { type: buf.mimeType });
    buf.pendingFlushParts = [];
    buf.pendingFlushBytes = 0;
    this.incomingBuffers.delete(id);

    const sizeOk = blob.size === buf.size;
    const crcOk =
      buf.skipJsCrc || meta.expectedCrc === undefined ? true : buf.runningCrc === meta.expectedCrc;
    const headOk = meta.headCrc === undefined ? true : buf.headCrc === meta.headCrc;
    const tailOk = meta.tailCrc === undefined ? true : buf.tailCrc === meta.tailCrc;
    const verified = sizeOk && crcOk && headOk && tailOk;

    if (!verified) {
      this.updateFileItem(id, {
        status: "failed",
        bytesTransferred: buf.contiguousBytes,
        speedBps: 0,
        etaSeconds: null,
        blob: undefined,
        blobUrl: undefined,
        verified: false,
        error: "File integrity check failed. Please send the file again.",
      });
      this.maybeReleaseWakeLock();
      return;
    }

    const blobUrl = URL.createObjectURL(blob);
    const elapsedSec = Math.max(0.015, (performance.now() - buf.startedAt) / 1000);
    const finalSpeedBps = buf.size > 0 ? Math.round(buf.size / elapsedSec) : 0;

    this.updateFileItem(id, {
      status: "completed",
      progress: 100,
      bytesTransferred: buf.size,
      speedBps: finalSpeedBps,
      etaSeconds: null,
      blob,
      blobUrl,
      verified: true,
      deliveryMode: "live",
    });
    const completed = this.state.items.find(
      (i): i is FileTransferItem => i.kind === "file" && i.id === id
    );
    if (completed && this.incomingCompleteCallback) {
      this.incomingCompleteCallback(completed);
    }
    soundEngine.playTransferComplete();
    this.maybeReleaseWakeLock();
  }

  private handleBinaryFrame(buffer: ArrayBuffer): void {
    const decoded = decodeBinaryChunk(buffer);
    if (!decoded) return;
    const { meta, payloadBuffer } = decoded;
    const buf = this.incomingBuffers.get(meta.id);
    if (!buf) return;

    if (buf.chunksBySeq.has(meta.seq) || meta.seq < buf.nextExpectedSeq) return;

    buf.chunksBySeq.set(meta.seq, payloadBuffer);
    buf.bytesReceived += payloadBuffer.byteLength;

    // Flush contiguous chunks strictly in order so Blob RAM stays bounded every 16MB
    while (buf.chunksBySeq.has(buf.nextExpectedSeq)) {
      const orderedBuf = buf.chunksBySeq.get(buf.nextExpectedSeq)!;
      buf.chunksBySeq.delete(buf.nextExpectedSeq);
      const orderedView = new Uint8Array(orderedBuf);
      if (!buf.skipJsCrc) {
        buf.runningCrc = updateCrc32(buf.runningCrc, orderedView);
      }
      if (buf.nextExpectedSeq === 0) {
        buf.headCrc = updateCrc32(0, orderedView);
      }
      if (buf.contiguousBytes + orderedBuf.byteLength >= buf.size) {
        buf.tailCrc = updateCrc32(0, orderedView);
      }
      buf.pendingFlushParts.push(orderedBuf);
      buf.pendingFlushBytes += orderedBuf.byteLength;
      buf.contiguousBytes += orderedBuf.byteLength;
      buf.nextExpectedSeq += 1;

      if (buf.pendingFlushBytes >= INCOMING_BLOB_FLUSH_BYTES) {
        buf.flushedBlob = new Blob([buf.flushedBlob, ...buf.pendingFlushParts], {
          type: buf.mimeType,
        });
        buf.pendingFlushParts = [];
        buf.pendingFlushBytes = 0;
      }
    }

    if (
      buf.pendingComplete &&
      buf.contiguousBytes >= buf.size &&
      buf.chunksBySeq.size === 0 &&
      (buf.pendingComplete.totalChunks === undefined ||
        buf.nextExpectedSeq >= buf.pendingComplete.totalChunks)
    ) {
      this.finalizeIncomingFile(buf.itemId);
      return;
    }

    const now = performance.now();
    if (
      this.dc &&
      this.dc.readyState === "open" &&
      now - buf.lastAckTick >= 1500 &&
      buf.bytesReceived < buf.size
    ) {
      buf.lastAckTick = now;
      this.sendControl({ type: "file-ack", id: buf.itemId, received: buf.contiguousBytes });
    }

    if (now - buf.lastUiTick >= 90 || buf.bytesReceived >= buf.size) {
      buf.lastUiTick = now;
      const elapsedSec = Math.max(0.02, (now - buf.startedAt) / 1000);
      const speedBps = buf.contiguousBytes / elapsedSec;
      const remaining = Math.max(0, buf.size - buf.contiguousBytes);
      const etaSeconds = speedBps > 0 ? remaining / speedBps : null;
      const progress = buf.size > 0 ? Math.min(99, Math.round((buf.contiguousBytes / buf.size) * 100)) : 100;

      this.updateFileItem(buf.itemId, {
        status: "transferring",
        bytesTransferred: buf.contiguousBytes,
        progress,
        speedBps,
        etaSeconds,
      });
    }
  }

  private async drainOutgoingQueue(): Promise<void> {
    if (this.isSendingLoopActive) return;
    if (!this.isTransportReady()) return;

    // Hold file queue briefly while an active <4s WebRTC handshake is completing so it goes Direct LAN
    if (!this.isLivePeerReady() && this.isActivelyHandshaking()) {
      return;
    }

    this.isSendingLoopActive = true;
    await this.acquireWakeLock();

    try {
      while (this.outgoingQueue.length > 0 && this.isTransportReady()) {
        if (!this.isLivePeerReady() && this.isActivelyHandshaking()) {
          break;
        }
        const job = this.outgoingQueue.shift();
        if (!job || job.cancelled) continue;
        this.activeOutgoingJob = job;

        if (this.isLivePeerReady()) {
          await this.streamSingleFile(job);
        } else if (this.activeBond && this.state.transportMode === "standby-inbox") {
          // If phone looks offline in standby but file > 2 MB over HTTP signaling, check once if PC is actually online
          if (
            this.signalingMode === "http" &&
            this.state.roomCode &&
            job.file.size > 2 * 1024 * 1024 &&
            Date.now() - this.lastStandbyLiveProbeAt > 8000
          ) {
            this.lastStandbyLiveProbeAt = Date.now();
            try {
              const probeRes = await fetch("/api/signal", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "reannounce-peer",
                  room: this.state.roomCode,
                  peerId: this.httpPeerId,
                  device: this.state.localDevice,
                  silent: false,
                }),
              });
              if (probeRes.ok) {
                const probeData = (await probeRes.json()) as {
                  peerOnline?: boolean;
                  messages?: Record<string, unknown>[];
                };
                if (Array.isArray(probeData.messages)) {
                  for (const msg of probeData.messages) {
                    await this.handleSignalingMessage(msg);
                  }
                }
                if (probeData.peerOnline && !this.isLivePeerReady()) {
                  this.bootProbePending = true;
                  if (this.bootProbeTimer) clearTimeout(this.bootProbeTimer);
                  this.bootProbeTimer = setTimeout(() => {
                    this.bootProbePending = false;
                    this.bootProbeTimer = null;
                    this.drainOutgoingQueue();
                  }, 5000);
                  this.outgoingQueue.unshift(job);
                  break;
                }
              }
            } catch {
              // proceed to offline encrypted queue below
            }
          }
          await this.uploadEncryptedOfflineFile(job, this.activeBond);
        } else {
          this.outgoingQueue.unshift(job);
          break;
        }
        this.activeOutgoingJob = null;
      }
    } finally {
      this.isSendingLoopActive = false;
      this.maybeReleaseWakeLock();
    }
  }

  private async streamSingleFile(job: OutgoingJob): Promise<void> {
    const { file, itemId } = job;
    this.updateFileItem(itemId, { status: "transferring", deliveryMode: "live" });

    const itemIdBytes = TEXT_ENCODER.encode(itemId);
    if (job.skipJsCrc === undefined) {
      const hasOpenWebRtc = Boolean(this.dc && this.dc.readyState === "open");
      job.skipJsCrc = hasOpenWebRtc && file.size > LARGE_FILE_WEBRTC_CRC_SKIP_BYTES;
    }
    const skipJsCrc = job.skipJsCrc;

    this.sendControl({
      type: "file-meta",
      id: itemId,
      name: file.name,
      size: file.size,
      mimeType: file.type || "application/octet-stream",
      skipCrc: skipJsCrc,
    });

    if (!(this.dc && this.dc.readyState === "open") && this.useRelayFallback && this.signalingMode === "http") {
      // Ensure file-meta lands on the signaling server before pipelined relay-bin chunks
      await this.httpSendChain;
    }

    const startedAt = performance.now();
    let lastUiTick = 0;
    const relayInFlight = new Set<Promise<void>>();
    let relayBackpressure = false;
    let relayFatalFailure = false;

    let pendingWindowPromise: Promise<ArrayBuffer> | null =
      job.offset < file.size
        ? file.slice(job.offset, Math.min(job.offset + READ_WINDOW_SIZE, file.size)).arrayBuffer()
        : null;

    while (job.offset < file.size || Boolean(job.resumeRequested)) {
      if (job.resumeRequested) {
        if (relayInFlight.size > 0) await Promise.allSettled(relayInFlight);
        const req = job.resumeRequested;
        job.resumeRequested = undefined;
        job.offset = req.offset;
        job.seq = req.nextSeq;
        if (req.offset > 0) {
          job.skipJsCrc = true;
        }
        pendingWindowPromise =
          job.offset < file.size
            ? file.slice(job.offset, Math.min(job.offset + READ_WINDOW_SIZE, file.size)).arrayBuffer()
            : null;
        continue;
      }

      if (job.cancelled) {
        if (relayInFlight.size > 0) await Promise.allSettled(relayInFlight);
        this.updateFileItem(itemId, { status: "cancelled", speedBps: 0, etaSeconds: null });
        return;
      }

      if (relayFatalFailure) {
        if (relayInFlight.size > 0) await Promise.allSettled(relayInFlight);
        this.updateFileItem(itemId, {
          status: "failed",
          verified: false,
          speedBps: 0,
          etaSeconds: null,
          error: "Relay connection lost mid-transfer. Keep both devices open and try again.",
        });
        return;
      }

      if (!this.isLivePeerReady()) {
        if (relayInFlight.size > 0) await Promise.allSettled(relayInFlight);
        if (this.activeBond && job.offset === 0 && this.state.transportMode === "standby-inbox") {
          await this.uploadEncryptedOfflineFile(job, this.activeBond);
          return;
        }
        this.outgoingQueue.unshift(job);
        return;
      }

      const currentEnd = Math.min(job.offset + READ_WINDOW_SIZE, file.size);
      const windowBuf = pendingWindowPromise
        ? await pendingWindowPromise
        : await file.slice(job.offset, currentEnd).arrayBuffer();

      // Double-buffer: immediately start reading the next 4MB window while streaming this one
      const nextOffset = job.offset + windowBuf.byteLength;
      pendingWindowPromise =
        nextOffset < file.size
          ? file.slice(nextOffset, Math.min(nextOffset + READ_WINDOW_SIZE, file.size)).arrayBuffer()
          : null;

      const windowBytes = new Uint8Array(windowBuf);
      const chunkSize = this.getOptimalChunkSize();

      let localPos = 0;
      while (localPos < windowBytes.byteLength) {
        if (job.resumeRequested) {
          break;
        }
        if (job.cancelled) {
          if (relayInFlight.size > 0) await Promise.allSettled(relayInFlight);
          this.updateFileItem(itemId, { status: "cancelled", speedBps: 0, etaSeconds: null });
          return;
        }
        if (relayFatalFailure) {
          break;
        }
        if (!this.isLivePeerReady()) {
          if (relayInFlight.size > 0) await Promise.allSettled(relayInFlight);
          this.outgoingQueue.unshift(job);
          return;
        }

        const sliceLen = Math.min(chunkSize, windowBytes.byteLength - localPos);
        const bytes = windowBytes.subarray(localPos, localPos + sliceLen);
        if (job.seq === 0) {
          job.headCrc = updateCrc32(0, bytes);
        }
        if (job.offset + sliceLen >= file.size) {
          job.tailCrc = updateCrc32(0, bytes);
        }
        if (!job.skipJsCrc) {
          job.crc = updateCrc32(job.crc, bytes);
        }

        const frame = encodeBinaryChunk(itemIdBytes, job.seq, bytes);
        if (this.dc && this.dc.readyState === "open") {
          let sent = false;
          if (this.dc.bufferedAmount <= BUFFER_HIGH_WATER) {
            try {
              this.dc.send(frame);
              this.lastDcTxProgressAt = Date.now();
              sent = true;
            } catch {
              sent = await this.sendBinary(frame);
            }
          } else {
            sent = await this.sendBinary(frame);
          }
          if (!sent) {
            this.outgoingQueue.unshift(job);
            return;
          }
        } else if (this.useRelayFallback && this.signalingMode === "http") {
          if (relayBackpressure) {
            if (relayInFlight.size > 0) await Promise.all(relayInFlight);
            await new Promise((r) => setTimeout(r, 90));
            relayBackpressure = false;
            if (relayFatalFailure) break;
          }
          const maxConcurrentRelay =
            this.remoteSignalStore === "memory" ? 1 : RELAY_MAX_CONCURRENT_POSTS;
          if (relayInFlight.size >= maxConcurrentRelay) {
            await Promise.race(relayInFlight);
            if (relayFatalFailure) break;
          }
          const postPromise = this.sendHttpSignalPost(
            {
              action: "relay-bin",
              room: this.state.roomCode,
              peerId: this.httpPeerId,
              payload: arrayBufferToBase64(frame),
            },
            5
          )
            .then((res) => {
              if (res.backpressure) relayBackpressure = true;
              if (!res.ok || !res.delivered) relayFatalFailure = true;
            })
            .finally(() => {
              relayInFlight.delete(postPromise);
            });
          relayInFlight.add(postPromise);
        } else {
          const sent = await this.sendBinary(frame);
          if (!sent) {
            this.outgoingQueue.unshift(job);
            return;
          }
        }

        job.offset += sliceLen;
        job.seq++;
        localPos += sliceLen;

        const now = performance.now();
        if (now - lastUiTick >= 90 || job.offset >= file.size) {
          lastUiTick = now;
          const elapsedSec = Math.max(0.02, (now - startedAt) / 1000);
          const speedBps = job.offset / elapsedSec;
          const remaining = Math.max(0, file.size - job.offset);
          const etaSeconds = speedBps > 0 ? remaining / speedBps : null;
          const progress = file.size > 0 ? Math.min(99, Math.round((job.offset / file.size) * 100)) : 100;

          this.updateFileItem(itemId, {
            status: "transferring",
            bytesTransferred: job.offset,
            progress,
            speedBps,
            etaSeconds,
          });
        }
      }

      if (relayInFlight.size > 0 && relayFatalFailure) {
        await Promise.allSettled(relayInFlight);
      }
      if (job.offset >= file.size && relayInFlight.size > 0) {
        await Promise.all(relayInFlight);
      }
      if (relayFatalFailure) {
        this.updateFileItem(itemId, {
          status: "failed",
          verified: false,
          speedBps: 0,
          etaSeconds: null,
          error: "Relay connection lost mid-transfer. Keep both devices open and try again.",
        });
        return;
      }
    }

    if (relayInFlight.size > 0) {
      await Promise.all(relayInFlight);
    }

    if (relayFatalFailure) {
      this.updateFileItem(itemId, {
        status: "failed",
        verified: false,
        speedBps: 0,
        etaSeconds: null,
        error: "Relay connection lost mid-transfer. Keep both devices open and try again.",
      });
      return;
    }

    this.sendControl({
      type: "file-complete",
      id: itemId,
      crc: job.skipJsCrc ? undefined : job.crc,
      totalChunks: job.seq,
      headCrc: job.headCrc,
      tailCrc: job.tailCrc,
    });

    const elapsedSec = Math.max(0.015, (performance.now() - startedAt) / 1000);
    const finalSpeedBps = file.size > 0 ? Math.round(file.size / elapsedSec) : 0;

    this.updateFileItem(itemId, {
      status: "completed",
      progress: 100,
      bytesTransferred: file.size,
      speedBps: finalSpeedBps,
      etaSeconds: null,
      verified: true,
      deliveryMode: "live",
    });
    soundEngine.playTransferComplete();
  }

  private updateFileItem(id: string, patch: Partial<FileTransferItem>): void {
    const idx = this.state.items.findIndex((i) => i.kind === "file" && i.id === id);
    if (idx === -1) return;
    const current = this.state.items[idx] as FileTransferItem;
    const updated: FileTransferItem = { ...current, ...patch };
    const nextItems = [...this.state.items];
    nextItems[idx] = updated;
    this.emit({ items: nextItems });
  }

  private async acquireWakeLock(): Promise<void> {
    if (this.wakeLockSentinel) return;
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    try {
      this.wakeLockSentinel = await navigator.wakeLock.request("screen");
      this.emit({ wakeLockActive: true });
      this.wakeLockSentinel.addEventListener("release", () => {
        this.wakeLockSentinel = null;
        this.emit({ wakeLockActive: false });
      });
    } catch {
      // unsupported or background tab
    }
  }

  private maybeReleaseWakeLock(): void {
    if (this.outgoingQueue.length === 0 && !this.activeOutgoingJob && this.incomingBuffers.size === 0) {
      this.releaseWakeLock();
    }
  }

  private releaseWakeLock(): void {
    if (this.wakeLockSentinel) {
      this.wakeLockSentinel.release().catch(() => {});
      this.wakeLockSentinel = null;
      this.emit({ wakeLockActive: false });
    }
  }
}
