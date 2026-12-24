import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/**
 * GIVEN the steel-ui package directory, AND ambient extensions disabled,
 *
 * WHEN DefaultResourceLoader reloads the package with no models.json present,
 *
 * THEN loading reports no errors and registers the one extension.
 */
test("pi loads steel-ui without errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "steel-ui-pi-"));
  try {
    const cwd = join(dir, "cwd");
    const agentDir = join(dir, "agent");
    mkdirSync(cwd);
    mkdirSync(agentDir);
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [packageRoot],
    });
    await loader.reload();
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
