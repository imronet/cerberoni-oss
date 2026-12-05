# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

| Version | Supported |
| --- | --- |
| Latest (`main`) | Yes |
| Older releases | No |

## Reporting a Vulnerability

Please do not open public GitHub issues for security vulnerabilities.

Report vulnerabilities privately through **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab). Include:

- Affected module, route, SQL migration, or worker script.
- Steps to reproduce or a minimal proof of concept.
- Expected impact and any suggested remediation.

You will receive an acknowledgment as soon as possible, and we will coordinate a fix and disclosure timeline privately.

## Security Boundaries & Scope

CERBERONI enforces security across three layers:

1. **Identity, RLS, and MFA (`AAL2`):** Supabase Auth (Google OAuth PKCE) with explicit per-operation permissions, Row Level Security (`AS RESTRICTIVE` + minimal `AS PERMISSIVE` policies), and mandatory owner + TOTP `AAL2` checks (`homelab_private.require_inner_sanctum()` and `treasury.assert_owner_aal2()`) for administrative and financial surfaces (*The Inner Sanctum* / *The Treasury*).
2. **Privacy boundary:** Personal, financial, or sensitive records must never be sent to free-tier LLM endpoints or exposed in logs, Git history, or client bundles. Statement parsing (PDF/XLSX) runs strictly in browser RAM; original files and passwords stay on the user's device.
3. **Pull-only homelab workers:** Workers on *The Beast* communicate with Supabase strictly over outbound HTTPS and never require inbound open ports.
