import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { RepositoryError } from "./errors.js";
import { MAX_REPOSITORY_BYTES } from "./limits.js";

const GIT_OUTPUT_LIMIT = 8 * 1024 * 1024;

export function createIsolatedGitEnvironment(configPath) {
  const env = { ...process.env };
  const askpassVariables = new Set([
    "GIT_ASKPASS",
    "GIT_ASKPASS_REQUIRE",
    "SSH_ASKPASS",
    "VSCODE_GIT_ASKPASS_NODE",
    "VSCODE_GIT_ASKPASS_MAIN",
    "VSCODE_GIT_ASKPASS_EXTRA_ARGS",
  ]);
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("GIT_CONFIG_") ||
      askpassVariables.has(key) ||
      ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_SSH_COMMAND"].includes(key)
    ) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = configPath;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

export function runGit(args, options = {}) {
  const {
    configPath,
    timeoutMs = 30_000,
    timeoutMessage = "Git operation timed out. Check your connection and try again.",
    outputLimit = GIT_OUTPUT_LIMIT,
    onStderr,
    sizeLimitDirectory,
    allowedExitCodes = [],
  } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      ["-c", "credential.helper=", "-c", "http.extraHeader=", ...args],
      {
        windowsHide: true,
        env: createIsolatedGitEnvironment(configPath),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let failure = null;
    let checkingSize = false;

    const stop = (error) => {
      if (failure) return;
      failure = error;
      child.kill();
    };

    const timeout = setTimeout(() => {
      stop(new RepositoryError("GIT_TIMEOUT", timeoutMessage));
    }, timeoutMs);
    const sizeMonitor = sizeLimitDirectory
      ? setInterval(async () => {
          if (checkingSize || failure) return;
          checkingSize = true;
          try {
            if (await directorySize(sizeLimitDirectory) > MAX_REPOSITORY_BYTES) {
              stop(new RepositoryError(
                "REPOSITORY_TOO_LARGE",
                "Repository exceeds the 50 MB size limit.",
              ));
            }
          } catch (error) {
            if (error.code !== "ENOENT") stop(error);
          } finally {
            checkingSize = false;
          }
        }, 500)
      : null;

    const finish = (callback, value) => {
      clearTimeout(timeout);
      if (sizeMonitor) clearInterval(sizeMonitor);
      callback(value);
    };

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length + stderr.length > outputLimit) {
        stop(new RepositoryError("GIT_OUTPUT_TOO_LARGE", "Git returned more data than the server can process."));
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      onStderr?.(text);
      if (stdout.length + stderr.length > outputLimit) {
        stop(new RepositoryError("GIT_OUTPUT_TOO_LARGE", "Git returned more data than the server can process."));
      }
    });

    child.on("error", () => {
      finish(reject, new RepositoryError("GIT_UNAVAILABLE", "Git could not be started. Install Git and try again.", 500));
    });

    child.on("close", (code) => {
      if (failure) {
        finish(reject, failure);
      } else if (code !== 0 && !allowedExitCodes.includes(code)) {
        finish(reject, new RepositoryError("GIT_FAILED", "Repository not found or private, or GitHub is unreachable."));
      } else {
        finish(resolve, { stdout, stderr, exitCode: code });
      }
    });
  });
}

export async function directorySize(directory) {
  let bytes = 0;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      bytes += await directorySize(entryPath);
    } else if (entry.isFile()) {
      bytes += (await stat(entryPath)).size;
    }
  }
  return bytes;
}
