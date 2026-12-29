# Changelog

## 0.2.0

Add streaming and whole-file synthesis for MP3 and Ogg Opus. Existing PCM calls are unchanged.

## 0.1.0

Use gRPC 1.1.0 for the transport advisory fix. Transport drops report an RPC
error with status 14. Closing the client interrupts pending calls. Connecting
with gRPC pooling enabled raises ArgumentError.
