import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { collectLocalGeminiUsage } from "./collector.ts";
import { hostContract } from "./contract.ts";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    collectUsage: async ({ limits }) => {
      return collectLocalGeminiUsage({ limits });
    },
  },
});
