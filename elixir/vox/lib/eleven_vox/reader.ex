defmodule ElevenVox.Reader do
  @moduledoc false
  alias ElevenVox.{Error, Event, Outcome}

  @doc "Read from the adapter once, synchronizing delivery with the bounded call queue."
  def run(owner, stream, token) do
    outcome = Outcome.call(fn -> read(owner, stream, token) end, token, "reading")
    if match?({:error, _}, outcome), do: send(owner, outcome)
  end

  defp read(owner, stream, token) do
    with {:ok, items} <- Outcome.result(GRPC.Stub.recv(stream, timeout: :infinity), token) do
      Enum.reduce_while(items, :ok, fn item, _ -> forward(owner, item, token) end)
    end
  end

  defp forward(owner, item, token) do
    case Outcome.result(item, token) do
      {:ok, msg} ->
        forward_decoded(owner, Event.decode(msg), token)

      {:error, _} = failure ->
        {:halt, failure}
    end
  end

  defp forward_decoded(_, {:error, %Error{}} = failure, _), do: {:halt, failure}

  defp forward_decoded(owner, event, token) do
    case deliver(owner, event, token) do
      :ok -> {:cont, :ok}
      {:error, %Error{kind: :closed}} -> {:halt, :ok}
    end
  end

  defp deliver(_, :skip, _), do: :ok

  defp deliver(owner, {kind, %{message: message} = m}, token) when is_binary(token) do
    deliver(owner, {kind, %{m | message: Error.redact(message, token)}}, nil)
  end

  defp deliver(owner, event, _), do: GenServer.call(owner, {:event, event}, :infinity)
end
