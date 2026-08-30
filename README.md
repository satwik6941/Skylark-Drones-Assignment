# monday.com Business Intelligence (BI) Agent — Skylark Drones Assignment

## What this is

A conversational business-intelligence assistant for Skylark Drones leadership.
It answers founder-level questions by querying two live monday.com boards — **Work Orders**
(project execution) and **Deals** (sales pipeline) — in real time. No board
data is ever hardcoded into the app; every number in an answer comes from a
live query made during that conversation. It's built as a single hosted
prototype, testable via a link with no local setup required for the reviewer.

## Approach

The core idea was to keep this to **one agent, one reasoning loop** — not a
multi-agent pipeline with separate planner/executor roles — because the task
itself doesn't have a genuine separation of concerns: understand the
question, decide what data to pull, pull it, reason over it, answer. A single
Agno `Agent` with good tools and a well-specified system prompt handles that
natively via function-calling.

Two design choices follow from that:

1. **Domain knowledge lives in the system prompt, not in code.** The board
   schemas, the cross-board join key, known data-quality issues, and metric
   definitions are all plain instructions in `api/system_prompt.py`. The
   agent reasons over live data using those instructions — there's no
   branching Python logic that special-cases "if sector == mining" anywhere.
2. **A discovery-then-invoke tool pattern instead of pre-declaring every
   monday.com operation as its own tool.** The agent gets exactly two tools
   (`list_monday_tools`, `call_monday_tool`) and looks up what it needs, when
   it needs it, rather than having monday.com's 60+ tool schemas pre-loaded
   into every request's context. This also gave us a single choke point to
   enforce the assignment's read-only requirement in code.

Everything was built and then **actually tested against live data** wherever
possible in this session — real monday.com boards, real API errors, a real
browser — rather than shipped on the strength of "this should work." Several
real bugs (below, under Challenges) were only found this way.

## Architecture

```mermaid
flowchart TB
    Founder(["Founder<br/>(browser)"])

    subgraph Vercel["Vercel project"]
        direction LR
        ChatUI["Chat UI<br/><small>Next.js 15, App Router</small>"]
        FastAPI["FastAPI<br/><code>POST /api/chat</code><br/><small>Python serverless fn</small>"]
        subgraph Agent["Agno Agent — singleton, built once, reused across requests"]
            OpenAI["OpenAI API<br/><small>this <b>is</b> the agent's reasoning —<br/>not a separate service it calls and routes through.<br/>It decides, on its own, whether it needs<br/>live monday.com data to answer.</small>"]
        end
        ChatUI -- "message + history" --> FastAPI
        FastAPI -- "agent.arun(...)" --> Agent
    end

    Gate["<b>Read-only gate</b><br/><code>call_monday_tool()</code><br/><small>checks tool name against<br/>MONDAY_READ_ONLY_TOOLS —<br/>enforced in code, not just prompted</small>"]
    Agent -- "tool call" --> Gate

    FastMCP["fastmcp.Client<br/><small>StreamableHttpTransport<br/>fresh connection PER REQUEST<br/>(contextvars-scoped, not a global)</small>"]
    Gate -- "allowed only" --> FastMCP

    subgraph MondayCom["monday.com — read only"]
        direction LR
        MCPServer["monday.com MCP server<br/><small>official, hosted</small>"]
        WorkOrders[("Work Orders")]
        Deals[("Deals")]
        MCPServer --> WorkOrders
        MCPServer --> Deals
    end

    FastMCP -- "HTTPS + bearer token" --> MCPServer

    Founder -- "asks a question" --> ChatUI
    MondayCom -.->|"answer: tables, links, data-quality notes"| Founder
```

- The frontend is a Next.js 15 (App Router, TypeScript) single-page chat UI
  with a hand-rolled markdown renderer (`lib/markdown.tsx`) — real HTML
  tables and scheme-validated clickable links, not raw pipe/bracket text —
  no external UI framework, styled with Tailwind CSS and a small custom
  "survey/blueprint" design system (see `app/globals.css`) grounded in what
  Skylark Drones actually does (aerial/topographic surveying).
- Conversation history lives client-side (React state) and is resent in full
  on every turn. The backend is **stateless** — no database, nothing
  persisted server-side. Reloading the page clears the conversation.
- The **MCP connection is opened fresh per request**, not kept warm across
  requests — `fastmcp.Client`'s documented lifecycle is scoped per use, so a
  `contextvars.ContextVar` (not a plain global — a global was tried and found
  to race under concurrent requests) passes the request-scoped connection
  into the two tool functions.
- The **Agno `Agent` object is a true singleton** — built once, reused across
  every warm invocation — because it holds no live connection state; only
  the MCP client is request-scoped.

## Repository layout

```
bi-agent/
  api/
    chat.py            FastAPI app, POST /api/chat — the only backend endpoint
    system_prompt.py   The agent's system prompt (board schema, join key,
                        data-quality notes, metric defs, leadership-update format)
  app/
    layout.tsx           Root layout — fonts, metadata
    page.tsx              Renders the Chat component
    globals.css            Design tokens (light/dark), blueprint grid background, animations
  components/
    Chat.tsx              The chat UI — message list, composer, empty state, error handling
  lib/
    markdown.tsx           Hand-rolled markdown renderer — headers, bold, lists, GFM tables,
                            scheme-validated links (http/https/mailto only — XSS-hardened)
  requirements.txt        Python deps for the api/ function (fastapi, agno, openai, fastmcp, ...)
  package.json             Next.js frontend deps (next, react, tailwindcss)
  vercel.json              Vercel config (see "Vercel configuration notes" below)
  env.example              Template listing the required environment variables
  README.md                This file
```

## Assumptions

- **Stateless backend is acceptable for a demo prototype.** The client
  resends full conversation history on every turn; nothing is persisted
  server-side. Fine for a reviewer testing via a link within a session; not
  fine for a real product.
- **`Deal name masked` (Work Orders) and `Deal Name` (Deals, the item name)
  are the intended cross-board join key**, even though it's not a formal
  foreign key — there's no linked-item column tying the boards together.
  Name-string matching is reliable here because the boards were seeded with
  matching fictional deal names (e.g. "Sakura," "Tanjiro") specifically so
  this join works. One deal can have several work orders.
- **The `Deal name masked` column itself is blank on every Work Orders item**
  — the value it should hold ended up in the item's own **Name** field
  instead (a real artifact of how the boards were imported). The agent is
  told to join on item name directly rather than treating the blank column
  as "join key missing."
- **Masked financial values are safe to compute on as real numbers** (sum,
  average, weight pipeline by them) but must be labeled "masked" whenever
  surfaced, since they're synthetic stand-ins for real revenue, not actual
  currency.
- **"MCP or API, your choice" is satisfied by using monday.com's hosted MCP
  server directly**, rather than hand-writing a GraphQL client — MCP is the
  interface monday.com itself recommends, with tool discovery and auth
  handled for us.
- **The current date is injected into the system prompt** so the agent
  resolves relative expressions ("this quarter," "last month") against real
  time, not its training cutoff.

## Trade-offs chosen and why

- **`fastmcp.Client` over Agno's built-in `MCPTools`.** We started on Agno's
  `MCPTools`, then switched: `fastmcp`'s documented connection lifecycle
  (`async with client:`, scoped per use) pushed us toward a *more* correct
  design than assuming a connection could stay warm across serverless
  invocations. The resulting two-tool proxy also gave us a clean place to
  enforce a **code-level read-only allowlist** rather than relying on the
  model simply not calling the wrong tool. Cost: we hand-wrote the
  MCP-to-agent bridge instead of getting it for free from the framework.
- **No database, no session persistence.** In a ~6-hour window, a datastore
  would have cost time better spent on query correctness and data resilience
  — what's actually graded. Refresh the page, lose the conversation;
  accepted deliberately.
- **One Vercel project instead of two hosted services.** The frontend
  started as dependency-free static HTML for deployment simplicity, then was
  upgraded to Next.js once the `/api/chat` contract was stable — Vercel's
  support for a Next.js app coexisting with a sibling non-JS `api/` folder
  meant no deployment restructuring was needed.
- **Status columns for low-cardinality fields** (Execution Status, Sector,
  Invoice Status), **plain Text for messy/mixed-unit fields** (Quantity by
  Ops, Quantities as per PO). Forcing `"5360 HA"` / `"98000 Acres"` /
  `"24 Months"` into a fixed enum would lose information; leaving those as
  text pushes unit interpretation onto the agent at query time — slower, but
  doesn't corrupt the source data.
- **A generic two-tool MCP proxy over one pre-declared tool per monday.com
  operation.** Fewer static schemas in context, and one enforcement point
  for read-only policy — at the cost of the model needing an extra
  `list_monday_tools` round-trip when it doesn't already know a tool's
  shape.

## AI tools used

- **Claude Code (Anthropic)** — used throughout as the primary build
  assistant: architecture brainstorming, assisting the FastAPI/Agno backend
  and the Next.js frontend, debugging live issues (see Challenges below),
  and drafting this documentation.
- **Agno** — the agent framework: manages the model + tool-calling loop
  (`agno.agent.Agent`, `agno.models.openai.OpenAIResponses`).

## Challenges faced

- **CSV/board import friction into monday.com**: Since it is the first time to use monday.com, 
understanding the platform and importing the data took a lot of time, especially the mapping 
of the columns took more time because I had to create the columns in monday.com
- **MCP library choice changed mid-build.** Started on Agno's built-in
  `agno.tools.mcp.MCPTools`, assuming a connection could be kept open across
  requests. Switching to `fastmcp.Client` directly (per explicit request)
  surfaced that its lifecycle is scoped per `async with` use, not
  persistent — which turned out to be the more correct design anyway (see
  Trade-offs), but required restructuring how the Agent and the MCP
  connection relate to each other.
- **A real concurrency bug, caught before it shipped.** The first version of
  the fastmcp integration passed the per-request MCP client into the tool
  functions via a plain module-level variable. Since FastAPI interleaves
  concurrent requests on one event loop, this would have let one request's
  connection leak into another's tool calls. Fixed with
  `contextvars.ContextVar` before it was ever exercised by real traffic.
- **Wrong OpenAI model class, only found by a live API call.** The agent
  silently returned a raw OpenAI error string as its "answer" — `gpt-5.6-luna`
  rejects function-calling tools on `/v1/chat/completions` and requires
  `/v1/responses`. Swapped `OpenAIChat` for `OpenAIResponses`; confirmed
  fixed by re-running the same failing query successfully afterward.
- **Next.js dev-mode proxy has a hardcoded 30-second timeout.** Heavier
  agent queries (leadership updates, multi-tool-call questions) legitimately
  take 40–90 seconds; the local dev rewrite used to test the backend before
  deploying was killing those requests with a bare `500` before the backend
  even finished. Root-caused by reproducing it, then fixed with Next's
  `experimental.proxyTimeout` config — a documented but easy-to-miss
  limitation, and irrelevant on the actual Vercel deployment (which doesn't
  route through this proxy at all).
- **Tables and links rendered as raw text in the chat UI.** The original
  markdown renderer only handled headers, bold/italic, and bullet lists —
  GFM pipe tables and `[text](url)` links both fell through to plain
  paragraph text. Both were added; the link renderer was then flagged by an
  automated security review for accepting `javascript:`/`data:` URLs
  unvalidated, which was fixed with an explicit scheme allowlist
  (`http:`/`https:`/`mailto:` only).
- **A reasoning gap in cross-board queries, found by live testing.** Asking
  about a name that exists on both boards sometimes made the agent give up
  on the Deals board entirely, misreading the blank `Deal name masked`
  column as "the join key is missing" rather than falling back to
  item-name matching. Fixed via a more explicit system-prompt instruction
  and confirmed the underlying join-by-name approach still works correctly
  in other cases (e.g. a single-entity trace across both boards, and an
  ambiguous-name case where two same-named deals existed and the agent
  correctly asked which one was meant instead of guessing).

## Potential improvements

- **A caching or embedding layer** so the agent isn't re-fetching entire
  boards on every query — fine at prototype scale, would not scale with
  concurrent real usage.
- **A real eval set of founder-style questions** — ambiguous ones,
  cross-board-join ones, ones that hit known data-quality landmines (the
  `"BIlled"` typo, negative amounts, blank fields) — run systematically
  rather than spot-checked.
- **Session persistence** so conversations survive a page reload — the
  single biggest UX gap from going fully stateless.
- **Automated tests for the FastAPI endpoint** — contract tests for missing
  env vars, malformed history, and MCP failures. We ran manual smoke tests
  confirming `fastmcp` genuinely reaches `https://mcp.monday.com/mcp` and
  fails gracefully on bad credentials, but that's one-off verification, not
  a repeatable suite.
- **Verify `MONDAY_READ_ONLY_TOOLS` against the live tool catalog** on a
  regular basis — it was built from direct observation of monday.com's MCP
  tool set, not from calling `list_monday_tools` with a long-lived
  monitoring credential, so a newly-added read tool wouldn't be usable until
  someone adds it to the allowlist (the safe failure direction, but still
  worth automating).
- **A real unit-normalization layer** for the mixed-unit quantity fields
  (hectares, acres, months, "mines," "locations") instead of leaving
  interpretation to the LLM's judgment at query time.

## How we interpreted "leadership updates"

We read this as a **response mode triggered by user intent within the same
chat**, not a separate export button or report-generation screen. When a
user asks to "prepare an update for leadership," the agent switches to a
structured markdown report: headline metrics, then a sector breakdown, then
notable callouts (anomalies, at-risk accounts, standout wins), then explicit
data caveats (masked values, nulls excluded, flagged anomalies) — meant to
be copy-paste ready into a deck or email. This reuses the exact same
endpoint and system prompt with a different formatting instruction, keeping
the feature conversational — a founder can ask a follow-up against the same
report without leaving the chat, which a static export wouldn't support.

## monday.com setup

The two boards this agent queries already exist and are populated — you do
not need to create them from scratch to test this prototype. You only need a
personal API token so the agent's MCP connection can authenticate as you.

**Getting a monday.com API token:**
1. Log into monday.com.
2. Click your avatar (bottom-left corner).
3. Go to **Admin** (or **Developers**, depending on your account type).
4. Open **My Access Tokens**.
5. Copy your personal API token (or generate one if you don't have one yet).
6. Set it as the `MONDAY_API_TOKEN` environment variable (see "Local setup"
   and "Deployment" below) — the agent sends it as a Bearer token to
   monday.com's hosted MCP server.

**Boards used (already created, do not need to be recreated):**
- Workspace: **Kanban Team**
- **Work Orders** board — project execution data
- **Deals** board — sales pipeline data

If someone ever re-creates these boards from scratch (rather than reusing
the existing ones), the new boards will get new IDs, and **the column-ID map
and board IDs baked into `api/system_prompt.py` will need to be updated to
match** — the agent identifies columns by their internal column ID (e.g.
`color_mm6qe3ex` for Execution Status), not by display name, and those IDs
are specific to the current board instances.

If you need the full column-ID reference table for both boards, see the
comments/mapping in `api/system_prompt.py` directly — it's the single source
of truth the running agent actually uses.

## Local setup (for testing before you deploy)

1. **Python**: this is a Python 3.11+ project (matches Agno/FastAPI's
   current baseline — check `requirements.txt` if you need an exact floor).
2. Change the directory to `api` folder and install dependencies:
   ```
   pip install -r requirements.txt
   ```
3. Copy `env.example` to `.env` (or just export the vars in your shell) and
   fill in real values:
   ```
   OPENAI_API_KEY=sk-...
   MONDAY_API_TOKEN=...
   ```
4. Run the FastAPI app locally with uvicorn:
   ```
   uvicorn api.chat:app --reload --port 8000
   ```
5. In a separate terminal, install and run the Next.js frontend:
   ```
   npm install
   npm run dev
   ```
   This serves the chat UI at `http://localhost:3000`. `next dev` proxies
   `/api/chat` to `http://localhost:8000/api/chat` automatically in
   development (see the `rewrites()`/`proxyTimeout` config in
   `next.config.mjs`) — just make sure the uvicorn server from step 4 is
   running first.
6. If either env var is missing, `api/chat.py` is designed to fail
   gracefully — the endpoint returns a clean JSON error instead of a raw
   stack trace.

## Deployment (Vercel)

1. Push this repo to a Git provider Vercel can connect to (GitHub/GitLab/
   Bitbucket), or use the Vercel CLI directly from this directory.
2. In the Vercel dashboard, import the project, pointing it at this
   `bi-agent/` directory as the project root.
3. Under **Settings -> Environment Variables**, add:
   - `OPENAI_API_KEY`
   - `MONDAY_API_TOKEN`
   for the Production (and Preview, if you want preview deploys to work too)
   environment.
4. Deploy. Vercel auto-detects the Next.js app from `package.json` (framework
   preset "Next.js") and builds/serves the frontend normally. Alongside that,
   it auto-detects `api/chat.py` as a Python serverless function (served at
   `/api/chat`, matching its filename) — mixing a Next.js frontend with
   additional non-JS functions under a root-level `api/` directory is a
   standard, documented Vercel pattern; Next.js's own routing only owns
   `app/`, so it doesn't conflict with `api/chat.py`.
5. Open the deployed URL, and confirm the chat UI loads and a test question
   round-trips successfully.

### Vercel configuration notes

`vercel.json` sets `maxDuration: 60` on the `api/chat.py` function — LLM
calls plus one or more MCP round-trips to monday.com can take longer than
the platform default. 60s is the maximum on Vercel's Hobby plan; raise it if
you're on a paid plan and see timeouts on complex multi-board questions.
`requirements.txt` exists both at the project root and as an identical copy
at `api/requirements.txt`, to avoid depending on which convention Vercel's
Python runtime picks up for this layout.

## Known limitations

- The backend is fully stateless; a page reload loses the conversation —
  see Trade-offs above.
- No automated test *suite* exists for the endpoint — verification so far
  has been manual smoke testing, not a repeatable test file — see
  Potential improvements above.
- The monday.com hosted MCP server URL (`https://mcp.monday.com/mcp`) is
  hardcoded in `api/chat.py`. It was confirmed live and reachable during
  testing, but if monday.com relocates or versions it in the future, that
  constant needs updating.
- `MONDAY_READ_ONLY_TOOLS` in `api/chat.py` is an allowlist built from
  direct observation of monday.com's MCP tool catalog, not from a
  programmatic sync against the live endpoint — see Potential improvements.

## Confirming: no hardcoded CSV data

The assignment is explicit — *"Important: Do not hardcode CSV data. Your
agent must query monday.com dynamically."* This was checked directly against
the codebase, not just asserted:

- `api/chat.py` and `api/system_prompt.py` contain **no board rows, item
  values, counts, or aggregates anywhere.** Every number in every answer
  (work order counts, deal values, sector breakdowns, everything shown
  throughout this README and the Decision Log) came from a live
  `call_monday_tool` call made during an actual conversation, not from
  anything stored in code.
- The only hardcoded values are **board IDs** (`5030966608`, `5030966609`)
  and a **workspace ID** (`3379690`) in `api/system_prompt.py` — these are
  identifiers telling the agent *which* board to query, the same role a URL
  plays; they contain no data themselves.
- A handful of **real item names appear in prose** in the system prompt
  (e.g. "Sakura," "Tanjiro," "Naruto," the `"BIlled"` typo, `"5360 HA"`) —
  these are teaching examples explaining *how to interpret* the cross-board
  join and known data-quality quirks, not a data source the agent reads
  from. If those specific items were deleted from monday.com tomorrow, nothing
  in the code would break or return stale data — the agent would simply not
  find them on its next live query, same as any other change to the boards.

## AI development tool

This project — the backend, the frontend, the system prompt, the
documentation, and the live testing/debugging described in Challenges above
— was built with **Claude Code (Anthropic)** as the primary development
assistant throughout.
