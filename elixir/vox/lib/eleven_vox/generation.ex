defmodule ElevenVox.Generation do
  @moduledoc false
  @doc "Create a version-four UUID for an independent generation or reference."
  @spec uuid() :: String.t()
  def uuid do
    <<a::48, _::4, b::12, _::2, c::62>> = :crypto.strong_rand_bytes(16)

    <<x::binary-size(8), y::binary-size(4), z::binary-size(4), u::binary-size(4), v::binary>> =
      Base.encode16(<<a::48, 4::4, b::12, 2::2, c::62>>, case: :lower)

    Enum.join([x, y, z, u, v], "-")
  end
end
