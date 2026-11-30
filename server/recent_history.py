"""Initialize local reading and verify recent messages with their cached images."""
import argparse
import json
import sys
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from .ciphertalk import SourceError
from .reader import initialize_local_keys, local_history_router, recent_preview


def preview_app():
    dist = Path(__file__).resolve().parents[1] / "web" / "dist"
    if not (dist / "index.html").is_file() or not (dist / "assets").is_dir():
        raise SourceError("请先在 web 目录运行 pnpm install --frozen-lockfile 和 pnpm run build，再启动 --web")
    app = FastAPI(title="微信聊天读取验证", docs_url=None, redoc_url=None, openapi_url=None)
    app.include_router(local_history_router, prefix="/api/reader")

    @app.get("/")
    def home():
        return RedirectResponse("/history-check")

    @app.get("/history-check")
    def setup():
        return FileResponse(dist / "index.html", headers={"Cache-Control": "no-store"})

    @app.get("/favicon.svg")
    def favicon():
        return FileResponse(dist / "favicon.svg", media_type="image/svg+xml")

    app.mount("/assets", StaticFiles(directory=dist / "assets"))
    return app


def main():
    parser = argparse.ArgumentParser(description="自动初始化本地读取，验证最近的聊天消息与图片")
    parser.add_argument("--limit", type=int, default=5, metavar="N", help="读取最新 1–50 条，默认 5 条")
    parser.add_argument("--image-dir", type=Path, help="将可读取的图片另外保存到此目录")
    parser.add_argument("--web", action="store_true", help="启动独立的本地账号选择与预览页")
    parser.add_argument("--port", type=int, default=8134, help="独立 Web 页端口，默认 8134")
    args = parser.parse_args()
    if not 1 <= args.limit <= 50:
        parser.error("--limit 必须在 1–50 之间")
    try:
        if args.web:
            import uvicorn

            if not 1 <= args.port <= 65535:
                parser.error("--port 必须在 1–65535 之间")
            app = preview_app()
            print(f"在浏览器中打开 http://127.0.0.1:{args.port}/history-check", flush=True)
            uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False)
            return
        initialization = initialize_local_keys()
        if initialization.get("note"):
            print(initialization["note"], file=sys.stderr)
        result = recent_preview(args.limit, args.image_dir)
    except SourceError as exc:
        parser.exit(1, f"{exc}\n")
    except HTTPException as exc:
        parser.exit(1, f"{exc.detail}\n")
    except OSError:
        parser.exit(1, "无法访问本地文件，请检查目录和权限。\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
