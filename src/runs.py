"""Agent runs in the background, so a run outlives the page that started it.

POST /chat starts a run on a thread and returns at once. The run writes every event it
produces to Postgres, in order, and keeps its status there too. Any API process can
then serve a page that follows the run: everything from the start of the run, then the
rest as it is written. So a page can refresh, switch chats, or talk to a different API
process sharing the same database, and still watch the run live.

Stopping is a flag in the database that the run checks between events. A run's thread
lives in the process that started it: if that process dies, the run stops; its status
then goes stale and followers are told the run was lost.

Only the latest run of each chat is kept.
"""

import json
import threading
import time

from langchain_core.messages import ToolMessage

from . import chats
from .agent import build

HEARTBEAT = 5  # seconds between "still alive" marks a run writes, even mid-tool
STALE = 30  # a running run not marked alive for this long is treated as lost
POLL = 0.25  # seconds between a follower's checks for new events
PING = 10  # seconds between pings to a follower while nothing happens

# Several API processes can start at once; the lock keeps them from creating the tables together.
with chats.pool.connection() as _conn, _conn.transaction():
    _conn.execute("select pg_advisory_xact_lock(hashtext('runs-tables'))")
    _conn.execute(
        """
        create table if not exists runs (
            chat_id text primary key,
            base integer not null,
            status text not null,
            stop boolean not null default false,
            started_at timestamptz not null default now(),
            alive_at timestamptz not null default now()
        )
        """
    )
    _conn.execute(
        """
        create table if not exists run_events (
            chat_id text not null,
            seq integer not null,
            event jsonb not null,
            primary key (chat_id, seq)
        )
        """
    )


def _sql(query: str, args: tuple = ()):
    with chats.pool.connection() as conn:
        return conn.execute(query, args)


def state(chat_id: str) -> dict | None:
    """The chat's latest run: its status ("running", "done", "stopped", "error" or "lost"), base."""
    row = _sql(
        f"select status, base, alive_at < now() - interval '{STALE} seconds' as stale from runs where chat_id = %s",
        (chat_id,),
    ).fetchone()
    if row is None:
        return None
    return {"status": "lost" if row["status"] == "running" and row["stale"] else row["status"], "base": row["base"]}


def running(chat_id: str) -> bool:
    run = state(chat_id)
    return run is not None and run["status"] == "running"


def running_ids() -> set[str]:
    rows = _sql(f"select chat_id from runs where status = 'running' and alive_at >= now() - interval '{STALE} seconds'")
    return {row["chat_id"] for row in rows.fetchall()}


def start(chat_id: str, message: str, model: str, effort: str) -> bool:
    """Start a run for the chat on a background thread. False if one is already running."""
    config = {"configurable": {"thread_id": chat_id}}
    base = len(_saved_messages(config))
    with chats.pool.connection() as conn, conn.transaction():
        # Take the chat's run row; a live run elsewhere keeps it.
        taken = conn.execute(
            f"""
            insert into runs (chat_id, base, status) values (%s, %s, 'running')
            on conflict (chat_id) do update
                set base = excluded.base, status = 'running', stop = false, started_at = now(), alive_at = now()
                where runs.status <> 'running' or runs.alive_at < now() - interval '{STALE} seconds'
            returning chat_id
            """,
            (chat_id, base),
        ).fetchone()
        if taken is None:
            return False
        conn.execute("delete from run_events where chat_id = %s", (chat_id,))
    chats.touch(chat_id)
    threading.Thread(target=_execute, args=(chat_id, message, model, effort), daemon=True, name=f"run-{chat_id}").start()
    return True


def stop(chat_id: str) -> bool:
    return _sql(
        f"update runs set stop = true where chat_id = %s and status = 'running' and alive_at >= now() - interval '{STALE} seconds' returning chat_id",
        (chat_id,),
    ).fetchone() is not None


def follow(chat_id: str):
    """Every event of the chat's latest run, then each new one as it is written, until the run ends.

    While nothing happens it sends a ping now and then. A follower whose page has gone is
    only noticed when something is sent to it, so the pings also let its thread go.
    """
    sent = 0
    quiet_since = time.monotonic()
    while True:
        rows = _sql("select seq, event from run_events where chat_id = %s and seq >= %s order by seq", (chat_id, sent)).fetchall()
        for row in rows:
            yield row["event"]
            sent = row["seq"] + 1
        if rows:
            quiet_since = time.monotonic()
            if rows[-1]["event"]["type"] in ("done", "stopped", "error"):
                return
            continue
        run = state(chat_id)
        if run is None or run["status"] != "running":
            if run is not None and run["status"] == "lost":
                yield {"type": "error", "message": "This run was lost: the server running it stopped before it finished."}
            return
        if time.monotonic() - quiet_since >= PING:
            quiet_since = time.monotonic()
            yield {"type": "ping", "at": time.time()}
        time.sleep(POLL)


def _no_nul(value):
    """The same value with NUL characters replaced: Postgres cannot store one in jsonb,
    and a tool's output can contain them (a script printing bytes from a PDF, say)."""
    if isinstance(value, str):
        return value.replace("\x00", "�")
    if isinstance(value, dict):
        return {key: _no_nul(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_no_nul(item) for item in value]
    return value


class _Writer:
    """Writes one run's events in order, and keeps its alive mark fresh while the run works."""

    def __init__(self, chat_id: str):
        self.chat_id = chat_id
        self.seq = 0
        self.finished = threading.Event()
        threading.Thread(target=self._heartbeat, daemon=True).start()

    def add(self, event: dict) -> None:
        _sql("insert into run_events (chat_id, seq, event) values (%s, %s, %s)", (self.chat_id, self.seq, json.dumps(_no_nul(event))))
        self.seq += 1

    def stop_requested(self) -> bool:
        row = _sql("select stop from runs where chat_id = %s", (self.chat_id,)).fetchone()
        return bool(row and row["stop"])

    def finish(self, event: dict) -> None:
        self.add(event)
        self.finished.set()
        _sql("update runs set status = %s, alive_at = now() where chat_id = %s", (event["type"], self.chat_id))

    def _heartbeat(self) -> None:
        while not self.finished.wait(HEARTBEAT):
            _sql("update runs set alive_at = now() where chat_id = %s and status = 'running'", (self.chat_id,))


def _execute(chat_id: str, message: str, model: str, effort: str) -> None:
    run = _Writer(chat_id)
    chat = chats.one(chat_id)
    run.add({"type": "user", "text": message})
    run.add({"type": "chat", "id": chat_id, "title": chat["title"], "model": model, "effort": effort})
    config = {"configurable": {"thread_id": chat_id}}
    stream = None
    checked = 0.0
    stopped = False
    try:
        stream = build(model, effort).stream(
            {"messages": [*unanswered(config), ("user", message)]}, config, stream_mode=["messages", "updates", "custom"]
        )
        for mode, data in stream:
            if time.monotonic() - checked > 1:  # the stop flag is read at most once a second
                checked = time.monotonic()
                if run.stop_requested():
                    stopped = True
                    break
            if mode == "messages":
                chunk, metadata = data
                if metadata.get("langgraph_node") == "model" and chunk.text:
                    run.add({"type": "text", "text": chunk.text})
            elif mode == "custom":
                run.add(data)  # a subagent's own step, carrying the subagent call as "parent"
            else:
                for update in data.values():
                    for msg in (update or {}).get("messages", []):
                        for call in getattr(msg, "tool_calls", None) or []:
                            run.add({"type": "tool_call", "id": call["id"], "name": call["name"], "args": call["args"]})
                        if msg.type == "tool":
                            run.add({"type": "tool_result", "id": msg.tool_call_id, "name": msg.name, "content": msg.text})
        if not stopped and run.stop_requested():
            stopped = True
    except Exception as error:  # the run ends; the page shows what went wrong
        if stream is not None:
            stream.close()
        chats.touch(chat_id)
        run.finish({"type": "error", "message": f"{type(error).__name__}: {error}"})
        return
    stream.close()  # on a stop, this ends the run at the step it was on
    chats.touch(chat_id)
    run.finish({"type": "stopped"} if stopped else {"type": "done"})


def _saved_messages(config: dict) -> list:
    """The chat's messages as last committed, without any step that was cut off midway."""
    saved = chats.checkpointer.get_tuple(config)
    return saved.checkpoint["channel_values"].get("messages", []) if saved else []


def unanswered(config: dict) -> list[ToolMessage]:
    """Results for tool calls a stopped run never answered.

    A run stopped midway can leave the chat ending in tool calls with no results; Gemini
    refuses a conversation like that. Each such call gets a result saying it was stopped,
    so the chat can go on.

    Only the last committed checkpoint counts: a step cut off midway has its output
    pending, and the next run discards it, so its tool calls never reach the chat.
    """
    messages = _saved_messages(config)
    answered = {m.tool_call_id for m in messages if m.type == "tool"}
    last_ai = next((m for m in reversed(messages) if m.type == "ai"), None)
    return [
        ToolMessage("Not finished: the user stopped the agent before this call returned.", tool_call_id=call["id"], name=call["name"])
        for call in (last_ai.tool_calls if last_ai else [])
        if call["id"] not in answered
    ]
