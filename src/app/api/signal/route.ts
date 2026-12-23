import { NextRequest, NextResponse } from "next/server";
import {
  formatSignalDisplayCode,
  generateSignalRoomCode,
  getSignalStoreBackend,
  normalizeSignalCode,
  pollPeerQueue,
  pushToOtherPeer,
  registerPeerInRoom,
  removePeerFromRoom,
  type PeerDevicePayload,
} from "@/lib/signalStore";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const preferredRegion = "fra1";

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const code = normalizeSignalCode(searchParams.get("room") || "");
    const peerId = searchParams.get("peerId") || "";

    if (!code || !peerId) {
      return NextResponse.json({
        ok: true,
        mode: "vercel-http-signal",
        store: getSignalStoreBackend(),
        messages: [],
      });
    }

    const result = await pollPeerQueue(code, peerId);
    if (!result.registered) {
      return NextResponse.json({
        ok: true,
        store: getSignalStoreBackend(),
        reannounce: true,
        messages: [],
        peerOnline: false,
      });
    }

    return NextResponse.json({
      ok: true,
      store: getSignalStoreBackend(),
      messages: result.messages,
      hasMore: result.hasMore,
      peerOnline: result.peerOnline,
    });
  } catch (err) {
    console.error("[api/signal GET]", err);
    return NextResponse.json(
      { ok: false, error: "Temporary signaling error. Retrying...", messages: [] },
      { status: 503 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const action = String(body.action || "");

    if (action === "create-room" || action === "reannounce-peer") {
      const device = (body.device as PeerDevicePayload) || {
        id: `d_${Math.random().toString(36).slice(2, 8)}`,
        name: "Laptop",
        kind: "desktop",
        os: "Unknown",
      };
      const peerId = String(body.peerId || `p_${Math.random().toString(36).slice(2, 10)}`);
      const rawCode = action === "reannounce-peer" ? body.room : body.preferredCode;
      const preferred = normalizeSignalCode(String(rawCode || ""));
      let targetCode = preferred.length >= 4 ? preferred : generateSignalRoomCode();
      const silent = Boolean(body.silent);

      let reg = await registerPeerInRoom({
        code: targetCode,
        peerId,
        device,
        allowCreate: true,
        silent,
      });

      if (reg.status === "full" && action === "create-room") {
        targetCode = generateSignalRoomCode();
        reg = await registerPeerInRoom({
          code: targetCode,
          peerId,
          device,
          allowCreate: true,
          silent: false,
        });
      }

      if (reg.status !== "ok") {
        return NextResponse.json({
          type: "error",
          code: "ROOM_FULL",
          message: "Could not register in bridge room.",
        });
      }

      const immediateMessages: Record<string, unknown>[] = [...reg.drainedMessages];
      if (reg.otherPeer && reg.otherPeer.online && !silent) {
        immediateMessages.push({
          type: "peer-joined",
          peerId: reg.otherPeer.peerId,
          device: reg.otherPeer.device,
        });
      }

      return NextResponse.json({
        type: action === "reannounce-peer" ? "reannounced" : "room-created",
        store: getSignalStoreBackend(),
        code: reg.code,
        displayCode: reg.displayCode || formatSignalDisplayCode(reg.code),
        peerId,
        peerOnline: Boolean(reg.otherPeer?.online),
        messages: immediateMessages,
        hasMore: reg.hasMore,
      });
    }

    if (action === "join-room") {
      const code = normalizeSignalCode(String(body.code || ""));
      if (code.length < 4) {
        return NextResponse.json({
          type: "error",
          code: "INVALID_CODE",
          message: "Enter the pairing code shown on your other device.",
        });
      }

      const device = (body.device as PeerDevicePayload) || {
        id: `d_${Math.random().toString(36).slice(2, 8)}`,
        name: "Mobile Device",
        kind: "mobile",
        os: "Unknown",
      };
      const peerId = String(body.peerId || `p_${Math.random().toString(36).slice(2, 10)}`);

      const reg = await registerPeerInRoom({
        code,
        peerId,
        device,
        allowCreate: false,
        silent: false,
      });

      if (reg.status === "not_found") {
        return NextResponse.json({
          type: "error",
          code: "ROOM_NOT_FOUND",
          message: "Bridge code not found. Make sure DropBridge is open on your other device.",
        });
      }

      if (reg.status === "full") {
        return NextResponse.json({
          type: "error",
          code: "ROOM_FULL",
          message: "This bridge already has two connected devices.",
        });
      }

      return NextResponse.json({
        type: "room-joined",
        store: getSignalStoreBackend(),
        code: reg.code,
        displayCode: reg.displayCode,
        peerId,
        peer: reg.otherPeer ? { peerId: reg.otherPeer.peerId, device: reg.otherPeer.device } : null,
        peerOnline: Boolean(reg.otherPeer?.online),
        messages: reg.drainedMessages,
        hasMore: reg.hasMore,
      });
    }

    const code = normalizeSignalCode(String(body.room || ""));
    const peerId = String(body.peerId || "");
    if (!code || !peerId) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }

    if (action === "leave-room" || action === "peer-away") {
      await removePeerFromRoom(code, peerId);
      return NextResponse.json({ ok: true, store: getSignalStoreBackend(), messages: [] });
    }

    if (action === "signal" || action === "relay-json" || action === "relay-bin") {
      const pushed = await pushToOtherPeer(
        code,
        peerId,
        {
          type: action,
          from: peerId,
          payload: body.payload,
        },
        { skipOwnDrain: action === "relay-bin" }
      );

      if (!pushed.registered) {
        return NextResponse.json({
          ok: false,
          store: getSignalStoreBackend(),
          delivered: false,
          reannounce: true,
          messages: [],
          hasMore: false,
        });
      }

      return NextResponse.json({
        ok: true,
        store: getSignalStoreBackend(),
        delivered: pushed.delivered,
        queueLen: pushed.queueLen,
        backpressure: pushed.backpressure,
        peerOnline: pushed.peerOnline,
        messages: pushed.drainedMessages,
        hasMore: pushed.hasMore,
      });
    }

    const polled = await pollPeerQueue(code, peerId);
    return NextResponse.json({
      ok: polled.registered,
      store: getSignalStoreBackend(),
      reannounce: !polled.registered,
      peerOnline: polled.peerOnline,
      messages: polled.messages,
      hasMore: polled.hasMore,
    });
  } catch (err) {
    console.error("[api/signal POST]", err);
    return NextResponse.json(
      { ok: false, error: "Temporary signaling error. Retrying...", messages: [] },
      { status: 503 }
    );
  }
}
