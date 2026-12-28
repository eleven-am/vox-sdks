defmodule ElevenVox.Event do
  @moduledoc "Typed decoding shared by PCM, RTC control and recognition."
  alias ElevenVox.{Error, SpeechContext}

  @codes ~w(response_rejected_turn_state response_rejected_user_speech response_stale_generation response_already_active response_failed command_invalid command_failed session_failed)a
  @states ~w(idle listening thinking speaking paused interrupted)a

  @typedoc "State name with a lossless fallback for future server values."
  @type state ::
          :idle
          | :listening
          | :thinking
          | :speaking
          | :paused
          | :interrupted
          | {:unknown, String.t()}

  @typedoc "Vox conversation and RTC error codes."
  @type code ::
          :response_rejected_turn_state
          | :response_rejected_user_speech
          | :response_stale_generation
          | :response_already_active
          | :response_failed
          | :command_invalid
          | :command_failed
          | :session_failed
          | {:unknown, String.t()}

  @typedoc "Recoverable or terminal error correlated with a response or negotiation."
  @type failure :: %{
          required(:message) => String.t(),
          required(:code) => code(),
          required(:recoverable) => boolean(),
          required(:generation_id) => String.t(),
          optional(:generation) => non_neg_integer() | nil
        }

  @typedoc "Applied session properties and the recognition options accepted with them."
  @type settings :: %{
          sample_rate: pos_integer(),
          turn_profile: String.t(),
          policy: %Vox.ConversationTurnPolicy{} | nil,
          turn_previews: boolean(),
          turn_detector: String.t(),
          stt_model: String.t(),
          tts_model: String.t(),
          voice: String.t(),
          language: String.t(),
          vad_backend: String.t(),
          include_word_timestamps: boolean(),
          speech_context: boolean()
        }

  @typedoc "Completed user turn with optional preview correlation."
  @type turn :: %{
          transcript: String.t(),
          language: String.t(),
          start_ms: non_neg_integer(),
          end_ms: non_neg_integer(),
          eou_probability: float() | nil,
          words: [%Vox.WordTimestamp{}],
          speech_context: SpeechContext.t() | nil,
          preview_id: non_neg_integer() | nil
        }

  @typedoc "Final streaming transcription with audio and processing durations."
  @type final :: %{
          text: String.t(),
          start_ms: non_neg_integer(),
          end_ms: non_neg_integer(),
          audio_duration_ms: non_neg_integer(),
          processing_duration_ms: non_neg_integer(),
          model: String.t(),
          eou_probability: float() | nil,
          words: [%Vox.WordTimestamp{}],
          segments: [%Vox.TranscriptSegment{}],
          speech_context: SpeechContext.t() | nil
        }

  @typedoc "Conversation events shared by PCM and RTC, plus RTC and recognition stream events."
  @type t ::
          {:session_created, settings()}
          | {:state_changed, %{state: state(), previous_state: state()}}
          | {:transcript_done, turn()}
          | {:error, failure() | %{message: String.t()}}
          | {:speech_started, %Vox.ConversationSpeechStarted{}}
          | {:speech_stopped, %Vox.ConversationSpeechStopped{}}
          | {:response_created, %Vox.ConversationResponseCreated{}}
          | {:audio_delta, %Vox.ConversationAudioDelta{}}
          | {:response_done, %Vox.ConversationResponseDone{}}
          | {:response_cancelled, %Vox.ConversationResponseCancelled{}}
          | {:response_committed, %Vox.ConversationResponseCommitted{}}
          | {:audio_clear, %Vox.ConversationAudioClear{}}
          | {:interruption_detected, %Vox.ConversationInterruptionDetected{}}
          | {:interruption_false_positive, %Vox.ConversationInterruptionFalsePositive{}}
          | {:turn_eou_predicted, %Vox.ConversationTurnEouPredicted{}}
          | {:transcript_delta, %Vox.ConversationTranscriptDelta{}}
          | {:audio_suspend, %Vox.ConversationAudioSuspend{}}
          | {:audio_resume, %Vox.ConversationAudioResume{}}
          | {:response_spoken_text, %Vox.ConversationResponseSpokenText{}}
          | {:turn_preview, %Vox.ConversationTurnPreview{}}
          | {:turn_preview_revoked, %Vox.ConversationTurnPreviewRevoked{}}
          | {:attached, %Vox.RtcSessionAttached{}}
          | {:answer, %Vox.RtcControlAnswer{}}
          | {:candidate, %Vox.RtcIceCandidate{}}
          | {:candidates_complete, %Vox.RtcIceCandidatesComplete{}}
          | {:closed, %Vox.RtcControlClosed{}}
          | {:signaling_error, failure()}
          | {:wire, %{type: String.t(), payload: map()}}
          | {:browser_event, %{name: String.t(), json: term()}}
          | {:speech_started | :speech_stopped, %{ms: non_neg_integer()}}
          | {:partial,
             %{text: String.t(), start_ms: non_neg_integer(), end_ms: non_neg_integer()}}
          | {:final, final()}

  @doc "Unwrap a known message, preserving unknown enum values without creating atoms."
  def decode(%{msg: nil}), do: :skip
  def decode(%{msg: {:conversation, msg}}), do: decode(msg)

  def decode(%Vox.StreamOutput{msg: {:transcript, t}}) do
    if t.is_partial do
      {:partial, Map.take(t, [:text, :start_ms, :end_ms])}
    else
      project(:final, t)
    end
  end

  def decode(%Vox.StreamOutput{msg: {kind, %{timestamp_ms: ms}}}), do: {kind, %{ms: ms}}
  def decode(%Vox.StreamOutput{msg: {:error, m}}), do: {:error, %{message: m.message}}
  def decode(%Vox.RtcControlServerMessage{msg: {:error, e}}), do: {:signaling_error, details(e)}
  def decode(%{msg: {:error, e}}), do: {:error, details(e)}
  def decode(%{msg: {:transcript_done, m}}), do: project(:transcript_done, m)

  def decode(%{msg: {:state_changed, s}}) do
    {:state_changed,
     %{state: enum(s.state, @states), previous_state: enum(s.previous_state, @states)}}
  end

  def decode(%{msg: {:browser_event, e}}) do
    case Jason.decode(e.payload_json) do
      {:ok, json} -> {:browser_event, %{name: e.event, json: json}}
      _ -> Error.fail(:protocol, "invalid browser JSON")
    end
  end

  def decode(%{msg: {:session_created, %{sample_rate: rate}} = event}) do
    if ElevenVox.Audio.Rules.sample_rate?(rate),
      do: event,
      else: Error.fail(:protocol, "invalid session audio rate")
  end

  def decode(%{msg: {:response_created, %{output: nil}}}),
    do: Error.fail(:protocol, "missing response output")

  def decode(%{msg: {:event, e}}) do
    case Jason.decode(e.payload_json) do
      {:ok, payload} when is_map(payload) -> {:wire, %{type: e.type, payload: payload}}
      _ -> Error.fail(:protocol, "invalid RTC wire payload")
    end
  end

  def decode(%{msg: {:answer, %{answer: %{type: "answer", sdp: sdp}}} = pair})
      when is_binary(sdp) do
    if String.trim(sdp) == "", do: Error.fail(:protocol, "empty SDP answer"), else: pair
  end

  def decode(%{msg: {:answer, _}}),
    do: Error.fail(:protocol, "invalid SDP answer")

  def decode(%{msg: pair}), do: pair

  defp project(kind, message) do
    with {:ok, result} <- transcript(message), do: {kind, result}
  end

  @doc "Project a transcript or report an invalid speech context as a protocol failure."
  def transcript(m) do
    case SpeechContext.decode(m.speech_context) do
      {:ok, context} ->
        result =
          m
          |> Map.from_struct()
          |> Map.drop([:entities, :topics, :__unknown_fields__, :is_partial])
          |> Map.put(:speech_context, context)

        {:ok, result}

      {:error, :invalid} ->
        Error.fail(:protocol, "invalid speech context")
    end
  end

  defp details(m) do
    m
    |> Map.take([:message, :generation_id, :recoverable, :generation])
    |> Map.put(:code, enum(m.code, @codes))
  end

  defp enum(value, known), do: Enum.find(known, {:unknown, value}, &(Atom.to_string(&1) == value))
end
