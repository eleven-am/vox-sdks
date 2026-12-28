defmodule ElevenVox.PendingStarts do
  @moduledoc false
  alias ElevenVox.Error

  @doc "Reserve a generation and bind its timeout to this specific waiter."
  def register(pending, id, from, timeout) do
    if Map.has_key?(pending, id) do
      {:invalid, "generation already pending"}
    else
      timer = Process.send_after(self(), {:expired, id, from}, timeout)
      {:ok, Map.put(pending, id, {from, timer})}
    end
  end

  @doc "Resolve a correlated event without consuming the caller's copy."
  def observe(pending, {:response_created, m}),
    do: reply(pending, m.generation_id, {:accepted, m})

  def observe(pending, {:error, %{generation_id: id} = m}), do: reply(pending, id, {:rejected, m})
  def observe(pending, _), do: pending

  @doc "Ignore stale timeouts for a previously completed proposal."
  def expire(pending, id, from) do
    case pending[id] do
      {^from, _} ->
        reply(
          pending,
          id,
          {:error, %Error{kind: :timeout, message: "response start", generation_id: id}}
        )

      _ ->
        pending
    end
  end

  defp reply(pending, id, outcome) do
    case Map.pop(pending, id) do
      {nil, _} ->
        pending

      {{from, timer}, remaining} ->
        Process.cancel_timer(timer)
        GenServer.reply(from, outcome)
        remaining
    end
  end

  @doc "Stop timers and release all callers as soon as the session ends."
  def finish(pending, error) do
    Enum.reduce(Map.keys(pending), pending, &reply(&2, &1, error))
  end
end
