"""Development entry points for the API and Vite."""

import argparse
import os
import shutil
import subprocess
from pathlib import Path


def create_app():
    from .logging_setup import configure_logging
    from .main import app

    configure_logging()
    return app


def main():
    import uvicorn
    from .logging_setup import configure_logging

    parser = argparse.ArgumentParser(description="Start the FastAPI development server.")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--no-reload", action="store_true", help="Disable Python file watching")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    configure_logging(write_file=False)
    uvicorn.run(
        "server.__main__:create_app", factory=True, host="127.0.0.1", port=args.port,
        reload=not args.no_reload, reload_dirs=[] if args.no_reload else [root / "server", root / "sender"],
        log_config=None, access_log=False,
    )


def web_main():
    parser = argparse.ArgumentParser(description="Start the Vite development server on port 8133.")
    parser.add_argument("--port", type=int, default=8133)
    args = parser.parse_args()

    def find_launcher(name: str) -> str | None:
        if os.name == "nt":
            return shutil.which(f"{name}.exe") or shutil.which(f"{name}.cmd")
        return shutil.which(name)

    pnpm = find_launcher("pnpm")
    if pnpm:
        command = [pnpm]
    else:
        corepack = find_launcher("corepack")
        if not corepack:
            parser.exit(1, "Install pnpm or Corepack and add it to PATH.\n")
        command = [corepack, "pnpm"]
    web = Path(__file__).resolve().parent.parent / "web"
    try:
        if not (web / "node_modules" / ".pnpm").is_dir():
            subprocess.run([*command, "install", "--frozen-lockfile"], cwd=web, check=True)
        return subprocess.run(
            [*command, "run", "dev", "--strictPort", "--port", str(args.port)], cwd=web,
        ).returncode
    except subprocess.CalledProcessError as exc:
        return exc.returncode
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    main()
