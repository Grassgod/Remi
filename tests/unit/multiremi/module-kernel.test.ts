import { afterEach, describe, expect, it } from "bun:test";
import { ModuleKernel, type BuiltinModule } from "@shared/module-kernel.js";
import { createMultiremiApp, startMultiremiServer } from "@multiremi/api.js";
import type { MultiremiDaemon } from "@multiremi/daemon.js";
import { MessageProviderRegistry, LarkCliMessageProvider } from "@multiremi/messaging/index.js";
import { feishuModule } from "@multiremi/modules/feishu.js";
import { larkCliModule } from "@multiremi/modules/messaging.js";
import type { ServerModule } from "@multiremi/modules/host.js";
import { builtinDaemonModules } from "../../../apps/remi/modules/all.js";
import { runWithDaemonModules, type DaemonModule } from "../../../apps/remi/modules/host.js";
import { createStore, resetMultiremiTestEnv } from "./helpers.js";

afterEach(resetMultiremiTestEnv);

describe("module kernel", () => {
  type Slots = { render(): string };
  const first = { id: "first", api: 1 as const, contributes: { render: () => "one" } };

  it("snapshots each assembly in order without calling factories", () => {
    let calls = 0;
    const second = { id: "second", api: 1 as const, contributes: { render: () => String(++calls) } };
    const kernel = new ModuleKernel<Slots>(["render"], [first, second]);
    second.contributes.render = () => "changed";
    expect(calls).toBe(0);
    expect(kernel.hooks("render").map(render => render())).toEqual(["one", "1"]);
    expect(new ModuleKernel<Slots>(["render"], []).hooks("render")).toEqual([]);
  });

  it("rejects invalid assemblies before any hook can run", () => {
    const assemble = (mod: unknown) => new ModuleKernel<Slots>(["render"], [first, mod as BuiltinModule<Slots>]);
    expect(() => assemble(first)).toThrow("Duplicate module");
    const other = { ...first, id: "second" };
    expect(() => assemble({ ...other, id: "bad id" })).toThrow("Invalid module id");
    expect(() => assemble({ ...other, api: 2 })).toThrow("Unsupported module API");
    expect(() => assemble({ ...other, contributes: {} })).toThrow("no contributions");
    expect(() => assemble({ ...other, contributes: { unknown() {} } })).toThrow("Unsupported slot");
    expect(() => assemble({ ...other, contributes: { render: 1 } })).toThrow("Invalid hook");
  });
});

describe("server module assembly", () => {
  const headers = { Authorization: "Bearer root-secret" };
  const base = "/api/workspaces/local";
  function appFor(modules?: readonly ServerModule[], messagingProviders?: MessageProviderRegistry) {
    const store = createStore();
    store.ensureLocalWorkspace();
    return createMultiremiApp({ store, modules, messagingProviders, authToken: "root-secret" });
  }

  for (const [label, modules, bot, ingestion] of [
    ["default", undefined, true, true],
    ["empty", [], false, false],
    ["bot only", [feishuModule()], true, false],
    ["ingestion only", [larkCliModule], false, true],
  ] as const) {
    it(`mounts the expected public routes and providers for ${label}`, async () => {
      const app = appFor(modules);
      expect((await app.request("/health")).status).toBe(200);
      const response = await app.request(base + "/messaging/providers", { headers });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ providers: ingestion ? [{ provider: "lark_cli" }] : [] });
      for (const path of ["/feishu-bot", "/feishu/endpoints"]) {
        expect((await app.request(base + path, { headers })).status).toBe(bot ? 200 : 404);
      }
    });
  }

  it("constructs the provider once for a running server and mounts only the chosen modules", async () => {
    const store = createStore();
    store.ensureLocalWorkspace();
    let creations = 0;
    const server = startMultiremiServer({
      store, hostname: "127.0.0.1", port: 0, authToken: "root-secret", backgroundJobs: false,
      modules: [{
        id: "probe", api: 1, contributes: {
          messageProvider() {
            creations++;
            return new LarkCliMessageProvider();
          },
        },
      }],
    });
    try {
      const url = `http://127.0.0.1:${server.port}${base}`;
      const response = await fetch(url + "/messaging/providers", { headers });
      expect(await response.json()).toMatchObject({ providers: [{ provider: "lark_cli" }] });
      expect((await fetch(url + "/feishu-bot", { headers })).status).toBe(404);
      expect(creations).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  it("uses the injected registry without constructing a default provider", async () => {
    const registry = new MessageProviderRegistry();
    const app = appFor([{
      id: "probe", api: 1, contributes: {
        messageProvider() { throw new Error("should be bypassed"); },
        routes(app, deps) {
          expect(Object.keys(deps).sort()).toEqual(["messagingProviders", "store"]);
          expect(deps.messagingProviders).toBe(registry);
          app.get("/api/module-probe", c => c.text("mounted"));
        },
      },
    }], registry);
    expect(await (await app.request("/api/module-probe", { headers })).text()).toBe("mounted");
  });
});

describe("daemon modules", () => {
  const runtimes = [{} as MultiremiDaemon, {} as MultiremiDaemon];
  const context = { workspacesRoot: () => "/workspace" };
  function mod(attach: NonNullable<DaemonModule["contributes"]["attach"]>): DaemonModule {
    return { id: "channel", api: 1, contributes: { attach } };
  }

  it("keeps one-shot workers free of long-running channels", async () => {
    expect(builtinDaemonModules(false).map(m => m.id)).toEqual(["feishu"]);
    const result = await runWithDaemonModules(builtinDaemonModules(true), runtimes, context, async () => 42);
    expect(result).toBe(42);
  });

  it("rolls back earlier attachments before reporting a startup error", async () => {
    const events: string[] = [];
    const channel = mod(runtime => {
      if (runtime === runtimes[1]) throw new Error("attach failed");
      events.push("attached");
      return async () => { await Promise.resolve(); events.push("stopped"); };
    });
    await expect(runWithDaemonModules([channel], runtimes, context, async () => {
      events.push("started");
    })).rejects.toThrow("attach failed");
    expect(events).toEqual(["attached", "stopped"]);
  });

  it("drains all hooks exactly once on concurrent stop and provider failure", async () => {
    const stopped: MultiremiDaemon[] = [];
    const channel = mod(runtime => async () => { await Promise.resolve(); stopped.push(runtime); });
    await expect(runWithDaemonModules([channel], runtimes, context, async stop => {
      expect(stop()).toBe(stop());
      throw new Error("provider failed");
    })).rejects.toThrow("provider failed");
    expect(stopped).toEqual(runtimes);
  });

  it("waits for siblings even when one module fails to stop", async () => {
    let stopped = false;
    const channel = mod(runtime => async () => {
      if (runtime === runtimes[0]) throw new Error("shutdown failed");
      await Bun.sleep(5);
      stopped = true;
    });
    await expect(runWithDaemonModules([channel], runtimes, context, async () => {})).rejects.toThrow("module shutdown");
    expect(stopped).toBe(true);
  });
});
