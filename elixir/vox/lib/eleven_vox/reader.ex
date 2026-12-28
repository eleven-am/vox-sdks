defmodule ElevenVox.Reader do
  @moduledoc false
  alias ElevenVox.{Client, Error, Event}

  @doc "Read from the adapter once, synchronizing delivery with the bounded call queue."
  def run(owner, stream, token) do
    case GRPC.Stub.recv(stream, timeout: :infinity) do
      {:ok, items} -> Enum.reduce_while(items, :ok, fn item, _ -> forward(owner, item, token) end)
      {:error, e} -> send(owner, Client.result({:error, e}, token))
    end
  catch
    :exit, _ -> send(owner, Error.fail(:closed, "stream interrupted"))
  end

  defp forward(owner, item, token) do
    case Client.result(item, token) do
      {:ok, msg} ->
        forward_decoded(owner, Event.decode(msg), token)

      {:error, _} = failure ->
        send(owner, failure)
        {:halt, :error}
    end
  end

  defp forward_decoded(owner, {:error, %Error{}} = failure, _) do
    send(owner, failure)
    {:halt, :error}
  end

  defp forward_decoded(owner, event, token), do: {:cont, deliver(owner, event, token)}

  defp deliver(_, :skip, _), do: :ok

  defp deliver(owner, {kind, %{message: message} = m}, token) when is_binary(token) do
    deliver(owner, {kind, %{m | message: Error.redact(message, token)}}, nil)
  end

  defp deliver(owner, event, _), do: GenServer.call(owner, {:event, event}, :infinity)
end
