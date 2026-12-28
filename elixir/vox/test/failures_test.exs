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
end
