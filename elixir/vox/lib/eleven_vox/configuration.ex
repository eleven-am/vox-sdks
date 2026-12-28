defmodule ElevenVox.Configuration do
  @moduledoc false
  alias ElevenVox.Error
  defstruct [:active, queue: :queue.new(), applied: %{}]

  @doc "Keep the settings omitted from Vox's first acknowledgement."
  def new(first), do: %__MODULE__{applied: flags(first)}

  defp flags(%{msg: {:session_update, m}}),
    do: Map.take(m, [:speech_context, :include_word_timestamps])

  defp flags(_), do: %{}

  @doc "Queue an update without changing the last accepted settings."
  def request(s, from, msg), do: %{s | queue: :queue.in({from, msg}, s.queue)}

  @doc "Release the oldest update only when its predecessor has been answered."
  def take(%{active: nil} = s) do
    case :queue.out(s.queue) do
      {:empty, _} -> :empty
      {{:value, {from, msg}}, rest} -> {msg, %{s | active: {from, flags(msg)}, queue: rest}}
    end
  end

  def take(_), do: :empty

  @doc "Resolve only session acknowledgements and unscoped configuration refusals."
  def observe(%{active: {from, flags}} = s, {:session_created, _} = event) do
    GenServer.reply(from, :ok)
    observe(%{s | active: nil, applied: flags}, event)
  end

  def observe(%{active: {from, _}} = s, {:error, %{generation_id: id} = m} = event)
      when id in [nil, ""] do
    GenServer.reply(from, {:error, struct(Error, Map.put(m, :kind, :rejected))})
    {%{s | active: nil}, event}
  end

  def observe(s, {:session_created, m}) do
    data = Map.merge(Map.from_struct(m), s.applied) |> Map.delete(:__unknown_fields__)
    {s, {:session_created, data}}
  end

  def observe(s, event), do: {s, event}

  @doc "Settle all waiting callers on stream termination."
  def finish(s, reason) do
    if s.active, do: GenServer.reply(elem(s.active, 0), reason)
    for {from, _} <- :queue.to_list(s.queue), do: GenServer.reply(from, reason)
    %__MODULE__{applied: s.applied}
  end
end
