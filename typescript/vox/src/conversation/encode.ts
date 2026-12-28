import { jsonToStruct } from "../json.js";
import { configuredSampleRate } from "../sample-rate.js";
import type {
  WireResponseOutput,
  WireSessionUpdate,
  WireSharedCommand,
} from "../wire/conversation-messages.js";
import type { ConversationCommand, ResponseOutputOptions, SessionConfig } from "./commands.js";
import { optionalField } from "../wire/fields.js";

function sessionUpdate(config: SessionConfig): WireSessionUpdate {
  return {
    stt_model: config.sttModel ?? "",
    tts_model: config.ttsModel ?? "",
    voice: config.voice ?? "",
    language: config.language ?? "",
    sample_rate: configuredSampleRate(config.sampleRate),
    turn_profile: config.turnProfile ?? "",
    include_word_timestamps: config.includeWordTimestamps ?? false,
    speech_context: config.speechContext ?? false,
    turn_previews: config.turnPreviews ?? false,
  };
}

function responseOutput(output: ResponseOutputOptions): WireResponseOutput {
  return {
    ...optionalField("model", output.model),
    ...optionalField("voice", output.voice),
    ...optionalField("language", output.language),
    ...optionalField("speed", output.speed),
    ...optionalField("params", output.params && jsonToStruct(output.params)),
  };
}

/**
 * Encodes a shared conversation command as the oneof member that both
 * `ConverseClientMessage` and `RtcControlClientMessage` accept.
 *
 * @param command - The command.
 * @returns A message with exactly one member set.
 */
export function encodeCommand(command: ConversationCommand): WireSharedCommand {
  switch (command.type) {
    case "configure":
      return { session_update: sessionUpdate(command.config) };
    case "start_response": {
      const { start } = command;
      return {
        response_start: {
          ...optionalField("allow_interruptions", start.allowInterruptions),
          generation_id: start.generationId ?? "",
          ...optionalField("output", start.output && responseOutput(start.output)),
          supersedes_generation_id: start.supersedesGenerationId ?? "",
        },
      };
    }
    case "append_text":
      return {
        response_delta: { delta: command.text, generation_id: command.generationId ?? "" },
      };
    case "commit":
      return { response_commit: { generation_id: command.generationId ?? "" } };
    case "cancel":
      return { response_cancel: { generation_id: command.generationId ?? "" } };
  }
}
