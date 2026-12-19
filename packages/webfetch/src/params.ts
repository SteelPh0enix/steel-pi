import { Type } from "typebox";
import { MAX_CHARS_DEFAULT } from "./text.ts";

/** Allowed output formats for web_fetch. */
export const formatSchema = Type.Union([Type.Literal("text"), Type.Literal("html"), Type.Literal("outline")], {
  description: "text = readable text (default), html = raw response body, outline = heading outline",
});

/** Allowed fetch paths for web_fetch. */
export const modeSchema = Type.Union([Type.Literal("auto"), Type.Literal("http"), Type.Literal("browser")], {
  description: "auto = HTTP then browser on bot-wall (default), http = never render, browser = always render",
});

/** Allowed scroll directions for web_interact. */
export const directionSchema = Type.Union(
  [Type.Literal("up"), Type.Literal("down"), Type.Literal("left"), Type.Literal("right")],
  { description: "Scroll direction (default down)" },
);

/** Allowed actions for web_interact. */
export const actionSchema = Type.Union(
  [
    Type.Literal("goto"),
    Type.Literal("snapshot"),
    Type.Literal("click"),
    Type.Literal("fill"),
    Type.Literal("press"),
    Type.Literal("scroll"),
    Type.Literal("text"),
    Type.Literal("screenshot"),
    Type.Literal("close"),
  ],
  {
    description:
      "goto=navigate, snapshot=a11y tree with @refs, click/fill/press/scroll=act, text=read current page, screenshot=viewport image, close=release browser",
  },
);

/** TypeBox schema for web_fetch parameters. */
export const fetchParameters = Type.Object({
  /** URL to fetch. */
  url: Type.String({ description: "URL to fetch (https:// added when omitted)" }),
  /** Requested output format. */
  format: Type.Optional(formatSchema),
  /** Fetch path to use. */
  mode: Type.Optional(modeSchema),
  /** Keep sections matching this text. */
  filter: Type.Optional(Type.String({ description: "Return only sections matching this text" })),
  /** Wait for this text before reading in rendered mode. */
  wait_for: Type.Optional(
    Type.String({ description: "Rendered mode only: wait for this text to appear before reading" }),
  ),
  /** Maximum characters to return. */
  max_chars: Type.Optional(
    Type.Number({ description: `Truncate output at N characters (default ${MAX_CHARS_DEFAULT})` }),
  ),
  /** Write the body to this path and return a preview. */
  save_to: Type.Optional(Type.String({ description: "Write the result to this path instead of returning it in full" })),
});

/** TypeBox schema for web_interact parameters. */
export const interactParameters = Type.Object({
  /** Action to perform. */
  action: actionSchema,
  /** URL to open for goto. */
  url: Type.Optional(Type.String({ description: "URL for goto" })),
  /** Snapshot ref or CSS selector for click, fill, or screenshot. */
  target: Type.Optional(
    Type.String({ description: "Ref from snapshot (@e12) or CSS selector, for click/fill/screenshot" }),
  ),
  /** Text for fill or key name for press. */
  value: Type.Optional(Type.String({ description: "Text for fill, key name for press (e.g. Enter)" })),
  /** Scroll direction. */
  direction: Type.Optional(directionSchema),
  /** Scroll distance in pixels. */
  pixels: Type.Optional(Type.Number({ description: "Scroll amount in pixels (default 600)" })),
  /** Include link hrefs in snapshots. */
  urls: Type.Optional(Type.Boolean({ description: "snapshot: include link hrefs" })),
  /** Capture the full page in screenshots. */
  full_page: Type.Optional(Type.Boolean({ description: "screenshot: capture the whole page" })),
  /** Maximum characters to return. */
  max_chars: Type.Optional(
    Type.Number({ description: `Truncate returned text at N characters (default ${MAX_CHARS_DEFAULT})` }),
  ),
});

/** Output format accepted by web_fetch. */
export type Format = Type.Static<typeof formatSchema>;
/** Fetch mode accepted by web_fetch. */
export type FetchMode = Type.Static<typeof modeSchema>;
/** Scroll direction accepted by web_interact. */
export type ScrollDirection = Type.Static<typeof directionSchema>;
/** Action accepted by web_interact. */
export type InteractAction = Type.Static<typeof actionSchema>;
/** Parsed parameters for web_fetch. */
export type FetchParams = Type.Static<typeof fetchParameters>;
/** Parsed parameters for web_interact. */
export type InteractParams = Type.Static<typeof interactParameters>;
