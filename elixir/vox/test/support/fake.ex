defmodule ElevenVox.Fake do
  @moduledoc "Small in-process HTTP/2 gRPC test server for the generated Vox messages."
  import Bitwise
  @ping 6
  @goaway 7
  @ack 1

  @doc """
  Serve loopback connections and report each request to the test process. A route answers
  with frames and a status: an integer, `:done`, `:hold`, `:open`,
  `{status, message}`, `:drop` (close the socket) or `:goaway` (send GOAWAY and hold the stream until the test
  sends `:end_drain` to the pid reported by `{:draining, pid}`).
  """
  def start(owner, overrides \\ %{}) do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(listener)

    pid =
      spawn_link(fn -> accept(listener, owner, overrides) end)

    {pid, "http://127.0.0.1:#{port}"}
  end

  @doc "Answer successive calls with successive `{frames, status}` steps, repeating the last."
  def sequence(steps) do
    counter = :counters.new(1, [])

    fn _msg ->
      :counters.add(counter, 1, 1)
      Enum.at(steps, min(:counters.get(counter, 1), length(steps)) - 1)
    end
  end

  defp accept(listener, owner, overrides) do
    with {:ok, socket} <- :gen_tcp.accept(listener) do
      spawn_link(fn -> accept(listener, owner, overrides) end)

      with {:ok, "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"} <- :gen_tcp.recv(socket, 24) do
        frame(socket, {4, 0, 0}, <<>>)

        loop(socket, %{
          table: HPAX.new(4096),
          paths: %{},
          owner: owner,
          overrides: overrides,
          draining: nil,
          held: MapSet.new(),
          answered: MapSet.new()
        })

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
    frame(socket, {4, @ack, 0}, <<>>)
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
    if data == <<>>, do: send(state.owner, {:half_close, path, status})

    case status do
      :ignored ->
        state

      :hold ->
        %{state | held: MapSet.put(state.held, id)}

      :goaway ->
        goaway(socket, id)
        %{state | draining: id}

      :open when (flags &&& 1) == 0 ->
        state

      _ ->
        finish(socket, id, status)
        answered(state, id)
    end
  end

  defp handle(socket, {@ping, flags, 0, _}, %{draining: id} = state)
       when id != nil and (flags &&& @ack) == @ack do
    send(state.owner, {:draining, self()})

    receive do
      :end_drain -> finish(socket, id, :done)
    end

    answered(%{state | draining: nil}, id)
  end

  defp handle(_, _, state), do: state

  defp goaway(socket, id) do
    :gen_tcp.send(socket, [
      encode_frame({@goaway, 0, 0}, <<0::1, id::31, 0::32>>),
      encode_frame({@ping, 0, 0}, <<0::64>>)
    ])
  end

  defp request(_, id, {_, <<>>}, state) do
    cond do
      MapSet.member?(state.answered, id) -> :ignored
      state.draining == id or MapSet.member?(state.held, id) -> :hold
      true -> :done
    end
  end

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

  defp answered(state, id), do: %{state | answered: MapSet.put(state.answered, id)}

  defp finish(socket, _, :drop), do: :gen_tcp.shutdown(socket, :write)
  defp finish(socket, id, status) when status in [:open, :done], do: finish(socket, id, 0)

  defp finish(socket, id, status) when is_integer(status),
    do: headers(socket, id, 5, [{"grpc-status", to_string(status)}])

  defp finish(socket, id, {status, message}),
    do: headers(socket, id, 5, [{"grpc-status", to_string(status)}, {"grpc-message", message}])

  defp headers(socket, id, flags, list) do
    {data, _} = HPAX.encode(:no_store, list, HPAX.new(4096))
    frame(socket, {1, flags, id}, IO.iodata_to_binary(data))
  end

  defp encode({:raw, bytes}), do: bytes
  defp encode(value), do: Protobuf.encode(value)

  defp frame(socket, header, data), do: :gen_tcp.send(socket, encode_frame(header, data))

  defp encode_frame({type, flags, id}, data),
    do: <<byte_size(data)::24, type, flags, 0::1, id::31, data::binary>>
end
