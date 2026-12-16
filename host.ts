import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { fetchAgyUsage } from "./agy-usage.ts";
import { collectLocalGeminiUsage } from "./collector.ts";
import { hostContract } from "./contract.ts";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    collectUsage: async ({ limits, force }) => {
      const agyUsage = await fetchAgyUsage({ force: force === true });
      return collectLocalGeminiUsage({ limits, agyUsage });
    },
  },
});
