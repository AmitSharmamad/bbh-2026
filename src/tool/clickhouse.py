"""ClickHouse tool: send the agent's SQL to ClickHouse over HTTP and return the reply."""

import os

import httpx
from dotenv import load_dotenv
from langchain.tools import tool

from .files import read_file
from .reason import Reason

load_dotenv()


@tool
def clickhouse(reason: Reason, sql: str, file: str | None = None) -> str:
    """Run one SQL statement on ClickHouse and return the HTTP status and the reply.

    Rows come back as tab-separated text with a header line. An error comes back as
    the database's own message.

    To load a file from /files into a table, pass its path as `file` and an INSERT
    that ends with the file's format as `sql`: for example "INSERT INTO claims FORMAT
    Parquet" with file "out/claims.parquet". The file is sent as the INSERT's data.
    """
    params = {"database": os.environ["CLICKHOUSE_DB"], "default_format": "TabSeparatedWithNames"}
    if file:
        params["query"] = sql
    response = httpx.post(
        f"https://{os.environ['CLICKHOUSE_HOST']}:{os.environ['CLICKHOUSE_PORT']}",
        params=params,
        content=read_file(file) if file else sql,
        auth=(os.environ["CLICKHOUSE_USER"], os.environ["CLICKHOUSE_PASSWORD"]),
        timeout=None,
    )
    return f"{response.status_code}\n{response.text}"
