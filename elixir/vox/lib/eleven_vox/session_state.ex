defmodule ElevenVox.SessionState do
  @moduledoc false
  alias ElevenVox.{Client, PendingStarts, SessionUpdates}

  @enforce_keys [:owner]
  defstruct [
    :owner,
    :connection,
    :private,
    :stream,
    :transport,
    :reader,
    :config,
    :waiting,
    phase: :new,
    pending: %{},
    queue: :queue.new()
  ]

  @doc "Resolve all queued and in-flight operations before draining or discarding the stream."
  def settle(s, error) do
    %{
      s
      | config: SessionUpdates.finish(s.config, error),
        pending: PendingStarts.finish(s.pending, error)
    }
  end

  @doc "Release the resources acquired so far, including a stream whose first write failed."
  def release(%__MODULE__{private: nil}), do: :ok

  def release(s) do
    if s.transport, do: Process.demonitor(s.transport, [:flush])
    if s.reader, do: Process.exit(elem(s.reader, 0), :shutdown)
    Client.close(s.private)
  after
    if s.stream, do: Client.stop_response(s.stream)
  end
end
