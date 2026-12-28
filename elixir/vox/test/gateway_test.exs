defmodule ElevenVox.GatewayTest do
  use ExUnit.Case, async: true
  alias ElevenVox.Gateway.Socket

  setup do
    {_, url} = ElevenVox.Fake.start(self())
    {:ok, client} = ElevenVox.connect(url, fn -> "service" end)
    on_exit(fn -> ElevenVox.close(client) end)
    %{client: client, request: Plug.Conn.assign(Plug.Test.conn(:get, "/talk"), :owner, :test)}
  end

  test "configure before ready, correlate SDP, signal ICE and close", opts do
    hook = fn req, call ->
      assert req.request_path == "/talk"
      assert req.assigns.owner == :test
      ElevenVox.configure(call, language: "fr")
    end

    assert {:push, {:text, ready}, s} = upgrade(opts, hook)
    assert Jason.decode!(ready)["data"]["session"]["sessionId"] == "room"
    assert_receive {:vox_event, _, {:attached, _}} = attached, 1000
    assert {:ok, ^s} = Socket.handle_info(attached, s)
    assert_receive {:headers, "CreateSession", "Bearer service"}
    assert_receive {:request, "CreateSession", %{browser_events: true}}
    assert_receive {:headers, "Control", "Bearer service"}
    assert_receive {:request, _, %{msg: {:session_update, %{language: "fr"}}}}, 500
    {created, s} = reply(s)
    assert created["type"] == "session.created"
    assert created["data"]["session"]["speech_context"] == false
    {:ok, s} = command(s, "rtc.offer", %{generation: 2, offer: %{type: "offer", sdp: "test"}})
    {answer, s} = reply(s)

    assert %{
             "type" => "rtc.answer",
             "id" => "req",
             "data" => %{"generation" => 2, "answer" => %{"sdp" => "test"}}
           } = answer

    {:ok, s} =
      command(s, "rtc.ice_candidate", %{
        generation: 2,
        candidate: %{candidate: "ice", sdpMid: "m"}
      })

    {ice, s} = reply(s)
    assert ice["data"]["candidate"]["sdpMid"] == "m"
    {:ok, s} = command(s, "rtc.ice_candidate", %{generation: 2, candidate: nil})
    {done, s} = reply(s)
    assert done["data"] == %{"candidate" => nil, "generation" => 2, "session_id" => "room"}
    assert {:stop, :normal, _} = command(s, "rtc.close", %{reason: "end"})
    assert_receive {:request, _, %{msg: {:close, %{reason: "end"}}}}
  end

  test "a hook can refuse the socket and the session before ready", opts do
    hook = fn _, _ -> {:error, "denied"} end
    assert {:stop, :normal, {1008, "denied"}, _} = Socket.init(Map.put(opts, :on_session, hook))
    assert_receive {:request, _, %{msg: {:close, %{reason: "denied"}}}}
  end

  test "a hook closing the call never signals ready", opts do
    hook = fn _, call -> ElevenVox.close(call, "expired") end
    assert {:stop, :normal, _, _} = Socket.init(Map.put(opts, :on_session, hook))
  end

  test "an ended control stream releases a blocked setup hook", opts do
    hook = fn _, call ->
      ElevenVox.close(call, "expired")
      Process.sleep(:infinity)
    end

    task = Task.async(fn -> Socket.init(Map.put(opts, :on_session, hook)) end)

    assert {:ok, {:stop, :normal, {1000, "expired"}, _}} =
             Task.yield(task, 1500) || Task.shutdown(task, :brutal_kill)
  end

  test "typed close interrupts hook without waiting for trailers", opts do
    hook = fn _, call -> ElevenVox.configure(call, voice: "expire") end
    task = Task.async(fn -> Socket.init(Map.put(opts, :on_session, hook)) end)

    assert {:ok, {:stop, :normal, {1000, "expired"}, _}} =
             Task.yield(task, 1000) || Task.shutdown(task, :brutal_kill)
  end

  defp upgrade(opts, hook) do
    conn =
      %{opts.request | req_headers: [{"host", "localhost"} | opts.request.req_headers]}
      |> Plug.Conn.put_req_header("connection", "Upgrade")
      |> Plug.Conn.put_req_header("upgrade", "websocket")
      |> Plug.Conn.put_req_header(
        "sec-websocket-key",
        Base.encode64(:crypto.strong_rand_bytes(16))
      )
      |> Plug.Conn.put_req_header("sec-websocket-version", "13")

    config = ElevenVox.Gateway.init(path: "/talk", client: opts.client, on_session: hook)
    assert %{state: :upgraded} = ElevenVox.Gateway.call(conn, config)
    assert_receive {_, :upgrade, {:websocket, {Socket, state, settings}}}
    assert settings[:max_frame_size] == 262_144
    Socket.init(state)
  end

  defp command(s, type, data) do
    Socket.handle_in({Jason.encode!(%{type: type, id: "req", data: data}), opcode: :text}, s)
  end

  defp reply(s) do
    assert_receive {:vox_event, _, _} = message, 1000
    assert {:push, {:text, text}, next} = Socket.handle_info(message, s)
    {Jason.decode!(text), next}
  end
end
