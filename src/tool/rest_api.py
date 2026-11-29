"""REST tool: one HTTP call to the API configured in .env (API_BASE_URL, API_TOKEN).

It never calls the accuse endpoint: naming someone as responsible is the human
investigator's decision. Such a call is answered here, with a 403, and not sent.
"""

import os
from urllib.parse import unquote, urlsplit

import httpx
from dotenv import load_dotenv
from langchain.tools import tool

from .files import write_file
from .reason import Reason

load_dotenv()


def _is_accusation(endpoint: str) -> bool:
    """Whether the call would reach the accuse endpoint, in any spelling of the path."""
    path = unquote(urlsplit(endpoint).path).lower()
    return any(part.strip().startswith("accuse") for part in path.split("/"))


@tool(parse_docstring=True)
def rest_api(
    reason: Reason,
    method: str,
    endpoint: str,
    params: dict | None = None,
    body: dict | None = None,
    headers: dict | None = None,
    save_as: str | None = None,
) -> str:
    """Make one HTTP call to the API and return the status, the response headers and the body.

    The domain and the auth token are added for you. Find endpoints with search_api.

    Args:
        reason: Why you are making this call, in one short plain sentence the auditor
            watching can follow, such as 'Find vendors paid twice for the same invoice'.
        method: The HTTP method, such as GET or POST.
        endpoint: The path, starting with "/", for example /api/practice/usage.
        params: Query-string parameters.
        body: The JSON request body.
        headers: Extra request headers.
        save_as: A path under /files. When given, the response body is written to
            that file instead of being returned. Use it for file downloads.
    """
    if _is_accusation(endpoint):
        return (
            "403\n{}\nNot sent. Accusations are made by the human investigator, not the agent: this tool "
            "never calls the accuse endpoint. Present your case to the investigator instead."
        )
    response = httpx.request(
        method,
        os.environ["API_BASE_URL"].rstrip("/") + "/" + endpoint.lstrip("/"),
        params=params,
        json=body,
        headers={**(headers or {}), "Authorization": f"Bearer {os.environ['API_TOKEN']}"},
        timeout=60,
    )
    if save_as:
        write_file(save_as, response.content)
        return f"{response.status_code}\n{dict(response.headers)}\nsaved to {save_as}"
    return f"{response.status_code}\n{dict(response.headers)}\n{response.text}"
