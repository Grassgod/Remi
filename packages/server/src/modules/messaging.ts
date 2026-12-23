import { LarkCliMessageProvider } from "../messaging/providers/lark-cli/index.js";
import type { ServerModule } from "./host.js";

export const larkCliModule: ServerModule = {
  id: "lark-cli",
  api: 1,
  contributes: {
    messageProvider: () => new LarkCliMessageProvider(),
  },
};

/** Shared by the standalone registry and the server without importing HTTP routers. */
export const builtinMessagingModules: readonly ServerModule[] = [larkCliModule];
