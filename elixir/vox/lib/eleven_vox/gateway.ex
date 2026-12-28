defmodule ElevenVox.Gateway do
  @moduledoc "Mount behind application authentication. on_session receives the HTTP request and attached RTC call before ready."
  @behaviour Plug

  @impl true
  def init(opts), do: Map.new(Keyword.put_new(opts, :path, "/api/vox/rtc"))

  @impl true
  def call(%Plug.Conn{request_path: path} = conn, %{path: path} = opts) do
    request = %{
      method: conn.method,
      path: path,
      headers: conn.req_headers,
      remote_ip: conn.remote_ip,
      query_string: conn.query_string
    }

    WebSockAdapter.upgrade(conn, ElevenVox.Gateway.Socket, Map.put(opts, :request, request),
      timeout: :infinity,
      max_frame_size: 262_144
    )
  end

  def call(conn, _), do: conn
end
