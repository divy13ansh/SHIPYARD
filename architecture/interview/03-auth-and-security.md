# Interview — Auth & Security

The platform holds other people's cloud credentials. That single fact drives most of the
security questions here.

---

## Authentication

**1. Walk me through GitHub OAuth in this system.**
`GET /auth/github` redirects with a `state` nonce (CSRF). The callback verifies `state`,
exchanges the code at `github.com/login/oauth/access_token`, fetches `/user`, upserts the
`users` row, encrypts the token into `user_github.access_token_ref`, and sets a JWT
`scope:'session'` in an httpOnly cookie.

**2. Why httpOnly cookie rather than a bearer in localStorage?**
localStorage is readable by any injected script. An httpOnly cookie is not — XSS cannot
exfiltrate the session. The cost is CSRF exposure, handled by `SameSite` plus an exact-origin
CORS allowlist with `credentials: true`.

**3. Why three token scopes instead of one?**
Least privilege and lifetime. `session` (cookie), `agent` (10–15 min, loopback HTTP),
`mcp` (15 min). A leaked agent token expires in minutes and cannot mint another token.

**4. What stops a stolen cookie being replayed forever?**
Nothing today beyond cookie lifetime and no server-side revocation list. A production answer:
short-lived access token plus a refresh token, or a session id checked against a table so a
logout actually invalidates.

**5. Why is `TRUST_PROXY` opt-in?**
Trusting `X-Forwarded-For` you did not set lets a client pick its own IP and defeat the rate
limiter. It must be enabled explicitly when there is a proxy you control.

**6. Where does rate limiting apply and where not?**
Only `/api/v1/auth` (120 per 15 min per IP). Login is brute-forceable; the canvas is not, and
limiting it punishes a legitimate burst of panel loads.

## Authorisation and tenancy

**7. How is ownership enforced?**
In SQL, not middleware: every query joins ownership
(`JOIN projects p ON p.project_id = s.project_id AND p.user_id = $n`). A wrong id returns
404, not 403 — a 403 confirms the row exists and belongs to someone else.

**8. Why is that better than a middleware check?**
A middleware check is one forgotten `if` away from a leak. A join cannot be forgotten: the
row is simply not returned. It also makes the rule uniform across the 60+ endpoints.

**9. How does the agent avoid privilege escalation?**
Three structural facts: the mutating MCP tools are dropped from its toolset
(`READ_TOOLS` is a positive allowlist), its only mutating verb is `propose_plan` which writes
nothing, and `apply` is downstream of a human interrupt.

**10. Could a prompt injection make the agent delete something?**
Not through the toolset: `delete_service`, `deploy_service`, `set_env_var` and the rest of the
mutating tools are not in the model's tool list. The worst a successful injection can do is
propose a plan, which a human must approve — and destructive ops are flagged with
`needsAttention` in the approval card.

**11. What would you add to defend against injection beyond that?**
Provenance on tool output: mark MCP results as untrusted data in the system prompt, refuse
to follow instructions found inside them, and (optionally) run a classifier over tool output
before it enters the model's context.

**12. How does the MCP server avoid acting as the wrong user?**
Auth is per request: the incoming bearer is what the tool handlers use to call the API. A
process-wide token would let any caller act as whoever started the process.

**13. What's the trust boundary for `/api/v1/internal`?**
It is the worker's channel, authenticated separately from user sessions. Anything able to
call it can report deployment status, so it must not be publicly reachable.

## Secrets and cryptography

**14. How are provider credentials stored?**
AES-256-GCM ciphertext in `provider_connections.credentials_ref`, key from
`TOKEN_ENCRYPTION_KEY` (either 64 hex chars or any string hashed to 32 bytes).

**15. Why is hashing-to-32-bytes permissible here?**
It lets an operator use a passphrase without a KMS. It is weaker than a real random key, and
the code says so by preferring the hex form — the intent is to make the safe path easy, not to
pretend both are equal.

**16. What does GCM give you that CBC does not?**
Authentication. A modified ciphertext fails instead of decrypting into garbage that gets
shipped to a provider as a credential.

**17. How do you avoid secrets in logs?**
`log.js` allows only enumerated keys (`keyFingerprint`, `keyShape`, `tokensIn`, `tokensOut`)
and hashes anything key-like with `fingerprint()` (sha256 prefix), so two keys can be compared
without either appearing.

**18. How do you avoid secrets in error responses?**
The error handler returns authored messages verbatim but unexpected errors as
`INTERNAL_ERROR`; stack traces and SQLSTATE are server-side only.

**19. What happens if the encryption key is rotated without re-encrypting?**
Nothing decrypts. The correct procedure is: add `v2`, try `v2` then fall back to `v1`, and
re-encrypt on next write plus a background sweep. The `v1` tag in the format exists precisely
to make this possible.

**20. How do you stop a decrypted value crossing the wire?**
Only two paths exist: deploy-time injection (in-memory, gone after the provider call) and an
explicit reveal endpoint for one variable. Lists never include values.

## Application-level threats

**21. What SSRF risk exists in a deployment platform?**
Anything that fetches a user-supplied URL — repository URLs, webhook targets, provider base
URLs. The GitHub call is constrained to `api.github.com` and parsed as `owner/repo`, so a
user cannot point it at `169.254.169.254`.

**22. How do you validate an outbound URL?**
Parse it, require the expected scheme and host suffix, resolve DNS and reject private
ranges, and never follow redirects to a different host. This codebase does the first two
(currently by construction rather than a general helper).

**23. What is the risk of `express.json({ limit: '100kb' })` being too generous?**
Small. The cap exists to stop a memory-exhaustion attempt, not to enforce business limits.
Canvas snapshots are the largest legitimate body and they are far under 100 kB.

**24. Where can XSS come from in a platform like this?**
Agent output and provider log text are the two untrusted strings that reach the DOM. Logs are
rendered as text, and the transcript is rendered as text — never as HTML — which is the
mitigation that matters.

**25. What's the CSRF story with cookies?**
Exact-origin CORS allowlist with `credentials: true`, plus `SameSite` on the cookie. A
state-changing GET is avoided; the OAuth flow carries an explicit `state` nonce.

**26. How would you implement per-user API keys for CI?**
A `api_keys` table with hashed keys (`argon2`/`sha256` of a random token), scopes
(`deploy:write`, `read`), and expiry. Hash, never encrypt, because the server never needs the
plaintext back.

**27. What does "encrypted at rest" not protect against?**
A compromised application process. The key is in `process.env`; anything with code execution
in the API can decrypt. Real isolation needs KMS-held keys with per-request authorisation.

**28. How do you handle a revoked provider token mid-flight?**
`syncDeployment` degrades silently (leaves the row untouched) rather than rewriting history,
and `GitHub` 401s map to `GITHUB_UNAUTHORIZED` with a reconnect hint instead of an opaque 502.

## Compliance-minded questions

**29. How would you support data deletion requests?**
`ON DELETE CASCADE` from `users` is genuine erasure of the owner chain. The gaps are external:
provider-side artefacts (deployments, images) and LangGraph checkpoint rows, which would need
explicit teardown before deleting the user.

**30. What audit trail exists today?**
`deployment_events` (deployment lifecycle), `deployment_logs`, and the agent transcript in
checkpoints. There is no general-purpose audit log of "who changed what on the canvas" — that
is the honest gap for a compliance conversation.

**31. Where would you put an audit log, and what would it record?**
A single append-only `audit_events(actor, action, target, before, after, at)` written in the
repository layer for every mutation. Recording it in route handlers guarantees that a new
route forgets it.
