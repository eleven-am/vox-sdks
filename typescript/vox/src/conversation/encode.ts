import { jsonToStruct } from "../json.js";
import type {
  WireResponseOutput,
  WireSessionUpdate,
  WireSharedCommand,
} from "../wire/conversation-messages.js";
import type { ConversationCommand, ResponseOutputOptions, SessionConfig } from "./commands.js";

function sessionUpdate(config: SessionConfig): WireSessionUpdate {
  return {
    stt_model: config.sttModel ?? "",
    tts_model: config.ttsModel ?? "",
    voice: config.voice ?? "",
    language: config.language ?? "",
    sample_rate: config.sampleRate ?? 0,
    turn_profile: config.turnProfile ?? "",
    include_word_timestamps: config.includeWordTimestamps ?? false,
    speech_context: config.speechContext ?? false,
    turn_previews: config.turnPreviews ?? false,
  };
}

function responseOutput(output: ResponseOutputOptions): WireResponseOutput {
  return {
    ...(output.model === undefined ? {} : { model: output.model }),
    ...(output.voice === undefined ? {} : { voice: output.voice }),
    ...(output.language === undefined ? {} : { language: output.language }),
    ...(output.speed === undefined ? {} : { speed: output.speed }),
    ...(output.params === undefined ? {} : { params: jsonToStruct(output.params) }),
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
          ...(start.allowInterruptions === undefined
            ? {}
            : { allow_interruptions: start.allowInterruptions }),
          generation_id: start.generationId ?? "",
          ...(start.output === undefined ? {} : { output: responseOutput(start.output) }),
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
