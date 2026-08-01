/**
 * Hot reload — watches the metaprompts directory, system-prompt directory,
 * thinking-types directory, and config file for changes. When something
 * changes, calls the provided callback with the changed file path. The runner
 * picks up changes on the next cycle (not the current one).
 *
 * thinkingTypesDir is watched too because _reloadAssets reloads it — without
 * the watch, editing a thinking-type file alone would silently never apply
 * until some OTHER watched target changed (or a restart).
 *
 * Uses chokidar for cross-platform fs watching.
 */

import chokidar from "chokidar";

export function startHotReload({ config, configPath, onChange }) {
  const targets = [
    config.metapromptsDir,
    config.systemPromptDir,
    config.thinkingTypesDir,
    configPath,
  ].filter(Boolean);
  const watcher = chokidar.watch(targets, {
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
  });
  watcher.on("all", (event, path) => {
    onChange({ event, path });
  });
  return {
    stop() {
      return watcher.close();
    },
  };
}
