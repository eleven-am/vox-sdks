defmodule ElevenVox.Outcome do
  @moduledoc """
  The one place that turns grpc outcomes into SDK results.

  A failure that carries a gRPC status is an `:rpc` error, whoever built it, so a
  lost transport (grpc reports it as UNAVAILABLE) is `:rpc` like a server status.
  `:closed` is reserved for ends the SDK observes itself: an end with no status,
  an exit of the call, or a close requested by the caller.
  """
  alias ElevenVox.Error

  @transport_failure "transport failure"
  @interrupted "stream interrupted"

  @doc "Translate one decoded grpc item or reply, redacting the bearer from server text."
  def result({:ok, %Error{} = error}, _token), do: {:error, error}
  def result({:ok, _} = ok, _token), do: ok
  def result({:error, %GRPC.RPCError{} = error}, token), do: Error.rpc(error, token)
  def result({:error, _}, _token), do: interrupted()

  @doc """
  Run a grpc call and translate what it raises or exits with. A raised `GRPC.RPCError`
  is an `:rpc` error. A call that outlasts its wait is a `:timeout` named `what`. Any
  other exit is an interrupted stream. The function translates its own return value.
  """
  def call(fun, token, what) do
    fun.()
  rescue
    error in GRPC.RPCError -> Error.rpc(error, token)
  catch
    :exit, {:timeout, _} -> Error.fail(:timeout, what)
    :exit, _ -> interrupted()
  end

  @doc "A stream or call that ended without a gRPC status."
  def interrupted, do: Error.fail(:closed, @interrupted)

  @doc "A connection attempt that did not produce a usable channel."
  def connect_failed(%GRPC.RPCError{} = error), do: Error.rpc(error, nil)

  def connect_failed(_reason),
    do: {:error, %Error{kind: :rpc, code: GRPC.Status.unknown(), message: @transport_failure}}
end
