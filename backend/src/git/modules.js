import path from "node:path";
import { runGit } from "./commands.js";

const SOURCE_GLOBS = [
  "*.js", "*.jsx", "*.mjs", "*.cjs", "*.ts", "*.tsx",
  "*.py", "*.java",
];
const IMPORT_PATTERN =
  "^[[:space:]]*(import|export|from|package|const|let|var|require)([[:space:]]|\\()";
const WRAPPER_DIRECTORIES = new Set(["src", "packages", "apps"]);
const IGNORED_DIRECTORIES = new Set([
  ".git", "node_modules", "dist", "build", "vendor",
  "test", "tests", "__tests__", "spec", "specs", "fixtures",
]);
const SOURCE_EXTENSIONS = new Map([
  [".js", "JavaScript"],
  [".jsx", "JavaScript"],
  [".mjs", "JavaScript"],
  [".cjs", "JavaScript"],
  [".ts", "TypeScript"],
  [".tsx", "TypeScript"],
  [".py", "Python"],
  [".java", "Java"],
]);

function isIgnored(filePath) {
  const segments = filePath.split("/");
  const filename = path.posix.basename(filePath).toLowerCase();
  return segments.some((segment) => IGNORED_DIRECTORIES.has(segment.toLowerCase()))
    || /\.(?:test|spec)\.[^.]+$/.test(filename)
    || /^test_.*\.py$/.test(filename)
    || /_test\.py$/.test(filename)
    || /tests?\.java$/.test(filename)
    || /\.(?:min|bundle)\.(?:js|mjs|cjs)$/i.test(filePath);
}

function eligibleSourcePaths(filePaths) {
  return filePaths.filter((filePath) => {
    const extension = path.posix.extname(filePath).toLowerCase();
    return SOURCE_EXTENSIONS.has(extension) && !isIgnored(filePath);
  });
}

export async function listModuleFiles(repositoryPath, commitHash, moduleId, configPath) {
  const tree = await runGit([
    `--git-dir=${repositoryPath}`,
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    commitHash,
  ], { configPath });
  const eligiblePaths = eligibleSourcePaths(tree.stdout.split("\0").filter(Boolean));
  const wrapper = moduleWrapper(eligiblePaths);
  return eligiblePaths
    .filter((filePath) => moduleForPath(filePath, wrapper) === moduleId)
    .sort();
}

function moduleWrapper(eligiblePaths) {
  const rootDirectories = new Set(
    eligiblePaths
      .filter((filePath) => filePath.includes("/"))
      .map((filePath) => filePath.split("/")[0]),
  );
  const wrappers = [...rootDirectories].filter((directory) =>
    WRAPPER_DIRECTORIES.has(directory.toLowerCase()),
  );
  return wrappers.length === 1 ? wrappers[0] : null;
}

function moduleForPath(filePath, wrapper) {
  const segments = filePath.split("/");
  if (wrapper && segments[0] === wrapper) segments.shift();
  return segments.length > 1 ? segments[0] : "root";
}

function moduleDirectoryForPath(filePath, wrapper) {
  const segments = filePath.split("/");
  const isWrapped = wrapper && segments[0] === wrapper;
  const moduleSegments = isWrapped ? segments.slice(1) : segments;
  if (moduleSegments.length <= 1) return isWrapped ? wrapper : "";
  return isWrapped
    ? `${wrapper}/${moduleSegments[0]}`
    : moduleSegments[0];
}

function resolveRelativeFile(specifier, sourcePath, filePaths) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), specifier));
  const candidates = [base];
  if (specifier.endsWith(".js")) {
    const extensionlessBase = base.slice(0, -3);
    candidates.push(
      `${extensionlessBase}.ts`,
      `${extensionlessBase}.tsx`,
      `${extensionlessBase}/index.ts`,
      `${extensionlessBase}/index.tsx`,
    );
  }
  candidates.push(
    ...[...SOURCE_EXTENSIONS.keys()].map((extension) => `${base}${extension}`),
    ...[...SOURCE_EXTENSIONS.keys()].map((extension) => `${base}/index${extension}`),
  );
  return candidates.find((candidate) => filePaths.has(candidate));
}

function workspacePackageName(moduleId, manifests) {
  const name = manifests.get(moduleId)?.name;
  return typeof name === "string" && name.length > 0 ? name : moduleId;
}

function findWorkspacePackage(specifier, packageModules) {
  for (const [name, moduleId] of packageModules) {
    if (specifier === name || specifier.startsWith(`${name}/`)) return moduleId;
  }
  return null;
}

function addDependency(edgeFiles, sourceId, targetId, sourcePath) {
  if (!targetId || sourceId === targetId) return;
  const key = `${sourceId}\0${targetId}`;
  if (!edgeFiles.has(key)) edgeFiles.set(key, new Set());
  edgeFiles.get(key).add(sourcePath);
}

async function loadModuleManifests(repositoryPath, ref, filePaths, moduleDirectories, configPath) {
  const manifests = new Map();
  await Promise.all([...moduleDirectories.entries()].map(async ([moduleId, directory]) => {
    const packagePath = directory ? `${directory}/package.json` : "package.json";
    if (!filePaths.includes(packagePath)) return;
    const { stdout } = await runGit([
      `--git-dir=${repositoryPath}`,
      "show",
      `${ref}:${packagePath}`,
    ], { configPath });
    let manifest;
    try {
      manifest = JSON.parse(stdout);
    } catch (error) {
      throw new Error(`Could not parse ${packagePath}: ${error.message}`);
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw new Error(`${packagePath} must contain a JSON object.`);
    }
    manifests.set(moduleId, { ...manifest, path: packagePath });
  }));
  return manifests;
}

function parseGitGrepOutput(stdout, ref) {
  const records = [];
  for (const match of stdout.matchAll(/([^\0\n]+)\0(\d+)\0([^\n]*)(?:\n|$)/g)) {
    const prefix = `${ref}:`;
    if (!match[1].startsWith(prefix)) continue;
    records.push({
      filePath: match[1].slice(prefix.length),
      line: match[3].replace(/\r$/, ""),
    });
  }
  return records;
}

export function extractModules(filePaths, importRecords, options = {}) {
  const eligiblePaths = eligibleSourcePaths(filePaths);
  const wrapper = moduleWrapper(eligiblePaths);
  const moduleData = new Map();
  const pathModules = new Map();

  for (const filePath of eligiblePaths) {
    const id = moduleForPath(filePath, wrapper);
    const extension = path.posix.extname(filePath).toLowerCase();
    if (!moduleData.has(id)) {
      moduleData.set(id, { id, label: id, fileCount: 0, languages: new Set() });
    }
    const module = moduleData.get(id);
    module.fileCount += 1;
    module.languages.add(SOURCE_EXTENSIONS.get(extension));
    pathModules.set(filePath, id);
  }

  const fileSet = new Set(eligiblePaths);
  const moduleIds = new Set(moduleData.keys());
  const manifests = options.manifests || new Map();
  const packageModules = new Map();
  for (const moduleId of moduleIds) {
    const packageName = workspacePackageName(moduleId, manifests);
    if (!packageModules.has(packageName)) packageModules.set(packageName, moduleId);
  }
  const orderedPackageModules = [...packageModules.entries()]
    .sort(([left], [right]) => right.length - left.length);
  const javaPackages = new Map();
  for (const { filePath, line } of importRecords) {
    if (path.posix.extname(filePath).toLowerCase() !== ".java") continue;
    const packageName = line.match(/^\s*package\s+([\w.]+)\s*;/)?.[1];
    if (packageName && pathModules.has(filePath)) {
      javaPackages.set(packageName, pathModules.get(filePath));
    }
  }

  const edgeFiles = new Map();
  for (const [sourceId, manifest] of manifests) {
    const dependencyNames = [
      ...Object.keys(manifest.dependencies || {}),
      ...Object.keys(manifest.devDependencies || {}),
      ...Object.keys(manifest.peerDependencies || {}),
    ];
    for (const dependencyName of dependencyNames) {
      addDependency(
        edgeFiles,
        sourceId,
        packageModules.get(dependencyName),
        manifest.path,
      );
    }
  }

  for (const { filePath, line } of importRecords) {
    const sourceId = pathModules.get(filePath);
    if (!sourceId) continue;
    const extension = path.posix.extname(filePath).toLowerCase();

    if ([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"].includes(extension)) {
      if (!/^\s*(?:import|export|const|let|var)\b/.test(line)) continue;
      const specifier = line.match(
        /\b(?:from\s*|import\s*|require\s*\(|import\s*\()\s*["']([^"']+)["']/,
      )?.[1];
      if (!specifier) continue;
      let targetPath;
      let targetId;
      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        targetPath = resolveRelativeFile(specifier, filePath, fileSet);
        targetId = targetPath ? pathModules.get(targetPath) : null;
      } else if (/^(?:@\/|~\/|src\/)/.test(specifier)) {
        targetPath = resolveRelativeFile(specifier.replace(/^(?:@\/|~\/|src\/)/, ""), "", fileSet);
        targetId = targetPath ? pathModules.get(targetPath) : null;
      } else {
        targetId = findWorkspacePackage(specifier, orderedPackageModules);
      }
      addDependency(edgeFiles, sourceId, targetId, filePath);
      continue;
    }

    if (extension === ".py") {
      if (!/^\s*(?:from|import)\b/.test(line)) continue;
      const match = line.match(/^\s*from\s+([.\w]+)\s+import\b|^\s*import\s+([\w.]+)/);
      const specifier = match?.[1] || match?.[2];
      if (!specifier) continue;
      let targetId = null;
      if (specifier.startsWith(".")) {
        const dots = specifier.match(/^\.+/)?.[0].length || 0;
        const suffix = specifier.slice(dots).replace(/\./g, "/");
        const baseSegments = path.posix.dirname(filePath).split("/");
        for (let count = 1; count < dots; count += 1) baseSegments.pop();
        const target = path.posix.normalize(path.posix.join(baseSegments.join("/"), suffix));
        const targetFile = [...fileSet].find((candidate) =>
          candidate === `${target}.py`
          || candidate === `${target}/__init__.py`
          || candidate.startsWith(`${target}/`),
        );
        targetId = targetFile ? pathModules.get(targetFile) : null;
      } else {
        targetId = findWorkspacePackage(specifier, orderedPackageModules);
        if (!targetId) {
          const root = specifier.split(".")[0];
          targetId = moduleIds.has(root) ? root : null;
        }
      }
      addDependency(edgeFiles, sourceId, targetId, filePath);
      continue;
    }

    if (extension === ".java" && /^\s*import\b/.test(line)) {
      const specifier = line.match(/^\s*import\s+(?:static\s+)?([\w.$*]+)\s*;/)?.[1];
      if (!specifier) continue;
      const packageName = specifier.endsWith(".*")
        ? specifier.slice(0, -2)
        : specifier.replace(/\.[^.]+$/, "");
      const targetId = javaPackages.get(packageName)
        || [...javaPackages.entries()]
          .filter(([name]) => packageName.startsWith(`${name}.`))
          .sort(([left], [right]) => right.length - left.length)[0]?.[1];
      addDependency(edgeFiles, sourceId, targetId, filePath);
    }
  }

  const modules = [...moduleData.values()]
    .map(({ id, label, fileCount, languages }) => ({
      id,
      label,
      fileCount,
      languages: [...languages].sort(),
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
  const edges = [...edgeFiles.entries()].map(([key, files]) => {
    const [source, target] = key.split("\0");
    return {
      source,
      target,
      viaFiles: [...files].sort(),
    };
  });
  return { modules, edges };
}

export async function analyzeModules(repositoryPath, defaultBranch, configPath) {
  const ref = `refs/heads/${defaultBranch}`;
  const tree = await runGit([
    `--git-dir=${repositoryPath}`,
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    ref,
  ], { configPath });
  const filePaths = tree.stdout.split("\0").filter(Boolean);
  const imports = await runGit([
    `--git-dir=${repositoryPath}`,
    "grep",
    "-z",
    "-n",
    "-I",
    "-E",
    IMPORT_PATTERN,
    ref,
    "--",
    ...SOURCE_GLOBS,
  ], { configPath, allowedExitCodes: [1] });
  const importRecords = parseGitGrepOutput(imports.stdout, ref)
    .filter(({ filePath }) => !isIgnored(filePath));
  const eligiblePaths = eligibleSourcePaths(filePaths);
  const wrapper = moduleWrapper(eligiblePaths);
  const moduleDirectories = new Map();
  for (const filePath of eligiblePaths) {
    const id = moduleForPath(filePath, wrapper);
    if (!moduleDirectories.has(id)) {
      moduleDirectories.set(id, moduleDirectoryForPath(filePath, wrapper));
    }
  }
  const manifests = await loadModuleManifests(
    repositoryPath,
    ref,
    filePaths,
    moduleDirectories,
    configPath,
  );
  return extractModules(filePaths, importRecords, { manifests });
}
