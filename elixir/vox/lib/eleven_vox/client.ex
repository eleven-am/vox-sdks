defmodule ElevenVox.Client do
  @moduledoc false
  @token_timeout 10_000
  @typedoc "Opaque connection returned by ElevenVox.connect/2."
  @opaque t :: %__MODULE__{}
  alias ElevenVox.Error
  @derive {Inspect, except: [:channel, :source]}
  @enforce_keys [:channel, :source]
  defstruct [:channel, :source, :endpoint]

  @doc "Connect to an origin using system roots. Only loopback permits no source."
  def connect(endpoint, source) do
    unless is_binary(endpoint) and String.valid?(endpoint),
      do: raise(ArgumentError, "expected a Vox origin")

    url =
      case URI.new(endpoint) do
        {:ok, origin} -> origin
        {:error, _} -> raise ArgumentError, "expected a Vox origin"
      end

    validate!(url, source)
    options = [adapter: GRPC.Client.Adapters.Mint, codec: ElevenVox.Codec] ++ tls(url.scheme)

    address =
      if String.contains?(url.host, ":"),
        do: "ipv6:[#{url.host}]:#{url.port}",
        else: endpoint

    connection = Task.async(fn -> GRPC.Stub.connect(address, options) end)

    case Task.await(connection, :infinity) do
      {:ok, ch} -> {:ok, %__MODULE__{channel: ch, source: source, endpoint: endpoint}}
      {:error, reason} -> Error.rpc(reason, nil)
    end
  end

  defp validate!(url, source) do
    unless url.scheme in ["http", "https"] and url.host not in [nil, ""] and
             url.path in [nil, "", "/"] and is_nil(url.userinfo || url.query || url.fragment) do
      raise ArgumentError, "expected a Vox origin"
    end

    unless is_function(source, 0) or (is_nil(source) and local?(url.host)) do
      raise ArgumentError, "a remote Vox requires a token source"
    end
  end

  defp local?("localhost"), do: true

  defp local?(host) do
    case :inet.parse_address(to_charlist(host)) do
      {:ok, {127, _, _, _}} -> true
      {:ok, {0, 0, 0, 0, 0, 0, 0, 1}} -> true
      _ -> false
    end
  end

  defp tls("http"), do: []

  defp tls("https"),
    do: [
      cred: GRPC.Credential.new(ssl: [verify: :verify_peer, cacerts: :public_key.cacerts_get()])
    ]

  @doc "Isolate the grpc 1.0.2 Mint adapter payload used to monitor stream cancellation."
  def connection(%__MODULE__{channel: %{adapter_payload: %{conn_pid: pid}}}), do: pid

  @doc "Give a stream its own connection so cancellation cannot race completed requests on the shared Mint channel."
  def isolate(client) do
    if Process.alive?(connection(client)),
      do: connect(client.endpoint, client.source),
      else: Error.fail(:closed, "channel closed")
  end

  @doc "Stop a stranded Mint worker using the private grpc 1.0.2 stream.payload.stream_response_pid field."
  def stop_response(%GRPC.Client.Stream{payload: %{stream_response_pid: pid}}) when is_pid(pid) do
    if Process.alive?(pid) do
      Process.unlink(pid)
      Process.exit(pid, :shutdown)
    end

    :ok
  end

  @doc "Close the shared channel, interrupting active calls."
  def close(%__MODULE__{channel: ch}) do
    case GRPC.Stub.disconnect(ch) do
      {:ok, _} -> :ok
      {:error, e} -> Error.rpc(e, nil)
    end
  catch
    :exit, {why, _} when why in [:noproc, :normal] -> :ok
  end

  @doc "Start an authorized unary RPC, translating transport failures."
  def request(client, method, message) do
    ElevenVox.Arguments.encode!(message)

    with {:ok, token} <- resolve(client.source) do
      method.(client.channel, message, options(token)) |> result(token)
    end
  catch
    :exit, _ -> Error.fail(:closed, "channel closed")
  end

  @doc "Authorize and open a server or bidirectional stream."
  def open(client, method) do
    with {:ok, token} <- resolve(client.source) do
      case method.(client.channel, Keyword.put(options(token), :timeout, :infinity)) do
        {:error, e} -> result({:error, e}, token)
        {:ok, items} -> {:ok, Stream.map(items, &result(&1, token))}
        %GRPC.Client.Stream{} = stream -> {:ok, stream, token}
      end
    end
  catch
    :exit, _ -> Error.fail(:closed, "channel closed")
  end

  defp options(nil), do: []
  defp options(token), do: [metadata: %{"authorization" => "Bearer " <> token}]

  @doc "Translate one gRPC response, redacting sensitive diagnostics."
  def result({:ok, %Error{} = error}, _), do: {:error, error}
  def result({:ok, _} = ok, _), do: ok
  def result({:error, %{status: _} = e}, token), do: Error.rpc(e, token)
  def result({:error, _}, _), do: Error.fail(:closed, "stream interrupted")

  defp resolve(nil), do: {:ok, nil}

  defp resolve(source) do
    source.() |> token()
  rescue
    e -> Error.fail(:token_unavailable, "token unavailable", e)
  catch
    :exit, cause -> Error.fail(:token_unavailable, "token unavailable", cause)
  end

  defp token(%Task{} = task), do: task |> Task.await(@token_timeout) |> token()
  defp token({:error, cause}), do: Error.fail(:token_unavailable, "token unavailable", cause)
  defp token({:ok, value}), do: token(value)

  defp token(value) when is_binary(value) do
    if Regex.match?(~r/\A[!-~]+\z/, value), do: {:ok, value}, else: token(:invalid)
  end

  defp token(_), do: Error.fail(:invalid_token, "expected visible ASCII")
end
