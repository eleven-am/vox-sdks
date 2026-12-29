# Changelog

## 0.2.0

Added streaming and complete-file synthesis for MP3 and Ogg Opus. Existing
PCM synthesis APIs retain their signatures and sample conversion.

A dropped connection is now `Error::Rpc { code: Unavailable }` instead of `Error::Closed(Interrupted)`.
