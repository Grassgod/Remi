import { createHash } from "node:crypto";
import { registerQuestionCardClient } from "@connectors/feishu/task-interaction.js";
import { FeishuConciergeError, type FeishuConciergeHost } from "@multiremi/worker/feishu-concierge.js";
import { redactFeishuBotError } from "@multiremi/feishu-bot/diagnostics.js";
import { createLogger } from "@shared/logger.js";
import { bootFeishuChannel, type FeishuChannelHandle } from "./channel.js";
import type { FeishuRuntime } from "./port.js";
import {
  restoreDecisionCardClicks, patchDecisionMessageCard, sendReceiptLane,
  sendResultCardLane, sendInteractionCardLane, sendIssueDecisionLane, sendDecisionLane,
} from "./outbound.js";
import { createFeishuTaskHandler } from "./tasks.js";
import { subscribeFeishuTask } from "./trace.js";

const log = createLogger("multiremi-cli");

/**
 * Host the Workspace-configured Feishu concierge (MUL-206).
 *
 * The supervisor in `packages/server/src/worker/feishu-concierge.ts` decides
 * *whether* the bot should run; this decides *how* to boot its transport.
 * Everything the channel needs — the Agent row and credentials — arrives in
 * the assignment. The workspace can switch bots or Agents remotely.
 *
 * Read the current lease and channel at call time to avoid a stale binding
 * when the control plane reassigns the bot.
 */
export function controlPlaneConciergeHost(deps: {
  daemon: () => FeishuRuntime | undefined;
  workspacesRoot: () => string | undefined;
  current: () => FeishuChannelHandle | null;
  attach: (handle: FeishuChannelHandle | null) => void;
  /** Overridden by tests; booting a real channel needs a Feishu app. */
  boot?: typeof bootFeishuChannel;
}): FeishuConciergeHost {
  const boot = deps.boot ?? bootFeishuChannel;
  let noMentionChatIds = new Set<string>();
  let displayName = "Remi";
  let stopQuestionCardClient: (() => void) | undefined;
  return {
    setNoMentionChatIds(chatIds) { noMentionChatIds = new Set(chatIds); },
    async start(assignment) {
      const daemon = deps.daemon();
      const workspacesRoot = deps.workspacesRoot();
      // The daemon and workspace root are still mandatory because the channel
      // submits every message through the canonical Chat/Task path. Sender
      // identity and membership are classified there using union_id; an
      // app-scoped open_id must not be used as an admission gate.
      if (!daemon || !workspacesRoot) {
        throw new FeishuConciergeError(
          "the Multiremi daemon is not available to run Feishu tasks",
          "runtime_unavailable",
        );
      }
      const { config, agent } = assignment;
      stopQuestionCardClient?.();
      stopQuestionCardClient = registerQuestionCardClient(config.app_id, {
        getRequest: messageId => daemon.getMessageHumanRequest(messageId),
        respond: (messageId, response, credential) => daemon.respondFeishuBotHumanRequest(messageId, response, credential),
        getDecision: messageId => daemon.getFeishuIssueDecision(messageId),
        answer: (messageId, answer, credential) => daemon.answerFeishuIssueDecision(messageId, { answer, ...credential }),
      });
      displayName = agent.name;
      const handle = await boot(
        async () => true,
        {
          daemonPort: daemon.localPort(),
          workspacesRoot,
          ensureTopicWorkspace: (sessionKey, topicId) => daemon.ensureTopicWorkspace(sessionKey, topicId),
          credentials: {
            appId: config.app_id,
            appSecret: config.app_secret,
            domain: config.domain,
          },
          taskHandler: createFeishuTaskHandler(daemon, config.revision, agent.name),
          groupPolicy: { getByChatId: chatId => noMentionChatIds.has(chatId) ? { monitor: true, replyMode: "thread" } : null },
          abortTask: async (sessionKey) => {
            await daemon.cancelFeishuBotSessionTask(config.revision, sessionKey);
          },
        },
      );
      deps.attach(handle);
      daemon.setBotMenuPublisher(handle.publishBotMenu);
      // The click map is process-local, so a restart empties it while the cards
      // stay on screen. Re-register from the control plane before serving.
      await restoreDecisionCardClicks(daemon, handle).catch((error: unknown) => {
        log.warn(`Decision card recovery failed: ${redactFeishuBotError(error)}`);
      });
      // `handle.start` runs for the life of the channel. Nobody awaits it here —
      // the daemon loop owns the process lifetime — so a connector that dies on
      // its own is reported back rather than leaving the settings page showing
      // `online` for a bot that stopped answering.
      void handle.start.catch((error: unknown) => {
        if (deps.current() !== handle) return;
        deps.attach(null);
        daemon.setBotMenuPublisher(null);
        void daemon.reportFeishuConciergeFailure(error);
      });
      return { botName: agent.name };
    },
    async stop() {
      stopQuestionCardClient?.();
      stopQuestionCardClient = undefined;
      const handle = deps.current();
      deps.attach(null);
      deps.daemon()?.setBotMenuPublisher(null);
      if (handle) await handle.stop();
    },
    async sendOutbound(delivery, options) {
      const handle = deps.current();
      if (!handle) throw new Error("Feishu concierge channel is not running");
      if (delivery.kind === "decision_card_patch") return patchDecisionMessageCard(handle, delivery, deps.daemon());
      if (delivery.kind === "receipt") return sendReceiptLane(handle, delivery, options);
      if (delivery.kind === "result_card") return sendResultCardLane(handle, delivery, options, deps.daemon());
      if (delivery.kind === "interaction_card") return sendInteractionCardLane(handle, delivery, options, deps.daemon(), displayName);
      if (delivery.kind && delivery.kind !== "cot") {
        // Two card families share the lane and the kinds (MUL-407, MUL-412).
        // A decision delivery names its decision; everything else is a
        // human-request card.
        return delivery.decisionId
          ? sendIssueDecisionLane(handle, delivery, options, deps.daemon())
          : sendDecisionLane(handle, delivery, options, deps.daemon());
      }
      if (delivery.attachments?.length) {
        const daemon = deps.daemon();
        if (!daemon) throw new Error("Attachment transport is unavailable");
        let result: { messageId: string } | undefined;
        const replyToMessageId = delivery.replyToMessageId ?? delivery.threadId ?? undefined;
        if (delivery.body.trim()) {
          options?.signal.throwIfAborted();
          result = await handle.sendProactiveThreadReply({ chatId: delivery.chatId, replyToMessageId,
            body: delivery.body, idempotencyKey: delivery.idempotencyKey });
        }
        for (const attachment of delivery.attachments) {
          options?.signal.throwIfAborted();
          const buffer = await daemon.downloadFeishuBotOutboundAttachment(delivery.id, delivery.claimToken, attachment.id);
          options?.signal.throwIfAborted();
          result = await handle.sendProactiveAttachment({ chatId: delivery.chatId, replyToMessageId,
            buffer, filename: attachment.filename, contentType: attachment.contentType, signal: options?.signal,
            // Feishu UUIDs allow at most 50 characters. Hash stable delivery and
            // attachment IDs so retries reuse the same UUID even after a crash.
            idempotencyKey: createHash("sha256").update(`${delivery.idempotencyKey}:${attachment.id}`).digest("hex").slice(0, 40) });
        }
        return result!;
      }
      if (delivery.taskId) {
        const daemon = deps.daemon();
        if (!daemon || !options) throw new Error("Task stream transport is unavailable");
        const taskId = delivery.taskId;
        let mentionOpenId: string | null | undefined = delivery.mention?.resolvedOpenId;
        if (delivery.mention && mentionOpenId === undefined) {
          if (!options.prepareMention) throw new Error("Feishu mention checkpoint is unavailable");
          const candidate = await handle.resolveProactiveMention(delivery.chatId, delivery.mention, options.signal);
          options.signal.throwIfAborted();
          mentionOpenId = await options.prepareMention(candidate);
        }
        options.signal.throwIfAborted();
        const interactionOpenId = delivery.interactionOpenId ?? delivery.presentation?.interactionOpenId ?? mentionOpenId
          ?? (delivery.presentation ? await handle.resolveProactiveMention(delivery.chatId, { mode: "group_owner" }, options.signal) : undefined);
        const threadId = delivery.threadId ?? delivery.replyToMessageId;
        const sessionKey = threadId ? `${delivery.chatId}:thread:${threadId}` : delivery.chatId;
        return handle.streamProactiveTask(delivery.chatId, sessionKey,
          // Replay the canonical prefix to reconstruct held final/candidate
          // text and metadata. Presentation throughSeq suppresses native sends;
          // the subscription's live reconnect cursor still resumes incrementally.
          subscribeFeishuTask(daemon, taskId, options.signal), {
            // `null` until the first snapshot pins the provider session, so the
            // card opens as "刚醒来的 <agent>" instead of a bare agent name.
            taskId, displayName, sessionId: null, signal: options.signal,
            getHumanRequest: requestId => daemon.getFeishuBotHumanRequest(taskId, requestId),
            prepareHumanRequestCard: (requestId, openId) => daemon.prepareTaskHumanRequestCard(requestId, openId),
          }, {
            ...(delivery.kind === "cot" ? { lane: "cot" as const } : {}),
            replyToMessageId: delivery.replyToMessageId ?? undefined,
            receiptMessageIds: delivery.receiptMessageIds,
            mentionOpenId: mentionOpenId ?? undefined,
            // A resume message ID without a presentation checkpoint is an older
            // daemon's streaming card: it finishes with the result card only.
            durable: { idempotencyKey: delivery.idempotencyKey, messageId: delivery.resumeMessageId,
              presentation: delivery.presentation },
            interactionOpenId: interactionOpenId ?? undefined,
            onCheckpoint: options.onCheckpoint,
          });
      }
      return handle.sendProactiveThreadReply({
        chatId: delivery.chatId,
        replyToMessageId: delivery.replyToMessageId ?? undefined,
        body: delivery.body,
        idempotencyKey: delivery.idempotencyKey,
      });
    },
    async uploadImage(image) {
      const handle = deps.current();
      if (!handle) throw new Error("Feishu concierge channel is not running");
      return handle.uploadImage(image);
    },
  };
}
