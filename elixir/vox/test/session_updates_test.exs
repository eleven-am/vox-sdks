defmodule ElevenVox.SessionUpdatesTest do
  use ExUnit.Case, async: true
  alias ElevenVox.SessionUpdates

  test "only an unscoped conversation error rejects an update" do
    tag = make_ref()
    s = %SessionUpdates{active: {{self(), tag}, %{}}}

    for event <- [{:signaling_error, %{generation_id: ""}}, {:error, %{generation_id: "expired"}}] do
      assert {^s, ^event} = SessionUpdates.observe(s, event)
    end

    {next, _} =
      SessionUpdates.observe(s, {:error, %{generation_id: "", message: "invalid"}})

    assert next.active == nil
    assert_received {^tag, {:error, %ElevenVox.Error{kind: :rejected}}}
  end
end
