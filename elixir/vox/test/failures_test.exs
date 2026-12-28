defmodule ElevenVox.FailuresTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V

  setup do
    {_, url} = V.Fake.start(self())
    {:ok, c} = V.connect(url)
    on_exit(fn -> V.close(c) end)
    %{client: c}
  end

  test "status survives absent grpc-message", %{client: c} do
    assert {:error, %{kind: :rpc, code: 7}} = V.synthesize_all(c, "missing-message")
  end

  test "invalid samples terminate synthesis", %{client: c} do
    {:ok, chunks} = V.synthesize(c, "malformed")
    assert [{:error, %{kind: :protocol}}] = Enum.to_list(chunks)
  end

  test "a disconnected stream interrupts synthesis", %{client: c} do
    assert {:error, %{kind: :closed}} = V.synthesize_all(c, "disconnect")
  end

  test "a missing SDP payload is malformed" do
    assert_raise V.Error, fn -> V.Event.decode(%{msg: {:answer, %Vox.RtcControlAnswer{}}}) end
  end

  test "client shutdown wakes blocked audio and conversation readers", %{client: c} do
    {:ok, call} = V.converse(c)
    {:ok, items} = V.synthesize(c, "stall")
    audio = Task.async(fn -> Enum.to_list(items) end)
    events = Task.async(fn -> assert_raise V.Error, fn -> Enum.to_list(V.events(call)) end end)
    assert :ok = V.close(c)

    assert {:ok, [{:error, %{kind: :closed}}]} =
             Task.yield(audio, 1000) || Task.shutdown(audio, :brutal_kill)

    assert {:ok, %{kind: :closed}} =
             Task.yield(events, 1000) || Task.shutdown(events, :brutal_kill)

    assert :ok = V.close(c)
  end

  test "typed close does not mask failed trailers", %{client: c} do
    {:ok, call} = V.attach_rtc(c, "room")
    :ok = V.close(call, "trailers")
    e = assert_raise V.Error, fn -> Enum.to_list(V.events(call)) end
    assert e.code == 14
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
    assert [{:ok, _}] = Enum.take(chunks, 1)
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
    assert_raise V.Error, fn -> V.Event.decode(%{msg: {:answer, msg}}) end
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
end
