defmodule ElevenVox.ProtocolTest do
  use ExUnit.Case, async: true
  alias ElevenVox.{Event, Audio, Error}
  alias ElevenVox.Gateway.Wire

  test "malformed known events fail rather than succeeding with an empty output" do
    for event <- [{:response_created, %{output: nil}}, {:event, %{payload_json: "{"}}] do
      assert {:error, %Error{kind: :protocol}} = Event.decode(%{msg: event})
    end

    assert Event.decode(%{msg: nil}) == :skip
  end

  test "non-finite float32 cannot enter a recording" do
    for n <- [0x7FC00000, 0x7F800000, 0xFF800000] do
      assert {:error, %Error{kind: :protocol}} = Audio.pcm16(<<n::little-32>>)
    end
  end

  test "audio never crosses browser signaling, including wire variants" do
    assert Wire.event({:wire, %{type: "response.audio.delta", payload: %{}}}, "room", nil) == nil
    assert Wire.event({:audio_delta, %{}}, "room", nil) == nil
  end
end
