import asyncio
import contextvars
import json
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from agno.agent import Agent
from agno.models.message import Message
from agno.models.openai import OpenAIResponses
from agno.tools.decorator import tool

from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from dotenv import load_dotenv

# dotenv_path= is set explicitly rather than calling load_dotenv() bare:
# its default upward-directory search is frame-based and was found to
# misfire under `uvicorn` (the reload/import machinery obscures the real
# caller location), silently failing to find a real .env sitting right next
# to this file. .env lives alongside chat.py (api/.env).
load_dotenv(dotenv_path=Path(__file__).resolve().parent / ".env")

try:
    from system_prompt import build_system_prompt
except ImportError:
    import sys

    sys.path.append(os.path.dirname(__file__))
    from system_prompt import build_system_prompt

logger = logging.getLogger("bi_agent")
logging.basicConfig(level=logging.INFO)


MONDAY_MCP_URL = "https://mcp.monday.com/mcp"


OPENAI_MODEL_ID = "gpt-5.6-luna"

MONDAY_READ_ONLY_TOOLS = {
    "get_board_info",
    "get_board_items_page",
    "board_insights",
    "get_column_type_info",
    "get_graphql_schema",
    "get_type_details",
    "list_workspaces",
    "list_users_and_teams",
    "search",
    "workspace_info",
    "get_user_context",
    "get_board_activity",
    "get_updates",
    "get_assets",
    "get_automation_runs",
    "get_automation_statistics",
    "list_actions",
    "get_action",
    "list_automations",
    "get_form",
    "explore_meetings",
    "get_meetings_content",
    "search_meetings_content",
    "get_monday_dev_sprints_boards",
    "get_monday_knowledge",
    "get_sprint_summary",
    "get_sprints_metadata",
    "read_docs",
    "all_api_read",
    "agent_catalog",
}


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class ChatRequest(BaseModel):
    message: str
    history: list[ChatMessage] = []


class ChatResponse(BaseModel):
    reply: str

_active_mcp_client_var: contextvars.ContextVar[Client | None] = contextvars.ContextVar(
    "active_mcp_client", default=None
)


def _build_mcp_client() -> Client:
    token = os.environ.get("MONDAY_API_TOKEN")
    if not token:
        raise RuntimeError("MONDAY_API_TOKEN is not set")
    transport = StreamableHttpTransport(
        url=MONDAY_MCP_URL,
        headers={"Authorization": f"Bearer {token}"},
    )
    return Client(transport)


@tool
async def list_monday_tools() -> str:
    client = _active_mcp_client_var.get()
    if client is None:
        return "monday.com connection is not available right now."
    all_tools = await client.list_tools()
    allowed = [
        {
            "name": t.name,
            "description": t.description,
            "input_schema": t.inputSchema,
        }
        for t in all_tools
        if t.name in MONDAY_READ_ONLY_TOOLS
    ]
    return json.dumps(allowed)


@tool
async def call_monday_tool(tool_name: str, arguments_json: str = "{}") -> str:
    if tool_name not in MONDAY_READ_ONLY_TOOLS:
        return (
            f"Refused: '{tool_name}' is not on the read-only allowlist for this "
            "agent. This agent only has read access to monday.com. Call "
            "list_monday_tools to see what's actually available."
        )
    client = _active_mcp_client_var.get()
    if client is None:
        return "monday.com connection is not available right now."
    try:
        arguments = json.loads(arguments_json) if arguments_json else {}
    except json.JSONDecodeError:
        return "arguments_json must be a valid JSON object string, e.g. '{\"boardId\": <the board id you resolved>}'."

    try:
        # raise_on_error=False: a failed monday.com call (bad argument, rate
        # limit, transient error) becomes a message the model can read and
        # react to (fix the argument, try a different tool, tell the user),
        # instead of an exception that would kill the whole chat turn with a
        # generic 502.
        result = await client.call_tool(tool_name, arguments, raise_on_error=False)
    except Exception as exc:  # noqa: BLE001 - network/protocol-level failure, not a tool-side error
        logger.warning("MCP call_tool('%s') failed: %s", tool_name, exc)
        return f"The call to '{tool_name}' failed: {exc}"

    if result.is_error:
        return f"The call to '{tool_name}' returned an error: {result.data}"

    data = result.data
    if data is not None:
        try:
            return json.dumps(data, default=str)
        except TypeError:
            return str(data)
    return str(result)

_resolved_ids: dict[str, str] | None = None
_resolve_lock = asyncio.Lock()


async def _find_board_by_title(client: Client, title: str) -> dict:
    result = await client.call_tool(
        "search", {"searchType": "BOARD", "searchTerm": title}, raise_on_error=False
    )
    if result.is_error or not result.data:
        raise RuntimeError(f"monday.com search for board '{title}' failed: {result.data}")

    data = result.data
    # The real monday.com MCP server returns this as unstructured text
    # content — fastmcp hands it back as a raw JSON *string*, not an
    # already-parsed list, unless the tool declares a structured output
    # schema. Iterating a string in Python iterates its characters, not
    # list elements, which is exactly what broke here — parse it first.
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except json.JSONDecodeError as exc:
            raise RuntimeError(
                f"monday.com search for board '{title}' returned non-JSON text: {data!r}"
            ) from exc

    # Some monday.com tool responses wrap the actual list in {"message":
    # ..., "data": [...]} (seen elsewhere against this same API) — unwrap
    # that shape too if present.
    if isinstance(data, dict) and "data" in data:
        data = data["data"]

    if not isinstance(data, list):
        raise RuntimeError(f"Unexpected search result shape for board '{title}': {data!r}")

    match = next(
        (b for b in data if isinstance(b, dict) and b.get("title") == title), None
    )
    if not match:
        raise RuntimeError(f"No board titled exactly '{title}' found via monday.com search")
    return match


async def _resolve_board_ids() -> dict[str, str]:
    global _resolved_ids
    if _resolved_ids is not None:
        return _resolved_ids

    async with _resolve_lock:
        if _resolved_ids is not None:  # re-check after acquiring the lock
            return _resolved_ids

        client = _build_mcp_client()
        async with client:
            work_orders = await _find_board_by_title(client, "Work Orders")
            deals = await _find_board_by_title(client, "Deals")

        _resolved_ids = {
            "work_orders_board_id": str(work_orders["id"]),
            "deals_board_id": str(deals["id"]),
            "workspace_id": str(work_orders.get("workspaceId") or deals.get("workspaceId") or ""),
        }
        return _resolved_ids


_agent: Agent | None = None


async def _get_agent() -> Agent:
    global _agent
    if _agent is not None:
        return _agent

    openai_key = os.getenv("OPENAI_API_KEY")
    if not openai_key:
        raise RuntimeError("OPENAI_API_KEY is not set")

    ids = await _resolve_board_ids()

    _agent = Agent(
        name="Business Intelligence (BI) Agent",
        model=OpenAIResponses(id=OPENAI_MODEL_ID, api_key=openai_key),
        tools=[list_monday_tools, call_monday_tool],
        instructions=build_system_prompt(**ids),
        # Injects the current server date/time into the agent's context on
        # every run, per DESIGN.md's requirement that relative dates ("this
        # quarter," "last month") resolve against the real date.
        add_datetime_to_context=True,
        add_history_to_context=False,  # we pass history explicitly per request (stateless backend, no db)
        markdown=True,
    )
    return _agent


def _history_to_messages(history: list[ChatMessage]) -> list[Message]:
    return [Message(role=m.role, content=m.content) for m in history]


@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        await _get_agent()
    except Exception as exc:  # noqa: BLE001 - deliberately broad, this is best-effort warm-up
        logger.warning("Startup warm-up of the agent failed: %s", exc)
    yield


app = FastAPI(lifespan=lifespan)


@app.post("/api/chat", response_model=ChatResponse)
async def chat(req: ChatRequest) -> JSONResponse:
    try:
        agent = await _get_agent()
        mcp_client = _build_mcp_client()
    except Exception as exc:  # noqa: BLE001 - missing env var
        logger.error("Failed to initialize agent/MCP client: %s", exc, exc_info=True)
        return JSONResponse(
            status_code=503,
            content={"reply": "I couldn't reach monday.com right now — please try again."},
        )

    try:
        async with mcp_client:
            token = _active_mcp_client_var.set(mcp_client)
            try:
                conversation = _history_to_messages(req.history)
                conversation.append(Message(role="user", content=req.message))
                run_output = await agent.arun(conversation)
                reply = (
                    run_output.content
                    if isinstance(run_output.content, str)
                    else str(run_output.content)
                )
                return JSONResponse(status_code=200, content={"reply": reply})
            finally:
                _active_mcp_client_var.reset(token)
    except Exception as exc:  # noqa: BLE001 - any OpenAI/MCP/runtime failure during the run
        logger.error("Agent run failed: %s", exc, exc_info=True)
        return JSONResponse(
            status_code=502,
            content={"reply": "I couldn't reach monday.com right now — please try again."},
        )
