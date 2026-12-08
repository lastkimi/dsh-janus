import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");
const SCAN_DIRS = ["packages", "benchmarks", "scripts", "tests"] as const;

function isAllowedImportSpecifier(specifier: string): boolean {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return true;
  }
  if (specifier.startsWith("@janus-dsh/")) {
    return true;
  }
  if (specifier.startsWith("bun:") || specifier.startsWith("node:")) {
    return true;
  }
  return false;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function collectTsFiles(dirPath: string): Promise<string[]> {
  if (!(await pathExists(dirPath))) {
    return [];
  }
  const results: string[] = [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectTsFiles(fullPath)));
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

async function resolveRelativeTarget(fromFile: string, specifier: string): Promise<boolean> {
  const baseDir = path.dirname(fromFile);
  const rawTarget = path.resolve(baseDir, specifier);
  const candidates = [
    rawTarget,
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    path.join(rawTarget, "index.ts"),
    path.join(rawTarget, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return true;
    }
  }
  return false;
}

async function resolveWorkspacePackageTarget(
  specifier: string,
  knownPackages: Set<string>,
): Promise<boolean> {
  const pkgName = specifier.slice("@janus-dsh/".length);
  if (!pkgName || pkgName.includes("/")) {
    return false;
  }
  if (!knownPackages.has(pkgName)) {
    return false;
  }
  const entry = path.join(WORKSPACE_ROOT, "packages", pkgName, "src", "index.ts");
  return pathExists(entry);
}

async function auditPackageJson(): Promise<string[]> {
  const errors: string[] = [];
  const pkgPath = path.join(WORKSPACE_ROOT, "package.json");
  const raw = await fs.readFile(pkgPath, "utf8");
  const parsed = JSON.parse(raw) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };

  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const) {
    const record = parsed[field];
    if (record && Object.keys(record).length > 0) {
      errors.push(
        `package.json contains forbidden external ${field}: ${Object.keys(record).join(", ")}`,
      );
    }
  }
  return errors;
}

async function discoverEntrypoints(): Promise<{
  entrypoints: string[];
  knownPackages: Set<string>;
}> {
  const entrypoints: string[] = [];
  const knownPackages = new Set<string>();

  const packagesDir = path.join(WORKSPACE_ROOT, "packages");
  if (await pathExists(packagesDir)) {
    const pkgEntries = await fs.readdir(packagesDir, { withFileTypes: true });
    for (const entry of pkgEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) {
        continue;
      }
      const indexTs = path.join(packagesDir, entry.name, "src", "index.ts");
      if (await pathExists(indexTs)) {
        knownPackages.add(entry.name);
        entrypoints.push(indexTs);
      }
    }
  }

  const rubricHarness = path.join(WORKSPACE_ROOT, "benchmarks", "rubric-harness.ts");
  if (await pathExists(rubricHarness)) {
    entrypoints.push(rubricHarness);
  }

  const selfScript = path.join(WORKSPACE_ROOT, "scripts", "typecheck-bundle.ts");
  if (await pathExists(selfScript)) {
    entrypoints.push(selfScript);
  }

  return { entrypoints, knownPackages };
}

async function main(): Promise<void> {
  const errors: string[] = [];

  // 1. Audit package.json for zero external dependencies
  errors.push(...(await auditPackageJson()));

  // 2. Discover existing entrypoints and packages
  const { entrypoints, knownPackages } = await discoverEntrypoints();

  // 3. Collect all .ts files across existing scan directories
  const tsFiles: string[] = [];
  for (const dir of SCAN_DIRS) {
    tsFiles.push(...(await collectTsFiles(path.join(WORKSPACE_ROOT, dir))));
  }

  // 4. Audit all imports using Bun.Transpiler AST import scanner
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  let totalImportsChecked = 0;

  for (const filePath of tsFiles) {
    const source = await fs.readFile(filePath, "utf8");
    const imports = transpiler.scanImports(source);
    const relFile = path.relative(WORKSPACE_ROOT, filePath);

    for (const imp of imports) {
      totalImportsChecked += 1;
      const spec = imp.path;
      if (!isAllowedImportSpecifier(spec)) {
        errors.push(
          `[${relFile}] Forbidden external import specifier: "${spec}" (only relative, @janus-dsh/*, bun:*, node:* allowed)`,
        );
        continue;
      }
      if (spec.startsWith("./") || spec.startsWith("../")) {
        const resolved = await resolveRelativeTarget(filePath, spec);
        if (!resolved) {
          errors.push(`[${relFile}] Unresolved relative import: "${spec}"`);
        }
      } else if (spec.startsWith("@janus-dsh/")) {
        const resolved = await resolveWorkspacePackageTarget(spec, knownPackages);
        if (!resolved) {
          errors.push(`[${relFile}] Unresolved workspace import: "${spec}"`);
        }
      }
    }
  }

  if (errors.length > 0) {
    console.error("Static import / zero-dependency audit failed:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  // 5. Bundle all existing entrypoints via Bun.build into an ephemeral temp dir
  if (entrypoints.length === 0) {
    console.error("No entrypoints found to bundle.");
    process.exit(1);
  }

  const tempOutDir = await fs.mkdtemp(path.join(os.tmpdir(), "janus-dsh-bundle-"));
  let bundledOutputs = 0;
  try {
    for (const entry of entrypoints) {
      const relEntry = path.relative(WORKSPACE_ROOT, entry);
      const outSubdir = path.join(
        tempOutDir,
        relEntry.replace(/[^a-zA-Z0-9._-]/g, "_"),
      );
      const result = await Bun.build({
        entrypoints: [entry],
        outdir: outSubdir,
        target: "bun",
        format: "esm",
        minify: false,
      });

      if (!result.success) {
        console.error(`Bun.build failed for entrypoint ${relEntry}:`);
        for (const log of result.logs) {
          console.error(`  - ${log.level}: ${log.message}`);
        }
        process.exit(1);
      }
      bundledOutputs += result.outputs.length;
    }
  } finally {
    await fs.rm(tempOutDir, { recursive: true, force: true });
  }

  // Ensure no accidental dist/ artifact was created in workspace root
  const workspaceDist = path.join(WORKSPACE_ROOT, "dist");
  if (await pathExists(workspaceDist)) {
    console.error("Unexpected dist/ directory found in workspace root.");
    process.exit(1);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        filesAudited: tsFiles.length,
        importsChecked: totalImportsChecked,
        entrypointsBundled: entrypoints.map((e) => path.relative(WORKSPACE_ROOT, e)),
        bundledOutputs,
        externalDependencies: 0,
      },
      null,
      2,
    ),
  );
}

await main();
