defmodule ElevenVox.Fake do
  @moduledoc "Small in-process HTTP/2 gRPC test server for the generated Vox messages."
  import Bitwise

  @doc "Serve loopback connections and report each request to the test process."
  def start(owner, overrides \\ %{}) do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(listener)

    pid =
      spawn_link(fn -> accept(listener, owner, overrides) end)

    {pid, "http://127.0.0.1:#{port}"}
  end

  defp accept(listener, owner, overrides) do
    with {:ok, socket} <- :gen_tcp.accept(listener) do
      spawn_link(fn -> accept(listener, owner, overrides) end)

      with {:ok, "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"} <- :gen_tcp.recv(socket, 24) do
        frame(socket, {4, 0, 0}, <<>>)
        loop(socket, %{table: HPAX.new(4096), paths: %{}, owner: owner, overrides: overrides})
        send(owner, {:disconnected, self()})
      end
    end
  end

  defp loop(socket, state) do
    with {:ok, <<size::24, type, flags, _::1, id::31>>} <- :gen_tcp.recv(socket, 9),
         {:ok, data} <- read(socket, size) do
      loop(socket, handle(socket, {type, flags, id, data}, state))
    end
  end

  defp read(_, 0), do: {:ok, <<>>}
  defp read(socket, size), do: :gen_tcp.recv(socket, size)

  defp handle(socket, {4, 0, 0, _}, state) do
    frame(socket, {4, 1, 0}, <<>>)
    state
  end

  defp handle(socket, {1, _, id, data}, state) do
    {:ok, headers, table} = HPAX.decode(data, state.table)
    metadata = Map.new(headers)
    path = metadata[":path"] |> String.split("/") |> List.last()
    send(state.owner, {:connection, path, self()})
    send(state.owner, {:headers, path, metadata["authorization"]})
    headers(socket, id, 4, [{":status", "200"}, {"content-type", "application/grpc"}])
    %{state | table: table, paths: Map.put(state.paths, id, path)}
  end

  defp handle(socket, {0, flags, id, data}, state) do
    path = state.paths[id]
    status = request(socket, id, {path, data}, state)

    cond do
      status == :drop -> :gen_tcp.close(socket)
      status == :hold -> :ok
      is_integer(status) -> headers(socket, id, 5, [{"grpc-status", to_string(status)}])
      status == :done or (flags &&& 1) == 1 -> headers(socket, id, 5, [{"grpc-status", "0"}])
      true -> :ok
    end

    state
  end

  defp handle(_, _, state), do: state

  defp request(_, _, {"Synthesize", <<>>}, _), do: :hold
  defp request(_, _, {_, <<>>}, _), do: :done

  defp request(socket, id, {path, <<0, n::32, body::binary-size(n)>>}, state) do
    {type, reply} = Map.fetch!(ElevenVox.Fixtures.routes(), path)
    msg = type.decode(body)
    send(state.owner, {:request, path, msg})
    {frames, status} = Map.get(state.overrides, path, reply).(msg)

    Enum.each(frames, fn value ->
      bytes = encode(value)
      frame(socket, {0, 0, id}, <<0, byte_size(bytes)::32, bytes::binary>>)
    end)

    status
  end

  defp headers(socket, id, flags, list) do
    {data, _} = HPAX.encode(:no_store, list, HPAX.new(4096))
    frame(socket, {1, flags, id}, IO.iodata_to_binary(data))
  end

  defp encode({:raw, bytes}), do: bytes
  defp encode(value), do: Protobuf.encode(value)

  defp frame(socket, {type, flags, id}, data) do
    :gen_tcp.send(socket, <<byte_size(data)::24, type, flags, 0::1, id::31, data::binary>>)
  end
end
