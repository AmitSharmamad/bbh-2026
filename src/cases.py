"""Case files the agent puts forward for the human investigator, kept in Postgres.

The agent files one case per person through the submit_case tool. Filing the same person
again in the same chat and dataset replaces their case, so the investigator always sees
the agent's latest version. The investigator, not the agent, decides who is marked as fraud:
accuse() sends the accusation the investigator approved to the API, and dismiss() records
that they set the case aside. Each decision keeps what was sent and what the API answered.
"""

import json
import os
import uuid

import httpx

from . import chats

with chats.pool.connection() as _conn, _conn.transaction():
    _conn.execute("select pg_advisory_xact_lock(hashtext('cases-tables'))")
    _conn.execute(
        """
        create table if not exists cases (
            id text primary key,
            chat_id text not null,
            dataset text not null,
            person_key text not null,
            status text not null,
            data jsonb not null,
            created_at timestamptz not null default now(),
            updated_at timestamptz not null default now(),
            unique (chat_id, dataset, person_key)
        )
        """
    )
    for column in ("decision text", "decision_note text", "decided_at timestamptz", "sent jsonb", "response jsonb"):
        _conn.execute(f"alter table cases add column if not exists {column}")

FIELDS = "id, chat_id, dataset, status, data, created_at, updated_at, decision, decision_note, decided_at, sent, response"


def save(chat_id: str, dataset: str, status: str, data: dict) -> str:
    """Store or replace this person's case in the chat and dataset; returns the case id."""
    person_key = (data.get("employee_id") or data["name"]).strip().lower()
    with chats.pool.connection() as conn:
        row = conn.execute(
            """
            insert into cases (id, chat_id, dataset, person_key, status, data) values (%s, %s, %s, %s, %s, %s)
            on conflict (chat_id, dataset, person_key) do update
                set status = excluded.status, data = excluded.data, updated_at = now()
            returning id
            """,
            (str(uuid.uuid4()), chat_id, dataset, person_key, status, json.dumps(data)),
        ).fetchone()
    return row["id"]


def for_chat(chat_id: str) -> list[dict]:
    with chats.pool.connection() as conn:
        return conn.execute(f"select {FIELDS} from cases where chat_id = %s order by updated_at desc", (chat_id,)).fetchall()


def one(case_id: str) -> dict | None:
    with chats.pool.connection() as conn:
        return conn.execute(f"select {FIELDS} from cases where id = %s", (case_id,)).fetchone()


def problems(accusation: dict) -> list[str]:
    """What the accuse API would reject in this accusation, by its documented limits."""
    found = []
    if not 2 <= len(accusation["name"].strip()) <= 120:
        found.append("name must be 2 to 120 characters")
    if not 1 <= len(accusation["transaction_ids"]) <= 100:
        found.append("cite 1 to 100 ledger entries")
    if not 1 <= len(accusation["document_ids"]) <= 20:
        found.append("cite 1 to 20 documents")
    if not 50 <= len(accusation["reasoning"].strip()) <= 4000:
        found.append("reasoning must be 50 to 4000 characters")
    return found


def accuse(case_id: str, accusation: dict) -> dict:
    """Send the investigator's accusation to the API and record the decision.

    Returns {"ok": bool, "status": http status, "response": the API's answer, "case": the case}.
    The case is marked accused only when the API recorded it.
    """
    case = one(case_id)
    body = {
        "name": accusation["name"].strip(),
        "transaction_ids": accusation["transaction_ids"],
        "document_ids": accusation["document_ids"],
        "reasoning": accusation["reasoning"].strip(),
    }
    if accusation.get("employee_id"):
        body["employee_id"] = accusation["employee_id"]
    response = httpx.post(
        f"{os.environ['API_BASE_URL'].rstrip('/')}/api/{case['dataset']}/accuse",
        json=body,
        headers={"Authorization": f"Bearer {os.environ['API_TOKEN']}"},
        timeout=60,
    )
    try:
        answer = response.json()
    except ValueError:
        answer = {"message": response.text[:2000]}
    recorded = response.status_code == 200 and bool(answer.get("recorded"))
    with chats.pool.connection() as conn:
        if recorded:
            conn.execute(
                "update cases set decision = 'accused', decided_at = now(), sent = %s, response = %s where id = %s",
                (json.dumps(body), json.dumps(answer), case_id),
            )
        else:  # nothing was recorded: keep what was tried, leave the case open
            conn.execute("update cases set sent = %s, response = %s where id = %s", (json.dumps(body), json.dumps(answer), case_id))
    return {"ok": recorded, "status": response.status_code, "response": answer, "case": one(case_id)}


def dismiss(case_id: str, note: str) -> dict:
    with chats.pool.connection() as conn:
        conn.execute("update cases set decision = 'dismissed', decision_note = %s, decided_at = now() where id = %s", (note, case_id))
    return one(case_id)
