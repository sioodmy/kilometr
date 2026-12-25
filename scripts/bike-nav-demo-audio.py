import base64
import json
import sys

import lameenc
import numpy as np
import wilga

tts = wilga.Wilga("pl", model_dir=sys.argv[1], threads=4)
audio = {}
for phrase in json.load(sys.stdin):
    samples = tts.speak(phrase, voice="marta", speed=1.05)
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
    encoder = lameenc.Encoder()
    encoder.set_in_sample_rate(24_000)
    encoder.set_channels(1)
    encoder.set_bit_rate(24)
    encoder.set_quality(3)
    mp3 = encoder.encode(pcm) + encoder.flush()
    audio[phrase] = base64.b64encode(mp3).decode("ascii")

json.dump(audio, sys.stdout)
