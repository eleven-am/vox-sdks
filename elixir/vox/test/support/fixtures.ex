defmodule ElevenVox.Fixtures do
  @moduledoc "Typed requests and responses for SDK tests."

  @doc "Map each method to its decoder and response handler."
  def routes do
    %{
      "Health" => {Vox.HealthRequest, fn _ -> done(%Vox.HealthResponse{status: "ok"}) end},
      "List" => {Vox.ListModelsRequest, fn _ -> done(%Vox.ListModelsResponse{}) end},
      "Show" => {Vox.ShowRequest, fn m -> done(%Vox.ShowResponse{name: m.name}) end},
      "ListVoices" => {Vox.ListVoicesRequest, fn _ -> done(%Vox.ListVoicesResponse{}) end},
      "CreateVoice" => {Vox.CreateVoiceRequest, fn _ -> done(%Vox.CreateVoiceResponse{}) end},
      "DeleteVoice" =>
        {Vox.DeleteVoiceRequest,
         fn m -> done(%Vox.DeleteVoiceResponse{id: m.id, deleted: true}) end},
      "Transcribe" =>
        {Vox.TranscribeRequest, fn m -> done(%Vox.TranscribeResponse{text: m.audio}) end},
      "Synthesize" => {Vox.SynthesizeRequest, &synthesize/1},
      "CreateSession" =>
        {Vox.RtcCreateSessionRequest,
         fn _ -> done(%Vox.RtcSessionBootstrap{session_id: "room"}) end},
      "StreamTranscribe" => {Vox.StreamInput, &transcribe/1},
      "Converse" => {Vox.ConverseClientMessage, &converse/1},
      "Control" => {Vox.RtcControlClientMessage, &control/1}
    }
  end

  defp synthesize(%{input: "missing-message"}), do: {[], 7}

  defp synthesize(%{input: "partial"}),
    do: {[%Vox.AudioChunk{audio: <<0::32>>, sample_rate: 24000}], :hold}

  defp synthesize(%{input: "bad-wire"}), do: {[{:raw, <<255>>}], :done}
  defp synthesize(%{input: "stall"}), do: {[], :hold}
  defp synthesize(%{input: "disconnect"}), do: {[], :drop}

  defp synthesize(%{input: "partial-drop"}),
    do: {[%Vox.AudioChunk{audio: <<0::32>>, sample_rate: 24000}], :drop}

  defp synthesize(%{input: "unavailable"}), do: {[], {GRPC.Status.unavailable(), "overloaded"}}

  defp synthesize(%{input: "malformed"}),
    do:
      {[%Vox.AudioChunk{audio: <<1>>}, %Vox.AudioChunk{audio: <<0::32>>, sample_rate: 24000}],
       :done}

  defp synthesize(_),
    do: done(%Vox.AudioChunk{audio: <<0.5::float-little-32>>, sample_rate: 24000, is_final: true})

  defp done(value), do: {[value], :done}

  defp transcribe(%{msg: {:config, _}}),
    do: {[%Vox.StreamOutput{msg: {:ready, %Vox.StreamReady{}}}], :open}

  defp transcribe(%{msg: {:end_of_stream, _}}),
    do: {[%Vox.StreamOutput{msg: {:transcript, %Vox.StreamTranscriptResult{text: "hi"}}}], :open}

  defp transcribe(_), do: {[], :open}

  defp converse(%{msg: {:session_update, %{voice: "hold"}}}) do
    receive do
      :answer -> converse(%{msg: {:session_update, %{voice: ""}}})
    end
  end

  defp converse(%{msg: {:session_update, %{voice: "invalid-rate"}}}),
    do:
      {[
         %Vox.ConverseServerMessage{
           msg: {:session_created, %Vox.ConversationSessionCreated{sample_rate: 0}}
         }
       ], :open}

  defp converse(%{msg: {:session_update, %{voice: "bad"}}}), do: rejected("")

  defp converse(%{msg: {:session_update, _}}),
    do:
      {[
         %Vox.ConverseServerMessage{
           msg: {:session_created, %Vox.ConversationSessionCreated{sample_rate: 16000}}
         }
       ], :open}

  defp converse(%{msg: {:response_start, %{generation_id: "reject"}}}), do: rejected("reject")
  defp converse(%{msg: {:response_start, %{generation_id: "silent"}}}), do: {[], :open}
  defp converse(%{msg: {:response_start, %{generation_id: "drop"}}}), do: {[], :drop}
  defp converse(%{msg: {:response_start, %{generation_id: "goaway"}}}), do: {[], :goaway}

  defp converse(%{msg: {:response_start, m}}) do
    ack = %Vox.ConversationResponseCreated{
      generation_id: m.generation_id,
      response_id: "accepted",
      output: %Vox.ConversationResponseOutput{}
    }

    {[%Vox.ConverseServerMessage{msg: {:response_created, ack}}], :open}
  end

  defp converse(_), do: {[], :open}

  defp rejected(id) do
    e = %Vox.ConversationError{
      code: "command_invalid",
      message: "invalid",
      generation_id: id,
      recoverable: true
    }

    {[%Vox.ConverseServerMessage{msg: {:error, e}}], :open}
  end

  defp expired(status) do
    closed = %Vox.RtcControlClosed{reason: "expired"}
    {[%Vox.RtcControlServerMessage{msg: {:closed, closed}}], status}
  end

  defp control(%{msg: {:session_update, %{voice: "expire"}}}), do: expired(:hold)

  defp control(%{msg: {:attach, m}}),
    do: rtc(:attached, %Vox.RtcSessionAttached{session_id: m.session_id})

  defp control(%{msg: {:offer, m}}),
    do:
      rtc(:answer, %Vox.RtcControlAnswer{
        generation: m.generation,
        answer: %{m.offer | type: "answer"}
      })

  defp control(%{msg: {:candidate, m}}), do: rtc(:candidate, m)
  defp control(%{msg: {:candidates_complete, m}}), do: rtc(:candidates_complete, m)

  defp control(%{msg: {:close, %{reason: "no trailers"}}}), do: expired(:hold)
  defp control(%{msg: {:close, %{reason: "trailers"}}}), do: expired(GRPC.Status.unavailable())

  defp control(%{msg: {:close, m}}),
    do:
      done(%Vox.RtcControlServerMessage{msg: {:closed, %Vox.RtcControlClosed{reason: m.reason}}})

  defp control(%{msg: {kind, _}} = msg) when kind in [:session_update, :response_start] do
    {responses, status} = converse(msg)
    {Enum.map(responses, &%Vox.RtcControlServerMessage{msg: {:conversation, &1}}), status}
  end

  defp control(_), do: {[], :open}
  defp rtc(type, payload), do: {[%Vox.RtcControlServerMessage{msg: {type, payload}}], :open}
end
