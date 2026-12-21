#!/usr/bin/env python3
"""
Generate restrained, warm, royalty-free storybook woodland audio assets (.wav)
for DeerLive (林间小鹿) 3D spatial soundscape.

All generated files are 24 kHz 16-bit mono PCM WAV so they spatialize cleanly
in Godot 4's AudioStreamPlayer3D, stay lightweight in Git, and can be replaced
1-for-1 with real field-recorded .ogg / .wav files at any time.
"""

from __future__ import annotations

import math
import os
import random
import struct
import wave
from pathlib import Path
from typing import List

SAMPLE_RATE = 24000
REPO_ROOT = Path(__file__).resolve().parent.parent
AUDIO_DIR = REPO_ROOT / "godot" / "assets" / "audio"


def clamp(v: float, lo: float = -1.0, hi: float = 1.0) -> float:
    return lo if v < lo else (hi if v > hi else v)


def write_wav(path: Path, samples: List[float], peak_target: float = 0.72) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    peak = max((abs(s) for s in samples), default=0.0)
    scale = (peak_target / peak) if peak > 1e-6 else 1.0
    pcm = bytearray()
    for s in samples:
        val = int(round(clamp(s * scale, -0.99, 0.99) * 32767.0))
        pcm += struct.pack("<h", val)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm)


def make_pink_noise(n: int, rng: random.Random) -> List[float]:
    # Paul Kellet refined pink noise filter (warm, natural 1/f spectrum)
    b0 = b1 = b2 = b3 = b4 = b5 = b6 = 0.0
    out: List[float] = [0.0] * n
    for i in range(n):
        w = rng.uniform(-1.0, 1.0)
        b0 = 0.99886 * b0 + w * 0.0555179
        b1 = 0.99332 * b1 + w * 0.0750759
        b2 = 0.96900 * b2 + w * 0.1538520
        b3 = 0.86650 * b3 + w * 0.3104856
        b4 = 0.55000 * b4 + w * 0.5329522
        b5 = -0.7616 * b5 - w * 0.0168980
        out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11
        b6 = w * 0.115926
    return out


def one_pole_lp(samples: List[float], cutoff_hz: float) -> List[float]:
    rc = 1.0 / (2.0 * math.pi * max(cutoff_hz, 1.0))
    dt = 1.0 / SAMPLE_RATE
    alpha = dt / (rc + dt)
    out: List[float] = [0.0] * len(samples)
    y = 0.0
    for i, x in enumerate(samples):
        y += alpha * (x - y)
        out[i] = y
    return out


def one_pole_hp(samples: List[float], cutoff_hz: float) -> List[float]:
    rc = 1.0 / (2.0 * math.pi * max(cutoff_hz, 1.0))
    dt = 1.0 / SAMPLE_RATE
    alpha = rc / (rc + dt)
    out: List[float] = [0.0] * len(samples)
    y = 0.0
    prev_x = 0.0
    for i, x in enumerate(samples):
        y = alpha * (y + x - prev_x)
        prev_x = x
        out[i] = y
    return out


def seamless_loop(raw: List[float], loop_len: int) -> List[float]:
    """Crossfade tail into head using equal-power cosine window for click-free looping."""
    overlap = len(raw) - loop_len
    assert overlap > 0
    out = list(raw[:loop_len])
    for i in range(overlap):
        u = i / overlap
        fade_in = math.sin(u * math.pi * 0.5)
        fade_out = math.cos(u * math.pi * 0.5)
        out[i] = out[i] * fade_in + raw[loop_len + i] * fade_out
    return out


def fade_edges(samples: List[float], attack_s: float = 0.005, release_s: float = 0.02) -> List[float]:
    n = len(samples)
    atk = min(n // 2, int(attack_s * SAMPLE_RATE))
    rel = min(n // 2, int(release_s * SAMPLE_RATE))
    out = list(samples)
    for i in range(atk):
        out[i] *= i / max(atk, 1)
    for i in range(rel):
        out[n - 1 - i] *= i / max(rel, 1)
    return out


# ---------------------------------------------------------------------------
# 1. Ambient Loops (5.5s - 6.5s seamless mono loops)
# ---------------------------------------------------------------------------

def gen_stream_loop() -> List[float]:
    rng = random.Random(101)
    loop_n = int(6.0 * SAMPLE_RATE)
    ov = int(0.8 * SAMPLE_RATE)
    total = loop_n + ov

    pink = make_pink_noise(total, rng)
    base_flow = one_pole_lp(one_pole_hp(pink, 140.0), 920.0)
    shimmer = one_pole_lp(one_pole_hp(make_pink_noise(total, rng), 520.0), 1750.0)

    raw = [0.0] * total
    for i in range(total):
        t = i / SAMPLE_RATE
        # Slow organic water surge modulation
        swell = 0.80 + 0.14 * math.sin(2.0 * math.pi * t * 0.35) + 0.08 * math.sin(2.0 * math.pi * t * 0.78 + 1.2)
        rip = 0.25 + 0.18 * math.sin(2.0 * math.pi * t * 1.45 + 0.6)
        raw[i] = base_flow[i] * swell * 1.15 + shimmer[i] * rip * 0.38

    # Add gentle soft water-bubble gurgles
    for _ in range(34):
        start = rng.randint(0, total - int(0.14 * SAMPLE_RATE))
        dur = int(rng.uniform(0.055, 0.11) * SAMPLE_RATE)
        f0 = rng.uniform(260.0, 520.0)
        f1 = f0 * rng.uniform(1.35, 1.75)
        amp = rng.uniform(0.014, 0.032)
        phase = 0.0
        for j in range(dur):
            u = j / dur
            env = math.sin(u * math.pi) ** 1.6
            freq = f0 + (f1 - f0) * (u * u)
            phase += 2.0 * math.pi * freq / SAMPLE_RATE
            raw[start + j] += math.sin(phase) * env * amp

    return seamless_loop(one_pole_lp(raw, 2100.0), loop_n)


def gen_wind_loop() -> List[float]:
    rng = random.Random(202)
    loop_n = int(6.4 * SAMPLE_RATE)
    ov = int(1.0 * SAMPLE_RATE)
    total = loop_n + ov

    pink_a = one_pole_lp(one_pole_hp(make_pink_noise(total, rng), 90.0), 520.0)
    pink_b = one_pole_lp(one_pole_hp(make_pink_noise(total, rng), 260.0), 1050.0)
    raw = [0.0] * total
    for i in range(total):
        t = i / SAMPLE_RATE
        gust = 0.62 + 0.28 * math.sin(2.0 * math.pi * t / 6.4) + 0.14 * math.sin(2.0 * math.pi * t / 3.2 + 1.4)
        leaf = 0.28 + 0.22 * math.sin(2.0 * math.pi * t / 2.13 + 0.5)
        raw[i] = pink_a[i] * gust + pink_b[i] * leaf * 0.45

    return seamless_loop(one_pole_lp(raw, 1300.0), loop_n)


def gen_rain_loop() -> List[float]:
    rng = random.Random(303)
    loop_n = int(5.6 * SAMPLE_RATE)
    ov = int(0.8 * SAMPLE_RATE)
    total = loop_n + ov

    # Soft warm drizzle bed (rolled off gently so never harsh white hiss)
    bed = one_pole_lp(one_pole_hp(make_pink_noise(total, rng), 240.0), 2200.0)
    raw = [x * 0.92 for x in bed]

    # Gentle sparse raindrop patters on leaves
    for _ in range(95):
        start = rng.randint(0, total - int(0.05 * SAMPLE_RATE))
        dur = int(rng.uniform(0.018, 0.040) * SAMPLE_RATE)
        freq = rng.uniform(520.0, 1280.0)
        amp = rng.uniform(0.018, 0.048)
        for j in range(dur):
            u = j / dur
            env = math.exp(-u * 6.5) * math.sin(min(u * 10.0, 1.0) * math.pi * 0.5)
            raw[start + j] += math.sin(2.0 * math.pi * freq * j / SAMPLE_RATE) * env * amp

    return seamless_loop(one_pole_lp(raw, 2500.0), loop_n)


def gen_night_crickets_loop() -> List[float]:
    rng = random.Random(404)
    loop_n = int(6.0 * SAMPLE_RATE)
    ov = int(0.7 * SAMPLE_RATE)
    total = loop_n + ov

    # Whisper-soft night meadow air floor
    air = one_pole_lp(one_pole_hp(make_pink_noise(total, rng), 110.0), 460.0)
    raw = [x * 0.16 for x in air]

    # Two gentle distant cricket voices (warm soft ~3.3kHz & ~3.6kHz rhythmic pulses, very low volume)
    cricket_events = [
        (0.45, 3320.0, 3, 0.11),
        (1.65, 3580.0, 4, 0.085),
        (2.70, 3310.0, 3, 0.105),
        (3.85, 3600.0, 3, 0.080),
        (4.95, 3330.0, 4, 0.10),
        (6.05, 3570.0, 3, 0.085),
    ]
    for start_s, base_f, pulses, amp in cricket_events:
        for p in range(pulses):
            p_start = int((start_s + p * 0.068) * SAMPLE_RATE)
            p_len = int(0.036 * SAMPLE_RATE)
            if p_start + p_len >= total:
                continue
            for j in range(p_len):
                u = j / p_len
                env = math.sin(u * math.pi) ** 1.8
                # Soft gentle vibrato keeps it organic & never piercing
                f = base_f + 35.0 * math.sin(2.0 * math.pi * 42.0 * j / SAMPLE_RATE)
                raw[p_start + j] += math.sin(2.0 * math.pi * f * j / SAMPLE_RATE) * env * amp

    return seamless_loop(one_pole_lp(raw, 4200.0), loop_n)


# ---------------------------------------------------------------------------
# 2. Footsteps & Surface SFX
# ---------------------------------------------------------------------------

def gen_hoof_grass() -> List[float]:
    rng = random.Random(501)
    n = int(0.18 * SAMPLE_RATE)
    brush = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 320.0), 1550.0)
    out = [0.0] * n
    for i in range(n):
        t = i / SAMPLE_RATE
        thud = math.sin(2.0 * math.pi * (145.0 - 55.0 * (i / n)) * t) * math.exp(-t * 28.0) * 0.55
        grass = brush[i] * math.exp(-t * 20.0) * 0.72
        out[i] = thud + grass
    return fade_edges(out, 0.003, 0.025)


def gen_hoof_wood() -> List[float]:
    rng = random.Random(502)
    n = int(0.20 * SAMPLE_RATE)
    click = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 400.0), 2200.0)
    out = [0.0] * n
    for i in range(n):
        t = i / SAMPLE_RATE
        # Warm hollow bridge plank modes (clop!)
        m1 = math.sin(2.0 * math.pi * 235.0 * t) * math.exp(-t * 24.0) * 0.62
        m2 = math.sin(2.0 * math.pi * 495.0 * t) * math.exp(-t * 38.0) * 0.36
        m3 = math.sin(2.0 * math.pi * 780.0 * t) * math.exp(-t * 58.0) * 0.14
        tap = click[i] * math.exp(-t * 65.0) * 0.45
        out[i] = m1 + m2 + m3 + tap
    return fade_edges(out, 0.002, 0.025)


def gen_hoof_water() -> List[float]:
    rng = random.Random(503)
    n = int(0.30 * SAMPLE_RATE)
    spray = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 420.0), 2100.0)
    out = [0.0] * n
    phase = 0.0
    for i in range(n):
        t = i / SAMPLE_RATE
        u = i / n
        # Rising water plop + gentle splash spray
        freq = 210.0 + 260.0 * (u ** 0.7)
        phase += 2.0 * math.pi * freq / SAMPLE_RATE
        plop = math.sin(phase) * math.exp(-t * 16.0) * 0.34
        splash_env = math.sin(min(u * 4.5, 1.0) * math.pi * 0.5) * math.exp(-t * 10.5)
        out[i] = plop + spray[i] * splash_env * 0.85
    return fade_edges(out, 0.004, 0.04)


# ---------------------------------------------------------------------------
# 3. Fawn Micro-Actions & Visitor Interactions
# ---------------------------------------------------------------------------

def gen_fawn_drink() -> List[float]:
    rng = random.Random(601)
    n = int(0.42 * SAMPLE_RATE)
    swish = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 350.0), 1400.0)
    out = [0.0] * n
    # Two soft water-sipping bubble laps
    for onset_s, f0 in [(0.04, 340.0), (0.21, 410.0)]:
        start = int(onset_s * SAMPLE_RATE)
        dur = int(0.11 * SAMPLE_RATE)
        phase = 0.0
        for j in range(dur):
            if start + j >= n:
                break
            u = j / dur
            env = math.sin(u * math.pi) ** 1.4
            freq = f0 + 290.0 * (u * u)
            phase += 2.0 * math.pi * freq / SAMPLE_RATE
            out[start + j] += math.sin(phase) * env * 0.34
    for i in range(n):
        t = i / SAMPLE_RATE
        out[i] += swish[i] * math.sin(math.pi * i / n) * math.exp(-t * 2.4) * 0.38
    return fade_edges(out, 0.008, 0.05)


def gen_fawn_eat() -> List[float]:
    rng = random.Random(602)
    n = int(0.44 * SAMPLE_RATE)
    crisp = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 500.0), 2100.0)
    out = [0.0] * n
    # Three delicate little berry nibbles
    for onset_s, amp in [(0.03, 0.65), (0.16, 0.78), (0.29, 0.58)]:
        start = int(onset_s * SAMPLE_RATE)
        dur = int(0.085 * SAMPLE_RATE)
        for j in range(dur):
            idx = start + j
            if idx >= n:
                break
            u = j / dur
            env = (math.sin(min(u * 5.0, 1.0) * math.pi * 0.5)) * math.exp(-u * 5.2)
            pop = math.sin(2.0 * math.pi * 310.0 * (j / SAMPLE_RATE)) * math.exp(-u * 9.0) * 0.25
            out[idx] += (crisp[idx] * 0.85 + pop) * env * amp
    return fade_edges(out, 0.004, 0.04)


def gen_fawn_shake() -> List[float]:
    rng = random.Random(603)
    n = int(0.65 * SAMPLE_RATE)
    fur = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 180.0), 1600.0)
    out = [0.0] * n
    for i in range(n):
        t = i / SAMPLE_RATE
        u = i / n
        macro = math.sin(u * math.pi) ** 0.75
        flutter = 0.52 + 0.48 * math.sin(2.0 * math.pi * 15.5 * t)
        out[i] = fur[i] * macro * flutter * 0.82
    # Add light scattering droplet flicks
    for _ in range(18):
        start = rng.randint(int(0.08 * SAMPLE_RATE), int(0.54 * SAMPLE_RATE))
        dur = int(rng.uniform(0.025, 0.055) * SAMPLE_RATE)
        f0 = rng.uniform(620.0, 1350.0)
        amp = rng.uniform(0.06, 0.14)
        for j in range(dur):
            if start + j >= n:
                break
            u = j / dur
            env = math.sin(u * math.pi) * math.exp(-u * 4.5)
            out[start + j] += math.sin(2.0 * math.pi * f0 * (1.0 + 0.22 * u) * j / SAMPLE_RATE) * env * amp
    return fade_edges(out, 0.01, 0.06)


def gen_visitor_call() -> List[float]:
    """Warm wooden wind-chime / bamboo harmonic call (D5 -> A5, soft storybook feel)."""
    n = int(0.95 * SAMPLE_RATE)
    out = [0.0] * n
    notes = [
        (0.02, 587.33, 0.52),  # D5
        (0.24, 880.00, 0.44),  # A5
    ]
    for onset_s, freq, amp in notes:
        start = int(onset_s * SAMPLE_RATE)
        for j in range(n - start):
            t = j / SAMPLE_RATE
            # Soft felt-mallet attack + warm natural wooden harmonic decay
            atk = 1.0 - math.exp(-t * 95.0)
            fund = math.sin(2.0 * math.pi * freq * t) * math.exp(-t * 4.2)
            overtone = math.sin(2.0 * math.pi * (freq * 2.0) * t) * math.exp(-t * 10.5) * 0.20
            wood_body = math.sin(2.0 * math.pi * (freq * 0.5) * t) * math.exp(-t * 8.0) * 0.14
            out[start + j] += (fund + overtone + wood_body) * atk * amp
    return fade_edges(out, 0.005, 0.08)


def gen_visitor_offer() -> List[float]:
    rng = random.Random(605)
    n = int(0.28 * SAMPLE_RATE)
    leaf = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 420.0), 1950.0)
    out = [0.0] * n
    for i in range(n):
        t = i / SAMPLE_RATE
        plop = math.sin(2.0 * math.pi * (240.0 - 90.0 * (i / n)) * t) * math.exp(-t * 22.0) * 0.48
        rustle = leaf[i] * math.sin(math.pi * min(1.0, i / (n * 0.85))) * math.exp(-t * 7.5) * 0.65
        out[i] = plop + rustle
    return fade_edges(out, 0.004, 0.04)


def gen_lamp_toggle() -> List[float]:
    rng = random.Random(606)
    n = int(0.36 * SAMPLE_RATE)
    glow = one_pole_lp(one_pole_hp(make_pink_noise(n, rng), 180.0), 1050.0)
    out = [0.0] * n
    for i in range(n):
        t = i / SAMPLE_RATE
        # Subtle brass/wood latch click followed by gentle warm candle bloom
        latch = (
            math.sin(2.0 * math.pi * 680.0 * t) * math.exp(-t * 75.0) * 0.42
            + math.sin(2.0 * math.pi * 340.0 * t) * math.exp(-t * 48.0) * 0.34
        )
        bloom_env = math.sin(min(1.0, max(0.0, (t - 0.03) / 0.28)) * math.pi)
        bloom = glow[i] * bloom_env * 0.62 if t >= 0.03 else 0.0
        chime = math.sin(2.0 * math.pi * 440.0 * t) * math.exp(-t * 9.0) * 0.16
        out[i] = latch + bloom + chime
    return fade_edges(out, 0.002, 0.05)


def woodland_cue(name: str) -> List[float]:
    # Small dry transients, a wet suction sound and a distant, rounded feline call.
    duration = {"pluck": .23, "bramble": .46, "sink": .48, "twig": .24, "lynx": 1.18}[name]
    rng = random.Random(name)
    n = int(SAMPLE_RATE * duration)
    noise = make_pink_noise(n, rng)
    air = one_pole_hp(noise, 1900)
    low = one_pole_lp(noise, 450)
    result = []
    phase = 0.0
    for i in range(n):
        t = i / SAMPLE_RATE
        u = t / duration
        if name == "lynx":
            phase += math.tau * (129 + 42 * math.sin(math.pi * u) - 25*u + 2*math.sin(31*t)) / SAMPLE_RATE
            v = (.5*math.sin(phase) + .38*math.sin(2*phase) + .2*math.sin(3*phase) + low[i]) * math.sin(math.pi*u)**2
        elif name == "bramble":
            v = air[i] * (.13 + math.sin(17*t)**6) * math.sin(math.pi*u)
        elif name == "sink":
            v = (low[i] + .18*math.sin(math.tau*(108-60*t)*t)) * math.exp(-7*u) + .09*math.sin(math.tau*(180+380*t)*t)*math.exp(-24*abs(u-.52))
        else:
            hz = 1100 if name == "pluck" else 465
            v = (air[i] + .32*math.sin(math.tau*hz*t)) * (math.exp(-48*u)+.46*math.exp(-64*abs(u-.22))) + air[i]*.12*math.exp(-4*u)
        result.append(v)
    return fade_edges(result, .001, .02)


def main() -> None:
    generators = {
        "stream_loop.wav": (gen_stream_loop, 0.56),
        "wind_loop.wav": (gen_wind_loop, 0.48),
        "rain_loop.wav": (gen_rain_loop, 0.52),
        "night_crickets_loop.wav": (gen_night_crickets_loop, 0.46),
        "hoof_grass.wav": (gen_hoof_grass, 0.62),
        "hoof_wood.wav": (gen_hoof_wood, 0.68),
        "hoof_water.wav": (gen_hoof_water, 0.66),
        "fawn_drink.wav": (gen_fawn_drink, 0.62),
        "fawn_eat.wav": (gen_fawn_eat, 0.60),
        "fawn_shake.wav": (gen_fawn_shake, 0.66),
        "visitor_call.wav": (gen_visitor_call, 0.68),
        "visitor_offer.wav": (gen_visitor_offer, 0.62),
        "lamp_toggle.wav": (gen_lamp_toggle, 0.64),
    }

    for cue in ("pluck", "bramble", "sink", "twig", "lynx"):
        generators[cue + ".wav"] = (lambda key=cue: woodland_cue(key), 0.58)

    total_bytes = 0
    for filename, (fn, peak) in generators.items():
        out_path = AUDIO_DIR / filename
        samples = fn()
        write_wav(out_path, samples, peak_target=peak)
        size = out_path.stat().st_size
        total_bytes += size
        print(f"  [audio] {out_path.relative_to(REPO_ROOT)} ({len(samples) / SAMPLE_RATE:.2f}s, {size / 1024:.1f} KB)")

    print(f"Generated {len(generators)} woodland audio files ({total_bytes / 1024:.1f} KB total).")


if __name__ == "__main__":
    main()
