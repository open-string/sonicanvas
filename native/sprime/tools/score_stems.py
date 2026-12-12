# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "librosa>=0.11,<0.12",
#   "museval>=0.4.1,<0.5",
#   "numpy>=2,<3",
#   "soundfile>=0.13.1,<0.14",
# ]
# ///

"""Score the planar stereo output of srf_compare against reference stems."""

import argparse
from pathlib import Path

import numpy as np
import soundfile as sf

from subroformer_eval.scoring import format_evaluation_table, museval_sdr


STEMS = ("vocals", "bass", "drums", "other")
CHANNELS = 2
SAMPLE_RATE = 48_000
SAMPLE_TYPE = np.dtype("<f4")


def load_estimates(path: Path) -> np.ndarray:
    bytes_per_frame = len(STEMS) * CHANNELS * SAMPLE_TYPE.itemsize
    size = path.stat().st_size
    if not size or size % bytes_per_frame:
        raise ValueError(f"{path}: expected non-empty four-stem stereo float32 output")
    samples = np.fromfile(path, dtype=SAMPLE_TYPE)
    if not np.isfinite(samples).all():
        raise ValueError(f"{path}: output contains non-finite samples")
    return samples.reshape(len(STEMS), CHANNELS, -1)


def score_stems(estimates: np.ndarray, references: Path) -> dict[str, float]:
    scores = {}
    for stem, estimate in zip(STEMS, estimates, strict=True):
        path = references / f"{stem}.wav"
        audio, rate = sf.read(path, dtype="float32", always_2d=True)
        if rate != SAMPLE_RATE or audio.shape != estimate.T.shape:
            raise ValueError(
                f"{path}: expected {estimate.shape[-1]} frames of stereo audio at "
                f"{SAMPLE_RATE} Hz, got {audio.shape[0]} frames, "
                f"{audio.shape[1]} channels at {rate} Hz"
            )
        if not np.isfinite(audio).all():
            raise ValueError(f"{path}: reference contains non-finite samples")
        if not np.any(audio) or not np.any(estimate):
            raise ValueError(f"{stem}: museval SDR requires a non-silent reference and estimate")
        sdr = museval_sdr(estimate, audio.T, SAMPLE_RATE)
        if np.isnan(sdr):
            raise ValueError(f"{stem}: museval returned no valid SDR windows")
        scores[stem] = sdr
    return scores


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("estimates", type=Path, help="planar float32 output from srf_compare run")
    parser.add_argument("references", type=Path, help="directory of four aligned stereo WAV files")
    args = parser.parse_args()

    try:
        scores = score_stems(load_estimates(args.estimates), args.references)
    except (OSError, sf.LibsndfileError, ValueError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")

    values = list(scores.values())
    print(format_evaluation_table({
        "stem_median_sdr": scores,
        "median_sdr": np.mean(values),
        "median_of_stem_medians_sdr": np.median(values),
    }))


if __name__ == "__main__":
    main()
