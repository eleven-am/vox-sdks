defmodule ElevenVox.ConfigurationTest do
  use ExUnit.Case, async: true
  alias ElevenVox.{Configuration, Session}

  test "only an unscoped conversation error rejects an update" do
    tag = make_ref()
    s = %Session{update: {{self(), tag}, %{}}}
    write = fn _, _ -> flunk("unexpected write") end

    for event <- [{:signaling_error, %{generation_id: ""}}, {:error, %{generation_id: "expired"}}] do
      assert {^s, ^event} = Configuration.observe(s, event, write)
    end

    {next, _} =
      Configuration.observe(s, {:error, %{generation_id: "", message: "invalid"}}, write)

    assert next.update == nil
    assert_received {^tag, {:error, %ElevenVox.Error{kind: :rejected}}}
  end
end
