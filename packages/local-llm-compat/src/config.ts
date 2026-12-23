import { execSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConfiguredProvider } from "./types.ts";

/** Reads a UTF-8 text file. */
export function defaultReadText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

/** Runs a command and returns its stdout. */
export function defaultRunCommand(command: string): string {
  return execSync(command, {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** Expands a literal, `$NAME`/`${NAME}` reference, or leading `!command`. */
export function expandConfigValue(
  raw: string,
  env: NodeJS.ProcessEnv,
  runCommand: (command: string) => string,
): string {
  if (raw.startsWith("!")) {
    try {
      return runCommand(raw.slice(1)).trim();
    } catch {
      return "";
    }
  }
  if (raw.startsWith("$")) {
    const wrapped = raw.startsWith("${") && raw.endsWith("}");
    const name = wrapped ? raw.slice(2, -1) : raw.slice(1);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return env[name] ?? "";
  }
  return raw;
}

/** Expands a provider's API key and returns undefined when the result is empty. */
export function expandApiKey(
  provider: ConfiguredProvider,
  env: NodeJS.ProcessEnv,
  runCommand: (command: string) => string,
): string | undefined {
  const value = expandConfigValue(provider.apiKey ?? "", env, runCommand);
  return value === "" ? undefined : value;
}

/** Reads provider entries from `<agentDir>/models.json`, returning an empty map on failure. */
export async function readProviders(
  agentDir: string,
  readTextFile: (path: string) => Promise<string>,
  debug: (message: string) => void,
): Promise<Map<string, ConfiguredProvider>> {
  const path = join(agentDir, "models.json");
  let text: string;
  try {
    text = await readTextFile(path);
  } catch (error) {
    debug(`models.json unreadable: ${String(error)}`);
    return new Map();
  }
  if (!text) return new Map();
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as {
      providers?: Record<string, ConfiguredProvider>;
    };
    return new Map(Object.entries(parsed.providers ?? {}));
  } catch (error) {
    debug(`models.json unreadable: ${String(error)}`);
    return new Map();
  }
}
