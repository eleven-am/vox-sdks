defmodule ElevenVox.SessionServer do
  @moduledoc false
  use GenServer
  alias ElevenVox.{Client, Error, PendingStarts, Reader, SessionState, SessionUpdates}
  @limit 4096
  @trailer_timeout 5_000

  @impl true
  def init(owner), do: {:ok, %SessionState{owner: Process.monitor(owner)}}

  @impl true
  def handle_call({:open, client, method, first, expected}, from, s) do
    case Client.isolate(client) do
      {:ok, private} ->
        state =
          %{s | private: private, connection: Process.monitor(Client.connection(client))}

        open_stream(state, method, first, {:opening, from, expected})

      failure ->
        {:stop, :normal, failure, s}
    end
  end

  def handle_call({:subscribe, tag}, {who, _}, %{phase: {:open, rate, _}} = s),
    do: {:reply, :ok, %{s | phase: {:open, rate, {who, tag}}}}

  def handle_call({:subscribe, _}, _, s), do: {:reply, {:ended, reason(s.phase)}, s}

  def handle_call(:admit, _, %{phase: {:open, rate, _}} = s),
    do: {:reply, :ok, %{s | phase: {:open, rate, nil}}}

  def handle_call(:admit, _, s), do: {:reply, {:ended, reason(s.phase)}, s}
  def handle_call(:next, from, s), do: next(from, s)
  def handle_call({:close, _}, _, %{phase: {:ended, _, _}} = s), do: {:reply, :ok, s}

  def handle_call({:close, _}, from, %{phase: {:closing, waiters, watcher}} = s),
    do: {:noreply, %{s | phase: {:closing, [from | waiters], watcher}}}

  def handle_call({:close, _}, from, %{phase: {:draining, reason, waiters}} = s),
    do: {:noreply, %{s | phase: {:draining, reason, [from | waiters]}}}

  def handle_call({:close, _}, from, %{phase: :input_done} = s),
    do: {:noreply, %{s | phase: {:closing, [from], nil}}}

  def handle_call(_, _, %{phase: {:ended, _, _}} = s), do: {:reply, closed(), s}
  def handle_call({:event, e}, _, %{phase: {:opening, _, _}} = s), do: opened(s, e)
  def handle_call({:event, _}, _, %{phase: {:draining, _, _}} = s), do: {:reply, :ok, s}

  def handle_call({:event, e}, _, s) do
    {state, event} = observe(s, e)
    state = %{state | pending: PendingStarts.observe(state.pending, event)}
    {:reply, :ok, state |> enqueue(event) |> advance()}
  end

  def handle_call({:finish, msg}, _, %{phase: {:open, _, _}} = s) do
    with {:ok, stream} <- write(s.stream, msg),
         {:ok, ended} <- half_close(stream) do
      {:reply, :ok, %{s | stream: ended, phase: :input_done}}
    else
      failure -> {:reply, failure, finish(s, failure)}
    end
  end

  def handle_call({:close, last}, from, %{phase: {:open, _, watcher}} = s) do
    config = SessionUpdates.finish(s.config, closed())

    case send_last(s.stream, last) do
      {:ok, stream} ->
        {:noreply, %{s | phase: {:closing, [from], watcher}, config: config, stream: stream}}

      _ ->
        GenServer.reply(from, :ok)
        terminate_stream(%{s | config: config}, nil)
    end
  end

  def handle_call({:configure, msg}, from, %{phase: {:open, _, _}} = s),
    do: {:noreply, advance(%{s | config: SessionUpdates.request(s.config, from, msg)})}

  def handle_call({:write, msg}, _, %{phase: {:open, rate, _}} = s) do
    case ElevenVox.Audio.Rules.check_session(msg, rate) do
      :ok -> send_command(s, msg)
      invalid -> {:reply, invalid, s}
    end
  end

  def handle_call({:start, msg, id, timeout}, from, %{phase: {:open, _, _}} = s) do
    case PendingStarts.register(s.pending, id, from, timeout) do
      {:ok, pending} -> {:noreply, dispatch(%{s | pending: pending}, msg)}
      invalid -> {:reply, invalid, s}
    end
  end

  def handle_call(_, _, s), do: {:reply, closed(), s}

  defp open_stream(s, method, first, phase) do
    case Client.open(s.private, method) do
      {:ok, stream, token} -> start_reader(%{s | stream: stream, phase: phase}, first, token)
      {:error, %Error{kind: :closed}} = failure -> shutdown_linked_response_worker(s, failure)
      failure -> {:stop, :normal, failure, s}
    end
  end

  defp shutdown_linked_response_worker(s, failure), do: {:stop, :shutdown, failure, s}

  defp start_reader(s, first, token) do
    case write(s.stream, first) do
      {:ok, started} ->
        pid = self()
        reader = spawn_monitor(fn -> Reader.run(pid, started, token) end)

        {:noreply,
         %{
           s
           | stream: started,
             reader: reader,
             config: SessionUpdates.new(first),
             transport: Process.monitor(Client.connection(s.private))
         }}

      failure ->
        {:stop, :normal, failure, s}
    end
  end

  defp opened(s, {kind, m}) when kind in [:error, :signaling_error],
    do: {:stop, :normal, :ok, finish(s, Error.rejected(m))}

  defp opened(%{phase: {:opening, from, kind}} = s, {kind, _} = event) do
    GenServer.reply(from, :ok)
    {state, decoded} = observe(%{s | phase: {:open, :unset, nil}}, event)
    {:reply, :ok, if(kind == :ready, do: state, else: enqueue(state, decoded))}
  end

  defp opened(s, _),
    do: {:stop, :normal, :ok, finish(s, Error.fail(:protocol, "unexpected first event"))}

  defp observe(s, {:closed, %{reason: reason}} = event) do
    notify_end(s.phase, reason)
    Process.send_after(self(), :close_timeout, @trailer_timeout)
    state = SessionState.settle(s, closed())
    {%{state | phase: {:draining, reason, closers(s.phase)}}, event}
  end

  defp observe(s, event) do
    {config, decoded} = SessionUpdates.observe(s.config, event)

    phase =
      case {s.phase, decoded} do
        {{:open, _, watcher}, {:session_created, m}} -> {:open, m.sample_rate, watcher}
        _ -> s.phase
      end

    {%{s | config: config, phase: phase}, decoded}
  end

  defp advance(%{phase: {:open, _, _}} = s) do
    case SessionUpdates.take(s.config) do
      :empty -> s
      {msg, config} -> dispatch(%{s | config: config}, msg)
    end
  end

  defp advance(s), do: s

  defp dispatch(s, msg) do
    case write(s.stream, msg) do
      {:ok, stream} -> %{s | stream: stream}
      failure -> finish(s, failure)
    end
  end

  defp send_command(s, msg) do
    case dispatch(s, msg) do
      %{phase: {:ended, _, error}} = ended -> {:reply, error, ended}
      state -> {:reply, :ok, state}
    end
  end

  defp send_last(stream, nil), do: half_close(stream)
  defp send_last(stream, msg), do: write(stream, msg)

  defp half_close(stream) do
    {:ok, GRPC.Stub.end_stream(stream)}
  catch
    :exit, _ -> closed()
  end

  defp write(stream, msg) do
    next = %GRPC.Client.Stream{} = GRPC.Stub.send_request(stream, msg)
    {:ok, next}
  rescue
    _ -> closed()
  catch
    :exit, _ -> closed()
  end

  defp next(from, s) do
    case :queue.out(s.queue) do
      {{:value, event}, queue} -> {:reply, event, %{s | queue: queue}}
      {:empty, _} -> wait_for_event(s, from)
    end
  end

  defp wait_for_event(%{phase: {:ended, _, result}} = s, _),
    do: {:stop, :normal, result || :end, s}

  defp wait_for_event(%{waiting: nil} = s, from), do: {:noreply, %{s | waiting: from}}
  defp wait_for_event(s, _), do: {:reply, {:invalid, "event reader already waiting"}, s}

  defp enqueue(%{waiting: from} = s, event) when not is_nil(from) do
    GenServer.reply(from, event)
    %{s | waiting: nil}
  end

  defp enqueue(s, event) do
    if :queue.len(s.queue) >= @limit do
      finish(s, Error.fail(:closed, "event consumer stalled"))
    else
      %{s | queue: :queue.in(event, s.queue)}
    end
  end

  @impl true
  def handle_info({:DOWN, ref, _, _, _}, %{owner: ref} = s), do: handle_cast(:cancel, s)
  def handle_info(_, %{phase: {:ended, _, _}} = s), do: {:noreply, s}

  def handle_info({:expired, id, from}, s),
    do: {:noreply, %{s | pending: PendingStarts.expire(s.pending, id, from)}}

  def handle_info(:close_timeout, %{phase: {:draining, _, _}} = s) do
    terminate_stream(s, nil)
  end

  def handle_info(:close_timeout, %{phase: {:closing, _, _}} = s),
    do: {:noreply, finish(s, closed())}

  def handle_info(:close_timeout, s), do: {:noreply, s}

  def handle_info({:DOWN, ref, _, _, _}, %{connection: ref} = s),
    do: terminate_stream(s, Error.fail(:closed, "channel closed"))

  def handle_info({:DOWN, ref, _, _, _}, %{transport: ref} = s),
    do: terminate_stream(s, closed())

  def handle_info({:DOWN, _, _, _, :normal}, s), do: terminate_stream(s, nil)
  def handle_info({:DOWN, _, _, _, _}, s), do: terminate_stream(s, closed())
  def handle_info({:error, _} = failure, s), do: terminate_stream(s, failure)

  defp terminate_stream(%{phase: {:opening, _, _}} = s, failure),
    do: {:stop, :normal, finish(s, failure)}

  defp terminate_stream(%{waiting: reader} = s, nil) when not is_nil(reader),
    do: {:stop, :normal, finish(s, nil)}

  defp terminate_stream(s, failure), do: {:noreply, finish(s, failure)}

  @impl true
  def handle_cast(:cancel, s), do: {:stop, :normal, s}

  @impl true
  def terminate(_, s), do: SessionState.release(s)

  defp finish(s, failure) do
    reason = reason(s.phase)

    reply_opening(s.phase, failure)

    notify_end(s.phase, reason)
    Process.demonitor(s.connection, [:flush])
    settled = SessionState.settle(s, failure || closed())
    if s.waiting, do: GenServer.reply(s.waiting, failure || :end)
    Enum.each(closers(s.phase), &GenServer.reply(&1, :ok))
    SessionState.release(settled)
    %SessionState{owner: settled.owner, phase: {:ended, reason, failure}, queue: settled.queue}
  end

  defp reply_opening({:opening, from, _}, failure), do: GenServer.reply(from, failure || closed())
  defp reply_opening(_, _), do: :ok

  defp notify_end({:open, _, {who, tag}}, reason), do: send(who, {tag, reason})
  defp notify_end({:closing, _, {who, tag}}, reason), do: send(who, {tag, reason})
  defp notify_end(_, _), do: :ok

  defp reason({:draining, reason, _}), do: reason
  defp reason({:ended, reason, _}), do: reason
  defp reason(_), do: nil
  defp closers({:closing, waiters, _}), do: waiters
  defp closers({:draining, _, waiters}), do: waiters
  defp closers(_), do: []

  defp closed, do: Error.fail(:closed, "call ended")
end
