import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function runtimeImports(path: string) {
  const text = readFileSync(resolve(import.meta.dir, "../..", path), "utf8");
  return new Bun.Transpiler({ loader: "ts" }).scanImports(text).map(item => item.path);
}

describe("built-in module boundaries", () => {
  it("keeps channel implementations out of the kernel and the host contracts", () => {
    expect(runtimeImports("packages/shared/src/module-kernel.ts")).toEqual([]);
    for (const file of ["apps/remi/modules/host.ts", "packages/server/src/modules/host.ts"]) {
      expect(runtimeImports(file).filter(name => /feishu|lark-cli|\/all\.js/.test(name))).toEqual([]);
    }
  });

  it("assembles channels through the module lists at both entry points", () => {
    for (const file of ["apps/remi/cli/multiremi.ts", "packages/server/src/api/server.ts"]) {
      const imports = runtimeImports(file);
      expect(imports).toContain("../modules/all.js");
      expect(imports.filter(name => /feishu|lark-cli|@connectors\//.test(name))).toEqual([]);
    }
  });
});
