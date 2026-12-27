import { existsSync } from "node:fs";
import moduleApi from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { SHIM_PREFIX, SHIM_SOURCES, findGlobalDshNodeModulesSync } from "./dsh-loader-hook.mjs";

if (typeof moduleApi.registerHooks === "function") {
  const globalNm = findGlobalDshNodeModulesSync();
  const fakeParentUrl = globalNm ? pathToFileURL(join(globalNm, "__probe__.mjs")).href : null;
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (!specifier.startsWith("@deepseek-ai/")) throw err;
        if (fakeParentUrl && process.env.DSH_FORCE_TEST_SHIMS !== "1") {
          try {
            return nextResolve(specifier, { ...context, parentURL: fakeParentUrl });
          } catch {}
        }
        if (Object.hasOwn(SHIM_SOURCES, specifier)) {
          return { url: `${SHIM_PREFIX}${specifier}`, shortCircuit: true };
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url.startsWith(SHIM_PREFIX)) {
        const specifier = url.slice(SHIM_PREFIX.length);
        return {
          format: "module",
          source: SHIM_SOURCES[specifier],
          shortCircuit: true
        };
      }
      return nextLoad(url, context);
    }
  });
} else {
  moduleApi.register("./dsh-loader-hook.mjs", import.meta.url);
}
