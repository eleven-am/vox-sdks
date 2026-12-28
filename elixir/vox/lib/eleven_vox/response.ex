defmodule ElevenVox.Response do
  @moduledoc false
  alias ElevenVox.Error

  @doc "Read one item per demand and interrupt blocked reads when the Mint connection exits."
  def stream(items, connection, decode) do
    Stream.resource(fn -> start(items, connection, decode) end, &next/1, &stop/1)
  end

  defp start(items, connection, decode) do
    owner = self()
    ref = make_ref()
    channel = Process.monitor(connection)

    {pid, reader} =
      spawn_monitor(fn ->
        monitor = Process.monitor(owner)
        Enum.each(items, fn item -> deliver({owner, monitor, ref}, decode.(item)) end)
      end)

    %{channel: channel, reader: reader, pid: pid, ref: ref}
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
    Process.exit(s.pid, :shutdown)
    Process.demonitor(s.reader, [:flush])
    Process.demonitor(s.channel, [:flush])
  end
end
