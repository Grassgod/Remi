import type { Hono } from "hono";
import type { MessageProvider } from "@multiremi/contracts/messaging.js";
import { ModuleKernel, type BuiltinModule } from "@shared/module-kernel.js";
import type { RouterDeps } from "../api/routers/deps.js";
import { MessageProviderRegistry } from "../messaging/registry.js";

export type ModuleRouteDeps = Pick<RouterDeps, "store" | "messagingProviders">;

export interface ServerSlots {
  routes(app: Hono, deps: ModuleRouteDeps): void;
  messageProvider(): MessageProvider;
}

export type ServerModule = BuiltinModule<ServerSlots>;

export function serverKernel(modules: readonly ServerModule[]) {
  return new ModuleKernel<ServerSlots>(["routes", "messageProvider"], modules);
}

export function messageProvidersFor(kernel: ModuleKernel<ServerSlots>): MessageProviderRegistry {
  return new MessageProviderRegistry(kernel.hooks("messageProvider").map(create => create()));
}
