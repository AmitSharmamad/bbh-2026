"""Login by a code texted to a phone (Vonage Verify v2).

Off unless LOGIN_REQUIRED=true is in .env: until then every route is open, as before.
When on, the page asks for a phone number from ALLOWED_PHONES, Vonage texts it a code,
and the right code logs that browser's session in. Every other route asks for that session.
"""

import os
import secrets

import httpx
from fastapi import HTTPException, Request

from .chats import pool

VERIFY_URL = "https://api.nexmo.com/v2/verify"
COOKIE = "session"

# Several API processes can start at once; the lock keeps them from creating the table together.
with pool.connection() as _conn, _conn.transaction():
    _conn.execute("select pg_advisory_xact_lock(hashtext('sessions-tables'))")
    _conn.execute(
        """
        create table if not exists sessions (
            token text primary key,
            request_id text not null,
            logged_in boolean not null default false,
            created_at timestamptz not null default now()
        )
        """
    )


def required() -> bool:
    return os.environ.get("LOGIN_REQUIRED") == "true"


def allowed(phone: str) -> bool:
    return phone in os.environ["ALLOWED_PHONES"].split(",")


def _keys() -> tuple[str, str]:
    return os.environ["VONAGE_API_KEY"], os.environ["VONAGE_API_SECRET"]


def start(phone: str) -> str:
    """Text a code to the phone. Returns the token of a new session, not logged in yet."""
    response = httpx.post(
        VERIFY_URL,
        json={"brand": "Sherlock Holmes", "workflow": [{"channel": "sms", "to": phone}]},
        auth=_keys(),
    )
    response.raise_for_status()
    token = secrets.token_urlsafe(32)
    with pool.connection() as conn:
        conn.execute("insert into sessions (token, request_id) values (%s, %s)", (token, response.json()["request_id"]))
    return token


def finish(token: str, code: str) -> bool:
    """Check the code texted for this session with Vonage. The right one logs the session in."""
    with pool.connection() as conn:
        request_id = conn.execute("select request_id from sessions where token = %s", (token,)).fetchone()["request_id"]
    right = httpx.post(f"{VERIFY_URL}/{request_id}", json={"code": code}, auth=_keys()).is_success
    if right:
        with pool.connection() as conn:
            conn.execute("update sessions set logged_in = true where token = %s", (token,))
    return right


def logged_in(request: Request) -> bool:
    with pool.connection() as conn:
        row = conn.execute("select 1 from sessions where token = %s and logged_in", (request.cookies.get(COOKIE),)).fetchone()
    return row is not None


def gate(request: Request) -> None:
    """Runs before every route. With login on, only the login routes work without a session."""
    if required() and not request.url.path.startswith("/auth/") and not logged_in(request):
        raise HTTPException(401, "Log in first")
