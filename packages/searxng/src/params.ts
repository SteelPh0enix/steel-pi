import { Type } from "typebox";

/** Highest page number accepted by web_search. */
export const MAX_PAGE = 10;

/** Allowed time ranges for web_search. */
export const timeRangeSchema = Type.Union(
  [Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")],
  { description: "Restrict results to the last day, week, month or year" },
);

/** TypeBox schema for web_search parameters. */
export const searchParameters = Type.Object({
  /** Search query. */
  query: Type.String({ description: "Search query" }),
  /** Result page, 1-based. */
  page: Type.Optional(
    Type.Number({
      description: `Result page, 1-based (1 request per page, max ${MAX_PAGE}); default: 1`,
      minimum: 1,
      maximum: MAX_PAGE,
    }),
  ),
  /** Comma-separated SearXNG categories. */
  categories: Type.Optional(
    Type.String({
      description: "Comma-separated SearXNG categories (general, news, it, images, videos, ...); default: general",
    }),
  ),
  /** Result language code. */
  language: Type.Optional(
    Type.String({ description: "Result language code (en, pl, de, ...); default: instance default" }),
  ),
  /** Restrict results to the last day, week, month or year. */
  time_range: Type.Optional(timeRangeSchema),
});

/** Time range accepted by web_search. */
export type TimeRange = Type.Static<typeof timeRangeSchema>;
/** Parsed parameters for web_search. */
export type SearchParams = Type.Static<typeof searchParameters>;
