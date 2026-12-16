# Wave 5 Runtime Switches (Auth, Google OAuth & Skills)

Operator rollback and tuning switches introduced for auth sign-up/login guardrails, Google OAuth email backfill, and built-in skills controls. These switches default to safe values and are kept out of `selfhost.env.example` so routine self-host setup stays focused on operator-facing settings.

| Variable | Default | Purpose |
| --- | --- | --- |
| `GOOGLE_EMAIL_BACKFILL_RETRY_MS` | `1800000` (30 min) | Cooldown window before retrying Google account email backfill when an older token row has a null email. |
| `INBOUND_EMAIL_TRUSTED_AUTH_SERVERS` | unset (fail-closed for IMAP) | Required for direct IMAP inbound polling: comma-separated allowlist of receiving MTA `authserv-id` hostnames (e.g. `mx.google.com`) trusted in topmost `Authentication-Results` headers. |
| `LOGIN_COOLDOWN_DISABLED` | unset (enabled) | Set to `1` to bypass progressive per-email failed-login cooldown backoff. |
| `REG_SIGNUP_IP_DAY_LIMIT` | `10` | Maximum self-service sign-up attempts per IP per 24-hour window before throttling. |
| `REG_SIGNUP_IP_HOUR_LIMIT` | `3` | Maximum self-service sign-up attempts per IP per 1-hour window before throttling. |
| `SKILLS_DISABLED` | unset (enabled) | Set to `1` to disable the skills subsystem (user skills, built-in library, and proposals). |
| `SKILLS_LIBRARY_DISABLED` | unset (enabled) | Set to `1` to disable the built-in shipped skill library while keeping user-authored skills active. |
| `SKILL_PROPOSALS_DISABLED` | unset (enabled) | Set to `1` to disable autonomous skill proposals from runs while keeping existing skills active. |
| `WORKER_CLAIM_DRAIN_GUARD_DISABLED` | unset (enabled) | Set to `1` to disable the worker claim drain guard during deploy color flips. |
