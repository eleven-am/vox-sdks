defmodule ElevenVox.SpeechContextTest do
  use ExUnit.Case, async: true
  alias ElevenVox.{Event, SpeechContext}
  alias Google.Protobuf.{ListValue, Value}

  test "decode accepts a partial context directly" do
    value =
      Google.Protobuf.from_map(%{
        "schema_version" => 2,
        "status" => "partial",
        "sounds" => [],
        "unavailable" => ["speaker"]
      })

    assert %{status: :partial, sounds: [], emotions: nil, vocal: nil} =
             SpeechContext.decode(value)
  end

  defp with_score(track, score) do
    context =
      Google.Protobuf.from_map(%{
        "schema_version" => 2,
        "status" => "complete",
        "sounds" => [],
        "emotions" => [],
        "vocal" => []
      })

    span = Google.Protobuf.from_map(%{"label" => "x", "start_ms" => 0, "end_ms" => 8})
    scored = %{span | fields: Map.put(span.fields, "score", score)}
    list = %ListValue{values: [%Value{kind: {:struct_value, scored}}]}
    %{context | fields: Map.put(context.fields, track, %Value{kind: {:list_value, list}})}
  end

  test "only sound spans require a finite, typed score" do
    numbers = for n <- [:nan, :infinity, :negative_infinity], do: %Value{kind: {:number_value, n}}

    for score <- [%Value{} | numbers] do
      for track <- ["emotions", "vocal"] do
        assert %{status: :complete} = SpeechContext.decode(with_score(track, score))
      end

      message = %Vox.StreamTranscriptResult{
        text: "heard",
        speech_context: with_score("sounds", score)
      }

      assert {:final, %{text: "heard", speech_context: nil}} =
               Event.decode(%Vox.StreamOutput{msg: {:transcript, message}})
    end
  end
end
