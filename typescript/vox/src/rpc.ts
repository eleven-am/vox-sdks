import { fromJSON, type PackageDefinition } from "@grpc/proto-loader";
import { voxDescriptor } from "./generated/vox-descriptor.js";
import type {
  WireConverseClientMessage,
  WireConverseServerMessage,
  WireRtcBootstrap,
  WireRtcClientMessage,
  WireRtcServerMessage,
} from "./wire/conversation-messages.js";
import type {
  WireAudioChunk,
  WireCreateVoiceRequest,
  WireHealthResponse,
  WireModelInfo,
  WireShowResponse,
  WireStreamInput,
  WireStreamOutput,
  WireSynthesizeRequest,
  WireTranscribeRequest,
  WireTranscribeResponse,
  WireVoiceInfo,
} from "./wire/messages.js";

/** One gRPC method: its path and the codec for its messages. */
export interface Method<Request, Response> {
  readonly path: string;
  readonly serialize: (request: Request) => Buffer;
  readonly deserialize: (bytes: Buffer) => Response;
}

interface MethodDefinition {
  path: string;
  requestSerialize: (value: unknown) => Buffer;
  responseDeserialize: (bytes: Buffer) => unknown;
}

const definition: PackageDefinition = fromJSON(voxDescriptor, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  arrays: true,
  objects: true,
});

function method<Request, Response>(service: string, name: string): Method<Request, Response> {
  const methods = definition[`vox.${service}`] as Record<string, MethodDefinition> | undefined;
  const found = methods?.[name];
  if (found === undefined) {
    throw new Error(`proto descriptor has no method ${service}.${name}`);
  }
  return {
    path: found.path,
    serialize: (request) => found.requestSerialize(request),
    deserialize: (bytes) => found.responseDeserialize(bytes) as Response,
  };
}

/** Empty request message. */
export type WireEmpty = Record<string, never>;

/** Every gRPC method the SDK calls. */
export const methods = {
  health: method<WireEmpty, WireHealthResponse>("HealthService", "Health"),
  listModels: method<WireEmpty, { models: WireModelInfo[] }>("ModelService", "List"),
  showModel: method<{ name: string }, WireShowResponse>("ModelService", "Show"),
  transcribe: method<WireTranscribeRequest, WireTranscribeResponse>(
    "TranscriptionService",
    "Transcribe",
  ),
  streamTranscribe: method<WireStreamInput, WireStreamOutput>(
    "StreamingService",
    "StreamTranscribe",
  ),
  synthesize: method<WireSynthesizeRequest, WireAudioChunk>("SynthesisService", "Synthesize"),
  listVoices: method<{ model: string }, { voices: WireVoiceInfo[] }>(
    "SynthesisService",
    "ListVoices",
  ),
  createVoice: method<WireCreateVoiceRequest, { voice: WireVoiceInfo | null; created_at: string }>(
    "SynthesisService",
    "CreateVoice",
  ),
  deleteVoice: method<{ id: string }, { id: string; deleted: boolean }>(
    "SynthesisService",
    "DeleteVoice",
  ),
  converse: method<WireConverseClientMessage, WireConverseServerMessage>(
    "ConversationService",
    "Converse",
  ),
  createRtcSession: method<{ browser_events?: boolean }, WireRtcBootstrap>(
    "RtcService",
    "CreateSession",
  ),
  rtcControl: method<WireRtcClientMessage, WireRtcServerMessage>("RtcService", "Control"),
} as const;
