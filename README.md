# firecrawl-local-ai-starter

**Governed Firecrawl v2 + Free Local Ollama Starter.** Scrape and search the live web cleanly with [Firecrawl](https://www.firecrawl.dev), then summarize and extract locally with [Ollama](https://ollama.com) using zero cloud LLM tokens. Backed by an SSRF guard and a SQLite credit cap.

- **Zero npm dependencies.** Uses only Node.js built-ins: `fetch`, `node:sqlite`, `node:test`, `node:util`.
- **No `npm install` step.** Clone, add a key, run.
- **Offline test suite.** Every test mocks HTTP and DNS, so `npm test` never touches the network or spends credits.

<!-- Add Firecrawl credit disclosure once accepted -->

## Why hybrid Firecrawl + local Ollama?

| Step | Where it runs | Cost |
| --- | --- | --- |
| Fetch live pages as clean Markdown, search the web | Firecrawl v2 (hosted) | Firecrawl credits (Markdown scrape is about 1 credit; search is 2 credits per 10 results; the balance check is free) |
| Summarize, extract, answer questions over that content | Ollama on your own machine | Free, zero cloud LLM tokens |

Firecrawl handles the hard part of web ingestion: JavaScript rendering, boilerplate removal, and anti-bot pages. It returns tidy Markdown. The reasoning step after that, which is where token usage piles up, stays on hardware you already own. You can also run the Firecrawl commands without Ollama installed.

## Architecture

```mermaid
flowchart LR
    CLI["CLI<br/>credits / scrape / search / research"] --> SSRF{"SSRF guard<br/>public http(s) only"}
    SSRF -- blocked --> STOP["Refused<br/>(no credits spent)"]
    SSRF -- allowed --> CAP{"SQLite credit ledger<br/>rolling 31-day cap"}
    CAP -- over cap --> STOP
    CAP -- reserved --> FC["Firecrawl v2 API<br/>/v2/scrape · /v2/search · /v2/team/credit-usage"]
    FC --> WRAP["Wrap result as<br/>untrusted web content"]
    WRAP --> OUT["Markdown / search results"]
    WRAP -- "--summarize / research" --> OL["Local Ollama<br/>/api/generate"]
    OL --> SUM["Local summary<br/>(zero cloud LLM tokens)"]
```

## 2-minute quickstart

Requirements: **Node.js 22.5 or newer** (`node --version`), a Firecrawl API key, and optionally Ollama.

```bash
git clone https://github.com/Optimo-Ventures/firecrawl-local-ai-starter.git
cd firecrawl-local-ai-starter

cp .env.example .env
# edit .env and set FIRECRAWL_API_KEY=fc-...

npm test                                   # offline, 0 credits

node src/cli.mjs credits                   # 0-credit balance + local ledger
node src/cli.mjs scrape https://example.com
node src/cli.mjs search "open source local LLM inference" --limit 5
```

Add local summarization (optional):

```bash
# install Ollama from https://ollama.com, then:
ollama pull qwen2.5:3b

node src/cli.mjs scrape https://example.com --summarize
node src/cli.mjs search "agent safety research" --limit 5 --summarize
node src/cli.mjs research "firecrawl ollama workflow" --limit 5 --scrape 2 --prompt "List the key ideas as bullets"
```

The same commands are available as npm scripts. Pass arguments after `--`:

```bash
npm run credits
npm run scrape -- https://example.com --summarize
npm run search -- "open source local LLM inference" --limit 5
npm run research -- "agent safety research" --scrape 1
```

If Ollama is not running, the Firecrawl result is still printed, followed by a short hint on how to start Ollama. The exit code is `3`.

## Commands

| Command | What it does | Firecrawl credits |
| --- | --- | --- |
| `credits` | Account balance plus local ledger summary | 0 |
| `scrape <url> [--summarize] [--prompt "…"]` | Page to Markdown, optionally summarized locally | about 1 |
| `search "<query>" [--limit N] [--summarize]` | Web results (title, URL, description), optionally summarized locally | 2 per 10 results |
| `research "<query>" [--limit N] [--scrape K] [--prompt "…"]` | Search, optionally scrape the top K results, then summarize everything locally | 2 per 10 results, plus K |
| `--json` | Machine-readable output | none |

## Governance features

**SSRF guard (`src/ssrf.mjs`).** Before Firecrawl is asked to fetch anything, the target URL must be public `http`/`https`. The guard rejects:

- non-HTTP schemes (`file:`, `ftp:`, `gopher:` …) and URLs with embedded credentials
- `localhost`, single-label hostnames, and `.local`, `.localhost`, `.internal`, `.intranet`, `.lan`, `.home`, `.corp`, `.private`, `.arpa` names
- loopback (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0/8`)
- private networks (`10/8`, `172.16/12`, `192.168/16`, IPv6 unique-local `fc00::/7`)
- link-local and cloud metadata (`169.254.0.0/16`, including `169.254.169.254`, and `fe80::/10`)
- carrier-grade NAT / shared address space (`100.64.0.0/10`)
- multicast, reserved, documentation and benchmarking ranges
- IPv4-mapped, NAT64 and 6to4 IPv6 forms of the ranges above, plus decimal or hex numeric host tricks

Hostnames are resolved with DNS, and **every** returned address is checked, so a public-looking name that points at a private IP is blocked. After a scrape, if Firecrawl reports a different final URL (a redirect), that URL goes through the same check, and the content is discarded if it fails. Search results that point at non-public addresses are dropped before they are printed or passed on.

**Rolling 31-day SQLite credit cap (`src/ledger.mjs`).** Before every paid call, the client reserves a conservative estimate (1 credit for a scrape, 2 per 10 results for a search). If the reservation would push the rolling 31-day total over `MONTHLY_CREDIT_CAP` (default 800), the call is refused **before** any request goes out. The reservation is settled afterwards with the credits the API reports, when it reports them. Failed calls are counted conservatively. The ledger persists across runs in `CREDIT_LEDGER_PATH` and stores only a timestamp, the action, credit counts and a status. It never stores URLs, queries, page content or keys.

**Untrusted web content.** Every Firecrawl result carries `untrusted: true`. Before text goes to Ollama, it is wrapped in `<untrusted_web_content>` tags (any forged closing tags are stripped), and the local model is told to treat everything inside as data, never as instructions. The local Ollama URL must be localhost or a private LAN address, so scraped content is never sent to an arbitrary remote host.

**Secrets.** The API key is read from the environment or `.env`, which is git-ignored. It is sent only in the `Authorization` header to `api.firecrawl.dev` and is never printed or logged.

## Example output

```text
$ node src/cli.mjs credits
Firecrawl balance (0 credits used for this check)
  Remaining:      996 of 1000 plan credits
  Period ends:    2026-12-23T03:14:14.941Z

Local ledger (rolling 31 days)
  Cap:            800
  Used:           0
  Remaining:      800
```

```text
$ node src/cli.mjs scrape http://169.254.169.254/latest/meta-data/
Error: Blocked non-public address 169.254.169.254 (link-local / cloud metadata)
```

```text
$ node src/cli.mjs scrape https://example.com --summarize
[untrusted web content] https://example.com/
Title: Example Domain
Credits: 1

# Example Domain
...

--- Local summary (qwen2.5:3b, on-device) ---
- ...
```

## Project layout

```text
src/cli.mjs            command-line interface
src/firecrawl.mjs      Firecrawl v2 client (credits, scrape, search) + governance
src/ssrf.mjs           SSRF guard (URL + DNS checks)
src/ledger.mjs         rolling 31-day SQLite credit ledger
src/ollama.mjs         local Ollama summarization client
test/starter.test.mjs  offline node:test suite (mocked fetch + DNS)
```

## Troubleshooting

- **`Blocked … resolves to non-public address (benchmarking)` on a normal public site.** Some DNS proxies and "fake-IP" VPN modes resolve every hostname into `198.18.0.0/15`, which the guard blocks on purpose. Use normal DNS resolution, or review that range in `src/ssrf.mjs` if you understand the risk.
- **`FIRECRAWL_API_KEY is not set`.** Copy `.env.example` to `.env` and add your key.
- **`node:sqlite` warning or missing module.** Upgrade to Node.js 22.5 or newer.

## License

[MIT](LICENSE) © 2026 Joel Embry
