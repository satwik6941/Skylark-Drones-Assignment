# monday.com Business Intelligence (BI) Agent — Skylark Drones Assignment

## What this is

A conversational business-intelligence assistant for Skylark Drones leadership.
It answers founder-level questions by querying two live monday.com boards — **Work Orders**
(project execution) and **Deals** (sales pipeline) — in real time. No board
data is ever hardcoded into the app; every number in an answer comes from a
live query made during that conversation. It's built as a single hosted
prototype, testable via a link with no local setup required for the reviewer.

## Architecture

```
Browser (Next.js app — app/page.tsx renders components/Chat.tsx)
   |  POST /api/chat  { message, history }
   v
FastAPI app (api/chat.py), one endpoint
   |  Agno Agent.arun(...)  — one Agent instance, created once, reused
   v
Agno Agent  --(agno.models.openai.OpenAIResponses)-->  OpenAI (the LLM)
   |
   +--(list_monday_tools / call_monday_tool proxy tools)-->
        fastmcp.Client (StreamableHttpTransport, opened fresh per request)
        --> monday.com hosted MCP server (Work Orders + Deals boards)
        [call_monday_tool enforces a code-level read-only allowlist —
         MONDAY_READ_ONLY_TOOLS in api/chat.py — not just a prompt rule]
   v
Agent's reply text  -->  JSON { reply }  -->  back to the browser, rendered as
a chat bubble (a small hand-rolled markdown renderer handles headers/bold/
lists in the reply, since leadership-update responses come back as markdown)
```

- The frontend is a Next.js 15 (App Router, TypeScript) single-page chat UI
  with a hand-rolled markdown renderer (`lib/markdown.tsx`) for the agent's
  replies — no external UI framework or CSS library, styled with Tailwind CSS
  and a small custom "survey/blueprint" design system (see
  `app/globals.css`). It keeps conversation history client-side (in React
  state) and
  resends the full history on every turn. The backend is **stateless** — no
  database, nothing persisted server-side. Reloading the page clears the
  conversation. This was a deliberate scope trade-off; see
  `docs/DECISION_LOG.md`.
- The cross-board join (`Deal name masked` on Work Orders = `Deal Name` on
  Deals), the known data-quality issues (the `"BIlled"` typo, mixed-unit
  quantity fields, masked currency values, etc.), and the leadership-update
  report format are all encoded in the system prompt
  (`api/system_prompt.py`), not in code — the agent reasons over live data
  using those instructions rather than any hardcoded logic.
- `docs/DESIGN.md` is the fuller design reference (tech stack rationale,
  full column-ID maps for both boards, metric definitions) that this project
  was built from. `docs/DECISION_LOG.md` covers assumptions, trade-offs, and
  what we'd do differently, per the assignment's deliverables list.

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
    markdown.tsx           Small hand-rolled markdown renderer for agent replies
  docs/
    DESIGN.md            Full design reference / source of truth for the build
    DECISION_LOG.md       Assumptions, trade-offs, what we'd do differently
  requirements.txt        Python deps for the api/ function (fastapi, agno, openai, fastmcp, ...)
  package.json             Next.js frontend deps (next, react, tailwindcss)
  vercel.json              Vercel config (see "Vercel configuration notes" below)
  env.example              Template listing the required environment variables
  README.md                This file
```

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
- **Deals** board  — sales pipeline data

If someone ever re-creates these boards from scratch (rather than reusing
the existing ones), the new boards will get new IDs, and **the column-ID map
and board IDs baked into `api/system_prompt.py` (and mirrored in
`docs/DESIGN.md`) will need to be updated to match** — the agent identifies
columns by their internal column ID (e.g. `color_mm6qe3ex` for Execution
Status), not by display name, and those IDs are specific to the current
board instances.

## Local setup (for testing before you deploy)

1. **Python**: this is a Python 3.11+ project (matches Agno/FastAPI's
   current baseline — check `requirements.txt` if you need an exact floor).
2. Install dependencies:
   ```
   pip install -r requirements.txt
   ```
3. Copy `env.example` to `.env` (or just export the vars in your shell) and
   fill in real values:
   ```
   OPENAI_API_KEY=sk-...
   MONDAY_API_TOKEN=...
   ```
   (The file is named `env.example` without a leading dot because this
   build session's tooling hard-blocks writing files matching `.env*` as a
   secrets-leak guardrail — rename it to `.env.example` or `.env` locally,
   whichever fits your workflow / `.gitignore`.)
4. Run the FastAPI app locally with uvicorn:
   ```
   uvicorn api.chat:app --reload --port 8000
   ```
5. In a separate terminal, install and run the Next.js frontend:
   ```
   npm install
   npm run dev
   ```
   This serves the chat UI at `http://localhost:3000`. Note: `next dev` does
   **not** run the Python function, so `fetch("/api/chat", ...)` will 404
   locally unless you either (a) deploy to Vercel to test the full stack
   together, or (b) temporarily point the fetch call in `components/Chat.tsx`
   at `http://localhost:8000/api/chat` while both servers are running, then
   revert that before committing. The frontend degrades gracefully either
   way — a failed/non-JSON response renders as a clean inline error bubble,
   not a stack trace or raw HTML.
6. If either env var is missing, `api/chat.py` is designed to fail
   gracefully — the endpoint returns a clean JSON error instead of a raw
   stack trace (see DESIGN.md section 9 / the decision log).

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
   `app/`, so it doesn't conflict with `api/chat.py`. See "Vercel
   configuration notes" below for what's confirmed vs. uncertain about this.
5. Open the deployed URL, and confirm the chat UI loads and a test question
   round-trips successfully.

### Vercel configuration notes

Reasoning and open questions on the frontend+Python-function setup above,
flagged explicitly rather than guessed past:

- **No `rewrites`/`builds` block is included on purpose.** With `package.json`
  present, Vercel treats this as a Next.js project and runs `next build`
  automatically; a sibling root-level `api/chat.py` exporting an ASGI `app`
  is still auto-detected and deployed as its own Python serverless function
  at `/api/chat`, since Next.js's build only claims routes defined under
  `app/` (there's no `app/api/chat` route here to conflict with it). This
  frontend+Python-function coexistence is a standard, documented Vercel
  pattern. It was **not verified against a real deployment** in this build
  session (no Vercel account available) — if `/api/chat` doesn't resolve on
  the actual deploy, the fallback is an explicit rewrite:
  `{"source": "/api/(.*)", "destination": "/api/chat"}`.
- **`maxDuration: 60`** gives the function up to 60 seconds — LLM calls plus
  one or more MCP round-trips to monday.com can take longer than the
  platform's default (10s on some plans). 60s is the maximum allowed on
  Vercel's Hobby plan; Pro/Enterprise plans allow longer. **If you deploy on
  a paid plan and see timeouts on complex multi-board questions, raise this
  number** — I could not verify the exact current per-plan ceiling live in
  this session.
- **`requirements.txt` exists in both places** — at the project root and as
  an identical copy at `api/requirements.txt`. Vercel's Python runtime has
  been observed to look for either location depending on project layout;
  keeping both avoids depending on which convention applies here. If you
  ever update Python dependencies, update both files together (or replace
  one with a symlink) so they don't drift apart.
- **`api/chat.py` imports its sibling module** (`from system_prompt import
  SYSTEM_PROMPT`) as a plain top-level import, relying on Vercel bundling
  everything under `api/` into the same function. This is standard behavior
  per current docs, but again wasn't confirmed against a real deployment.
- No custom Python version is pinned. If a specific interpreter version
  turns out to be required (Agno/MCP dependency constraints), that would be
  set via a `pyproject.toml` `[tool.vercel]` entrypoint/runtime override or
  Vercel project settings — not currently configured here since nothing in
  `requirements.txt` demanded it as of this writing.

**If any of the above turns out to be wrong on the actual first deploy, the
fix is almost always a one-line addition to `vercel.json`'s `functions` or
`rewrites` block** — flagging it here so whoever does the first real deploy
checks it rather than being surprised by it.

## Known limitations

- **This was built without a real `OPENAI_API_KEY` / `MONDAY_API_TOKEN`.**
  What *has* been verified end-to-end with dummy credentials, in this build
  session:
  - `api/chat.py` imports cleanly and builds a real Agno `Agent` with the
    `list_monday_tools`/`call_monday_tool` proxy tools correctly registered
    (checked via direct Python import, not just `py_compile`).
  - A full request through FastAPI's `TestClient` exercises the real code
    path: `fastmcp.Client` genuinely connects out to
    `https://mcp.monday.com/mcp` over HTTPS with the `Authorization: Bearer
    <token>` header — with a dummy token, monday.com's real server responded
    **`401 Unauthorized`**, confirming the URL is correct and live (not a
    guess) and that auth is wired correctly. The endpoint then correctly
    caught that failure and returned a clean `502` with the friendly
    message, not a stack trace.
  - What is **still** unverified: an actual OpenAI call (fake key was used),
    and therefore the agent's real reasoning quality, tool-call sequencing,
    and answer content — including the clarifying-question behavior and the
    leadership-update format. **You are responsible for that live test**
    before submission: with real credentials, send a handful of real
    questions through the deployed chat UI — including at least one
    cross-board question and one "prepare a leadership update" question —
    and confirm the answers look sane and the data-quality caveats show up
    as expected. Also list the tools `list_monday_tools` actually returns
    and sanity-check `MONDAY_READ_ONLY_TOOLS` in `api/chat.py` against that
    real list (it was built from direct observation of monday.com's MCP
    catalog, not guessed, but tool sets can change).
- The Vercel configuration above is my best-verified understanding of
  current Vercel Next.js + Python-function conventions, not a guarantee —
  see the uncertainty notes above. What *has* been verified locally: the
  Next.js app installs cleanly (`npm install`), builds with no errors or
  type issues (`npm run build`), and was visually checked in a browser
  (`npm run dev`) — the chat UI renders correctly, the empty-state
  suggestions work, and a failed/non-JSON `/api/chat` response (expected
  locally, since `next dev` doesn't run the Python function) renders as a
  clean error bubble rather than a raw stack trace or HTML dump. What's
  *not* verified is the Python function coexisting with it on an actual
  Vercel deploy.
- No automated test *suite* exists for the endpoint — the verification above
  was a manual one-off smoke test during the build session, not a repeatable
  test file (see `docs/DECISION_LOG.md`, "What we'd do differently").
- The backend is fully stateless; a page reload loses the conversation.
  This is a deliberate scope trade-off, not an oversight — see
  `docs/DECISION_LOG.md`.
- The monday.com hosted MCP server URL (`https://mcp.monday.com/mcp`) is
  hardcoded in `api/chat.py`. It was confirmed live and reachable (see
  above), but if monday.com relocates or versions it in the future, that
  constant needs updating.
- `MONDAY_READ_ONLY_TOOLS` in `api/chat.py` is a denylist-by-omission
  allowlist built from direct observation of monday.com's MCP tool catalog
  during this build, not from the literal live endpoint's current tool list
  (no real token was available to call `list_monday_tools` against it). Any
  read-only tool monday.com added since would need to be added to that set
  to be usable; any tool NOT on the list is refused by default, which is the
  safe failure direction for this assignment's read-only requirement.
