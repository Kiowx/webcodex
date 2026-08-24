# Security

WebCodex can execute Codex operations with the permissions of its service
account. Deploy it only for trusted users, behind HTTPS, with a strong Web
password and a dedicated long-lived vault key.

Do not include `.env`, `auth.json`, profile data, API keys, access tokens or
deployment archives in issues or pull requests. If a secret is exposed, revoke
or rotate it before reporting the problem.

Please report vulnerabilities through GitHub's private vulnerability reporting
for this repository instead of opening a public issue.
