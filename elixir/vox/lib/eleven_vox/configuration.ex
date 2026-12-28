defmodule ElevenVox.Configuration do
  @moduledoc false
  alias ElevenVox.Error

  @doc "Keep one uncorrelated update on the wire and retain the other callers in order."
  def request(%{update: nil} = s, from, msg, write), do: send_update(s, from, msg, write)
  def request(s, from, msg, _), do: %{s | updates: :queue.in({from, msg}, s.updates)}

  defp send_update(s, from, msg, write) do
    case write.(s.stream, msg) do
      {:ok, stream} ->
        %{s | stream: stream, update: {from, flags(msg)}}

      failure ->
        GenServer.reply(from, failure)
        send(self(), failure)
        s
    end
  end

  @doc "Extract the settings omitted from Vox's session acknowledgement."
  def flags(%{msg: {:session_update, m}}),
    do: Map.take(m, [:speech_context, :include_word_timestamps])

  def flags(_), do: %{}

  @doc "Project the settings at acknowledgement time, before any subsequent update."
  def applied(s, m, flags) do
    data = Map.merge(Map.from_struct(m), flags) |> Map.delete(:__unknown_fields__)
    {%{s | rate: m.sample_rate, initial_flags: flags}, {:session_created, data}}
  end

  @doc "Keep response generation errors separate from unscoped configuration refusals."
  def observe(%{update: {from, flags}} = s, {:session_created, m}, write) do
    {next, event} = applied(s, m, flags)
    GenServer.reply(from, :ok)
    {advance(next, write), event}
  end

  def observe(%{update: {from, _}} = s, {:error, %{generation_id: id} = m} = event, write)
      when id in [nil, ""] do
    GenServer.reply(from, {:error, struct(Error, Map.put(m, :kind, :rejected))})
    {advance(s, write), event}
  end

  def observe(s, {:session_created, m}, _), do: applied(s, m, s.initial_flags)

  def observe(s, event, _), do: {s, event}

  defp advance(s, write) do
    case :queue.out(s.updates) do
      {:empty, _} ->
        %{s | update: nil}

      {{:value, {from, msg}}, rest} ->
        send_update(%{s | updates: rest, update: nil}, from, msg, write)
    end
  end

  @doc "Settle all waiting callers on stream termination."
  def finish(s, reason) do
    if s.update, do: GenServer.reply(elem(s.update, 0), reason)
    for {from, _} <- :queue.to_list(s.updates), do: GenServer.reply(from, reason)
    %{s | update: nil, updates: :queue.new()}
  end
end
