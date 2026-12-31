defmodule ElevenVox.EncodedTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V

  setup do
    {_, url} = V.Fake.start(self(), %{"Synthesize" => &speech/1})
    {:ok, client} = V.connect(url)
    on_exit(fn -> V.close(client) end)
    %{client: client}
  end

  defp speech(%{input: text, format: format}) do
    first = %Vox.AudioChunk{format: format, sample_rate: 24_000, audio: <<255, 0>>}
    last = %{first | is_final: true, audio: <<2>>}

    case text do
      "unknown" -> {[%{first | format: 7}, last], :done}
      "drop" -> {[first, last], :drop}
      "held" -> {[first], :hold}
      "empty" -> {[], :done}
      "old" -> {[%{first | format: :SPEECH_FORMAT_PCM}], :done}
      "wrong" -> {[first, %{last | format: :SPEECH_FORMAT_OPUS}], :done}
      "missing" -> {[first], :done}
      "extra" -> {[first, last, last], :done}
      "late" -> {[first, last], {GRPC.Status.unavailable(), "interrupted"}}
      _ -> {[first, last], :done}
    end
  end

  test "MP3 and Ogg Opus bytes pass through unchanged", %{client: c} do
    for {format, wire} <- [mp3: :SPEECH_FORMAT_MP3, opus: :SPEECH_FORMAT_OPUS] do
      got = V.synthesize_file(c, "hi", format, voice: "v")

      assert got == {:ok, <<255, 0, 2>>},
             "input #{format}, got #{inspect(got)}, want bytes 255,0,2"

      assert_receive {:request, "Synthesize", %{format: ^wire, voice: "v"}}
    end
  end

  test "PCM is not an encoded format", %{client: c} do
    assert_raise ArgumentError, fn -> V.synthesize_encoded(c, "hi", :pcm) end
  end

  test "only the last chunk is final", %{client: c} do
    assert {:ok, stream} = V.synthesize_encoded(c, "hi", :mp3)

    assert [
             %{data: <<255, 0>>, sample_rate: 24_000, is_final: false},
             %{data: <<2>>, is_final: true}
           ] = Enum.to_list(stream)
  end

  test "mismatched format and malformed endings fail the file", %{client: c} do
    for input <- ~w(unknown empty old wrong missing extra) do
      got = V.synthesize_file(c, input, :mp3)

      assert match?({:error, %V.Error{kind: :protocol}}, got),
             "input #{input}, got #{inspect(got)}, want protocol"
    end
  end

  test "a transport drop discards the file", %{client: c} do
    assert {:error, %V.Error{kind: :rpc, code: code}} = V.synthesize_file(c, "drop", :mp3)
    assert code == GRPC.Status.unavailable()
  end

  test "closing the client ends a held synthesis", %{client: c} do
    task = Task.async(fn -> V.synthesize_file(c, "held", :opus) end)
    assert_receive {:request, "Synthesize", %{input: "held"}}, 1000
    :ok = V.close(c)
    assert {:error, %V.Error{kind: :closed}} = Task.await(task, 1000)
  end

  test "ending enumeration early leaves the client usable", %{client: c} do
    assert {:ok, stream} = V.synthesize_encoded(c, "held", :opus)
    assert [%{is_final: false}] = Enum.take(stream, 1)
    assert_receive {:connection, "Synthesize", pid}
    assert_receive {:disconnected, ^pid}, 1000
    assert {:ok, <<255, 0, 2>>} = V.synthesize_file(c, "hi", :mp3)
  end

  test "late status prevents a final chunk or file", %{client: c} do
    assert {:ok, stream} = V.synthesize_encoded(c, "late", :mp3)
    error = assert_raise V.Error, fn -> Enum.take(stream, 2) end
    assert error.kind == :rpc
    assert error.code == GRPC.Status.unavailable()
    assert {:error, %V.Error{kind: :rpc}} = V.synthesize_file(c, "late", :mp3)
  end
end
