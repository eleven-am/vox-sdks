# eleven-vox

Python 3.11+ asyncio SDK. Install with `pip install .`. Keep the async token
provider on your backend. It returns a raw ISIS token for the Vox resource
before each RPC. The caller manages renewal. Only open loopback accepts no source.

```python
from eleven_vox import Client

async def transcribe(audio, token):
    async with Client("https://vox.horus.maix.ovh", token) as client:
        return await client.transcribe(audio, format_hint="wav")
```

Pass a StreamConfig to stream_transcription, then send audio and finish the
input while consuming the ordered events. A Conversation uses the device for
echo cancellation and playback. Obey AudioSuspend, AudioResume and AudioClear.
The stream ending ends the call. Only the creator may attach an RTC session,
and there is no backend reattachment. ResponseDone marks transmission only.
Mount Gateway(client) behind your ASGI application's browser authentication.

Generate bindings from the shared proto with `sh generate.sh` using grpcio-tools
1.80.0. Run pytest, ruff check, ruff format --check and mypy src/eleven_vox.
For an authorized live check set VOX_LIVE_CLIENT_ID and VOX_LIVE_CLIENT_SECRET
in the environment and run `uv run --no-dev python examples/live_check`.
Leave VOX_LIVE_ADMIN unset for the standard check.
Pass an async on_event(call, event) callback to Gateway for backend control and browser messages. The relay owns the event iterator.
