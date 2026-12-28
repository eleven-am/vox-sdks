defmodule ElevenVox.Rtc do
  @moduledoc false
  alias ElevenVox.Session
  @typep call :: ElevenVox.Call.t()
  @typep submitted :: :ok | {:error, ElevenVox.Error.t()}
  @doc "See `ElevenVox.send_offer/4`."
  @spec send_offer(call(), String.t(), boolean(), non_neg_integer() | nil) :: submitted()
  def send_offer(call, sdp, restart \\ false, generation \\ nil) do
    offer = %Vox.RtcSessionDescription{type: "offer", sdp: sdp}

    Session.command(call, :offer, %Vox.RtcControlOffer{
      offer: offer,
      restart: restart,
      generation: generation
    })
  end

  @doc "See `ElevenVox.send_candidate/2`."
  @spec send_candidate(call(), keyword()) :: submitted()
  def send_candidate(call, opts),
    do:
      Session.command(
        call,
        :candidate,
        struct!(
          Vox.RtcIceCandidate,
          ElevenVox.Arguments.options!(opts, [
            :candidate,
            :sdp_mid,
            :sdp_m_line_index,
            :username_fragment,
            :generation
          ])
        )
      )

  @doc "See `ElevenVox.send_candidates_complete/2`."
  @spec send_candidates_complete(call(), non_neg_integer() | nil) :: submitted()
  def send_candidates_complete(call, generation \\ nil),
    do:
      Session.command(call, :candidates_complete, %Vox.RtcIceCandidatesComplete{
        generation: generation
      })

  @doc "See `ElevenVox.send_client_event/3`."
  @spec send_client_event(call(), String.t(), term()) :: submitted()
  def send_client_event(call, name, value),
    do:
      Session.command(call, :client_event, %Vox.RtcClientEvent{
        event: name,
        payload_json: ElevenVox.Arguments.json!(value)
      })
end
