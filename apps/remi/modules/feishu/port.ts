import type { MultiremiDaemon } from "@multiremi/daemon.js";

/** The channel only needs the daemon's transport and Chat/Task operations. */
export type FeishuRuntime = Pick<MultiremiDaemon,
  | "answerFeishuIssueDecision"
  | "cancelFeishuBotSessionTask"
  | "downloadFeishuBotOutboundAttachment"
  | "ensureTopicWorkspace"
  | "getFeishuBotHumanRequest"
  | "getFeishuBotTaskSnapshot"
  | "getFeishuDecisionMessage"
  | "getFeishuIssueDecision"
  | "getMessageHumanRequest"
  | "inspectFeishuBotSession"
  | "listFeishuBotDecisionCards"
  | "listFeishuIssueDecisionCards"
  | "localPort"
  | "prepareTaskHumanRequestCard"
  | "reportFeishuConciergeFailure"
  | "resetFeishuBotSession"
  | "respondFeishuBotHumanRequest"
  | "setBotMenuPublisher"
  | "setFeishuConciergeHost"
  | "shutdownFeishuConcierge"
  | "submitFeishuBotMessage"
  | "subscribeTrace"
  | "uploadFeishuBotAttachment"
  | "waitFeishuBotHumanRequestSettled"
>;
