defmodule ElevenVox.Gateway.Setup do
  @moduledoc false
  alias ElevenVox.Session

  @doc "Race the application hook against the control stream, preserving any terminal reason."
  def run(%{on_session: hook, request: request}, {_, pid} = call) when is_function(hook, 2) do
    tag = make_ref()

    with :ok <- Session.subscribe(pid, tag) do
      task = Task.async(fn -> invoke(hook, request, call) end)
      await_hook(task, call, tag)
    end
  end

  def run(_, call) do
    with :ok <- ElevenVox.configure(call, []), do: Session.admit(call)
  end

  defp invoke(hook, request, call) do
    hook.(request, call)
  catch
    _, _ -> :refused
  end

  defp await_hook(%Task{ref: ref} = task, call, tag) do
    receive do
      {^ref, outcome} ->
        Process.demonitor(ref, [:flush])
        with :ok <- outcome, do: Session.admit(call)

      {^tag, reason} ->
        Task.shutdown(task, :brutal_kill)
        {:ended, reason}

      {:DOWN, ^ref, _, _, _} ->
        :refused
    end
  end
end
