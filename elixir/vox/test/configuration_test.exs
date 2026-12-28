defmodule ElevenVox.ConfigurationTest do
  use ExUnit.Case, async: true
  alias ElevenVox.Configuration

  test "only an unscoped conversation error rejects an update" do
    tag = make_ref()
    s = %Configuration{active: {{self(), tag}, %{}}}

    for event <- [{:signaling_error, %{generation_id: ""}}, {:error, %{generation_id: "expired"}}] do
      assert {^s, ^event} = Configuration.observe(s, event)
    end

    {next, _} =
      Configuration.observe(s, {:error, %{generation_id: "", message: "invalid"}})

    assert next.active == nil
    assert_received {^tag, {:error, %ElevenVox.Error{kind: :rejected}}}
  end
end
