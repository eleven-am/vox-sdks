defmodule ElevenVox.Client do
  @moduledoc false
  @token_timeout 10_000
  alias ElevenVox.{Error, Outcome}
  @derive {Inspect, except: [:channel, :source]}
  @enforce_keys [:channel, :source, :lifetime]
  defstruct [:channel, :source, :endpoint, :lifetime]

  @doc "The failure for work interrupted or refused by closing the client."
  def closed, do: Error.fail(:closed, "channel closed")

  @doc """
  Connect to an origin using system roots. Only loopback permits no source.

  Raises `ArgumentError` for a malformed origin, a missing token source on a remote
  origin, or when grpc's connection pool is enabled (`config :grpc, pool_enabled: true`),
  because the pool replaces the per-stream transport the SDK watches.

  The returned client owns a lifetime process that lives until `close/1`. Sessions and
  synthesis streams monitor it to learn that the client was closed.
  """
  def connect(endpoint, source) do
    unless is_binary(endpoint) and String.valid?(endpoint),
      do: raise(ArgumentError, "expected a Vox origin")

    url =
      case URI.new(endpoint) do
        {:ok, origin} -> origin
        {:error, _} -> raise ArgumentError, "expected a Vox origin"
      end

    validate!(url, source)

    with {:ok, channel} <- dial(endpoint, url) do
      lifetime = spawn(fn -> Process.sleep(:infinity) end)
      {:ok, %__MODULE__{channel: channel, source: source, endpoint: endpoint, lifetime: lifetime}}
    end
  end

  @doc "Open the private connection for one stream at the client’s origin."
  def dial(%__MODULE__{endpoint: endpoint}), do: dial(endpoint, URI.parse(endpoint))

  defp dial(endpoint, url) do
    options = [adapter: GRPC.Client.Adapters.Mint, codec: ElevenVox.Codec] ++ tls(url.scheme)

    address =
      if String.contains?(url.host, ":"),
        do: "ipv6:[#{url.host}]:#{url.port}",
        else: endpoint

    case GRPC.Stub.connect(address, options) do
      {:ok, channel} -> {:ok, channel}
      {:error, reason} -> Outcome.connect_failed(reason)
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

    if Application.get_env(:grpc, :pool_enabled),
      do: raise(ArgumentError, "ElevenVox requires config :grpc, pool_enabled: false")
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

  @doc "Monitor the client's lifetime. The monitor fires with `:DOWN` once the client is closed."
  def watch(%__MODULE__{lifetime: lifetime}), do: Process.monitor(lifetime)

  @doc "Fail with a closed error once `close/1` has ended the client's lifetime."
  def ensure_open(%__MODULE__{lifetime: lifetime}),
    do: if(Process.alive?(lifetime), do: :ok, else: closed())

  @doc "Close a grpc channel and its connection manager. Closing a closed channel succeeds."
  def disconnect(channel) do
    case GRPC.Stub.disconnect(channel) do
      {:ok, _} -> :ok
      {:error, error} -> Outcome.result({:error, error}, nil)
    end
  catch
    :exit, {why, _} when why in [:noproc, :normal] -> :ok
  end

  @doc """
  End the client lifetime before disconnecting the shared channel.
  Open sessions and streams see the lifetime end. After this returns every check
  reports the client closed.
  """
  def close(%__MODULE__{channel: channel, lifetime: lifetime}) do
    monitor = Process.monitor(lifetime)
    Process.exit(lifetime, :shutdown)

    receive do
      {:DOWN, ^monitor, _, _, _} -> disconnect(channel)
    end
  end

  @doc "Start an authorized unary RPC, translating transport failures."
  def request(client, method, message) do
    ElevenVox.Arguments.encode!(message)

    with :ok <- ensure_open(client),
         {:ok, token} <- authorize(client.source) do
      unary(client, fn ->
        Outcome.call(
          fn -> client.channel |> method.(message, metadata(token)) |> Outcome.result(token) end,
          token,
          "request"
        )
      end)
    end
  end

  defp unary(client, invoke) do
    lifetime = watch(client)

    try do
      with :ok <- ensure_open(client) do
        {worker, monitor} = start_worker(invoke)
        await_reply(client, lifetime, worker, monitor)
      end
    after
      Process.demonitor(lifetime, [:flush])
    end
  end

  defp start_worker(invoke) do
    callers = [self() | Process.get(:"$callers", [])]
    metadata = :logger.get_process_metadata()

    spawn_monitor(fn ->
      Process.put(:"$callers", callers)
      if is_map(metadata), do: :logger.set_process_metadata(metadata)
      exit({:shutdown, worker_result(invoke)})
    end)
  end

  defp worker_result(invoke) do
    {:reply, invoke.()}
  catch
    kind, reason -> {:raised, kind, reason, __STACKTRACE__}
  end

  defp await_reply(client, lifetime, worker, monitor) do
    receive do
      {:DOWN, ^lifetime, :process, _, _} ->
        Process.exit(worker, :kill)
        Process.demonitor(monitor, [:flush])
        closed()

      {:DOWN, ^monitor, :process, _, {:shutdown, {:raised, kind, reason, stack}}} ->
        :erlang.raise(kind, reason, stack)

      {:DOWN, ^monitor, :process, _, {:shutdown, {:reply, reply}}} ->
        with :ok <- ensure_open(client), do: reply

      {:DOWN, ^monitor, :process, _, _} ->
        Outcome.interrupted()
    end
  end

  @doc "The request options for a bearer, or none when the client has no token source."
  def metadata(nil), do: []
  def metadata(token), do: [metadata: %{"authorization" => "Bearer " <> token}]

  @doc "Resolve a fresh bearer from the token source. A nil source needs none."
  def authorize(nil), do: {:ok, nil}

  def authorize(source) do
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
