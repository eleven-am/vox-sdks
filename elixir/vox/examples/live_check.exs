defmodule LiveCheck do
  @moduledoc "Operator-only Vox acceptance, using one recording synthesized by Vox."
  alias ElevenVox, as: V
  @issuer_timeout 10_000
  @id3_tag "ID3"
  @mpeg_frame_sync 0x7FF
  @steps [:health, :models, :synthesize, :mp3, :transcribe, :stream, :converse, :rtc, :voices]
  @step_timeout 60_000
  @frame_ms 20

  @doc "Run each step with a deadline, exposing no bearer or service secrets."
  def run(origin, issuer) do
    Mix.ensure_application!(:inets)
    {:ok, _} = Application.ensure_all_started(:inets)
    steps = if System.get_env("VOX_LIVE_ADMIN") == "1", do: @steps ++ [:admin], else: @steps

    case V.connect(origin, fn -> token(origin, issuer) end) do
      {:ok, client} ->
        result = Enum.reduce(steps, %{client: client, exit: 0}, &check/2)
        V.close(client)
        result.exit

      _ ->
        Enum.each(steps, &IO.puts("#{&1} FAIL connection"))
        1
    end
  end

  defp token(origin, issuer) do
    credentials =
      Enum.map_join(["ID", "SECRET"], ":", fn name ->
        System.fetch_env!("VOX_LIVE_CLIENT_" <> name) |> URI.encode_www_form()
      end)

    headers = [{~c"authorization", ~c"Basic " ++ to_charlist(Base.encode64(credentials))}]
    body = URI.encode_query(grant_type: "client_credentials", resource: origin)

    req =
      {to_charlist(issuer), headers, ~c"application/x-www-form-urlencoded", body}

    opts = [
      autoredirect: false,
      timeout: @issuer_timeout,
      ssl: [
        verify: :verify_peer,
        cacerts: :public_key.cacerts_get(),
        customize_hostname_check: [match_fun: :public_key.pkix_verify_hostname_match_fun(:https)]
      ]
    ]

    with {:ok, {{_, 200, _}, _, data}} <- :httpc.request(:post, req, opts, body_format: :binary),
         {:ok, %{"access_token" => value}} <- Jason.decode(data) do
      {:ok, value}
    else
      _ -> {:error, :issuer}
    end
  end

  defp check(name, state)
       when name in [:transcribe, :stream, :converse, :admin] and not is_map_key(state, :pcm) do
    IO.puts("#{name} FAIL synthesis unavailable")
    %{state | exit: 1}
  end

  defp check(name, state) do
    task = Task.async(fn -> attempt(name, state) end)

    case Task.yield(task, @step_timeout) || Task.shutdown(task, :brutal_kill) do
      {:ok, {:ok, changes}} ->
        IO.puts("#{name} PASS")
        Map.merge(state, changes)

      other ->
        IO.puts("#{name} FAIL #{reason(other)}")
        %{state | exit: 1}
    end
  end

  defp reason({:ok, :invalid_mp3}), do: "missing MP3 header"
  defp reason(nil), do: "timeout"
  defp reason({:ok, {:error, %V.Error{kind: :rpc, code: code}}}), do: "gRPC status #{code}"
  defp reason({:ok, {:error, %V.Error{kind: kind}}}), do: to_string(kind)
  defp reason({:ok, {:rejected, _}}), do: "generation refused"
  defp reason(_), do: "unexpected result"

  defp attempt(name, state) do
    step(name, state)
  rescue
    e in V.Error -> {:error, e}
    _ -> :failed
  catch
    _, _ -> :failed
  end

  defp step(:health, s), do: success(V.health(s.client))
  defp step(:models, s), do: success(V.list_models(s.client))
  defp step(:voices, s), do: success(V.list_voices(s.client))

  defp step(:synthesize, s) do
    with {:ok, pcm, rate} when byte_size(pcm) > 0 <-
           V.synthesize_all(s.client, "This is a Vox SDK check.") do
      {:ok, %{pcm: pcm, rate: rate, wav: wave(pcm, rate)}}
    end
  end

  defp step(:mp3, s) do
    case V.synthesize_file(s.client, "Hello.", :mp3) do
      {:ok, <<@id3_tag, _::binary>>} -> {:ok, %{}}
      {:ok, <<@mpeg_frame_sync::11, _::bitstring>>} -> {:ok, %{}}
      {:ok, _} -> :invalid_mp3
      failure -> failure
    end
  end

  defp step(:transcribe, s) do
    with {:ok, t} <- V.transcribe(s.client, s.wav, format_hint: "wav"),
         true <- String.contains?(String.downcase(t.text), "check"),
         do: {:ok, %{}}
  end

  defp step(:stream, s) do
    with {:ok, call} <- V.stream_transcription(s.client, sample_rate: s.rate),
         :ok <- frames(s.pcm, s.rate, &V.send_pcm(call, &1, s.rate)),
         :ok <- V.finish(call),
         true <- Enum.any?(V.events(call), &match?({:final, _}, &1)),
         do: {:ok, %{}}
  end

  defp step(:converse, s) do
    with {:ok, call} <- V.converse(s.client, sample_rate: s.rate) do
      try do
        talk(call, s)
      after
        V.close(call)
      end
    end
  end

  defp step(:rtc, s) do
    with {:ok, b} <- V.create_rtc_session(s.client),
         {:ok, call} <- V.attach_rtc(s.client, b.session_id),
         :ok <- V.close(call, "check complete"),
         do: {:ok, %{}}
  end

  defp step(:admin, s) do
    name = "sdk-check-" <> Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)

    with {:ok, b} <- V.create_voice(s.client, name, s.wav),
         {:ok, %{deleted: true}} <- V.delete_voice(s.client, b.voice.id),
         do: {:ok, %{}}
  end

  defp success({:ok, _}), do: {:ok, %{}}
  defp success(error), do: error

  defp talk(call, s) do
    data = s.pcm <> :binary.copy(<<0>>, 3 * s.rate)

    with :ok <-
           frames(data, s.rate, fn frame ->
             Process.sleep(@frame_ms)
             V.send_audio(call, frame, s.rate)
           end),
         true <- Enum.any?(V.events(call), &match?({:transcript_done, _}, &1)),
         {:accepted, %{generation_id: id}} <- V.speak_text(call, "Check complete."),
         true <- Enum.any?(V.events(call), &match?({:response_done, %{generation_id: ^id}}, &1)),
         do: {:ok, %{}}
  end

  defp frames(<<>>, _rate, _send), do: :ok

  defp frames(data, rate, send) do
    n = min(byte_size(data), div(rate * @frame_ms, 1000) * 2)
    <<frame::binary-size(^n), rest::binary>> = data
    with :ok <- send.(frame), do: frames(rest, rate, send)
  end

  defp wave(pcm, rate) do
    n = byte_size(pcm)

    <<"RIFF", n + 36::little-32, "WAVEfmt ", 16::little-32, 1::little-16, 1::little-16,
      rate::little-32, rate * 2::little-32, 2::little-16, 16::little-16, "data", n::little-32,
      pcm::binary>>
  end
end
