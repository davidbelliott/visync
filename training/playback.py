"""Audio file playback with an accurate audible-position clock.

Shared by label.py (which records labels against this clock) and predict.py
(which broadcasts model output against it). Separate from label.py so a
headless adapter does not have to import a GUI toolkit to play a file.
"""

import threading
import time

import sounddevice as sd


class Player:
    """Plays a decoded array through the default output device, exposing the
    position that is currently *audible*.

    The sounddevice callback runs on PortAudio's thread and only moves the
    write cursor; everything else happens on the GUI thread. `position()`
    subtracts the stream's output latency from the write cursor, because the
    block just handed to the callback will not be heard for another
    latency-worth of time, and labelling against the write cursor would shift
    every label early by that much.
    """

    def __init__(self, data, samplerate):
        self.data = data                      # (n, channels) float32
        self.samplerate = samplerate
        self.total = data.shape[0]
        self.duration = self.total / samplerate
        self.playing = False
        self.finished = False

        self._lock = threading.Lock()
        self._pos = 0                         # frames written to the device
        self._pos_time = time.monotonic()     # when that write happened
        self._block_s = 0.0                   # one callback's worth, seconds
        self._latency_frames = 0

        self.stream = sd.OutputStream(
            samplerate=samplerate, channels=data.shape[1], dtype='float32',
            callback=self._callback)
        self.stream.start()
        self._latency_frames = int(self.stream.latency * samplerate)

    def _callback(self, outdata, frames, time_info, status):
        with self._lock:
            self._block_s = frames / self.samplerate
            if not self.playing:
                outdata[:] = 0.0
                self._pos_time = time.monotonic()
                return
            start = self._pos
            stop = min(start + frames, self.total)
            n = stop - start
            outdata[:n] = self.data[start:stop]
            if n < frames:
                outdata[n:] = 0.0
                self.playing = False
                self.finished = True
            self._pos = stop
            self._pos_time = time.monotonic()

    def position(self):
        """Audible position in seconds. Interpolated forward from the last
        callback so the cursor moves smoothly at the GUI's frame rate rather
        than stepping once per audio block."""
        with self._lock:
            pos, when, playing, block_s, done = (self._pos, self._pos_time,
                                                 self.playing, self._block_s,
                                                 self.finished)
        if done:
            # The callback reports 'finished' as it hands over the last block,
            # which is still a latency-worth away from being heard. Rather than
            # leave the clock stranded that far short of the end forever (and
            # the final frame or two unlabelled), call it done: the error is
            # bounded by the output latency and lands entirely in the last
            # fraction of a second.
            return self.duration
        frames = pos - self._latency_frames
        if playing:
            # Clamped to one block: past that the next callback is overdue and
            # extrapolating further would run the cursor ahead of the sound.
            elapsed = min(time.monotonic() - when, block_s)
            frames += elapsed * self.samplerate
        return min(max(frames / self.samplerate, 0.0), self.duration)

    def set_playing(self, playing):
        with self._lock:
            if playing and self._pos >= self.total:
                return
            self.playing = playing
            self._pos_time = time.monotonic()
            if playing:
                self.finished = False

    def seek(self, seconds):
        with self._lock:
            self._pos = int(min(max(seconds, 0.0), self.duration) * self.samplerate)
            self._pos_time = time.monotonic()
            self.finished = False

    def close(self):
        self.stream.stop()
        self.stream.close()
