defmodule ElevenVox.FailuresTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V
  @unavailable GRPC.Status.unavailable()

  setup do
    {_, url} = V.Fake.start(self())
    {:ok, c} = V.connect(url)
    on_exit(fn -> V.close(c) end)
    %{client: c, url: url}
  end

  test "status survives absent grpc-message", %{client: c} do
    assert {:error, %{kind: :rpc, code: 7}} = V.synthesize_all(c, "missing-message")
  end

  test "invalid samples terminate synthesis", %{client: c} do
    {:ok, chunks} = V.synthesize(c, "malformed")
    assert %{kind: :protocol} = assert_raise(V.Error, fn -> Enum.to_list(chunks) end)
  end

  test "a disconnected stream interrupts synthesis", %{client: c} do
    assert {:error, %{kind: :rpc, code: @unavailable}} = V.synthesize_all(c, "disconnect")
  end

  test "a server drop mid-Converse ends events with rpc 14 and later commands with closed", %{
    client: c,
    url: url
  } do
    transport = [:grpc, :client, :transport, :connected]
    disconnected = [:grpc, :client, :connection, :disconnected]
    V.Probe.forward([transport, disconnected], V.Probe.target(url))
    {:ok, call} = V.converse(c)
    assert_receive {:telemetry, ^transport, %{logical_connection_ref: private}}

    reader = Task.async(fn -> assert_raise V.Error, fn -> Enum.to_list(V.events(call)) end end)

    assert {:error, %{kind: :rpc, code: @unavailable}} =
             V.start_response_and_wait(call, [generation_id: "drop"], 2000)

    assert %{kind: :rpc, code: @unavailable} = Task.await(reader)
    assert {:error, %{kind: :closed}} = V.configure(call, [])
    assert {:ok, _} = V.health(c)
    assert_receive {:telemetry, ^disconnected, %{name: ^private}}, 2000
  end

  test "an UNAVAILABLE status sent by the server stays an rpc error", %{client: c} do
    assert {:error, %V.Error{kind: :rpc, code: @unavailable, message: "overloaded"}} =
             V.synthesize_all(c, "unavailable")

    assert {:ok, _} = V.health(c)
  end

  test "a drop mid-synthesis ends the stream with rpc 14", %{client: c} do
    {:ok, chunks} = V.synthesize(c, "partial-drop")
    owner = self()

    error =
      assert_raise V.Error, fn -> Enum.each(chunks, &send(owner, {:chunk, &1})) end

    assert %{kind: :rpc, code: @unavailable} = error
    assert_received {:chunk, %{sample_rate: 24000}}
  end

  test "a missing SDP payload is malformed" do
    assert {:error, %V.Error{kind: :protocol}} =
             V.Event.decode(%{msg: {:answer, %Vox.RtcControlAnswer{}}})
  end

  test "client shutdown wakes blocked audio and conversation readers", %{client: c} do
    {:ok, call} = V.converse(c)
    {:ok, items} = V.synthesize(c, "stall")
    audio = Task.async(fn -> assert_raise V.Error, fn -> Enum.to_list(items) end end)
    events = Task.async(fn -> assert_raise V.Error, fn -> Enum.to_list(V.events(call)) end end)
    assert :ok = V.close(c)

    assert {:ok, %{kind: :closed}} =
             Task.yield(audio, 1000) || Task.shutdown(audio, :brutal_kill)

    assert {:ok, %{kind: :closed}} =
             Task.yield(events, 1000) || Task.shutdown(events, :brutal_kill)

    assert :ok = V.close(c)
  end

  test "typed close does not mask failed trailers", %{client: c} do
    {:ok, call} = V.attach_rtc(c, "room")
    :ok = V.close(call, "trailers")
    e = assert_raise V.Error, fn -> Enum.to_list(V.events(call)) end
    assert e.code == @unavailable
  end

  test "invalid command arguments leave the session usable", %{client: c} do
    {:ok, call} = V.attach_rtc(c, "room")
    assert_raise ArgumentError, fn -> V.append_text(call, 123) end
    assert_raise ArgumentError, fn -> V.send_pcm(call, <<1, 0>>) end
    assert_raise ArgumentError, fn -> V.send_offer(call, " ") end
    assert_raise ArgumentError, fn -> V.start_response_and_wait(call, [], -1) end
    assert :ok = V.configure(call, [])
    assert :ok = V.close(call)
  end

  test "halting playback closes the synthesis request and keeps the client usable", %{client: c} do
    {:ok, chunks} = V.synthesize(c, "partial")
    assert [%{pcm16: _}] = Enum.take(chunks, 1)
    assert_receive {:connection, "Synthesize", pid}
    assert_receive {:disconnected, ^pid}, 1000
    assert {:ok, _} = V.health(c)
  end

  test "public API rejects bad field types before transport", %{client: c} do
    assert_raise ArgumentError, fn -> V.show_model(c, 123) end
    assert_raise ArgumentError, fn -> V.synthesize(c, 123) end
    refute_receive {:headers, _, _}
  end

  test "empty structured SDP cannot become an answer" do
    msg = %Vox.RtcControlAnswer{answer: %Vox.RtcSessionDescription{}}
    assert {:error, %V.Error{kind: :protocol}} = V.Event.decode(%{msg: {:answer, msg}})
  end

  test "malformed protobuf ends synthesis with a protocol error", %{client: c} do
    assert {:error, %{kind: :protocol}} = V.synthesize_all(c, "bad-wire")
  end

  test "connecting preserves the caller exit policy" do
    {_, url} = V.Fake.start(self())

    result =
      Task.async(fn ->
        Process.flag(:trap_exit, false)
        {:ok, client} = V.connect(url)
        V.close(client)
        Process.info(self(), :trap_exit)
      end)

    assert {:trap_exit, false} = Task.await(result)
  end

  test "reject a zero-rate acknowledgement before applying the update", %{client: c} do
    assert {:error, %{kind: :protocol}} = V.converse(c, voice: "invalid-rate")
    {:ok, call} = V.converse(c)
    assert {:error, %{kind: :protocol}} = V.configure(call, voice: "invalid-rate")
    assert {:error, %{kind: :closed}} = V.configure(call, [])
  end

  test "an invalid close reason does not end a live call", %{client: c} do
    {:ok, call} = V.attach_rtc(c, "room")
    assert_raise ArgumentError, fn -> V.close(call, 123) end
    assert :ok = V.configure(call, [])
    assert :ok = V.close(call)
  end

  test "streaming PCM requires complete nonempty samples", %{client: c} do
    {:ok, call} = V.stream_transcription(c)

    for input <- [<<1>>, <<>>] do
      assert_raise ArgumentError, fn -> V.send_pcm(call, input) end
    end

    assert :ok = V.finish(call)
  end

  @tag timeout: 9000
  test "typed close settles pending starts and bounds the wait for trailers", %{client: c} do
    {:ok, call} = V.attach_rtc(c, "room")
    start = Task.async(fn -> V.start_response_and_wait(call, [generation_id: "silent"], 8000) end)
    assert_receive {:request, "Control", %{msg: {:response_start, _}}}, 1000
    assert {:error, %{kind: :closed}} = V.configure(call, voice: "expire")
    assert {:error, %{kind: :closed}} = Task.await(start, 1000)
    reader = Task.async(fn -> Enum.to_list(V.events(call)) end)
    assert :ok = V.close(call)
    assert [{:attached, _}, {:closed, %{reason: "expired"}}] = Task.await(reader, 1000)
  end

  @tag timeout: 9000
  test "local close retains typed close when trailers never arrive", %{client: c} do
    {:ok, call} = V.attach_rtc(c, "room")
    assert :ok = V.close(call, "no trailers")
    assert [{:attached, _}, {:closed, %{reason: "expired"}}] = Enum.to_list(V.events(call))
  end
end
