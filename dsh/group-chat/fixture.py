"""Run the workbench's synthetic history fixture for DSH verification."""

import argparse
import sys
import tempfile
from pathlib import Path

import uvicorn


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8149)
    parser.add_argument("--temp-root", type=Path)
    options = parser.parse_args()

    repository = Path(__file__).resolve().parents[2]
    sys.path.insert(0, str(repository))
    if options.temp_root:
        options.temp_root.mkdir(parents=True, exist_ok=True)
        tempfile.tempdir = str(options.temp_root.resolve())

    from tests.workspace_53_fixture import create_app

    uvicorn.run(create_app(serve_frontend=False), host="127.0.0.1", port=options.port)


if __name__ == "__main__":
    main()
