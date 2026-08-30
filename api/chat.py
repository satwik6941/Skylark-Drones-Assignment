import contextvars
import json
import logging
import os
from contextlib import asynccontextmanager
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
load_dotenv() 

try:
    from system_prompt import SYSTEM_PROMPT
except ImportError:
    import sys

    sys.path.append(os.path.dirname(__file__))
    from system_prompt import SYSTEM_PROMPT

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
        return "arguments_json must be a valid JSON object string, e.g. '{\"boardId\": 5030966608}'."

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

_agent: Agent | None = None


def _get_agent() -> Agent:
    global _agent
    if _agent is not None:
        return _agent

    openai_key = os.environ.get("OPENAI_API_KEY")
    if not openai_key:
        raise RuntimeError("OPENAI_API_KEY is not set")

    _agent = Agent(
        name="Business Intelligence (BI) Agent",
        model=OpenAIResponses(id=OPENAI_MODEL_ID, api_key=openai_key),
        tools=[list_monday_tools, call_monday_tool],
        instructions=SYSTEM_PROMPT,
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
        _get_agent()
    except Exception as exc:  # noqa: BLE001 - deliberately broad, this is best-effort warm-up
        logger.warning("Startup warm-up of the agent failed: %s", exc)
    yield


app = FastAPI(lifespan=lifespan)


@app.post("/api/chat", response_model=ChatResponse)
async def chat(req: ChatRequest) -> JSONResponse:
    try:
        agent = _get_agent()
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
