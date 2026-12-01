import * as api from "./api";

let registered = false;

const testing = async (): Promise<Record<string, unknown>> => ({ ...await import("./api-testing") });

const PLUGIN_SPECIFIERS = ["orca/plugin", "orca2/plugin"] as const;
const PLUGIN_TESTING_SPECIFIERS = ["orca/plugin/testing", "orca2/plugin/testing"] as const;

export function registerPluginModules(): void {
  if (registered) return;
  registered = true;
  Bun.plugin({
    name: "orca-plugin-api",
    setup(build) {
      for (const specifier of PLUGIN_SPECIFIERS) build.module(specifier, () => ({ exports: { ...api }, loader: "object" }));
      build.module("orca/events", () => ({ exports: {}, loader: "object" }));
      build.module("orca/host", () => ({ exports: {}, loader: "object" }));
      for (const specifier of PLUGIN_TESTING_SPECIFIERS) build.module(specifier, async () => ({ exports: await testing(), loader: "object" }));
    },
  });
}
