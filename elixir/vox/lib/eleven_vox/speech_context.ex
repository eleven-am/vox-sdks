defmodule ElevenVox.SpeechContextSpan do
  @moduledoc "A timestamped speaker-emotion or vocal-event span."

  @enforce_keys [:label, :start_ms, :end_ms]
  defstruct [:label, :start_ms, :end_ms]

  @typedoc "Recognized metadata for an interval of transcribed audio."
  @type t :: %__MODULE__{
          label: String.t(),
          start_ms: non_neg_integer(),
          end_ms: pos_integer()
        }
end

defmodule ElevenVox.SpeechContextSoundSpan do
  @moduledoc "A timestamped YAMNet sound span with its peak model score."

  @enforce_keys [:label, :start_ms, :end_ms, :score]
  defstruct [:label, :start_ms, :end_ms, :score]

  @typedoc "Recognized metadata for an interval of transcribed audio."
  @type t :: %__MODULE__{
          label: String.t(),
          start_ms: non_neg_integer(),
          end_ms: pos_integer(),
          score: float()
        }
end

defmodule ElevenVox.SpeechContext do
  @moduledoc "Versioned speech enrichment attached to a final transcript."

  alias ElevenVox.{SpeechContextSoundSpan, SpeechContextSpan}

  @enforce_keys [:schema_version, :status]
  defstruct [:schema_version, :status, :emotions, :vocal, :sounds, :unavailable]

  @typedoc "Completeness reported by the recognition engine."
  @type status :: :complete | :partial | :failed
  @typedoc "Independent speech-context analysis track."
  @type track :: :speaker | :sounds
  @typedoc "Recognized metadata for an interval of transcribed audio."
  @type t :: %__MODULE__{
          schema_version: 2,
          status: status(),
          emotions: [SpeechContextSpan.t()] | nil,
          vocal: [SpeechContextSpan.t()] | nil,
          sounds: [SpeechContextSoundSpan.t()] | nil,
          unavailable: [track()] | nil
        }

  @spec decode(Google.Protobuf.Struct.t() | nil) :: {:ok, t() | nil} | {:error, :invalid}
  @doc "Decode speech-context v2, distinguishing missing context from malformed tracks."
  def decode(nil), do: {:ok, nil}

  def decode(%Google.Protobuf.Struct{} = value) do
    case decode_map(context_map(value)) do
      nil -> {:error, :invalid}
      context -> {:ok, context}
    end
  end

  @context_keys ~w(schema_version status emotions vocal sounds unavailable)
  @span_keys ~w(label start_ms end_ms)

  defp context_map(%{fields: fields}) do
    fields
    |> Map.take(@context_keys)
    |> Map.new(fn {key, value} -> {key, field(key, value)} end)
  end

  defp field("unavailable", %{kind: {:list_value, list}}), do: Enum.map(list.values, &scalar/1)

  defp field(key, %{kind: {:list_value, list}}) when key in ["emotions", "vocal", "sounds"] do
    keys = if key == "sounds", do: ["score" | @span_keys], else: @span_keys
    Enum.map(list.values, &span_map(&1, keys))
  end

  defp field(_key, value), do: scalar(value)

  defp span_map(%{kind: {:struct_value, span}}, keys) do
    span.fields
    |> Map.take(keys)
    |> Map.new(fn {key, value} -> {key, scalar(value)} end)
  end

  defp span_map(_value, _keys), do: :invalid

  defp scalar(%{kind: {kind, value}}) when kind in [:string_value, :number_value], do: value
  defp scalar(_value), do: :invalid

  defp decode_map(%{"schema_version" => version, "status" => status} = value)
       when version == 2 and status in ["complete", "partial", "failed"] do
    emotions = spans(Map.get(value, "emotions", :missing))
    vocal = spans(Map.get(value, "vocal", :missing))
    sounds = sound_spans(Map.get(value, "sounds", :missing))
    unavailable = tracks(Map.get(value, "unavailable", :missing))

    if valid_shape?(status, {emotions, vocal, sounds}, unavailable, value) do
      %__MODULE__{
        schema_version: 2,
        status: String.to_existing_atom(status),
        emotions: value_or_nil(emotions),
        vocal: value_or_nil(vocal),
        sounds: value_or_nil(sounds),
        unavailable: value_or_nil(unavailable)
      }
    end
  end

  defp decode_map(_value), do: nil

  defp spans(:missing), do: :missing

  defp spans(values) when is_list(values) do
    parse_all(values, fn
      %{"label" => label, "start_ms" => start_ms, "end_ms" => end_ms}
      when is_binary(label) and label != "" ->
        with {:ok, start_ms} <- timestamp(start_ms),
             {:ok, end_ms} <- timestamp(end_ms),
             true <- end_ms > start_ms do
          {:ok, %SpeechContextSpan{label: label, start_ms: start_ms, end_ms: end_ms}}
        else
          _error -> :error
        end

      _value ->
        :error
    end)
  end

  defp spans(_value), do: :invalid

  defp sound_spans(:missing), do: :missing

  defp sound_spans(values) when is_list(values) do
    parse_all(values, fn
      %{
        "label" => label,
        "start_ms" => start_ms,
        "end_ms" => end_ms,
        "score" => score
      }
      when is_binary(label) and label != "" and is_number(score) and score >= 0 and
             score <= 1 ->
        with {:ok, start_ms} <- timestamp(start_ms),
             {:ok, end_ms} <- timestamp(end_ms),
             true <- end_ms > start_ms do
          {:ok,
           %SpeechContextSoundSpan{
             label: label,
             start_ms: start_ms,
             end_ms: end_ms,
             score: score * 1.0
           }}
        else
          _error -> :error
        end

      _value ->
        :error
    end)
  end

  defp sound_spans(_value), do: :invalid

  defp tracks(:missing), do: :missing

  defp tracks(values) when is_list(values) do
    parsed =
      Enum.map(values, fn
        "speaker" -> :speaker
        "sounds" -> :sounds
        _value -> :invalid
      end)

    if :invalid in parsed or Enum.uniq(parsed) != parsed, do: :invalid, else: {:ok, parsed}
  end

  defp tracks(_value), do: :invalid

  defp valid_shape?("complete", {{:ok, _}, {:ok, _}, {:ok, _}}, :missing, value),
    do: not Map.has_key?(value, "unavailable")

  defp valid_shape?("partial", {emotions, vocal, sounds}, {:ok, [track]}, _value) do
    speaker_valid =
      if track == :speaker,
        do: emotions == :missing and vocal == :missing,
        else: matches_ok?(emotions) and matches_ok?(vocal)

    sounds_valid = if track == :sounds, do: sounds == :missing, else: matches_ok?(sounds)
    speaker_valid and sounds_valid
  end

  defp valid_shape?(
         "failed",
         {:missing, :missing, :missing},
         {:ok, unavailable},
         _value
       ),
       do: MapSet.equal?(MapSet.new(unavailable), MapSet.new([:speaker, :sounds]))

  defp valid_shape?(_status, _tracks, _unavailable, _value),
    do: false

  defp parse_all(values, parser) do
    Enum.reduce_while(values, {:ok, []}, fn value, {:ok, parsed} ->
      case parser.(value) do
        {:ok, item} -> {:cont, {:ok, [item | parsed]}}
        :error -> {:halt, :invalid}
      end
    end)
    |> case do
      {:ok, parsed} -> {:ok, Enum.reverse(parsed)}
      :invalid -> :invalid
    end
  end

  @max_safe_timestamp 9_007_199_254_740_991
  defp timestamp(value)
       when is_number(value) and value >= 0 and value <= @max_safe_timestamp and
              trunc(value) == value,
       do: {:ok, trunc(value)}

  defp timestamp(_value), do: :error

  defp matches_ok?({:ok, _value}), do: true
  defp matches_ok?(_value), do: false
  defp value_or_nil({:ok, value}), do: value
  defp value_or_nil(_value), do: nil
end
