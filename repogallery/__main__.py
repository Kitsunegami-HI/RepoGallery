"""CLI: `python -m repogallery serve | ingest | add | remove | user`."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import sys

from .config import Settings


def main(argv: list[str] | None = None) -> None:
    for stream in (sys.stdout, sys.stderr):
        with contextlib.suppress(Exception):
            stream.reconfigure(encoding="utf-8")  # Japanese logs on Windows consoles
    parser = argparse.ArgumentParser(prog="repogallery")
    parser.add_argument("--config", help="path to gallery.yaml (default: repo root or $REPOGALLERY_CONFIG)")
    sub = parser.add_subparsers(dest="cmd")
    serve = sub.add_parser("serve", help="run the gallery server (default)")
    serve.add_argument("--host")
    serve.add_argument("--port", type=int)
    serve.add_argument("--open", action="store_true", help="open the stage and the presenter console once the server is up")
    ing = sub.add_parser("ingest", help="turn the repositories in gallery.yaml into exhibit cards")
    ing.add_argument("ids", nargs="*", help="only these exhibit ids")
    ing.add_argument("-f", "--force", action="store_true", help="regenerate even if the repo is unchanged")
    ing.add_argument("--no-code", action="store_true", help="skip caching the source for the guide's code reading")
    ing.add_argument("--code-only", action="store_true",
                     help="only download the source caches (data/code/) and keep the cards as they are, e.g. on Colab")
    add = sub.add_parser("add", help="add a repository (kept in data/added.json, like the live add on stage)")
    add.add_argument("repo", help="owner/name or a github.com URL")
    rem = sub.add_parser("remove", help="remove exhibits that were added (never touches gallery.yaml)")
    rem.add_argument("ids", nargs="*", help="exhibit ids (default: all added exhibits)")
    usr = sub.add_parser("user", help="login accounts (username + password, stored hashed in data/users.json)")
    usr.add_argument("action", choices=["add", "passwd", "remove", "list", "ensure", "purge"],
                     help="purge = remove every account visitors made themselves (auth.signup)")
    usr.add_argument("name", nargs="?", help="username (add / passwd / remove)")
    usr.add_argument("--display", help="name the guide calls this person (add)")
    usr.add_argument("--guest", action="store_true",
                     help="(kept for old scripts) roles come from gallery.yaml: auth.admins, or the first account")
    usr.add_argument("--generate", action="store_true", help="random password (secrets.token_urlsafe(24)), shown once")
    usr.add_argument("--password-stdin", action="store_true", help="read the password from stdin (scripts)")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    settings = Settings(args.config)

    if args.cmd == "ingest":
        from .ingest import ingest, refresh_sources

        if args.code_only:
            if args.no_code:
                parser.error("--code-only and --no-code exclude each other")
            sys.exit(1 if asyncio.run(refresh_sources(settings, args.ids or None, args.force)) else 0)
        asyncio.run(ingest(settings, args.ids or None, args.force, code=not args.no_code))
        return
    if args.cmd == "add":
        from .ingest import add as add_repo

        asyncio.run(add_repo(settings, args.repo))
        return
    if args.cmd == "user":
        from .auth import cli

        if args.action in ("add", "passwd", "remove") and not args.name:
            parser.error(f"user {args.action} needs a username")
        cli(settings, args)
        return
    if args.cmd == "remove":
        from .ingest import forget_added

        ids = args.ids or [e["id"] for e in settings.added_exhibits]
        for ex_id in ids:
            print(f"{ex_id}: {'removed' if forget_added(settings, ex_id) else 'not an added exhibit'}")
        if not ids:
            print("no added exhibits")
        return

    import uvicorn

    from .app import create_app

    host = getattr(args, "host", None) or settings.server.get("host", "127.0.0.1")
    port = getattr(args, "port", None) or int(settings.server.get("port", 8770))
    base = f"http://{'127.0.0.1' if host in ('0.0.0.0', '::') else host}:{port}"
    pages = [f"{base}/?mode=presentation", f"{base}/presenter.html"] if getattr(args, "open", False) else []
    uvicorn.run(create_app(settings, open_pages=pages), host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
