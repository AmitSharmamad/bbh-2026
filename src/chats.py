"""Chat storage in Postgres (docker compose service "postgres").

The agent's conversation is kept by LangGraph's Postgres checkpointer, keyed by chat id,
so a chat can be reopened and continued. The chats table only holds what the sidebar
lists: id, title, and when the chat was started and last used.
"""

import os
import uuid

from dotenv import load_dotenv
from langgraph.checkpoint.postgres import PostgresSaver
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

load_dotenv()

pool = ConnectionPool(
    f"postgresql://{os.environ['POSTGRES_USER']}:{os.environ['POSTGRES_PASSWORD']}"
    f"@{os.environ.get('POSTGRES_HOST', 'localhost')}:{os.environ.get('POSTGRES_PORT', '5432')}"
    f"/{os.environ['POSTGRES_DB']}",
    kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row},
    open=True,
)
checkpointer = PostgresSaver(pool)

# Several API processes can start at once; the lock keeps them from creating the tables together.
with pool.connection() as conn, conn.transaction():
    conn.execute("select pg_advisory_xact_lock(hashtext('chats-tables'))")
    checkpointer.setup()
    conn.execute(
        """
        create table if not exists chats (
            id text primary key,
            title text not null,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now()
        )
        """
    )


def create(title: str) -> str:
    chat_id = str(uuid.uuid4())
    with pool.connection() as conn:
        conn.execute("insert into chats (id, title) values (%s, %s)", (chat_id, title))
    return chat_id


def touch(chat_id: str) -> None:
    with pool.connection() as conn:
        conn.execute("update chats set updated_at = now() where id = %s", (chat_id,))


def all_chats() -> list[dict]:
    with pool.connection() as conn:
        return conn.execute("select id, title, created_at, updated_at from chats order by updated_at desc").fetchall()


def one(chat_id: str) -> dict | None:
    with pool.connection() as conn:
        return conn.execute("select id, title, created_at, updated_at from chats where id = %s", (chat_id,)).fetchone()
