import { WebSocket } from "ws";

export class MockDataChannel {
  readyState: RTCDataChannelState = "connecting";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  send(): void {}
  close(): void {
    this.readyState = "closed";
    this.onclose?.();
  }
}

export class MockPeerConnection {
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  readonly dataChannel = new MockDataChannel();

  createDataChannel(): RTCDataChannel {
    return this.dataChannel as unknown as RTCDataChannel;
  }
  getSenders(): never[] {
    return [];
  }
  getTransceivers(): never[] {
    return [];
  }
  addTrack(): void {}
  removeTrack(): void {}
  restartIce(): void {}
  createOffer(): Promise<RTCSessionDescriptionInit> {
    return Promise.resolve({ type: "offer", sdp: "offer-sdp" });
  }
  setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
    const candidate = {
      toJSON: () => ({ candidate: "candidate:browser", sdpMid: "0", sdpMLineIndex: 0 }),
    };
    this.onicecandidate?.({ candidate } as unknown as RTCPeerConnectionIceEvent);
    this.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);
    return Promise.resolve();
  }
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
    queueMicrotask(() => {
      this.connectionState = "connected";
      this.iceConnectionState = "connected";
      this.oniceconnectionstatechange?.();
      this.onconnectionstatechange?.();
    });
    return Promise.resolve();
  }
  addIceCandidate(): Promise<void> {
    return Promise.resolve();
  }
  close(): void {
    this.connectionState = "closed";
  }
}

export class NodeWebSocketAdapter {
  readonly socket: WebSocket;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on("open", () => this.onopen?.({} as Event));
    this.socket.on("message", (payload) =>
      // eslint-disable-next-line id-denylist -- MessageEvent field name
      this.onmessage?.({ data: (payload as Buffer).toString() } as MessageEvent<string>),
    );
    this.socket.on("error", () => this.onerror?.({} as Event));
    this.socket.on("close", (code, reason) =>
      this.onclose?.({ code, reason: reason.toString() } as CloseEvent),
    );
  }

  get readyState(): number {
    return this.socket.readyState;
  }
  send(payload: string): void {
    this.socket.send(payload);
  }
  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }
}
