import type { DaemonModule } from "../host.js";
import type { bootFeishuChannel, FeishuChannelHandle } from "./channel.js";
import { controlPlaneConciergeHost } from "./host.js";
import type { FeishuRuntime } from "./port.js";

export function feishuDaemonModule(boot?: typeof bootFeishuChannel): DaemonModule {
  return {
    id: "feishu",
    api: 1,
    contributes: {
      attach: (daemon, context) => attachConcierge(daemon, context.workspacesRoot, boot),
    },
  };
}

// The control plane selects a single Runtime. Each sibling owns a distinct
// handle so stopping a previous owner cannot detach the new owner's channel.
function attachConcierge(
  daemon: FeishuRuntime,
  workspacesRoot: () => string | undefined,
  boot?: typeof bootFeishuChannel,
) {
  let channel: FeishuChannelHandle | null = null;
  const host = controlPlaneConciergeHost({
    daemon: () => daemon,
    workspacesRoot,
    current: () => channel,
    attach: handle => { channel = handle; },
    boot,
  });
  daemon.setFeishuConciergeHost(host);
  return async () => {
    try {
      // Report stopped before releasing the workspace to the next owner.
      await daemon.shutdownFeishuConcierge();
    } finally {
      daemon.setFeishuConciergeHost(null);
      await host.stop();
    }
  };
}
