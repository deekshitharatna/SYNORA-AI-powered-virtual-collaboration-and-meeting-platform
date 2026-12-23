"""Idempotent, stdlib-only bootstrapper for SYNORA's Phase 4.1 Python AI venv.

Creates `ai-service/.venv` without requiring system `python3-venv` / `ensurepip`,
verifies the official pip wheel's SHA-256 digest before installing pip when absent,
installs core binary wheels from `requirements.txt`, and optionally installs
MediaPipe BlazeFace headlessly without overwriting `opencv-python-headless`.
"""

from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.request
import venv

SERVICE_DIR = Path(__file__).resolve().parent
VENV_DIR = SERVICE_DIR / ".venv"
REQUIREMENTS_FILE = SERVICE_DIR / "requirements.txt"

PIP_WHEEL_FILENAME = "pip-26.3.1-py3-none-any.whl"
PIP_WHEEL_URL = (
    "https://files.pythonhosted.org/packages/"
    "81/58/267b69da183283de67d6f1567dca30b7725f556a5a96451a096e426097e4/"
    f"{PIP_WHEEL_FILENAME}"
)
PIP_WHEEL_SHA256 = "5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb"

CORE_IMPORT_CHECK = (
    "import fastapi, uvicorn, pydantic, numpy, cv2, onnxruntime, tokenizers, faster_whisper"
)
MEDIAPIPE_IMPORT_CHECK = "import mediapipe as mp; assert hasattr(mp, 'solutions')"
MODELS_DIR = SERVICE_DIR / ".models"


def _venv_python() -> Path:
    if os.name == "nt":
        return VENV_DIR / "Scripts" / "python.exe"
    return VENV_DIR / "bin" / "python"


def _can_import(python_bin: Path, snippet: str) -> bool:
    if not python_bin.is_file():
        return False
    proc = subprocess.run(
        [str(python_bin), "-c", snippet],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return proc.returncode == 0


def _ensure_venv() -> Path:
    python_bin = _venv_python()
    if python_bin.is_file():
        return python_bin

    print("[ai-bootstrap] Creating virtual environment at ai-service/.venv ...", flush=True)
    builder = venv.EnvBuilder(with_pip=False, symlinks=(os.name != "nt"))
    builder.create(str(VENV_DIR))
    if not python_bin.is_file():
        raise RuntimeError("Virtual environment creation did not produce a Python executable.")
    return python_bin


def _ensure_pip(python_bin: Path) -> None:
    if _can_import(python_bin, "import pip"):
        return

    print(f"[ai-bootstrap] Downloading verified {PIP_WHEEL_FILENAME} ...", flush=True)
    with tempfile.TemporaryDirectory(prefix="synora-pip-") as tmp_dir:
        wheel_path = Path(tmp_dir) / PIP_WHEEL_FILENAME
        req = urllib.request.Request(PIP_WHEEL_URL, headers={"User-Agent": "SYNORA-Bootstrap/0.4.1"})
        with urllib.request.urlopen(req, timeout=45) as resp:
            data = resp.read()
        digest = hashlib.sha256(data).hexdigest()
        if digest != PIP_WHEEL_SHA256:
            raise RuntimeError(
                f"SHA-256 mismatch for {PIP_WHEEL_FILENAME}: expected {PIP_WHEEL_SHA256}, got {digest}."
            )
        wheel_path.write_bytes(data)

        env = os.environ.copy()
        env["PYTHONPATH"] = str(wheel_path)
        env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
        subprocess.run(
            [
                str(python_bin),
                "-m",
                "pip",
                "install",
                "--no-input",
                "--no-cache-dir",
                "--no-index",
                "--find-links",
                tmp_dir,
                str(wheel_path),
            ],
            env=env,
            check=True,
        )


def _install_core(python_bin: Path) -> None:
    print("[ai-bootstrap] Installing core Phase 4.1 dependencies ...", flush=True)
    env = os.environ.copy()
    env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
    subprocess.run(
        [
            str(python_bin),
            "-m",
            "pip",
            "install",
            "--no-input",
            "--no-cache-dir",
            "--only-binary=:all:",
            "-r",
            str(REQUIREMENTS_FILE),
        ],
        env=env,
        check=True,
    )


def _install_mediapipe_headless(python_bin: Path) -> None:
    if _can_import(python_bin, MEDIAPIPE_IMPORT_CHECK):
        return

    print("[ai-bootstrap] Installing optional MediaPipe BlazeFace (headless-safe) ...", flush=True)
    env = os.environ.copy()
    env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
    try:
        # Install MediaPipe's lightweight headless runtime deps BEFORE mediapipe (--no-deps).
        # Installing packages after mediapipe triggers pip's resolver warning about
        # intentionally skipped desktop/unused deps (opencv-contrib-python, jax, jaxlib,
        # sentencepiece, sounddevice).
        subprocess.run(
            [
                str(python_bin),
                "-m",
                "pip",
                "install",
                "--no-input",
                "--no-cache-dir",
                "--only-binary=:all:",
                "absl-py",
                "attrs>=19.1.0",
                "flatbuffers>=2.0",
                "protobuf>=4.25.3,<5",
                "matplotlib<3.10",
                "numpy>=1.26.0,<2.0.0",
            ],
            env=env,
            check=True,
        )
        subprocess.run(
            [
                str(python_bin),
                "-m",
                "pip",
                "install",
                "--no-input",
                "--no-cache-dir",
                "--only-binary=:all:",
                "--no-deps",
                "mediapipe==0.10.21",
            ],
            env=env,
            check=True,
        )
        if _can_import(python_bin, MEDIAPIPE_IMPORT_CHECK) and _can_import(python_bin, CORE_IMPORT_CHECK):
            print("[ai-bootstrap] MediaPipe BlazeFace ready (headless OpenCV preserved).", flush=True)
        else:
            print(
                "[ai-bootstrap] MediaPipe import check failed; OpenCV Haar cascade will be used.",
                flush=True,
            )
    except subprocess.CalledProcessError as exc:
        print(
            f"[ai-bootstrap] Optional MediaPipe install skipped (exit {exc.returncode}); "
            "OpenCV Haar cascade remains available.",
            flush=True,
        )


def _ensure_moderation_models(python_bin: Path) -> None:
    """Download lightweight local INT8 toxicity & Whisper-tiny models if missing."""
    tox_onnx = MODELS_DIR / "toxic-bert-int8" / "onnx" / "model_int8.onnx"
    asr_bin = MODELS_DIR / "faster-whisper-tiny" / "model.bin"
    if tox_onnx.is_file() and asr_bin.is_file():
        return

    print("[ai-bootstrap] Downloading local Phase 4.4 INT8 moderation models ...", flush=True)
    script = (
        "from pathlib import Path; "
        "from huggingface_hub import hf_hub_download, snapshot_download; "
        f"m = Path({str(MODELS_DIR)!r}); "
        "t = m / 'toxic-bert-int8'; t.mkdir(parents=True, exist_ok=True); "
        "[hf_hub_download('Xenova/toxic-bert', f, local_dir=str(t)) for f in ('config.json','tokenizer.json','onnx/model_int8.onnx')]; "
        "a = m / 'faster-whisper-tiny'; a.mkdir(parents=True, exist_ok=True); "
        "snapshot_download('Systran/faster-whisper-tiny', local_dir=str(a), allow_patterns=['config.json','model.bin','tokenizer.json','vocabulary.txt'])"
    )
    try:
        subprocess.run([str(python_bin), "-c", script], check=True)
        print("[ai-bootstrap] Local Phase 4.4 models ready.", flush=True)
    except subprocess.CalledProcessError as exc:
        print(
            f"[ai-bootstrap] Warning: model download failed (exit {exc.returncode}); "
            "toxicity endpoints will report unavailable until downloaded.",
            flush=True,
        )


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare ai-service/.venv for SYNORA Phase 4.4.")
    parser.add_argument("--force", action="store_true", help="Re-run pip install even if imports work.")
    parser.add_argument("--skip-mediapipe", action="store_true", help="Skip optional MediaPipe install.")
    parser.add_argument("--skip-models", action="store_true", help="Skip downloading Phase 4.4 model weights.")
    args = parser.parse_args()

    python_bin = _ensure_venv()
    core_ready = _can_import(python_bin, CORE_IMPORT_CHECK)
    if args.force or not core_ready:
        _ensure_pip(python_bin)
        _install_core(python_bin)
        if not _can_import(python_bin, CORE_IMPORT_CHECK):
            print("[ai-bootstrap] Core AI dependencies failed to import after install.", file=sys.stderr)
            return 1

    if not args.skip_mediapipe:
        if args.force or not _can_import(python_bin, MEDIAPIPE_IMPORT_CHECK):
            _ensure_pip(python_bin)
            _install_mediapipe_headless(python_bin)

    if not args.skip_models:
        _ensure_moderation_models(python_bin)

    print("[ai-bootstrap] Python AI environment is ready.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
