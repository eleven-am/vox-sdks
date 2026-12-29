defmodule ElevenVox.SpeechContextSpan do
  @moduledoc "A timestamped speaker-emotion or vocal-event span."

  @enforce_keys [:label, :start_ms, :end_ms]
  defstruct [:label, :start_ms, :end_ms]

  @typedoc "An emotion or vocal event with a label and millisecond bounds."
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

  @typedoc "A sound interval with a peak score from zero to one inclusive."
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
  @typedoc "Version 2 speech enrichment with nil for unavailable tracks."
  @type t :: %__MODULE__{
          schema_version: 2,
          status: status(),
          emotions: [SpeechContextSpan.t()] | nil,
          vocal: [SpeechContextSpan.t()] | nil,
          sounds: [SpeechContextSoundSpan.t()] | nil,
          unavailable: [track()] | nil
        }

  @doc "Return v2 speech context or nil when absent, unsupported or malformed."
  @spec decode(Google.Protobuf.Struct.t() | nil) :: t() | nil
  def decode(nil), do: nil
  def decode(%Google.Protobuf.Struct{} = value), do: decode_map(context_map(value))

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

  @statuses %{"complete" => :complete, "partial" => :partial, "failed" => :failed}

  defp decode_map(%{"schema_version" => version, "status" => wire_status} = value)
       when version == 2 and is_map_key(@statuses, wire_status) do
    status = Map.fetch!(@statuses, wire_status)
    emotions = spans(Map.get(value, "emotions", :missing))
    vocal = spans(Map.get(value, "vocal", :missing))
    sounds = sound_spans(Map.get(value, "sounds", :missing))
    unavailable = tracks(Map.get(value, "unavailable", :missing))

    if valid_shape?(status, {emotions, vocal, sounds}, unavailable) do
      %__MODULE__{
        schema_version: 2,
        status: status,
        emotions: value_or_nil(emotions),
        vocal: value_or_nil(vocal),
        sounds: value_or_nil(sounds),
        unavailable: value_or_nil(unavailable)
      }
    end
  end

  defp decode_map(_value), do: nil

  defp spans(values), do: parse_all(values, &span/1)
  defp sound_spans(values), do: parse_all(values, &sound_span/1)

  defp span(%{"label" => label, "start_ms" => first, "end_ms" => last})
       when is_binary(label) and label != "" do
    with {:ok, start_ms} <- timestamp(first),
         {:ok, end_ms} <- timestamp(last),
         true <- end_ms > start_ms do
      {:ok, %SpeechContextSpan{label: label, start_ms: start_ms, end_ms: end_ms}}
    else
      _ -> :error
    end
  end

  defp span(_), do: :error

  defp sound_span(%{"score" => score} = value)
       when is_number(score) and score >= 0 and score <= 1 do
    with {:ok, interval} <- span(value) do
      {:ok,
       %SpeechContextSoundSpan{
         label: interval.label,
         start_ms: interval.start_ms,
         end_ms: interval.end_ms,
         score: score * 1.0
       }}
    end
  end

  defp sound_span(_), do: :error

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

  defp valid_shape?(:complete, {{:ok, _}, {:ok, _}, {:ok, _}}, :missing), do: true

  defp valid_shape?(:partial, {emotions, vocal, sounds}, {:ok, [track]}) do
    speaker_valid =
      if track == :speaker,
        do: emotions == :missing and vocal == :missing,
        else: matches_ok?(emotions) and matches_ok?(vocal)

    sounds_valid = if track == :sounds, do: sounds == :missing, else: matches_ok?(sounds)
    speaker_valid and sounds_valid
  end

  defp valid_shape?(
         :failed,
         {:missing, :missing, :missing},
         {:ok, unavailable}
       ),
       do: MapSet.equal?(MapSet.new(unavailable), MapSet.new([:speaker, :sounds]))

  defp valid_shape?(_status, _tracks, _unavailable),
    do: false

  defp parse_all(:missing, _parser), do: :missing
  defp parse_all(values, _parser) when not is_list(values), do: :invalid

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
