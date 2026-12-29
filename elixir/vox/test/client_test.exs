defmodule ElevenVox.ClientTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V

  test "hostnames reach the adapter with the original authority" do
    {_, url} = V.Fake.start(self())
    assert {:ok, client} = V.connect(String.replace(url, "127.0.0.1", "localhost"))
    assert {:ok, %{status: "ok"}} = V.health(client)
    assert :ok = V.close(client)
  end

  test "the fake ignores a half-close after sending unary trailers" do
    {_, url} = V.Fake.start(self())
    {:ok, client} = V.connect(url)
    on_exit(fn -> V.close(client) end)

    assert {:ok, %Vox.HealthResponse{}} = V.health(client)
    assert_receive {:half_close, "Health", :ignored}, 1500
  end

  test "unexpected unary exceptions reach the caller with the original stack" do
    {_, url} = V.Fake.start(self())
    {:ok, client} = V.connect(url)
    on_exit(fn -> V.close(client) end)

    try do
      V.Client.request(client, &broken_method/3, %Vox.HealthRequest{})
      flunk("expected the unary method to raise")
    rescue
      error in ArgumentError ->
        assert error.message == "unexpected reply"
        assert [{__MODULE__, :broken_method, 3, _} | _] = __STACKTRACE__
    end
  end

  defp broken_method(_, _, _), do: raise(ArgumentError, "unexpected reply")

  test "unary methods inherit the caller chain and logger metadata" do
    {_, url} = V.Fake.start(self())
    {:ok, client} = V.connect(url)
    on_exit(fn -> V.close(client) end)
    Logger.metadata(check: :unary)
    callers = [self() | Process.get(:"$callers", [])]
    method = fn _, _, _ -> {:ok, {Process.get(:"$callers"), Logger.metadata()[:check]}} end
    assert {:ok, {^callers, :unary}} = V.Client.request(client, method, %Vox.HealthRequest{})
  end

  test "health resolves a new bearer before each request" do
    {_, url} = V.Fake.start(self())
    {:ok, seq} = Agent.start_link(fn -> 1 end)
    source = fn -> {:ok, to_string(Agent.get_and_update(seq, fn n -> {n, n + 1} end))} end
    assert {:ok, client} = V.connect(url, source)

    for i <- 1..2 do
      assert {:ok, %Vox.HealthResponse{status: "ok"}} = V.health(client)
      assert_receive {:headers, "Health", got}
      assert got == "Bearer #{i}"
    end

    assert :ok = V.close(client)
  end
end

defmodule ElevenVox.PoolGuardTest do
  use ExUnit.Case, async: false

  test "connect rejects grpc's connection pool" do
    previous = Application.fetch_env(:grpc, :pool_enabled)
    Application.put_env(:grpc, :pool_enabled, true)

    on_exit(fn ->
      case previous do
        {:ok, value} -> Application.put_env(:grpc, :pool_enabled, value)
        :error -> Application.delete_env(:grpc, :pool_enabled)
      end
    end)

    assert_raise ArgumentError, ~r/pool_enabled/, fn ->
      ElevenVox.connect("http://127.0.0.1:1")
    end
  end
end
