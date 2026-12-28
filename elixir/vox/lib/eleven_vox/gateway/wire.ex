defmodule ElevenVox.Gateway.Wire do
  @moduledoc false
  @names %{
    session_created: "session.created",
    speech_started: "input_audio_buffer.speech_started",
    speech_stopped: "input_audio_buffer.speech_stopped",
    transcript_delta: "conversation.item.input_audio_transcription.delta",
    transcript_done: "conversation.item.input_audio_transcription.completed",
    response_created: "response.created",
    response_committed: "response.committed",
    audio_clear: "response.audio.clear",
    audio_suspend: "response.audio.suspend",
    audio_resume: "response.audio.resume",
    response_done: "response.done",
    response_cancelled: "response.cancelled",
    response_spoken_text: "response.spoken_text.resolved",
    state_changed: "turn.state_changed",
    turn_preview: "turn.preview",
    turn_preview_revoked: "turn.preview.revoked",
    interruption_detected: "interruption.detected",
    interruption_false_positive: "interruption.false_positive",
    turn_eou_predicted: "turn.eou.predicted",
    signaling_error: "rtc.signaling_error",
    error: "error",
    closed: "rtc.session.closed"
  }

  @doc "Encode one event as a text frame, omitting an absent correlation ID."
  def frame(type, data, id \\ nil) do
    payload =
      if is_nil(id), do: %{type: type, data: data}, else: %{type: type, data: data, id: id}

    {:text, Jason.encode!(payload)}
  end

  @doc "Send only the public bootstrap fields expected by the browser."
  def ready(b) do
    frame("gateway.ready", %{
      session: %{
        sessionId: b.session_id,
        iceServers: normalize(b.ice_servers),
        expiresAt: b.expires_at,
        attachTtlSeconds: b.attach_ttl_seconds
      }
    })
  end

  @doc "Project control events onto the browser protocol. Audio travels over WebRTC."
  def event({:answer, m}, sid, id),
    do:
      frame(
        "rtc.answer",
        compact(%{session_id: sid, generation: m.generation, answer: normalize(m.answer)}),
        id
      )

  def event({:candidate, m}, sid, _) do
    candidate =
      compact(%{
        candidate: m.candidate,
        sdpMid: m.sdp_mid,
        sdpMLineIndex: m.sdp_m_line_index,
        usernameFragment: m.username_fragment
      })

    frame(
      "rtc.ice_candidate",
      compact(%{session_id: sid, generation: m.generation, candidate: candidate})
    )
  end

  def event({:candidates_complete, m}, sid, _) do
    frame(
      "rtc.ice_candidate",
      Map.put(compact(%{session_id: sid, generation: m.generation}), :candidate, nil)
    )
  end

  def event({:browser_event, m}, sid, _),
    do: frame("browser.event", %{session_id: sid, event: m.name, payload: m.json})

  def event({:wire, %{type: "response.audio.delta"}}, _, _), do: nil
  def event({:wire, m}, sid, _), do: frame(m.type, Map.put(m.payload, "session_id", sid))

  def event({:session_created, m}, session_id, _) do
    session =
      normalize(m)
      |> Map.put(:output_audio_format, "pcm16")
      |> Map.put(:output_sample_rate, m.sample_rate)
      |> Map.put(:turn_policy, policy(m.policy))
      |> Map.delete(:policy)

    frame("session.created", %{session: compact(session), session_id: session_id})
  end

  def event({type, value}, session_id, id) when is_map_key(@names, type) do
    data = normalize(value) |> Map.put(:session_id, session_id)
    frame(@names[type], data, id)
  end

  def event(_, _, _), do: nil

  defp policy(nil), do: nil
  defp policy(p), do: Map.take(p, [:allow_interrupt_while_speaking, :partial_interrupts])
  defp compact(map), do: Map.reject(map, fn {_, v} -> is_nil(v) end)
  defp normalize(%Google.Protobuf.Struct{} = v), do: Google.Protobuf.to_map(v)

  defp normalize(%_{} = v),
    do: v |> Map.from_struct() |> Map.delete(:__unknown_fields__) |> normalize()

  defp normalize({:unknown, v}), do: v
  defp normalize(v) when is_map(v), do: Map.new(compact(v), fn {k, x} -> {k, normalize(x)} end)
  defp normalize(v) when is_list(v), do: Enum.map(v, &normalize/1)
  defp normalize(v), do: v
end
