# Cinatra extension release pipeline (placement artifacts)

These files are **placement artifacts**. They are **not active** in the cinatra
monorepo — they are the drop-in source for the org-level release automation that
publishes extracted extensions to the Cinatra Marketplace **through the
marketplace MCP publish-proxy** (`extension-submit-for-review` → approve →
promotion saga → `registry.cinatra.ai`), **never** a direct Verdaccio publish.

## Files

| File | Destination | Role |
|------|-------------|------|
| `reusable-extension-release.yml` | `cinatra-ai/.github/.github/workflows/reusable-extension-release.yml` | The central `workflow_call` workflow: clean checkout → version/tag gate → install → typecheck/test/kind-gate → serverEntry build stage (cinatra#161) → packlist gate → `npm pack` → build-provenance attestation → preflighted submit. |
| `release-submit.mjs` | `cinatra-ai/.github/scripts/v622/templates/release/release-submit.mjs` | The self-contained, portable submit CLI used by CI. Before anything is sent it reads the review history of its own run and stops unless a person approved it for the `release-approval` environment. Runs the serverEntry packed-manifest preflight (cinatra#161 — reads the manifest from the tarball BYTES; refuses a source-mirror serverEntry the runtime store could never install), lists the needed extensions with exact versions, then calls `extension-submit-for-review` with the exact CI-built bytes; the marketplace checks the needed extensions. Needs only `pacote` + `@modelcontextprotocol/sdk` (lazy-imported at submit time); the serverEntry preflight lazy-imports the sibling `build-server-entry.mjs` only when the packed manifest declares a serverEntry. |
| `build-server-entry.mjs` | `cinatra-ai/.github/scripts/v622/templates/release/build-server-entry.mjs` | The serverEntry builder (cinatra#161): byte-synced placement copy of the CANONICAL `scripts/extensions/build-server-entry.mjs` in the cinatra monorepo (pinned there by an SDK parity-table test + the first-party install e2e; the copy in `extension-release-tooling` is pinned by a golden-output test that executes it standalone). Bundles a declared `cinatra.serverEntry` (TS source, exports-key resolved) into a top-level `register.mjs` in a staged temp pack dir and rewrites the PACKED manifest (`serverEntry: "./register.mjs"`, inlined runtime `dependencies` pruned, `files` += `register.mjs`). Keep all three copies byte-identical (`diff` must be empty). |
| `../extension-repo/.github/workflows/release.yml` | every extracted extension repo (shipped by the extractor) | The thin `release: published` caller that invokes the reusable workflow. |

## Owner-gated prerequisites (none of this runs until these land)

1. The `cinatra-ai/.github` repo exists and holds `reusable-extension-release.yml`
   + `release-submit.mjs` + `build-server-entry.mjs` at the paths above.
2. `CINATRA_MARKETPLACE_VENDOR_TOKEN` is set as a **GitHub org secret**
   (submit-scope only — never an admin-approve or Verdaccio-publish token),
   scoped to extension repos + protected release refs.
3. The job grants `id-token: write` for the build provenance attestation and for
   the GitHub Actions OIDC tokens (`aud=https://marketplace.cinatra.ai`) that
   resolve a caret range and accompany the submission.
   `CINATRA_REGISTRY_TOKEN` is deprecated/unused.

## How a publish happens

1. Maintainer publishes a GitHub Release on the extension repo with tag
   `v<package.json.version>` (semver; pre-release tags are skipped).
2. The repo's `release.yml` caller invokes the reusable workflow. Its release
   job waits until a person approves it in the repo's `release-approval`
   environment. The submit tool reads that approval from GitHub before it sends
   anything; see "The approval of a person" below.
3. The reusable workflow builds from a clean checkout. When the manifest
   declares `cinatra.serverEntry` (first-party connectors), the build stage
   bundles it into a top-level `register.mjs` in a STAGED pack dir whose
   rewritten manifest satisfies the runtime store's built-artifacts-only
   contract (cinatra#161) — packing then runs from that stage. It then packs,
   attests provenance, runs the serverEntry packed-manifest preflight, and
   submits the exact bytes through the marketplace proxy.
4. The submission waits for the approval of a person on the marketplace; the
   release run ends successfully while it is pending. After the approval the
   promotion saga publishes to the registry. Until then the version is not listed
   or installable. No extension or version is approved automatically.

## The approval of a person

`release-submit.mjs` submits only when GitHub's review history of its run shows
an approval by a person for the `release-approval` environment
(`GET /repos/<owner>/<repo>/actions/runs/<run id>/approvals`). It stops when the
history shows no such approval, when it cannot be read, and when the environment
names no Actions run. A failed read is tried up to three times; a refused token
adds one read; with no reads left it stops at once.

The history is read with the job's own token when `GITHUB_TOKEN` is in the
environment, and without a login when it is not or when GitHub refuses it. The
release workflow hands the token to the submit step. GitHub lists this read
under the Actions permission (read) and says that anyone with read access to the
repository can use it. The release job has `contents: read` and no Actions
permission, so a refusal is answered by the read without a login.

Limits:

- The extension repo has to be public: a private one cannot be read without a
  login.
- A caller pinned to a workflow commit that does not hand over the token reads
  without a login, where GitHub allows 60 reads an hour for each of the shared
  runner addresses. On a limit answer (429, or 403 with no reads left or a wait)
  the run stops and says after what time to run the job again.
- The history names no attempt and no time, so on a rerun an approval given for
  an earlier attempt of the same run counts as well.
- A person is a user of the type `User` on GitHub. A machine account of that type
  counts as well.
- The approval belongs to the run: the history names no job, so a caller with a
  second job in `release-approval` is not told apart.

## Extensions that need each other

Submit the needed extensions first; a person approves them first. An extension
can be submitted while one it needs still waits for approval: it waits as well,
and the marketplace refuses its approval until the needed one is published. A
needed version that is neither published nor submitted fails the release run,
and the message names it. A caret range (`^X.Y.Z`) is
resolved by the marketplace; when the version it resolves to still waits for
approval, the release run says so. While no published or waiting version
satisfies the range, the run fails.

## Deferred hardening (explicitly out of scope for the initial drop-in)

- **Committed per-repo lockfile.** Extracted repos currently ship no
  `pnpm-lock.yaml`; the reusable workflow installs `--frozen-lockfile` when one is
  present and falls back to a fresh resolve otherwise. Committing a lockfile per
  repo (for fully reproducible CI builds) is a later step.
- **Marketplace-side provenance verification.** The reusable workflow *generates*
  a build-provenance attestation now. The marketplace *verifying* that attestation
  as part of the review of a submission is a later step.
- **OIDC → short-lived vendor JWT.** The submit token is a long-lived org secret
  for now; exchanging a GitHub OIDC token for a short-lived vendor JWT is a later
  hardening.
- **SHA-pinned actions.** This template uses major-version action tags (matching
  the extracted-repo `ci.yml` convention); pin to commit SHAs when placed, per the
  v6.27 supply-chain policy.
