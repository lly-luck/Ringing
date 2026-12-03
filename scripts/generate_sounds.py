#!/usr/bin/env python3
"""生成课间铃 ClassBell 的内置铃声 WAV（仅用 Python 标准库）。

产物：
- src-tauri/resources/sounds/classic.wav     经典上课铃（叮咚双音）
- src-tauri/resources/sounds/electronic.wav  电子提示音（三声短哔）
- src-tauri/resources/sounds/chime.wav       轻柔风铃（错落泛音）
- src-tauri/resources/sounds/wood.wav        木质敲击（两下木鱼）
- src-tauri/resources/sounds/short.wav       简短提示（两音轻 ping）

规格：44.1 kHz、16 bit、单声道 PCM；每个文件峰值归一到约 -1 dBFS。
脚本完全确定性（噪声使用固定种子），重复运行得到相同字节，可直接提交产物。

用法：
    python scripts/generate_sounds.py
"""

from __future__ import annotations

import argparse
import math
import random
import struct
import wave
from pathlib import Path

SAMPLE_RATE = 44100
PEAK_LINEAR = 10.0 ** (-1.0 / 20.0)  # -1 dBFS ≈ 0.8913
FADE_IO_SEC = 0.005  # 文件首尾 5ms 淡入淡出，循环时不爆音

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "src-tauri" / "resources" / "sounds"

# 泛音表：(频率倍数, 相对幅度)。铃声类用非整数泛音更接近金属/玻璃质感。
BELL_PARTIALS = ((1.0, 1.0), (2.01, 0.45), (2.98, 0.22), (4.13, 0.10))
CHIME_PARTIALS = ((1.0, 1.0), (2.76, 0.32), (5.40, 0.12))


def _seconds(duration_sec: float) -> int:
    return int(round(duration_sec * SAMPLE_RATE))


def silence(duration_sec: float) -> list[float]:
    return [0.0] * _seconds(duration_sec)


def add_at(buffer: list[float], start_sec: float, samples: list[float]) -> None:
    """把一段样本叠加到 buffer 的指定起始时间。"""
    offset = _seconds(start_sec)
    if offset >= len(buffer):
        return
    limit = min(len(samples), len(buffer) - offset)
    for i in range(limit):
        buffer[offset + i] += samples[i]


def stroke(
    freq: float,
    duration_sec: float,
    *,
    amplitude: float = 1.0,
    decay_sec: float | None = None,
    attack_sec: float = 0.004,
    release_sec: float = 0.02,
    partials: tuple[tuple[float, float], ...] = ((1.0, 1.0),),
    phase: float = 0.0,
) -> list[float]:
    """合成一个带包络的音（可含多个泛音）。

    decay_sec 为指数衰减时间常数；None 表示不衰减。
    """
    n = _seconds(duration_sec)
    out = [0.0] * n
    attack = max(attack_sec, 0.0)
    release = max(min(release_sec, duration_sec), 0.0)
    for i in range(n):
        t = i / SAMPLE_RATE
        env = 1.0
        if attack > 0.0 and t < attack:
            env *= t / attack
        if release > 0.0 and t > duration_sec - release:
            env *= max(0.0, (duration_sec - t) / release)
        if decay_sec is not None:
            env *= math.exp(-t / decay_sec)
        value = 0.0
        for multiple, part_amp in partials:
            value += part_amp * math.sin(2.0 * math.pi * freq * multiple * t + phase)
        out[i] = amplitude * env * value
    return out


def knock(freq: float, duration_sec: float, rng: random.Random, seed_phase: float) -> list[float]:
    """木质敲击：阻尼正弦 + 短噪声起音。"""
    n = _seconds(duration_sec)
    out = [0.0] * n
    for i in range(n):
        t = i / SAMPLE_RATE
        body = math.exp(-t / 0.055)
        click = math.exp(-t / 0.010)
        noise = rng.uniform(-1.0, 1.0) * click
        out[i] = (
            0.72 * math.sin(2.0 * math.pi * freq * t + seed_phase) * body
            + 0.30 * math.sin(2.0 * math.pi * freq * 2.03 * t) * body
            + 0.22 * noise
        )
    return out


def build_classic() -> list[float]:
    """经典上课铃：E5 / C5 交替四击，尾音自然衰减。"""
    buffer = silence(3.6)
    strikes = ((659.25, 0.00), (523.25, 0.65), (659.25, 1.30), (523.25, 1.95))
    for freq, start in strikes:
        add_at(
            buffer,
            start,
            stroke(freq, 1.45, amplitude=0.62, decay_sec=0.42, partials=BELL_PARTIALS),
        )
    return buffer


def build_electronic() -> list[float]:
    """电子提示音：三声短促方波感哔声。"""
    buffer = silence(1.5)
    beeps = ((1046.50, 0.00), (1046.50, 0.26), (1318.51, 0.52))
    for freq, start in beeps:
        add_at(
            buffer,
            start,
            stroke(
                freq,
                0.17,
                amplitude=0.55,
                attack_sec=0.003,
                release_sec=0.025,
                partials=((1.0, 1.0), (2.0, 0.18), (3.0, 0.08)),
            ),
        )
    return buffer


def build_chime() -> list[float]:
    """轻柔风铃：高音错落、长衰减。"""
    buffer = silence(4.8)
    notes = (
        (1046.50, 0.00, 0.42),
        (1318.51, 0.22, 0.36),
        (1567.98, 0.44, 0.32),
        (2093.00, 0.72, 0.26),
        (1760.00, 1.05, 0.22),
    )
    for freq, start, amp in notes:
        add_at(
            buffer,
            start,
            stroke(
                freq,
                3.4,
                amplitude=amp,
                decay_sec=1.15,
                attack_sec=0.003,
                release_sec=0.25,
                partials=CHIME_PARTIALS,
            ),
        )
    return buffer


def build_wood() -> list[float]:
    """木质敲击：两下短促木块声。"""
    buffer = silence(1.1)
    rng = random.Random(20261202)
    add_at(buffer, 0.00, knock(820.0, 0.35, rng, 0.0))
    add_at(buffer, 0.28, knock(760.0, 0.35, rng, 0.4))
    return buffer


def build_short() -> list[float]:
    """简短提示：两声轻 ping。"""
    buffer = silence(1.15)
    add_at(
        buffer,
        0.00,
        stroke(880.0, 0.22, amplitude=0.45, decay_sec=0.16, partials=((1.0, 1.0), (2.0, 0.12))),
    )
    add_at(
        buffer,
        0.18,
        stroke(1174.66, 0.32, amplitude=0.40, decay_sec=0.22, partials=((1.0, 1.0), (2.0, 0.10))),
    )
    return buffer


def apply_edge_fade(samples: list[float]) -> None:
    """文件首尾淡入淡出，避免循环接缝爆音。"""
    n = len(samples)
    fade_n = min(_seconds(FADE_IO_SEC), n // 2)
    if fade_n <= 0:
        return
    for i in range(fade_n):
        gain = i / fade_n
        samples[i] *= gain
        samples[n - 1 - i] *= gain


def normalize(samples: list[float]) -> float:
    """归一化到 -1 dBFS，返回归一化后的峰值（线性）。"""
    peak = max((abs(x) for x in samples), default=0.0)
    if peak <= 0.0:
        return 0.0
    gain = PEAK_LINEAR / peak
    for i in range(len(samples)):
        samples[i] *= gain
    return PEAK_LINEAR


def write_wav(path: Path, samples: list[float]) -> None:
    frames = bytearray()
    for value in samples:
        clamped = max(-1.0, min(1.0, value))
        frames += struct.pack("<h", int(round(clamped * 32767.0)))
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(SAMPLE_RATE)
        wav.writeframes(bytes(frames))


BUILDERS = (
    ("classic.wav", "经典上课铃", build_classic),
    ("electronic.wav", "电子提示音", build_electronic),
    ("chime.wav", "轻柔风铃", build_chime),
    ("wood.wav", "木质敲击", build_wood),
    ("short.wav", "简短提示", build_short),
)


def main() -> int:
    parser = argparse.ArgumentParser(description="生成课间铃内置 WAV 铃声")
    parser.add_argument(
        "--out",
        type=Path,
        default=DEFAULT_OUT,
        help=f"输出目录（默认 {DEFAULT_OUT}）",
    )
    args = parser.parse_args()

    print(f"输出目录：{args.out}")
    print(f"{'文件':<16}{'名称':<10}{'时长(s)':>10}{'采样率':>10}{'声道':>6}{'位深':>6}{'峰值(dBFS)':>12}")
    for file_name, display_name, builder in BUILDERS:
        samples = builder()
        apply_edge_fade(samples)
        peak = normalize(samples)
        path = args.out / file_name
        write_wav(path, samples)
        duration = len(samples) / SAMPLE_RATE
        peak_db = 20.0 * math.log10(peak) if peak > 0 else float("-inf")
        print(
            f"{file_name:<16}{display_name:<10}{duration:>10.3f}"
            f"{SAMPLE_RATE:>10}{1:>6}{16:>6}{peak_db:>12.2f}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
