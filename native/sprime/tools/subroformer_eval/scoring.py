"""SDR scoring and reporting functions from SubRoformer."""

import librosa
import museval
import numpy as np


def museval_sdr(output: np.ndarray, target: np.ndarray, sample_rate: int) -> float:
    museval_sample_rate = 44_100
    output = librosa.resample(output, orig_sr=sample_rate, target_sr=museval_sample_rate, axis=-1)
    target = librosa.resample(target, orig_sr=sample_rate, target_sr=museval_sample_rate, axis=-1)
    sdrs, _, _, _ = museval.evaluate(
        references=target.T[None, :, :],
        estimates=output.T[None, :, :],
    )
    return float(np.nanmedian(sdrs))


def format_evaluation_table(metrics: dict) -> str:
    rows = [(stem, score) for stem, score in metrics["stem_median_sdr"].items()]
    if len(rows) > 1:
        rows += [("Mean of stem medians", metrics["median_sdr"]),
                 ("Median of stem medians", metrics["median_of_stem_medians_sdr"])]
    width = max(len("Stem / summary"), *(len(label) for label, _ in rows))
    border = f"+-{'-' * width}-+--------------+"
    lines = [border, f"| {'Stem / summary':<{width}} | Median SDR   |", border]
    lines.extend(f"| {label:<{width}} | {score:>9.4f} dB |" for label, score in rows)
    return "\n".join([*lines, border])
