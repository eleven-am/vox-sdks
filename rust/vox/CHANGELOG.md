# Changelog

## 0.1.1

Added streaming and complete-file synthesis for MP3 and Ogg Opus. Existing
PCM synthesis APIs retain their signatures and sample conversion.

A dropped connection is now `Error::Rpc { code: Unavailable }` instead of `Error::Closed(Interrupted)`.
HTTP/2 RST and GOAWAY failures now return `Error::Rpc` with tonic’s status
(`Internal` or `Cancelled`) instead of `Error::Closed`.
