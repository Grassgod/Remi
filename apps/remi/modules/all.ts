import type { DaemonModule } from "./host.js";
import { feishuDaemonModule } from "./feishu/module.js";

/** Only long-running daemons advertise co-resident channels. */
export function builtinDaemonModules(once: boolean): readonly DaemonModule[] {
  return once ? [] : [feishuDaemonModule()];
}
