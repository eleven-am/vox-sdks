defmodule ElevenVox.Gateway.Setup do
  @moduledoc false
  alias ElevenVox.Session

  @doc "Race the application hook against the control stream, preserving any terminal reason."
  def run(%{on_session: hook, request: request}, call) do
    tag = make_ref()

    with :ok <- Session.subscribe(call, tag) do
      task = Task.async(fn -> invoke(hook, request, call) end)
      await_hook(task, tag)
    end
  end

  def run(%{on_session: _}, _), do: :refused

  def run(_, call) do
    case ElevenVox.configure(call, []) do
      {:error, _} = failure ->
        case Session.admit(call) do
          {:ended, _} = ended -> ended
          _ -> failure
        end

      result ->
        result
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
        Task.ignore(task)
        outcome

      {^tag, reason} ->
        Task.shutdown(task, :brutal_kill)
        {:ended, reason}

      {:DOWN, ^ref, _, _, _} ->
        :refused
    end
  end
end
