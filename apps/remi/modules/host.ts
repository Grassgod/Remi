import type { MultiremiDaemon } from "@multiremi/daemon.js";
import { ModuleKernel, type BuiltinModule } from "@shared/module-kernel.js";

export type StopModules = () => Promise<void>;
export interface DaemonModuleContext {
  workspacesRoot(): string | undefined;
}

interface DaemonSlots {
  /** Called once per Runtime, before its first registration heartbeat. */
  attach(daemon: MultiremiDaemon, context: DaemonModuleContext): StopModules;
}

export type DaemonModule = BuiltinModule<DaemonSlots>;

/**
 * Keep module ownership inside the workspace lease. Signal handlers can start
 * shutdown early. Normal exit, failed startup and provider failure all wait for
 * the same cleanup, including hooks installed before a later attach failed.
 */
export async function runWithDaemonModules<T>(
  modules: readonly DaemonModule[],
  daemons: readonly MultiremiDaemon[],
  context: DaemonModuleContext,
  run: (stop: StopModules) => Promise<T>,
): Promise<T> {
  const kernel = new ModuleKernel<DaemonSlots>(["attach"], modules);
  const stops: StopModules[] = [];
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= drain(stops);
  let result: T;
  try {
    for (const attach of kernel.hooks("attach")) {
      for (const daemon of daemons) stops.push(attach(daemon, context));
    }
    result = await run(stop);
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Daemon run and module shutdown failed");
    }
    throw error;
  }
  await stop();
  return result;
}

async function drain(stops: readonly StopModules[]): Promise<void> {
  const results = await Promise.allSettled(stops.map(async dispose => dispose()));
  const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, "Daemon module shutdown failed");
}
