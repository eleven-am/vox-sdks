defmodule ElevenVox.Audio do
  @moduledoc "Conversion of Vox synthesis samples. Conversation audio is already PCM16."
  alias ElevenVox.Error
  @doc "Clip little-endian float32 and round halfway cases away from zero."
  def pcm16(data) when rem(byte_size(data), 4) == 0 do
    pcm =
      for <<n::float-little-32 <- data>>, into: <<>> do
        value = round(max(-1.0, min(n, 1.0)) * 32767)
        <<value::signed-little-16>>
      end

    if byte_size(pcm) * 2 == byte_size(data),
      do: {:ok, pcm},
      else: Error.fail(:protocol, "invalid sample")
  end

  def pcm16(_), do: Error.fail(:protocol, "incomplete float32 sample")

  @doc "Join streamed chunks into a single buffer at a consistent sample rate."
  def collect(chunks) do
    case Enum.reduce_while(chunks, {[], nil}, &join/2) do
      {:error, _} = failure -> failure
      {_, nil} -> Error.fail(:protocol, "missing audio")
      {parts, rate} -> {:ok, IO.iodata_to_binary(Enum.reverse(parts)), rate}
    end
  end

  defp join({:error, _} = error, _), do: {:halt, error}

  defp join({:ok, %{pcm16: pcm, sample_rate: rate}}, {acc, prev})
       when rate > 0 and (is_nil(prev) or prev == rate), do: {:cont, {[pcm | acc], rate}}

  defp join(_, _), do: {:halt, Error.fail(:protocol, "invalid sample rate")}
end
