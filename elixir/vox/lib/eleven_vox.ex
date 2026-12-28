defmodule ElevenVox do
  @moduledoc "Authenticated speech and streaming sessions over Vox gRPC."
  alias ElevenVox.{Client, Audio, Session, Event}
  @max_audio 64 * 1024 * 1024

  @typedoc "A caller-owned handle to one open stream."
  @type call :: {module(), pid()}
  @typedoc "A typed transport, protocol, authentication or command failure."
  @type failure :: {:error, ElevenVox.Error.t()}
  @typedoc "The immediate response to a command submission."
  @type submitted :: :ok | failure()
  @typedoc "A generation-correlated response acknowledgement or failure."
  @type outcome :: {:accepted, map()} | {:rejected, map()} | failure()
  @typedoc "A successful unary response or SDK failure."
  @type result(value) :: {:ok, value} | failure()

  @doc "Connect to an origin with a zero-argument raw token provider. Only loopback may omit it."
  @spec connect(String.t(), (-> term()) | nil) :: result(%Client{})
  defdelegate connect(endpoint, source \\ nil), to: Client

  @doc "Release the channel and all its active calls."
  @spec close(%Client{} | call()) :: submitted()
  def close(%Client{} = client), do: Client.close(client)
  def close(call), do: close(call, "")

  @doc "Read service health with a fresh token."
  @spec health(%Client{}) :: result(%Vox.HealthResponse{})
  def health(client),
    do: Client.request(client, &Vox.HealthService.Stub.health/3, %Vox.HealthRequest{})

  @doc "List available engines."
  @spec list_models(%Client{}) :: result(%Vox.ListModelsResponse{})
  def list_models(client),
    do: Client.request(client, &Vox.ModelService.Stub.list/3, %Vox.ListModelsRequest{})

  @doc "Look up model configuration and layers."
  @spec show_model(%Client{}, String.t()) :: result(%Vox.ShowResponse{})
  def show_model(client, name),
    do: Client.request(client, &Vox.ModelService.Stub.show/3, %Vox.ShowRequest{name: name})

  @doc "List voices optionally filtered by model."
  @spec list_voices(%Client{}, String.t()) :: result(%Vox.ListVoicesResponse{})
  def list_voices(client, model \\ ""),
    do:
      Client.request(client, &Vox.SynthesisService.Stub.list_voices/3, %Vox.ListVoicesRequest{
        model: model
      })

  @doc "Store a WAV voice reference with optional gender, language and reference text."
  @spec create_voice(%Client{}, String.t(), binary(), keyword()) ::
          result(%Vox.CreateVoiceResponse{})
  def create_voice(client, name, audio, opts \\ []) do
    msg =
      struct!(
        Vox.CreateVoiceRequest,
        Keyword.validate!(opts, [:gender, :language, :reference_text])
      )

    Client.request(client, &Vox.SynthesisService.Stub.create_voice/3, %{
      msg
      | name: name,
        audio: audio,
        format_hint: "wav"
    })
  end

  @doc "Remove a stored voice by ID."
  @spec delete_voice(%Client{}, String.t()) :: result(%Vox.DeleteVoiceResponse{})
  def delete_voice(client, id),
    do:
      Client.request(client, &Vox.SynthesisService.Stub.delete_voice/3, %Vox.DeleteVoiceRequest{
        id: id
      })

  @doc "Recognize up to 64 MiB with optional timing and speech context."
  @spec transcribe(%Client{}, binary(), keyword()) :: result(map())
  def transcribe(client, audio, opts \\ [])

  def transcribe(_, audio, _) when byte_size(audio) > @max_audio,
    do: raise(ArgumentError, "use HTTP /v1/audio/transcriptions above 64 MiB")

  def transcribe(client, audio, opts) do
    request =
      struct!(
        Vox.TranscribeRequest,
        Keyword.validate!(opts, [
          :model,
          :language,
          :word_timestamps,
          :format_hint,
          :speech_context
        ])
      )

    with {:ok, r} <-
           Client.request(client, &Vox.TranscriptionService.Stub.transcribe/3, %{
             request
             | audio: audio
           }) do
      {:ok, Event.transcript(r)}
    end
  rescue
    e in ElevenVox.Error -> {:error, e}
  end

  @doc "Stream signed little-endian PCM16 chunks or a typed failure."
  @spec synthesize(%Client{}, String.t(), keyword()) :: result(Enumerable.t())
  def synthesize(client, text, opts \\ []) do
    {params, opts} = Keyword.pop(opts, :params)

    req =
      struct!(Vox.SynthesizeRequest, Keyword.validate!(opts, [:model, :language, :voice, :speed]))

    msg = %{req | input: text, params: if(params, do: Google.Protobuf.from_map(params))}

    ElevenVox.Arguments.encode!(msg)
    open = fn channel, opts -> Vox.SynthesisService.Stub.synthesize(channel, msg, opts) end
    {:ok, ElevenVox.Response.stream(client, open, &chunk/1)}
  end

  defp chunk({:error, _} = error), do: error

  defp chunk({:ok, msg}) do
    with {:ok, pcm} <- Audio.pcm16(msg.audio),
         do: {:ok, %{pcm16: pcm, sample_rate: msg.sample_rate, is_final: msg.is_final}}
  end

  @doc "Collect one synthesized recording and its sample rate."
  @spec synthesize_all(%Client{}, String.t(), keyword()) ::
          {:ok, binary(), pos_integer()} | failure()
  def synthesize_all(client, text, opts \\ []) do
    with {:ok, chunks} <- synthesize(client, text, opts), do: Audio.collect(chunks)
  end

  @doc "Create an RTC session whose control may only be attached by its creator."
  @spec create_rtc_session(%Client{}, boolean() | nil) :: result(%Vox.RtcSessionBootstrap{})
  def create_rtc_session(client, browser_events \\ nil) do
    Client.request(client, &Vox.RtcService.Stub.create_session/3, %Vox.RtcCreateSessionRequest{
      browser_events: browser_events
    })
  end

  @doc "Open transcription with configuration first. Consume events while sending frames."
  @spec stream_transcription(%Client{}, keyword()) :: result(call())
  def stream_transcription(client, opts \\ []) do
    first = %Vox.StreamInput{msg: {:config, struct!(Vox.StreamConfig, opts)}}
    open(client, &Vox.StreamingService.Stub.stream_transcribe/2, first, {:ready, 5000})
  end

  @doc "Submit a signed little-endian PCM16 frame to streaming transcription."
  @spec send_pcm(call(), binary(), non_neg_integer()) :: submitted()
  def send_pcm(call, data, rate \\ 0),
    do: send_frame(call, :audio, %Vox.AudioFrame{pcm16: data, sample_rate: rate})

  @doc "Submit a single Opus packet."
  @spec send_opus(call(), binary(), non_neg_integer(), non_neg_integer()) :: submitted()
  def send_opus(call, data, rate, channels),
    do:
      send_frame(call, :opus_frame, %Vox.OpusFrame{
        data: data,
        sample_rate: rate,
        channels: channels
      })

  @doc "Submit a container-encoded audio frame."
  @spec send_encoded(call(), binary(), String.t()) :: submitted()
  def send_encoded(call, data, format),
    do: send_frame(call, :encoded_audio, %Vox.EncodedAudioFrame{data: data, format: format})

  @doc "Send end of stream and half-close transcription input."
  @spec finish(call()) :: submitted()
  def finish({Vox.StreamInput, _} = call) do
    with :ok <- send_frame(call, :end_of_stream, %Vox.EndOfStream{}), do: close(call)
  end

  @doc "Open a PCM session. The caller cancels device echoes, plays audio and obeys suspend, resume and clear. No reconnect."
  @spec converse(%Client{}, keyword(), non_neg_integer()) :: result(call())
  def converse(client, config \\ [], timeout \\ 5000) do
    first = %Vox.ConverseClientMessage{msg: {:session_update, settings(config)}}
    open(client, &Vox.ConversationService.Stub.converse/2, first, {:session_created, timeout})
  end

  @doc "Only the creator may attach. Backend control cannot reattach. ResponseDone marks transmission, not playout."
  @spec attach_rtc(%Client{}, String.t(), non_neg_integer()) :: result(call())
  def attach_rtc(client, id, timeout \\ 10000) do
    first = %Vox.RtcControlClientMessage{msg: {:attach, %Vox.RtcControlAttach{session_id: id}}}
    open(client, &Vox.RtcService.Stub.control/2, first, {:attached, timeout})
  end

  defp open(client, method, first, {expected, timeout}) do
    with {:ok, pid} <- Session.open(client, method, first, expected: expected, timeout: timeout),
         do: {:ok, {first.__struct__, pid}}
  end

  @doc "Read ordered `t:ElevenVox.Event.t/0` values once. More than 4096 queued events ends the stream with a closed error."
  @spec events(call()) :: Enumerable.t()
  def events({_, pid}), do: Session.events(pid)

  @doc "Half-close PCM or transcription, or end RTC with a reason. Cancel after five seconds."
  @spec close(call(), String.t()) :: submitted()
  def close({Vox.RtcControlClientMessage, pid}, reason),
    do:
      Session.close(pid, %Vox.RtcControlClientMessage{
        msg: {:close, %Vox.RtcControlClose{reason: reason}}
      })

  def close({_, pid}, _), do: Session.close(pid, nil)

  @doc "Send up to 200 ms of complete PCM16 at the session rate. Zero uses the configured rate."
  @spec send_audio(call(), binary(), non_neg_integer()) :: submitted()
  def send_audio({Vox.ConverseClientMessage, _} = call, data, rate \\ 0),
    do:
      send_frame(call, :audio_append, %Vox.ConversationAudioAppend{pcm16: data, sample_rate: rate})

  @doc "Wait for the session update acknowledgement or a typed rejection. Updates are serialized."
  @spec configure(call(), keyword()) :: submitted()
  def configure(call, config), do: send_frame(call, :session_update, settings(config))

  defp settings(opts) do
    allowed = [
      :stt_model,
      :tts_model,
      :voice,
      :language,
      :sample_rate,
      :turn_profile,
      :include_word_timestamps,
      :speech_context,
      :turn_previews
    ]

    struct!(Vox.ConversationSessionUpdate, Keyword.validate!(opts, allowed))
  end

  @doc "Propose a response without awaiting its acknowledgement."
  @spec start_response(call(), keyword()) :: submitted()
  def start_response(call, opts \\ []),
    do: send_frame(call, :response_start, struct!(Vox.ConversationResponseStart, opts))

  @doc "Append a text delta to a generation."
  @spec append_text(call(), String.t(), String.t()) :: submitted()
  def append_text(call, text, id \\ ""),
    do:
      send_frame(call, :response_delta, %Vox.ConversationResponseDelta{
        delta: text,
        generation_id: id
      })

  @doc "Finish a generation's input."
  @spec commit(call(), String.t()) :: submitted()
  def commit(call, id \\ ""),
    do: send_frame(call, :response_commit, %Vox.ConversationResponseCommit{generation_id: id})

  @doc "Cancel the requested generation."
  @spec cancel(call(), String.t()) :: submitted()
  def cancel(call, id \\ ""),
    do: send_frame(call, :response_cancel, %Vox.ConversationResponseCancel{generation_id: id})

  @doc "Return the matching accepted or rejected outcome. Timeout retains the cancellable generation ID."
  @spec start_response_and_wait(call(), keyword(), non_neg_integer()) :: outcome()
  def start_response_and_wait({type, pid}, opts \\ [], timeout \\ 10000) do
    id =
      case opts[:generation_id] do
        x when x in [nil, ""] -> uuid()
        x -> x
      end

    start = struct!(Vox.ConversationResponseStart, Keyword.put(opts, :generation_id, id))

    case Session.start(pid, struct!(type, msg: {:response_start, start}), id, timeout) do
      {:invalid, why} -> raise ArgumentError, why
      result -> result
    end
  end

  @doc "Replace an older generation and await this proposal's outcome."
  @spec supersede_response_and_wait(call(), String.t(), keyword(), non_neg_integer()) :: outcome()
  def supersede_response_and_wait(call, old, opts \\ [], timeout \\ 10000) do
    start_response_and_wait(call, Keyword.put(opts, :supersedes_generation_id, old), timeout)
  end

  @doc "Send and commit one delta only on acceptance. Return the original outcome."
  @spec speak_text(call(), String.t(), keyword()) :: outcome()
  def speak_text(call, text, opts \\ []) do
    with {:accepted, %{generation_id: id}} = result <- start_response_and_wait(call, opts),
         :ok <- append_text(call, text, id),
         :ok <- commit(call, id),
         do: result
  end

  @doc "Relay a browser offer and optional ICE restart generation."
  @spec send_offer(call(), String.t(), boolean(), non_neg_integer() | nil) :: submitted()
  def send_offer(call, sdp, restart \\ false, generation \\ nil) do
    offer = %Vox.RtcSessionDescription{type: "offer", sdp: sdp}

    send_frame(call, :offer, %Vox.RtcControlOffer{
      offer: offer,
      restart: restart,
      generation: generation
    })
  end

  @doc "Relay one ICE candidate."
  @spec send_candidate(call(), keyword()) :: submitted()
  def send_candidate(call, opts),
    do: send_frame(call, :candidate, struct!(Vox.RtcIceCandidate, opts))

  @doc "Signal the end of candidates."
  @spec send_candidates_complete(call(), non_neg_integer() | nil) :: submitted()
  def send_candidates_complete(call, generation \\ nil),
    do:
      send_frame(call, :candidates_complete, %Vox.RtcIceCandidatesComplete{generation: generation})

  @doc "Send a JSON application event to the browser."
  @spec send_client_event(call(), String.t(), term()) :: submitted()
  def send_client_event(call, name, value),
    do:
      send_frame(call, :client_event, %Vox.RtcClientEvent{
        event: name,
        payload_json: Jason.encode!(value)
      })

  defp send_frame({type, pid}, key, value),
    do: Session.command(pid, struct!(type, msg: {key, value}))

  @doc "Create a version-four UUID for an independent generation or reference."
  @spec uuid() :: String.t()
  def uuid do
    <<a::48, _::4, b::12, _::2, c::62>> = :crypto.strong_rand_bytes(16)

    <<x::binary-size(8), y::binary-size(4), z::binary-size(4), u::binary-size(4), v::binary>> =
      Base.encode16(<<a::48, 4::4, b::12, 2::2, c::62>>, case: :lower)

    Enum.join([x, y, z, u, v], "-")
  end
end
