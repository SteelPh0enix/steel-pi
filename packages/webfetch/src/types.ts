import type { Format } from "./params.ts";

/** Details attached to web_fetch and web_interact tool results. */
export interface FetchDetails {
  /** Action that produced the result. */
  action: string;
  /** Requested or resolved URL for the result. */
  url?: string;
  /** Final URL reported by the CLI when it differs from the request. */
  finalUrl?: string;
  /** HTTP status code reported by the CLI. */
  status?: number;
  /** Whether the result came from the rendered browser path. */
  rendered?: boolean;
  /** Body length before clipping. */
  chars?: number;
  /** Whether the returned body was clipped. */
  truncated?: boolean;
  /** Absolute path where the body was saved. */
  savedTo?: string;
  /** Whether the tool call was cancelled. */
  cancelled?: boolean;
  /** Error message attached to a non-throwing result. */
  error?: string;
}

/** Arguments for one fetch operation passed to fetchPage. */
export interface FetchRequest {
  /** Normalized URL to fetch. */
  url: string;
  /** Requested output format. */
  format: Format;
  /** Optional text filter for returned sections. */
  filter?: string;
  /** Optional text to wait for in rendered mode. */
  waitFor?: string;
  /** Cancellation signal for CLI calls. */
  signal?: AbortSignal;
}

/** JSON envelope returned by agent-browser with --json. */
export interface CliJson {
  /** Whether the CLI command succeeded. */
  success?: boolean;
  /** Error message reported by the CLI. */
  error?: string;
  /** Data payload for a successful read. */
  data?: {
    /** Text body returned by the CLI. */
    content?: string;
    /** HTTP status code. */
    status?: number;
    /** URL reported by the CLI. */
    url?: string;
    /** Final URL reported after redirects. */
    finalUrl?: string;
  };
}

/** Data payload from a successful CLI response. */
export type CliData = NonNullable<CliJson["data"]>;
