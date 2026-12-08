import * as fs from "node:fs/promises";
import * as path from "node:path";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");
const LIB_DIR = path.join(WORKSPACE_ROOT, "lib");

async function main(): Promise<void> {
  await fs.rm(LIB_DIR, { recursive: true, force: true });
  await fs.mkdir(LIB_DIR, { recursive: true });

  const targets = [
    {
      entry: path.join(WORKSPACE_ROOT, "packages", "dsh-plugin", "src", "index.ts"),
      outName: "index.js",
      executable: false,
    },
    {
      entry: path.join(WORKSPACE_ROOT, "packages", "dsh-plugin", "src", "cli.ts"),
      outName: "cli.js",
      executable: true,
    },
  ] as const;

  for (const target of targets) {
    const result = await Bun.build({
      entrypoints: [target.entry],
      outdir: LIB_DIR,
      naming: target.outName,
      target: "node",
      format: "esm",
      minify: false,
    });

    if (!result.success) {
      console.error(`Failed to build ${target.outName}:`);
      for (const log of result.logs) {
        console.error(`  - ${log.level}: ${log.message}`);
      }
      process.exit(1);
    }

    const outPath = path.join(LIB_DIR, target.outName);
    if (target.executable) {
      const content = await fs.readFile(outPath, "utf8");
      if (!content.startsWith("#!")) {
        await fs.writeFile(outPath, `#!/usr/bin/env node\n${content}`, "utf8");
      }
      await fs.chmod(outPath, 0o755);
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        outDir: "lib",
        outputs: ["lib/index.js", "lib/cli.js"],
      },
      null,
      2,
    ),
  );
}

await main();
