import { readdirSync } from "node:fs";
import { Minimatch } from "minimatch";

// TypeDoc 0.28.20 calls minimatch's removed private matchOne API; see
// https://github.com/TypeStrong/typedoc/issues/3150. Remove when the fix ships.
if (typeof Minimatch.prototype.matchOne !== "function") {
  const partialMatchers = new WeakMap();
  Minimatch.prototype.matchOne = function matchOne(file) {
    let partial = partialMatchers.get(this);
    if (!partial) {
      partial = new Minimatch(this.pattern, { partial: true, flipNegate: true });
      partialMatchers.set(this, partial);
    }
    return partial.match(file.join("/"));
  };
}

function packageSources() {
  return readdirSync("packages", { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      readdirSync(`packages/${entry.name}/src`, { withFileTypes: true })
        .filter((file) => file.isFile() && file.name.endsWith(".ts"))
        .map((file) => `packages/${entry.name}/src/${file.name}`),
    );
}

export default {
  name: "steel-pi",
  entryPoints: packageSources(),
  out: "generated/docs",
  readme: "none",
  excludeExternals: true,
  excludeInternal: true,
  treatValidationWarningsAsErrors: true,
  validation: {
    notDocumented: true,
  },
};
