defmodule ElevenVox.Gateway.Setup do
  @moduledoc false
  alias ElevenVox.Session

  @doc "Race the application hook against the control stream, preserving any terminal reason."
  def run(%{on_session: hook, request: request}, {_, pid} = call) when is_function(hook, 2) do
    tag = make_ref()

    with :ok <- Session.subscribe(pid, tag) do
      task = Task.async(fn -> invoke(hook, request, call) end)
      await_hook(task, tag)
    end
  end

  def run(_, call) do
    case ElevenVox.configure(call, []) do
      {:error, %ElevenVox.Error{kind: :closed}} -> Session.admit(call)
      result -> result
    end
  end

  defp invoke(hook, request, call) do
    hook.(request, call)
  catch
    _, _ -> :refused
  end

  defp await_hook(%Task{ref: ref} = task, tag) do
    receive do
      {^ref, outcome} ->
        Process.demonitor(ref, [:flush])
        outcome

      {^tag, reason} ->
        Task.shutdown(task, :brutal_kill)
        {:ended, reason}

      {:DOWN, ^ref, _, _, _} ->
        :refused
    end
  end
end
