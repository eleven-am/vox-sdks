defmodule ElevenVox.ResponseLifetimeTest do
  use ExUnit.Case, async: false
  alias ElevenVox, as: V
  alias GRPC.Client.Adapters.Mint.StreamResponseProcess

  @deadline 1500

  setup context do
    routes = if context[:stall], do: %{"Converse" => fn _ -> {[], :hold} end}, else: %{}
    {_, url} = V.Fake.start(self(), routes)
    {:ok, client} = V.connect(url)
    on_exit(fn -> V.close(client) end)
    %{client: client, baseline: responses()}
  end

  test "an opener exit releases the response process", %{client: client, baseline: before} do
    owner =
      Task.async(fn ->
        {:ok, call} = V.converse(client)

        receive do
          :exit -> call
        end
      end)

    assert_receive {:request, "Converse", _}, @deadline
    watch = watch_response(before)
    send(owner.pid, :exit)
    Task.await(owner)
    assert_released(watch, before)
  end

  test "a disconnect during header submission releases the worker before a stream is returned", %{
    client: client,
    baseline: before
  } do
    owner = self()

    method = fn channel, opts ->
      {:ok, _} = GRPC.Stub.disconnect(channel)

      try do
        Vox.ConversationService.Stub.converse(channel, opts)
      after
        send(owner, {:started, MapSet.difference(responses(), before) |> MapSet.to_list()})
      end
    end

    first = %Vox.ConverseClientMessage{msg: {:session_update, %Vox.ConversationSessionUpdate{}}}

    assert {:error, %V.Error{kind: :closed}} =
             V.Session.open(client, method, first, expected: :session_created, timeout: @deadline)

    assert_receive {:started, [pid]}
    assert_released(Process.monitor(pid), before)
  end

  @tag :stall
  test "an opening timeout releases the response process", %{client: client, baseline: before} do
    parent = self()

    task =
      Task.async(fn ->
        send(parent, {:result, V.converse(client, [], @deadline)})

        receive do
          :exit -> :ok
        end
      end)

    assert_receive {:request, "Converse", _}, @deadline
    watch = watch_response(before)
    assert_receive {:result, {:error, %V.Error{kind: :timeout}}}, @deadline * 2
    assert_released(watch, before)
    send(task.pid, :exit)
    Task.await(task)
  end

  test "closing the parent releases the response process before the opener exits", %{
    client: client,
    baseline: before
  } do
    {:ok, _call} = V.converse(client)
    watch = watch_response(before)
    assert :ok = V.close(client)
    assert_released(watch, before)
  end

  defp watch_response(before) do
    assert [pid] = MapSet.difference(responses(), before) |> MapSet.to_list()
    Process.monitor(pid)
  end

  defp assert_released(ref, before) do
    assert_receive {:DOWN, ^ref, :process, _, _}, @deadline
    assert MapSet.difference(responses(), before) == MapSet.new()
  end

  defp responses do
    for pid <- Process.list(),
        :proc_lib.translate_initial_call(pid) == {StreamResponseProcess, :init, 1},
        into: MapSet.new(),
        do: pid
  end
end
