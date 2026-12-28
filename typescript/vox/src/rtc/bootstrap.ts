import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import { presentString } from "../wire/fields.js";

/** A STUN or TURN server the browser should use. */
export interface IceServer {
  readonly urls: readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

/** What a browser needs to join a newly created RTC session. */
export interface RtcBootstrap {
  readonly sessionId: string;
  readonly expiresAt: string;
  readonly attachTtlSeconds: number;
  readonly iceServers: readonly IceServer[];
}

/** Options for {@link createRtcSession}. */
export interface CreateRtcSessionOptions {
  /** True to relay browser data-channel events to the backend's control stream. */
  readonly browserEvents?: boolean;
}

/**
 * Creates an RTC session owned by the caller.
 *
 * @param transport - The Vox channel.
 * @param options - Session options.
 * @returns The session ID, expiry, attach window and ICE servers.
 * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
 */
export async function createRtcSession(
  transport: Transport,
  options: CreateRtcSessionOptions = {},
): Promise<RtcBootstrap> {
  const wire = await transport.unary(methods.createRtcSession, {
    browser_events: options.browserEvents,
  });
  return {
    sessionId: wire.session_id,
    expiresAt: wire.expires_at,
    attachTtlSeconds: wire.attach_ttl_seconds,
    iceServers: wire.ice_servers.map((server) => ({
      urls: server.urls,
      ...(presentString(server.username) === undefined ? {} : { username: server.username }),
      ...(presentString(server.credential) === undefined ? {} : { credential: server.credential }),
    })),
  };
}
