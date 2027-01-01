# Remaining dependency risks

Runtime advisories that stay open after the Fastify 5 and Vite 6 upgrades, with
their reachability, the chosen handling and the trigger for revisiting them.

## Audit result

`npm audit --omit=dev` (npm 10) against `package-lock.json` on 2027-01-01:

| Package | Version | Advisory | Severity | Path |
|---|---|---|---|---|
| zod | 3.25.76 | GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404), range `<4.6.6` | high | direct dependency of `@votebroker/api` |
| elliptic | 6.6.1 | GHSA-848j-6mx2-7j84 (CVE-2025-14505), range `<=6.6.1` | low | `dsteem` → `secp256k1` → `elliptic` |
| secp256k1 | 3.8.1 | via elliptic | low | `dsteem` → `secp256k1` |
| dsteem | 0.11.3 | via secp256k1 | low | direct dependency of `@votebroker/api` |

Total: 4 vulnerable packages (1 high, 3 low), two distinct advisories. The
`npm audit fix --force` suggestions (zod 4.6.7, dsteem 0.1.1) are a major
upgrade and a downgrade respectively and are not applied.

## zod 3.25.76 — GHSA-mrhx-c7xc-m3w5

**Does it apply to 3.x?** Formally yes: the affected range is `<4.6.6`, which
includes every 3.x release, and no 3.x fix exists. The advisory text describes
Zod "through 4.6.5" and names the Zod 4 internals (`handleArrayResult` in
`$ZodArray`), so it does not explicitly discuss 3.x. The 3.x code has the same
pattern: `ZodArray._parse` (`node_modules/zod/v3/types.js`) records a `too_big`
issue for an array over `.max()` and then still validates every element,
collecting one issue per failing element. So the mechanism exists in 3.25.76
too, and a zod `.max()` alone does not cap the work.

**Reachable?** Only in a bounded form:

- Fastify limits every request body to 1 MiB. `bodyLimit` is not set anywhere
  in `apps/` or `packages/` (`apps/api/src/app.ts:15` uses the defaults), and
  the Caddyfile sets no larger limit in front of it.
- Routes that expose a zod array to unauthenticated callers also register the
  schema as a Fastify body schema via `zodToJsonSchema`, so Fastify's Ajv
  validation (`allErrors: false`, stops at the first error) rejects an
  oversized array with 400 before the handler runs zod:
  `apps/api/src/curation/routes.ts:517` and `:598` (`authors`, `.max(200)`),
  `:639` (`rules` `.max(100)`, `selectionReasons` `.max(20)`),
  `apps/api/src/strategy/routes.ts:33` (`rules` `.max(200)`).
- Arrays parsed only by zod sit behind the operator token or an admin session:
  `apps/api/src/routes.ts:209` and `:244` (operator token),
  `apps/api/src/admin/contentRoutes.ts:222` (admin guard at
  `apps/api/src/admin/routes.ts:899`).

**Handling:** accept. Every request-body array is bounded
(`selectionReasons` was the last unbounded one, now `.max(20)` items of at most
100 characters; the web client sends at most 7 reasons produced by
`computeSelectionReasons`, `packages/domain/src/curationDna.ts:120`).

**Revisit when:** a route parses a client-supplied array with zod without a
Fastify body schema and without operator/admin authentication, `bodyLimit` is
raised, a 3.x fix is published, or the API moves to Zod 4 (then require
≥ 4.6.6).

## elliptic 6.6.1 via dsteem → secp256k1 — GHSA-848j-6mx2-7j84

The advisory: elliptic's ECDSA signing truncates the nonce `k` when it has
leading zeros, producing an invalid signature; an attacker holding such a
faulty signature and a correct one for the same input may derive the private
key. It affects all versions `<=6.6.1`; **there is no patched version**, and
`dsteem` 0.11.3 is the latest dsteem release.

**Reachable?** Only if `secp256k1` runs its pure-JS fallback.

- The API signs with the posting key through dsteem: votes
  (`apps/api/src/chain/steemBroadcaster.ts:135`), fee posts
  (`apps/api/src/chain/steemFeePost.ts:116`) and admin content posts
  (`apps/api/src/admin/contentRoutes.ts:660`). dsteem signs through
  `secp256k1.sign` (`node_modules/dsteem/lib/crypto.js:220`).
- `secp256k1` 3.8.1 loads its native binding and falls back to elliptic only if
  that fails (`node_modules/secp256k1/index.js`). The fallback signs with
  `ec.sign` from elliptic (`node_modules/secp256k1/lib/elliptic/index.js:213`).
  With the native binding, elliptic is not on the signing path.
- The binding is compiled by the package's install script, which swallows a
  build failure (`npm run rebuild || echo ...`). The runtime stage of
  `apps/api/Dockerfile` installs `python3 make g++` before `npm ci --omit=dev`,
  so a native build is intended, but whether it succeeds on the image's Node
  version has not been verified.
- Keychain login only verifies signatures (`apps/api/src/auth/routes.ts:51`),
  which the advisory does not concern.

**How to verify the backend in the running image:**

```bash
docker compose exec api ls node_modules/secp256k1/build/Release/secp256k1.node
docker compose exec api node -e "require('secp256k1/bindings'); console.log('native')"
```

If the file exists and the second command prints `native`, signatures use the
native libsecp256k1 and the advisory does not apply. If the second command
throws, the image signs with elliptic. `DEBUG=1 node -e "require('secp256k1')"`
also prints a fallback notice in that case.

**Handling:** accept and verify the backend in the image. If the image uses the
JS fallback, fix the native build in the Dockerfile rather than accept the
fallback.

**Option, not done here:** replace dsteem with a maintained Steem signing
library (or a minimal signer on a maintained secp256k1 implementation). That
touches vote, fee-post and content broadcasting and the keychain verification,
so it needs its own change.

**Revisit when:** the backend check shows the JS fallback, elliptic publishes a
patched version, the Node base image changes major version (the native build
may stop compiling silently), or dsteem is replaced.
