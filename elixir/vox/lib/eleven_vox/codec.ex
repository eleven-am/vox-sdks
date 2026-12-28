defmodule ElevenVox.Codec do
  @moduledoc false
  @behaviour GRPC.Codec

  @impl true
  def name, do: GRPC.Codec.Proto.name()

  @impl true
  def encode(value, opts \\ []), do: GRPC.Codec.Proto.encode(value, opts)

  @impl true
  def decode(bytes, module) do
    GRPC.Codec.Proto.decode(bytes, module)
  rescue
    _ -> :malformed_protobuf
  end
end
