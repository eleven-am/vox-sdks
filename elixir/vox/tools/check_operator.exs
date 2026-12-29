Code.require_file("test/support/fixtures.ex")
Code.require_file("test/support/fake.ex")
Code.require_file("examples/live_check.exs")

defmodule LocalRun do
  @moduledoc false
  @wait 5_000

  @doc "Answer token requests on the loopback socket with a synthetic bearer."
  def serve(sock, origin) do
    {:ok, conn} = :gen_tcp.accept(sock)
    {:ok, {:http_request, :POST, {:abs_path, "/oauth2/token"}, _}} = :gen_tcp.recv(conn, 0, @wait)
    verify_exchange(conn, origin)
    body = Jason.encode!(%{access_token: "fixture"})

    :gen_tcp.send(
      conn,
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: #{byte_size(body)}\r\nConnection: close\r\n\r\n#{body}"
    )

    :gen_tcp.close(conn)
    serve(sock, origin)
  end

  defp verify_exchange(conn, origin) do
    fields = headers(conn, %{})

    unless fields["authorization"] == "Basic " <> Base.encode64("example:fixture"),
      do: raise("expected fixture client authentication")

    "application/x-www-form-urlencoded" = fields["content-type"]
    :ok = :inet.setopts(conn, packet: :raw)
    {:ok, body} = :gen_tcp.recv(conn, String.to_integer(fields["content-length"]), @wait)
    %{"grant_type" => "client_credentials", "resource" => ^origin} = URI.decode_query(body)
  end

  defp headers(conn, fields) do
    case :gen_tcp.recv(conn, 0, @wait) do
      {:ok, :http_eoh} ->
        fields

      {:ok, {:http_header, _, key, _, value}} ->
        headers(conn, Map.put(fields, String.downcase(to_string(key)), value))
    end
  end

  @doc "Require a bearer on each RPC, including separate PCM and MP3 Synthesize calls."
  def verify_bearers do
    for method <-
          ~w(Health List Synthesize Synthesize Transcribe StreamTranscribe Converse CreateSession Control ListVoices CreateVoice DeleteVoice) do
      receive do
        {:headers, ^method, "Bearer fixture"} -> :ok
        {:headers, ^method, _} -> raise "invalid bearer on #{method}"
      after
        @wait -> raise "missing RPC #{method}"
      end
    end
  end

  @doc "Acknowledge one transcript and finish each committed generation."
  def converse(%{msg: {:audio_append, _}}) do
    if Process.get(:transcript_sent, false) do
      {[], :open}
    else
      Process.put(:transcript_sent, true)
      done = %Vox.ConversationTranscriptDone{}
      {[%Vox.ConverseServerMessage{msg: {:transcript_done, done}}], :open}
    end
  end

  def converse(%{msg: {:response_commit, m}}) do
    {[
       %Vox.ConverseServerMessage{
         msg: {:response_done, %Vox.ConversationResponseDone{generation_id: m.generation_id}}
       }
     ], :open}
  end

  def converse(msg), do: elem(ElevenVox.Fixtures.routes()["Converse"], 1).(msg)
end

{:ok, sock} = :gen_tcp.listen(0, [:binary, packet: :http_bin, active: false, ip: {127, 0, 0, 1}])
{:ok, port} = :inet.port(sock)
Logger.configure(level: :warning)
IO.puts("Operator check with loopback fixtures")

{_, origin} =
  ElevenVox.Fake.start(self(), %{
    "Transcribe" => fn _ -> {[%Vox.TranscribeResponse{text: "check"}], :done} end,
    "Synthesize" => fn
      %{format: :SPEECH_FORMAT_MP3} ->
        {[
           %Vox.AudioChunk{
             audio: "ID3",
             sample_rate: 24_000,
             is_final: true,
             format: :SPEECH_FORMAT_MP3
           }
         ], :done}

      _ ->
        {[%Vox.AudioChunk{audio: <<0.5::float-little-32>>, sample_rate: 16000, is_final: true}],
         :done}
    end,
    "Converse" => &LocalRun.converse/1,
    "CreateVoice" => fn _ ->
      {[%Vox.CreateVoiceResponse{voice: %Vox.VoiceInfo{id: "a"}}], :done}
    end
  })

spawn_link(fn -> LocalRun.serve(sock, origin) end)
System.put_env("VOX_LIVE_ADMIN", "1")
System.put_env("VOX_LIVE_CLIENT_ID", "example")
System.put_env("VOX_LIVE_CLIENT_SECRET", "fixture")
0 = LiveCheck.run(origin, "http://127.0.0.1:#{port}/oauth2/token")
LocalRun.verify_bearers()
