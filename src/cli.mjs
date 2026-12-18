#!/usr/bin/env node
// firecrawl-local-ai-starter CLI
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CreditLedger } from "./ledger.mjs";
import { FirecrawlClient } from "./firecrawl.mjs";
import { OllamaClient, DEFAULT_OLLAMA_URL, DEFAULT_OLLAMA_MODEL } from "./ollama.mjs";

export const HELP = 'firecrawl-local-ai-starter - governed Firecrawl v2 + free local Ollama\n' +
'\n' +
'Usage:\n' +
'  node src/cli.mjs credits                                  0-credit Firecrawl balance + local ledger\n' +
'  node src/cli.mjs scrape <url> [--summarize] [--prompt "…"] Scrape a public page to markdown (~1 credit)\n' +
'  node src/cli.mjs search "<query>" [--limit N] [--summarize]\n' +
'                                                            Search the web (2 credits per 10 results)\n' +
'  node src/cli.mjs research "<query>" [--limit N] [--scrape K] [--prompt "…"]\n' +
'                                                            Search, optionally scrape top K results, summarize locally\n' +
'  node src/cli.mjs --help\n' +
'\n' +
'Options:\n' +
'  --summarize        Hand the result to local Ollama (zero cloud LLM tokens)\n' +
'  --prompt "…"       Custom instruction for the local model\n' +
'  --limit N          Search results to request, 1-20 (default 5)\n' +
'  --scrape K         research only: scrape the top K results before summarizing (K extra credits)\n' +
'  --json             Print machine-readable JSON\n' +
'  -h, --help         Show this help\n' +
'\n' +
'Config (environment or .env): FIRECRAWL_API_KEY, OLLAMA_BASE_URL, OLLAMA_MODEL,\n' +
'MONTHLY_CREDIT_CAP, CREDIT_LEDGER_PATH\n';

function loadDotEnv() {
  const p = resolve(process.cwd(), ".env");
  if (existsSync(p) && typeof process.loadEnvFile === "function") {
    try { process.loadEnvFile(p); } catch {}
  }
}

export function readConfig(env = process.env) {
  const cap = env.MONTHLY_CREDIT_CAP === undefined || env.MONTHLY_CREDIT_CAP === "" ? 800 : Number(env.MONTHLY_CREDIT_CAP);
  if (!Number.isFinite(cap) || cap < 0) throw new Error("MONTHLY_CREDIT_CAP must be a non-negative number");
  return {
    apiKey: env.FIRECRAWL_API_KEY || "",
    ollamaUrl: env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_URL,
    ollamaModel: env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL,
    cap,
    ledgerPath: env.CREDIT_LEDGER_PATH || ".firecrawl-ledger.sqlite",
  };
}

function intOpt(v, def, min, max, name) {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error("--" + name + " must be an integer from " + min + " to " + max);
  return n;
}

/**
 * Run the CLI. Dependencies are injectable so tests never touch the network.
 * @returns {Promise<number>} exit code
 */
export async function run(argv, deps = {}) {
  const out = deps.stdout ?? ((s) => process.stdout.write(s));
  const err = deps.stderr ?? ((s) => process.stderr.write(s));
  if (!deps.env) loadDotEnv();
  const env = deps.env ?? process.env;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        summarize: { type: "boolean" },
        prompt: { type: "string" },
        limit: { type: "string" },
        scrape: { type: "string" },
        json: { type: "boolean" },
      },
    });
  } catch (e) {
    err("Error: " + e.message + "\n\n" + HELP);
    return 2;
  }
  const { values, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd || cmd === "help") {
    out(HELP);
    return 0;
  }

  let ledger;
  try {
    const cfg = readConfig(env);
    ledger = (deps.ledgerFactory ?? ((c) => new CreditLedger({ path: c.ledgerPath, cap: c.cap })))(cfg);
    const fc = deps.firecrawl ?? new FirecrawlClient({ apiKey: cfg.apiKey, ledger, fetch: deps.fetch, lookup: deps.lookup });
    const ollama = deps.ollama ?? new OllamaClient({ baseUrl: cfg.ollamaUrl, model: cfg.ollamaModel, fetch: deps.fetch });
    const emit = (obj, text) => out(values.json ? JSON.stringify(obj, null, 2) + "\n" : text);

    const localSummary = async (text) => {
      try {
        const s = await ollama.summarize(text, values.prompt);
        return { ok: true, ...s };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    };

    switch (cmd) {
      case "credits": {
        const bal = await fc.getCredits();
        const led = ledger.summary();
        emit({ firecrawl: bal, ledger: led },
          "Firecrawl balance (0 credits used for this check)\n" +
          "  Remaining:      " + fmt(bal.remainingCredits) + (bal.planCredits != null ? " of " + bal.planCredits + " plan credits" : "") + "\n" +
          (bal.billingPeriodEnd ? "  Period ends:    " + bal.billingPeriodEnd + "\n" : "") +
          "\nLocal ledger (rolling " + led.windowDays + " days)\n" +
          "  Cap:            " + led.cap + "\n" +
          "  Used:           " + led.used + "\n" +
          "  Remaining:      " + led.remaining + "\n" +
          led.byAction.map((a) => "  " + a.action.padEnd(15) + " " + a.calls + " call(s), " + a.credits + " credit(s)").join("\n") +
          (led.byAction.length ? "\n" : ""));
        return 0;
      }

      case "scrape": {
        const url = rest[0];
        if (!url) { err("Error: scrape needs a URL\n\n" + HELP); return 2; }
        const r = await fc.scrapeUrl(url);
        const result = { ...r };
        if (values.summarize) result.localSummary = await localSummary(r.markdown);
        let text = "[untrusted web content] " + r.url + "\n" + (r.title ? "Title: " + r.title + "\n" : "") +
          "Credits: " + r.creditsCharged + "\n\n" + r.markdown.trim() + "\n";
        if (result.localSummary) text += formatSummary(result.localSummary);
        emit(result, text);
        return result.localSummary && !result.localSummary.ok ? 3 : 0;
      }

      case "search":
      case "research": {
        const query = rest.join(" ");
        if (!query.trim()) { err("Error: " + cmd + " needs a query\n\n" + HELP); return 2; }
        const limit = intOpt(values.limit, cmd === "research" ? 5 : 5, 1, 20, "limit");
        const s = await fc.searchWeb(query, limit);
        const result = { ...s };
        let corpus = s.results.map((r, i) => (i + 1) + ". " + r.title + "\n   " + r.url + "\n   " + r.description).join("\n");

        if (cmd === "research") {
          const k = intOpt(values.scrape, 0, 0, 5, "scrape");
          result.pages = [];
          for (const r of s.results.slice(0, k)) {
            try {
              const p = await fc.scrapeUrl(r.url);
              result.pages.push({ url: p.url, title: p.title, markdown: p.markdown, creditsCharged: p.creditsCharged });
            } catch (e) {
              result.pages.push({ url: r.url, error: e.message });
            }
          }
          const pages = result.pages.filter((p) => p.markdown).map((p) => "## " + (p.title || p.url) + "\n" + p.url + "\n" + p.markdown).join("\n\n");
          if (pages) corpus += "\n\n" + pages;
          result.localSummary = await localSummary(corpus);
        } else if (values.summarize) {
          result.localSummary = await localSummary(corpus);
        }

        let text = "[untrusted web content] search: " + s.query + "\nCredits: " + s.creditsCharged +
          (s.droppedNonPublic ? "  (dropped " + s.droppedNonPublic + " non-public result(s))" : "") + "\n\n" + (corpus.split("\n\n## ")[0] || "(no results)") + "\n";
        if (result.pages?.length) {
          text += "\nScraped pages:\n" + result.pages.map((p) => "  - " + p.url + (p.error ? "  [skipped: " + p.error + "]" : "  (" + p.markdown.length + " chars)")).join("\n") + "\n";
        }
        if (result.localSummary) text += formatSummary(result.localSummary);
        emit(result, text);
        return result.localSummary && !result.localSummary.ok ? 3 : 0;
      }

      default:
        err("Error: unknown command '" + cmd + "'\n\n" + HELP);
        return 2;
    }
  } catch (e) {
    err("Error: " + e.message + "\n");
    return 1;
  } finally {
    try { ledger?.close(); } catch {}
  }
}

function fmt(v) { return v == null ? "unknown" : String(v); }

function formatSummary(s) {
  if (!s.ok) return "\n--- Local summary unavailable ---\n" + s.error + "\n";
  return "\n--- Local summary (" + s.model + ", on-device) ---\n" + s.summary + "\n";
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
