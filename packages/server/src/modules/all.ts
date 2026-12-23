import type { FeishuBotRegistrationOptions } from "../feishu-bot/registration.js";
import { feishuModule } from "./feishu.js";
import { builtinMessagingModules } from "./messaging.js";
import type { ServerModule } from "./host.js";

/** The server build's composition root. A bot and an ingestion provider are independent. */
export function builtinServerModules(registrations?: FeishuBotRegistrationOptions): readonly ServerModule[] {
  return [feishuModule(registrations), ...builtinMessagingModules];
}
