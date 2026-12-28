defmodule ElevenVox.StreamsTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V

  test "configure reports refusal and retains both accepted snapshots", %{client: c} do
    {:ok, call} = V.attach_rtc(c, "room")
    assert :ok = V.configure(call, speech_context: true)
    assert {:error, %{kind: :rejected, code: :command_invalid}} = V.configure(call, voice: "bad")
    assert :ok = V.configure(call, include_word_timestamps: true)
    assert :ok = V.close(call)

    assert [
             {:attached, _},
             {:session_created, %{speech_context: true, include_word_timestamps: false}},
             {:error, _},
             {:session_created, %{speech_context: false, include_word_timestamps: true}},
             {:closed, _}
           ] = Enum.to_list(V.events(call))
  end

  test "PCM packets must fit the effective session rate", %{client: c} do
    {:ok, call} = V.converse(c)

    for {size, rate} <- [{0, 0}, {1, 0}, {6402, 0}, {2, 8000}] do
      assert_raise ArgumentError, fn -> V.send_audio(call, :binary.copy(<<0>>, size), rate) end
    end

    assert :ok = V.send_audio(call, :binary.copy(<<0>>, 6400), 16000)
    assert :ok = V.close(call)
  end

  setup do
    {_, url} = V.Fake.start(self())
    {:ok, c} = V.connect(url, fn -> "service" end)
    on_exit(fn -> V.close(c) end)
    %{client: c}
  end

  test "config, PCM, Opus, encoded and finish retain the request fields", %{client: c} do
    assert {:ok, call} = V.stream_transcription(c, sample_rate: 16000, language: "fr")
    assert :ok = V.send_pcm(call, "abcd", 16000)
    assert :ok = V.send_opus(call, "d", 48000, 1)
    assert :ok = V.send_encoded(call, "wav", "wav")
    assert :ok = V.finish(call)
    assert [{:final, %{text: "hi"}}] = Enum.to_list(V.events(call))
    assert {:error, %{kind: :closed}} = V.send_pcm(call, "after!")
    assert_receive {:headers, "StreamTranscribe", "Bearer service"}
    assert_receive {:request, _, %{msg: {:config, %{language: "fr", sample_rate: 16000}}}}
    assert_receive {:request, _, %{msg: {:audio, %{pcm16: "abcd", sample_rate: 16000}}}}

    assert_receive {:request, _,
                    %{msg: {:opus_frame, %{data: "d", sample_rate: 48000, channels: 1}}}}

    assert_receive {:request, _, %{msg: {:encoded_audio, %{data: "wav", format: "wav"}}}}
  end

  test "accepted, refused and timed-out responses retain their IDs and events", %{client: c} do
    assert {:ok, call} = V.converse(c, language: "en")
    assert {:accepted, %{generation_id: id}} = V.speak_text(call, "hello")
    assert byte_size(id) == 36

    assert {:rejected, %{generation_id: "reject", code: :command_invalid, recoverable: true}} =
             V.supersede_response_and_wait(call, id, [generation_id: "reject"], 1000)

    assert {:error, %{kind: :timeout, generation_id: "silent"}} =
             V.start_response_and_wait(call, [generation_id: "silent"], 50)

    assert :ok = V.close(call)
    assert :ok = V.close(call)

    assert [
             {:session_created, _},
             {:response_created, %{generation_id: ^id}},
             {:error, %{generation_id: "reject"}}
           ] = Enum.to_list(V.events(call))

    assert {:error, %{kind: :closed}} = V.commit(call, id)
    assert_receive {:headers, "Converse", "Bearer service"}
    assert_receive {:request, _, %{msg: {:response_delta, %{delta: "hello", generation_id: ^id}}}}
    assert_receive {:request, _, %{msg: {:response_commit, %{generation_id: ^id}}}}
  end

  test "startup refusal keeps the server code", %{client: c} do
    assert {:error, %{kind: :rejected, code: :command_invalid, recoverable: true}} =
             V.converse(c, voice: "bad")
  end

  test "queued updates wait for the preceding answer beyond the command timeout", %{
    client: client
  } do
    {:ok, call} = V.attach_rtc(client, "room")
    assert_receive {:connection, "Control", server}
    first = Task.async(fn -> V.configure(call, voice: "hold") end)
    assert_receive {:request, "Control", %{msg: {:session_update, %{voice: "hold"}}}}, 1000
    second = Task.async(fn -> V.configure(call, voice: "second") end)
    assert Task.yield(second, 5100) == nil
    send(server, :answer)
    assert :ok = Task.await(first)
    assert :ok = Task.await(second)
    assert :ok = V.close(call)
  end
end
