import asyncio
from enum import Enum
import json
import time


class Msg:
    # enum for each message type
    class Type(int, Enum):
        SYNC = 0
        BEAT = 1
        GOTO_SCENE = 2
        ADVANCE_SCENE_STATE = 3
        PROMOTION = 4
        PROMOTION_GRANT = 5
        ACK = 6
        PITCH_BEND = 7
        CONTROL_CHANGE = 8
        PROGRAM_CHANGE = 8
        POSE = 9
        AUDIO_INFO = 10
        PERFORMER = 11
        # Sent by a frontend with its own timestamp and echoed straight back to
        # it, so each client measures its own round trip (see handler()).
        PING = 12
        BEAT_MODE = 13
        SHIFT_SLOTS = 14
        # Between tilt_control.py and the phone tilt page (web/tilt.js) only;
        # the main frontend never sees them.
        TILT_ASSIGN = 15
        TILT = 16
        TILT_CYCLE = 17
        # Frontend -> controller adapters: the scenes it can show and which
        # are in front (see MsgSceneMenu).
        SCENE_MENU = 18
        TILT_SCENE = 19

    def __init__(self, msg_type):
        self.msg_type = msg_type
        self.t = time.time()
    
    def __repr__(self) -> str:
        return f'{self.t}: {self.msg_type}'

    def to_json(self):
        return json.dumps(self.__dict__)


class MsgSync(Msg):
    def __init__(self, sync_rate_hz, sync_idx):
        super().__init__(Msg.Type.SYNC)
        self.sync_rate_hz = sync_rate_hz
        self.sync_idx = sync_idx


class MsgBeat(Msg):
    def __init__(self, channel, on=True):
        super().__init__(Msg.Type.BEAT)
        self.channel = channel
        self.on = on


class MsgGotoScene(Msg):
    # `crossfade` fades the new scene in over a few bars rather than cutting
    # to it.
    def __init__(self, scene, bg=False, crossfade=False):
        super().__init__(Msg.Type.GOTO_SCENE)
        self.scene = scene
        self.bg = bg
        self.crossfade = crossfade


class MsgShiftSlots(Msg):
    # Move every scene slot one place: `dir` -1 moves each towards the front
    # (slot 1 -> slot 0), 1 towards the back. If the slot pushed off the end
    # is still fading out, the frontend waits for the fade to finish (or for
    # the next MsgGotoScene, which cuts it short); if it holds a scene, the
    # shift is dropped.
    def __init__(self, dir):
        super().__init__(Msg.Type.SHIFT_SLOTS)
        self.dir = dir


class MsgControlChange(Msg):
    # `value` is normalized to the range [0, 1]; consumers scale it as needed.
    def __init__(self, wheel_idx, value):
        super().__init__(Msg.Type.CONTROL_CHANGE)
        self.wheel_idx = wheel_idx
        self.value = value


class MsgProgramChange(Msg):
    def __init__(self, channel, value):
        super().__init__(Msg.Type.PROGRAM_CHANGE)
        self.channel = channel
        self.value = value


class MsgPitchBend(Msg):
    def __init__(self, value):
        super().__init__(Msg.Type.PITCH_BEND)
        self.value = value


class MsgAdvanceSceneState(Msg):
    def __init__(self, steps):
        super().__init__(Msg.Type.ADVANCE_SCENE_STATE)
        self.steps = steps


class MsgPromotion(Msg):
    def __init__(self, secret):
        super().__init__(Msg.Type.PROMOTION)
        self.secret = secret


class MsgAudioInfo(Msg):
    # A snapshot of the audio input, broadcast at a fixed rate by adapter.py's
    # -a/--audio mode. Every level here is in dBFS (0 dB = full scale, floored
    # at audio_info.DB_FLOOR): the log conversion happens adapter-side so the
    # values are quantized in the domain they're displayed in, which keeps the
    # resolution uniform instead of starving the quiet bins.
    #
    # `avg` and `peak` are the mean and maximum absolute sample amplitude over
    # the interval since the previous MsgAudioInfo. `spectrum` is the FFT
    # magnitude of the most recent analysis window, one value per rfft bin up to
    # audio_info.SPECTRUM_MAX_HZ, linearly spaced in frequency and normalized so
    # a full-scale sine reads ~0 dB in its bin; `spectrum_smoothed` is the same
    # thing time-averaged (on linear amplitude, before conversion). `samplerate`
    # (Hz) fixes the frequency axis: bin k is at k * samplerate / FFT_SIZE Hz.
    # `peak_lowpass` is `peak` of the input low-passed at each cutoff in
    # `lowpass_hz` (Hz, ascending; audio_info.LOWPASS_HZ), in the same order.
    def __init__(self, avg, peak, spectrum,
                 spectrum_smoothed, samplerate, peak_lowpass, lowpass_hz):
        super().__init__(Msg.Type.AUDIO_INFO)
        self.avg = avg
        self.peak = peak
        self.spectrum = spectrum
        self.spectrum_smoothed = spectrum_smoothed
        self.samplerate = samplerate
        self.peak_lowpass = peak_lowpass
        self.lowpass_hz = lowpass_hz


class MsgPerformer(Msg):
    # Name of the act currently playing, shown in the frontend HUD. Broadcast
    # when it changes, and again to each client as it connects so a browser
    # opened mid-set shows the right name instead of a stale one.
    def __init__(self, name):
        super().__init__(Msg.Type.PERFORMER)
        self.name = name


class MsgBeatMode(Msg):
    # Whether beat events arrive an eighth note ahead of the beats they
    # accompany (`delayed`), for the frontend to hold them back by, or on the
    # beat. Sent to each client as it connects (see adapter.py's handler).
    def __init__(self, delayed):
        super().__init__(Msg.Type.BEAT_MODE)
        self.delayed = delayed


class MsgPose(Msg):
    # skeletons: list of skeletons, one per detected person, each a list of
    # 33 [x, y, z] world-space points in metres, MediaPipe Pose's convention
    # (origin at the hip centre, x right, y down, z toward the camera). See
    # kinect_control.py's landmarks_to_array/POSE_CONNECTIONS.
    def __init__(self, skeletons):
        super().__init__(Msg.Type.POSE)
        self.skeletons = skeletons


class MsgTiltAssign(Msg):
    # tilt_control.py -> one phone: the knobs its ball now drives, each a knob
    # index (0-7, as MsgControlChange's wheel_idx) or None for an axis that
    # drives nothing, with a short name for the phone to show beside it. Sent
    # on connect and whenever the phone's assignment changes (e.g. promoted
    # from waiting when another phone leaves).
    def __init__(self, x_knob, y_knob, x_name, y_name):
        super().__init__(Msg.Type.TILT_ASSIGN)
        self.x_knob = x_knob
        self.y_knob = y_knob
        self.x_name = x_name
        self.y_name = y_name


class MsgTilt(Msg):
    # Phone -> tilt_control.py: the ball's position along each axis as the
    # assigned knob's normalized [0, 1] value (0 = left/bottom wall, 0.5 =
    # centred, 1 = right/top wall), or None for an unassigned axis. Built by
    # web/tilt.js; defined here to document the schema.
    def __init__(self, x, y):
        super().__init__(Msg.Type.TILT)
        self.x = x
        self.y = y


class MsgTiltCycle(Msg):
    # Phone -> tilt_control.py: step one axis ("x" or "y") on to the next
    # knob no other phone drives (step 1) or the previous one (-1), through
    # none at the wrap. Answered with a MsgTiltAssign. Built by web/tilt.js
    # when an axis label is tapped; defined here to document the schema.
    def __init__(self, axis, step):
        super().__init__(Msg.Type.TILT_CYCLE)
        self.axis = axis
        self.step = step


class MsgSceneMenu(Msg):
    # Frontend (main.js report_scenes) -> controller adapters, on its
    # controller sockets: `names`, each scene's shortname by index ("" for 0,
    # blank), and the scene in each front slot, `fg` (slot 0) and `bg` (slot
    # 1), 0 for none. Sent as each controller connects and whenever fg or bg
    # changes, for tilt_control.py's phone scene menus. Defined here to
    # document the schema.
    def __init__(self, names, fg, bg):
        super().__init__(Msg.Type.SCENE_MENU)
        self.names = names
        self.fg = fg
        self.bg = bg


class MsgTiltScene(Msg):
    # Phone -> tilt_control.py: show scene index `scene` (0 = none) in the
    # foreground (`bg` false) or background slot, picked from the page's scene
    # menus. Forwarded to the frontend as a MsgGotoScene. Built by
    # web/tilt.js; defined here to document the schema.
    def __init__(self, scene, bg):
        super().__init__(Msg.Type.TILT_SCENE)
        self.scene = scene
        self.bg = bg
