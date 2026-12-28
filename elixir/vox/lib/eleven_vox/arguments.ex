defmodule ElevenVox.Arguments do
  @moduledoc false
  alias ElevenVox.Audio.Rules

  @doc "Require a keyword list before reading or validating any option."
  def options!(opts, allowed) do
    unless Keyword.keyword?(opts), do: raise(ArgumentError, "expected keyword options")
    Keyword.validate!(opts, allowed)
  end

  @doc "Reject unsupported timer values before creating a session or waiter."
  def timeout!(ms) when is_integer(ms) and ms in 0..4_294_967_295, do: ms
  def timeout!(_), do: raise(ArgumentError, "invalid timeout")

  @doc "Validate outbound commands in the caller, before the session owns them."
  def check!(%type{msg: {field, payload}} = msg) do
    unless type in [Vox.StreamInput, Vox.ConverseClientMessage, Vox.RtcControlClientMessage] and
             Map.has_key?(type.__message_props__().field_tags, field),
           do: raise(ArgumentError, "unsupported command")

    validate(field, payload)
    encode!(msg)
  end

  @doc "Check protobuf types without exposing field values in transport diagnostics."
  def encode!(msg) do
    Protobuf.encode_to_iodata(msg)
    :ok
  rescue
    _ in Protobuf.EncodeError -> raise ArgumentError, "invalid command field"
  end

  @doc "Encode a JSON event without leaking encoder internals on invalid input."
  def json!(value) do
    case Jason.encode(value) do
      {:ok, json} -> json
      _ -> raise ArgumentError, "expected a JSON value"
    end
  end

  @doc "Translate JSON-compatible synthesis parameters to a protobuf Struct."
  def params(nil), do: nil

  def params(value) when is_map(value) do
    value |> json!() |> Jason.decode!() |> Google.Protobuf.from_map()
  end

  def params(_), do: raise(ArgumentError, "expected a parameters map")

  defp validate(key, %{pcm16: data, sample_rate: rate}) when key in [:audio, :audio_append] do
    unless Rules.pcm16_frame?(data), do: raise(ArgumentError, "expected complete PCM16 samples")
    validate_rate(rate)
  end

  defp validate(:offer, %{offer: %{sdp: sdp}}) do
    unless is_binary(sdp) and String.trim(sdp) != "",
      do: raise(ArgumentError, "expected an SDP offer")
  end

  defp validate(:opus_frame, %{data: data, channels: channels, sample_rate: rate}) do
    unless is_binary(data) and byte_size(data) in 1..1275 and channels in [0, 1, 2] and
             rate in [0, 8000, 12000, 16000, 24000, 48000],
           do: raise(ArgumentError, "invalid Opus frame")
  end

  defp validate(field, %{sample_rate: rate}) when field in [:session_update, :config],
    do: validate_rate(rate)

  defp validate(_, _), do: :ok

  defp validate_rate(rate) do
    unless rate === 0 or Rules.sample_rate?(rate), do: raise(ArgumentError, "invalid sample rate")
  end
end
