import type { ExtensionContext, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { cols, cut, flatten } from "./format.ts";
import { baseLine, metricGroups, metricsLine } from "./layout.ts";
import { type FooterState, isInteractive } from "./state.ts";
import { type Segment, toneThemeColor } from "./types.ts";

/** A segment with a `bg` is a cell where two layers meet: the one on top in the foreground, the one under it in the background. */
const styleSegments = (segments: Segment[], theme: Theme): string => {
  const colors = theme.colors;
  return segments
    .map((s) => {
      const fg = toneThemeColor[s.tone];
      if (fg === undefined) return s.text;
      const bg = s.bg === undefined ? undefined : toneThemeColor[s.bg];
      return bg === undefined ? theme.fg(fg, s.text) : theme.style(s.text, { fg, bg: colors[bg] });
    })
    .join("");
};

const colorize = (segments: Segment[], theme: Theme, to?: number): string => {
  const text = styleSegments(segments, theme);
  const room = to === undefined ? 0 : to - cols(flatten(segments));
  return room > 0 ? `${text}${" ".repeat(room)}` : text;
};

/** What other extensions set with ctx.ui.setStatus(), on a line of its own above the rest. */
function statusLine(footerData: ReadonlyFooterDataProvider, width: number, theme: Theme): string | undefined {
  const texts = [...footerData.getExtensionStatuses().values()];
  if (texts.length === 0) return undefined;
  const text = texts
    .join(" ")
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
  return theme.fg("dim", cut(text, width));
}

/** pi's footer with the server's numbers in it: the metrics line, and below it path, context bar and model. */
class SteelFooter implements Component {
  private state: FooterState;
  private theme: Theme;
  private footerData: ReadonlyFooterDataProvider;
  private stopBranchChange: () => void;

  constructor(state: FooterState, theme: Theme, footerData: ReadonlyFooterDataProvider) {
    this.state = state;
    this.theme = theme;
    this.footerData = footerData;
    this.stopBranchChange = footerData.onBranchChange(() => state.paint(false));
  }

  render(width: number): readonly string[] {
    this.state.setWidth(width);
    const lines: string[] = [];
    const status = statusLine(this.footerData, width, this.theme);
    if (status !== undefined) lines.push(status);
    const identity = {
      width,
      cwd: this.state.cwdOf(),
      branch: this.footerData.getGitBranch(),
      model: this.state.modelOf(),
      thinking: this.state.thinkingOf(),
    };
    const v = this.state.view();
    if (v === undefined)
      return [
        ...lines,
        colorize(
          baseLine({
            ...identity,
            bar: { used: null, evaluating: 0, pending: 0, generating: 0, total: this.state.modelNCtx() },
          }),
          this.theme,
          width,
        ),
      ];
    lines.push(colorize(metricsLine(metricGroups(v.facts), width), this.theme));
    lines.push(
      colorize(
        baseLine({
          ...identity,
          bar: { used: v.used, evaluating: v.evaluating, pending: v.pending, generating: v.generating, total: v.total },
        }),
        this.theme,
        width,
      ),
    );
    return lines;
  }

  dispose(): void {
    this.stopBranchChange();
  }

  invalidate(): void {}
}

/** Take pi's footer while the model's server may be a supported engine, hand it back when it settles as not one. */
export function mountFooter(state: FooterState, ctx: ExtensionContext): void {
  // A background session has no footer, and its context dies with it, so it may not be remembered.
  if (!isInteractive(ctx)) return;
  state.bindContext(ctx);
  if (state.modelSupported())
    ctx.ui.setFooter((tui, theme, footerData) => {
      state.setTui(tui);
      return new SteelFooter(state, theme, footerData);
    });
  else ctx.ui.setFooter(undefined);
}
