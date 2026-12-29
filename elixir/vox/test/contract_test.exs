defmodule ElevenVox.ContractTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V
  alias ElevenVox.Gateway

  defp client(routes) do
    {_, url} = V.Fake.start(self(), routes)
    {:ok, c} = V.connect(url)
    on_exit(fn -> V.close(c) end)
    c
  end

  test "a refused stream cannot cancel other requests on the client" do
    e = %Vox.StreamOutput{msg: {:error, %Vox.StreamErrorMessage{message: "no model"}}}
    c = client(%{"StreamTranscribe" => fn _ -> {[e], :done} end})
    assert {:ok, _} = V.health(c)
    assert_receive {:connection, "Health", shared}
    assert {:error, %{kind: :rejected}} = V.stream_transcription(c)
    assert_receive {:connection, "StreamTranscribe", stream}
    assert {:ok, _} = Task.async(fn -> V.health(c) end) |> Task.await(1500)
    assert_receive {:connection, "Health", ^shared}
    refute stream == shared
  end

  test "an invalid refusal hook fails at gateway initialization" do
    c = client(%{})
    assert_raise ArgumentError, fn -> Gateway.init(client: c, on_session: fn _ -> :deny end) end
    assert_raise ArgumentError, fn -> Gateway.init(client: c, on_sesion: fn _, _ -> :deny end) end
    assert_raise ArgumentError, fn -> Gateway.init([]) end
    assert_raise ArgumentError, fn -> Gateway.init(client: :invalid) end
    assert_raise ArgumentError, fn -> Gateway.init(client: c, path: 1) end
  end

  defp delegate(method, msg) do
    {_, reply} = Map.fetch!(V.Fixtures.routes(), method)
    reply.(msg)
  end

  test "finish returns before a final delayed by six seconds" do
    c =
      client(%{
        "StreamTranscribe" => fn msg ->
          if match?(%{msg: {:end_of_stream, _}}, msg), do: Process.sleep(6000)
          delegate("StreamTranscribe", msg)
        end
      })

    {:ok, call} = V.stream_transcription(c)
    assert :ok = Task.async(fn -> V.finish(call) end) |> Task.await(1500)
    assert [{:final, %{text: "hi"}}] = Enum.to_list(V.events(call))
  end

  for reply <- [{[], GRPC.Status.unavailable()}, {[{:raw, <<255>>}], :done}] do
    test "default setup propagates terminal #{inspect(reply)} without sending close" do
      c =
        client(%{
          "Control" => fn
            %{msg: {:session_update, _}} -> unquote(Macro.escape(reply))
            msg -> delegate("Control", msg)
          end
        })

      assert {:stop, :normal, {1000, "control_stream_ended"}, _} =
               Gateway.Socket.init(%{client: c})

      refute_receive {:request, "Control", %{msg: {:close, _}}}
    end
  end

  test "transcription refusal has only the fields Vox supplied" do
    e = %Vox.StreamOutput{msg: {:error, %Vox.StreamErrorMessage{message: "no model"}}}
    c = client(%{"StreamTranscribe" => fn _ -> {[e], :done} end})

    assert {:error, %V.Error{kind: :rejected, message: "no model", code: nil, recoverable: nil}} =
             V.stream_transcription(c)
  end

  test "malformed endpoint syntax is an argument error" do
    assert_raise ArgumentError, fn -> V.connect("not a url") end
    assert_raise ArgumentError, fn -> V.connect(<<255>>) end
  end

  test "invalid inputs are argument errors before transmission" do
    c = client(%{})
    {:ok, call} = V.attach_rtc(c, "room")
    assert_raise ArgumentError, fn -> V.start_response(call, nope: 1) end
    assert_raise ArgumentError, fn -> V.start_response_and_wait(call, nope: 1) end
    assert_raise ArgumentError, fn -> V.start_response_and_wait(call, 123) end
    assert_raise ArgumentError, fn -> V.supersede_response_and_wait(call, "prior", nil) end
    assert_raise ArgumentError, fn -> V.synthesize(c, "text", %{}) end
    assert_raise ArgumentError, fn -> V.synthesize(c, "text", params: %{}, params: %{}) end
    assert_raise ArgumentError, fn -> Gateway.init(nil) end
    assert_raise ArgumentError, fn -> V.stream_transcription(c, nope: 1) end
    assert_raise ArgumentError, fn -> V.send_candidate(call, nope: 1) end
    assert_raise ArgumentError, fn -> V.send_client_event(call, "event", self()) end
    assert_raise ArgumentError, fn -> V.synthesize(c, "text", params: 5) end
    assert_raise ArgumentError, fn -> V.connect(nil) end
    assert_raise ArgumentError, fn -> V.finish(call) end
    assert_raise ArgumentError, fn -> V.send_audio(call, <<0, 0>>) end
    assert :ok = V.close(call)
  end

  test "speech context omits absent and invalid data and reads the canonical fixture" do
    assert is_nil(V.SpeechContext.decode(nil))
    assert is_nil(V.SpeechContext.decode(%Google.Protobuf.Struct{}))

    value =
      File.read!("../../fixtures/speech-context-v2.json")
      |> Jason.decode!()
      |> Google.Protobuf.from_map()

    assert %{
             status: :complete,
             schema_version: 2,
             sounds: [%{score: 0.42}, %{label: "inside, small room"}]
           } = V.SpeechContext.decode(value)
  end

  test "failed speech context requires both unavailable tracks in either order" do
    decode = fn tracks ->
      %{"schema_version" => 2, "status" => "failed", "unavailable" => tracks}
      |> Google.Protobuf.from_map()
      |> V.SpeechContext.decode()
    end

    for tracks <- [["speaker", "sounds"], ["sounds", "speaker"]] do
      assert %{status: :failed} = decode.(tracks)
    end

    for tracks <- [[], ["speaker"], ["sounds"], ["sounds", "sounds"], ["speaker", "other"]] do
      assert is_nil(decode.(tracks))
    end
  end

  test "final transcripts survive malformed and non-v2 enrichment" do
    for context <- [
          %{},
          %{
            "schema_version" => 2,
            "status" => "partial",
            "unavailable" => ["speaker"],
            "sounds" => [
              %{
                "label" => "x",
                "start_ms" => 0,
                "end_ms" => 9_007_199_254_740_992,
                "score" => 0.42
              }
            ]
          },
          %{"schema_version" => 1},
          %{"schema_version" => 2, "status" => "complete"}
        ] do
      transcript = %Vox.StreamTranscriptResult{
        text: "heard",
        speech_context: Google.Protobuf.from_map(context)
      }

      assert {:final, %{text: "heard", speech_context: nil}} =
               V.Event.decode(%Vox.StreamOutput{msg: {:transcript, transcript}})
    end
  end

  test "null and untyped protobuf values cannot invalidate the transcript" do
    partial = %{
      "schema_version" => 2,
      "status" => "partial",
      "unavailable" => ["speaker"],
      "sounds" => [],
      "emotions" => nil
    }

    unset = %Google.Protobuf.Struct{fields: %{"status" => %Google.Protobuf.Value{}}}

    for context <- [Google.Protobuf.from_map(partial), unset] do
      transcript = %Vox.StreamTranscriptResult{text: "heard", speech_context: context}
      assert %{text: "heard", speech_context: nil} = V.Event.transcript(transcript)
    end
  end

  test "untyped unknown fields at the root and in spans preserve valid enrichment" do
    value =
      Google.Protobuf.from_map(%{
        "schema_version" => 2,
        "status" => "partial",
        "unavailable" => ["speaker"],
        "sounds" => [%{"label" => "rain", "start_ms" => 0, "end_ms" => 8, "score" => 0.6}]
      })

    {:list_value, list} = value.fields["sounds"].kind
    [%{kind: {:struct_value, span}}] = list.values
    extra = %Google.Protobuf.Value{}
    extended = %{span | fields: Map.put(span.fields, "future", extra)}
    items = [%Google.Protobuf.Value{kind: {:struct_value, extended}}]
    sounds = %Google.Protobuf.Value{kind: {:list_value, %{list | values: items}}}

    for fields <- [
          Map.put(value.fields, "future", extra),
          Map.put(value.fields, "sounds", sounds)
        ] do
      transcript = %Vox.StreamTranscriptResult{
        text: "heard",
        speech_context: %{value | fields: fields}
      }

      assert %{text: "heard", speech_context: %{sounds: [%{label: "rain"}]}} =
               V.Event.transcript(transcript)
    end
  end

  test "the pinned Mint adapter supplies a monitorable stream transport" do
    c = client(%{})
    {:ok, stream} = V.StreamChannel.connect(c)
    pid = stream.transport
    assert is_pid(pid) and Process.alive?(pid)
    ref = V.StreamChannel.watch(stream)
    assert :ok = V.StreamChannel.close(stream)
    assert_receive {:DOWN, ^ref, :process, ^pid, _}
    assert :ok = V.close(c)
    assert {:error, %{kind: :closed, message: "channel closed"}} = V.StreamChannel.connect(c)
  end
end
