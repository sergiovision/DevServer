"""Reject requests a web page on another site makes to the worker.

The worker trusts everything that reaches ``/internal``, on the premise that
only local processes can. A browser on the same machine breaks that premise:
any page it opens can send a POST to ``127.0.0.1:8000``. Browsers label such
requests (``Origin``, ``Sec-Fetch-Site``); the legitimate callers — the web
tier, agents, the MCP server, ``curl`` — send neither header.

Reads are left alone: without CORS headers a page cannot see the answer.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

logger = logging.getLogger(__name__)

_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def is_foreign_page(headers: Mapping[str, str]) -> bool:
    """True when a browser says the request comes from another site's page."""
    if headers.get("sec-fetch-site", "none") not in ("none", "same-origin"):
        return True
    origin = headers.get("origin")
    # An opaque origin ("null": sandboxed frame, file://) has no host at all.
    return origin is not None and urlsplit(origin).netloc != headers.get("host", "")


class BrowserGuard:
    """ASGI middleware answering 403 to state-changing requests of other sites."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] == "http"
            and scope["method"] not in _SAFE_METHODS
            and is_foreign_page(headers := Headers(scope=scope))
        ):
            logger.warning(
                "blocked cross-site %s %s (origin=%r)",
                scope["method"],
                scope["path"],
                headers.get("origin"),
            )
            await JSONResponse({"detail": "cross-site request blocked"}, 403)(scope, receive, send)
            return
        await self.app(scope, receive, send)
