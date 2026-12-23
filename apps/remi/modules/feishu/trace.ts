import type { TraceAgentMessageItem, TraceEvent, TraceTurn } from "@multiremi/contracts/trace.js";
import { completeTurn } from "@shared/turn-trace.js";
import type { TaskStreamEvent } from "@connectors/base.js";
import { FEISHU_COMMAND_PROVIDER } from "@connectors/feishu/task-metadata.js";
import type { FeishuRuntime } from "./port.js";

export async function* subscribeFeishuTask(
  daemon: Pick<FeishuRuntime, "subscribeTrace" | "getFeishuBotTaskSnapshot">,
  taskId: string,
  signal?: AbortSignal,
  throughSeq = 0,
): AsyncGenerator<TaskStreamEvent> {
  const batches: Array<{ events: TraceEvent[]; closed: boolean; consumed: () => void }> = [];
  const pendingAcks = new Set<() => void>();
  let wake: (() => void) | undefined;
  let active = true;
  let unsubscribe: (() => Promise<void>) | undefined;
  let subscriptionFailed = false;
  let subscriptionError: unknown;
  let subscribing: Promise<void> | undefined;
  const onAbort = () => wake?.();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    // A-0's cursor is exclusive. Reconnects and gap filling belong to subscribeTrace.
    // Await consumption of each bounded batch before gap fill fetches another
    // page. Subscribe concurrently: implementations may deliver before their
    // subscribeTrace promise returns, so awaiting it here could deadlock.
    subscribing = daemon.subscribeTrace(taskId, throughSeq, (events, closed) => {
      if (!active) return;
      const consumed = new Promise<void>(resolve => {
        const release = () => { pendingAcks.delete(release); resolve(); };
        pendingAcks.add(release);
        batches.push({ events, closed, consumed: release });
      });
      wake?.();
      return consumed;
    }).then(stop => { unsubscribe = stop; }, error => {
      subscriptionFailed = true;
      subscriptionError = error;
      wake?.();
    });
    for (;;) {
      signal?.throwIfAborted();
      if (subscriptionFailed) throw subscriptionError;
      const batch = batches.shift();
      if (!batch) {
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
        continue;
      }
      for (const message of batch.events) {
        signal?.throwIfAborted();
        yield { kind: "message", message };
      }
      batch.consumed();
      if (batch.closed) {
        // One final read supplies display metadata; closed alone ends the subscription.
        signal?.throwIfAborted();
        const snapshot = await daemon.getFeishuBotTaskSnapshot(taskId);
        signal?.throwIfAborted();
        yield { kind: "snapshot", snapshot };
        return;
      }
    }
  } finally {
    active = false;
    for (const release of [...pendingAcks]) release();
    signal?.removeEventListener("abort", onAbort);
    await subscribing;
    await unsubscribe?.();
  }
}

/**
 * A host command reply (`/new`, `/stop`, `/status`, ...) as a one-item turn, so
 * it reaches the card through the same Task presenter: `turn.started`, the
 * final `agent_message`, `turn.completed`, then the terminal snapshot.
 */
export async function* singleMessageStream(text: string, taskId: string): AsyncGenerator<TaskStreamEvent> {
  const ts = new Date().toISOString();
  const reply: TraceAgentMessageItem = { id: "msg:reply", parent_id: null, status: "completed", started_at: ts,
    completed_at: ts, type: "agent_message", text, phase: "final" };
  const turn: TraceTurn = { id: taskId, turn_id: null, agent_id: taskId, agent_name: null, provider: FEISHU_COMMAND_PROVIDER,
    requested_model: null, model: null, status: "running", error: null, started_at: ts, completed_at: null, duration_ms: null,
    final_item_id: null, final_started_at: null, context_usage: null,
    stats: { item_count: 0, tool_call_count: 0, process_item_count: 0, type_histogram: [] } };
  yield { kind: "message", message: { seq: 1, ts, type: "turn.started", turn } };
  yield { kind: "message", message: { seq: 2, ts, type: "item.completed", item: reply } };
  yield { kind: "message", message: { seq: 3, ts, type: "turn.completed",
    turn: completeTurn({ turn, items: [reply] }, { status: "completed", completedAt: ts })! } };
  yield {
    kind: "snapshot",
    snapshot: { taskId, status: "completed", result: text, error: null, sessionId: null, workDir: null, usage: [] },
  };
}
