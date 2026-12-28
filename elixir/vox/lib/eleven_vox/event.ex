defmodule ElevenVox.Event do
  @moduledoc "Typed decoding shared by PCM, RTC control and recognition."
  alias ElevenVox.{Error, SpeechContext}

  @codes ~w(response_rejected_turn_state response_rejected_user_speech response_stale_generation response_already_active response_failed command_invalid command_failed session_failed)a
  @states ~w(idle listening thinking speaking paused interrupted)a

  @doc "Unwrap a known message, preserving unknown enum values without creating atoms."
  def decode(%{msg: nil}), do: :skip
  def decode(%{msg: {:conversation, msg}}), do: decode(msg)

  def decode(%Vox.StreamOutput{msg: {:transcript, t}}) do
    if t.is_partial do
      {:partial, Map.take(t, [:text, :start_ms, :end_ms])}
    else
      {:final, transcript(t)}
    end
  end

  def decode(%Vox.StreamOutput{msg: {kind, %{timestamp_ms: ms}}}), do: {kind, %{ms: ms}}
  def decode(%Vox.StreamOutput{msg: {:error, m}}), do: {:error, %{message: m.message}}
  def decode(%Vox.RtcControlServerMessage{msg: {:error, e}}), do: {:signaling_error, details(e)}
  def decode(%{msg: {:error, e}}), do: {:error, details(e)}
  def decode(%{msg: {:transcript_done, m}}), do: {:transcript_done, transcript(m)}

  def decode(%{msg: {:state_changed, s}}) do
    {:state_changed,
     %{state: enum(s.state, @states), previous_state: enum(s.previous_state, @states)}}
  end

  def decode(%{msg: {:browser_event, e}}) do
    case Jason.decode(e.payload_json) do
      {:ok, json} -> {:browser_event, %{name: e.event, json: json}}
      _ -> raise Error, kind: :protocol, message: "invalid browser JSON"
    end
  end

  def decode(%{msg: {:response_created, %{output: nil}}}),
    do: raise(Error, kind: :protocol, message: "missing response output")

  def decode(%{msg: {:event, e}}) do
    case Jason.decode(e.payload_json) do
      {:ok, payload} when is_map(payload) -> {:wire, %{type: e.type, payload: payload}}
      _ -> raise Error, kind: :protocol, message: "invalid RTC wire payload"
    end
  end

  def decode(%{msg: {:answer, %{answer: %{type: "answer", sdp: sdp}}} = pair})
      when is_binary(sdp) do
    if String.trim(sdp) == "", do: raise(Error, kind: :protocol, message: "empty SDP answer")
    pair
  end

  def decode(%{msg: {:answer, _}}),
    do: raise(Error, kind: :protocol, message: "invalid SDP answer")

  def decode(%{msg: pair}), do: pair

  @doc "Project transcript data without legacy annotations or protobuf internals."
  def transcript(m) do
    context = SpeechContext.decode(m.speech_context)

    if m.speech_context && is_nil(context),
      do: raise(Error, kind: :protocol, message: "invalid speech context")

    m
    |> Map.from_struct()
    |> Map.drop([:entities, :topics, :__unknown_fields__, :is_partial])
    |> Map.put(:speech_context, context)
  end

  defp details(m) do
    m
    |> Map.take([:message, :generation_id, :recoverable, :generation])
    |> Map.put(:code, enum(m.code, @codes))
  end

  defp enum(value, known), do: Enum.find(known, {:unknown, value}, &(Atom.to_string(&1) == value))
end
