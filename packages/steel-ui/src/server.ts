import { execSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENGINE_CAPS, type EngineCaps, type EngineKind, type Metrics, type Slot } from "./types.ts";

/** Timeout for one `/props` or `/v1/models` probe ask. */
export const PROBE_TIMEOUT_MS = 1500;

/** Per-request timeout for the `/slots` and `/metrics` polls; the probe has its own, `PROBE_TIMEOUT_MS`. */
export const FETCH_TIMEOUT_MS = 1500;

/**
 * Waits between the asks of one `/props` round. A root whose round ends without an answer is left unknown until the
 * next round, which `probeRoot` starts afresh on a new session or a model switch.
 */
export const PROBE_WAITS_MS = [2000, 5000, 15000, 30000, 60000];

/** `root|instance`, which is what both /metrics caches and the measured speeds are kept under. */
export function keyOf(r: { root: string; instance: string }): string {
  return `${r.root}|${r.instance}`;
}

/** The server root behind an inference baseUrl, `/v1` stripped. */
export function serverRoot(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

/** Which machine this is, short enough for a detail cell: `pc:51536`, `local:51536`. */
export function shortHost(root: string): string {
  try {
    const url = new URL(root);
    const loopback = ["localhost", "127.0.0.1", "0.0.0.0", "::1"].includes(url.hostname);
    const name = loopback ? "local" : (url.hostname.split(".").at(-1) ?? url.hostname);
    return url.port ? `${name}:${url.port}` : name;
  } catch {
    return root;
  }
}

/**
 * How models.json spells a value: `$NAME` or `${NAME}` is that variable of the environment, a leading `!` runs
 * the rest in a shell and its trimmed stdout is the value — pi reads keys the same way, which is what lets the
 * secret stay in a file outside git — and anything else is the value itself. A runner that fails yields `""`.
 */
export function expandValue(raw: string, env: NodeJS.ProcessEnv, runCommand: (command: string) => string): string {
  if (raw.startsWith("!")) {
    try {
      return runCommand(raw.slice(1)).trim();
    } catch {
      return "";
    }
  }
  const found = /^\$(?:\{(\w+)\}|(\w+))$/.exec(raw);
  const name = found?.[1] ?? found?.[2];
  return name === undefined ? raw : (env[name] ?? "");
}

/** The slot carrying our request: a processing one, else the busiest. Exact only with --parallel 1. */
export function pickSlot(slots: Slot[]): Slot | undefined {
  if (slots.length === 0) return undefined;
  return (
    slots.find((slot) => slot.is_processing) ??
    slots.reduce((a, b) => ((b.n_prompt_tokens ?? 0) > (a.n_prompt_tokens ?? 0) ? b : a))
  );
}

/** Dependencies of `createServerClient`; every field defaults to the real thing. */
export interface ServerClientDeps {
  /** Directory holding `models.json`; defaults to `$PI_CODING_AGENT_DIR` or `~/.pi/agent`. */
  agentDir?: string;
  /** Environment for API key expansion; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Fetch implementation used for probes and polls; defaults to global `fetch`. */
  fetch?: typeof fetch;
  /** File reader used for `models.json`; defaults to Node's `readFile`. */
  readTextFile?: (path: string) => Promise<string>;
  /** Command runner used for `!command` API keys; defaults to `execSync`. */
  runCommand?: (command: string) => string;
  /** Debug logger; defaults to silence. */
  debug?: (message: string) => void;
  /** Timer used for probe retries; defaults to global `setTimeout`. */
  setTimeout?: typeof setTimeout;
}

/** The server questions the footer asks, and the answers settled so far. */
export interface ServerClient {
  /**
   * One `/props` per server, off the request path: it decides polling, timings injection and whether to take the
   * footer at all. An answer — either way — is settled for good. A request that gets no usable reply says nothing
   * about what the server is, so nothing is kept from it and the question is asked again after a wait; while it is
   * outstanding the root is unknown, which holds everything but the probe itself back. Only a server that answers
   * stops being asked.
   */
  probeRoot(root: string, onAnswer: (kind: EngineKind | null) => void): void;
  /** The settled engine for `root`: a kind, `null` when settled unsupported, `undefined` while unknown. */
  engineOf(root: string): EngineKind | null | undefined;
  /** Whether `root` may be treated as supported: settled kinds and still-unknown roots yes, settled unsupported no. */
  isSupported(root: string | undefined): boolean;
  /** Capabilities of the settled engine behind `root`, or undefined while unknown or unsupported. */
  capsOf(root: string): EngineCaps | undefined;
  /** One `/slots` read; `undefined` means the server did not answer usefully this time. */
  fetchSlots(root: string, instance: string): Promise<Slot[] | undefined>;
  /** One scrape at a time; `undefined` means there is nothing new to show, and a server with no `/metrics` is never asked again. */
  scrapeMetrics(root: string, instance: string): Promise<Metrics | undefined>;
  /** Whether a `/metrics` scrape has ever succeeded for this `root|instance` key. */
  metricsSupported(key: string): boolean;
  /** The last successful scrape for this `root|instance` key. */
  shownMetrics(key: string): Metrics | undefined;
  /** Forget shown scrapes (not support flags or settled engines); called on reset. */
  clearShownMetrics(): void;
}

type PropsShape = { role?: string; model_alias?: string; chat_template_caps?: unknown };

const looksLikeLlama = (props: PropsShape): boolean =>
  props.role === "router" || typeof props.model_alias === "string" || props.chat_template_caps !== undefined;

function parseMetrics(text: string): Metrics {
  const value = (name: string): number | undefined => {
    const found = new RegExp(`^llamacpp:${name} (\\S+)$`, "m").exec(text);
    return found ? Number(found[1]) : undefined;
  };
  return {
    deferred: value("requests_deferred"),
    processing: value("requests_processing"),
    busy: value("n_busy_slots_per_decode"),
    accepted: value("spec_decode_num_accepted_tokens_total"),
    drafted: value("spec_decode_num_draft_tokens_total"),
    nmax: value("n_tokens_max"),
  };
}

/** Crucible's `/metrics` gauges, mapped onto the same shape as llama.cpp's. There is no busy-per-decode
 * equivalent, so `busy` stays undefined. */
function parseCrucibleMetrics(text: string): Metrics {
  const value = (name: string): number | undefined => {
    const found = new RegExp(`^crucible_${name} (\\S+)$`, "m").exec(text);
    return found ? Number(found[1]) : undefined;
  };
  // Only active and shared segments hold materialized tokens; cold, free and spilling pages do not.
  let kvPages = 0;
  for (const found of text.matchAll(/^crucible_kv_segment_pages\{[^}]*state="(?:active|shared)"[^}]*\} (\S+)$/gm))
    kvPages += Number(found[1]);
  const pageTokens = value("kv_page_tokens");
  return {
    deferred: value("queued_requests"),
    processing: value("active_requests"),
    accepted: value("draft_accepted_total"),
    drafted: value("draft_proposed_total"),
    nmax: value("context_tokens"),
    sessions: value("sessions"),
    kvTokens: pageTokens === undefined ? undefined : kvPages * pageTokens,
  };
}

const defaultRunCommand = (command: string): string =>
  execSync(command, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });

/**
 * Creates the server client: engine probing with settle-once semantics, models.json API keys, `/slots` polls and
 * `/metrics` scrapes. All caches live in the returned closure; nothing is module-global.
 */
export function createServerClient(deps: ServerClientDeps = {}): ServerClient {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const readTextFile = deps.readTextFile ?? ((path: string) => readFile(path, "utf8"));
  const debug = deps.debug ?? (() => {});
  const setTimeoutImpl = deps.setTimeout ?? setTimeout;

  let keysPromise: Promise<Map<string, string>> | undefined;
  const engines = new Map<string, EngineKind | null>();
  const probing = new Set<string>();
  const metricsSupport = new Map<string, boolean>();
  const metricsShown = new Map<string, Metrics>();
  let scraping = false;

  function ensureKeys(): Promise<Map<string, string>> {
    keysPromise ??= (async (): Promise<Map<string, string>> => {
      const map = new Map<string, string>();
      try {
        const dir = deps.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
        const text = (await readTextFile(join(dir, "models.json"))).replace(/^\uFEFF/, "");
        const providers = (
          JSON.parse(text) as {
            providers?: Record<string, { baseUrl?: string; apiKey?: string; models?: { baseUrl?: string }[] }>;
          }
        ).providers;
        for (const provider of Object.values(providers ?? {})) {
          const root = serverRoot(provider.baseUrl ?? provider.models?.[0]?.baseUrl ?? "");
          const key = expandValue(provider.apiKey ?? "", env, runCommand);
          if (root && key) map.set(root, key);
        }
      } catch (error) {
        debug(`models.json unreadable: ${error instanceof Error ? error.message : String(error)}`);
      }
      return map;
    })();
    return keysPromise;
  }

  async function authFor(url: string): Promise<Record<string, string> | undefined> {
    const keys = await ensureKeys();
    const found = [...keys].find(([root]) => url.startsWith(`${root}/`));
    return found ? { authorization: `Bearer ${found[1]}` } : undefined;
  }

  /**
   * Gufo serves llama.cpp's `/slots`, `/metrics` and `prompt_progress`/`timings`, but its `/props` is a stub that
   * demands a `?model=` and carries none of the llama.cpp fields, so it names itself in `/v1/models`
   * (`owned_by: "gufo"`) — as does Crucible (`owned_by: "crucible"`). This is the one place the probe looks when
   * `/props` did not answer like llama.cpp. A throw means the model list did not answer, which is not an answer
   * about the server.
   */
  async function modelsFallback(root: string): Promise<EngineKind | null> {
    const url = `${root}/v1/models`;
    const response = await fetchImpl(url, {
      headers: await authFor(url),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: { id?: unknown; owned_by?: string }[] };
    const data = body.data ?? [];
    if (data.some((model) => model.owned_by === "gufo")) return "gufo";
    if (data.some((model) => model.owned_by === "crucible" && typeof model.id === "string")) return "crucible";
    return null;
  }

  function probeRoot(root: string, onAnswer: (kind: EngineKind | null) => void): void {
    if (engines.has(root) || probing.has(root)) return;
    const ask = (waits: number[]): void => {
      probing.add(root);
      const url = `${root}/props`;
      void (async (): Promise<EngineKind | null> => {
        const response = await fetchImpl(url, {
          headers: await authFor(url),
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (response.ok) {
          const props = (await response.json()) as PropsShape;
          return looksLikeLlama(props) ? "llama.cpp" : null;
        }
        // Gufo answers /props without a ?model= with 400 missing_model and is compatible; a server that answered
        // with a body and no llama.cpp field is something else, and is not asked again.
        return modelsFallback(root);
      })()
        .then((answer) => {
          probing.delete(root);
          engines.set(root, answer);
          debug(`${root}: engine=${answer ?? "unsupported"}`);
          onAnswer(answer);
        })
        .catch((error: unknown) => {
          const [wait, ...rest] = waits;
          const why = error instanceof Error ? error.message : String(error);
          if (wait === undefined) {
            // Out of asks: the root stays unknown, and the next session or model switch starts a fresh round.
            probing.delete(root);
            return void debug(`${root}: no answer (${why}), left unknown`);
          }
          debug(`${root}: no answer (${why}), asking again in ${wait / 1000}s`);
          // Unreferenced, so a retry still owed never keeps pi running a moment past what it was asked to do.
          const handle: unknown = setTimeoutImpl(ask, wait, rest);
          if (handle !== null && typeof handle === "object" && "unref" in handle && typeof handle.unref === "function")
            handle.unref();
        });
    };
    ask(PROBE_WAITS_MS);
  }

  async function fetchSlots(root: string, instance: string): Promise<Slot[] | undefined> {
    try {
      const url = `${root}/slots?${new URLSearchParams({ model: instance })}`;
      const response = await fetchImpl(url, {
        headers: await authFor(url),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) return undefined;
      return (await response.json()) as Slot[];
    } catch (error) {
      debug(`/slots: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * autoload=false is required: on a router /metrics is proxied per model and a plain read would load the
   * instance. The rate gauges are not read at all, since every scrape resets the buckets behind them.
   */
  async function fetchMetrics(root: string, instance: string): Promise<Metrics | "off" | undefined> {
    try {
      if (engines.get(root) === "crucible") {
        // Crucible reports the one loaded instance at plain /metrics: no per-model proxying to autoload
        // against, and no 501-means-absent convention — a failed scrape is just retried next time.
        const url = `${root}/metrics`;
        const response = await fetchImpl(url, {
          headers: await authFor(url),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        return response.ok ? parseCrucibleMetrics(await response.text()) : undefined;
      }
      const url = `${root}/metrics?${new URLSearchParams({ model: instance, autoload: "false" })}`;
      const response = await fetchImpl(url, {
        headers: await authFor(url),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (response.ok) return parseMetrics(await response.text());
      // 501 "Start it with --metrics" is the only answer that means there is no /metrics; anything else, including a
      // router refusing to speak for an instance that is not loaded, is worth asking about again.
      return response.status === 501 && /does not support metrics/i.test(await response.text()) ? "off" : undefined;
    } catch {
      return undefined;
    }
  }

  async function scrapeMetrics(root: string, instance: string): Promise<Metrics | undefined> {
    const key = keyOf({ root, instance });
    if (scraping || metricsSupport.get(key) === false) return undefined;
    scraping = true;
    try {
      const result = await fetchMetrics(root, instance);
      if (result === "off") {
        metricsSupport.set(key, false);
        debug(`${key}: no /metrics`);
        return undefined;
      }
      if (!result) return undefined; // cold instance or a hiccup: ask again next time
      metricsSupport.set(key, true);
      metricsShown.set(key, result);
      return result;
    } finally {
      scraping = false;
    }
  }

  return {
    probeRoot,
    engineOf: (root) => engines.get(root),
    isSupported: (root) => (root === undefined ? false : engines.get(root) !== null),
    capsOf: (root) => {
      const kind = engines.get(root);
      return kind ? ENGINE_CAPS[kind] : undefined;
    },
    fetchSlots,
    scrapeMetrics,
    metricsSupported: (key) => metricsSupport.get(key) === true,
    shownMetrics: (key) => metricsShown.get(key),
    clearShownMetrics: () => metricsShown.clear(),
  };
}
