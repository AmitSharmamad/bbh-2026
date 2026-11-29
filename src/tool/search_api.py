"""API search tool: semantic search over the operations in openapi.yaml."""

from pathlib import Path

import yaml
from dotenv import load_dotenv
from langchain.tools import tool
from langchain_core.documents import Document
from langchain_core.utils.json_schema import dereference_refs
from langchain_core.vectorstores import InMemoryVectorStore
from langchain_google_genai import GoogleGenerativeAIEmbeddings

from .reason import Reason

load_dotenv()

SPEC_PATH = Path(__file__).with_name("openapi.yaml")


def _build_index() -> InMemoryVectorStore:
    """Embed the spec: its overview, then one entry per operation."""
    spec = dereference_refs(yaml.safe_load(SPEC_PATH.read_text()))
    entries = [{"overview": spec["info"]}]
    for path, item in spec["paths"].items():
        for method in ("get", "post", "put", "patch", "delete"):
            if method in item:
                parameters = item.get("parameters", []) + item[method].get("parameters", [])
                entries.append({f"{method.upper()} {path}": {**item[method], "parameters": parameters}})

    store = InMemoryVectorStore(GoogleGenerativeAIEmbeddings(model="gemini-embedding-2"))
    store.add_documents([Document(yaml.safe_dump(entry, sort_keys=False)) for entry in entries])
    return store


INDEX = _build_index()  # at import, so the agent starts with the API already indexed


@tool
def search_api(reason: Reason, query: str, limit: int = 3) -> str:
    """Find API endpoints by describing what you want to do.

    Returns the best-matching operations from the API's OpenAPI spec, best first, each
    with its method and path, parameters, request body and responses. Call them with
    the rest_api tool. Search "overview" for the rules that apply to every call.
    """
    return "\n---\n".join(doc.page_content for doc in INDEX.similarity_search(query, k=limit))
