import type { TimeRange } from "./params.ts";

/** Result entry returned by SearXNG. */
export interface SearxResult {
  /** Result URL. */
  url?: string;
  /** Result title. */
  title?: string;
  /** Result snippet. */
  content?: string;
  /** Engine that produced the result when engines is absent. */
  engine?: string;
  /** Engines that produced the result. */
  engines?: string[];
  /** Publication date reported by SearXNG. */
  publishedDate?: string | null;
}

/** JSON payload returned by SearXNG. */
export interface SearxResponse {
  /** Result entries. */
  results?: SearxResult[];
  /** Engine names paired with their failure reasons. */
  unresponsive_engines?: Array<[string, string]>;
}

/** Details attached to web_search tool results. */
export interface SearchDetails {
  /** Trimmed search query. */
  query: string;
  /** Requested result page, 1-based. */
  page: number;
  /** Number of results returned on this page. */
  returned: number;
  /** Whether results may exist on a later page. */
  possiblyMore?: boolean;
  /** SearXNG request URL. */
  url?: string;
  /** Whether the search was cancelled. */
  cancelled?: boolean;
}

/** Normalized web_search request after trimming and clamping. */
export interface SearchRequest {
  /** Trimmed, non-empty query. */
  query: string;
  /** Clamped 1-based page number. */
  page: number;
  /** Comma-separated categories. */
  categories: string;
  /** Optional language code. */
  language?: string;
  /** Optional time range. */
  timeRange?: TimeRange;
}

/** Collected results and engine failures for one search page. */
export interface SearchPage {
  /** Trimmed search query. */
  query: string;
  /** Clamped 1-based page number. */
  page: number;
  /** Deduplicated results on this page. */
  results: SearxResult[];
  /** Engine names paired with their failure reasons. */
  engineErrors: Array<[string, string]>;
}

/** Text formatted for the model plus pagination metadata. */
export interface FormattedResults {
  /** Formatted results text returned to the model. */
  text: string;
  /** Whether the page is full and a later page exists. */
  possiblyMore: boolean;
}
