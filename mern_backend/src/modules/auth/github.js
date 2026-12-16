import { env } from '../../config/env.js';

const API = 'https://api.github.com';

/**
 * Turn a GitHub status code into an error that says what to do about it.
 *
 * "GitHub API error (401)" is not actionable: it cannot distinguish a revoked
 * token from a missing scope from a typo in a repository name, and the user has
 * no way to know that reconnecting the GitHub account is the fix.
 */
export function githubErrorFor(status) {
  if (status === 401) {
    const e = new Error(
      'GitHub rejected the stored access token. Reconnect GitHub in ShipYard settings, then try again.',
    );
    e.status = 401; e.code = 'GITHUB_UNAUTHORIZED'; return e;
  }
  if (status === 403) {
    const e = new Error('GitHub refused the request (403). The connection may be missing a scope, or the rate limit is exhausted.');
    e.status = 403; e.code = 'GITHUB_FORBIDDEN'; return e;
  }
  if (status === 404) {
    const e = new Error('GitHub resource not found');
    e.status = 404; e.code = 'REPO_NOT_FOUND'; return e;
  }
  if (status === 429) {
    const e = new Error('GitHub rate limit exceeded');
    e.status = 429; e.code = 'GITHUB_RATE_LIMITED'; return e;
  }
  const e = new Error(`GitHub API error (${status})`);
  e.status = 502; e.code = 'GITHUB_API_ERROR'; return e;
}

async function gh(path, token, params = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'shipyard-control-plane' },
  });
  if (!res.ok) throw githubErrorFor(res.status);
  return res.json();
}

export async function exchangeCodeForToken(code) {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code }),
  });
  const data = await res.json();
  if (data.error || !data.access_token) {
    const e = new Error(data.error_description || 'GitHub token exchange failed');
    e.status = 502; e.code = 'GITHUB_TOKEN_EXCHANGE_FAILED'; throw e;
  }
  return data.access_token;
}

export async function fetchGithubUser(token) {
  try {
    return await gh('/user', token);
  } catch (e) {
    e.code = e.code ?? 'GITHUB_PROFILE_FETCH_FAILED';
    e.status = e.status ?? 502;
    throw e;
  }
}

// `prompt=consent` asks GitHub to show the authorization screen even when the
// app is already authorized, instead of bouncing straight back — which is why
// a second sign-in silently reuses the previous account. GitHub documents this
// for GitHub Apps and ignores unknown params for OAuth Apps, so it is
// best-effort: the hard limit is that github.com has no account switcher, so a
// user signed into GitHub as someone else must sign out there first.
// `login` pre-fills a specific handle when the caller knows which one it wants.
export function oauthAuthorizeUrl(state, { prompt, login } = {}) {
  const p = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: env.GITHUB_CALLBACK_URL,
    scope: 'read:user repo',
    state,
  });
  if (prompt) p.set('prompt', prompt);
  if (login) p.set('login', login);
  return `https://github.com/login/oauth/authorize?${p}`;
}

/**
 * Encodes a repo-relative path for the Contents API.
 *
 * Per segment, because `encodeURIComponent` on the whole path would escape the
 * separators and ask GitHub for one file with slashes in its name. An empty
 * path is the repository root, which the API accepts as a bare `/contents/`.
 */
function encodeRepoPath(path) {
  return String(path ?? '')
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .map(encodeURIComponent)
    .join('/');
}

export const github = {
  repos: (t, page, perPage) => gh('/user/repos', t, { page, per_page: perPage, sort: 'pushed' }),
  // Vercel's gitSource wants GitHub's numeric repo id, not just owner/name.
  repo: (t, o, r) => gh(`/repos/${o}/${r}`, t),
  branches: (t, o, r, page, perPage) => gh(`/repos/${o}/${r}/branches`, t, { page, per_page: perPage }),
  branch: (t, o, r, branch) => gh(`/repos/${o}/${r}/branches/${encodeURIComponent(branch)}`, t),
  commits: (t, o, r, sha, page, perPage) =>
    gh(`/repos/${o}/${r}/commits`, t, { sha: sha || undefined, page, per_page: perPage }),
  /**
   * One directory listing, or one file's metadata. Returns an array for a
   * directory and an object for a file, which is GitHub's own shape — callers
   * must check which they got.
   *
   * The Contents API rather than the Git Trees API on purpose: trees are
   * recursive and come back `truncated` on a large repo, while this reads
   * exactly the one directory asked for at any repo size.
   */
  contents: (t, o, r, path, ref) =>
    gh(`/repos/${o}/${r}/contents/${encodeRepoPath(path)}`, t, { ref: ref || undefined }),
};

/**
 * One file's text, or null when it is absent, a directory, or too large.
 *
 * The Contents API inlines base64 only up to 1 MB and then returns
 * `encoding: 'none'` with an empty body. No manifest this reads is anywhere
 * near that, so the cap is treated as "not readable" rather than paging
 * through the Blobs API for it.
 */
export async function readRepoFile(token, owner, repo, path, ref) {
  let meta;
  try {
    meta = await github.contents(token, owner, repo, path, ref);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  if (Array.isArray(meta) || meta?.type !== 'file') return null;
  if (meta.encoding !== 'base64' || typeof meta.content !== 'string') return null;
  return Buffer.from(meta.content, 'base64').toString('utf8');
}
