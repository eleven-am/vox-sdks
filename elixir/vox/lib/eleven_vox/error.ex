defmodule ElevenVox.Error do
  @moduledoc "Typed SDK failure. Inspect cause explicitly for provider errors."
  @unknown_status 2
  @derive {Inspect, except: [:cause]}
  defexception [:kind, :code, :cause, :message, :generation_id, :recoverable]

  @typedoc "Stable failure category for programmatic handling."
  @type kind ::
          :token_unavailable | :invalid_token | :rpc | :closed | :timeout | :protocol | :rejected
  @typedoc "RPC failures carry a transport status. A rejected command carries the Vox code when supplied."
  @type t ::
          %__MODULE__{kind: :rpc, code: non_neg_integer(), message: String.t()}
          | %__MODULE__{
              kind: :rejected,
              code: ElevenVox.Event.code() | nil,
              generation_id: String.t() | nil,
              recoverable: boolean() | nil,
              message: String.t()
            }
          | %__MODULE__{
              kind: :token_unavailable | :invalid_token | :closed | :timeout | :protocol,
              code: nil,
              generation_id: String.t() | nil,
              cause: term(),
              message: String.t()
            }

  @doc "Preserve the fields of a rejected command or stream opening."
  def rejected(fields), do: {:error, struct(__MODULE__, Map.put(fields, :kind, :rejected))}

  @doc "Redact the current bearer from public server diagnostics."
  def redact(message, nil), do: message
  def redact(message, token), do: String.replace(message, token, "[redacted]")

  @doc "Build an error result with public text separate from the provider cause."
  def fail(kind, message, cause \\ nil),
    do: {:error, %__MODULE__{kind: kind, message: message, cause: cause}}

  @doc "Keep the gRPC status and redact the current bearer from server diagnostics."
  def rpc(%{status: code, message: message}, token) when is_integer(code) do
    message = message || ""
    safe = redact(message, token)
    {:error, %__MODULE__{kind: :rpc, code: code, message: safe}}
  end

  def rpc(_, _),
    do: {:error, %__MODULE__{kind: :rpc, code: @unknown_status, message: "transport failure"}}
end
