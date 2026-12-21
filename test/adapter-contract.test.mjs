/**
 * LlmAdapter contract, run against the built-in fake. Runtime shells
 * (ait-pi, a future ait-ds) import the same suite from
 * test/helpers/adapter-suite.mjs and run it against their adapter.
 */
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { runAdapterContractSuite } from "./helpers/adapter-suite.mjs";

runAdapterContractSuite([
  {
    id: "fake",
    make: async () => ({ adapter: createFakeAdapter({ delayMs: 40 }), sessionsDir: null }),
  },
]);
