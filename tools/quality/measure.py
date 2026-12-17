"""Calidad objetiva aproximada de MP3 frente a su original, sin escucha (ver README.md).

Uso:
    python3 tools/quality/measure.py --refs corpus salida/*.mp3
    python3 tools/quality/measure.py --refs corpus --compare antes,nuevo salida/*.mp3

Cada MP3 se llama <etiqueta>-<kbps>-<nombre>.mp3 (como los escribe encode-corpus.mjs) y su
original es <refs>/<nombre>.wav. Requiere numpy y ffmpeg.

El modelo es un Johnston simplificado, independiente del modelo psicoacústico del
codificador: por trama de 2048 muestras (salto 1024, ventana de Hann) y por canal, el ruido de
codificación de cada banda de medio Bark se compara con un umbral de enmascaramiento: la
energía de la señal dispersada en Bark (función de Schroeder), rebajada según la tonalidad de
la trama (planitud espectral) y nunca por debajo del umbral absoluto de audición, calibrado
con un seno a fondo de escala = 96 dB SPL. Todo se analiza a 44.1 kHz.

Métricas (menos es mejor en las tres):
    nmr   NMR total: media lineal del cociente ruido/umbral en tramas, canales y bandas, en dB.
    rdf   Tramas perturbadas: % de tramas (por canal) con alguna banda 1.5 dB sobre el umbral.
    peor  NMR medio, en dB, de la peor banda de cada trama con señal (> −60 dBFS).

Con --compare A,B, además resume por bitrate la diferencia B − A: media de ΔNMR, el elemento
que más empeora y el que más mejora, y la media de ΔRDF.
"""
from __future__ import annotations

import argparse
import json
import subprocess
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

import numpy as np

FRAME = 2048
HOP = 1024
RATE = 44100
# Tramas con alguna banda por encima de este cociente ruido/umbral (1.5 dB) cuentan como perturbadas.
DISTURBED_RATIO = 10 ** 0.15
# Energía mínima, relativa al fondo de escala, de una trama con señal (−60 dB).
LOUD_FRACTION = 1e-6


@dataclass(frozen=True)
class Result:
    label: str
    kbps: int
    name: str
    lag: int
    nmr: float
    rdf: float
    peor: float


def read_audio(path: Path) -> np.ndarray:
    """Decodifica con ffmpeg a float32 estéreo a 44.1 kHz; devuelve (muestras, 2) en float64."""
    raw = subprocess.run(
        ['ffmpeg', '-v', 'error', '-i', str(path), '-f', 'f32le', '-ac', '2', '-ar', str(RATE), '-'],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2).astype(np.float64)


def bark(frequency: np.ndarray) -> np.ndarray:
    """Escala Bark de Zwicker."""
    return 13 * np.arctan(0.00076 * frequency) + 3.5 * np.arctan((frequency / 7500.0) ** 2)


class MaskingModel:
    """Bandas de medio Bark, dispersión de Schroeder y umbral absoluto, calculados una vez."""

    def __init__(self) -> None:
        freqs = np.fft.rfftfreq(FRAME, 1 / RATE)
        z = bark(freqs)
        edges = np.arange(0, z[-1] + 0.5, 0.5)
        band_of = np.clip(np.searchsorted(edges, z, side='right') - 1, 0, len(edges) - 2)
        bands = int(band_of.max()) + 1
        self.centers = np.array([z[band_of == b].mean() if np.any(band_of == b) else edges[b] for b in range(bands)])
        dz = self.centers[:, None] - self.centers[None, :] + 0.474
        self.spread = 10 ** ((15.81 + 7.5 * dz - 17.5 * np.sqrt(1 + dz * dz)) / 10)
        self.window = np.hanning(FRAME)
        sine = np.sin(2 * np.pi * 1000 * np.arange(FRAME) / RATE)
        self.full_scale = float(np.sum(np.abs(np.fft.rfft(sine * self.window)) ** 2))
        khz = np.maximum(freqs, 20) / 1000
        ath_db = 3.64 * khz ** -0.8 - 6.5 * np.exp(-0.6 * (khz - 3.3) ** 2) + 1e-3 * khz ** 4
        ath_line = self.full_scale * 10 ** ((np.minimum(ath_db, 100) - 96) / 10)
        self.ath = np.bincount(band_of, weights=ath_line, minlength=bands)
        # Pertenencia línea → banda, para sumar energías por banda con un producto de matrices.
        self.member = np.zeros((len(freqs), bands))
        self.member[np.arange(len(freqs)), band_of] = 1.0

    def ratios(self, reference: np.ndarray, decoded: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Cocientes ruido/umbral (canal, trama, banda) y qué tramas tienen señal (canal, trama)."""
        frames = (len(reference) - FRAME) // HOP
        index = np.arange(FRAME)[None, :] + HOP * np.arange(frames)[:, None]
        ratios = []
        loud = []
        for channel in range(2):
            signal = reference[:, channel][index] * self.window
            error = (reference[:, channel] - decoded[:, channel])[index] * self.window
            signal_power = np.abs(np.fft.rfft(signal, axis=1)) ** 2
            error_power = np.abs(np.fft.rfft(error, axis=1)) ** 2
            signal_bands = signal_power @ self.member
            error_bands = error_power @ self.member
            geometric = np.exp(np.mean(np.log(signal_power + 1e-20), axis=1))
            flatness_db = 10 * np.log10(geometric / (np.mean(signal_power, axis=1) + 1e-20) + 1e-20)
            tonality = np.clip(flatness_db / -60.0, 0, 1)[:, None]
            offset_db = tonality * (14.5 + self.centers[None, :]) + (1 - tonality) * 5.5
            mask = (signal_bands @ self.spread.T) * 10 ** (-offset_db / 10)
            threshold = np.maximum(mask, self.ath[None, :])
            ratios.append(error_bands / threshold)
            loud.append(np.sum(signal_power, axis=1) > self.full_scale * LOUD_FRACTION)
        return np.stack(ratios), np.stack(loud)


def align(reference: np.ndarray, decoded: np.ndarray) -> tuple[np.ndarray, int]:
    """Retardo del decodificado por correlación (hasta 3000 muestras) y señal alineada."""
    probe = reference[: RATE * 4, 0] + reference[: RATE * 4, 1]
    length = min(len(probe), 60000)
    best, lag = -np.inf, 0
    for candidate in range(3000):
        segment = decoded[candidate : candidate + length, 0] + decoded[candidate : candidate + length, 1]
        if len(segment) < length:
            break
        score = float(np.dot(probe[:length], segment))
        if score > best:
            best, lag = score, candidate
    aligned = decoded[lag : lag + len(reference)]
    if len(aligned) < len(reference):
        aligned = np.vstack([aligned, np.zeros((len(reference) - len(aligned), 2))])
    return aligned, lag


def measure(model: MaskingModel, refs: Path, files: list[Path]) -> list[Result]:
    """Mide cada MP3 frente a su original."""
    originals: dict[str, np.ndarray] = {}
    results = []
    for path in files:
        label, kbps, name = path.stem.split('-', 2)
        if name not in originals:
            originals[name] = read_audio(refs / f'{name}.wav')
        reference = originals[name]
        decoded, lag = align(reference, read_audio(path))
        ratios, loud = model.ratios(reference, decoded)
        worst = ratios.max(axis=2)
        peor = float(np.mean(10 * np.log10(worst[loud] + 1e-12))) if loud.any() else 0.0
        result = Result(
            label=label,
            kbps=int(kbps),
            name=name,
            lag=lag,
            nmr=round(float(10 * np.log10(np.mean(ratios))), 3),
            rdf=round(float(100 * np.mean(worst > DISTURBED_RATIO)), 2),
            peor=round(peor, 3),
        )
        print(json.dumps(result.__dict__, ensure_ascii=False), flush=True)
        results.append(result)
    return results


def compare(results: list[Result], before: str, after: str) -> None:
    """Resume por bitrate la diferencia entre dos etiquetas (después − antes)."""
    table: dict[tuple[str, int, str], Result] = {(r.label, r.kbps, r.name): r for r in results}
    by_rate: dict[int, list[tuple[str, float, float]]] = defaultdict(list)
    for (label, kbps, name), first in table.items():
        second = table.get((after, kbps, name))
        if label != before or second is None:
            continue
        by_rate[kbps].append((name, second.nmr - first.nmr, second.rdf - first.rdf))
    print(f'\n{after} − {before}: media de ΔNMR, el que más empeora, el que más mejora y ΔRDF medio')
    for kbps in sorted(by_rate):
        rows = by_rate[kbps]
        mean = sum(d for _, d, _ in rows) / len(rows)
        worst = max(rows, key=lambda row: row[1])
        best = min(rows, key=lambda row: row[1])
        rdf = sum(r for _, _, r in rows) / len(rows)
        print(f'  {kbps:4d} kbps ({len(rows)} elementos): {mean:+.3f} dB · peor {worst[0]} {worst[1]:+.3f} · mejor {best[0]} {best[1]:+.3f} · ΔRDF {rdf:+.2f}')


def main() -> None:
    parser = argparse.ArgumentParser(description='NMR aproximado de MP3 frente a sus originales.')
    parser.add_argument('--refs', type=Path, required=True, help='Carpeta con los WAV originales.')
    parser.add_argument('--compare', help='Dos etiquetas separadas por coma: antes,después.')
    parser.add_argument('files', nargs='+', type=Path, help='MP3 llamados <etiqueta>-<kbps>-<nombre>.mp3.')
    args = parser.parse_args()
    results = measure(MaskingModel(), args.refs, args.files)
    if args.compare:
        before, after = args.compare.split(',')
        compare(results, before, after)


if __name__ == '__main__':
    main()
