defmodule ElevenVox.Probe do
  @moduledoc "Forward matching telemetry events to the test process as `{:telemetry, event, metadata}`."

  @doc "Forward events whose metadata satisfies the filter until the test exits."
  def forward(events, filter) do
    id = {__MODULE__, make_ref()}
    :telemetry.attach_many(id, events, &__MODULE__.relay/4, {self(), filter})
    ExUnit.Callbacks.on_exit(fn -> :telemetry.detach(id) end)
  end

  @doc false
  def relay(event, _measurements, metadata, {owner, filter}) do
    if filter.(metadata), do: send(owner, {:telemetry, event, metadata})
  end

  @doc "A filter for events of the connections dialed to the loopback fake at this URL."
  def target(url),
    do: fn metadata -> inspect(metadata[:target]) =~ to_string(URI.parse(url).port) end
end
