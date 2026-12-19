import { readdirSync } from "node:fs";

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
