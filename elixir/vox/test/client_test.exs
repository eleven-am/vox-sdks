defmodule ElevenVox.ClientTest do
  use ExUnit.Case, async: true
  alias ElevenVox, as: V

  test "hostnames reach the adapter with the original authority" do
    {_, url} = V.Fake.start(self())
    assert {:ok, client} = V.connect(String.replace(url, "127.0.0.1", "localhost"))
    assert {:ok, %{status: "ok"}} = V.health(client)
    assert :ok = V.close(client)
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
