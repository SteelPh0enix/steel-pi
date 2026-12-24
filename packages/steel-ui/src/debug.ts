/** Creates a debug logger gated by `STEEL_UI_DEBUG=1`. */
export function createDebug(env: NodeJS.ProcessEnv, write: (text: string) => void): (message: string) => void {
  if (env.STEEL_UI_DEBUG !== "1") {
    return () => {};
  }
  return (message) => write(`steel-ui: ${message}\n`);
}
