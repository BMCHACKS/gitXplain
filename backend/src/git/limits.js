import { RepositoryError } from "./errors.js";

export const MAX_REPOSITORY_BYTES = 50 * 1024 * 1024;
export const MAX_BRANCHES = 10;

export function assertRepositorySize(bytes) {
  if (bytes > MAX_REPOSITORY_BYTES) {
    throw new RepositoryError("REPOSITORY_TOO_LARGE", "Repository exceeds the 50 MB size limit.");
  }
}

export function assertBranchCount(branches) {
  if (branches.length > MAX_BRANCHES) {
    throw new RepositoryError("TOO_MANY_BRANCHES", "Repository has more than 10 branches.");
  }
}

