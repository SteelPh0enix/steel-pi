/** Creates a debug logger gated by `LOCAL_LLM_COMPAT_DEBUG=1`. */
export function createDebug(env: NodeJS.ProcessEnv, write: (text: string) => void): (message: string) => void {
  if (env.LOCAL_LLM_COMPAT_DEBUG !== "1") {
    return () => {};
  }
  return (message) => write(`local-llm-compat: ${message}\n`);
}
