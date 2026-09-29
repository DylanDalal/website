#!/usr/bin/env python3
"""One-command entry point; dependencies live only in this folder's .venv."""
import os
from pathlib import Path
import subprocess
import sys
import venv

ROOT = Path(__file__).resolve().parent


def main():
    if sys.version_info < (3, 11):
        sys.exit("Font Creator requires Python 3.11 or newer.")
    environment = ROOT / ".venv"
    python = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    requirements = ROOT / "requirements.txt"
    marker = environment / ".installed-requirements"
    try:
        if not python.exists():
            print("Setting up Font Creator's private Python environment…", flush=True)
            venv.EnvBuilder(with_pip=True).create(environment)
        if not marker.exists() or marker.read_bytes() != requirements.read_bytes():
            print("Installing Font Creator dependencies (internet required for setup)…", flush=True)
            subprocess.run([str(python), "-m", "pip", "install", "-r", str(requirements)], check=True)
            marker.write_bytes(requirements.read_bytes())
        return subprocess.call([str(python), str(ROOT / "converter.py"), *sys.argv[1:]])
    except (OSError, subprocess.CalledProcessError) as exc:
        print(f"Setup failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
