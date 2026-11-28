"""REST tool: one HTTP call to the API configured in .env (API_BASE_URL, API_TOKEN)."""

import os

import httpx
from dotenv import load_dotenv
from langchain.tools import tool

from .files import host_path

load_dotenv()


@tool(parse_docstring=True)
def rest_api(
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
        method: The HTTP method, such as GET or POST.
        endpoint: The path, starting with "/", for example /api/practice/usage.
        params: Query-string parameters.
        body: The JSON request body.
        headers: Extra request headers.
        save_as: A path under /files. When given, the response body is written to
            that file instead of being returned. Use it for file downloads.
    """
    response = httpx.request(
        method,
        os.environ["API_BASE_URL"].rstrip("/") + "/" + endpoint.lstrip("/"),
        params=params,
        json=body,
        headers={**(headers or {}), "Authorization": f"Bearer {os.environ['API_TOKEN']}"},
        timeout=60,
    )
    if save_as:
        path = host_path(save_as)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(response.content)
        return f"{response.status_code}\n{dict(response.headers)}\nsaved to {save_as}"
    return f"{response.status_code}\n{dict(response.headers)}\n{response.text}"
