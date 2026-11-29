"""The agent: Gemini with the tools in src/tool and the system prompt in instructions.md.

It can hand narrow tasks to subagents: the same model and tools, with the prompt in subagent.md.

Which Gemini 4 model runs, and at what thinking effort, is chosen per message: build()
returns the agent for one (model, effort) pair, and a subagent runs on the same pair
as the lead that called it.
"""

import os
from functools import cache
from pathlib import Path

import httpx
from dotenv import load_dotenv
from google import genai
from langchain.agents import create_agent
from langchain.agents.middleware import ToolErrorMiddleware, ToolRetryMiddleware
from langchain.tools import ToolRuntime, tool
from langchain_google_genai import ChatGoogleGenerativeAI
from langgraph.constants import TAG_NOSTREAM

from .chats import checkpointer
from .tool import clickhouse, judge, python, rest_api, search_api, web
from .tool.case import submit_case
from .tool.reason import Reason

load_dotenv()  # GOOGLE_API_KEY and the other secrets live in .env

HERE = Path(__file__).parent

DEFAULT_MODEL = "gemini-4-carbon"
DEFAULT_EFFORT = "high"


def _gemini_4_models() -> list[dict]:
    """The Gemini 4 models this API key can use, with the thinking efforts each accepts."""
    client = genai.Client(api_key=os.environ["GOOGLE_API_KEY"])
    found = []
    for m in client.models.list():
        model_id = m.name.removeprefix("models/")
        if model_id.startswith("gemini-4-"):
            profile = ChatGoogleGenerativeAI(model=model_id).profile or {}
            found.append({
                "id": model_id,
                "name": m.display_name,
                "efforts": profile.get("reasoning_effort_levels", []),
                "default_effort": profile.get("reasoning_effort_default"),
            })
    return sorted(found, key=lambda m: m["id"])


MODELS = _gemini_4_models()  # at import, so /models answers without a call to Google

tools = [python, search_api, rest_api, clickhouse, judge, web]
middleware = [
    # A tool that raises no longer ends the run: the agent is told what failed and carries on.
    ToolErrorMiddleware(lambda error, request: f"{request.tool_call['name']} failed with {type(error).__name__}: {error}"),
    # Only failures to connect are retried. Nothing was sent, so a retry cannot
    # repeat a metered request or a database insert.
    ToolRetryMiddleware(retry_on=(httpx.ConnectError, httpx.ConnectTimeout), on_failure="error"),
]


@cache
def build(model_name: str = DEFAULT_MODEL, effort: str = DEFAULT_EFFORT):
    """The lead agent on one Gemini model and thinking effort, built once and reused."""
    model = ChatGoogleGenerativeAI(model=model_name, thinking_level=effort)

    # checkpointer=False: a subagent starts fresh on every call and must not write into
    # the lead's chat history, which it would otherwise inherit as a nested graph.
    worker = create_agent(
        model=model, tools=tools, system_prompt=(HERE / "subagent.md").read_text(), middleware=middleware, checkpointer=False
    )

    @tool(response_format="content_and_artifact")
    def subagent(reason: Reason, task: str, runtime: ToolRuntime) -> tuple[str, dict]:
        """Hand one narrow task to a separate agent and get its report back.

        The subagent has the same tools as you but starts with no knowledge of this
        conversation, so the task must say everything it needs: what to find out, which
        tables and files to use, and what to report. It works on its own until the task
        is done, then returns one report. Call subagent several times in the same turn to
        run the tasks at the same time; each call returns when its own subagent finishes.
        """
        # The subagent's own tool calls go to the page as they happen, marked with this
        # call as their parent, and are kept with the result so a saved chat can replay
        # them. The lead sees only the report. Long results are cut for the page.
        steps = []
        report = ""

        def show(event: dict) -> None:
            event["parent"] = runtime.tool_call_id
            steps.append(event)
            runtime.stream_writer(event)

        # Tagged so the subagent's own text is not streamed out as if the lead had written it.
        stream = worker.stream({"messages": [("user", task)]}, {"tags": [TAG_NOSTREAM]}, stream_mode="updates")
        for update in stream:
            for part in update.values():
                for msg in (part or {}).get("messages", []):
                    for call in getattr(msg, "tool_calls", None) or []:
                        show({"type": "tool_call", "id": call["id"], "name": call["name"], "args": call["args"]})
                    if msg.type == "tool":
                        show({"type": "tool_result", "id": msg.tool_call_id, "name": msg.name, "content": msg.text[:20000]})
                    elif msg.type == "ai" and not msg.tool_calls:
                        report = msg.text
        return report, {"steps": steps}

    return create_agent(
        model=model,
        tools=[*tools, subagent, submit_case],  # only the lead files cases
        system_prompt=(HERE / "instructions.md").read_text(),
        middleware=middleware,
        checkpointer=checkpointer,  # keeps each chat's messages in Postgres, keyed by chat id
    )


agent = build()  # the default; also what reads a saved chat back, whichever model wrote it
