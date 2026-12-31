defmodule ElevenVox.Encoded do
  @moduledoc false
  alias ElevenVox.Error

  @doc "Map only the formats that carry encoded bytes."
  def format!(:mp3), do: :SPEECH_FORMAT_MP3
  def format!(:opus), do: :SPEECH_FORMAT_OPUS
  def format!(_), do: raise(ArgumentError, "expected :mp3 or :opus")

  @doc "Check each echo and withhold the final chunk until clean EOF."
  def verify(stream, format) do
    Stream.concat(stream, [:eof])
    |> Stream.transform(:reading, &step(&1, &2, format))
  end

  defp step(_, :failed, _), do: {:halt, :failed}
  defp step({:error, _} = failure, _, _), do: {[failure], :failed}
  defp step(:eof, {:final, chunk}, _), do: {[{:ok, chunk}], :done}
  defp step(:eof, :reading, _), do: invalid("missing final chunk")
  defp step(_, {:final, _}, _), do: invalid("audio after final chunk")

  defp step({:ok, %{format: format} = msg}, :reading, format) do
    chunk = %{data: msg.audio, sample_rate: msg.sample_rate, is_final: msg.is_final}
    if msg.is_final, do: {[], {:final, chunk}}, else: {[{:ok, chunk}], :reading}
  end

  defp step({:ok, _}, :reading, _), do: invalid("wrong speech format")
  defp invalid(message), do: {[Error.fail(:protocol, message)], :failed}

  @doc "Return the whole file only after validation succeeds."
  def collect(stream) do
    case Enum.reduce_while(stream, [], &append/2) do
      {:error, _} = failure -> failure
      chunks -> {:ok, IO.iodata_to_binary(Enum.reverse(chunks))}
    end
  end

  defp append({:ok, chunk}, chunks), do: {:cont, [chunk.data | chunks]}
  defp append({:error, _} = failure, _), do: {:halt, failure}
end
