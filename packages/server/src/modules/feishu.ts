import { registerFeishuBotRoutes } from "../api/routers/feishu-bot.js";
import { registerFeishuCompatRoutes } from "../api/routers/feishu-compat.js";
import { FeishuBotRegistrationService, type FeishuBotRegistrationOptions } from "../feishu-bot/registration.js";
import type { ServerModule } from "./host.js";

export function feishuModule(options?: FeishuBotRegistrationOptions): ServerModule {
  return {
    id: "feishu",
    api: 1,
    contributes: {
      routes(app, deps) {
        registerFeishuCompatRoutes(app, deps);
        registerFeishuBotRoutes(app, deps, new FeishuBotRegistrationService(options));
      },
    },
  };
}
