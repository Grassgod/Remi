import type {
  FeishuBotCancelCandidate,
  FeishuBotCancelResult,
  FeishuBotSessionSnapshot,
} from "@multiremi/contracts/types.js";
import type { IncomingMessage, TaskStreamingHandler } from "@connectors/base.js";
import { isUnknownFeishuCommand, resolveFeishuCommand, unknownCommandMessage } from "./commands.js";
import type { FeishuRuntime } from "./port.js";
import { singleMessageStream, subscribeFeishuTask } from "./trace.js";

export function createFeishuTaskHandler(
  daemon: FeishuRuntime,
  revision: number,
  displayName: string,
): TaskStreamingHandler {
  return async (message, sessionKey, consumer) => {
    // Commands are matched on the raw body. `message.text` carries the group
    // speaker prefix and the quoted-reply prefix, so matching it silently made
    // every command in a group miss and start a Task instead.
    const rawContent = feishuMessageRawContent(message);
    const command = resolveFeishuCommand(rawContent);
    const replyCard = (text: string, taskId: string, name: string) => consumer(singleMessageStream(text, taskId), {
      taskId,
      displayName: name,
    });
    if (command && command.name === "stop") {
      // A stop that could not be requested must say so. Letting the error escape
      // would surface the connector's generic `**Error:** <http text>` card,
      // which tells the user nothing about whether their Task is still running.
      let result: FeishuBotCancelResult;
      try {
        result = await daemon.cancelFeishuBotSessionTask(revision, sessionKey, {
          chatId: message.chatId,
          senderOpenId: stringMetadata(message, "senderOpenId"),
          target: command.args || null,
        });
      } catch (error) {
        await replyCard(
          renderFeishuStopFailure(error),
          "feishu-command-stop",
          displayName,
        );
        return;
      }
      await replyCard(
        renderFeishuStopResult(result, command.args || null, displayName),
        "feishu-command-stop",
        result.agentName ?? displayName,
      );
      return;
    }
    if (command && command.name === "new") {
      const snapshot = await daemon.inspectFeishuBotSession(revision, sessionKey);
      await daemon.cancelFeishuBotSessionTask(revision, sessionKey);
      const reset = await daemon.resetFeishuBotSession(revision, sessionKey);
      await replyCard(
        reset ? "已开启新对话。" : "当前已是新对话。",
        "feishu-command-new",
        snapshot.agentName ?? displayName,
      );
      return;
    }
    if (command && command.name === "status") {
      const snapshot = await daemon.inspectFeishuBotSession(revision, sessionKey);
      await replyCard(
        renderFeishuStatus(snapshot),
        "feishu-command-status",
        snapshot.agentName ?? displayName,
      );
      return;
    }
    // An unrecognised bare slash message is answered instead of being filed as
    // new work. `/data00/x …` and other slash-prefixed requests keep working.
    if (isUnknownFeishuCommand(rawContent)) {
      await replyCard(unknownCommandMessage(rawContent), "feishu-command-unknown", displayName);
      return;
    }

    const externalMessageId = String(message.metadata?.messageId ?? "").trim();
    if (!externalMessageId) throw new Error("Feishu message id is missing");
    const chatType = message.metadata?.chatType === "group" ? "group" : "p2p";
    const threadId = String(message.metadata?.rootId ?? "").trim() || null;
    const attachmentIds: string[] = [];
    for (const media of message.media ?? []) {
      if (media.mediaType === "sticker") continue;
      const attachment = await daemon.uploadFeishuBotAttachment({ revision, externalSessionKey: sessionKey,
        externalMessageId, fileName: media.fileName ?? "attachment.bin", contentType: media.contentType, buffer: media.buffer });
      attachmentIds.push(attachment.id);
    }
    const submitted = await daemon.submitFeishuBotMessage({
      revision,
      externalSessionKey: sessionKey,
      externalMessageId,
      chatType,
      replyToMessageId: chatType === "group" || threadId ? externalMessageId : null,
      senderOpenId: String(message.metadata?.senderOpenId ?? "").trim() || null,
      senderUserId: String(message.metadata?.senderUserId ?? "").trim() || null,
      senderUnionId: String(message.metadata?.senderUnionId ?? "").trim() || null,
      senderTenantKey: String(message.metadata?.senderTenantKey ?? "").trim() || null,
      senderName: String(message.metadata?.senderName ?? "").trim() || null,
      chatId: message.chatId,
      threadId,
      text: message.text,
      attachmentIds,
      deliveryMode: "native_cot_v1",
    });
    // A live Task already has the card created by its first event. The steer is
    // persisted and injected by the normal Task worker; do not replay it into a
    // second card.
    if (submitted.steered || submitted.duplicate || submitted.deliveryQueued) return;

    await consumer(subscribeFeishuTask(daemon, submitted.taskId), {
      taskId: submitted.taskId,
      displayName: submitted.agentName,
      sessionId: null,
      getHumanRequest: requestId => daemon.getFeishuBotHumanRequest(submitted.taskId, requestId),
      prepareHumanRequestCard: (requestId, openId) => daemon.prepareTaskHumanRequestCard(requestId, openId),
    });
  };
}

/**
 * Raw inbound body for command matching. The connector strips the bot mention
 * before recording it, so `@Remi /stop` is already `/stop` here.
 */
function feishuMessageRawContent(message: IncomingMessage): string {
  const raw = message.metadata?.rawContent;
  if (typeof raw === "string" && raw.trim()) return raw;
  return message.text ?? "";
}

function stringMetadata(message: IncomingMessage, key: string): string | null {
  const value = message.metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Reply card for a stop request.
 *
 * Only the server's answer is reported: a request that was accepted says so
 * ("已请求停止"), and the CoT card is what turns an accepted request into the
 * visible interrupted state. Nothing here claims a Task has already stopped.
 */
function renderFeishuStopResult(
  result: FeishuBotCancelResult,
  target?: string | null,
  fallbackAgentName?: string | null,
): string {
  if (result.outcome === "cancelled") {
    // An older server does not echo `agent_name`. Fall back to the name this
    // handler already has rather than an English placeholder in a Chinese card.
    const name = result.agentName ?? fallbackAgentName ?? "该 Agent";
    const context = result.issueKey ?? result.chatTitle;
    return `已请求停止 ${name} 的任务 ${result.taskId}${context ? `（${context}）` : ""}，CoT 会在数秒内标记为已中断。`;
  }
  if (result.outcome === "ambiguous") {
    const listed = result.candidates
      .map((candidate) => `- ${renderFeishuCancelCandidate(candidate)}`)
      .join("\n");
    const omitted = result.candidateCount - result.candidates.length;
    return [
      `你在本群还有 ${result.candidateCount} 个未结束的任务，请指定要停止哪一个：`,
      "",
      listed,
      ...(omitted > 0 ? [`另有 ${omitted} 个未列出。`] : []),
      "",
      "发送 `/stop <task_id>` 或 `/stop <Issue key>` 停止指定任务；",
      "或在对应话题内手动发送 `/stop`（话题内可精确定位该轮任务）。",
    ].join("\n");
  }
  if (result.outcome === "rejected") {
    // The card owns its wording, so echo the user's own target here rather than
    // passing display text back from the server.
    const reason = result.reason === "stale_assignment"
      ? "机器人配置已变更，请重试"
      : result.reason === "target_not_candidate"
        ? `${target ? `${target} ` : ""}不是你在本群发起的未结束任务`
        : "该目标不可用于停止";
    return `没有停止任何任务：${reason}。`;
  }
  return "当前没有正在运行的任务。";
}

/**
 * Reply card for a stop request that never reached the server.
 *
 * The Task was not confirmed stopped, so the card must not imply either
 * outcome: it reports the failure and points at the workbench, where the real
 * state is visible.
 */
function renderFeishuStopFailure(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  const reason = formatStopFailureReason(detail);
  return `停止请求失败：${reason}。任务可能仍在运行，请到工作台确认。`;
}

/**
 * Keep the operator-useful part of a transport error without pasting a raw
 * English HTTP dump into the card.
 */
function formatStopFailureReason(detail: string): string {
  const status = /\breturned (\d{3})\b/.exec(detail) ?? /\b(\d{3})\b/.exec(detail);
  if (status) return `服务端返回 ${status[1]}`;
  if (/timed? ?out/i.test(detail)) return "请求超时";
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(detail)) return "无法连接服务端";
  return "服务端未确认";
}

function renderFeishuCancelCandidate(candidate: FeishuBotCancelCandidate): string {
  const label = candidate.issueKey ?? candidate.chatTitle ?? "对话";
  return [
    label,
    candidate.taskId,
    candidate.status,
    formatFeishuRunningFor(candidate.startedAt),
  ].join(" · ");
}

function formatFeishuRunningFor(startedAt: string | null): string {
  if (!startedAt) return "已运行时长未知";
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return "已运行时长未知";
  const minutes = Math.max(0, Math.floor((Date.now() - started) / 60_000));
  if (minutes < 1) return "刚启动";
  if (minutes < 60) return `已运行 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `已运行 ${hours} 小时`;
  return `已运行 ${Math.floor(hours / 24)} 天`;
}

/** Chinese label for one Task status, so the card carries no English. */
const FEISHU_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  dispatched: "已派发",
  running: "运行中",
  waiting_local_directory: "等待本地目录",
  awaiting_human: "等待人工",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

/**
 * `/status` card: the bound conversation, its latest Task, and where that Task
 * runs. Status values are shown in Chinese; an unknown value is passed through
 * rather than hidden.
 */
function renderFeishuStatus(snapshot: FeishuBotSessionSnapshot): string {
  if (!snapshot.chatSessionId) return "还没有开始对话。";
  const task = snapshot.task;
  return [
    `对话：${snapshot.chatSessionId}`,
    task ? `任务：${task.taskId}` : "任务：无",
    task ? `状态：${FEISHU_STATUS_LABELS[task.status] ?? task.status}` : "状态：空闲",
    task?.workDir ? `工作目录：${task.workDir}` : "工作目录：尚未创建",
  ].join("\n");
}
