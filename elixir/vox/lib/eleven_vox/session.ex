defmodule ElevenVox.Session do
  @moduledoc "Single-reader stream retaining up to 4096 unconsumed events."
  use GenServer
  alias ElevenVox.{Arguments, Client, Configuration, Error, Reader}
  @limit 4096
  @close_timeout 5000
  @derive {Inspect, only: [:phase]}
  defstruct [
    :stream,
    :reader,
    :owner,
    :opening,
    :expected,
    :waiting,
    :terminal,
    :subscriber,
    :reason,
    :rate,
    :connection,
    config: %Configuration{},
    phase: :opening,
    pending: %{},
    queue: :queue.new(),
    closers: []
  ]

  @doc "Open a bidirectional RPC and wait for its required acknowledgement."
  def open(client, method, first, opts) do
    Arguments.timeout!(opts[:timeout])
    Arguments.check!(first)
    {:ok, pid} = GenServer.start(__MODULE__, self())
    call(pid, {:open, client, method, first, opts}, opts[:timeout], :opening)
  end

  @doc "Watch for an upstream end during admission."
  def subscribe(pid, tag), do: call(pid, {:subscribe, tag})

  @doc "Release the setup watcher only if the control call is live."
  def admit({_, pid}), do: call(pid, :admit)

  @doc "Send a typed command or report that the call has ended."
  def command(pid, msg) do
    Arguments.check!(msg)
    timeout = if match?(%{msg: {:session_update, _}}, msg), do: :infinity, else: 5000

    case call(pid, {:write, msg}, timeout) do
      {:invalid, detail} -> raise ArgumentError, detail
      result -> result
    end
  end

  @doc "Register the generation before writing the proposal."
  def start(pid, msg, id, timeout) do
    Arguments.check!(msg)
    Arguments.timeout!(timeout)
    call(pid, {:start, msg, id, timeout}, :infinity)
  end

  @doc "Return the single ordered enumerable including acknowledgements."
  def events(pid) do
    Stream.unfold(pid, fn p ->
      case call(p, :next, :infinity) do
        :end -> nil
        {:error, %Error{} = error} -> raise error
        event -> {event, p}
      end
    end)
  end

  @doc "Close a call once, cancelling after five seconds."
  def close(pid, last) do
    if last, do: Arguments.check!(last)

    case call(pid, {:close, last}, @close_timeout, :closing) do
      {:error, %Error{kind: :closed}} -> :ok
      result -> result
    end
  end

  defp call(pid, msg, timeout \\ 5000, stage \\ :command) do
    GenServer.call(pid, msg, timeout)
  catch
    :exit, {:timeout, _} ->
      if stage == :closing do
        send(pid, :close_timeout)
        :ok
      else
        GenServer.cast(pid, :cancel)
        Error.fail(:timeout, Atom.to_string(stage))
      end

    :exit, _ ->
      closed()
  end

  defp closed, do: Error.fail(:closed, "call ended")

  @impl true
  def init(owner), do: {:ok, %__MODULE__{owner: Process.monitor(owner)}}

  @impl true
  def handle_call({:open, client, method, first, opts}, from, s) do
    with {:ok, stream, token} <- Client.open(client, method),
         {:ok, started} <- write(stream, first) do
      pid = self()
      reader = spawn_monitor(fn -> Reader.run(pid, started, token) end)

      {:noreply,
       %{
         s
         | stream: started,
           reader: reader,
           opening: from,
           expected: opts[:expected],
           config: Configuration.new(first),
           connection: Process.monitor(Client.connection(client))
       }}
    else
      {:error, _} = failure -> {:stop, :normal, failure, s}
    end
  end

  def handle_call({:subscribe, tag}, {who, _}, %{phase: :open} = s),
    do: {:reply, :ok, %{s | subscriber: {who, tag}}}

  def handle_call({:subscribe, _}, _, s), do: {:reply, {:ended, s.reason}, s}
  def handle_call(:admit, _, %{phase: :open} = s), do: {:reply, :ok, %{s | subscriber: nil}}
  def handle_call(:admit, _, s), do: {:reply, {:ended, s.reason}, s}
  def handle_call(:next, from, s), do: next(from, s)
  def handle_call({:close, _}, _, %{phase: :ended} = s), do: {:reply, :ok, s}

  def handle_call({:close, _}, from, %{phase: phase} = s) when phase in [:closing, :draining],
    do: {:noreply, %{s | closers: [from | s.closers]}}

  def handle_call(_, _, %{phase: :ended} = s), do: {:reply, closed(), s}
  def handle_call({:event, e}, _, %{phase: :opening} = s), do: opened(s, e)

  def handle_call({:event, _}, _, %{phase: :draining} = s), do: {:reply, :ok, s}

  def handle_call({:event, e}, _, s) do
    {state, event} = observe(s, e)
    state = state |> resolve(event) |> enqueue(event)
    {:reply, :ok, advance(state)}
  end

  def handle_call(_, _, %{phase: :draining} = s), do: {:reply, closed(), s}
  def handle_call(_, _, %{phase: :closing} = s), do: {:reply, closed(), s}

  def handle_call({:close, last}, from, s) do
    s = %{s | config: Configuration.finish(s.config, closed())}

    case write(s.stream, last) do
      {:ok, stream} ->
        if is_nil(last), do: GRPC.Stub.end_stream(stream)
        {:noreply, %{s | phase: :closing, closers: [from]}}

      {:error, _} ->
        {:reply, :ok, finish(s, nil)}
    end
  end

  def handle_call({:write, %{msg: {:session_update, _}} = msg}, from, s) do
    {:noreply, advance(%{s | config: Configuration.request(s.config, from, msg)})}
  end

  def handle_call({:write, %{msg: {:audio_append, %{pcm16: data, sample_rate: rate}}}}, _, s)
      when not is_binary(data) or byte_size(data) == 0 or rem(byte_size(data), 2) != 0 or
             byte_size(data) > div(s.rate * 2, 5) or (rate != 0 and rate != s.rate) do
    {:reply, {:invalid, "expected up to 200 ms of complete PCM16 at the session rate"}, s}
  end

  def handle_call({:write, msg}, _, s) do
    case write(s.stream, msg) do
      {:ok, stream} -> {:reply, :ok, %{s | stream: stream}}
      error -> {:reply, error, finish(s, error)}
    end
  end

  def handle_call({:start, msg, id, timeout}, from, s) do
    if Map.has_key?(s.pending, id) do
      {:reply, {:invalid, "generation already pending"}, s}
    else
      start_response(s, msg, id, {from, timeout})
    end
  end

  defp observe(s, {:closed, %{reason: reason}} = event) do
    notify_end(s.subscriber, reason)
    config = Configuration.finish(s.config, closed())
    Process.send_after(self(), :close_timeout, @close_timeout)
    s = settle_starts(s, closed())
    {%{s | reason: reason, subscriber: nil, phase: :draining, config: config}, event}
  end

  defp observe(s, event) do
    {config, decoded} = Configuration.observe(s.config, event)

    rate =
      case decoded do
        {:session_created, m} -> m.sample_rate
        _ -> s.rate
      end

    {%{s | config: config, rate: rate}, decoded}
  end

  defp advance(%{phase: :open} = s) do
    case Configuration.take(s.config) do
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

  defp start_response(s, msg, id, {from, timeout}) do
    timer = Process.send_after(self(), {:expired, id, from}, timeout)

    case write(s.stream, msg) do
      {:ok, stream} ->
        {:noreply, %{s | stream: stream, pending: Map.put(s.pending, id, {from, timer})}}

      error ->
        {:reply, error, finish(s, error)}
    end
  end

  defp write(stream, nil), do: {:ok, stream}

  defp write(stream, msg) do
    next = %GRPC.Client.Stream{} = GRPC.Stub.send_request(stream, msg)
    {:ok, next}
  rescue
    _ -> closed()
  catch
    :exit, _ -> closed()
  end

  defp opened(s, {kind, m}) when kind in [:error, :signaling_error] do
    error = struct(Error, Map.put(m, :kind, :rejected))
    {:stop, :normal, :ok, finish(s, {:error, error})}
  end

  defp opened(s, {kind, _} = event) do
    if kind == s.expected do
      GenServer.reply(s.opening, {:ok, self()})
      {s, event} = observe(s, event)
      state = %{s | phase: :open, opening: nil}
      {:reply, :ok, if(kind == :ready, do: state, else: enqueue(state, event))}
    else
      {:stop, :normal, :ok, finish(s, Error.fail(:protocol, "unexpected first event"))}
    end
  end

  defp next(from, s) do
    case :queue.out(s.queue) do
      {{:value, event}, queue} -> {:reply, event, %{s | queue: queue}}
      {:empty, _} when s.phase == :ended -> {:stop, :normal, s.terminal || :end, s}
      {:empty, _} when is_nil(s.waiting) -> {:noreply, %{s | waiting: from}}
      _ -> {:reply, Error.fail(:closed, "event reader already waiting"), s}
    end
  end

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

  defp resolve(s, {kind, %{generation_id: id} = m}) when kind in [:response_created, :error] do
    case Map.pop(s.pending, id) do
      {nil, _} ->
        s

      {{from, timer}, pending} ->
        Process.cancel_timer(timer)
        GenServer.reply(from, if(kind == :error, do: {:rejected, m}, else: {:accepted, m}))
        %{s | pending: pending}
    end
  end

  defp resolve(s, _), do: s

  @impl true
  def handle_info({:expired, id, from}, s) do
    case s.pending[id] do
      {^from, _} ->
        GenServer.reply(
          from,
          {:error, %Error{kind: :timeout, message: "response start", generation_id: id}}
        )

        {:noreply, %{s | pending: Map.delete(s.pending, id)}}

      _ ->
        {:noreply, s}
    end
  end

  def handle_info(:close_timeout, %{phase: :draining} = s) do
    cancel(s)
    {:noreply, finish(%{s | reader: nil}, nil)}
  end

  def handle_info(:close_timeout, %{phase: :closing} = s),
    do: {:noreply, finish(s, closed())}

  def handle_info(:close_timeout, s), do: {:noreply, s}

  def handle_info({:DOWN, ref, _, _, _}, %{owner: ref} = s), do: handle_cast(:cancel, s)

  def handle_info({:DOWN, ref, _, _, _}, %{connection: ref} = s) do
    {:noreply, finish(s, Error.fail(:closed, "channel closed"))}
  end

  def handle_info({:DOWN, _, _, _, :normal}, s), do: {:noreply, finish(s, nil)}
  def handle_info({:DOWN, _, _, _, _}, s), do: {:noreply, finish(s, closed())}
  def handle_info({:error, _} = failure, s), do: {:noreply, finish(s, failure)}

  @impl true
  def handle_cast(:cancel, s) do
    cancel(s)
    {:stop, :normal, finish(%{s | reader: nil}, Error.fail(:closed, "stream interrupted"))}
  end

  defp finish(%{phase: :ended} = s, _), do: s

  defp finish(s, failure) do
    notify_end(s.subscriber, s.reason)
    if s.connection, do: Process.demonitor(s.connection, [:flush])
    s = %{s | config: Configuration.finish(s.config, failure || closed())}
    if s.opening, do: GenServer.reply(s.opening, failure || closed())
    if s.waiting, do: GenServer.reply(s.waiting, failure || :end)
    Enum.each(s.closers, &GenServer.reply(&1, :ok))

    s = settle_starts(s, failure || closed())

    if interrupted?(s, failure), do: cancel(s)

    %{
      s
      | phase: :ended,
        terminal: failure,
        subscriber: nil,
        connection: nil,
        stream: nil,
        reader: nil,
        waiting: nil,
        opening: nil,
        closers: []
    }
  end

  defp settle_starts(s, failure) do
    Enum.each(s.pending, fn {_, {from, timer}} ->
      Process.cancel_timer(timer)
      GenServer.reply(from, failure)
    end)

    %{s | pending: %{}}
  end

  defp notify_end(nil, _), do: :ok
  defp notify_end({who, tag}, reason), do: send(who, {tag, reason})

  defp interrupted?(%{reader: {pid, _}}, failure), do: failure != nil and Process.alive?(pid)
  defp interrupted?(_, _), do: false

  defp cancel(%{reader: {pid, _}, stream: stream}) do
    Process.exit(pid, :shutdown)
    GRPC.Stub.cancel(stream)
  rescue
    _ -> :ok
  catch
    :exit, _ -> :ok
  end

  defp cancel(_), do: :ok
end
