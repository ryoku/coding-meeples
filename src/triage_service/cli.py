"""`triage-service serve | migrate | register-webhook`."""

from __future__ import annotations

import argparse
import os
import sys

from fastapi import FastAPI

from triage.config import ConfigError
from triage_service.app import create_app
from triage_service.auth import load_api_tokens
from triage_service.config_source import ConfigSource
from triage_service.settings import Settings
from triage_service.store.postgres import PostgresStore
from triage_service.wrike.adapter import WrikeAdapter
from triage_service.wrike.client import WrikeClient, WrikeError


def build_app(settings: Settings) -> FastAPI:
    """Compone il servizio. Non applica le migrazioni (`triage-service migrate`)."""
    config = ConfigSource(settings.config_dir)
    tracker = WrikeAdapter(
        WrikeClient(settings.wrike_token, settings.wrike_api_base),
        lambda: config.current().tracker,
        settings.wrike_webhook_secret,
    )
    return create_app(config=config, store=PostgresStore(settings.database_url), tracker=tracker,
                      api_tokens=load_api_tokens(settings.api_tokens_file))


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="triage-service")
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("serve", help="avvia il servizio HTTP")
    s.add_argument("--host", default="0.0.0.0")
    s.add_argument("--port", type=int, default=8080)
    sub.add_parser("migrate", help="applica le migrazioni del database")
    w = sub.add_parser("register-webhook", help="registra il webhook Wrike su una cartella")
    w.add_argument("--folder-id", required=True)
    w.add_argument("--url", required=True)
    return p


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        settings = Settings.from_env(os.environ)
        if args.command == "serve":
            import uvicorn

            uvicorn.run(build_app(settings), host=args.host, port=args.port)
        elif args.command == "migrate":
            PostgresStore(settings.database_url).apply_migrations()
        elif args.command == "register-webhook":
            client = WrikeClient(settings.wrike_token, settings.wrike_api_base)
            print(client.create_webhook(args.folder_id, args.url, settings.wrike_webhook_secret))
    except ConfigError as e:
        print(f"triage-service: {e}", file=sys.stderr)
        return 2
    except WrikeError as e:
        print(f"triage-service: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
