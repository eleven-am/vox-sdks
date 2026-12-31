# Changelog

## v0.2.8

Remove `TurnProfile`, `VADBackend`, `TurnDetector` and `Extra` from your
`SessionConfig` literals when upgrading. `Configure` now sends only the models,
voice and speech context supported by both Vox 0.1.9 and 0.1.10.
