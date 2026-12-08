// Message type for a control change (e.g. a knob or wheel being turned).
const MSG_TYPE_CONTROL_CHANGE = 8;
// Message type for a full pose skeleton (see adapter/message.py's MsgPose).
const MSG_TYPE_POSE = 9;
// Message type for a scene change (MsgGotoScene), as the relay sends: a
// controller can pick scenes too (tilt_control.py's phone scene menus).
const MSG_TYPE_GOTO_SCENE = 2;

// Knobs the app exposes, numbered like apc40_control.py: the eight top
// device knobs (assignments in controller_map.js).
export const NUM_KNOBS = 8;

export class Knob {
    // A knob holds a single normalized value in the range [0, 1]. Scenes decide
    // how to map this to whatever range a given property needs.
    constructor(default_val=0) {
        this.cur_val = default_val;
        this.bindings = [];
    }

    // Call `apply` whenever this knob's value changes, with `transform` mapping
    // the normalized 0..1 value to whatever the target property wants.
    bind_to(apply, transform = (x) => x) {
        this.bindings.push({ apply, transform });
    }
}

// Build the app's knobs: the source of truth scenes bind to. No socket writes
// them directly; KnobMixer (below) sets them from the human and bot
// controllers' own values.
export function create_knobs() {
    const knobs = new Map();
    for (let i = 0; i < NUM_KNOBS; i++) {
        knobs.set(i, new Knob());
    }
    return knobs;
}

// Set one of `knobs` to a normalized value and fire its bindings, only if the
// value changed (bindings are change-driven, not per-frame).
export function apply_control_change(knobs, wheel_idx, value) {
    const knob = knobs.get(wheel_idx);
    if (!knob) {
        return;
    }
    // Value is normalized [0, 1]; clamp defensively.
    value = Math.max(0, Math.min(1, value));
    if (value === knob.cur_val) {
        return;
    }
    knob.cur_val = value;
    knob.bindings.forEach((binding) => {
        binding.apply(binding.transform(knob.cur_val));
    });
}

// One controller's view of the 8 knobs, fed by an adapter over its own
// WebSocket (reconnecting indefinitely so the adapter can come and go). It only
// records values and when each knob last moved; KnobMixer decides what reaches
// the app's knobs.
export class WebsocketController {
    constructor(context, url) {
        this.context = context;
        this.url = url;
        // Last value received per knob, normalized [0, 1]; NaN until this
        // controller has sent one, so the mixer can tell "never set" from 0.
        this.values = new Float32Array(NUM_KNOBS).fill(NaN);
        // performance.now() seconds of each knob's last message.
        this.touched_at = new Float64Array(NUM_KNOBS).fill(-Infinity);
        this.connect();
    }

    // Whether this controller has a value for knob `idx`.
    has_value(idx) {
        return !Number.isNaN(this.values[idx]);
    }

    set_value(idx, value) {
        if (idx < 0 || idx >= NUM_KNOBS) {
            return;
        }
        this.values[idx] = Math.max(0, Math.min(1, value));
        this.touched_at[idx] = performance.now() / 1000;
    }

    connect() {
        this.socket = new WebSocket(this.url);
        this.socket.addEventListener('message', (e) => this.on_message(e));
        // Tell the adapter which scenes there are (see report_scenes).
        this.socket.addEventListener('open', () => this.context.report_scenes(this));
        this.socket.addEventListener('close', () => {
            // A gone adapter's last values are stale: forget them so the
            // mixer stops following them (the knobs hold where they are).
            this.values.fill(NaN);
            // Try to reconnect after 1 second
            setTimeout(() => this.connect(), 1000);
        });
        this.socket.addEventListener('error', (e) => {
            console.log('Socket encountered error: ', e, 'Closing socket');
            this.socket.close();
        });
    }

    on_message(e) {
        const msg = JSON.parse(e.data);
        this.handle_message(msg);
    }

    handle_message(msg) {
        if (msg.msg_type == MSG_TYPE_CONTROL_CHANGE) {
            this.set_value(msg.wheel_idx, msg.value);
        } else if (msg.msg_type == MSG_TYPE_POSE) {
            this.context.handle_pose(msg.skeletons);
        } else if (msg.msg_type == MSG_TYPE_GOTO_SCENE) {
            this.context.change_scene(msg.scene, msg.bg, msg.crossfade ?? false);
        }
    }

    // Send `msg` (an object, JSON-encoded here) to the adapter, if connected.
    send(msg) {
        if (this.socket.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify(msg));
        }
    }
}

// How long after a human's last change to a knob they still own it, s. MIDI
// knobs report motion, not touch, so a hand resting on a knob looks idle; 3 s
// rides out pauses between turns without leaving the bot locked out for long.
const HUMAN_HOLD_S = 3;
// Time constant of the handover from the human's value to the bot's, s: the
// knob covers ~63% of the gap in this long, ~95% in three times it. Slow
// enough that a takeover reads as a drift, not a jump.
const BOT_EASE_TAU_S = 1.5;
// Handover weight at which the knob snaps onto the bot's value and tracks it
// exactly; the remaining 0.1% of the gap is invisible on any knob.
const BOT_EASE_DONE = 0.999;

// Multiplexes the human controller (a performer on MIDI knobs) and the bot
// controller (the model in training/) onto the app's knobs, per knob: while
// the human is turning a knob their value wins outright; once they've let it
// be for HUMAN_HOLD_S it eases to the bot's value, then follows it until the
// human moves it again. With no bot value for it (none connected, or it
// hasn't sent that knob) a knob holds wherever it was left.
export class KnobMixer {
    constructor(knobs, human, bot) {
        this.knobs = knobs;
        this.human = human;
        this.bot = bot;
        // Per knob, how far it has handed over to the bot: 0 = held at
        // `ease_from`, 1 = tracking the bot exactly.
        this.bot_weight = new Float32Array(NUM_KNOBS);
        // Per knob, the value the handover eases away from (the knob's value
        // when the human let go).
        this.ease_from = new Float32Array(NUM_KNOBS);
    }

    // Whether knob `idx` is (being handed over to and) following the bot
    // rather than held by the human.
    is_auto(idx) {
        return this.bot_weight[idx] > 0;
    }

    // Once per frame, before anything reads the knobs.
    update(dt) {
        const now = performance.now() / 1000;
        const ease_step = 1 - Math.exp(-dt / BOT_EASE_TAU_S);
        for (let i = 0; i < NUM_KNOBS; i++) {
            const human_active = this.human.has_value(i) &&
                now - this.human.touched_at[i] < HUMAN_HOLD_S;
            if (human_active) {
                this.bot_weight[i] = 0;
                apply_control_change(this.knobs, i, this.human.values[i]);
                continue;
            }
            if (!this.bot.has_value(i)) {
                // No bot to hand over to: hold, and ease from here once
                // one appears.
                this.bot_weight[i] = 0;
                continue;
            }
            if (this.bot_weight[i] === 0) {
                this.ease_from[i] = this.knobs.get(i).cur_val;
            }
            let w = this.bot_weight[i] + (1 - this.bot_weight[i]) * ease_step;
            if (w > BOT_EASE_DONE) {
                w = 1;
            }
            this.bot_weight[i] = w;
            const from = this.ease_from[i];
            apply_control_change(this.knobs, i, from + (this.bot.values[i] - from) * w);
        }
    }
}
