//! Voice listing, cloning and deletion through `SynthesisService`.

use crate::client::Client;
use crate::error::{Error, Result};
use crate::proto;
use crate::proto::synthesis_service_client::SynthesisServiceClient;

/// A voice Vox can synthesize with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Voice {
    /// Id to pass as the `voice` option.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Language code.
    pub language: String,
    /// Gender label, possibly empty.
    pub gender: String,
    /// Free-text description.
    pub description: String,
    /// True for voices created with [`Client::create_voice`].
    pub is_cloned: bool,
    /// The model the voice belongs to.
    pub model: String,
}

/// Optional attributes of a cloned voice.
#[derive(Debug, Clone, Default)]
pub struct CreateVoiceOptions {
    /// Language code.
    pub language: Option<String>,
    /// Gender label.
    pub gender: Option<String>,
    /// What the reference audio says, when the model needs it.
    pub reference_text: Option<String>,
    /// Container hint such as `wav` for the reference audio.
    pub format_hint: Option<String>,
}

/// A newly created voice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedVoice {
    /// The voice.
    pub voice: Voice,
    /// Creation time as Unix seconds.
    pub created_at: i64,
}

impl Client {
    /// Lists voices, only those of `model` when it is given.
    ///
    /// Fails with the token and RPC errors of any call.
    pub async fn list_voices(&self, model: Option<&str>) -> Result<Vec<Voice>> {
        let request = proto::ListVoicesRequest {
            model: model.unwrap_or_default().to_owned(),
        };
        let response = SynthesisServiceClient::new(self.channel())
            .list_voices(self.request(request).await?)
            .await?
            .into_inner();
        Ok(response.voices.into_iter().map(voice_from).collect())
    }

    /// Creates a voice named `name` from reference `audio`.
    ///
    /// Creates server-side state that [`Client::delete_voice`] removes. Fails with the token and
    /// RPC errors of any call, and with [`Error::Protocol`] when Vox returns no voice.
    pub async fn create_voice(
        &self,
        name: &str,
        audio: Vec<u8>,
        options: CreateVoiceOptions,
    ) -> Result<CreatedVoice> {
        let request = proto::CreateVoiceRequest {
            name: name.to_owned(),
            audio,
            language: options.language.unwrap_or_default(),
            gender: options.gender.unwrap_or_default(),
            reference_text: options.reference_text.unwrap_or_default(),
            format_hint: options.format_hint.unwrap_or_default(),
        };
        let response = SynthesisServiceClient::new(self.channel())
            .create_voice(self.request(request).await?)
            .await?
            .into_inner();
        let voice = response
            .voice
            .ok_or_else(|| Error::Protocol("CreateVoice returned no voice".to_owned()))?;
        Ok(CreatedVoice {
            voice: voice_from(voice),
            created_at: response.created_at,
        })
    }

    /// Deletes the voice `id`; returns false when no voice had that id.
    ///
    /// Fails with the token and RPC errors of any call.
    pub async fn delete_voice(&self, id: &str) -> Result<bool> {
        let request = proto::DeleteVoiceRequest { id: id.to_owned() };
        let response = SynthesisServiceClient::new(self.channel())
            .delete_voice(self.request(request).await?)
            .await?
            .into_inner();
        Ok(response.deleted)
    }
}

fn voice_from(voice: proto::VoiceInfo) -> Voice {
    Voice {
        id: voice.id,
        name: voice.name,
        language: voice.language,
        gender: voice.gender,
        description: voice.description,
        is_cloned: voice.is_cloned,
        model: voice.model,
    }
}
