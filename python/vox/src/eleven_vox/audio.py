"""Convert synthesis float samples to the SDK's signed PCM16 contract."""

import math
import struct
from .errors import Protocol


def pcm16(data: bytes) -> bytes:
    """Clamp and round half away from zero without changing the sample rate."""
    if len(data) % 4:
        raise Protocol("incomplete float32 sample")
    result = bytearray(len(data) // 2)
    for i, (sample,) in enumerate(struct.iter_unpack("<f", data)):
        if not math.isfinite(sample):
            raise Protocol("invalid audio sample")
        magnitude = int(min(abs(sample), 1) * 32767 + 0.5)
        struct.pack_into("<h", result, 2 * i, -magnitude if sample < 0 else magnitude)
    return bytes(result)
