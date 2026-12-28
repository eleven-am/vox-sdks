defmodule ElevenVox.Reader do
  @moduledoc false
  alias ElevenVox.{Client, Error, Event}

  @doc "Read from the adapter once, synchronizing delivery with the bounded call queue."
  def run(owner, stream, token) do
    case GRPC.Stub.recv(stream, timeout: :infinity) do
      {:ok, items} -> Enum.each(items, &forward(owner, &1, token))
      {:error, e} -> send(owner, Client.result({:error, e}, token))
    end
  rescue
    e in Error -> send(owner, {:error, e})
  catch
    :exit, _ -> send(owner, Error.fail(:closed, "stream interrupted"))
  end

  defp forward(owner, item, token) do
    case Client.result(item, token) do
      {:ok, msg} -> deliver(owner, Event.decode(msg), token)
      {:error, err} -> raise err
    end
  end

  defp deliver(_, :skip, _), do: :ok

  defp deliver(owner, {kind, %{message: message} = m}, token) when is_binary(token) do
    deliver(owner, {kind, %{m | message: String.replace(message, token, "[redacted]")}}, nil)
  end

  defp deliver(owner, event, _), do: GenServer.call(owner, {:event, event}, :infinity)
end
