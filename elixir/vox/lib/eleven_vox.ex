defmodule ElevenVox do
  @moduledoc """
  Authenticated speech and streaming sessions over Vox gRPC.

  The process opening a call must stay alive. Its exit cancels the RPC.
  A command write waiting more than five seconds cancels the call.
  Configure acknowledgements and response-start outcomes have their own waits.

  See [Failures and reconnects](readme.html#failures-and-reconnects) for transport
  errors, cancellation and connection lifetimes.
  """
  alias ElevenVox.{Client, Audio, Session, Event, Encoded}
  @opening_timeout 5_000
  @attach_timeout 10_000
  @response_timeout 10_000
  @max_audio 64 * 1024 * 1024

  @typedoc "A connection returned by connect/2. Pass it to close/1 when finished."
  @opaque client :: %Client{}
  @typedoc "A caller-owned handle to one open stream."
  @type call :: ElevenVox.Call.t()
  @typedoc "A typed transport, protocol, authentication or command failure."
  @type failure :: {:error, ElevenVox.Error.t()}
  @typedoc "The immediate response to a command submission."
  @type submitted :: :ok | failure()
  @typedoc "A generation-correlated response acknowledgement or failure."
  @type outcome :: {:accepted, map()} | {:rejected, map()} | failure()
  @typedoc "A successful unary response or SDK failure."
  @type result(value) :: {:ok, value} | failure()

  @doc """
  Connect to an origin with a zero-argument raw token provider. Only loopback may omit it.
  Raises `ArgumentError` for a malformed origin, a missing provider on a remote origin, or
  when grpc's connection pool is enabled.
  """
  @spec connect(String.t(), (-> term()) | nil) :: result(client())
  defdelegate connect(endpoint, source \\ nil), to: Client

  @doc "Close a client and its calls, or close one call with the default reason. Closing a call waits at most five seconds."
  @spec close(client() | call()) :: submitted()
  def close(%Client{} = client), do: Client.close(client)
  def close(call), do: close(call, "")

  @doc "Read service health with a fresh token."
  @spec health(client()) :: result(%Vox.HealthResponse{})
  def health(client),
    do: Client.request(client, &Vox.HealthService.Stub.health/3, %Vox.HealthRequest{})

  @doc "List available engines."
  @spec list_models(client()) :: result(%Vox.ListModelsResponse{})
  def list_models(client),
    do: Client.request(client, &Vox.ModelService.Stub.list/3, %Vox.ListModelsRequest{})

  @doc "Look up model configuration and layers."
  @spec show_model(client(), String.t()) :: result(%Vox.ShowResponse{})
  def show_model(client, name),
    do: Client.request(client, &Vox.ModelService.Stub.show/3, %Vox.ShowRequest{name: name})

  @doc "List voices optionally filtered by model."
  @spec list_voices(client(), String.t()) :: result(%Vox.ListVoicesResponse{})
  def list_voices(client, model \\ ""),
    do:
      Client.request(client, &Vox.SynthesisService.Stub.list_voices/3, %Vox.ListVoicesRequest{
        model: model
      })

  @doc "Store a WAV voice reference with optional gender, language and reference text."
  @spec create_voice(client(), String.t(), binary(), keyword()) ::
          result(%Vox.CreateVoiceResponse{})
  def create_voice(client, name, audio, opts \\ []) do
    msg =
      struct!(
        Vox.CreateVoiceRequest,
        ElevenVox.Arguments.options!(opts, [:gender, :language, :reference_text])
      )

    Client.request(client, &Vox.SynthesisService.Stub.create_voice/3, %{
      msg
      | name: name,
        audio: audio,
        format_hint: "wav"
    })
  end

  @doc "Remove a stored voice by ID."
  @spec delete_voice(client(), String.t()) :: result(%Vox.DeleteVoiceResponse{})
  def delete_voice(client, id),
    do:
      Client.request(client, &Vox.SynthesisService.Stub.delete_voice/3, %Vox.DeleteVoiceRequest{
        id: id
      })

  @doc """
  Recognize up to 64 MiB and return `{:ok, transcript}` or `{:error, reason}`.
  The transcript includes optional timing and nil for absent or invalid speech context.
  """
  @spec transcribe(client(), binary(), keyword()) :: result(map())
  def transcribe(client, audio, opts \\ [])

  def transcribe(_, audio, _) when byte_size(audio) > @max_audio,
    do: raise(ArgumentError, "use HTTP /v1/audio/transcriptions above 64 MiB")

  def transcribe(client, audio, opts) do
    request =
      struct!(
        Vox.TranscribeRequest,
        ElevenVox.Arguments.options!(opts, [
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
  end

  @doc """
  Stream signed little-endian PCM16 chunks with :model, :language, :voice, :speed
  and a JSON object in :params. Invalid inputs raise ArgumentError. Enumeration
  opens the RPC and raises ElevenVox.Error on failure.
  """
  @spec synthesize(client(), String.t(), keyword()) :: result(Enumerable.t())
  def synthesize(client, text, opts \\ []) do
    {:ok, Stream.map(synthesis(client, text, opts), &unwrap/1)}
  end

  defp unwrap({:ok, chunk}), do: chunk
  defp unwrap({:error, error}), do: raise(error)

  @typedoc "MP3 or Ogg Opus output."
  @type encoded_format :: :mp3 | :opus

  @doc """
  Stream :data, :sample_rate and :is_final with the options of synthesize/3.
  Unsupported formats (anything except :mp3 or :opus) and bad options raise ArgumentError.
  Enumeration raises ElevenVox.Error on failure. Only a successful stream yields a final chunk.
  """
  @spec synthesize_encoded(client(), String.t(), encoded_format(), keyword()) ::
          result(Enumerable.t())
  def synthesize_encoded(client, text, format, opts \\ []) do
    {:ok, Stream.map(encoded(client, text, format, opts), &unwrap/1)}
  end

  @doc """
  Collect a complete MP3 or Ogg Opus file, discarding partial audio on error.
  Returns {:error, %ElevenVox.Error{}} with :protocol for an invalid stream or :rpc
  for a server failure. Unsupported formats and bad options raise ArgumentError.
  """
  @spec synthesize_file(client(), String.t(), encoded_format(), keyword()) :: result(binary())
  def synthesize_file(client, text, format, opts \\ []) do
    Encoded.collect(encoded(client, text, format, opts))
  end

  defp encoded(client, text, format, opts) do
    wire = Encoded.format!(format)
    msg = %{speech_request(text, opts) | format: wire}
    speech_stream(client, msg, &Function.identity/1) |> Encoded.verify(wire)
  end

  defp synthesis(client, text, opts),
    do: speech_stream(client, speech_request(text, opts), &chunk/1)

  defp speech_request(text, opts) do
    validated = ElevenVox.Arguments.options!(opts, [:params, :model, :language, :voice, :speed])
    {params, opts} = Keyword.pop(validated, :params)

    req =
      struct!(Vox.SynthesizeRequest, opts)

    %{req | input: text, params: ElevenVox.Arguments.params(params)}
  end

  defp speech_stream(client, msg, decode) do
    ElevenVox.Arguments.encode!(msg)
    open = fn channel, opts -> Vox.SynthesisService.Stub.synthesize(channel, msg, opts) end
    ElevenVox.SynthesisStream.stream(client, open, decode)
  end

  defp chunk({:error, _} = error), do: error

  defp chunk({:ok, msg}) do
    with {:ok, pcm} <- Audio.pcm16(msg.audio),
         do: {:ok, %{pcm16: pcm, sample_rate: msg.sample_rate, is_final: msg.is_final}}
  end

  @doc "Collect one synthesized recording and its sample rate."
  @spec synthesize_all(client(), String.t(), keyword()) ::
          {:ok, binary(), pos_integer()} | failure()
  def synthesize_all(client, text, opts \\ []) do
    Audio.collect(synthesis(client, text, opts))
  end

  @doc "Create an RTC session whose control may only be attached by its creator."
  @spec create_rtc_session(client(), boolean() | nil) :: result(%Vox.RtcSessionBootstrap{})
  def create_rtc_session(client, browser_events \\ nil) do
    Client.request(client, &Vox.RtcService.Stub.create_session/3, %Vox.RtcCreateSessionRequest{
      browser_events: browser_events
    })
  end

  @doc """
  Open transcription tied to the calling process. Options are :language, :sample_rate,
  :model, :partials, :partial_window_ms, :partial_stride_ms, :include_word_timestamps,
  :temperature and :speech_context. Invalid inputs raise ArgumentError. StreamErrorMessage
  supplies only a message, so a startup rejection has nil code and recoverable fields.
  """
  @spec stream_transcription(client(), keyword()) :: result(call())
  def stream_transcription(client, opts \\ []) do
    first = %Vox.StreamInput{
      msg:
        {:config,
         struct!(
           Vox.StreamConfig,
           ElevenVox.Arguments.options!(opts, [
             :language,
             :sample_rate,
             :model,
             :partials,
             :partial_window_ms,
             :partial_stride_ms,
             :include_word_timestamps,
             :temperature,
             :speech_context
           ])
         )}
    }

    Session.open(client, &Vox.StreamingService.Stub.stream_transcribe/2, first,
      expected: :ready,
      timeout: @opening_timeout
    )
  end

  @doc "Submit a signed little-endian PCM16 frame to streaming transcription."
  @spec send_pcm(call(), binary(), non_neg_integer()) :: submitted()
  def send_pcm(call, data, rate \\ 0),
    do: Session.command(call, :audio, %Vox.AudioFrame{pcm16: data, sample_rate: rate})

  @doc "Submit a single Opus packet."
  @spec send_opus(call(), binary(), non_neg_integer(), non_neg_integer()) :: submitted()
  def send_opus(call, data, rate, channels),
    do:
      Session.command(call, :opus_frame, %Vox.OpusFrame{
        data: data,
        sample_rate: rate,
        channels: channels
      })

  @doc "Submit a container-encoded audio frame."
  @spec send_encoded(call(), binary(), String.t()) :: submitted()
  def send_encoded(call, data, format),
    do: Session.command(call, :encoded_audio, %Vox.EncodedAudioFrame{data: data, format: format})

  @doc "Send EndOfStream and half-close input. Continue reading events until Vox finishes."
  @spec finish(call()) :: submitted()
  defdelegate finish(call), to: Session

  @doc """
  Open a PCM call owned by this process. The call ends with the stream and never reconnects.
  Set :stt_model, :tts_model, :voice, :language, :sample_rate, :turn_profile,
  :include_word_timestamps, :speech_context or :turn_previews. Invalid inputs raise
  ArgumentError. Timeout is in milliseconds. The caller cancels device echoes,
  plays audio and obeys suspend, resume and clear.
  """
  @spec converse(client(), keyword(), non_neg_integer()) :: result(call())
  def converse(client, config \\ [], timeout \\ @opening_timeout) do
    first = %Vox.ConverseClientMessage{msg: {:session_update, settings(config)}}

    Session.open(client, &Vox.ConversationService.Stub.converse/2, first,
      expected: :session_created,
      timeout: timeout
    )
  end

  @doc """
  Only the session creator can attach. Return a call owned by this process
  or a typed failure after waiting up to timeout milliseconds for Attached.
  Backend control cannot reattach. ResponseDone marks transmission, not playout.
  """
  @spec attach_rtc(client(), String.t(), non_neg_integer()) :: result(call())
  def attach_rtc(client, id, timeout \\ @attach_timeout) do
    first = %Vox.RtcControlClientMessage{msg: {:attach, %Vox.RtcControlAttach{session_id: id}}}

    Session.open(client, &Vox.RtcService.Stub.control/2, first,
      expected: :attached,
      timeout: timeout
    )
  end

  @doc "Read ordered `t:ElevenVox.Event.t/0` values once. More than 4096 queued events ends the stream with a closed error."
  @spec events(call()) :: Enumerable.t()
  defdelegate events(call), to: Session

  @doc "Half-close PCM or transcription, or end RTC with a reason. Cancel after five seconds."
  @spec close(call(), String.t()) :: submitted()
  defdelegate close(call, reason), to: Session

  @doc "Send up to 200 ms of complete PCM16 at the session rate. Zero uses the configured rate."
  @spec send_audio(call(), binary(), non_neg_integer()) :: submitted()
  def send_audio(call, data, rate \\ 0),
    do:
      Session.command(call, :audio_append, %Vox.ConversationAudioAppend{
        pcm16: data,
        sample_rate: rate
      })

  @doc "Wait for the session update acknowledgement or a typed rejection. Updates are serialized."
  @spec configure(call(), keyword()) :: submitted()
  def configure(call, config), do: Session.configure(call, settings(config))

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

    struct!(Vox.ConversationSessionUpdate, ElevenVox.Arguments.options!(opts, allowed))
  end

  @doc "Propose a response with :generation_id, :supersedes_generation_id, :output or :allow_interruptions. Invalid options raise ArgumentError."
  @spec start_response(call(), keyword()) :: submitted()
  def start_response(call, opts \\ []),
    do: Session.command(call, :response_start, proposal(opts))

  defp proposal(opts) do
    struct!(
      Vox.ConversationResponseStart,
      ElevenVox.Arguments.options!(opts, [
        :generation_id,
        :supersedes_generation_id,
        :output,
        :allow_interruptions
      ])
    )
  end

  @doc "Append a text delta to a generation."
  @spec append_text(call(), String.t(), String.t()) :: submitted()
  def append_text(call, text, id \\ ""),
    do:
      Session.command(call, :response_delta, %Vox.ConversationResponseDelta{
        delta: text,
        generation_id: id
      })

  @doc "Finish a generation's input."
  @spec commit(call(), String.t()) :: submitted()
  def commit(call, id \\ ""),
    do:
      Session.command(call, :response_commit, %Vox.ConversationResponseCommit{generation_id: id})

  @doc "Cancel the requested generation."
  @spec cancel(call(), String.t()) :: submitted()
  def cancel(call, id \\ ""),
    do:
      Session.command(call, :response_cancel, %Vox.ConversationResponseCancel{generation_id: id})

  @doc "Return the matching accepted or rejected outcome. Timeout retains the cancellable generation ID."
  @spec start_response_and_wait(call(), keyword(), non_neg_integer()) :: outcome()
  def start_response_and_wait(call, opts \\ [], timeout \\ @response_timeout) do
    submit(call, proposal(opts), timeout)
  end

  defp submit(call, start, timeout) do
    id =
      case start.generation_id do
        x when x in [nil, ""] -> ElevenVox.Generation.uuid()
        x -> x
      end

    Session.start(call, %{start | generation_id: id}, timeout)
  end

  @doc "Replace an older generation and await this proposal's outcome."
  @spec supersede_response_and_wait(call(), String.t(), keyword(), non_neg_integer()) :: outcome()
  def supersede_response_and_wait(call, old, opts \\ [], timeout \\ @response_timeout) do
    submit(call, %{proposal(opts) | supersedes_generation_id: old}, timeout)
  end

  @doc "Send and commit one delta only on acceptance. Return the original outcome."
  @spec speak_text(call(), String.t(), keyword()) :: outcome()
  def speak_text(call, text, opts \\ []) do
    with {:accepted, %{generation_id: id}} = result <- start_response_and_wait(call, opts),
         :ok <- append_text(call, text, id),
         :ok <- commit(call, id),
         do: result
  end

  @doc "Relay an SDP offer with an optional ICE restart and negotiation generation."
  @spec send_offer(call(), String.t(), boolean(), non_neg_integer() | nil) :: submitted()
  defdelegate send_offer(call, sdp, restart \\ false, generation \\ nil), to: ElevenVox.Rtc

  @doc "Relay :candidate with optional :sdp_mid, :sdp_m_line_index, :username_fragment and :generation. Invalid options raise ArgumentError."
  @spec send_candidate(call(), keyword()) :: submitted()
  defdelegate send_candidate(call, opts), to: ElevenVox.Rtc

  @doc "Signal the end of candidates."
  @spec send_candidates_complete(call(), non_neg_integer() | nil) :: submitted()
  defdelegate send_candidates_complete(call, generation \\ nil), to: ElevenVox.Rtc

  @doc "Send a browser event. Non-JSON payloads raise ArgumentError."
  @spec send_client_event(call(), String.t(), term()) :: submitted()
  defdelegate send_client_event(call, name, value), to: ElevenVox.Rtc
end
