defmodule ElevenVox.Call do
  @moduledoc "An opaque single-reader call tied to the process that opened it."
  alias ElevenVox.Arguments
  @enforce_keys [:kind, :pid]
  defstruct [:kind, :pid]
  @typedoc "A handle for one transcription, PCM conversation or RTC control stream."
  @opaque t :: %__MODULE__{kind: :transcription | :conversation | :rtc, pid: pid()}

  @doc false
  @spec new(pid(), struct()) :: t()
  def new(pid, %type{}), do: %__MODULE__{pid: pid, kind: kind(type)}

  @doc false
  @spec pid(t()) :: pid()
  def pid(%__MODULE__{pid: pid}), do: pid
  def pid(_), do: raise(ArgumentError, "expected a Vox call")

  @doc false
  @spec frame(t(), atom(), struct()) :: struct()
  def frame(%__MODULE__{kind: kind}, field, payload) do
    msg = struct!(input(kind), msg: {field, payload})
    Arguments.check!(msg)
    msg
  end

  def frame(_, _, _), do: raise(ArgumentError, "expected a Vox call")

  @doc false
  @spec last(t(), String.t()) :: struct() | nil
  def last(%__MODULE__{kind: :rtc} = call, reason),
    do: frame(call, :close, %Vox.RtcControlClose{reason: reason})

  def last(%__MODULE__{}, _), do: nil

  for {kind, type} <- [
        transcription: Vox.StreamInput,
        conversation: Vox.ConverseClientMessage,
        rtc: Vox.RtcControlClientMessage
      ] do
    defp kind(unquote(type)), do: unquote(kind)
    defp input(unquote(kind)), do: unquote(type)
  end
end
