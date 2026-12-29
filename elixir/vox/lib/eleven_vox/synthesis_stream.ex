defmodule ElevenVox.SynthesisStream do
  @moduledoc false
  alias ElevenVox.{Client, Error, Outcome, StreamChannel}

  @doc "Read one item per demand and interrupt blocked reads when the client closes or the stream's transport crashes."
  def stream(client, open, decode) do
    Stream.resource(fn -> start(client, open, decode) end, &next/1, &stop/1)
  end

  defp start(client, open, decode) do
    owner = self()
    ref = make_ref()
    channel = Client.watch(client)

    {pid, reader} =
      spawn_monitor(fn ->
        monitor = Process.monitor(owner)

        receive do
          {^ref, guard} -> run(guard, {owner, monitor, ref}, open, decode)
          {:DOWN, ^monitor, _, _, _} -> :ok
        end
      end)

    guard = spawn(fn -> guard(client, owner, pid) end)
    send(pid, {ref, guard})
    %{channel: channel, reader: reader, guard: guard, pid: pid, ref: ref}
  end

  defp run(guard, recipient, open, decode) do
    ref = Process.monitor(guard)

    receive do
      {^guard, {:ok, private}} ->
        case StreamChannel.open(private, open) do
          {:ok, items} -> Enum.each(items, fn item -> deliver(recipient, decode.(item)) end)
          failure -> deliver(recipient, failure)
        end

      {^guard, failure} ->
        deliver(recipient, failure)

      {:DOWN, ^ref, _, _, _} ->
        deliver(recipient, Error.fail(:closed, "channel closed"))
    end
  end

  defp guard(client, owner, reader) do
    read = Process.monitor(reader)
    caller = Process.monitor(owner)
    channel = Client.watch(client)
    result = StreamChannel.connect(client)
    send(reader, {self(), result})

    with {:ok, private} <- result do
      transport = StreamChannel.watch(private)

      try do
        await_end(transport, [caller, channel, read])
      after
        StreamChannel.close(private)
        Process.exit(reader, :kill)
      end
    end
  end

  defp await_end(transport, watched) do
    receive do
      :stop ->
        :ok

      {:DOWN, ^transport, _, _, reason} ->
        if StreamChannel.stranded?(reason), do: :ok, else: await_end(transport, watched)

      {:DOWN, watch, _, _, _} ->
        if watch in watched, do: :ok, else: await_end(transport, watched)
    end
  end

  defp deliver({owner, monitor, ref}, item) do
    receive do
      {^ref, :next} -> send(owner, {ref, item})
      {:DOWN, ^monitor, _, _, _} -> exit(:normal)
    end
  end

  defp next(:done), do: {:halt, :done}

  defp next(%{channel: channel, reader: reader, ref: ref} = s) do
    send(s.pid, {ref, :next})

    receive do
      {^ref, {:error, _} = failure} ->
        last(s, failure)

      {^ref, value} ->
        {[value], s}

      {:DOWN, ^reader, _, _, :normal} ->
        {:halt, s}

      {:DOWN, ^channel, _, _, _} ->
        last(s, Error.fail(:closed, "channel closed"))

      {:DOWN, ^reader, _, _, _} ->
        last(s, Outcome.interrupted())
    end
  end

  defp last(s, failure) do
    stop(s)
    {[failure], :done}
  end

  defp stop(:done), do: :ok

  defp stop(s) do
    send(s.guard, :stop)
    Process.demonitor(s.reader, [:flush])
    Process.demonitor(s.channel, [:flush])
  end
end
