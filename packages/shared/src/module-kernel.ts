/**
 * Static, process-local modules. The keys of contributes are the manifest:
 * declaring a slot and supplying its implementation happen together. Register
 * factories here so validating a build never opens a connection or starts a job.
 */
export interface BuiltinModule<Slots> {
  readonly id: string;
  readonly api: 1;
  readonly contributes: Readonly<Partial<Slots>>;
}

/** Each host defines its own slots. No module or service singleton lives here. */
export class ModuleKernel<Slots extends { [K in keyof Slots]: (...args: never[]) => unknown }> {
  private readonly contributions: Readonly<Partial<Slots>>[];

  constructor(supported: readonly (keyof Slots & string)[], modules: readonly BuiltinModule<Slots>[]) {
    const ids = new Set<string>();
    const slots = new Set<string>(supported);
    this.contributions = modules.map(({ id, api, contributes }) => {
      if (typeof id !== "string" || !/^[a-z][a-z0-9_-]*$/.test(id)) throw new Error(`Invalid module id: ${id}`);
      if (ids.has(id)) throw new Error(`Duplicate module: ${id}`);
      ids.add(id);
      if (api !== 1) throw new Error(`Unsupported module API for ${id}: ${api}`);
      const entry = { ...contributes };
      if (!Object.keys(entry).length) throw new Error(`Module ${id} has no contributions`);
      for (const [key, hook] of Object.entries(entry)) {
        if (!slots.has(key)) throw new Error(`Unsupported slot ${key} on module ${id}`);
        if (typeof hook !== "function") throw new Error(`Invalid hook ${key} on module ${id}`);
      }
      return entry;
    });
  }

  /** Preserve assembly order, including the order in which HTTP handlers mount. */
  hooks<K extends keyof Slots>(slot: K): Slots[K][] {
    const result: Slots[K][] = [];
    for (const entry of this.contributions) {
      const hook = entry[slot];
      if (hook) result.push(hook);
    }
    return result;
  }
}
