"""Minimal in-process ASGI client for app-level tests.

httpx (needed by Starlette's TestClient) is not a project dependency, and
the hardening work adds none, so requests are driven straight through the
ASGI interface: the real app, its middleware stack, routing, dependencies
and exception handlers, with no network and no server.
"""
import asyncio
import json as _json
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple


@dataclass
class Response:
    status: int
    headers: Dict[str, str]
    body: bytes = b""
    raw_headers: List[Tuple[str, str]] = field(default_factory=list)

    def json(self):
        return _json.loads(self.body or b"null")


def multipart(field_name: str, filename: str, content: bytes,
              content_type: str = "text/csv") -> Tuple[bytes, str]:
    boundary = "rutasmart-test-boundary"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode() + content + f"\r\n--{boundary}--\r\n".encode()
    return body, f"multipart/form-data; boundary={boundary}"


def request(app, method: str, url: str, headers: Optional[Dict[str, str]] = None,
            body: bytes = b"", json=None, client=("192.0.2.50", 4000),
            server_exceptions: bool = False) -> Response:
    """Drive one request. With ``server_exceptions=True`` an exception the app
    re-raises *after* sending its response (Starlette does this for unhandled
    errors, once the 500 handler has replied) is swallowed, as uvicorn would
    log it; the response that was sent is returned."""
    headers = dict(headers or {})
    if json is not None:
        body = _json.dumps(json).encode()
        headers.setdefault("content-type", "application/json")
    # Split by hand: urlsplit() silently drops newline, carriage-return and
    # tab characters, but uvicorn
    # passes a decoded %0A through in scope["path"], and tests need that.
    path, _, query = url.partition("?")
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
        "method": method.upper(), "scheme": "http",
        "path": path, "raw_path": path.encode(),
        "query_string": query.encode(), "root_path": "",
        "headers": [(k.lower().encode(), str(v).encode()) for k, v in
                    {**headers, "host": "testserver",
                     "content-length": str(len(body))}.items()],
        "client": client, "server": ("testserver", 80), "state": {},
    }
    sent = {"body": False}
    out = {"status": None, "headers": [], "body": b""}

    async def receive():
        if not sent["body"]:
            sent["body"] = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.sleep(3600)          # never disconnects mid-test

    async def send(message):
        if message["type"] == "http.response.start":
            out["status"] = message["status"]
            out["headers"] = [(k.decode().lower(), v.decode())
                              for k, v in message.get("headers", [])]
        elif message["type"] == "http.response.body":
            out["body"] += message.get("body", b"")

    try:
        asyncio.run(app(scope, receive, send))
    except Exception:
        if not (server_exceptions and out["status"] is not None):
            raise
    return Response(out["status"], dict(out["headers"]), out["body"], out["headers"])
