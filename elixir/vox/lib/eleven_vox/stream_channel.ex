defmodule ElevenVox.StreamChannel do
  @moduledoc """
  One stream's private grpc connection.

  Each session or synthesis stream dials its own connection, so a drop or GOAWAY on one
  call cannot fail another, and disconnecting it ends the stream's HTTP/2 stream and
  transport. The SDK opens exactly one stream on the connection straight away, so the
  transport recorded at connect time is the stream's transport for its whole life.

  The connection does not reconnect for the stream. When the transport drops, grpc ends
  the response with its UNAVAILABLE status before the transport stops with reason
  `:normal`; only an abnormal transport exit can leave a reader blocked
  (see `stranded?/1`). If grpc's own connection manager crashes, it stops the transport
  with `:normal` and ends no response, and the call ends only by close, cancel or owner
  exit. grpc gives no public signal for that case.
  """
  alias ElevenVox.{Client, Outcome}

  @enforce_keys [:channel, :source, :transport]
  defstruct [:channel, :source, :transport]

  @typedoc "A private connection and the transport process that serves its one stream."
  @type t :: %__MODULE__{channel: %GRPC.Channel{}, source: (-> term()) | nil, transport: pid()}

  @doc """
  Dial a private connection for one stream, failing `:closed` once the client was closed.

  Reads the private grpc field `adapter_payload.conn_pid` of the returned channel: grpc 1.1
  has no public accessor for a channel's transport process, and its Stub, Connection and
  Pool modules read the same field. The channel is the connection's fresh first snapshot.
  """
  def connect(client) do
    with :ok <- Client.ensure_open(client),
         {:ok, channel} <- Client.dial(client) do
      case channel do
        %{adapter_payload: %{conn_pid: pid}} when is_pid(pid) ->
          {:ok, %__MODULE__{channel: channel, source: client.source, transport: pid}}

        _ ->
          Client.disconnect(channel)
          Outcome.connect_failed(:no_transport)
      end
    end
  end

  @doc """
  Authorize and open a server or bidirectional stream. A server stream returns its
  translated items. A bidirectional stream returns the stream and the bearer used.
  """
  def open(%__MODULE__{channel: channel, source: source}, method) do
    with {:ok, token} <- Client.authorize(source) do
      options = Keyword.put(Client.metadata(token), :timeout, :infinity)
      Outcome.call(fn -> channel |> method.(options) |> opened(token) end, token, "opening")
    end
  end

  defp opened({:ok, items}, token), do: {:ok, Stream.map(items, &Outcome.result(&1, token))}
  defp opened(%GRPC.Client.Stream{} = stream, token), do: {:ok, stream, token}
  defp opened({:error, _} = failure, token), do: Outcome.result(failure, token)

  @doc "Monitor the stream's transport process."
  def watch(%__MODULE__{transport: transport}), do: Process.monitor(transport)

  @doc """
  Whether a transport exit can leave the stream's reader blocked. A `:normal` exit follows
  the end of every response, so the reader reports its own outcome. Any other reason may not.
  """
  def stranded?(reason), do: reason != :normal

  @doc """
  Stop a response worker nobody will read. Reads the private grpc field
  `payload.stream_response_pid` of a Mint stream: `GRPC.Stub.cancel/1` marks the worker
  done but it exits only when read, and grpc has no public way to stop it.
  """
  def stop_response(%GRPC.Client.Stream{payload: %{stream_response_pid: pid}}) when is_pid(pid) do
    if Process.alive?(pid) do
      Process.unlink(pid)
      Process.exit(pid, :shutdown)
    end

    :ok
  end

  @doc "Disconnect the private connection, ending its stream and any redialed transport."
  def close(%__MODULE__{channel: channel}), do: Client.disconnect(channel)
end
