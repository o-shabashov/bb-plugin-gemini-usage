import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { fetchAgyUsageResult } from "./agy-usage.ts";
import { collectLocalGeminiUsage } from "./collector.ts";
import { hostContract } from "./contract.ts";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    collectUsage: async ({ limits, force }) => {
      const agyResult = await fetchAgyUsageResult({ force: force === true });
      if (!agyResult.ok) {
        return {
          observedAt: Date.now(),
          scannedFiles: 0,
          source: "agy" as const,
          error: agyResult.error,
          pools: [],
          tiers: [],
        };
      }
      return {
        ...collectLocalGeminiUsage({ limits, agyUsage: agyResult.snapshot }),
        error: null,
      };
    },
  },
});
