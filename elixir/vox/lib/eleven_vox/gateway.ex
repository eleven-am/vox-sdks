defmodule ElevenVox.Gateway do
  @moduledoc "Mount behind application authentication. on_session receives the HTTP request and attached RTC call before ready."
  @behaviour Plug

  @default_path "/api/vox/rtc"
  @max_frame_bytes 256 * 1024

  @impl true
  def init(opts) do
    config =
      opts
      |> ElevenVox.Arguments.options!([:client, :on_session, path: @default_path])
      |> Map.new()

    unless match?(%ElevenVox.Client{}, config[:client]),
      do: raise(ArgumentError, "expected a Vox client")

    unless is_binary(config.path) and String.starts_with?(config.path, "/"),
      do: raise(ArgumentError, "expected an absolute gateway path")

    if Map.has_key?(config, :on_session) and not is_function(config.on_session, 2),
      do: raise(ArgumentError, "on_session must take a request and call")

    config
  end

  @impl true
  def call(%Plug.Conn{request_path: path} = conn, %{path: path} = opts) do
    WebSockAdapter.upgrade(conn, ElevenVox.Gateway.Socket, Map.put(opts, :request, conn),
      timeout: :infinity,
      max_frame_size: @max_frame_bytes
    )
  end

  def call(conn, _), do: conn
end
