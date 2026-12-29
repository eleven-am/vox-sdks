defmodule ElevenVox.ConnectionTest do
  use ExUnit.Case, async: false
  alias ElevenVox, as: V
  @unavailable GRPC.Status.unavailable()

  @connected [:grpc, :client, :connection, :connected]
  @deadline 2000
  @ok {[%Vox.HealthResponse{status: "ok"}], :done}
  @drop {[], :drop}

  defp start(health) do
    {_, url} = V.Fake.start(self(), %{"Health" => V.Fake.sequence(health)})
    {:ok, client} = V.connect(url)
    ref = client.channel.ref
    V.Probe.forward([@connected], &(&1.name == ref))
    on_exit(fn -> V.close(client) end)
    client
  end

  test "the shared channel redials and serves the next unary call" do
    client = start([@drop, @ok])
    assert {:error, %{kind: :rpc, code: @unavailable}} = V.health(client)
    assert_receive {:telemetry, @connected, _}, @deadline
    assert {:ok, _} = V.health(client)
    assert {:ok, call} = V.converse(client)
    assert :ok = V.close(call)
  end

  test "a server UNAVAILABLE after a redial stays rpc" do
    client = start([@drop, {[], {@unavailable, "overloaded"}}, @ok])
    assert {:error, %{kind: :rpc, code: @unavailable}} = V.health(client)
    assert_receive {:telemetry, @connected, _}, @deadline
    assert {:error, %{kind: :rpc, code: @unavailable, message: "overloaded"}} = V.health(client)
    assert {:ok, _} = V.health(client)
  end

  test "a unary call during a GOAWAY drain fails rpc 14, then the client redials" do
    client = start([{[%Vox.HealthResponse{status: "ok"}], :goaway}, @ok])
    first = Task.async(fn -> V.health(client) end)
    assert_receive {:draining, fake}, @deadline
    assert_receive {:request, "Health", _}

    assert {:error, %{kind: :rpc, code: @unavailable}} = V.health(client)

    send(fake, :end_drain)
    assert {:ok, _} = Task.await(first, @deadline)
    assert_receive {:telemetry, @connected, _}, @deadline
    assert {:ok, _} = V.health(client)
  end

  test "a shared transport drop leaves open sessions running" do
    client = start([@drop, @ok])
    {:ok, call} = V.converse(client)
    assert {:error, %{kind: :rpc, code: @unavailable}} = V.health(client)
    assert :ok = V.configure(call, [])
    assert :ok = V.close(call)
  end

  test "a GOAWAY on a session's connection ends it with rpc 14 at the next write" do
    {_, url} = V.Fake.start(self())
    {:ok, client} = V.connect(url)
    on_exit(fn -> V.close(client) end)
    {:ok, call} = V.converse(client)
    reader = Task.async(fn -> assert_raise V.Error, fn -> Enum.to_list(V.events(call)) end end)
    start = Task.async(fn -> V.start_response_and_wait(call, [generation_id: "goaway"], 5000) end)
    assert_receive {:draining, _}, @deadline

    assert :ok = V.send_audio(call, :binary.copy(<<0>>, 6400), 16000)
    assert %{kind: :rpc, code: @unavailable} = Task.await(reader, @deadline)
    assert {:error, %{kind: :rpc, code: @unavailable}} = Task.await(start, @deadline)
  end
end
