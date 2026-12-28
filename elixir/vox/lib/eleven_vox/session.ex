defmodule ElevenVox.Session do
  @moduledoc false
  alias ElevenVox.{Arguments, Call, Error, SessionServer}
  @command_timeout 5_000
  @close_timeout 5_000

  @doc "Wait for the required opening event before returning the caller's handle."
  def open(client, method, first, opts) do
    timeout = Arguments.timeout!(opts[:timeout])
    Arguments.check!(first)
    {:ok, pid} = GenServer.start(SessionServer, self())

    with :ok <- call_or_cancel(pid, {:open, client, method, first, opts[:expected]}, timeout),
         do: {:ok, Call.new(pid, first)}
  end

  @doc "Watch for an upstream end during admission."
  def subscribe(call, tag), do: request(call, {:subscribe, tag})

  @doc "Release the setup watcher only if the control call is live."
  def admit(call), do: request(call, :admit)

  @doc "Validate and send one command before the write deadline."
  def command(call, key, value), do: request(call, {:write, Call.frame(call, key, value)})

  @doc "Wait for an applied configuration or an explicit refusal."
  def configure(call, settings) do
    msg = Call.frame(call, :session_update, settings)
    request(call, {:configure, msg}, :infinity)
  end

  @doc "End transcription input without imposing a deadline on late results."
  def finish(call) do
    msg = Call.frame(call, :end_of_stream, %Vox.EndOfStream{})
    request(call, {:finish, msg})
  end

  @doc "Register the generation before writing the proposal."
  def start(call, start, timeout) do
    msg = Call.frame(call, :response_start, start)
    Arguments.timeout!(timeout)
    request(call, {:start, msg, start.generation_id, timeout}, :infinity)
  end

  @doc "Return the single ordered enumerable including acknowledgements."
  def events(call) do
    Stream.unfold(call, fn handle ->
      case request(handle, :next, :infinity) do
        :end -> nil
        {:error, %Error{} = error} -> raise error
        event -> {event, handle}
      end
    end)
  end

  @doc "Close the sending side and allow at most five seconds for trailers."
  def close(call, reason) do
    pid = Call.pid(call)
    last = Call.last(call, reason)
    call_or_drain(pid, {:close, last})
  end

  defp call_or_drain(pid, message) do
    GenServer.call(pid, message, @close_timeout)
  catch
    :exit, {:timeout, _} ->
      send(pid, :close_timeout)
      :ok

    :exit, _ ->
      :ok
  end

  defp request(call, message, timeout \\ @command_timeout) do
    case call_or_cancel(Call.pid(call), message, timeout) do
      {:invalid, why} -> raise ArgumentError, why
      result -> result
    end
  end

  defp call_or_cancel(pid, message, timeout) do
    GenServer.call(pid, message, timeout)
  catch
    :exit, {:timeout, _} ->
      GenServer.cast(pid, :cancel)
      Error.fail(:timeout, timeout_label(message))

    :exit, _ ->
      Error.fail(:closed, "call ended")
  end

  defp timeout_label({:open, _, _, _, _}), do: "opening"
  defp timeout_label(_), do: "command"
end
