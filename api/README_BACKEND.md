# Backend notes

## Required environment variables

- `OPENAI_API_KEY` — OpenAI key used by the Agno agent's model.
- `MONDAY_API_TOKEN` — monday.com API token, sent as `Authorization: Bearer <token>` to the hosted MCP server on every tool call.

Both are read from the environment only; if either is missing the endpoint returns a `503` with `{"reply": "I couldn't reach monday.com right now — please try again."}` instead of crashing or leaking a stack trace. Set them as Vercel project environment variables before deploying.

## Running locally

```bash
pip install -r ../requirements.txt
export OPENAI_API_KEY=sk-...
export MONDAY_API_TOKEN=...
uvicorn chat:app --reload --port 8000
```

Then `POST http://localhost:8000/api/chat` with `{"message": "...", "history": []}`.

## What could not be verified end-to-end in this session

No live `OPENAI_API_KEY` or `MONDAY_API_TOKEN` were available, so none of the following were actually exercised — please double-check before relying on this in production:

- **monday.com's hosted MCP URL** (`https://mcp.monday.com/mcp` in `chat.py`). This was the documented endpoint at last check but was not hit live; confirm it's still correct and that a Bearer token is the right auth scheme for it.
- **The Agno `MCPTools` + `header_provider` + `streamable-http` combination** against monday.com specifically — confirmed against Agno's own reference docs/examples, but never round-tripped against the real monday.com MCP server, so the exact tool names/shapes it exposes (and therefore how well the system prompt's board/column descriptions map to what the LLM sees in tool results) are unverified.
- **The `agent.arun(list[Message])` call shape** — this matches Agno's documented input types, but was not run against a live OpenAI model in this session.
- **Cold-start / connection-reuse behavior on Vercel** — `chat.py` lazily opens the MCP connection once per warm container and reuses it (see the comment above `_get_agent`), but whether Vercel's Python runtime keeps containers warm between requests, and whether FastAPI `lifespan` events fire under Vercel's ASGI adapter, was not tested against a real deployment.
- **The OpenAI model id** (`gpt-5.6-luna` in `chat.py`) — pick whatever current model the team wants to pay for; nothing else depends on this string.
