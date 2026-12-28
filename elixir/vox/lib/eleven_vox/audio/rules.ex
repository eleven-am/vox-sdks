defmodule ElevenVox.Audio.Rules do
  @moduledoc false
  @max_frame_ms 200
  @sample_bytes 2
  @rates 8_000..48_000

  @doc "Recognize supported sample rates in hertz."
  def sample_rate?(rate), do: is_integer(rate) and rate in @rates

  @doc "Check for at least one complete signed 16-bit sample."
  def pcm16_frame?(data),
    do: is_binary(data) and byte_size(data) > 0 and rem(byte_size(data), @sample_bytes) == 0

  defp max_frame_bytes(rate), do: div(rate * @sample_bytes * @max_frame_ms, 1000)

  @doc "Check conversation frame length and rate against the acknowledged configuration."
  def check_session(%{msg: {:audio_append, %{pcm16: data, sample_rate: rate}}}, actual) do
    if sample_rate?(actual) and rate in [0, actual] and byte_size(data) <= max_frame_bytes(actual),
      do: :ok,
      else: {:invalid, "expected up to #{@max_frame_ms} ms at the session rate"}
  end

  def check_session(_, _), do: :ok
end
