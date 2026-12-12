"""Validate a packaged SCNet model against samples from 8e350b3 / Apple Accelerate."""
import argparse
import json
import shutil
import math
import random
import re
import subprocess
import tempfile
from array import array
from pathlib import Path

FIXTURES = Path(__file__).with_name("fixtures")


def mixture(rate, seconds, path):
    rng = random.Random(792)
    left, right = array("f"), array("f")
    for i in range(2 * rate):
        t = i / rate
        beat = t % 0.5
        decay = math.exp(-14 * beat)
        hat = 0.08 * math.exp(-65 * (t % 0.25)) * rng.uniform(-1, 1)
        bass = 0.18 * math.sin(math.tau * 55 * t) * (1 - .3 * decay)
        kick = .25 * math.sin(math.tau * 62 * beat + 1.3 * (1 - math.exp(-50 * beat))) * decay
        left.append(bass + kick + .12 * math.sin(math.tau * (220 if t < 1 else 330) * t) + hat)
        right.append(.82 * bass + kick + .1 * math.sin(math.tau * 275 * t) + .7 * hat)
    with path.open("wb") as f:
        for channel in (left, right):
            for _ in range(seconds // 2):
                channel.tofile(f)


def reference_offsets(rate):
    return sorted(random.Random(1985).sample(range(rate // 8, 5 * rate), 128))


def prepare_test_kit(directory):
    directory.mkdir(parents=True, exist_ok=True)
    offsets = {}
    for rate in (44100, 48000):
        mixture(rate, 2, directory / f"input-{rate}.f32")
        shutil.copy(FIXTURES / f"scnet-{rate}.f32", directory)
        offsets[str(rate)] = reference_offsets(rate)
    (directory / "offsets.json").write_text(json.dumps(offsets), encoding="ascii")


def samples(path, rate):
    # Sample all eight planes across startup and multiple burst boundaries.
    offsets = reference_offsets(rate)
    frames, extra = divmod(path.stat().st_size, 8 * 4)
    if extra or frames < 5 * rate:
        raise ValueError(f"Invalid planar output length {path.stat().st_size}")
    values = array("f")
    with path.open("rb") as f:
        for ch in range(8):
            for offset in offsets:
                f.seek((ch * frames + offset) * 4)
                values.fromfile(f, 4)
    return values


def check(executable, weights, directory, rate, seconds, allow_slow=False, rtf=1.0):
    model = rate == 44100
    src, dst = directory / "input.f32", directory / "out.f32"
    mixture(rate, seconds, src)
    command = [str(executable), str(weights), str(src), str(dst)]
    run = subprocess.run(command + (["--model"] if model else []), capture_output=True, text=True)
    print(run.stderr, flush=True)
    if not model and allow_slow and run.returncode and re.search(r"starved [1-9][0-9]*", run.stderr):
        print("The hosted runner missed real-time deadlines. Rechecking the 48 kHz waveform at a slower clock.", flush=True)
        run = subprocess.run(command + [f"--pace={max(3.5, rtf * 2):.3f}"], capture_output=True, text=True)
        print(run.stderr, flush=True)
    run.check_returncode()
    if model:
        match = re.search(r"RTF ([0-9.]+)", run.stderr)
        if not match:
            raise ValueError("SCNet CPU throughput is missing from the report")
        rtf = float(match[1])
        if rtf >= 1 and not allow_slow:
            raise ValueError("SCNet CPU throughput is below real time")
        if rtf >= 1:
            print("SCNet CPU throughput is below real time on this runner.", flush=True)
    frames, extra = divmod(dst.stat().st_size, 8 * 4)
    # A flushed model stream can round up to the next 32-hop emission.
    if extra or not seconds * rate <= frames <= seconds * rate + (32767 if model else 0):
        raise ValueError(f"Incomplete output at {rate} Hz: {frames} frames, {extra} trailing bytes")
    with dst.open("rb") as f:
        while data := f.read(1024 * 1024):
            block = array("f")
            block.frombytes(data)
            if not all(map(math.isfinite, block)):
                raise ValueError(f"Non-finite sample at {rate} Hz")
    actual = samples(dst, rate)
    expected = array("f")
    expected.frombytes((FIXTURES / f"scnet-{rate}.f32").read_bytes())
    if len(expected) != len(actual):
        raise ValueError("Invalid SCNet reference")
    width = len(actual) // 8
    errors = []
    for ch in range(8):
        sl = slice(ch * width, (ch + 1) * width)
        ref = expected[sl]
        err = sum((a - b) ** 2 for a, b in zip(actual[sl], ref))
        errors.append(math.sqrt(err / sum(b * b for b in ref)))
    print(f"{rate} Hz per-plane relative RMS error: " + ", ".join(f"{e:.6g}" for e in errors), flush=True)
    if not all(e < 0.002 for e in errors):
        raise ValueError("Stem output differs from the Apple reference")
    return rtf


def check_silence(executable, weights, directory):
    rate = 44100
    src, dst = directory / "silence-input.f32", directory / "silence-output.f32"
    mixture(rate, 2, src)
    stereo = array("f")
    stereo.frombytes(src.read_bytes())
    left, right = stereo[:2 * rate], stereo[2 * rate:]
    gap = array("f", [0.0]) * (4 * rate)
    tail = array("f", [0.0]) * (2 * rate)
    opposite = array("f", (-sample for sample in left))
    with src.open("wb") as f:
        for start, resume in ((left, left), (right, opposite)):
            for segment in (start, gap, resume, tail):
                segment.tofile(f)

    subprocess.run([str(executable), str(weights), str(src), str(dst), "--model"], check=True)
    frames, extra = divmod(dst.stat().st_size, 8 * 4)
    if extra or not 10 * rate <= frames <= 10 * rate + 32767:
        raise ValueError(f"Silence bypass changed the output length: {frames} frames")

    with dst.open("rb") as f:
        for ch in range(8):
            plane = array("f")
            plane.fromfile(f, frames)
            if not all(map(math.isfinite, plane)):
                raise ValueError(f"Non-finite sample on plane {ch}")
            # These windows are clear of the model context on either edge of the gap.
            if any(plane[4 * rate:5 * rate]):
                raise ValueError(f"Silent context produced audio on plane {ch}")
            if max(map(abs, plane[6 * rate:7 * rate])) < 1e-5:
                raise ValueError(f"Out-of-phase stereo did not resume on plane {ch}")
    print("SCNet silence bypass: four stereo stems, silent gap and anti-phase recovery verified", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare-test-kit", type=Path)
    parser.add_argument("--allow-slow-runner", action="store_true", help="Check numerical output even if the host misses real-time deadlines")
    parser.add_argument("executable", type=Path, nargs="?")
    parser.add_argument("weights", type=Path, nargs="?")
    args = parser.parse_args()
    if args.prepare_test_kit:
        prepare_test_kit(args.prepare_test_kit)
        parser.exit()
    if not args.executable or not args.weights:
        parser.error("supply a benchmark executable and model")
    with tempfile.TemporaryDirectory() as temp:
        executable, weights, directory = args.executable.resolve(), args.weights.resolve(), Path(temp)
        rtf = check(executable, weights, directory, 44100, 60, args.allow_slow_runner)
        check(executable, weights, directory, 48000, 12, args.allow_slow_runner, rtf)
        check_silence(executable, weights, directory)
