/**
 * `remi multiremi` — CLI entry facade.
 *
 * Command dispatch, config/setup commands and daemon lifecycle live here; the
 * REST command handlers, HTTP client, output rendering, service templating and
 * daemon health probing live in `./multiremi/`.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { dirname } from "node:path";
import {
  MultiremiDaemon,
  startMultiremiServer,
  MultiremiStore,
} from "@multiremi/index.js";
import type { MultiremiDaemonOptions } from "@multiremi/daemon.js";
import { MultiremiCliUpdateCoordinator } from "@multiremi/worker/cli-update-coordinator.js";
import { DaemonProtocolClient } from "@multiremi/worker/daemon-protocol-client.js";
import { locksForRole, startHubRoleGuard } from "@multiremi/api/hub/hub-role-guard.js";
import { evaluateStartupEnv, resolveStartupApiRole } from "@multiremi/config/startup-env.js";
import { prepareUsageAccountingStartup } from "@multiremi/store/usage-migration.js";
import { openMultiremiDatabase } from "@multiremi/store/db/postgres.js";
import { createLogger, setLogLevel } from "@shared/logger.js";

const log = createLogger("multiremi-cli");
import { multiremiVersion } from "@multiremi/version.js";
import {
  loadMultiremiConfig,
  multiremiConfigPath,
  redactMultiremiConfig,
  saveMultiremiConfig,
  type MultiremiCliConfig,
} from "@multiremi/config.js";
import { builtinDaemonModules } from "../modules/all.js";
import { runWithDaemonModules } from "../modules/host.js";
import { ensureAcpBridges, type ProvisionProvider } from "@acp/provision.js";
import { IssueWorkspaceLifecycleLocker } from "@daemon/agent-runtime/workspace/lifecycle-lock.js";
import {
  acquireWorkspaceSupervisorLease,
  activeWorkspaceSupervisorPids,
  configuredMultiremiWorkspacesRoot,
} from "@daemon/agent-runtime/workspace/process-owner.js";
import { type CliOptions, numberOpt, parseArgs, stringOpt } from "./multiremi/options.js";
import {
  SUPPORTED_DAEMON_PROVIDERS,
  type SupportedDaemonProvider,
  checkManagedDaemonHealth,
  daemonAlive,
  daemonSupervisorReady,
  isSupportedDaemonProvider,
  requestDaemonShutdown,
  resolveHealthyDaemonProviders,
  sleep,
  waitForDaemonReady,
} from "./multiremi/daemon-health.js";
import {
  buildMultiremiDaemonLaunchSpec,
  buildMultiremiDaemonServiceSpec,
  daemonPortFromOptions,
  multiremiDaemonPaths,
  planDaemonRestart,
  planSpawnedSuccessorRestart,
  runServiceCommands,
  servicePlatformFromOptions,
  shellQuote,
} from "./multiremi/service.js";
import { showHelp } from "./multiremi/help.js";
import { assertNotRetired } from "./core/retired-commands.js";
import { prepareDaemonEnvironment } from "./multiremi/environment.js";
import { repo } from "./multiremi/commands/repo.js";
import { attachment } from "./multiremi/commands/attachment.js";
import { agent } from "./multiremi/commands/agent.js";
import { issue } from "./multiremi/commands/issue.js";
import { project } from "./multiremi/commands/project.js";
import { memory, wiki } from "./multiremi/commands/knowledge.js";

export type { CliOptions } from "./multiremi/options.js";
export type {
  MultiremiDaemonLaunchSpec,
  MultiremiDaemonServicePlatform,
  MultiremiDaemonServiceSpec,
} from "./multiremi/service.js";
export {
  buildDaemonForegroundArgs,
  buildMultiremiDaemonLaunchSpec,
  buildMultiremiDaemonServiceSpec,
  detectMultiremiServicePlatform,
  multiremiDaemonPaths,
  multiremiDaemonServicePath,
  planDaemonRestart,
  planSpawnedSuccessorRestart,
  systemdUnitFromCgroup,
} from "./multiremi/service.js";
export { detectMultiremiProviders } from "./multiremi/daemon-health.js";

interface RunMultiremiOptions {
  programName?: string;
}

// A cold start may download Node and install both ACP bridges before the
// supervisor can become ready. Leave headroom above their command timeouts.
const DEFAULT_STARTUP_TIMEOUT_MS = 12 * 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const SUPERVISOR_INSTANCE_ENV = "MULTIREMI_SUPERVISOR_INSTANCE_ID";

export async function runMultiremi(args: string[], runOptions: RunMultiremiOptions = {}): Promise<void> {
  assertNotRetired(args);
  const parsed = parseArgs(args);
  setLogLevel(String(parsed.options.logLevel ?? parsed.options["log-level"] ?? process.env.REMI_LOG_LEVEL ?? "INFO"));
  const programName = runOptions.programName ?? "remi multiremi";

  switch (parsed.command) {
    case "setup":
      if (!await setup(parsed.options, programName)) return;
      if (Boolean(parsed.options.start)) await daemon(parsed.options, [], programName);
      return;
    case "login":
      login(parsed.options);
      return;
    case "config":
      configCommand(parsed.positional, parsed.options);
      return;
    case "serve":
      await serve(parsed.options);
      return;
    case "daemon":
      await daemon(parsed.options, parsed.positional, programName);
      return;
    case "repo":
      await repo(parsed.positional, parsed.options);
      return;
    case "agent":
      await agent(parsed.positional, parsed.options);
      return;
    case "issue":
      await issue(parsed.positional, parsed.options);
      return;
    case "attachment":
      await attachment(parsed.positional, parsed.options);
      return;
    case "project":
      await project(parsed.positional, parsed.options);
      return;
    case "memory":
      await memory(parsed.positional, parsed.options);
      return;
    case "wiki":
      await wiki(parsed.positional, parsed.options);
      return;
    case "seed":
      seed(parsed.options);
      return;
    case "version":
    case "--version":
    case "-V":
      console.log(multiremiVersion);
      return;
    case "help":
    case "--help":
    case "-h":
      showHelp(programName);
      return;
    default:
      console.error(`Unknown multiremi command: ${parsed.command}`);
      showHelp(programName);
      process.exit(1);
  }
}

async function serve(options: CliOptions): Promise<void> {
  const port = numberOpt(options.port, process.env.MULTIREMI_PORT, 6120);
  const host = stringOpt(options.host, process.env.MULTIREMI_HOST) ?? "0.0.0.0";
  const token = stringOpt(options.token, process.env.MULTIREMI_TOKEN);
  // MUL-403 C1: the per-role advisory lock, taken before the listener exists.
  // `serve` is the production entry point and the only startup path allowed to
  // await the 30s retry; a process that cannot take its lock exits non-zero, and
  // compose's `restart: unless-stopped` starts a fresh attempt. The local SQLite
  // arm has no cross-process fan-out, so the guard is a no-op there.
  const apiRoleConfiguration = resolveStartupApiRole(process.env);
  const startupConfig = evaluateStartupEnv({ ...process.env, ...(token !== undefined ? { MULTIREMI_TOKEN: token ?? undefined } : {}) }, apiRoleConfiguration);
  if (startupConfig.missingRequired.length) throw new Error(`Missing required production environment variables: ${startupConfig.missingRequired.join(", ")}`);
  const roleGuard = await startHubRoleGuard({
    databaseUrl: process.env.MULTIREMI_DATABASE_URL,
    locks: locksForRole(apiRoleConfiguration.role, Boolean(process.env.MULTIREMI_PEER_URL?.trim())),
  });
  let server: ReturnType<typeof startMultiremiServer>;
  try {
    const database = openMultiremiDatabase();
    try {
      const store = new MultiremiStore(database); // Constructor releases the schema migration lock.
      await prepareUsageAccountingStartup(database, {
        onBatch: batch => log.info("usage_startup_migration", batch),
      });
      server = startMultiremiServer({ store, port, hostname: host, authToken: token, apiRoleConfiguration });
    } catch (error) {
      database.close();
      throw error;
    }
  } catch (error) {
    await roleGuard?.close();
    throw error;
  }
  console.log(`Bun Multiremi API listening on ${formatListenUrls(host, server.port ?? port).join(", ")}`);
  await waitForShutdown(async () => {
    server.stop(true);
    // Release the locks only after the listener is down: a second process must not
    // be able to start while this one can still answer a request.
    await roleGuard?.close();
  });
}

/**
 * An explicitly selected Antigravity installs the pinned server (opt-in; never
 * auto-detected into a download). Without accepted terms this fails with the
 * command to run.
 */
async function ensureExplicitAntigravity(options: CliOptions, provider: string | null | undefined): Promise<void> {
  if (provider !== "antigravity") return;
  const { ensureAntigravityServer } = await import("@acp/antigravity-install.js");
  await ensureAntigravityServer({
    acceptTerms: Boolean(options["accept-antigravity-terms"]),
    log: (message) => console.error(`[runtime] ${message}`),
  });
}

async function setup(options: CliOptions, programName: string): Promise<boolean> {
  if (options.help || options.h) {
    showHelp(programName);
    return false;
  }
  const current = loadMultiremiConfig();
  const next = resolveSetupConfig(current, options);

  if (!next.server_url) {
    throw new Error("server URL is required: multiremi setup --server <url> --workspace <id> [--token <token>]");
  }
  if (!next.workspace_id) {
    throw new Error("workspace id is required: multiremi setup --server <url> --workspace <id> [--token <token>]");
  }
  if (next.provider && !isSupportedDaemonProvider(next.provider)) {
    throw new Error(`Unsupported Multiremi runtime provider: ${next.provider}. Supported providers: ${SUPPORTED_DAEMON_PROVIDERS.join(", ")}`);
  }

  saveMultiremiConfig(next);
  console.log(`Config saved to ${multiremiConfigPath()}`);
  // Pre-provision ACP bridges for whichever agents the user has (no-op if absent
  // or already present). The user only needs `claude` / `codex` themselves.
  const provisionTargets = (next.provider && isSupportedDaemonProvider(next.provider)
    ? [next.provider]
    : [...SUPPORTED_DAEMON_PROVIDERS]).filter((provider): provider is ProvisionProvider => provider === "claude" || provider === "codex");
  ensureAcpBridges(provisionTargets, (m) => console.log(`  ${m}`));
  await ensureExplicitAntigravity(options, next.provider);
  if (!next.token) {
    console.log("Token is not set. Run:");
    console.log("  remi login --token <YOUR_TOKEN>");
  }
  console.log("Ready. Start the agent with:  remi daemon start");
  return true;
}

function login(options: CliOptions): void {
  const token = stringOpt(options.token, process.env.MULTIREMI_TOKEN);
  if (!token) throw new Error("token is required: multiremi login --token <YOUR_TOKEN>");
  const config = loadMultiremiConfig();
  config.token = token;
  saveMultiremiConfig(config);
  console.log(`Token saved to ${multiremiConfigPath()}`);
}

function configCommand(positional: string[], options: CliOptions): void {
  const action = positional[0] ?? "get";
  const config = loadMultiremiConfig();
  if (action === "get") {
    console.log(JSON.stringify(redactMultiremiConfig(config), null, 2));
    return;
  }
  if (action === "set") {
    const key = positional[1] as keyof MultiremiCliConfig | undefined;
    const value = positional[2];
    const allowed = ["server_url", "workspace_id", "token", "provider", "runtime_id", "runtime_name", "device_name", "max_concurrency"];
    if (!key || !allowed.includes(key)) {
      throw new Error(`usage: multiremi config set <${allowed.join("|")}> <value>`);
    }
    if (!value) throw new Error(`value is required for ${key}`);
    if (key === "provider" && !isSupportedDaemonProvider(value)) {
      throw new Error(`Unsupported Multiremi runtime provider: ${value}. Supported providers: ${SUPPORTED_DAEMON_PROVIDERS.join(", ")}`);
    }
    if (key === "max_concurrency") {
      const n = parseInt(value, 10);
      if (!Number.isFinite(n) || n < 1) throw new Error("max_concurrency must be an integer >= 1");
      config.max_concurrency = n;
    } else {
      config[key] = value;
    }
    saveMultiremiConfig(config);
    console.log(`Updated ${key}`);
    return;
  }
  throw new Error("usage: multiremi config get | multiremi config set <key> <value>");
}

async function daemon(options: CliOptions, positional: string[], programName: string): Promise<void> {
  const action = positional[0] ?? "start";
  switch (action) {
    case "start":
      // Install before a background spawn so a missing terms consent reaches this terminal.
      await ensureExplicitAntigravity(options, stringOpt(options.provider, process.env.MULTIREMI_PROVIDER) ?? loadMultiremiConfig().provider);
      if (Boolean(options.foreground) || Boolean(options.once)) {
        await runDaemonForeground(options, programName);
      } else {
        await startDaemonBackground(options, programName);
      }
      return;
    case "stop":
      await stopDaemon(options);
      return;
    case "restart":
      await stopDaemon(options, { quietIfStopped: true });
      await startDaemonBackground(options, programName);
      return;
    case "status":
      await daemonStatus(options);
      return;
    case "logs":
      await daemonLogs(options);
      return;
    case "service":
      await daemonService(options, positional.slice(1), programName);
      return;
    default:
      throw new Error("usage: multiremi daemon [start|stop|restart|status|logs|service] [options]");
  }
}

/**
 * Build (but do not start) the worker daemon(s) for the multiremi-server channel
 * from CLI options + saved config. Returns one MultiremiDaemon per healthy
 * provider, or `[]` if no provider is healthy.
 */
export interface WorkerDaemonSupervisorOptions {
  workspacesRoot?: string;
  workspaceRootFence?: () => void;
  onRestartRequested?: () => void;
  issueWorkspaceLifecycleLocker?: IssueWorkspaceLifecycleLocker;
}

function configuredWorkerWorkspaceId(
  options: CliOptions,
  config: MultiremiCliConfig,
): string | undefined {
  return stringOpt(options.workspace, process.env.MULTIREMI_WORKSPACE_ID)
    ?? config.workspace_id
    ?? undefined;
}

export async function resolveWorkerDaemons(
  options: CliOptions,
  supervisor: WorkerDaemonSupervisorOptions = {},
): Promise<MultiremiDaemon[]> {
  await prepareDaemonEnvironment();
  const config = loadMultiremiConfig();
  const serverUrl = stringOpt(options.server, undefined)
    ?? stringOpt(options["server-url"], undefined)
    ?? stringOpt(undefined, process.env.MULTIREMI_SERVER_URL)
    ?? config.server_url
    ?? "http://127.0.0.1:6120";
  const explicitProvider = stringOpt(options.provider, process.env.MULTIREMI_PROVIDER)
    ?? config.provider;
  if (explicitProvider && !isSupportedDaemonProvider(explicitProvider)) {
    throw new Error(`Unsupported Multiremi runtime provider: ${explicitProvider}. Supported providers: ${SUPPORTED_DAEMON_PROVIDERS.join(", ")}`);
  }
  const requestedProvider: SupportedDaemonProvider | null =
    explicitProvider && isSupportedDaemonProvider(explicitProvider) ? explicitProvider : null;
  // Provision the ACP bridges for the candidate providers (install any that are
  // missing) before the health check decides what's available — the user only
  // needs `claude` / `codex` themselves.
  ensureAcpBridges((requestedProvider ? [requestedProvider] : [...SUPPORTED_DAEMON_PROVIDERS])
    .filter((provider): provider is ProvisionProvider => provider === "claude" || provider === "codex"));
  await ensureExplicitAntigravity(options, requestedProvider);
  const providers = await resolveHealthyDaemonProviders(requestedProvider);
  if (providers.length === 0) return [];

  const runtimeId = stringOpt(options.runtimeId ?? options["runtime-id"], process.env.MULTIREMI_RUNTIME_ID)
    ?? config.runtime_id;
  if (providers.length > 1 && runtimeId) {
    throw new Error("--runtime-id requires --provider when multiple providers are auto-detected");
  }

  const runtimeName = stringOpt(options.name, process.env.MULTIREMI_RUNTIME_NAME)
    ?? config.runtime_name
    ?? undefined;
  // Machine identity (host+user, no internal "bun-runtime" token, no provider
  // suffix). Used as BOTH the shared daemon_id — so the dashboard groups this
  // host's providers into ONE card and single→multi provider never orphans it —
  // and the card title; the server derives each row label as
  // `<provider> (<deviceName>)`.
  const deviceName = resolveDeviceName(options, config);
  // 0 = "unset" → the daemon defaults to CPU-1 (resolveDaemonConcurrency).
  const maxConcurrency = numberOpt(options["max-concurrency"] ?? options.maxConcurrency, process.env.MULTIREMI_MAX_CONCURRENCY, config.max_concurrency ?? 0);
  const baseDaemonPort = daemonPortFromOptions(options);
  const daemons: MultiremiDaemon[] = [];
  const stopAllForRestart = () => {
    for (const runtimeDaemon of daemons) runtimeDaemon.stop();
    supervisor.onRestartRequested?.();
  };
  const daemonOptions = providers.map((provider): MultiremiDaemonOptions => ({
    serverUrl,
    token: stringOpt(options.token, process.env.MULTIREMI_TOKEN) ?? config.token,
    runtimeId,
    daemonId: stringOpt(options.daemonId ?? options["daemon-id"], process.env.MULTIREMI_DAEMON_ID)
      ?? config.daemon_id
      ?? (providers.length > 1 ? deviceName : null),
    runtimeName: providers.length > 1 ? formatRuntimeName(runtimeName, provider) : runtimeName,
    deviceName,
    provider,
    maxConcurrency,
    workspaceId: configuredWorkerWorkspaceId(options, config) ?? "local",
    issueWorkspaceLifecycleLocker: supervisor.issueWorkspaceLifecycleLocker,
    daemonPort: providers.length > 1 && baseDaemonPort !== 0 ? baseDaemonPort + providers.indexOf(provider) : baseDaemonPort,
    workspacesRoot: supervisor.workspacesRoot,
    workspaceRootFence: supervisor.workspaceRootFence,
    repoCacheRoot: stringOpt(options.repoCacheRoot ?? options["repo-cache-root"], process.env.MULTIREMI_REPO_CACHE_ROOT) ?? undefined,
    once: Boolean(options.once),
    onRestartRequested: stopAllForRestart,
  }));
  daemons.push(...instantiateCoResidentWorkerDaemons(daemonOptions));
  return daemons;
}

/** Construct provider daemons that share one local Issue workspace tree. */
export function instantiateCoResidentWorkerDaemons(
  options: MultiremiDaemonOptions[],
): MultiremiDaemon[] {
  // Claude and Codex are separate daemon instances but their provider
  // lifecycle and reclaim must cross the same workspace lifecycle barrier.
  const issueWorkspaceLifecycleLocker = options[0]?.issueWorkspaceLifecycleLocker
    ?? new IssueWorkspaceLifecycleLocker();
  const cliUpdateCoordinator = options.length > 1
    ? new MultiremiCliUpdateCoordinator()
    : null;
  const readyProviders = new Set<number>();
  const first = options[0];
  const protocolClient = first?.protocolClient ?? (first ? new DaemonProtocolClient({
    serverUrl: first.serverUrl,
    token: first.token ?? process.env.MULTIREMI_TOKEN,
    daemonId: first.daemonId ?? process.env.MULTIREMI_DAEMON_ID
      ?? first.runtimeId ?? process.env.MULTIREMI_RUNTIME_ID
      ?? first.deviceName ?? process.env.MULTIREMI_DEVICE_NAME ?? `${hostname()}-${Bun.env.USER ?? "local"}`,
    cliVersion: multiremiVersion,
    launchedBy: first.launchedBy,
    log,
    ...first.protocolClientOptions,
  }) : undefined);
  const gcLeaderIndex = options.findIndex((daemonOptions) => daemonOptions.gcEnabled !== false);
  return options.map((daemonOptions, index) => {
    const extraReadyCheck = daemonOptions.supervisorReady;
    const notifyReadyChange = daemonOptions.onReadyChange;
    return new MultiremiDaemon({
      ...daemonOptions,
      protocolClient,
      issueWorkspaceLifecycleLocker,
      ...(cliUpdateCoordinator ? { cliUpdateCoordinator } : {}),
      // Provider lanes share one Issue workspace tree. A single lane owns its
      // periodic GC so Claude and Codex cannot duplicate the same reclaim and
      // repository maintenance pass inside one Bun process.
      gcEnabled: index === gcLeaderIndex ? daemonOptions.gcEnabled : false,
      supervisorReady: () =>
        readyProviders.size === options.length && (extraReadyCheck?.() ?? true),
      onReadyChange: (ready) => {
        if (ready) readyProviders.add(index);
        else readyProviders.delete(index);
        notifyReadyChange?.(ready);
      },
    });
  });
}

async function runDaemonForeground(options: CliOptions, programName: string): Promise<void> {
  if (!options.once && restartUnitIfSpawnedSuccessor()) process.exit(0);
  const workspaceSupervisor = acquireWorkspaceSupervisorLease(
    configuredMultiremiWorkspacesRoot(),
    { basePort: daemonPortFromOptions(options) },
  );
  let stopAll = (): void => {};
  let signalsRegistered = false;
  let ownerWatch: ReturnType<typeof setInterval> | null = null;
  let ownershipFailure: unknown = null;
  let restartRequested = false;
  try {
    const issueWorkspaceLifecycleLocker = new IssueWorkspaceLifecycleLocker();
    const daemons = await resolveWorkerDaemons(options, {
      workspacesRoot: workspaceSupervisor.workspaceRoot,
      workspaceRootFence: () => workspaceSupervisor.assertOwner(),
      issueWorkspaceLifecycleLocker,
      // Provider updates must stop the whole supervisor, including its modules.
      onRestartRequested: () => stopAll(),
    });
    if (daemons.length === 0) {
      throw new Error(`Nothing to start: no healthy runtime provider (install/authenticate one of: ${SUPPORTED_DAEMON_PROVIDERS.join(", ")}).`);
    }

    await runWithDaemonModules(
      builtinDaemonModules(Boolean(options.once)),
      daemons,
      { workspacesRoot: () => workspaceSupervisor.workspaceRoot },
      async stopModules => {
        stopAll = (): void => {
          for (const runtimeDaemon of daemons) runtimeDaemon.stop();
          stopModules().catch(() => {});
        };
        process.on("SIGINT", stopAll);
        process.on("SIGTERM", stopAll);
        signalsRegistered = true;
        ownerWatch = setInterval(() => {
          try {
            workspaceSupervisor.assertOwner();
          } catch (error) {
            if (ownershipFailure) return;
            ownershipFailure = error;
            for (const runtimeDaemon of daemons) {
              runtimeDaemon.stopForWorkspaceOwnershipLoss(error);
            }
            stopModules().catch(() => {});
          }
        }, 250);
        ownerWatch.unref?.();

        const running = daemons.map((runtimeDaemon) => runtimeDaemon.start());
        try {
          await Promise.all(running);
        } catch (error) {
          // Promise.all returns on the first provider failure. Keep ownership until
          // every co-resident provider has drained its tasks and reclaim/GC pass.
          stopAll();
          await Promise.allSettled(running);
          throw error;
        }
      },
    );
    if (ownershipFailure) throw ownershipFailure;
    restartRequested = !Boolean(options.once)
      && daemons.some((runtimeDaemon) => runtimeDaemon.restartRequested());
  } finally {
    if (ownerWatch) clearInterval(ownerWatch);
    if (signalsRegistered) {
      process.off("SIGINT", stopAll);
      process.off("SIGTERM", stopAll);
    }
    workspaceSupervisor.release();
  }
  if (restartRequested) {
    restartForegroundDaemonProcess(options, programName);
  }
}

async function startDaemonBackground(options: CliOptions, programName: string): Promise<void> {
  const spec = buildMultiremiDaemonLaunchSpec(options, programName);
  const startupTimeoutMs = daemonStartupTimeoutMs(options);
  if (spec.port === 0) throw new Error("--daemon-port 0 requires --foreground because background daemon control needs a stable port");
  const live = await checkManagedDaemonHealth(spec.port);
  const running = live.find((entry) => daemonAlive(entry.health));
  if (running) {
    throw new Error(`Multiremi daemon is already running on port ${running.port} (pid ${running.health.pid ?? "unknown"}). Use 'multiremi daemon restart' to restart it.`);
  }

  mkdirSync(spec.stateDir, { recursive: true });
  const logFd = openSync(spec.logPath, "a", 0o644);
  let child: ChildProcess | null = null;
  let childPid = 0;
  let exitedBeforeReady: Promise<never> | null = null;
  const supervisorInstanceId = randomUUID();
  try {
    const spawned = spawn(spec.command, spec.args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, ...spec.env, [SUPERVISOR_INSTANCE_ENV]: supervisorInstanceId },
    });
    child = spawned;
    childPid = spawned.pid ?? 0;
    exitedBeforeReady = new Promise<never>((_, reject) => {
      spawned.once("error", reject);
      spawned.once("exit", (code, signal) => {
        reject(new Error(
          `Multiremi daemon exited before becoming ready (code ${code ?? "none"}, signal ${signal ?? "none"}). Check logs: ${spec.logPath}`,
        ));
      });
    });
    spawned.unref();
  } finally {
    closeSync(logFd);
  }
  if (!childPid) throw new Error("failed to start Multiremi daemon");
  writeFileSync(spec.pidPath, `${childPid}\n`, { mode: 0o644 });

  try {
    const health = await Promise.race([
      waitForDaemonReady(spec.port, startupTimeoutMs, {
        expectedPid: childPid,
        requireSupervisorReady: true,
      }),
      exitedBeforeReady!,
    ]);
    if (!daemonSupervisorReady(health, { expectedPid: childPid, requireSupervisorReady: true })) {
      throw new Error(
        `Multiremi daemon did not make every provider ready within ${startupTimeoutMs}ms. `
          + `The failed supervisor has been stopped; check logs: ${spec.logPath}`,
      );
    }
    console.error(`Multiremi daemon started (pid ${childPid}, version ${health.cli_version ?? multiremiVersion})`);
    console.error(`Logs: ${spec.logPath}`);
  } catch (error) {
    try {
      await terminateUnreadyBackgroundProcess(child!, spec.pidPath, DEFAULT_SHUTDOWN_TIMEOUT_MS, supervisorInstanceId);
    } catch (cleanupError) {
      throw new Error(
        `Multiremi daemon startup failed and pid ${childPid} could not be stopped: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** Stop a supervisor that never reached process-wide readiness. */
export async function terminateUnreadyBackgroundProcess(
  child: ChildProcess,
  pidPath: string,
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  supervisorInstanceId?: string,
): Promise<void> {
  const trackedDescendants = new Map<number, TrackedProcess>();
  const supervisorIdentity = currentProcessRecord(child.pid ?? 0);
  captureDescendants(supervisorIdentity, trackedDescendants);
  captureMarkedProcesses(supervisorInstanceId, child.pid ?? 0, trackedDescendants);
  child.ref();
  try {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
    }
    if (!(await waitForSupervisorExit(
      child,
      timeoutMs,
      trackedDescendants,
      supervisorIdentity,
      supervisorInstanceId,
    ))) {
      captureDescendants(supervisorIdentity, trackedDescendants);
      captureMarkedProcesses(supervisorInstanceId, child.pid ?? 0, trackedDescendants);
      signalTrackedProcesses(trackedDescendants, "SIGTERM", supervisorInstanceId);
      try { child.kill("SIGKILL"); } catch {}
      if (!(await waitForSupervisorExit(
        child,
        Math.min(timeoutMs, 5_000),
        trackedDescendants,
        supervisorIdentity,
        supervisorInstanceId,
      ))) {
        throw new Error("process remained alive after SIGTERM and SIGKILL");
      }
    }
    captureMarkedProcesses(supervisorInstanceId, child.pid ?? 0, trackedDescendants);
    await terminateTrackedProcesses(trackedDescendants, timeoutMs, supervisorInstanceId, child.pid ?? 0);
    removeMatchingPidFile(pidPath, child.pid ?? 0);
  } finally {
    child.unref();
  }
}

interface TrackedProcess {
  pid: number;
  parentPid: number;
  processGroupId: number;
  startId: string;
}

async function waitForSupervisorExit(
  child: ChildProcess,
  timeoutMs: number,
  tracked: Map<number, TrackedProcess>,
  supervisorIdentity: TrackedProcess | null,
  supervisorInstanceId?: string,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    captureDescendants(supervisorIdentity, tracked);
    captureMarkedProcesses(supervisorInstanceId, child.pid ?? 0, tracked);
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  captureDescendants(supervisorIdentity, tracked);
  captureMarkedProcesses(supervisorInstanceId, child.pid ?? 0, tracked);
  return child.exitCode !== null || child.signalCode !== null;
}

async function terminateTrackedProcesses(
  tracked: Map<number, TrackedProcess>,
  timeoutMs: number,
  supervisorInstanceId?: string,
  supervisorPid = 0,
): Promise<void> {
  captureMarkedProcesses(supervisorInstanceId, supervisorPid, tracked);
  if (await waitForTrackedProcessesExit(
    tracked,
    Math.min(timeoutMs, 200),
    supervisorInstanceId,
    supervisorPid,
  )) return;
  signalTrackedProcesses(tracked, "SIGTERM", supervisorInstanceId);
  if (await waitForTrackedProcessesExit(
    tracked,
    Math.min(timeoutMs, 2_000),
    supervisorInstanceId,
    supervisorPid,
  )) return;
  signalTrackedProcesses(tracked, "SIGKILL", supervisorInstanceId);
  if (await waitForTrackedProcessesExit(
    tracked,
    Math.min(timeoutMs, 5_000),
    supervisorInstanceId,
    supervisorPid,
  )) return;
  const remaining = [...tracked.values()]
    .filter((entry) => trackedProcessAlive(entry, supervisorInstanceId))
    .map((entry) => entry.pid);
  throw new Error(`descendant processes remained alive after SIGKILL: ${remaining.join(", ")}`);
}

async function waitForTrackedProcessesExit(
  tracked: Map<number, TrackedProcess>,
  timeoutMs: number,
  supervisorInstanceId?: string,
  supervisorPid = 0,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let quietSince: number | null = null;
  while (Date.now() < deadline) {
    captureMarkedProcesses(supervisorInstanceId, supervisorPid, tracked);
    if (!trackedProcessesAlive(tracked, supervisorInstanceId)) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= 100) return true;
    } else {
      quietSince = null;
    }
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  captureMarkedProcesses(supervisorInstanceId, supervisorPid, tracked);
  return !trackedProcessesAlive(tracked, supervisorInstanceId)
    && quietSince !== null
    && Date.now() - quietSince >= 100;
}

function trackedProcessesAlive(
  tracked: Map<number, TrackedProcess>,
  supervisorInstanceId?: string,
): boolean {
  const marked = supervisorInstanceId ? markedProcessIds(supervisorInstanceId) : null;
  return [...tracked.values()].some((entry) => trackedProcessAlive(entry, supervisorInstanceId, marked));
}

function trackedProcessAlive(
  expected: TrackedProcess,
  supervisorInstanceId?: string,
  marked = supervisorInstanceId ? markedProcessIds(supervisorInstanceId) : null,
): boolean {
  if (currentProcessRecord(expected.pid)?.startId !== expected.startId) return false;
  return !supervisorInstanceId || Boolean(marked?.has(expected.pid));
}

function signalTrackedProcesses(
  tracked: Map<number, TrackedProcess>,
  signal: NodeJS.Signals,
  supervisorInstanceId?: string,
): void {
  // Signal leaves before their parents so wrappers cannot keep a native child
  // alive through inherited pipes. Dedicated ACP process groups are swept as
  // groups, while start identity checks prevent PID-reuse kills.
  const entries = [...tracked.values()].sort(
    (left, right) => trackedProcessDepth(right, tracked) - trackedProcessDepth(left, tracked),
  );
  const marked = supervisorInstanceId ? markedProcessIds(supervisorInstanceId) : null;
  for (const entry of entries) {
    const current = currentProcessRecord(entry.pid);
    if (!current || current.startId !== entry.startId) continue;
    if (supervisorInstanceId && !marked?.has(current.pid)) continue;
    if (process.platform !== "win32" && current.processGroupId === current.pid) {
      try { process.kill(-current.pid, signal); } catch {}
    }
    try { process.kill(current.pid, signal); } catch {}
  }
}

function trackedProcessDepth(entry: TrackedProcess, tracked: Map<number, TrackedProcess>): number {
  let depth = 0;
  let parentPid = entry.parentPid;
  const seen = new Set<number>();
  while (!seen.has(parentPid)) {
    seen.add(parentPid);
    const parent = tracked.get(parentPid);
    if (!parent) break;
    depth++;
    parentPid = parent.parentPid;
  }
  return depth;
}

function captureDescendants(root: TrackedProcess | null, target: Map<number, TrackedProcess>): void {
  if (!root) return;
  const records = allProcessRecords();
  const observedRoot = records.find((record) => record.pid === root.pid);
  if (!observedRoot || observedRoot.startId !== root.startId) return;
  const children = new Map<number, TrackedProcess[]>();
  for (const record of records) {
    const siblings = children.get(record.parentPid) ?? [];
    siblings.push(record);
    children.set(record.parentPid, siblings);
  }
  const pending = [...(children.get(root.pid) ?? [])];
  while (pending.length) {
    const child = pending.pop()!;
    const existing = target.get(child.pid);
    if (!existing || existing.startId === child.startId) target.set(child.pid, child);
    pending.push(...(children.get(child.pid) ?? []));
  }
}

function captureMarkedProcesses(
  supervisorInstanceId: string | undefined,
  supervisorPid: number,
  target: Map<number, TrackedProcess>,
): void {
  if (!supervisorInstanceId) return;
  const records = allProcessRecords();
  const marked = markedProcessIds(supervisorInstanceId);
  for (const record of records) {
    if (record.pid === supervisorPid || !marked.has(record.pid)) continue;
    const existing = target.get(record.pid);
    if (!existing || existing.startId === record.startId) target.set(record.pid, record);
  }
}

function markedProcessIds(supervisorInstanceId: string): Set<number> {
  const marker = `${SUPERVISOR_INSTANCE_ENV}=${supervisorInstanceId}`;
  if (process.platform === "linux") {
    let entries: string[];
    try { entries = readdirSync("/proc"); } catch { return new Set(); }
    const result = new Set<number>();
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const environ = readFileSync(`/proc/${entry}/environ`, "utf8").split("\0");
        if (environ.includes(marker)) result.add(Number(entry));
      } catch {}
    }
    return result;
  }
  if (process.platform === "win32") return new Set();
  const result = spawnSync("ps", ["eww", "-axo", "pid=,command="], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (result.status !== 0 || !result.stdout) return new Set();
  return new Set(result.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match && match[2]?.includes(marker) ? [Number(match[1])] : [];
  }));
}

function currentProcessRecord(pid: number): TrackedProcess | null {
  if (process.platform === "linux") return readLinuxProcessRecord(pid);
  return allProcessRecords().find((entry) => entry.pid === pid) ?? null;
}

function allProcessRecords(): TrackedProcess[] {
  if (process.platform === "linux") {
    let entries: string[];
    try { entries = readdirSync("/proc"); } catch { return []; }
    return entries
      .filter((entry) => /^\d+$/.test(entry))
      .map((entry) => readLinuxProcessRecord(Number(entry)))
      .filter((entry): entry is TrackedProcess => entry !== null);
  }
  if (process.platform === "win32") return [];
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,lstart="], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split("\n").flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    const pid = Number(fields[0]);
    const parentPid = Number(fields[1]);
    const processGroupId = Number(fields[2]);
    const startId = fields.slice(3).join(" ");
    return Number.isSafeInteger(pid)
      && Number.isSafeInteger(parentPid)
      && Number.isSafeInteger(processGroupId)
      && Boolean(startId)
      ? [{ pid, parentPid, processGroupId, startId }]
      : [];
  });
}

function readLinuxProcessRecord(pid: number): TrackedProcess | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return null;
    const fields = stat.slice(commandEnd + 2).trim().split(/\s+/);
    if (fields[0] === "Z") return null;
    const parentPid = Number(fields[1]);
    const processGroupId = Number(fields[2]);
    const startId = fields[19];
    if (!Number.isSafeInteger(parentPid) || !Number.isSafeInteger(processGroupId) || !startId) return null;
    return { pid, parentPid, processGroupId, startId };
  } catch {
    return null;
  }
}

function removeMatchingPidFile(pidPath: string, expectedPid: number): void {
  if (expectedPid <= 0) return;
  try {
    if (readFileSync(pidPath, "utf8").trim() !== String(expectedPid)) return;
    rmSync(pidPath, { force: true });
  } catch {
    // Missing or concurrently replaced PID files belong to no cleanup here.
  }
}

function restartForegroundDaemonProcess(options: CliOptions, programName: string): void {
  const plan = planDaemonRestart({
    platform: process.platform,
    env: process.env,
    cgroup: process.platform === "linux" ? readCgroupOrNull() : null,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
  });
  if (plan.kind === "service-manager") {
    // The unit owns this cgroup: a successor spawned here dies with us, and
    // staying alive to avoid that would leak one idle supervisor per upgrade.
    // Let the manager replace the whole cgroup with one process on the new
    // binary, which also retires any pile an older release left behind.
    const result = spawnSync(plan.command, plan.args, { stdio: "inherit" });
    if (result.status === 0) {
      console.error(`Multiremi daemon restarting via ${plan.command} ${plan.args.join(" ")}`);
      process.exit(0);
    }
    console.error(`Multiremi daemon restart via ${plan.command} failed (${result.status ?? result.signal ?? "unknown"}); falling back to a spawned successor`);
  }
  const spec = buildMultiremiDaemonLaunchSpec(options, programName);
  const child = spawn(spec.command, spec.args, {
    detached: true,
    stdio: "inherit",
    env: { ...process.env, ...spec.env },
  });
  child.unref();
  console.error(`Multiremi daemon restarting with updated binary (pid ${child.pid ?? "unknown"})`);
}

/**
 * Runs before this process claims a workspace or any task, so the only work a
 * unit restart can interrupt here is its own startup.
 */
function restartUnitIfSpawnedSuccessor(): boolean {
  const plan = planSpawnedSuccessorRestart({
    platform: process.platform,
    env: process.env,
    cgroup: process.platform === "linux" ? readCgroupOrNull() : null,
    pid: process.pid,
    mainPid: readSystemdUserMainPid,
    parentPid: readParentPid,
    commandLine: readProcessCommandLine,
    activeSupervisorPids: () => activeWorkspaceSupervisorPids(),
  });
  if (plan.kind === "none") return false;
  if (plan.kind === "blocked") {
    console.error(`Multiremi daemon runs beside ${plan.unit} main pid ${plan.mainPid}; not restarting the unit because ${plan.reason}`);
    return false;
  }
  const result = spawnSync(plan.command, plan.args, { stdio: "inherit", timeout: 15_000 });
  if (result.status === 0) {
    console.error(`Multiremi daemon runs beside ${plan.unit} main pid ${plan.mainPid}; restarting via ${plan.command} ${plan.args.join(" ")}`);
    return true;
  }
  console.error(`Multiremi daemon restart via ${plan.command} failed (${result.status ?? result.signal ?? result.error?.message ?? "unknown"}); continuing beside ${plan.unit} main pid ${plan.mainPid}`);
  return false;
}

function readSystemdUserMainPid(unit: string): number | null {
  const result = spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", unit], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
  if (result.status !== 0) return null;
  const pid = Number(result.stdout.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function readParentPid(pid: number): number | null {
  try {
    const ppid = Number(/^PPid:\s*(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
    return Number.isSafeInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

function readProcessCommandLine(pid: number): string[] | null {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

async function stopDaemon(options: CliOptions, opts: { quietIfStopped?: boolean } = {}): Promise<void> {
  const port = daemonPortFromOptions(options);
  const timeoutMs = daemonShutdownTimeoutMs(options);
  const live = (await checkManagedDaemonHealth(port)).filter((entry) => daemonAlive(entry.health));
  if (live.length === 0) {
    if (!opts.quietIfStopped) console.error("Multiremi daemon is not running.");
    return;
  }

  for (const entry of live) {
    try {
      await requestDaemonShutdown(entry.port);
      console.error(`Stopping Multiremi daemon on port ${entry.port} (pid ${entry.health.pid ?? "unknown"})...`);
    } catch (err) {
      const pid = typeof entry.health.pid === "number" ? entry.health.pid : 0;
      if (pid > 0) {
        console.error(`Graceful shutdown failed on port ${entry.port}: ${err instanceof Error ? err.message : String(err)}. Sending SIGTERM to pid ${pid}.`);
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
    }
  }

  const deadline = Date.now() + timeoutMs;
  let remaining = live;
  while (Date.now() < deadline) {
    await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
    const reported = (await checkManagedDaemonHealth(port)).filter((entry) => daemonAlive(entry.health));
    const reportedPorts = new Set(reported.map((entry) => entry.port));
    remaining = [...reported];
    // A transient health miss is not proof that the old supervisor released
    // its root ownership. Retain an original entry while its PID is alive.
    for (const entry of live) {
      const pid = typeof entry.health.pid === "number" ? entry.health.pid : 0;
      if (!reportedPorts.has(entry.port) && pid > 0 && processIsAlive(pid)) {
        remaining.push(entry);
      }
    }
    if (remaining.length === 0) {
      console.error("Multiremi daemon stopped.");
      return;
    }
  }
  const owners = remaining.map((entry) => {
    const pid = entry.health.pid ?? "unknown";
    const tasks = entry.health.active_task_count ?? "unknown";
    return `port ${entry.port}, pid ${pid}, active tasks ${tasks}`;
  }).join("; ");
  throw new Error(
    `Multiremi daemon is still draining after ${timeoutMs}ms (${owners}). `
      + "No replacement daemon was started. Check `multiremi daemon status` and logs, then retry.",
  );
}

function daemonShutdownTimeoutMs(options: CliOptions): number {
  const option = options.shutdownTimeoutMs ?? options["shutdown-timeout-ms"];
  const value = Array.isArray(option) ? option.at(-1) : option;
  const raw = value ?? process.env.MULTIREMI_DAEMON_SHUTDOWN_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new Error("--shutdown-timeout-ms must be a positive integer");
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("--shutdown-timeout-ms must be a positive integer");
  }
  return parsed;
}

export function daemonStartupTimeoutMs(options: CliOptions): number {
  const option = options.startupTimeoutMs ?? options["startup-timeout-ms"];
  const value = Array.isArray(option) ? option.at(-1) : option;
  const raw = value ?? process.env.MULTIREMI_DAEMON_STARTUP_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_STARTUP_TIMEOUT_MS;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new Error("--startup-timeout-ms must be a positive integer");
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("--startup-timeout-ms must be a positive integer");
  }
  return parsed;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function daemonStatus(options: CliOptions): Promise<void> {
  const port = daemonPortFromOptions(options);
  const entries = await checkManagedDaemonHealth(port);
  const live = entries.filter((entry) => daemonAlive(entry.health));
  const output = stringOpt(options.output, undefined);
  if (output === "json" || Boolean(options.json)) {
    if (live.length === 1) {
      console.log(JSON.stringify(live[0].health, null, 2));
    } else {
      console.log(JSON.stringify({
        status: live.length > 0 ? "running" : "stopped",
        daemons: live.map((entry) => ({ port: entry.port, ...entry.health })),
      }, null, 2));
    }
    return;
  }
  if (live.length === 0) {
    console.log("Multiremi daemon: stopped");
    return;
  }
  for (const entry of live) {
    const health = entry.health;
    console.log(`Multiremi daemon (${health.provider ?? "runtime"}): ${health.status ?? "unknown"} (pid ${health.pid ?? "unknown"}, port ${entry.port})`);
    if (health.cli_version) console.log(`Version: ${health.cli_version}`);
    if (health.runtime_id) console.log(`Runtime: ${health.runtime_id}`);
    if (health.active_task_count !== undefined) console.log(`Active tasks: ${health.active_task_count}`);
    if (health.draining_task_count !== undefined) console.log(`Draining tasks: ${health.draining_task_count}`);
    if (health.outbox) {
      const pendingNonTerminal = health.outbox.pendingNonTerminal
        ?? Math.max(0, health.outbox.pending - health.outbox.pendingTerminal);
      const taskCount = health.outbox.pendingTasks === undefined
        ? ""
        : ` across ${health.outbox.pendingTasks} task(s)`;
      console.log(
        `Outbox: ${pendingNonTerminal} non-terminal, `
        + `${health.outbox.pendingTerminal} terminal${taskCount}`,
      );
    }
    if (health.workspace_cleanup_capability === "blocked") {
      console.log(`Workspace cleanup capability: blocked${health.workspace_cleanup_error ? ` (${health.workspace_cleanup_error})` : ""}`);
    } else if (health.workspace_cleanup_capability === "available") {
      console.log("Workspace cleanup capability: available");
    }
  }
}

async function daemonLogs(options: CliOptions): Promise<void> {
  const paths = multiremiDaemonPaths();
  if (!existsSync(paths.logPath)) {
    throw new Error(`no log file found at ${paths.logPath}; the daemon may not have been started in background mode`);
  }
  const lines = numberOpt(options.lines ?? options.n, undefined, 50);
  if (Boolean(options.follow) || Boolean(options.f)) {
    await followLog(paths.logPath, lines);
    return;
  }
  const raw = readFileSync(paths.logPath, "utf8");
  const selected = raw.split(/\r?\n/).filter((line, index, all) => index < all.length - 1 || line.length > 0).slice(-Math.max(0, lines));
  console.log(selected.join("\n"));
}

async function daemonService(options: CliOptions, positional: string[], programName: string): Promise<void> {
  const action = positional[0] ?? "install";
  const spec = buildMultiremiDaemonServiceSpec(options, programName, servicePlatformFromOptions(options));
  if (action === "print") {
    console.log(spec.content);
    return;
  }
  if (action === "install") {
    mkdirSync(dirname(spec.path), { recursive: true });
    writeFileSync(spec.path, spec.content, { mode: 0o644 });
    console.error(`Multiremi daemon service written: ${spec.path}`);
    if (Boolean(options.enable)) {
      runServiceCommands(spec.enableCommands);
      console.error("Multiremi daemon service enabled.");
    } else {
      console.error("Enable it with:");
      console.error(`  ${spec.enableCommands.map((command) => command.map(shellQuote).join(" ")).join(" && ")}`);
    }
    return;
  }
  if (action === "uninstall") {
    if (Boolean(options.disable)) runServiceCommands(spec.disableCommands);
    rmSync(spec.path, { force: true });
    console.error(`Multiremi daemon service removed: ${spec.path}`);
    return;
  }
  if (action === "status") {
    const installed = existsSync(spec.path);
    if (Boolean(options.json) || stringOpt(options.output, undefined) === "json") {
      console.log(JSON.stringify({
        installed,
        platform: spec.platform,
        path: spec.path,
        label: spec.label,
        unit_name: spec.unitName,
      }, null, 2));
      return;
    }
    console.log(`Multiremi daemon service: ${installed ? "installed" : "not installed"}`);
    console.log(`Platform: ${spec.platform}`);
    console.log(`Path: ${spec.path}`);
    return;
  }
  throw new Error("usage: multiremi daemon service [install|uninstall|status|print] [--platform launchd|systemd] [--enable|--disable]");
}

function seed(options: CliOptions): void {
  const provider = stringOpt(options.provider, process.env.MULTIREMI_PROVIDER) ?? "claude";
  const store = new MultiremiStore();
  const agent = store.ensureDefaultAgent(provider);
  console.log(`Default ${provider} agent: ${agent.id}`);
}

async function followLog(logPath: string, lines: number): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const tail = spawn("tail", ["-n", String(lines), "-f", logPath], { stdio: "inherit" });
    tail.on("error", reject);
    tail.on("exit", (code) => {
      if (code === 0 || code === null) resolvePromise();
      else reject(new Error(`tail exited with code ${code}`));
    });
  });
}

function formatRuntimeName(baseName: string | undefined, provider: string): string {
  return `${baseName ?? `${hostname()}-${Bun.env.USER ?? "local"}-bun-runtime`}-${provider}`;
}

export function resolveSetupConfig(
  current: MultiremiCliConfig,
  options: CliOptions,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  fallbackHostname = hostname(),
): MultiremiCliConfig {
  const next: MultiremiCliConfig = { ...current };
  const serverUrl = stringOpt(options.server ?? options["server-url"], environment.MULTIREMI_SERVER_URL);
  const workspaceId = stringOpt(options.workspace ?? options["workspace-id"], environment.MULTIREMI_WORKSPACE_ID);
  const token = stringOpt(options.token, environment.MULTIREMI_TOKEN);
  const provider = stringOpt(options.provider, environment.MULTIREMI_PROVIDER);
  const runtimeId = stringOpt(options.runtimeId ?? options["runtime-id"], environment.MULTIREMI_RUNTIME_ID);
  const runtimeName = stringOpt(options.name ?? options["runtime-name"], environment.MULTIREMI_RUNTIME_NAME);
  const deviceName = stringOpt(options["device-name"] ?? options.deviceName, environment.MULTIREMI_DEVICE_NAME);
  const daemonId = stringOpt(options.daemonId ?? options["daemon-id"], environment.MULTIREMI_DAEMON_ID);
  const maxConcurrency = stringOpt(options["max-concurrency"] ?? options.maxConcurrency, environment.MULTIREMI_MAX_CONCURRENCY);

  if (serverUrl) next.server_url = serverUrl.replace(/\/+$/, "");
  if (workspaceId) next.workspace_id = workspaceId;
  if (token) next.token = token;
  if (provider) next.provider = provider;
  if (runtimeId) next.runtime_id = runtimeId;
  if (runtimeName) next.runtime_name = runtimeName;
  if (daemonId) next.daemon_id = daemonId;
  if (deviceName && !next.daemon_id) {
    // Pin the machine's existing identity before the display name changes,
    // otherwise the daemon re-registers under a new id and orphans its old card.
    // MULTIREMI_DEVICE_NAME is dropped here: when the rename arrives through
    // that env var, keeping it would resolve the "before" identity to the new
    // name and defeat the pin.
    next.daemon_id = resolveDeviceName(
      {},
      current,
      { ...environment, MULTIREMI_DEVICE_NAME: undefined },
      fallbackHostname,
    );
  }
  if (deviceName) next.device_name = deviceName;
  if (maxConcurrency) {
    const n = parseInt(maxConcurrency, 10);
    if (!Number.isFinite(n) || n < 1) {
      throw new Error("--max-concurrency must be an integer >= 1");
    }
    next.max_concurrency = n;
  }
  return next;
}

export function resolveDeviceName(
  options: CliOptions,
  config: MultiremiCliConfig,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  fallbackHostname = hostname(),
): string {
  const runtimeName = stringOpt(options.name, environment.MULTIREMI_RUNTIME_NAME)
    ?? config.runtime_name
    ?? undefined;
  return stringOpt(options["device-name"] ?? options.deviceName, environment.MULTIREMI_DEVICE_NAME)
    ?? config.device_name
    ?? runtimeName
    ?? `${fallbackHostname}-${environment.USER ?? "local"}`;
}

function formatListenUrls(host: string, port: number): string[] {
  if (host !== "0.0.0.0" && host !== "::") return [`http://${host}:${port}`];
  const urls = [`http://127.0.0.1:${port}`];
  for (const address of localIPv4Addresses()) {
    urls.push(`http://${address}:${port}`);
  }
  return [...new Set(urls)];
}

function localIPv4Addresses(): string[] {
  const result: string[] = [];
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) result.push(entry.address);
    }
  }
  return result;
}

async function waitForShutdown(stop: () => void): Promise<void> {
  let resolve!: () => void;
  const done = new Promise<void>((r) => { resolve = r; });
  const shutdown = () => {
    stop();
    resolve();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await done;
}

export const run = runMultiremi;

function readCgroupOrNull(): string | null {
  try { return readFileSync("/proc/self/cgroup", "utf8"); } catch { return null; }
}
