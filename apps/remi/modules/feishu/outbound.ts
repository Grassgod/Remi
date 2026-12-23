import { feishuTransportError } from "@connectors/feishu/native-cot.js";
import { formatMentionForCard } from "@connectors/feishu/mention.js";
import { buildFinalCard } from "@connectors/feishu/streaming/card-elements.js";
import { FeishuTaskMetadata } from "@connectors/feishu/task-metadata.js";
import {
  registerDecisionCardInteraction,
  registerIssueDecisionCardInteraction,
  registerTaskInteraction,
  buildTaskInteractionCard,
} from "@connectors/feishu/task-interaction.js";
import { FeishuDeliveryError } from "@shared/feishu-delivery-error.js";
import { DECISION_RECIPIENT_SENTINEL, decodeDecisionCardBody, questionCardIdempotencyKey } from "@shared/feishu-task-card.js";
import type {
  FeishuDecisionDegradeReason,
  MultiremiFeishuBotOutboundDelivery,
} from "@multiremi/contracts/types.js";
import type { FeishuOutboundOptions } from "@multiremi/worker/feishu-concierge.js";
import type { FeishuChannelHandle } from "./channel.js";
import { subscribeFeishuTask } from "./trace.js";
import type { FeishuRuntime } from "./port.js";
import { createLogger } from "@shared/logger.js";

const log = createLogger("multiremi-cli");

export async function sendReceiptLane(handle: FeishuChannelHandle, delivery: MultiremiFeishuBotOutboundDelivery,
  options?: FeishuOutboundOptions): Promise<{ messageId: string }> {
  if (!handle.sendProactiveReceipt || !delivery.targetMessageId || !delivery.receiptState) {
    throw new FeishuDeliveryError("Receipt delivery is missing its target or state", false);
  }
  options?.signal.throwIfAborted();
  await handle.sendProactiveReceipt(delivery.targetMessageId, delivery.receiptState, options?.signal);
  return { messageId: delivery.targetMessageId };
}

export async function sendResultCardLane(handle: FeishuChannelHandle, delivery: MultiremiFeishuBotOutboundDelivery,
  options?: FeishuOutboundOptions, daemon?: Pick<FeishuRuntime, "subscribeTrace" | "getFeishuBotTaskSnapshot">): Promise<{ messageId: string }> {
  options?.signal.throwIfAborted();
  let mentionOpenId = delivery.mention?.resolvedOpenId;
  if (delivery.mention && mentionOpenId === undefined) {
    if (!options?.prepareMention) throw new Error("Feishu mention checkpoint is unavailable");
    mentionOpenId = await options.prepareMention(await handle.resolveProactiveMention(delivery.chatId, delivery.mention, options.signal));
  }
  let cardInput = JSON.parse(delivery.body) as Parameters<typeof buildFinalCard>[0] & { elapsedSeconds?: number };
  if (daemon && delivery.taskId) {
    try {
      const metadata = await readFeishuResultMetadata(daemon, delivery.taskId, cardInput.agentName,
        cardInput.elapsedSeconds, options?.signal);
      cardInput = { ...cardInput, ...metadata };
    } catch {
      options?.signal.throwIfAborted();
      // Metadata is optional. An offline trace must not suppress the answer.
      log.warn(`Feishu result metadata unavailable for ${delivery.taskId}; sending the durable answer`);
    }
  }
  options?.signal.throwIfAborted();
  const sent = await handle.sendProactiveCard({ chatId: delivery.chatId, replyToMessageId: delivery.replyToMessageId ?? undefined,
    card: buildFinalCard({ ...cardInput, mentionOpenId: mentionOpenId ?? undefined }), idempotencyKey: delivery.idempotencyKey });
  if (!sent.messageId || sent.messageId === "unknown") throw new FeishuDeliveryError("Result acknowledgement missing", true);
  return sent;
}

/**
 * Read canonical trace on the host, outside the server's synchronous DB path.
 * `turn.completed` carries the final model, context and tool count, so the read
 * stops there; a trace that closes without one (a v1 trace) ends at its
 * terminal snapshot. `elapsed` is the queued body's Task time, when it has one.
 */
export async function readFeishuResultMetadata(
  daemon: Pick<FeishuRuntime, "subscribeTrace" | "getFeishuBotTaskSnapshot">,
  taskId: string, agentName: string | null | undefined, elapsed: number | undefined,
  signal?: AbortSignal, timeoutMs = 5_000,
): Promise<ReturnType<FeishuTaskMetadata["render"]>> {
  const abort = new AbortController();
  const bounded = AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]);
  bounded.throwIfAborted();
  const metadata = new FeishuTaskMetadata(agentName);
  const timer = setTimeout(() => abort.abort(new Error("Feishu result metadata timed out")), timeoutMs);
  let onAbort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(bounded.reason);
    bounded.addEventListener("abort", onAbort, { once: true });
  });
  const reading = (async () => {
    let snapshotElapsed: number | undefined;
    for await (const event of subscribeFeishuTask(daemon, taskId, bounded)) {
      if (event.kind === "message") {
        metadata.accept(event.message);
        if (metadata.completed) break;
      } else {
        const start = Date.parse(event.snapshot.startedAt ?? ""), end = Date.parse(event.snapshot.completedAt ?? "");
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) snapshotElapsed = Math.round((end - start) / 1000);
      }
    }
    return metadata.render(elapsed ?? metadata.durationSeconds ?? snapshotElapsed ?? 0);
  })();
  try { return await Promise.race([reading, interrupted]); }
  finally {
    clearTimeout(timer);
    bounded.removeEventListener("abort", onAbort);
    abort.abort();
  }
}

export async function sendInteractionCardLane(handle: FeishuChannelHandle, delivery: MultiremiFeishuBotOutboundDelivery,
  options?: FeishuOutboundOptions, daemon?: FeishuRuntime, displayName?: string): Promise<{ messageId: string }> {
  const taskId = delivery.taskId, requestId = delivery.humanRequestId;
  if (!daemon || !options || !taskId || !requestId) throw new FeishuDeliveryError("Interaction transport is unavailable", false);
  options.signal.throwIfAborted();
  let request = await daemon.getFeishuBotHumanRequest(taskId, requestId);
  if (!request) throw new FeishuDeliveryError("Interaction request is unavailable", true);
  if (!delivery.resumeMessageId && request.status !== "pending") return { messageId: "" };
  const cardInput = JSON.parse(delivery.body) as { agentName?: string; sessionId?: string | null; routeRevision?: number; fallbackText?: string };
  if (cardInput.routeRevision !== undefined && request.payload.route_revision !== cardInput.routeRevision)
    throw new FeishuDeliveryError("Interaction question route changed", false);
  if (delivery.degraded) {
    const sent = await handle.sendProactiveThreadReply({ chatId: delivery.chatId,
      replyToMessageId: delivery.replyToMessageId ?? undefined, body: cardInput.fallbackText ?? "请在 Remi 工作台处理原问题。",
      idempotencyKey: delivery.idempotencyKey });
    await options.onStarted?.(sent.messageId);
    return sent;
  }
  const recipientOpenId = delivery.interactionOpenId
    ?? await handle.resolveProactiveMention(delivery.chatId, { mode: "group_owner" }, options.signal) ?? undefined;
  const agentName = cardInput.agentName ?? displayName;
  const sessionId = (await daemon.getFeishuBotTaskSnapshot(taskId)).sessionId ?? cardInput.sessionId;
  if (!recipientOpenId) throw new FeishuDeliveryError("Interaction recipient is unavailable", false);
  const card = delivery.resumeMessageId ? null : await daemon.prepareTaskHumanRequestCard(requestId, recipientOpenId);
  if (!delivery.resumeMessageId && !card) throw new FeishuDeliveryError("Interaction question is no longer authorized for this recipient", false);
  const messageId = delivery.resumeMessageId ?? (await handle.sendProactiveCard({ chatId: delivery.chatId,
    replyToMessageId: delivery.replyToMessageId ?? undefined,
    card: card!,
    idempotencyKey: questionCardIdempotencyKey(card!, delivery.idempotencyKey) })).messageId;
  if (!messageId || messageId === "unknown") throw new FeishuDeliveryError("Interaction acknowledgement missing", true);
  await options.onStarted?.(messageId);
  const registration = registerTaskInteraction({ appId: handle.appId, messageId, agentName, sessionId });
  const waitAbort = new AbortController();
  const waitSignal = AbortSignal.any([options.signal, waitAbort.signal]);
  try {
    if (request.status === "pending") {
      const settled = await Promise.race([
        registration.wait(waitSignal).then(value => ({ source: "local" as const, value })),
        daemon.waitFeishuBotHumanRequestSettled(requestId, waitSignal).then(value => ({ source: "daemon" as const, value })),
      ]);
      options.signal.throwIfAborted();
      if (settled.source === "local" && settled.value) request = settled.value;
      else request = await daemon.getFeishuBotHumanRequest(taskId, requestId) ?? request;
      if (request.status === "pending") throw new FeishuDeliveryError("Interaction request has not settled", true);
    }
    await handle.updateProactiveCard(messageId, buildTaskInteractionCard(request, { agentName, sessionId, receipt: true }));
    return { messageId };
  } finally { waitAbort.abort(); registration.dispose(); }
}

/**
 * Render one decision-card lane (MUL-407). The control plane builds the card
 * JSON and owns the request's lifecycle; the host resolves the @, sends or
 * patches the message, registers the click, and degrades to text when the card
 * cannot reach anybody.
 *
 * Three degradations land here, and all three end in the same place — plain
 * text carrying the question, its options and the workbench link:
 * - the control plane already decided nobody is addressable (`delivery.degraded`);
 * - the `group_owner` lookup this process performs comes back empty;
 * - Feishu rejects the card with an error that retrying cannot fix.
 * In the latter two the host reports the reason with the send, so the control
 * plane skips both the terminal patch and the reminder's @.
 */
/** Read the canonical decision identity before updating its exact transport message. */
export async function patchDecisionMessageCard(
  handle: FeishuChannelHandle,
  delivery: MultiremiFeishuBotOutboundDelivery,
  daemon?: FeishuRuntime,
): Promise<{ messageId: string }> {
  const envelope = decodeDecisionCardBody(delivery.body);
  const messageId = envelope?.message_id;
  const target = delivery.targetMessageId;
  if (!envelope) throw new FeishuDeliveryError("Decision card patch body is not a card envelope", false);
  if (!messageId) throw new FeishuDeliveryError("Decision card patch names no unified message_id", false);
  if (!target) throw new FeishuDeliveryError("Decision card patch names no transport target", false);
  if (!daemon) throw new FeishuDeliveryError("Decision message transport is unavailable", true);
  const { message } = await daemon.getFeishuDecisionMessage(messageId);
  if (message.id !== messageId || message.message_kind !== "decision" || !message.resolved_at && !message.deleted_at)
    throw new FeishuDeliveryError("Decision message has not settled", false);
  await handle.updateProactiveCard(target, envelope.card);
  return { messageId: target };
}

export async function sendDecisionLane(
  handle: FeishuChannelHandle,
  delivery: MultiremiFeishuBotOutboundDelivery,
  options?: FeishuOutboundOptions,
  daemon?: FeishuRuntime,
): Promise<{ messageId: string }> {
  const envelope = decodeDecisionCardBody(delivery.body);
  if (delivery.kind === "decision_card_patch") return patchDecisionMessageCard(handle, delivery, daemon);
  if (delivery.kind === "decision_reminder") {
    if (envelope && delivery.targetMessageId) await handle.updateProactiveCard(delivery.targetMessageId, envelope.card);
    const body = envelope?.fallback_text ?? delivery.body;
    const mention = delivery.mention;
    const openId = cleanMentionOpenId(mention?.resolvedOpenId ?? mention?.openId);
    return handle.sendProactiveThreadReply({
      chatId: delivery.chatId,
      replyToMessageId: delivery.replyToMessageId ?? undefined,
      body: openId ? `${formatMentionForCard({ openId, name: "", key: "" })} ${body}` : body,
      idempotencyKey: delivery.idempotencyKey,
    });
  }
  const degrade = async (reason: FeishuDecisionDegradeReason, openId: string | null) => {
    const body = envelope?.fallback_text?.trim() || delivery.body;
    const sent = await handle.sendProactiveThreadReply({
      chatId: delivery.chatId,
      replyToMessageId: delivery.replyToMessageId ?? undefined,
      body: reason === "send_failed" && openId ? `${formatMentionForCard({ openId, name: "", key: "" })} ${body}` : body,
      idempotencyKey: delivery.idempotencyKey,
    });
    await options?.onDecisionSent?.({ messageId: sent.messageId, interactionOpenId: openId, degraded: reason });
    return sent;
  };
  // The control plane already knows nobody can be addressed.
  if (delivery.degraded) return degrade(delivery.degraded, null);
  if (!envelope) throw new FeishuDeliveryError("Decision card body is not a card envelope", true);
  // `person` names the recipient on the delivery; only `group_owner` needs the
  // bot token, which is why this process performs that lookup.
  const resolved = cleanMentionOpenId(delivery.interactionOpenId)
    ?? cleanMentionOpenId(await handle.resolveProactiveMention(delivery.chatId, { mode: "group_owner" }, options?.signal));
  options?.signal?.throwIfAborted();
  if (!resolved) return degrade("unresolved_recipient", null);
  const card = withDecisionRecipient(envelope.card, resolved);
  let sent: { messageId: string };
  try {
    sent = await handle.sendProactiveCard({
      chatId: delivery.chatId,
      replyToMessageId: delivery.replyToMessageId ?? undefined,
      card,
      idempotencyKey: questionCardIdempotencyKey(card, delivery.idempotencyKey),
    });
  } catch (error) {
    const failure = feishuTransportError("Decision card", error);
    // A retryable failure stays on the outbox backoff; only a terminal rejection
    // is worth replacing with text, because retrying it cannot succeed.
    if (failure.retryable) throw failure;
    return degrade("send_failed", resolved);
  }
  // Only a card that actually reached the chat is clickable. Registered here
  // rather than from a Task stream because this lane has none — and persisted
  // against the request id so a restart can re-register it.
  registerDecisionCardClick({
    daemon, appId: handle.appId, chatId: delivery.chatId, messageId: sent.messageId,
    recipientOpenId: resolved, taskId: delivery.humanRequestTaskId, requestId: delivery.humanRequestId,
  });
  await options?.onDecisionSent?.({ messageId: sent.messageId, interactionOpenId: resolved, degraded: null });
  return sent;
}

/** Accept only a real bot-scoped open_id; anything else means "no recipient". */
function cleanMentionOpenId(value: unknown): string | null {
  return typeof value === "string" && /^ou_[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}

/**
 * Render one Issue decision lane (MUL-412).
 *
 * Same three shapes as a human-request decision lane — send the card, rewrite it
 * in place, post the one text nudge — but the identity is the decision rather
 * than a Task's human request, and the answer is submitted with the operator's
 * open_id so the server can map it to a member itself.
 */
export async function sendIssueDecisionLane(
  handle: FeishuChannelHandle,
  delivery: MultiremiFeishuBotOutboundDelivery,
  options?: FeishuOutboundOptions,
  daemon?: FeishuRuntime,
): Promise<{ messageId: string }> {
  if (delivery.kind === "decision_card_patch") return patchDecisionMessageCard(handle, delivery, daemon);
  const issueId = delivery.decisionIssueId;
  const decisionId = delivery.decisionId;
  if (!issueId || !decisionId) throw new FeishuDeliveryError("Decision delivery names no decision", false);
  const envelope = decodeDecisionCardBody(delivery.body);
  if (delivery.kind === "decision_reminder") {
    if (envelope && delivery.targetMessageId) await handle.updateProactiveCard(delivery.targetMessageId, envelope.card);
    const body = envelope?.fallback_text ?? delivery.body;
    const mention = delivery.mention;
    const openId = cleanMentionOpenId(mention?.resolvedOpenId ?? mention?.openId);
    return handle.sendProactiveThreadReply({
      chatId: delivery.chatId,
      replyToMessageId: delivery.replyToMessageId ?? undefined,
      body: openId ? `${formatMentionForCard({ openId, name: "", key: "" })} ${body}` : body,
      idempotencyKey: delivery.idempotencyKey,
    });
  }
  const degrade = async (reason: FeishuDecisionDegradeReason, openId: string | null) => {
    const body = envelope?.fallback_text?.trim() || delivery.body;
    const sent = await handle.sendProactiveThreadReply({
      chatId: delivery.chatId,
      replyToMessageId: delivery.replyToMessageId ?? undefined,
      body: reason === "send_failed" && openId ? `${formatMentionForCard({ openId, name: "", key: "" })} ${body}` : body,
      idempotencyKey: delivery.idempotencyKey,
    });
    await options?.onDecisionSent?.({ messageId: sent.messageId, interactionOpenId: openId, degraded: reason });
    return sent;
  };
  if (delivery.degraded) return degrade(delivery.degraded, null);
  if (!envelope) throw new FeishuDeliveryError("Decision card body is not a card envelope", true);
  const resolved = cleanMentionOpenId(delivery.interactionOpenId)
    ?? cleanMentionOpenId(await handle.resolveProactiveMention(delivery.chatId, { mode: "group_owner" }, options?.signal));
  options?.signal?.throwIfAborted();
  if (!resolved) return degrade("unresolved_recipient", null);
  const card = withDecisionRecipient(envelope.card, resolved);
  let sent: { messageId: string };
  try {
    sent = await handle.sendProactiveCard({
      chatId: delivery.chatId,
      replyToMessageId: delivery.replyToMessageId ?? undefined,
      card,
      idempotencyKey: questionCardIdempotencyKey(card, delivery.idempotencyKey),
    });
  } catch (error) {
    const failure = feishuTransportError("Decision card", error);
    if (failure.retryable) throw failure;
    return degrade("send_failed", resolved);
  }
  registerIssueDecisionCardClick({
    daemon, appId: handle.appId, chatId: delivery.chatId, messageId: sent.messageId,
    recipientOpenId: resolved, issueId, decisionId,
  });
  await options?.onDecisionSent?.({ messageId: sent.messageId, interactionOpenId: resolved, degraded: null });
  return sent;
}

/**
 * Re-register every still-pending card this Runtime sent (MUL-407).
 *
 * The click handler lives in this process; a restart empties it while the card
 * stays visible in Feishu. Recovery cannot replay a presentation checkpoint the
 * way a Task-stream card does, so it rebuilds each registration from the
 * delivery row the control plane kept — the request identity the callback name
 * is derived from, plus the recipient the card was addressed to.
 */
export async function restoreDecisionCardClicks(daemon: FeishuRuntime, handle: FeishuChannelHandle): Promise<void> {
  const cards = await daemon.listFeishuBotDecisionCards();
  for (const card of cards) {
    registerDecisionCardClick({
      daemon, appId: handle.appId, chatId: card.chatId, messageId: card.messageId,
      recipientOpenId: card.recipientOpenId, taskId: card.taskId, requestId: card.requestId,
    });
  }
  // The Issue-decision family (MUL-412) is keyed by decision rather than Task,
  // so it is recovered from its own list.
  const decisions = await daemon.listFeishuIssueDecisionCards();
  for (const card of decisions) {
    registerIssueDecisionCardClick({
      daemon, appId: handle.appId, chatId: card.chatId, messageId: card.messageId,
      recipientOpenId: card.recipientOpenId, issueId: card.issueId, decisionId: card.decisionId,
    });
  }
  const total = cards.length + decisions.length;
  if (total) log.info(`Re-registered ${total} decision card(s) for clicks`);
}

/**
 * Register the click handler for a card this host just sent (MUL-407).
 *
 * The callback name is derived from the request identity, so answering only
 * needs the task and request ids — both persisted on the delivery, which is why
 * a restarted host can rebuild this registration without remembering anything
 * from the send that is now gone.
 */
function registerDecisionCardClick(input: {
  daemon?: FeishuRuntime;
  appId?: string | null;
  chatId: string;
  messageId: string;
  recipientOpenId: string;
  taskId?: string | null;
  requestId?: string | null;
}): void {
  const { daemon, chatId, messageId, recipientOpenId } = input;
  const appId = input.appId?.trim();
  const taskId = input.taskId?.trim();
  const requestId = input.requestId?.trim();
  if (!daemon || !appId || !taskId || !requestId) return;
  registerDecisionCardInteraction({
    appId, messageId,
  });
}

/**
 * Register the click handler for an Issue decision card this host just sent or
 * recovered (MUL-412). The callback name derives from the Issue and the
 * decision, so a restart only needs those two ids plus the recipient.
 */
function registerIssueDecisionCardClick(input: {
  daemon?: FeishuRuntime;
  appId?: string | null;
  chatId: string;
  messageId: string;
  recipientOpenId: string;
  issueId?: string | null;
  decisionId?: string | null;
}): void {
  const { daemon, chatId, messageId, recipientOpenId } = input;
  const appId = input.appId?.trim();
  const issueId = input.issueId?.trim();
  const decisionId = input.decisionId?.trim();
  if (!daemon || !appId || !issueId || !decisionId) return;
  registerIssueDecisionCardInteraction({
    appId, messageId,
  });
}

/** Replace the unresolved @ sentinel with the resolved open_id, or drop it. */
function withDecisionRecipient(card: Record<string, unknown>, openId: string | null): Record<string, unknown> {
  const elements = (card.body as { elements?: unknown } | undefined)?.elements;
  if (!Array.isArray(elements)) return card;
  const marker = `<at id=${DECISION_RECIPIENT_SENTINEL}></at>`;
  const resolved = openId && /^ou_[A-Za-z0-9_-]+$/.test(openId) ? `<at id=${openId}></at>` : null;
  card.body = {
    ...(card.body as Record<string, unknown>),
    elements: elements.flatMap((element) => {
      if (!element || typeof element !== "object") return [element];
      const row = element as Record<string, unknown>;
      if (row.tag !== "markdown" || typeof row.content !== "string") return [element];
      if (resolved) return [{ ...row, content: row.content.replace(marker, resolved) }];
      return row.content === marker ? [] : [row];
    }),
  };
  return card;
}
