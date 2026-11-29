"""Chat API.

Run it with: uv run uvicorn src.api:app

Agent runs happen in the background (see runs.py), so they keep going when the page
that started them is refreshed or closed. Their events are kept in Postgres, so any page,
through any API process sharing the database, can watch one live.

    POST /chat {"message", "chat_id"?, "model"?, "effort"?}
        Starts a run and returns {"chat_id", "title"} at once. Leave chat_id out to start a
        new chat; pass it to continue that chat. 409 if that chat already has a run going.
    GET  /chats/{id}/stream
        Follows the chat's latest run: everything from its start, then the rest live, as
        newline-delimited JSON. Ends when the run does.
    POST /chats/{id}/stop
        Asks the chat's run to stop; it stops at its next step.
    GET  /chats                  saved chats, newest first, each with "running"
    GET  /chats/{id}             one chat to replay, with "running"
    GET  /chats/{id}/cases       the case files the agent filed in that chat
    GET  /cases/{id}             one case file, with the investigator's decision
    POST /cases/{id}/accuse      the investigator accuses: sends the reviewed accusation to the API
    POST /cases/{id}/dismiss     the investigator sets the case aside
    GET  /files?path=/files/...  a file from the sandbox, to view in the browser
    GET  /models                 the Gemini 4 models and the thinking efforts each accepts
    POST /upload                 puts files in the sandbox

Login (auth.py) is off unless LOGIN_REQUIRED=true. When on, everything above answers 401
until the browser has logged in with a code texted to its phone:
    GET  /auth/me                {"logged_in"}: whether the page may go on; always true while login is off
    POST /auth/start {"phone"}   texts a code to a phone on ALLOWED_PHONES and sets the session cookie
    POST /auth/check {"code"}    the right code logs that session in; 401 for a wrong one

Run events, one JSON object per line:
    {"type": "user", "text": "..."}                                   the message that started the run
    {"type": "chat", "id", "title", "model", "effort"}                the chat, and what runs it
    {"type": "text", "text": "..."}                                   a piece of the agent's text
    {"type": "tool_call", "id", "name", "args"}
    {"type": "tool_result", "id", "name", "content"}
        A subagent's own calls and results are the same two events with "parent": the
        id of the subagent call they belong to.
    {"type": "ping", "at": ...}                                     nothing new yet; ignore
    {"type": "done"} | {"type": "stopped"} | {"type": "error", "message": "..."}   the end
"""

import json
import mimetypes
import posixpath
import subprocess

from fastapi import Depends, FastAPI, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from . import auth, cases, chats, runs
from .agent import DEFAULT_EFFORT, DEFAULT_MODEL, MODELS, agent
from .tool.files import list_dir, read_file, read_head, write_file

app = FastAPI(dependencies=[Depends(auth.gate)])


class Phone(BaseModel):
    phone: str


class Code(BaseModel):
    code: str


@app.get("/auth/me")
def auth_me(request: Request) -> dict:
    """What the page asks first, to know whether to show the login."""
    return {"logged_in": not auth.required() or auth.logged_in(request)}


@app.post("/auth/start")
def auth_start(body: Phone, response: Response) -> dict:
    if not auth.allowed(body.phone):
        raise HTTPException(403, "That number is not on the list")
    response.set_cookie(auth.COOKIE, auth.start(body.phone), httponly=True, samesite="lax")
    return {"sent": True}


@app.post("/auth/check")
def auth_check(body: Code, request: Request) -> dict:
    if not auth.finish(request.cookies.get(auth.COOKIE), body.code):
        raise HTTPException(401, "That code did not work")
    return {"logged_in": True}


class ChatRequest(BaseModel):
    message: str
    chat_id: str | None = None
    model: str = DEFAULT_MODEL
    effort: str = DEFAULT_EFFORT


@app.post("/chat")
def chat(request: ChatRequest) -> dict:
    if request.chat_id is None:
        chat_id = chats.create(request.message.strip().split("\n", 1)[0][:80] or "Untitled chat")
    elif chats.one(request.chat_id) is None:
        raise HTTPException(404, "No such chat")
    else:
        chat_id = request.chat_id
    if not runs.start(chat_id, request.message, request.model, request.effort):
        raise HTTPException(409, "This chat already has a run going")
    return {"chat_id": chat_id, "title": chats.one(chat_id)["title"]}


@app.get("/chats/{chat_id}/stream")
def follow(chat_id: str) -> StreamingResponse:
    if runs.state(chat_id) is None:
        raise HTTPException(404, "No run for this chat")
    lines = (json.dumps(event) + "\n" for event in runs.follow(chat_id))
    return StreamingResponse(lines, media_type="application/x-ndjson")


@app.post("/chats/{chat_id}/stop")
def stop(chat_id: str) -> dict:
    return {"stopping": runs.stop(chat_id)}


@app.get("/models")
def list_models() -> dict:
    """The Gemini 4 models, each with the thinking efforts it accepts, and the defaults."""
    return {"models": MODELS, "default_model": DEFAULT_MODEL, "default_effort": DEFAULT_EFFORT}


@app.get("/chats")
def list_chats() -> list[dict]:
    """Saved chats, most recently used first, each saying whether a run is going."""
    live = runs.running_ids()
    return [{**chat, "running": chat["id"] in live} for chat in chats.all_chats()]


@app.get("/chats/{chat_id}")
def get_chat(chat_id: str) -> dict:
    """One chat, as the same events a run streams, so the page can replay it.

    The user's own messages come back as {"type": "user", "text": "..."}. While a run is
    going, its turn is left out: the page gets that whole turn by following the run.
    """
    chat = chats.one(chat_id)
    if chat is None:
        raise HTTPException(404, "No such chat")
    state = agent.get_state({"configurable": {"thread_id": chat_id}})
    messages = state.values.get("messages", [])
    run = runs.state(chat_id)
    live = run is not None and run["status"] == "running"
    if live:
        messages = messages[: run["base"]]
    replay = []
    for msg in messages:
        if msg.type == "human":
            replay.append({"type": "user", "text": msg.text})
        elif msg.type == "ai":
            if msg.text:
                replay.append({"type": "text", "text": msg.text})
            for call in msg.tool_calls:
                replay.append({"type": "tool_call", "id": call["id"], "name": call["name"], "args": call["args"]})
        elif msg.type == "tool":
            # A subagent's own steps were saved with its result; they replay before it.
            if isinstance(msg.artifact, dict):
                replay.extend(msg.artifact.get("steps", []))
            replay.append({"type": "tool_result", "id": msg.tool_call_id, "name": msg.name, "content": msg.text})
    return {**chat, "running": live, "events": replay}


@app.get("/chats/{chat_id}/cases")
def chat_cases(chat_id: str) -> list[dict]:
    """The case files the agent filed in this chat, latest first."""
    return cases.for_chat(chat_id)


PREVIEW_BYTES = 2_000_000  # how much of a text file the side panel loads


class Accusation(BaseModel):
    name: str
    employee_id: str | None = None
    transaction_ids: list[str]
    document_ids: list[str]
    reasoning: str


class Dismissal(BaseModel):
    note: str = ""


@app.get("/cases/{case_id}")
def get_case(case_id: str) -> dict:
    case = cases.one(case_id)
    if case is None:
        raise HTTPException(404, "No such case")
    return case


@app.post("/cases/{case_id}/accuse")
def accuse_case(case_id: str, accusation: Accusation) -> dict:
    """The investigator's decision: send this accusation to the API, as reviewed.

    Only a person can reach this: the agent's rest_api tool refuses the accuse endpoint.
    """
    case = cases.one(case_id)
    if case is None:
        raise HTTPException(404, "No such case")
    if case["decision"] == "accused":
        raise HTTPException(409, "This case was already accused")
    found = cases.problems(accusation.model_dump())
    if found:
        raise HTTPException(422, "; ".join(found))
    return cases.accuse(case_id, accusation.model_dump())


@app.post("/cases/{case_id}/dismiss")
def dismiss_case(case_id: str, dismissal: Dismissal) -> dict:
    """The investigator's decision: set the case aside, with a note."""
    case = cases.one(case_id)
    if case is None:
        raise HTTPException(404, "No such case")
    if case["decision"] == "accused":
        raise HTTPException(409, "This case was already accused")
    return cases.dismiss(case_id, dismissal.note)


@app.get("/files")
def sandbox_file(path: str, preview: bool = False) -> Response:
    """A file from the sandbox's /files, shown in the browser (PDFs and images inline).

    A folder comes back as {"entries": [...]} with the header X-Sandbox-Kind: directory.
    With preview=true a text file is cut to its first 2 MB, and X-Full-Size gives its size.
    """
    path = posixpath.normpath("/" + path.lstrip("/"))
    if path != "/files" and not path.startswith("/files/"):
        raise HTTPException(400, "Only files under /files can be opened")
    entries = list_dir(path)
    if entries is not None:
        return Response(json.dumps({"entries": entries}), media_type="application/json", headers={"X-Sandbox-Kind": "directory"})
    kind = mimetypes.guess_type(path)[0] or "application/octet-stream"
    textual = kind.startswith("text/") or kind in ("application/json", "application/xml")
    headers = {"Content-Disposition": f'inline; filename="{posixpath.basename(path).replace(chr(34), "")}"'}
    try:
        if preview and textual:
            data, size = read_head(path, PREVIEW_BYTES)
            headers["X-Full-Size"] = str(size)
        else:
            data = read_file(path)
    except subprocess.CalledProcessError:
        raise HTTPException(404, f"No file at {path}") from None
    if textual:
        kind += "; charset=utf-8"
    return Response(data, media_type=kind, headers=headers)


@app.post("/upload")
def upload(files: list[UploadFile]) -> dict:
    """Put files into the sandbox under /files/uploads and return their paths.

    A filename may carry folders (records/policy/doa.pdf), so a dropped folder keeps its shape.
    """
    paths = []
    for file in files:
        path = f"/files/uploads/{file.filename}"
        write_file(path, file.file.read())
        paths.append(path)
    return {"paths": paths}
