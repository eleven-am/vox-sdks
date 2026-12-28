defmodule ElevenVox.UnaryTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V

  setup do
    {_, url} = V.Fake.start(self())
    {:ok, client} = V.connect(url, fn -> "service" end)
    on_exit(fn -> V.close(client) end)
    %{client: client}
  end

  test "file transcription uses named options and omits retired fields", %{client: c} do
    assert {:ok, %{text: "hi"} = t} =
             V.transcribe(c, "hi",
               model: "model",
               language: "fr",
               format_hint: "wav",
               word_timestamps: true,
               speech_context: true
             )

    refute Map.has_key?(t, :entities)
    refute Map.has_key?(t, :topics)
    assert_receive {:headers, "Transcribe", "Bearer service"}

    assert_receive {:request, "Transcribe",
                    %{
                      model: "model",
                      language: "fr",
                      format_hint: "wav",
                      word_timestamps: true,
                      speech_context: true
                    }}
  end

  test "synthesis converts the wire format and maps JSON parameters", %{client: c} do
    assert {:ok, <<0, 64>>, 24000} =
             V.synthesize_all(c, "hello",
               voice: "voice",
               speed: 1.0,
               language: "it",
               params: %{"n" => 1}
             )

    assert_receive {:headers, "Synthesize", "Bearer service"}

    assert_receive {:request, "Synthesize",
                    %{input: "hello", voice: "voice", speed: 1.0, language: "it", params: params}}

    assert Google.Protobuf.to_map(params) == %{"n" => 1.0}
  end

  test "models list and show use the requested name", %{client: c} do
    assert {:ok, %Vox.ListModelsResponse{}} = V.list_models(c)
    assert {:ok, %{name: "test"}} = V.show_model(c, "test")
    assert_receive {:headers, "List", "Bearer service"}
    assert_receive {:headers, "Show", "Bearer service"}
  end

  test "voice reference options and deletion", %{client: c} do
    assert {:ok, _} = V.list_voices(c, "model")

    assert {:ok, _} =
             V.create_voice(c, "reference", "audio",
               gender: "f",
               language: "es",
               reference_text: "hola"
             )

    assert {:ok, %{deleted: true, id: "abc"}} = V.delete_voice(c, "abc")

    for method <- ["ListVoices", "CreateVoice", "DeleteVoice"],
        do: assert_receive({:headers, ^method, "Bearer service"})

    assert_receive {:request, "ListVoices", %{model: "model"}}

    assert_receive {:request, "CreateVoice",
                    %{
                      audio: "audio",
                      format_hint: "wav",
                      name: "reference",
                      gender: "f",
                      language: "es",
                      reference_text: "hola"
                    }}
  end

  test "token failures never send a request", %{client: c} do
    assert {:error, %{kind: :token_unavailable, cause: :issuer}} =
             V.health(%{c | source: fn -> {:error, :issuer} end})

    for invalid <- ["", "a b", "a\n", "é"] do
      assert {:error, %{kind: :invalid_token}} = V.health(%{c | source: fn -> invalid end})
    end

    refute_receive {:headers, _, _}
  end
end
