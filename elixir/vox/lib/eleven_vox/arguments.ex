defmodule ElevenVox.Arguments do
  @moduledoc false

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

  defp validate(:audio, %{pcm16: data})
       when not is_binary(data) or byte_size(data) == 0 or rem(byte_size(data), 2) != 0,
       do: raise(ArgumentError, "expected complete PCM16 samples")

  defp validate(:offer, %{offer: %{sdp: sdp}}) do
    unless is_binary(sdp) and String.trim(sdp) != "",
      do: raise(ArgumentError, "expected an SDP offer")
  end

  defp validate(:opus_frame, %{data: data, channels: channels, sample_rate: rate}) do
    unless is_binary(data) and byte_size(data) in 1..1275 and channels in [0, 1, 2] and
             rate in [0, 8000, 12000, 16000, 24000, 48000],
           do: raise(ArgumentError, "invalid Opus frame")
  end

  defp validate(field, %{sample_rate: rate}) when field in [:session_update, :audio, :config] do
    unless is_integer(rate) and (rate == 0 or rate in 8000..48000),
      do: raise(ArgumentError, "invalid sample rate")
  end

  defp validate(_, _), do: :ok
end
