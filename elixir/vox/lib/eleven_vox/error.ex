defmodule ElevenVox.Error do
  @moduledoc "Typed SDK failure. Inspect cause explicitly for provider errors."
  @derive {Inspect, except: [:cause]}
  defexception [:kind, :code, :cause, :message, :generation_id, :recoverable]

  @typedoc "Stable failure category for programmatic handling."
  @type kind ::
          :token_unavailable | :invalid_token | :rpc | :closed | :timeout | :protocol | :rejected
  @typedoc "Failure details with optional status, generation, and private provider cause."
  @type t :: %__MODULE__{
          kind: kind(),
          code: term(),
          generation_id: String.t() | nil,
          recoverable: boolean() | nil,
          cause: term(),
          message: String.t()
        }

  @doc "Build an error result with public text separate from the provider cause."
  def fail(kind, message, cause \\ nil),
    do: {:error, %__MODULE__{kind: kind, message: message, cause: cause}}

  @doc "Keep the gRPC status and redact the current bearer from server diagnostics."
  def rpc(%{status: code, message: message}, token) when is_integer(code) do
    message = message || ""
    safe = if token, do: String.replace(message, token, "[redacted]"), else: message
    {:error, %__MODULE__{kind: :rpc, code: code, message: safe}}
  end

  def rpc(_, _), do: {:error, %__MODULE__{kind: :rpc, code: 2, message: "transport failure"}}
end
