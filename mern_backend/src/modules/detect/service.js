import { parseRepository } from '../../integrations/core/shared/repository.js';
import { github } from '../auth/github.js';
import { loadGithubToken } from '../auth/tokens.js';
import { inspectRepoDirectory, normalizeRootDir } from './reader.js';

/** Inspect a GitHub repo using the caller's account, even before it has a service. */
export async function detectRepository({ userId, repository, branch, rootDirectory }) {
  const { owner, repo, fullName } = parseRepository(repository);
  const token = await loadGithubToken(userId);
  const ref = branch ?? (await github.repo(token, owner, repo)).default_branch ?? 'main';
  const root = normalizeRootDir(rootDirectory);
  return {
    repository: fullName,
    branch: ref,
    rootDirectory: root || '.',
    ...await inspectRepoDirectory({ token, owner, repo, fullName, branch: ref, rootDirectory: root }),
  };
}
