"""Web tool: one live web search through Tavily (TAVILY_API_KEY in .env)."""

import os

import httpx
from dotenv import load_dotenv
from langchain.tools import tool

from .reason import Reason

load_dotenv()


@tool
def web(reason: Reason, query: str) -> str:
    """Search the live web and return the status and Tavily's JSON reply.

    The reply lists the best-matching pages, each with its title, url and the passage
    of the page that matches the query.
    """
    response = httpx.post(
        "https://api.tavily.com/search",
        json={"query": query},
        headers={"Authorization": f"Bearer {os.environ['TAVILY_API_KEY']}"},
        timeout=60,
    )
    return f"{response.status_code}\n{response.text}"
