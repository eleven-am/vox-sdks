defmodule ElevenVox.SpeechContextTest do
  use ExUnit.Case, async: true
  alias ElevenVox.{Event, SpeechContext}
  alias Google.Protobuf.{ListValue, Value}

  test "a fresh VM decodes partial status without loading conversation events" do
    probe = """
    value = Google.Protobuf.from_map(%{
      "schema_version" => 2,
      "status" => "partial",
      "sounds" => [],
      "unavailable" => ["speaker"]
    })
    %{status: status, sounds: [], emotions: nil, vocal: nil} = ElevenVox.SpeechContext.decode(value)
    "partial" = Atom.to_string(status)
    """

    paths = Path.join(Mix.Project.build_path(), "lib/*/ebin")

    {output, exit_code} =
      System.cmd("elixir", ["-pa", paths, "-e", probe], stderr_to_stdout: true)

    assert exit_code == 0, "fresh VM exited #{exit_code}, expected 0: #{output}"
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
