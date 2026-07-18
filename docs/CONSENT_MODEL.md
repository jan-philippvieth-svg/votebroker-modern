# Consent Model

VoteBroker separates technical login permissions from product-level consent.

SteemConnect scopes such as `login,vote` are necessary for signed blockchain actions, but they do not automatically authorize VoteBroker to execute every possible vote. The application maintains its own explicit consent layer for user trust, auditability, and revocation.

## Consent Types

### Login-Consent

Allows VoteBroker to identify the user through SteemConnect and create a local session.

Scope:

- read account identity
- create local VoteBroker session

### Vote-Consent

Allows VoteBroker to execute target votes that the user requested or confirmed.

Scope:

- calculate vote weight from USD target value
- vote the selected target post
- record the action in VoteBroker history

### Fee-Post-Consent

Allows VoteBroker to settle transparent platform fees through a vote on the configured fee post.

Scope:

- show the fee post before execution
- calculate fee vote weight
- execute fee vote only for an open invoice

This consent is required before VoteBroker may perform fee-post votes. A SteemConnect `vote` scope alone is not sufficient.

### Optional Auto-Vote-Consent

Allows VoteBroker to execute matching votes automatically under configured limits.

Scope:

- follow user-defined automation rules
- respect account status and voting-power limits
- stop immediately after revoke
- **autonomous CoPilot broadcasts** (since 2026-07-18): real server-side votes
  via posting authority, without a live user session — but only in combination
  with the separate `copilot_autonomy` opt-in (see below)

#### Autonomous broadcasts require consent AND opt-in

`auto_vote` consent alone does **not** trigger autonomous votes. Real CoPilot
broadcasts require all of the following, re-checked before every single vote:

1. `auto_vote` consent granted (this document's consent layer)
2. `user_settings.copilot_enabled` not disabled (master/kill switch)
3. `user_settings.copilot_autonomy = 1` — explicit dashboard opt-in,
   default **off**; the API rejects enabling it without active `auto_vote`
   consent (`403 auto_vote_consent_required`)
4. Guardrails pass: per-vote weight cap and a VP hysteresis — the executor
   pauses when a vote would push VP below the floor (default 80 %) and only
   resumes once VP has recovered to the resume mark (default 83 %). There is
   deliberately no fixed votes-per-day cap: daily volume follows from vote
   weight × available VP (`copilotConfig`, enforced in
   `evaluateCopilotGuardrails`)

Revoking `auto_vote` or switching either toggle off stops autonomous
broadcasts at the next run — no restart required.

## Revoke

Every consent can be revoked. A revoke creates a history entry and removes the consent from the active set. Future operations must check active consent before executing blockchain actions.

## History

The consent history records:

- consent type
- status: `granted` or `revoked`
- timestamp
- user
- scope shown at the time of consent

Production persistence should store this in Postgres or an append-only audit table.

## Enforcement

Current enforcement:

- `fee_post_vote` is required before `/api/fees/settle` can proceed.
- `target_vote` is required before `/api/votes/execute` (and equivalent endpoints) will broadcast a vote.
- `auto_vote` is required before the CoPilot Shadow Job includes a user in automated vote decisions.
- `login` is granted automatically after a successful SteemConnect OAuth exchange.

Planned:

- Explicit `login` confirmation step during first-time onboarding (currently auto-granted on first login).
