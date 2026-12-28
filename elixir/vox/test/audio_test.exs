defmodule ElevenVox.AudioTest do
  use ExUnit.Case, async: true
  alias ElevenVox.Audio

  test "float32 is clipped and half samples round away from zero" do
    input = for n <- [-2.0, -0.5, 0.0, 0.5, 2.0], into: <<>>, do: <<n::float-little-32>>

    assert Audio.pcm16(input) ==
             {:ok,
              <<-32767::signed-little-16, -16384::signed-little-16, 0::16,
                16384::signed-little-16, 32767::signed-little-16>>}
  end

  test "incomplete sample fails the whole chunk" do
    assert {:error, %{kind: :protocol}} = Audio.pcm16(<<1>>)
  end
end
