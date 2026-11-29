# Sherlock Holmes

A forensic investigation workspace for company ledgers.

An AI agent goes through a company's general ledger and records, narrows millions of lines down to a few claims, proves who is behind each one with documents, and files a case for a human investigator. The investigator checks the sources and decides. **The agent never accuses anyone.**

Built for the Audit Clue challenge (Cortea, Tech: Europe hackathon). Repository name: `bbh-2026`.

- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Using it as an investigator](#using-it-as-an-investigator)
- [The workspace](#the-workspace)
- [Investigating your own files](#investigating-your-own-files)
- [Where things are kept](#where-things-are-kept)
- [HTTP API](#http-api)
- [Project layout](#project-layout)
- [Troubleshooting](#troubleshooting)
- [Limits to know about](#limits-to-know-about)

## How it works

### The idea: understand first, then check only that

The ledger is too large to read line by line, and every document request costs points. So the agent does not search the rows for oddities. It first maps the whole organisation, then works out how fraud could be carried out in it, and then looks only for the traces those schemes would leave.

What it is looking for:

- **An opportunity and a reason.** The opportunity is a role that can do alone what should take two people. The reason is gain or pressure: a bonus, a target, a loan covenant, a hidden interest. Both are written in the company's own records, not in the amounts.
- **One of three signs in the data.** A record that should exist is missing, two records that should agree disagree, or parties that should be separate are really the same.
- **Repetition.** Honest mistakes are scattered and get corrected. Fraud repeats and is left standing.
- **The person behind the entry.** The name on a ledger line is usually someone doing their job. The person responsible is the one who supplied the fact nobody else confirms, or who gains from it.

### The algorithm

The agent works through four stages. The first two are free and cover the whole dataset. Only the document requests in stage 3 spend units.

```text
INPUT    the ledger, the company's free records, the engagement brief
OUTPUT   case files and suspects for the investigator, and the units spent

STAGE 1: ANALYSE (free, whole dataset)

  1. LOAD       Put the ledger and the records into ClickHouse. Check the row
                counts and that every entry balances. Build one row per entry.

  2. LANDSCAPE  List every value that is not a number, in every table:
                processes, accounts, roles, the actions each role may take,
                approval limits, delegations, declared interests. Mask names
                and numbers in free text and list the shapes that are left.
                Read the policies, board papers and agreements for the rules,
                targets and incentives.
                RESULT: the whole organisation on a few pages.

  3. CHAINS     Write out how fraud could be carried out here. Each attack
                chain names the role, its actions in order, the motive, the
                trace it would leave in the ledger, and the honest version of
                the same thing. Start from roles that hold actions which
                should be separate, and from every pressure and incentive.

  4. CHECK      FOR EACH chain:
                  Run one query for its trace across the whole ledger.
                  Group what it finds by what it concerns (supplier, employee,
                  customer, item, account), never by who keyed it.
                  Compare rates with peers. Leave out what was voided,
                  reversed or credited.
                  IF there is no trace: close the chain.
                  IF the trace repeats and stands uncorrected: what it lands
                  on becomes the chain's candidates.

  5. GRADE      FOR EACH chain with candidates:
                  Write yes/no questions from the chain: do the facts match
                  its trace, and do they match its honest version?
                  Run judge over the candidates, a sample of their peers and
                  a few lines whose answer is already known.
                  IF the known lines score wrong: rewrite the questions.
                  IF a candidate scores as honest: set it aside, with reason.
                  IF a candidate scores as the trace: it becomes a claim.
                  IF the score and the facts disagree: read the facts again,
                  then decide and say why.

  6. SWEEP      Once: list the kinds of entry no chain covers that are rare
                or depend on a person's choice. Add a chain where one is
                warranted, then check and grade it like the others.

  RESULT: a table of claims, each with its chain, transactions, worth, judge
  scores and cast (everyone connected to it, and in what role).

STAGE 2: DECIDE (free, all claims in one pass)

  7. EXPLAIN    FOR EACH claim:
                  Test every innocent explanation against the free records.
                  IF the records explain it: clear it, with the reason.
                  ELSE: write what is unknown, the one transaction whose
                  documents would settle it, and what each answer would mean.

  RESULT: a request plan, ranked by signals and worth. A claim is on it only
  if two explanations still stand and one document would separate them.
  Budget: about two requests for each person the brief expects.

STAGES 3 AND 4: REQUEST AND FILE (document requests are metered)

  FOR EACH claim on the plan, in rank order:

  8. REQUEST    Ask for one transaction ID. That costs one unit. Fetch only
                the two or three documents that answer the question written
                down beforehand.

  9. DECIDE     Mark the claim cleared, standing, or needing exactly one more
                document. Search the whole ledger, at no cost, for anything
                new a document reveals.

 10. FILE       IF all six case checks hold: file a case.
                ELSE: file a suspect, naming the document that would settle it.

STOP when every chain is closed or has become a claim, and every claim is
cleared, a suspect or a case. If far fewer people were found than the brief
expects, go back to step 3 for new chains. Never go back to the rows.
```

The six case checks in step 10 are listed under [Review each case file](#5-review-each-case-file).

Rules that hold at every step:

- **No item-by-item work.** If the same step is about to repeat for the next item, one query does all of them at once.
- **Every query has a purpose.** After the landscape, each query tests a named attack chain.
- **The database is the memory.** Each step's result is written to a ClickHouse table before the next step starts, and nothing is deleted.
- **A score never proves.** A `judge` score grades and ranks. It sends a candidate on to be tested against the records, and nothing more.
- **Documents come last.** They settle a claim. They are never a way to explore.
- **The agent never accuses.** It files cases, and the investigator decides.

Subagents take the free work that can run side by side, one attack chain or one process each, and the defence review of a case. They do not request documents.

This is the method the agent is told to follow in its system prompt. It is not a pipeline in code, and the prompt is the source of truth if the two differ: [src/instructions.md](src/instructions.md).

### The parts

```mermaid
flowchart LR
    you([Investigator]) --> page["Web page<br/>Vite, port 5173"]
    page --> api["Chat API<br/>FastAPI, port 8000"]
    api --> agent["Lead agent<br/>Gemini 4"]
    api --> pg[("Postgres<br/>chats, runs, cases")]
    agent --> sub["Subagents"]
    agent --> tools{{"Tools"}}
    sub --> tools
    tools --> sandbox[("Sandbox container<br/>Python and /files")]
    tools --> ch[("ClickHouse Cloud")]
    tools --> clue["Audit Clue API"]
    tools --> judge["Gemini Decisions API"]
    tools --> web["Tavily web search"]
```

### The agent's tools

| Tool | What it does |
|---|---|
| `python` | Runs Python 3.13 in a locked-down container with no network. It sees only `/files`. Each call is a fresh process. |
| `clickhouse` | Runs one SQL statement on ClickHouse Cloud. Can load a file from `/files` into a table. |
| `search_api` | Finds an Audit Clue endpoint by description, from the spec in [src/tool/openapi.yaml](src/tool/openapi.yaml). |
| `rest_api` | Makes one call to the Audit Clue API. The domain and token are added for it. Downloads are saved into `/files`. |
| `judge` | Asks the same yes/no questions about every line of a JSONL file. Each answer is the probability of yes. Its main job is grading each attack chain's candidates before they become claims. |
| `web` | Makes one live web search through Tavily and returns its reply. |
| `subagent` | Hands one narrow task to a fresh agent with the same tools. Several can run at the same time. |
| `submit_case` | Files one person for the investigator, as a case or a suspect. Only the lead agent has it. |

Every tool call starts with a `reason`: one plain sentence saying why the agent is making it. The page shows that sentence as the step's title.

### Guardrails

- **No accusations.** `rest_api` refuses any call to the accuse endpoint and answers 403 itself without sending it. The accuse endpoints are also left out of the spec the agent can search.
- **Sandboxed code.** The agent's Python runs in a container with no network, no capabilities and a non-root user.
- **No accidental double spend.** Only failures to connect are retried, so a retry can never repeat a metered request.
- **Evidence must exist.** `submit_case` rejects a case that cites a document not saved in the sandbox.
- **A failing tool does not end the run.** The agent is told what failed and carries on.

## Quick start

### What you need

- [Docker](https://docs.docker.com/get-docker/), running
- [uv](https://docs.astral.sh/uv/) (it installs Python 3.13 for you)
- Node.js 20, or 22 and newer
- A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey)
- A ClickHouse Cloud service
- An Audit Clue team token from <https://audit-clue.exe.xyz/join> (valid for 48 hours)

### 1. Configure

```bash
cp .env.example .env
```

Then fill in `.env`:

| Variable | What to put there |
|---|---|
| `GOOGLE_API_KEY` | Your Gemini API key. |
| `API_BASE_URL` | `https://audit-clue.exe.xyz` |
| `API_TOKEN` | Your Audit Clue team token. |
| `CLICKHOUSE_HOST` | The host from ClickHouse Cloud (Connect, then HTTPS), such as `abc123.us-east-1.aws.clickhouse.cloud`. No `https://` and no port. |
| `CLICKHOUSE_PORT` | `8443` |
| `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_DB` | Your ClickHouse Cloud login and database. |
| `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | The defaults work. Change the password. |
| `SANDBOX_CONTAINER` | `hackathon-sandbox` |
| `LOGIN_REQUIRED` | Leave empty: the page opens without a login. See [Turning on the login](#turning-on-the-login). |

### 2. Start the sandbox and Postgres

```bash
docker compose up -d --build --wait
```

### 3. Install

```bash
uv sync
```

```bash
npm --prefix frontend install
```

### 4. Run

Start the API in one terminal:

```bash
uv run uvicorn src.api:app
```

Start the page in another:

```bash
npm --prefix frontend run dev
```

Open <http://localhost:5173>.

The API takes a few seconds to start. It lists the Gemini models your key can use, indexes the Audit Clue API spec and creates its Postgres tables. It must run on your machine and not in a container, because the tools reach the sandbox through `docker exec`.

## Using it as an investigator

### 1. Start a chat

Type what to investigate and press Enter. For an Audit Clue case, name the dataset:

```text
Start the practice case. The dataset name is practice. Download the ledger and the records.
```

The agent downloads the ledger and the company records itself; both are free. Pick the model and the thinking effort under the input box. They apply to that message, and the defaults are Gemini 4 Neon at high effort.

### 2. Watch the analysis

The agent's work appears as a trail of steps. Each step's title is the agent's own reason for it. Click a step to see exactly what ran, such as the SQL, the Python or the API call, and what came back.

The agent first maps the organisation, then tells you the attack chains it is going to check, before it looks at any amounts. The claims that survive are kept in ClickHouse with the `judge` questions and scores that graded them. Ask to see them at any time.

### 3. Read the request plan

Before it spends anything, the agent shows a request plan: the claims that need a document, the one transaction ID it would request for each, and its budget (about two requests for each person the engagement brief says to expect).

By default it then carries on. If you want to approve the plan first, say so in your first message:

```text
Show me the request plan and wait for my go-ahead before requesting any document.
```

You can also give it a budget or a deadline, and it files what is ready first.

> This is an instruction to the agent, not a lock in the code. Nothing in the code blocks a document request.

### 4. Follow the requests

Each document request names its transaction ID and why. Documents are saved under `/files/documents/`. You can ask at any time:

```text
How many units have we spent on the practice dataset?
```

### 5. Review each case file

When the agent is sure about a person, a case file card appears in the chat. Cases are filed as soon as each one is ready, so the cards arrive one by one. A card shows:

- the person, their role and employee number
- what the case is worth
- the evidence: one row per document, with what it shows. Click a document to open it.
- the ledger entries of the scheme
- the reasoning in plain words
- a folded section with the hint in the ledger, the innocent look-alike and the trap

A card marked **Awaiting review** is a case. A card marked **Suspect** is someone the agent is not sure about, with the document that would settle it.

Check each case against the agent's own bar before you act on it:

- [ ] A document shows the person doing something outside their job that ties them to the scheme or its gain.
- [ ] A second, independent record agrees.
- [ ] Every innocent explanation was tested against the records and failed.
- [ ] The documents show something for this person that they do not show for the look-alike.
- [ ] Everyone else connected to the claim is cleared with a reason, including the trap.
- [ ] A subagent argued for the person's innocence and found nothing the records could not answer.

### 6. Ask questions

The chat keeps its history, and the agent keeps its working tables in ClickHouse. Ask anything:

```text
Show me the query behind the claim on that supplier.
Who else approved entries like these, and why were they cleared?
Argue that this person is innocent.
```

### 7. Decide, and accuse yourself

The app does not send accusations. When you are satisfied with a case, send it to Audit Clue yourself. The case file holds every field the call needs:

| Accusation field | Where it is on the case file |
|---|---|
| `name` | The person's name |
| `employee_id` | The number beside the name |
| `transaction_ids` | Ledger entries |
| `document_ids` | The Document column of the evidence table |
| `reasoning` | Reasoning |

You can also get a chat's case files as JSON. The chat id is in the page address after `#chat=`:

```bash
curl http://localhost:8000/chats/CHAT_ID/cases
```

Then send the accusation, with `practice` or `final` as the dataset:

```bash
curl -X POST "https://audit-clue.exe.xyz/api/practice/accuse" \
  -H "Authorization: Bearer YOUR_TEAM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Full Name",
    "employee_id": "123456",
    "transaction_ids": ["GJ-2025-0000123"],
    "document_ids": ["d-0a1b2c3d4e5f60718293"],
    "reasoning": "How the cited documents tie this person to it, in 50 to 4000 characters."
  }'
```

What to know before you send one:

- Accusations are free, but wrong ones are counted against the team.
- On `practice` the answer comes back at once and says whether it was correct. A practice accusation cannot be withdrawn.
- On `final` every accusation stands until you withdraw it with `DELETE /api/final/accuse/{accusation_id}`. Results are announced after the event.
- `GET /api/{dataset}/accuse` lists the accusations you have standing.

### What costs what

| | Cost |
|---|---|
| Ledger and records downloads, usage checks | Free |
| Document requests (PBC) | One unit per transaction ID, charged again if the same ID is asked again. Units are what teams are ranked on. |
| Rejected, failed and rate-limited calls | Free |
| Accusations | Free, but wrong ones count against you |
| The agent, subagents and `judge` | Your Gemini API usage. `judge` makes one request per line. |

## The workspace

- **Chats.** The sidebar lists saved chats, most recent first, and marks the ones that are running. The open chat is kept in the page address, so a reload comes back to it.
- **Runs keep going.** A run carries on in the background if you refresh, close the page or switch chats. Open the chat again to pick it up live.
- **Stop.** The Stop button ends the run at its next step. A step already under way finishes first. Send a message to carry on from there.
- **The trail.** Consecutive steps fold into one group. Each step shows its status and how long it took. A subagent's row holds its task, its own steps and its report.
- **File viewer.** Any `/files/...` path in the agent's text is clickable. PDFs and images open inline, CSV files open as a table (the first 1,000 rows), and everything can be downloaded.
- **Activity.** A running log of what happened in this page since you opened it.

## Investigating your own files

Drop files, or a whole folder, on the input bar. They are uploaded to the sandbox under `/files/uploads/` and their paths are attached to your next message:

```text
Investigate the attached ledger.
```

From a terminal you can copy a file straight into the sandbox instead:

```bash
docker cp ledger.csv hackathon-sandbox:/files/
```

The agent's instructions are written for the Audit Clue engagement, so supporting documents still come from that API.

## Where things are kept

| Where | What |
|---|---|
| Postgres (Docker volume `postgres-data`) | The chat list, each chat's conversation, the latest run of each chat with its events, and the case files. |
| Sandbox (Docker volume `files`, mounted at `/files`) | The ledger and records, everything the agent writes, your uploads in `/files/uploads/`, and received documents in `/files/documents/`. |
| ClickHouse Cloud | The agent's working memory: one database per dataset, with tables for the landscape, the attack chains, the claims and who is connected to each, the request plan, each request and what it showed, and the documents received. |

To wipe the chats, the case files and the sandbox files:

```bash
docker compose down -v
```

ClickHouse databases are not touched by that. Drop them in the ClickHouse console.

## HTTP API

The page talks to the API through these endpoints. More detail is at the top of [src/api.py](src/api.py).

| Call | What it does |
|---|---|
| `POST /chat` | Starts a run. Body: `message`, and optionally `chat_id`, `model`, `effort`. Leave `chat_id` out to start a new chat. Returns at once. Answers 409 if that chat already has a run going. |
| `GET /chats/{id}/stream` | Follows the chat's latest run from its start, then live, as one JSON event per line. |
| `POST /chats/{id}/stop` | Asks the run to stop at its next step. |
| `GET /chats` | Saved chats, most recent first. |
| `GET /chats/{id}` | One chat as events, to replay it. |
| `GET /chats/{id}/cases` | The case files filed in that chat. |
| `GET /files?path=/files/...` | A file from the sandbox. |
| `POST /upload` | Puts files into the sandbox under `/files/uploads/`. |
| `GET /models` | The Gemini 4 models and the thinking efforts each accepts. |
| `GET /auth/me` | Whether the page may go on: `{"logged_in"}`. Always true while the login is off. |
| `POST /auth/start` | Body: `phone`. Texts a login code to a phone on `ALLOWED_PHONES`. |
| `POST /auth/check` | Body: `code`. The right code logs the browser in. |

### Turning on the login

The login is off by default. When it is on, the page asks for a phone number, [Vonage Verify](https://developer.vonage.com/en/verify/overview) texts that phone a code, and the API answers 401 to everything else until the code is entered.

To turn it on, set these in `.env` and restart the API:

| Variable | What to put there |
|---|---|
| `LOGIN_REQUIRED` | `true` |
| `VONAGE_API_KEY`, `VONAGE_API_SECRET` | From the [Vonage dashboard](https://dashboard.vonage.com). |
| `ALLOWED_PHONES` | The numbers that may log in, comma-separated, with country code and digits only, such as `14155550100,447700900000`. |

Vonage bills these calls to your Vonage account. Logins are kept in the `sessions` table in Postgres.

## Project layout

```text
src/
  api.py            the chat API
  agent.py          the lead agent, its subagents and its tools
  runs.py           background runs and their event log
  chats.py          chat storage in Postgres
  cases.py          case file storage in Postgres
  auth.py           the phone-code login (off by default)
  instructions.md   the lead agent's system prompt: the method
  subagent.md       the subagents' system prompt
  tool/             one file per tool, the sandbox Dockerfile, the Audit Clue API spec
frontend/           the web page (Vite, plain JavaScript)
docker-compose.yml  the sandbox and Postgres
.env.example        the settings to copy into .env
AUDITOR.md          earlier design notes
```

[AUDITOR.md](AUDITOR.md) is the original design sketch. It describes an earlier approach (DuckDB, four named stages, a row cap on queries) and no longer matches the code. This README and [src/instructions.md](src/instructions.md) describe what runs today.

## Troubleshooting

| What you see | What to do |
|---|---|
| The API stops at start with `KeyError` | A variable is missing from `.env`. The error names it. |
| The API cannot reach Postgres at start | Start the stack: `docker compose up -d --wait`. |
| A tool answers "No such container" | The sandbox is not running, or `SANDBOX_CONTAINER` does not match its name. |
| Audit Clue answers 401 | The team token has expired. Put a new one in `.env` and restart the API. |
| "This chat already has a run going" | Wait for the run to finish, or press Stop. |
| "This run was lost" | The API was restarted while the run was going. Send a new message in the chat to carry on. |
| The page says "Could not load chats" | The API is not on port 8000. Start it, or point the page at it: `API_URL=http://127.0.0.1:8001 npm --prefix frontend run dev`. |
| ClickHouse calls fail to connect | `CLICKHOUSE_HOST` must be the bare host, and the port must be the HTTPS port, 8443. |

## Limits to know about

- **Run it locally unless the login is on.** With the login off, which is the default, the API has no authentication, and anyone who can reach it can read the sandbox files and start runs. See [Turning on the login](#turning-on-the-login).
- **The method is the agent's instruction, not a lock.** The code stops accusations and checks that a case's documents exist. It does not stop a document request made out of order.
- **One run per chat at a time.** A run lives in the API process that started it and ends if that process stops.
- **Only the latest run's event log is kept.** Earlier turns are replayed from the saved conversation, without timings.

## License

MIT. See [LICENSE](LICENSE).
