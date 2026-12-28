defmodule ElevenVox.Response do
  @moduledoc false
  alias ElevenVox.{Error, Client}

  @doc "Read one item per demand and interrupt blocked reads when the Mint connection exits."
  def stream(client, open, decode) do
    Stream.resource(fn -> start(client, open, decode) end, &next/1, &stop/1)
  end

  defp start(client, open, decode) do
    owner = self()
    ref = make_ref()
    channel = Process.monitor(Client.connection(client))

    {pid, reader} =
      spawn_monitor(fn ->
        recipient = {owner, Process.monitor(owner), ref}
        run(client, recipient, open, decode)
      end)

    %{channel: channel, reader: reader, pid: pid, ref: ref}
  end

  defp run(client, recipient, open, decode) do
    reader = self()
    {guard, ref} = spawn_monitor(fn -> guard(client, elem(recipient, 0), reader) end)

    receive do
      {^guard, {:ok, private}} ->
        case Client.open(private, open) do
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
    channel = Process.monitor(Client.connection(client))
    result = Client.connect(client.endpoint, client.source)
    send(reader, {self(), result})

    with {:ok, private} <- result do
      receive do
        {:DOWN, watch, _, _, _} when watch in [caller, channel] -> Process.exit(reader, :kill)
        {:DOWN, ^read, _, _, _} -> :ok
      end

      Client.close(private)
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

      {:DOWN, watch, _, _, _} when watch in [channel, reader] ->
        last(s, Error.fail(:closed, "stream interrupted"))
    end
  end

  defp last(s, failure) do
    stop(s)
    {[failure], :done}
  end

  defp stop(:done), do: :ok

  defp stop(s) do
    Process.exit(s.pid, :kill)
    Process.demonitor(s.reader, [:flush])
    Process.demonitor(s.channel, [:flush])
  end
end
