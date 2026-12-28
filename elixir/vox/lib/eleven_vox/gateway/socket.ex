defmodule ElevenVox.Gateway.Socket do
  @moduledoc "WebSock control relay. Configure or return a public refusal in on_session."
  @behaviour WebSock
  alias ElevenVox, as: V
  alias ElevenVox.Gateway.Wire
  @max_generation 9_007_199_254_740_991

  @impl true
  def init(opts) do
    with {:ok, bootstrap} <- V.create_rtc_session(opts.client, true),
         {:ok, call} <- V.attach_rtc(opts.client, bootstrap.session_id) do
      start(opts, bootstrap, call)
    else
      _ -> {:stop, :normal, {1011, "Vox session failed"}, %{}}
    end
  end

  defp start(opts, bootstrap, call) do
    ready = Wire.ready(bootstrap)

    with :ok <- V.Gateway.Setup.run(opts, call),
         {:ok, state} <- prepare_reader(call, bootstrap, opts) do
      {:push, ready, state}
    else
      {:ended, reason} when is_binary(reason) and byte_size(reason) in 1..123 ->
        {:stop, :normal, {1000, reason}, %{}}

      {:ended, _} ->
        {:stop, :normal, {1000, "control_stream_ended"}, %{}}

      {:error, reason} when is_binary(reason) and byte_size(reason) in 1..123 ->
        V.close(call, reason)
        {:stop, :normal, {1008, reason}, %{}}

      _ ->
        V.close(call, "session refused")
        {:stop, :normal, {1008, "session refused"}, %{}}
    end
  end

  defp prepare_reader(call, bootstrap, opts) do
    owner = self()
    {reader, ref} = spawn_monitor(fn -> await_admission(owner, call) end)

    state = %{
      call: call,
      session_id: bootstrap.session_id,
      reader: reader,
      ref: ref,
      pending: %{},
      generated: false,
      on_event: opts[:on_event]
    }

    case V.Session.admit(call) do
      :ok ->
        send(reader, :admitted)
        {:ok, state}

      failure ->
        Process.exit(reader, :kill)
        Process.demonitor(ref, [:flush])
        failure
    end
  end

  defp await_admission(owner, call) do
    monitor = Process.monitor(owner)

    receive do
      :admitted -> read(owner, call, monitor)
      {:DOWN, ^monitor, _, _, _} -> :ok
    end
  end

  defp read(owner, call, monitor) do
    Enum.each(V.events(call), fn event ->
      send(owner, {:vox_event, self(), event})

      receive do
        :consumed -> :ok
        {:DOWN, ^monitor, _, _, _} -> exit(:normal)
      end
    end)
  end

  @impl true
  def handle_info({:vox_event, pid, {:attached, _}}, %{reader: pid} = s) do
    send(pid, :consumed)
    {:ok, s}
  end

  def handle_info({:vox_event, pid, e}, %{reader: pid} = s) do
    send(pid, :consumed)
    if s.on_event, do: s.on_event.(s.call, e)
    {id, next} = correlate(e, s)

    case Wire.event(e, s.session_id, id) do
      nil -> {:ok, next}
      frame -> {:push, frame, next}
    end
  end

  def handle_info({:DOWN, ref, _, _, _}, %{ref: ref} = s), do: {:stop, :normal, s}
  def handle_info(_, s), do: {:ok, s}

  defp correlate({kind, msg}, s) when kind in [:answer, :signaling_error] do
    key =
      case {msg.generation, Map.keys(s.pending)} do
        {nil, [only]} -> only
        {g, _} -> g
      end

    {id, pending} = Map.pop(s.pending, key)
    {id, %{s | pending: pending}}
  end

  defp correlate(_, s), do: {nil, s}

  @impl true
  def handle_in({text, opcode: :text}, s) do
    case Jason.decode(text) do
      {:ok, %{"type" => kind, "data" => data} = msg} when is_map(data) ->
        dispatch(s, kind, data, msg["id"])

      _ ->
        invalid(s, nil)
    end
  end

  def handle_in(_, s), do: invalid(s, nil)

  defp dispatch(s, "rtc.close", data, _) do
    reason = Map.get(data, "reason", "client_closed")

    if is_binary(reason) do
      V.close(s.call, reason)
      {:stop, :normal, s}
    else
      invalid(s, nil)
    end
  end

  defp dispatch(s, kind, data, id) do
    g = data["generation"]

    if (is_nil(g) and not s.generated) or (is_integer(g) and g in 1..@max_generation) do
      signal(s, kind, {data, g}, id)
    else
      invalid(s, id)
    end
  end

  defp signal(s, "rtc.offer", {%{"offer" => %{"type" => "offer", "sdp" => sdp}} = d, g}, id)
       when is_binary(sdp) and sdp != "" do
    restart = Map.get(d, "restart", false)

    with true <- is_boolean(restart) and String.trim(sdp) != "",
         false <- Map.has_key?(s.pending, g),
         :ok <- V.send_offer(s.call, sdp, restart, g) do
      {:ok, %{s | pending: Map.put(s.pending, g, id), generated: not is_nil(g)}}
    else
      _ -> invalid(s, id)
    end
  end

  defp signal(s, "rtc.ice_candidate", {%{"candidate" => candidate}, g}, id) do
    case ice(s.call, candidate, g) do
      :ok -> {:ok, s}
      _ -> invalid(s, id)
    end
  end

  defp signal(s, _, _, id), do: invalid(s, id)

  defp ice(call, nil, g), do: V.send_candidates_complete(call, g)

  defp ice(call, %{"candidate" => text} = m, g) when is_binary(text) do
    line = m["sdpMLineIndex"]

    if (is_nil(line) or (is_integer(line) and line in 0..65535)) and
         Enum.all?([m["sdpMid"], m["usernameFragment"]], &(is_nil(&1) or is_binary(&1))) do
      V.send_candidate(call,
        candidate: text,
        generation: g,
        sdp_mid: m["sdpMid"],
        sdp_m_line_index: line,
        username_fragment: m["usernameFragment"]
      )
    end
  end

  defp ice(_, _, _), do: :invalid

  defp invalid(s, id),
    do:
      {:push,
       Wire.frame(
         "gateway.error",
         %{code: "command_invalid", message: "Invalid RTC command"},
         id
       ), s}

  @impl true
  def terminate(_, %{call: call}), do: V.close(call, "browser_disconnected")
  def terminate(_, _), do: :ok
end
