//! Model inventory and server health through `ModelService` and `HealthService`.

use crate::client::Client;
use crate::error::Result;
use crate::proto;
use crate::proto::health_service_client::HealthServiceClient;
use crate::proto::model_service_client::ModelServiceClient;
use std::collections::BTreeMap;

/// A model Vox can serve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Model {
    /// Model name.
    pub name: String,
    /// Kind of model, such as speech recognition or synthesis.
    pub kind: String,
    /// Weight format.
    pub format: String,
    /// Architecture name.
    pub architecture: String,
    /// Size on disk in bytes.
    pub size_bytes: i64,
    /// Free-text description.
    pub description: String,
}

/// One stored file of a model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelLayer {
    /// Media type of the layer.
    pub media_type: String,
    /// Content digest.
    pub digest: String,
    /// Size in bytes.
    pub size: i64,
    /// File name.
    pub filename: String,
}

/// Configuration and files of one model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelDetails {
    /// Model name.
    pub name: String,
    /// Model configuration entries.
    pub config: BTreeMap<String, String>,
    /// Stored files.
    pub layers: Vec<ModelLayer>,
}

/// Server health.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Health {
    /// Status word such as `ok`.
    pub status: String,
    /// Extra explanation when the status is not plain ok.
    pub detail: Option<String>,
}

impl Client {
    /// Lists the models Vox knows.
    ///
    /// Fails with the token and RPC errors of any call.
    pub async fn list_models(&self) -> Result<Vec<Model>> {
        let request = self.request(proto::ListModelsRequest {}).await?;
        let response = ModelServiceClient::new(self.channel())
            .list(request)
            .await?
            .into_inner();
        Ok(response.models.into_iter().map(model_from).collect())
    }

    /// Shows the configuration and files of the model `name`.
    ///
    /// Fails with the token and RPC errors of any call, [`crate::Error::Rpc`] with `NotFound` for an unknown model.
    pub async fn show_model(&self, name: &str) -> Result<ModelDetails> {
        let request = self
            .request(proto::ShowRequest {
                name: name.to_owned(),
            })
            .await?;
        let response = ModelServiceClient::new(self.channel())
            .show(request)
            .await?
            .into_inner();
        Ok(ModelDetails {
            name: response.name,
            config: response.config.into_iter().collect(),
            layers: response.layers.into_iter().map(layer_from).collect(),
        })
    }

    /// Asks Vox for its health.
    ///
    /// Fails with the token and RPC errors of any call.
    pub async fn health(&self) -> Result<Health> {
        let request = self.request(proto::HealthRequest {}).await?;
        let response = HealthServiceClient::new(self.channel())
            .health(request)
            .await?
            .into_inner();
        Ok(Health {
            status: response.status,
            detail: response.detail,
        })
    }
}

fn model_from(model: proto::ModelInfo) -> Model {
    Model {
        name: model.name,
        kind: model.r#type,
        format: model.format,
        architecture: model.architecture,
        size_bytes: model.size_bytes,
        description: model.description,
    }
}

fn layer_from(layer: proto::LayerInfo) -> ModelLayer {
    ModelLayer {
        media_type: layer.media_type,
        digest: layer.digest,
        size: layer.size,
        filename: layer.filename,
    }
}
