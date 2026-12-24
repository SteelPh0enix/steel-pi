import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDebug } from "../../src/debug.ts";
import {
  createServerClient,
  expandValue,
  keyOf,
  PROBE_WAITS_MS,
  pickSlot,
  type ServerClient,
  type ServerClientDeps,
  serverRoot,
  shortHost,
} from "../../src/server.ts";
import type { Slot } from "../../src/types.ts";

interface FetchCall {
  url: string;
  headers: Record<string, string> | undefined;
}

// The repo's lib predates Promise.withResolvers, so deferreds are spelled out.
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = async (): Promise<void> => {
  const { promise, resolve } = deferred<void>();
  setImmediate(resolve);
  await promise;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function recordingFetch(handler: (url: string) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: init?.headers as Record<string, string> | undefined });
    return handler(url);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

class ManualTimers {
  queue: { fn: (...args: unknown[]) => void; ms: number; args: unknown[]; unrefCalled: boolean }[] = [];
  setTimeout = ((fn: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    const entry = { fn, ms, args, unrefCalled: false };
    this.queue.push(entry);
    return {
      unref: () => {
        entry.unrefCalled = true;
      },
    };
  }) as unknown as typeof setTimeout;

  fireNext(): void {
    const entry = this.queue.shift();
    assert.ok(entry, "no scheduled retry");
    entry.fn(...entry.args);
  }
}

function clientWith(
  fetchImpl: typeof fetch,
  overrides: Partial<ServerClientDeps> = {},
): { client: ServerClient; debugLines: string[] } {
  const debugLines: string[] = [];
  const client = createServerClient({
    fetch: fetchImpl,
    env: {},
    readTextFile: async () => {
      throw new Error("no models.json");
    },
    runCommand: () => "cmd-key",
    debug: (message) => {
      debugLines.push(message);
    },
    ...overrides,
  });
  return { client, debugLines };
}

const LLAMA_PROPS = { role: "router", model_alias: "qwen", chat_template_caps: {} };

/**
 * GIVEN a /props answer carrying llama.cpp fields,
 *
 * WHEN probeRoot runs,
 *
 * THEN the root settles as llama.cpp with every capability, AND the settle callback fires once with the kind.
 */
test("probe settles llama.cpp from /props shape", async () => {
  const { fetchImpl, calls } = recordingFetch(() => json(LLAMA_PROPS));
  const { client, debugLines } = clientWith(fetchImpl);
  const answers: unknown[] = [];
  client.probeRoot("http://127.0.0.1:4001", (kind) => answers.push(kind));
  await flush();
  assert.equal(client.engineOf("http://127.0.0.1:4001"), "llama.cpp");
  assert.deepEqual(client.capsOf("http://127.0.0.1:4001"), { slots: true, metrics: true, injectTimings: true });
  assert.equal(client.isSupported("http://127.0.0.1:4001"), true);
  assert.deepEqual(answers, ["llama.cpp"]);
  assert.deepEqual(
    calls.map((c) => c.url),
    ["http://127.0.0.1:4001/props"],
  );
  assert.ok(debugLines.some((line) => line.includes("engine=llama.cpp")));
});

/**
 * GIVEN a /props answer with none of the llama.cpp fields,
 *
 * WHEN probeRoot runs,
 *
 * THEN the root settles unsupported without ever asking /v1/models, AND isSupported and capsOf say so.
 */
test("probe settles unsupported on an ok non-llama /props", async () => {
  const timers = new ManualTimers();
  const { fetchImpl, calls } = recordingFetch(() => json({}));
  const { client } = clientWith(fetchImpl, { setTimeout: timers.setTimeout });
  const answers: unknown[] = [];
  client.probeRoot("http://127.0.0.1:4004", (kind) => answers.push(kind));
  await flush();
  assert.equal(client.engineOf("http://127.0.0.1:4004"), null);
  assert.equal(client.isSupported("http://127.0.0.1:4004"), false);
  assert.equal(client.capsOf("http://127.0.0.1:4004"), undefined);
  assert.deepEqual(answers, [null]);
  assert.deepEqual(
    calls.map((c) => c.url),
    ["http://127.0.0.1:4004/props"],
  );
  assert.equal(timers.queue.length, 0);
});

/**
 * GIVEN /props answering 400 and /v1/models naming gufo or crucible in owned_by,
 *
 * WHEN probeRoot runs,
 *
 * THEN it settles as that engine with that engine's capabilities.
 */
test("probe falls back to /v1/models for gufo and crucible", async () => {
  const gufo = recordingFetch((url) =>
    url.endsWith("/props") ? json({ error: "missing_model" }, 400) : json({ data: [{ id: "qwen", owned_by: "gufo" }] }),
  );
  const gufoClient = clientWith(gufo.fetchImpl).client;
  gufoClient.probeRoot("http://127.0.0.1:4002", () => {});
  await flush();
  assert.equal(gufoClient.engineOf("http://127.0.0.1:4002"), "gufo");
  assert.deepEqual(gufoClient.capsOf("http://127.0.0.1:4002"), { slots: true, metrics: true, injectTimings: true });

  const crucible = recordingFetch((url) =>
    url.endsWith("/props")
      ? json({ error: "nope" }, 400)
      : json({ data: [{ id: "model-a", owned_by: "crucible", max_model_len: 131072 }] }),
  );
  const crucibleClient = clientWith(crucible.fetchImpl).client;
  crucibleClient.probeRoot("http://127.0.0.1:4003", () => {});
  await flush();
  assert.equal(crucibleClient.engineOf("http://127.0.0.1:4003"), "crucible");
  assert.deepEqual(crucibleClient.capsOf("http://127.0.0.1:4003"), {
    slots: false,
    metrics: true,
    injectTimings: false,
  });
  assert.equal(crucibleClient.isSupported("http://127.0.0.1:4003"), true);
});

/**
 * GIVEN /props 400 with a model list that is no engine's, a crucible entry without a string id, or a failing model list,
 *
 * WHEN probeRoot runs,
 *
 * THEN the root settles unsupported with no retry scheduled.
 */
test("probe settles unsupported when /v1/models names no engine", async () => {
  const cases: { name: string; models: () => Response }[] = [
    { name: "other owner", models: () => json({ data: [{ id: "x", owned_by: "someone-else" }] }) },
    { name: "crucible without string id", models: () => json({ data: [{ id: 42, owned_by: "crucible" }] }) },
    { name: "model list fails", models: () => json({ error: "down" }, 404) },
  ];
  for (const { name, models } of cases) {
    const timers = new ManualTimers();
    const { fetchImpl } = recordingFetch((url) => (url.endsWith("/props") ? json({}, 400) : models()));
    const { client } = clientWith(fetchImpl, { setTimeout: timers.setTimeout });
    client.probeRoot("http://127.0.0.1:4099", () => {});
    await flush();
    assert.equal(client.engineOf("http://127.0.0.1:4099"), null, name);
    assert.equal(timers.queue.length, 0, name);
  }
});

/**
 * GIVEN a server that never answers /props,
 *
 * WHEN probeRoot runs and the retry waits elapse on a manual clock,
 *
 * THEN the root stays unknown (optimistically supported) through every wait, AND a fresh round can start afterwards.
 */
test("probe retries on no answer and stays unknown", async () => {
  const timers = new ManualTimers();
  const { fetchImpl, calls } = recordingFetch(() => {
    throw new Error("connect refused");
  });
  const { client } = clientWith(fetchImpl, { setTimeout: timers.setTimeout });
  const answers: unknown[] = [];
  client.probeRoot("http://127.0.0.1:4005", (kind) => answers.push(kind));
  await flush();
  assert.equal(client.engineOf("http://127.0.0.1:4005"), undefined);
  assert.equal(client.isSupported("http://127.0.0.1:4005"), true);
  assert.equal(client.isSupported(undefined), false);
  assert.deepEqual(answers, []);
  for (const wait of PROBE_WAITS_MS) {
    assert.equal(timers.queue.length, 1);
    assert.equal(timers.queue[0]?.ms, wait);
    assert.equal(timers.queue[0]?.unrefCalled, true);
    timers.fireNext();
    await flush();
  }
  assert.equal(timers.queue.length, 0);
  assert.equal(client.engineOf("http://127.0.0.1:4005"), undefined);
  assert.deepEqual(answers, []);
  assert.equal(calls.filter((c) => c.url.endsWith("/props")).length, PROBE_WAITS_MS.length + 1);
  client.probeRoot("http://127.0.0.1:4005", () => {});
  await flush();
  assert.equal(calls.filter((c) => c.url.endsWith("/props")).length, PROBE_WAITS_MS.length + 2);
});

/**
 * GIVEN a root already probing or already settled,
 *
 * WHEN probeRoot is called again,
 *
 * THEN no further request goes out for it.
 */
test("probeRoot deduplicates probing and settled roots", async () => {
  const gate = deferred<Response>();
  const { fetchImpl, calls } = recordingFetch(() => gate.promise);
  const { client } = clientWith(fetchImpl);
  client.probeRoot("http://127.0.0.1:4001", () => {});
  client.probeRoot("http://127.0.0.1:4001", () => {});
  await flush();
  assert.equal(calls.length, 1);
  gate.resolve(json(LLAMA_PROPS));
  await flush();
  assert.equal(client.engineOf("http://127.0.0.1:4001"), "llama.cpp");
  client.probeRoot("http://127.0.0.1:4001", () => {});
  await flush();
  assert.equal(calls.length, 1);
});

/**
 * GIVEN models.json providers with literal, $VAR, ${VAR} and !command apiKeys,
 *
 * WHEN the client fetches slots from each provider root,
 *
 * THEN the expanded bearer key rides only on requests to its own root, AND models.json is read once.
 */
test("api keys expand per provider and ride only their root", async () => {
  const modelsJson = JSON.stringify({
    providers: {
      lit: { baseUrl: "http://127.0.0.1:1111/v1", apiKey: "literal-key" },
      envv: { baseUrl: "http://127.0.0.1:2222/v1", apiKey: "$MY_KEY" },
      envb: { baseUrl: "http://127.0.0.1:3333/v1", apiKey: "${MY_KEY2}" },
      cmd: { baseUrl: "http://127.0.0.1:4444/v1", apiKey: "!get-secret" },
      empty: { baseUrl: "http://127.0.0.1:5555/v1", apiKey: "$MISSING" },
      permodel: { models: [{ baseUrl: "http://127.0.0.1:6666/v1" }], apiKey: "model-key" },
    },
  });
  let reads = 0;
  const commands: string[] = [];
  const { fetchImpl, calls } = recordingFetch(() => json([]));
  const { client } = clientWith(fetchImpl, {
    env: { MY_KEY: "env-key", MY_KEY2: "env2-key" },
    readTextFile: async () => {
      reads += 1;
      return modelsJson;
    },
    runCommand: (command) => {
      commands.push(command);
      return "cmd-key\n";
    },
  });
  for (const port of [1111, 2222, 3333, 4444, 5555, 6666, 7777]) {
    await client.fetchSlots(`http://127.0.0.1:${port}`, "qwen");
  }
  const authAt = (port: number) =>
    calls.find((c) => c.url.startsWith(`http://127.0.0.1:${port}/`))?.headers?.authorization;
  assert.equal(authAt(1111), "Bearer literal-key");
  assert.equal(authAt(2222), "Bearer env-key");
  assert.equal(authAt(3333), "Bearer env2-key");
  assert.equal(authAt(4444), "Bearer cmd-key");
  assert.equal(authAt(5555), undefined);
  assert.equal(authAt(6666), "Bearer model-key");
  assert.equal(authAt(7777), undefined);
  assert.deepEqual(commands, ["get-secret"]);
  assert.equal(reads, 1);
});

/**
 * GIVEN models.json that cannot be read or cannot be parsed,
 *
 * WHEN the client first needs keys,
 *
 * THEN requests go out unauthenticated AND the failure is logged once.
 */
test("unreadable models.json means no keys, not no requests", async () => {
  for (const readTextFile of [
    async () => {
      throw new Error("ENOENT");
    },
    async () => "not json",
  ]) {
    const { fetchImpl, calls } = recordingFetch(() => json([]));
    const { client, debugLines } = clientWith(fetchImpl, { readTextFile });
    assert.deepEqual(await client.fetchSlots("http://127.0.0.1:1111", "qwen"), []);
    assert.equal(calls[0]?.headers, undefined);
    assert.ok(debugLines.some((line) => line.includes("models.json unreadable")));
  }
});

/**
 * GIVEN /slots answers of each kind,
 *
 * WHEN fetchSlots runs,
 *
 * THEN ok parses the array with the model query, AND failures return undefined with a debug line.
 */
test("fetchSlots parses answers and tolerates failures", async () => {
  const slots: Slot[] = [{ id: 0, n_ctx: 262144, is_processing: true }];
  const ok = recordingFetch(() => json(slots));
  const okClient = clientWith(ok.fetchImpl).client;
  assert.deepEqual(await okClient.fetchSlots("http://127.0.0.1:4001", "qwen"), slots);
  assert.equal(ok.calls[0]?.url, "http://127.0.0.1:4001/slots?model=qwen");

  const failing = recordingFetch(() => json({}, 500));
  assert.equal(await clientWith(failing.fetchImpl).client.fetchSlots("http://127.0.0.1:4001", "qwen"), undefined);

  const throwing = recordingFetch(() => {
    throw new Error("timeout");
  });
  const { client, debugLines } = clientWith(throwing.fetchImpl);
  assert.equal(await client.fetchSlots("http://127.0.0.1:4001", "qwen"), undefined);
  assert.ok(debugLines.some((line) => line.startsWith("/slots:")));
});

/**
 * GIVEN slot lists with processing and busy entries,
 *
 * WHEN pickSlot runs,
 *
 * THEN a processing slot wins, else the busiest, AND an empty list yields undefined.
 */
test("pickSlot prefers processing, then busiest", () => {
  assert.equal(pickSlot([]), undefined);
  const idle1: Slot = { id: 1, n_prompt_tokens: 9000 };
  const busy: Slot = { id: 2, n_prompt_tokens: 10, is_processing: true };
  const idle2: Slot = { id: 3, n_prompt_tokens: 5000 };
  assert.equal(pickSlot([idle1, busy, idle2]), busy);
  assert.equal(pickSlot([idle1, idle2]), idle1);
  assert.equal(pickSlot([idle2, idle1]), idle1);
});

/**
 * GIVEN a /metrics answer with the llamacpp gauges,
 *
 * WHEN scrapeMetrics runs,
 *
 * THEN the gauges parse, the support is remembered, AND clearShownMetrics forgets only the shown scrape.
 */
test("scrapeMetrics parses gauges and remembers support", async () => {
  const text = [
    "llamacpp:requests_deferred 3",
    "llamacpp:requests_processing 1",
    "llamacpp:n_busy_slots_per_decode 1.50",
    "llamacpp:spec_decode_num_accepted_tokens_total 120",
    "llamacpp:spec_decode_num_draft_tokens_total 200",
    "llamacpp:n_tokens_max 12000",
  ].join("\n");
  const { fetchImpl, calls } = recordingFetch(() => new Response(text, { status: 200 }));
  const { client } = clientWith(fetchImpl);
  const key = keyOf({ root: "http://127.0.0.1:4001", instance: "qwen" });
  assert.deepEqual(await client.scrapeMetrics("http://127.0.0.1:4001", "qwen"), {
    deferred: 3,
    processing: 1,
    busy: 1.5,
    accepted: 120,
    drafted: 200,
    nmax: 12000,
  });
  assert.ok(calls[0]?.url.includes("autoload=false"));
  assert.equal(client.metricsSupported(key), true);
  assert.deepEqual(client.shownMetrics(key), {
    deferred: 3,
    processing: 1,
    busy: 1.5,
    accepted: 120,
    drafted: 200,
    nmax: 12000,
  });
  client.clearShownMetrics();
  assert.equal(client.shownMetrics(key), undefined);
  assert.equal(client.metricsSupported(key), true);
});

/**
 * GIVEN /metrics answering 501 does-not-support, 501 other, and a slow success,
 *
 * WHEN scrapeMetrics runs,
 *
 * THEN only the does-not-support answer turns support off for good, AND a scrape in flight suppresses a second one.
 */
test("scrapeMetrics learns the off answer once and never doubles up", async () => {
  const off = recordingFetch(() => new Response("this server does not support metrics", { status: 501 }));
  const offClient = clientWith(off.fetchImpl).client;
  assert.equal(await offClient.scrapeMetrics("http://127.0.0.1:4001", "qwen"), undefined);
  assert.equal(await offClient.scrapeMetrics("http://127.0.0.1:4001", "qwen"), undefined);
  assert.equal(off.calls.length, 1);

  const other = recordingFetch(() => new Response("boom", { status: 501 }));
  const otherClient = clientWith(other.fetchImpl).client;
  assert.equal(await otherClient.scrapeMetrics("http://127.0.0.1:4001", "qwen"), undefined);
  assert.equal(await otherClient.scrapeMetrics("http://127.0.0.1:4001", "qwen"), undefined);
  assert.equal(other.calls.length, 2);

  const gate = deferred<Response>();
  const slow = recordingFetch(() => gate.promise);
  const slowClient = clientWith(slow.fetchImpl).client;
  const first = slowClient.scrapeMetrics("http://127.0.0.1:4001", "qwen");
  assert.equal(await slowClient.scrapeMetrics("http://127.0.0.1:4001", "qwen"), undefined);
  gate.resolve(new Response("llamacpp:n_tokens_max 5", { status: 200 }));
  assert.deepEqual(await first, {
    deferred: undefined,
    processing: undefined,
    busy: undefined,
    accepted: undefined,
    drafted: undefined,
    nmax: 5,
  });
  assert.equal(slow.calls.length, 1);
});

/**
 * GIVEN odd baseUrls, roots and models.json spellings,
 *
 * WHEN serverRoot, shortHost, keyOf and expandValue run,
 *
 * THEN roots strip /v1 and decorations, hosts shorten, AND values expand like pi reads them.
 */
test("pure helpers strip, shorten and expand", () => {
  assert.equal(serverRoot("http://127.0.0.1:4001/v1"), "http://127.0.0.1:4001");
  assert.equal(serverRoot("http://127.0.0.1:4001/v1/"), "http://127.0.0.1:4001");
  assert.equal(serverRoot("http://127.0.0.1:4001/"), "http://127.0.0.1:4001");
  assert.equal(serverRoot("http://127.0.0.1:4001/v1?x=1#frag"), "http://127.0.0.1:4001");
  assert.equal(serverRoot("not a url"), undefined);
  assert.equal(serverRoot("ftp://example.com"), undefined);
  assert.equal(serverRoot(""), undefined);
  assert.equal(shortHost("http://pc:51536"), "pc:51536");
  assert.equal(shortHost("http://127.0.0.1:8080"), "local:8080");
  assert.equal(shortHost("http://localhost"), "local");
  assert.equal(shortHost("https://api.example.com"), "com");
  assert.equal(shortHost("junk"), "junk");
  assert.equal(keyOf({ root: "http://a", instance: "m" }), "http://a|m");
  const env = { KEY: "value" };
  assert.equal(
    expandValue("literal", env, () => "unused"),
    "literal",
  );
  assert.equal(
    expandValue("$KEY", env, () => "unused"),
    "value",
  );
  assert.equal(
    expandValue("${KEY}", env, () => "unused"),
    "value",
  );
  assert.equal(
    expandValue("$MISSING", env, () => "unused"),
    "",
  );
  assert.equal(
    expandValue("$", env, () => "unused"),
    "$",
  );
  assert.equal(
    expandValue("!run-me", env, () => " out \n"),
    "out",
  );
  assert.equal(
    expandValue("!run-me", env, () => {
      throw new Error("nope");
    }),
    "",
  );
});

/**
 * GIVEN the debug env gate on and off,
 *
 * WHEN createDebug builds a logger and a message is logged,
 *
 * THEN the enabled logger writes the prefixed line AND the disabled one writes nothing.
 */
test("createDebug gates on STEEL_UI_DEBUG", () => {
  const lines: string[] = [];
  createDebug({ STEEL_UI_DEBUG: "1" }, (text) => lines.push(text))("hello");
  createDebug({}, (text) => lines.push(text))("silent");
  createDebug({ STEEL_UI_DEBUG: "0" }, (text) => lines.push(text))("also silent");
  assert.deepEqual(lines, ["steel-ui: hello\n"]);
});

/**
 * GIVEN a /props that fails once and answers llama.cpp on the retry,
 *
 * WHEN the first probe wait elapses on a manual clock,
 *
 * THEN the root settles as llama.cpp.
 */
test("probe settles on a later answer after a retry", async () => {
  const timers = new ManualTimers();
  let attempts = 0;
  const { fetchImpl } = recordingFetch(() => {
    attempts += 1;
    if (attempts === 1) throw new Error("still booting");
    return json(LLAMA_PROPS);
  });
  const { client } = clientWith(fetchImpl, { setTimeout: timers.setTimeout });
  client.probeRoot("http://127.0.0.1:4001", () => {});
  await flush();
  assert.equal(client.engineOf("http://127.0.0.1:4001"), undefined);
  timers.fireNext();
  await flush();
  assert.equal(client.engineOf("http://127.0.0.1:4001"), "llama.cpp");
});

/**
 * GIVEN /props 400 with a /v1/models that is ok but dataless, or whose body is not JSON,
 *
 * WHEN probeRoot runs,
 *
 * THEN the dataless answer settles unsupported, AND the unparsable one is treated as no answer and retried.
 */
test("probe handles dataless and unparsable model lists", async () => {
  const dataless = recordingFetch((url) => (url.endsWith("/props") ? json({}, 400) : json({})));
  const datalessClient = clientWith(dataless.fetchImpl).client;
  datalessClient.probeRoot("http://127.0.0.1:4098", () => {});
  await flush();
  assert.equal(datalessClient.engineOf("http://127.0.0.1:4098"), null);

  const timers = new ManualTimers();
  const garbage = recordingFetch((url) =>
    url.endsWith("/props") ? json({}, 400) : new Response("not json", { status: 200 }),
  );
  const garbageClient = clientWith(garbage.fetchImpl, { setTimeout: timers.setTimeout }).client;
  garbageClient.probeRoot("http://127.0.0.1:4098", () => {});
  await flush();
  assert.equal(garbageClient.engineOf("http://127.0.0.1:4098"), undefined);
  assert.equal(timers.queue.length, 1);
});

/**
 * GIVEN a fetch that throws during a scrape,
 *
 * WHEN scrapeMetrics runs,
 *
 * THEN it returns undefined and support stays unknown, so a later scrape may still succeed.
 */
test("scrapeMetrics tolerates a throwing fetch", async () => {
  const { fetchImpl, calls } = recordingFetch(() => {
    throw new Error("reset");
  });
  const { client } = clientWith(fetchImpl);
  assert.equal(await client.scrapeMetrics("http://127.0.0.1:4001", "qwen"), undefined);
  assert.equal(client.metricsSupported(keyOf({ root: "http://127.0.0.1:4001", instance: "qwen" })), false);
  assert.equal(await client.scrapeMetrics("http://127.0.0.1:4001", "qwen"), undefined);
  assert.equal(calls.length, 2);
});

/**
 * GIVEN a client built with no injected deps at all,
 *
 * WHEN it reads keys via $PI_CODING_AGENT_DIR and an !command apiKey, then fetches from a dead port,
 *
 * THEN the real reader and runner expand the key, AND the real fetch failure is tolerated as undefined slots.
 */
test("client defaults wire the real reader, runner, env dir and fetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "steel-ui-server-"));
  try {
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { p: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "!echo steel-ui-key" } } }),
    );
    const client = createServerClient({ env: { PI_CODING_AGENT_DIR: dir } });
    assert.equal(await client.fetchSlots("http://127.0.0.1:1", "qwen"), undefined);
    const client2 = createServerClient({ agentDir: dir, fetch: (async () => json([])) as typeof fetch });
    assert.deepEqual(await client2.fetchSlots("http://127.0.0.1:1", "qwen"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * GIVEN slots whose token counters are absent,
 *
 * WHEN pickSlot runs,
 *
 * THEN counters count as zero and the first of equals wins.
 */
test("pickSlot tolerates slots without token counters", () => {
  const a: Slot = { id: 1 };
  const b: Slot = { id: 2, n_prompt_tokens: 5 };
  const c: Slot = { id: 3 };
  assert.equal(pickSlot([a, b]), b);
  assert.equal(pickSlot([b, a]), b);
  assert.equal(pickSlot([a, c]), a);
});

/**
 * GIVEN models.json with providers lacking baseUrl, models or apiKey, and a file with no providers at all,
 *
 * WHEN the client first fetches,
 *
 * THEN no key is stored for them and requests go out unauthenticated without throwing.
 */
test("sparse providers yield no keys", async () => {
  const sparse = JSON.stringify({ providers: { empty: {}, noKey: { baseUrl: "http://127.0.0.1:1111/v1" } } });
  const first = recordingFetch(() => json([]));
  const firstClient = clientWith(first.fetchImpl, { readTextFile: async () => sparse }).client;
  assert.deepEqual(await firstClient.fetchSlots("http://127.0.0.1:1111", "qwen"), []);
  assert.equal(first.calls[0]?.headers, undefined);

  const second = recordingFetch(() => json([]));
  const secondClient = clientWith(second.fetchImpl, { readTextFile: async () => "{}" }).client;
  assert.deepEqual(await secondClient.fetchSlots("http://127.0.0.1:1111", "qwen"), []);
  assert.equal(second.calls[0]?.headers, undefined);
});

/**
 * GIVEN failures thrown as plain strings instead of Errors,
 *
 * WHEN models.json cannot be read and /props cannot be reached,
 *
 * THEN the debug line stringifies the first, AND the probe schedules a retry for the second.
 */
test("non-Error failures are stringified and retried", async () => {
  const unreadable = recordingFetch(() => json([]));
  const { client, debugLines } = clientWith(unreadable.fetchImpl, {
    readTextFile: async () => {
      throw "oops";
    },
  });
  assert.deepEqual(await client.fetchSlots("http://127.0.0.1:1111", "qwen"), []);
  assert.ok(debugLines.some((line) => line.includes("unreadable: oops")));

  const timers = new ManualTimers();
  const down = recordingFetch(() => {
    throw "down";
  });
  const downClient = clientWith(down.fetchImpl, { setTimeout: timers.setTimeout }).client;
  downClient.probeRoot("http://127.0.0.1:4005", () => {});
  await flush();
  assert.equal(downClient.engineOf("http://127.0.0.1:4005"), undefined);
  assert.equal(timers.queue.length, 1);
});

/**
 * GIVEN a settled crucible root whose /metrics carries crucible_* gauges,
 *
 * WHEN scrapeMetrics runs,
 *
 * THEN the plain /metrics URL (no model or autoload params) parses into the shared Metrics shape.
 */
test("scrapeMetrics parses crucible gauges from plain /metrics", async () => {
  let body = [
    "# HELP crucible_queued_requests Requests that wait in the input queue or the scheduler.",
    "crucible_queued_requests 3",
    "crucible_active_requests 1",
    "crucible_sessions 2",
    "crucible_kv_page_tokens 64",
    'crucible_kv_segment_pages{segment="default",state="active"} 80',
    'crucible_kv_segment_pages{segment="default",state="shared"} 8',
    'crucible_kv_segment_pages{segment="default",state="cold"} 1024',
    'crucible_kv_segment_pages{segment="default",state="free"} 5',
    "crucible_context_tokens 1048576",
    "crucible_draft_proposed_total 71007",
    "crucible_draft_accepted_total 57426",
    "crucible_requests_total 127",
  ].join("\n");
  const { fetchImpl, calls } = recordingFetch((url) => {
    if (url.endsWith("/props")) return json({ error: "nope" }, 400);
    if (url.endsWith("/v1/models")) return json({ data: [{ id: "model-a", owned_by: "crucible" }] });
    return new Response(body, { status: 200 });
  });
  const { client } = clientWith(fetchImpl);
  client.probeRoot("http://127.0.0.1:4003", () => {});
  await flush();
  assert.equal(client.engineOf("http://127.0.0.1:4003"), "crucible");
  const metrics = await client.scrapeMetrics("http://127.0.0.1:4003", "model-a");
  assert.deepEqual(metrics, {
    deferred: 3,
    processing: 1,
    accepted: 57426,
    drafted: 71007,
    nmax: 1048576,
    sessions: 2,
    kvTokens: 5632,
  });
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4003/metrics");
  body = "crucible_queued_requests 3";
  const bare = await client.scrapeMetrics("http://127.0.0.1:4003", "model-a");
  assert.equal(bare?.kvTokens, undefined);
  assert.equal(bare?.sessions, undefined);
});
