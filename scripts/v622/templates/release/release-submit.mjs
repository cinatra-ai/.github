#!/usr/bin/env node
// ---------------------------------------------------------------------------
// release-submit — the self-contained, portable shared submit CLI of the reusable
// release workflow. It submits only from a GitHub Actions run that a person
// approved; a backfill is a workflow_dispatch run on the tag. It is
// intentionally standalone (no @cinatra-ai/cli dependency — the
// monorepo CLI is private) so it can run inside any extracted extension repo's
// CI by installing only two public deps at runtime: pacote and
// @modelcontextprotocol/sdk. It has NO module-load dependency (only Node
// builtins) so it imports cleanly for unit tests; pacote + the MCP SDK are
// lazy-imported inside the submit path, and the sibling build-server-entry.mjs
// (shared serverEntry resolver/classifier) is lazy-imported ONLY when the
// packed manifest declares `cinatra.serverEntry`.
//
// Flow:
//   0. Ask GitHub whether a person approved this run for the release-approval
//      environment ({@link assertReleaseApproval}); without that, stop before
//      anything is read or sent.
//   1. Read the CI-built tarball bytes.
//   2. serverEntry preflight (cinatra#161): read the PACKED manifest from the
//      tarball bytes; when it declares `cinatra.serverEntry`, the resolved entry
//      must be a BUILT, present, Node-importable artifact (the runtime package
//      store refuses anything else at install time) — refuse to submit otherwise.
//   3. Derive name + version from the tarball's package.json (pacote).
//   4. Build the list of needed extensions (exact versions) from the manifest's
//      `cinatra.dependencies`; a caret range is resolved by the marketplace to a
//      version that is published or waits for approval.
//   5. sha256 + size; base64.
//   6. Call `cinatra-extension-submit-for-review` over MCP with the exact bytes.
//
// The marketplace checks the needed extensions when it takes the submission: each
// one must be published or submitted and waiting for approval, and the refusal
// names every one that is neither. This tool asks nothing of its own before the
// submit. Order of releases: submit the needed extensions first; a person
// approves them first.
//
// Tokens: CINATRA_MARKETPLACE_VENDOR_TOKEN (the submit-scope GitHub org secret,
// for the submit MCP call) and CINATRA_SOURCE_IDENTITY_TOKEN (optional, sent with
// the submission). Each caret RESOLVE call mints its own single-use token from the
// runner's ambient OIDC endpoint ({@link mintCiOidcToken}). The approval is read
// with GITHUB_TOKEN when there is one, else without a login
// ({@link assertReleaseApproval}).
// ---------------------------------------------------------------------------

import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

export const MARKETPLACE_BASE_URL = "https://marketplace.cinatra.ai";
const MCP_ROUTE = "/wp-json/cinatra/mcp";
// The RESOLUTION ability, exposed by the MCP adapter under the WP ability id with
// `/`→`-`: given a first-party name + a caret range,
// it returns one exact version that satisfies the range, with its state
// ("published" or "waiting"), or fails closed if none. Used to turn a
// `semver-range` caret into the deterministic exact pin the marketplace
// reconciler requires — so a dependent declaring `^0.1.0` need not re-pin an
// exact version by hand at each dependency release.
export const DEP_RESOLVE_TOOL_NAME = "cinatra-extension-dependency-resolve";
// Strict first-party scoped-name shape a caret resolve accepts.
export const DEP_NAME_PATTERN = /^@cinatra-ai\/[a-z0-9][a-z0-9_.-]*$/;
// The submit MCP call runs the promotion saga INLINE (stage-publish → final-publish →
// verify-digest → storefront read-back), which can exceed the MCP SDK's 60s default
// request timeout under rate-limit backoff or registry/WooCommerce slowness. Use a
// generous explicit timeout so a slow-but-succeeding publish is never falsely reported
// as a failure. Override via CINATRA_SUBMIT_TIMEOUT_MS.
const SUBMIT_TIMEOUT_MS = Number(process.env.CINATRA_SUBMIT_TIMEOUT_MS || 600_000);
// The resolve ability is a cheap broker-mediated read (no saga). A modest explicit
// timeout fails fast; there is no retry, because the token's single-use jti may
// already have been consumed. Override via CINATRA_DEP_RESOLVE_TIMEOUT_MS.
const DEP_RESOLVE_TIMEOUT_MS = Number(process.env.CINATRA_DEP_RESOLVE_TIMEOUT_MS || 60_000);

// The marketplace OIDC audience every source-identity ability verifies — the same
// value the reusable release workflow mints its tokens with.
export const MARKETPLACE_OIDC_AUDIENCE = "https://marketplace.cinatra.ai";

// Mint a FRESH GitHub Actions OIDC identity token (aud=marketplace) from the
// runner's ambient endpoint (ACTIONS_ID_TOKEN_REQUEST_URL/_TOKEN — exposed to
// EVERY step of a job granted `id-token: write`, which the blessed reusable
// release workflow grants). Every marketplace source-identity ability consumes a
// SINGLE-USE jti per call, so each ability call needs its OWN token: reusing one
// for a second call is a deterministic replay rejection (403 "The source identity
// does not satisfy the dependency-resolution policy", audit reason
// `token_replayed`). Returns null when no ambient endpoint exists
// (a job without `id-token: write`) so the caller can fail closed with an actionable message;
// an endpoint that ERRORS is fatal (throw) — never silently tokenless.
export async function mintCiOidcToken({ audience = MARKETPLACE_OIDC_AUDIENCE, fetchImpl = fetch, env = process.env } = {}) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestBearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestBearer) return null;
  const sep = requestUrl.includes("?") ? "&" : "?";
  let res;
  try {
    res = await fetchImpl(`${requestUrl}${sep}audience=${encodeURIComponent(audience)}`, {
      headers: { Authorization: `Bearer ${requestBearer}` },
    });
  } catch (err) {
    throw new Error(`OIDC mint request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res || !res.ok) {
    throw new Error(`OIDC mint failed: HTTP ${res?.status ?? "?"} from the runner's id-token endpoint.`);
  }
  const body = await res.json();
  const value = body?.value;
  return typeof value === "string" && value !== "" ? value : null;
}

// An EXACT semver (MAJOR.MINOR.PATCH with an optional -prerelease/+build) — the
// only version shape that can be a deterministic, vendor-declared pin. This MUST
// be byte-for-byte the strict SemVer 2.0 grammar the marketplace reconciler uses
// in ExtensionManifest::isExactSemver (no leading zeros on numeric identifiers;
// well-formed pre-release/build identifiers) — a looser regex here would let the
// tool emit a sidecar the reconciler then REJECTS, breaking "reconcilable by
// construction". A `semver-range` that is itself an exact semver is the only
// range form the reconciler accepts as a singleton; `*`/`^`/`~`/comparators are
// NOT, and are refused below (fail-closed).
const EXACT_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// A STRICT caret over an exact MAJOR.MINOR.PATCH core, no prerelease/build — the
// ONLY range shape the sidecar builder will resolve (via the resolve ability) to
// an exact pin. Everything else a `semver-range` might carry (`*`, `~`, a
// comparator set, a caret with a prerelease) stays fail-closed `unsupported`,
// matching the marketplace reconciler's v1 grammar extension (strict `^X.Y.Z`).
const CARET_RANGE = /^\^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// Build the marketplace `deps` SIDECAR — the vendor-declared exact-identity cover
// of the artifact's REQUIRED extension closure. The marketplace reconciler
// (ExtensionManifest::reconcile) diffs the artifact's `cinatra.dependencies`
// REQUIRED runtime/install-time projection against this sidecar and REFUSES the
// submit if any required edge has no satisfying pin ("Declared deps do not
// reconcile with the artifact manifest"). The older wave path supplied this; the
// portable submit tool MUST restore it or any connector with a real required edge
// (e.g. resend→email-connector, twenty→crm-connector) fails submit.
//
// FAIL-CLOSED on ambiguity (codex-converged): a required edge MUST carry an
// authoritative, deterministic EXACT version — either `versionConstraint
// {kind:"exact",version}` or a `{kind:"semver-range",range}` whose range is
// itself an exact semver. A `*`/`^`/`~`/comparator range, a `git-ref`, or a
// missing constraint is REFUSED here (never inferred from the connector's own
// version, npm, or any registry read) — the same v1 grammar the reconciler
// enforces, so the sidecar this builds is reconcilable by construction.
//
// Returns an array of exact final identities "@<ns>/<ext>@<version>", or throws.
export async function buildRequiredDepsSidecar(manifest, { resolveRange } = {}) {
  const c = manifest?.cinatra?.dependencies;
  if (c == null) return [];
  const edges = [];
  if (Array.isArray(c)) {
    for (const e of c) {
      if (e && typeof e === "object" && typeof e.packageName === "string") edges.push(e);
    }
  }
  // The string / name→spec manifest forms carry no per-edge requirement or
  // constraint, so they cannot declare a REQUIRED runtime/install-time edge that
  // needs a sidecar pin — only the object-edge form does.
  const sidecar = [];
  const seen = new Set();
  for (const edge of edges) {
    if (edge.requirement !== "required") continue;
    if (edge.edgeType !== "runtime" && edge.edgeType !== "install-time") continue;
    const name = edge.packageName;
    const vc = edge.versionConstraint;
    let version = "";
    if (vc && typeof vc === "object") {
      if (vc.kind === "exact" && typeof vc.version === "string" && EXACT_SEMVER.test(vc.version)) {
        version = vc.version;
      } else if (vc.kind === "semver-range" && typeof vc.range === "string") {
        if (EXACT_SEMVER.test(vc.range)) {
          // A range that is itself an exact semver — a singleton pin (as before).
          version = vc.range;
        } else if (CARET_RANGE.test(vc.range)) {
          // A strict caret — resolve it to a published or waiting exact
          // version via the broker resolve ability. The resolver is injected by
          // the submit flow (the real MCP callTool) / by tests (a fake). If none
          // is available (no OIDC token / not in CI), fail CLOSED rather than
          // guess an inexact or drifting pin.
          if (typeof resolveRange !== "function") {
            throw new Error(
              `submit deps sidecar: required ${edge.edgeType} edge "${name}" declares a caret range ${JSON.stringify(vc.range)} ` +
                `but no dependency resolver is available (not running in CI with an ambient OIDC endpoint). ` +
                `A caret must resolve to a published or waiting version via the marketplace resolve ability. ` +
                `Refusing to submit (fail-closed).`,
            );
          }
          version = await resolveRange(name, vc.range);
          if (typeof version !== "string" || !EXACT_SEMVER.test(version)) {
            throw new Error(
              `submit deps sidecar: resolving caret ${JSON.stringify(vc.range)} for "${name}" did not yield an exact version ` +
                `(got ${JSON.stringify(version ?? null)}). Fail-closed.`,
            );
          }
        }
      }
    }
    if (!version) {
      throw new Error(
        `submit deps sidecar: required ${edge.edgeType} edge "${name}" has no deterministic exact version ` +
          `(versionConstraint=${JSON.stringify(vc ?? null)}). The marketplace reconciler needs an exact pin: ` +
          `declare versionConstraint {kind:"exact",version:"X.Y.Z"} (or a strict caret "^X.Y.Z" resolvable to a ` +
          `published or waiting version of "${name}"). Refusing to submit (fail-closed) — an unsupported range cannot be pinned.`,
      );
    }
    if (seen.has(name)) {
      throw new Error(
        `submit deps sidecar: required edge "${name}" is declared more than once in cinatra.dependencies ` +
          `(the sidecar must be a canonical exact cover — duplicates are non-canonical). Refusing to submit.`,
      );
    }
    seen.add(name);
    sidecar.push(`${name}@${version}`);
  }
  return sidecar;
}

// True when a manifest has at least one REQUIRED runtime/install-time edge whose
// constraint is a strict caret range needing broker resolution. The submit flow
// uses this to open the resolve MCP route (and require the OIDC token) ONLY when
// a caret is actually present — a manifest with no caret edges submits exactly as
// before (no new network, no new token requirement — no regression).
export function requiresRangeResolution(manifest) {
  const c = manifest?.cinatra?.dependencies;
  if (!Array.isArray(c)) return false;
  for (const edge of c) {
    if (!edge || typeof edge !== "object") continue;
    if (edge.requirement !== "required") continue;
    if (edge.edgeType !== "runtime" && edge.edgeType !== "install-time") continue;
    const vc = edge.versionConstraint;
    if (vc && vc.kind === "semver-range" && typeof vc.range === "string" && !EXACT_SEMVER.test(vc.range) && CARET_RANGE.test(vc.range)) {
      return true;
    }
  }
  return false;
}

// Vendor SUBMIT auth (the marketplace MCP). CINATRA_MARKETPLACE_VENDOR_TOKEN may be
// a full "Basic …"/"Bearer …" header OR a RAW WordPress application password (what
// the wp-admin UI / Infisical hold). For a raw value, build HTTP Basic
// base64("<vendor-user>:<app-pw>") — WP application-password auth; the user defaults
// to the first-party vendor `cinatra-ai` (override via CINATRA_MARKETPLACE_VENDOR_USER).
// (The resolve ability does NOT use this: it authenticates per-call with a
// GitHub Actions OIDC token in the ability's request BODY, not a transport header.)
export function vendorAuthHeader(token) {
  if (!token) return {};
  if (/^(Bearer|Basic)\s/i.test(token)) return { authorization: token };
  const user = process.env.CINATRA_MARKETPLACE_VENDOR_USER || "cinatra-ai";
  return { authorization: `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}` };
}

// --- submit outcome classification ------------------------------------------
// A submit that returns no MCP `isError` is NOT necessarily a published listing.
// A person approves every version on the marketplace, so the normal end of a submit
// is status='pending' with no promotion_state: submitted, not yet listed or
// installable. A promotion saga can finish HALF-FAILED:
// status='approved' + promotion_state='failed' (the storefront read-back failed, the
// row stays unlisted and is queued for retry/dead-letter) — returned as a normal 200,
// no isError. Terminal SUCCESS is status='promoted' + promotion_state='complete'
// (Store::markPromoted).
export function classifySubmissionOutcome({ status, promotionState } = {}) {
  const s = String(status ?? "").toLowerCase();
  const p = promotionState != null ? String(promotionState).toLowerCase() : null;
  if (s === "promoted" && p === "complete") return { kind: "listed" };
  if (p === "failed") {
    return { kind: "failed", reason: "promotion_state=failed (stays approved+failed, queued for retry/dead-letter)" };
  }
  if (s === "pending") return { kind: "pending", reason: "waits for the approval of a person on the marketplace" };
  return { kind: "unconfirmed", reason: `status=${status ?? "?"}, promotion_state=${promotionState ?? "n/a"}` };
}

// Throw on a definitive promotion failure; report a pending submission as
// information (the normal end); warn (do not throw) on any other not-yet-terminal
// state so the legitimate in_flight paths still exit 0. The authoritative
// per-extension confirmation is the post-wave reconciliation pass.
export function assertSubmissionOutcome({ submissionId, status, promotionState } = {}) {
  const outcome = classifySubmissionOutcome({ status, promotionState });
  if (outcome.kind === "failed") {
    throw new Error(
      `Submission ${submissionId ?? "?"} was accepted (status=${status ?? "?"}) but ${outcome.reason} — ` +
        "the extension is NOT a renderable storefront listing. Reconcile before treating it as published.",
    );
  }
  if (outcome.kind === "pending") {
    const sentence =
      `Submission ${submissionId ?? "?"}: the version was submitted and ${outcome.reason}; ` +
      "it is not listed or installable until then.";
    process.stderr.write(`ℹ ${sentence}\n`);
    if (process.env.GITHUB_ACTIONS === "true") process.stdout.write(`::notice::${sentence}\n`);
  } else if (outcome.kind !== "listed") {
    process.stderr.write(
      `⚠ Submission ${submissionId ?? "?"} accepted but NOT confirmed-listed (${outcome.reason}). ` +
        "Expected status=promoted + promotion_state=complete. Verify via reconciliation.\n",
    );
  }
  return outcome;
}

// Resolve a caret RANGE to a deterministic exact pin via the broker-mediated
// marketplace ability `cinatra-extension-dependency-resolve`. Given a first-party
// name + a strict caret range, the ability returns one exact version satisfying
// the range and its `state`: "published", or "waiting" for a version a person
// still has to approve. A missing state (an older marketplace) means published;
// any other value is fatal. It fails closed if no version satisfies the range. `callToolImpl` is
// injected (production MCP route vs a test fake), the OIDC token travels in the
// BODY (never a header/argv), a single-use jti means NO retry, and every
// non-success (transport error, isError, missing/inexact version) is fatal —
// the sidecar must be reconcilable by construction or the submit is refused.
export async function resolveDependencyVersion(
  name,
  range,
  { identityToken, callToolImpl, toolName = DEP_RESOLVE_TOOL_NAME, timeoutMs = DEP_RESOLVE_TIMEOUT_MS } = {},
) {
  if (typeof callToolImpl !== "function") {
    throw new Error("resolveDependencyVersion: no callTool implementation available");
  }
  if (typeof identityToken !== "string" || identityToken === "") {
    throw new Error(
      "submit deps sidecar: no GitHub Actions OIDC identity token available for this resolve call — " +
        "the ability consumes a single-use jti per call, so the caller must mint a FRESH token per " +
        "resolve (mintCiOidcToken; never a reused/pre-consumed one). Refusing to submit (fail-closed).",
    );
  }
  if (typeof name !== "string" || !DEP_NAME_PATTERN.test(name)) {
    throw new Error(`submit deps sidecar: "${name}" is not a valid first-party @cinatra-ai/<ext> name (fail-closed).`);
  }
  if (typeof range !== "string" || !CARET_RANGE.test(range)) {
    throw new Error(`submit deps sidecar: "${range}" is not a strict caret range for "${name}" (fail-closed).`);
  }

  let result;
  try {
    result = await callToolImpl(toolName, { source_identity_token: identityToken, name, range }, { timeoutMs });
  } catch (err) {
    throw new Error(
      `submit deps sidecar: the marketplace ability "${toolName}" call failed for "${name}@${range}": ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  if (result?.isError) {
    const txt = Array.isArray(result.content) ? result.content.find((c) => c.type === "text")?.text : null;
    throw new Error(`submit deps sidecar: the marketplace ability "${toolName}" returned an error for "${name}@${range}": ${txt ?? "unknown"}`);
  }
  const out = result?.structuredContent ?? {};
  const version = out.version;
  if (typeof version !== "string" || !EXACT_SEMVER.test(version)) {
    throw new Error(
      `submit deps sidecar: the resolve ability returned no exact version for "${name}@${range}" ` +
        `(got ${JSON.stringify(version ?? null)}). No published or waiting version satisfies the range — fail-closed.`,
    );
  }
  const state = out.state === undefined ? "published" : out.state;
  if (state !== "published" && state !== "waiting") {
    // The log of a release run is public: name, version and state only.
    throw new Error(
      `submit deps sidecar: the marketplace returned an unknown state ${JSON.stringify(state)} for ${name}@${version} ` +
        '(expected "published" or "waiting"). Refusing to submit (fail-closed).',
    );
  }
  if (state === "waiting") {
    process.stderr.write(`ℹ Needed extension ${name}@${version} is waiting: a person has to approve it first.\n`);
  }
  return version;
}

// Production caret resolver: ONE freshly minted single-use OIDC token PER resolve
// call. A reused token is a deterministic replay rejection: the marketplace
// verifier returns 403 "The source identity does not satisfy the
// dependency-resolution policy" (audit reason `token_replayed`). Minting is
// per-call because a manifest may
// declare SEVERAL caret edges and the resolve ability cannot batch (one
// name+range per call). `mintTokenImpl` is injected for tests; production uses
// the runner's ambient OIDC endpoint via {@link mintCiOidcToken}.
export function makeCaretRangeResolver({ callToolImpl, mintTokenImpl = mintCiOidcToken } = {}) {
  return async (name, range) => {
    const identityToken = await mintTokenImpl();
    if (typeof identityToken !== "string" || identityToken === "") {
      throw new Error(
        `submit deps sidecar: cannot mint a GitHub Actions OIDC token for the caret resolve of "${name}@${range}" ` +
          `(no ambient ACTIONS_ID_TOKEN_REQUEST_URL/_TOKEN — not a CI job with id-token: write). ` +
          `Each resolve call consumes its OWN single-use token. Refusing to submit (fail-closed).`,
      );
    }
    return resolveDependencyVersion(name, range, { identityToken, callToolImpl });
  };
}

// --- packed-manifest serverEntry preflight (cinatra#161 §4.2) -----------------
// The Cinatra runtime package store is BUILT-ARTIFACTS-ONLY: a package that
// declares `cinatra.serverEntry` must resolve it — through the package `exports`
// map under the pinned Cinatra resolver semantics, else as a literal path — to
// an EXISTING regular file with a Node-importable extension (.mjs/.cjs/.js).
// The host materializer refuses every other shape at install time, so submitting
// a source-mirror tarball would only mint a marketplace listing nobody can
// install. This preflight is the EARLIEST fail-loud: it reads the PACKED
// manifest from the tarball BYTES (never a source tree — the release build step
// rewrites the manifest in the staged pack dir only) and refuses to submit a
// violating tarball. Zero-dependency: a minimal USTAR walk over the gunzipped
// bytes (node builtins only); the resolver/classifier semantics are imported
// from the sibling build-server-entry.mjs (the byte-synced placement copy of
// the canonical cinatra-monorepo builder) ONLY when a serverEntry is declared,
// so this file still imports/runs standalone for every serverEntry-less
// extension (agents, skills, artifacts, workflows).

/**
 * Minimal USTAR reader for an npm tarball. Returns the gunzipped buffer and
 * every entry header `{ name, size, typeflag, dataStart }`. Handles the
 * ustar prefix field; pax/longname meta entries are walked over (their data
 * blocks are skipped correctly) — npm tarball member paths relevant to this
 * preflight (`package/package.json`, the resolved serverEntry) are short.
 */
export function listTarEntries(tarballBytes) {
  const tar = gunzipSync(tarballBytes);
  const entries = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const block = tar.subarray(off, off + 512);
    if (block.every((b) => b === 0)) break; // end-of-archive marker
    const cstr = (from, to) => {
      const slice = block.subarray(from, to);
      const nul = slice.indexOf(0);
      return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
    };
    const nameRaw = cstr(0, 100);
    const prefix = cstr(345, 500);
    const size = Number.parseInt(cstr(124, 136).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error("listTarEntries: malformed tar header (size field) — refusing to parse");
    }
    const typeflag = block[156] === 0 ? "0" : String.fromCharCode(block[156]);
    entries.push({
      name: prefix ? `${prefix}/${nameRaw}` : nameRaw,
      size,
      typeflag,
      dataStart: off + 512,
    });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return { tar, entries };
}

/**
 * Read the PACKED package.json from tarball bytes (npm pack prefixes every
 * member with `package/`) plus the set of regular-file member paths.
 *
 * FAIL-CLOSED tar semantics: a hand-crafted tarball
 * could shadow members (duplicate paths extract last-wins in npm/node-tar,
 * while a naive reader sees the first) or rename them via pax/GNU extended
 * headers — either would let the EFFECTIVE package diverge from what this
 * preflight inspected. npm pack emits neither (plain ustar names, prefix
 * splitting, no duplicates), so both shapes are refused outright instead of
 * being interpreted.
 */
export function readPackedManifest(tarballBytes) {
  const { tar, entries } = listTarEntries(tarballBytes);
  const extended = entries.find((e) => ["x", "g", "L", "K"].includes(e.typeflag));
  if (extended) {
    throw new Error(
      `tarball carries an extended tar header (typeflag "${extended.typeflag}") — refusing: the ` +
        "preflight requires plain ustar member names (which npm pack produces); extended headers " +
        "can rename members after inspection",
    );
  }
  // Canonical-names-only + duplicate check across ALL member types: a later
  // symlink/hardlink with a regular member's path, or a non-canonical alias
  // of it ("package/./register.mjs",
  // "package//register.mjs", absolute, ".." traversal), would extract
  // last-wins and shadow the inspected bytes. npm pack emits canonical,
  // duplicate-free names — anything else is refused, never interpreted.
  const seen = new Set();
  for (const e of entries) {
    const segments = e.name.split("/");
    // Tolerate exactly one trailing "/" (directory-entry convention).
    if (segments.length > 1 && segments[segments.length - 1] === "") segments.pop();
    if (e.name.startsWith("/") || segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(
        `tarball member "${e.name}" has a non-canonical path — refusing: aliased paths extract ` +
          "onto canonical ones last-wins and would shadow the bytes this preflight inspected",
      );
    }
    const canonical = segments.join("/");
    if (seen.has(canonical)) {
      throw new Error(
        `tarball has a duplicate member "${e.name}" — refusing: duplicate paths extract last-wins ` +
          "and would shadow the bytes this preflight inspected",
      );
    }
    seen.add(canonical);
  }
  const files = entries.filter((e) => e.typeflag === "0");
  const manifestEntry = files.find((e) => e.name === "package/package.json");
  if (!manifestEntry) {
    throw new Error("tarball carries no package/package.json — not an npm package tarball");
  }
  let manifest;
  try {
    manifest = JSON.parse(
      tar.subarray(manifestEntry.dataStart, manifestEntry.dataStart + manifestEntry.size).toString("utf8"),
    );
  } catch (err) {
    throw new Error(`tarball package/package.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { manifest, fileNames: new Set(files.map((e) => e.name)) };
}

/**
 * PURE serverEntry-contract check over a packed manifest + tarball file set.
 * Resolver/classifier are dependency-injected (the builder module's exports) so
 * this is unit-testable and the semantics live in exactly one placement file.
 * Returns null when the contract holds (or no serverEntry is declared), else a
 * violation message.
 */
export function packedServerEntryViolation(
  { manifest, fileNames },
  { resolveDeclaredServerEntry, classifyServerEntryArtifact },
) {
  const serverEntry =
    manifest?.cinatra && typeof manifest.cinatra.serverEntry === "string"
      ? manifest.cinatra.serverEntry
      : null;
  if (!serverEntry) return null; // no-server-entry package — valid as-is
  const resolution = resolveDeclaredServerEntry(manifest.exports, serverEntry);
  if (resolution.kind !== "resolved") {
    return (
      `cinatra.serverEntry "${serverEntry}" is a declared exports key whose target is outside the ` +
      `supported exports forms (exact key → "./"-relative string, or a one-level conditional whose ` +
      `import/default/require value is such a string) — the runtime store refuses this shape`
    );
  }
  const rel = resolution.rel;
  const cleaned = rel.replace(/^\.\//, "");
  // Same segment-level guard the host store and the builder apply: absolute
  // paths and ANY ".." segment are refused.
  if (cleaned.startsWith("/") || cleaned.split("/").some((seg) => seg === "..")) {
    return `cinatra.serverEntry "${serverEntry}" resolves to "${rel}" — escapes the package dir`;
  }
  const cls = classifyServerEntryArtifact(rel);
  if (cls !== "importable") {
    return (
      `cinatra.serverEntry "${serverEntry}" resolves to "${rel}" — ` +
      `${cls === "source" ? "TypeScript source" : "not a concrete importable file"}. ` +
      `The runtime store activates BUILT artifacts only (.mjs/.cjs/.js)`
    );
  }
  if (!fileNames.has(`package/${cleaned}`)) {
    return `cinatra.serverEntry "${serverEntry}" resolves to "${rel}" but the tarball carries no such file`;
  }
  return null;
}

/**
 * Effectful preflight wrapper: parse the tarball bytes, lazy-import the sibling
 * builder module for the shared resolver/classifier (only when a serverEntry is
 * actually declared), and throw an actionable error on any violation.
 */
export async function assertPackedServerEntryContract(tarballBytes) {
  const { manifest, fileNames } = readPackedManifest(tarballBytes);
  const declares =
    manifest?.cinatra && typeof manifest.cinatra.serverEntry === "string";
  if (!declares) return { ok: true, serverEntry: null };
  let builder;
  try {
    builder = await import(new URL("./build-server-entry.mjs", import.meta.url).href);
  } catch {
    throw new Error(
      "serverEntry preflight needs build-server-entry.mjs next to release-submit.mjs (it provides the " +
        "shared exports resolver + artifact classifier). Ship the two files side by side — the reusable " +
        "release workflow stages them together.",
    );
  }
  const violation = packedServerEntryViolation({ manifest, fileNames }, builder);
  if (violation) {
    throw new Error(
      `serverEntry preflight FAILED — refusing to submit ${manifest.name ?? "?"}: ${violation}. ` +
        `Publish a BUILT entry: the release pipeline's build step (build-server-entry.mjs) turns the ` +
        `in-tree source shape (exports["./register"] → "./src/register.ts") into a bundled top-level ` +
        `register.mjs with cinatra.serverEntry "./register.mjs" in the PACKED manifest (cinatra#161).`,
    );
  }
  return { ok: true, serverEntry: manifest.cinatra.serverEntry };
}

// Assemble the exact `cinatra-extension-submit-for-review` MCP arguments. Kept a
// pure, exported function so the wire shape is unit-testable without pacote/MCP.
// Optional fields are emitted ONLY when meaningfully present, so a submit with no
// description and no source-identity token is byte-identical to the historical
// shape (back-compat with every existing/replayed submission).
export function buildSubmitArguments({
  namespace,
  extensionName,
  version,
  artifactDigestSha256,
  artifactSizeBytes,
  tarballBase64,
  description,
  sourceIdentityToken,
  deps,
} = {}) {
  const args = {
    namespace,
    extension_name: extensionName,
    version,
    artifact_digest_sha256: artifactDigestSha256,
    artifact_size_bytes: artifactSizeBytes,
    tarball_base64: tarballBase64,
  };
  if (typeof description === "string" && description !== "") args.description = description;
  // The vendor-declared exact-identity cover of the REQUIRED extension closure
  // (cinatra.dependencies). Emitted ONLY when non-empty so a connector with no
  // required edges stays byte-identical to the historical no-deps submit shape
  // (the 0-edge connectors that already promoted). When present, the marketplace
  // reconciles it against the artifact's required projection and refuses a
  // divergence — so it MUST be the exact cover (see buildRequiredDepsSidecar).
  if (Array.isArray(deps) && deps.length > 0) args.deps = deps;
  // The GitHub-signed OIDC source-identity token (proves repo/owner/visibility/
  // workflow). Forwarded ONLY when present; the marketplace owns size/shape
  // validation (an oversized/invalid token is never a reason to reject).
  if (typeof sourceIdentityToken === "string" && sourceIdentityToken !== "") {
    args.source_identity_token = sourceIdentityToken;
  }
  return args;
}

// --- shared MCP connection helper --------------------------------------------
// Open a short-lived MCP client (lazy heavy imports) against the marketplace MCP
// route, hand a `callTool(name, args, { timeoutMs })` to `fn`, and ALWAYS close the
// connection. Used for the caret resolve ability calls (no transport auth header —
// the OIDC token rides in the call body). `headers` lets a caller add transport auth
// when needed.
async function withMcpCallTool({ baseUrl, headers = {}, clientName }, fn) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl + MCP_ROUTE), {
    requestInit: { headers },
  });
  const client = new Client({ name: clientName, version: "1.0.0" });
  await client.connect(transport);
  try {
    const callTool = (name, args, { timeoutMs } = {}) =>
      client.callTool({ name, arguments: args }, undefined, timeoutMs != null ? { timeout: timeoutMs } : undefined);
    return await fn(callTool);
  } finally {
    await client.close().catch(() => {});
  }
}

// --- the approval of a person -------------------------------------------------
// A release is submitted only when GitHub's review history of THIS run shows that
// a person approved it for the release-approval environment. The history of a run
// of a public repository is public. It is read with GITHUB_TOKEN when the
// environment has one (the release workflow hands the job's own token to the
// submit step), which keeps an approved release clear of the 60 reads an hour
// that GitHub allows without a login for each of the shared runner addresses.
// Without that token, and when GitHub refuses it, the history is read without a
// login. A limit of reads is no refusal: the run stops and names the time from
// which GitHub allows the next one. A refused or unreadable answer is never taken
// as an approval.
//
// GitHub's documentation lists this read under the Actions permission and says
// that anyone with read access to the repository can use it. It does not say
// whether a job token without that permission is accepted for a public
// repository; the read without a login covers a refusal.
//
// The history is kept for the run, and its entries name no attempt and no time: on
// a rerun, an approval given for an earlier attempt cannot be told from one given
// for this attempt.
export const APPROVAL_ENVIRONMENT = "release-approval";
const APPROVAL_RETRY_DELAYS_MS = [2_000, 5_000];
const APPROVAL_READ_TIMEOUT_MS = 15_000;
// <owner>/<name>, where neither part is "." or "..".
const REPOSITORY = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const RUN_ID = /^[1-9][0-9]*$/;
// A header value: visible ASCII only. Anything else is not sent, so that no error
// about it can print it.
const TOKEN = /^[\x21-\x7e]+$/;
// Answers that can mean "not with this token".
const TOKEN_REFUSALS = new Set([401, 403, 404]);

// One entry of the review history that counts: approved, by a user who is a person,
// for the release-approval environment.
function isApprovalByAPerson(entry) {
  return (
    entry?.state === "approved" &&
    entry.user?.type === "User" &&
    Array.isArray(entry.environments) &&
    entry.environments.some(
      (environment) => typeof environment?.name === "string" && environment.name.toLowerCase() === APPROVAL_ENVIRONMENT,
    )
  );
}

// One read. An answer that is not 200 is thrown with its status. A limit answer
// (429, or 403 with a retry-after header or with no reads left) is marked, with
// the time in seconds since 1970 from which GitHub allows the next read, where it
// names one.
async function readReviewHistory(url, fetchImpl, token, now) {
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "cinatra-release-submit",
        "x-github-api-version": "2022-11-28",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(APPROVAL_READ_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    throw new Error(`the request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status !== 200) {
    const spent = res.headers.get("x-ratelimit-remaining") === "0";
    const limited = res.status === 429 || (res.status === 403 && (spent || res.headers.has("retry-after")));
    const wait = Number(res.headers.get("retry-after"));
    const again = Math.max(
      wait > 0 ? Math.ceil(now() / 1000 + wait) : 0,
      spent ? Number(res.headers.get("x-ratelimit-reset")) || 0 : 0,
    );
    const limit = limited ? (spent ? ", no reads left" : ", a limit of reads is reached") : "";
    throw Object.assign(new Error(`HTTP ${res.status}${limit}`), { status: res.status, limited, again });
  }
  let entries;
  try {
    entries = JSON.parse(text);
  } catch {
    throw new Error("the answer is not JSON");
  }
  if (!Array.isArray(entries)) throw new Error("the answer is not a list");
  return entries;
}

function whenToRunAgain(again) {
  const at = new Date(again * 1000);
  return again > 0 && !Number.isNaN(at.getTime())
    ? `Run the job again after ${at.toISOString().replace(".000Z", "Z")}.`
    : "Run the job again in an hour.";
}

// Throws unless the review history of the run in GITHUB_REPOSITORY and
// GITHUB_RUN_ID shows an approval by a person. A run id that is missing, a read
// that fails and an answer that cannot be read all stop the release.
export async function assertReleaseApproval({
  env = process.env,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = Date.now,
} = {}) {
  const repository = env.GITHUB_REPOSITORY ?? "";
  const runId = env.GITHUB_RUN_ID ?? "";
  if (!REPOSITORY.test(repository) || !RUN_ID.test(runId)) {
    throw new Error(
      "Release not submitted: GITHUB_REPOSITORY and GITHUB_RUN_ID do not name a GitHub Actions run, " +
        "so no approval by a person can be read. A release is submitted only from a release run.",
    );
  }
  const url = `https://api.github.com/repos/${repository}/actions/runs/${runId}/approvals`;
  let token = TOKEN.test(env.GITHUB_TOKEN ?? "") ? env.GITHUB_TOKEN : null;
  let tries = 0;
  let entries;
  while (!entries) {
    try {
      entries = await readReviewHistory(url, fetchImpl, token, now);
    } catch (err) {
      if (token && !err.limited && TOKEN_REFUSALS.has(err.status)) {
        console.error(`GitHub refused the job token for the review history (${err.message}); reading without a login.`);
        token = null;
        continue;
      }
      // No retry inside the wait GitHub asked for.
      if (err.limited || tries === APPROVAL_RETRY_DELAYS_MS.length) {
        throw new Error(
          `Release not submitted: the approval of run ${runId} of ${repository} could not be read from GitHub ` +
            `(${err.message}).` +
            (err.limited ? ` ${whenToRunAgain(err.again)}` : ""),
        );
      }
      await sleep(APPROVAL_RETRY_DELAYS_MS[tries]);
      tries += 1;
    }
  }
  if (!entries.some(isApprovalByAPerson)) {
    throw new Error(
      `Release not submitted: GitHub shows no approval by a person for the ${APPROVAL_ENVIRONMENT} environment ` +
        `in run ${runId} of ${repository}. The release job has to run in that environment, ` +
        "and a person has to approve it there.",
    );
  }
}

// --- marketplace submit (lazy heavy imports) ---------------------------------
async function submitTarball({ tarballPath, description }) {
  // First of all: without the approval of a person nothing below runs.
  await assertReleaseApproval();
  const tarballBytes = await readFile(tarballPath);
  // Earliest fail-loud (cinatra#161 §4.2): never submit a tarball whose PACKED
  // manifest declares a runtime-store-uninstallable serverEntry shape. Reads
  // the manifest from the tarball BYTES — the same bytes the marketplace gets.
  await assertPackedServerEntryContract(tarballBytes);
  const { default: pacote } = await import("pacote");
  const manifest = await pacote.manifest(`file:${tarballPath}`);
  if (typeof manifest.name !== "string" || manifest.name.indexOf("/") < 0) {
    throw new Error(`Tarball package name "${manifest.name}" must be scoped (@namespace/name).`);
  }
  const idx = manifest.name.indexOf("/");
  const namespace = manifest.name.slice(0, idx);
  const extensionName = manifest.name.slice(idx + 1);
  const version = String(manifest.version ?? "");
  if (!version) throw new Error("Tarball package.json is missing a `version` field.");

  const artifactDigestSha256 = createHash("sha256").update(tarballBytes).digest("hex");
  const artifactSizeBytes = tarballBytes.byteLength;

  // The marketplace `deps` sidecar: the exact-identity cover of the REQUIRED
  // extension closure declared in the artifact's cinatra.dependencies. Built from
  // the PACKED manifest (the same bytes the marketplace reconciles) and forwarded
  // so the submit reconciles by construction. Fail-closed (throws) if a required
  // edge lacks a deterministic exact version — never inferred.
  //
  // A required edge MAY declare a strict caret range (`^X.Y.Z`) instead of an
  // exact pin; that caret is resolved to a published or waiting exact
  // version via the broker resolve ability. We only open the resolve MCP route
  // (and mint per-call OIDC tokens) when a caret is actually present — a
  // manifest whose required edges are all exact/singleton submits exactly as
  // before (no new network, no new token requirement).
  //
  // Each caret edge mints its own fresh token (see makeCaretRangeResolver).
  let deps;
  if (requiresRangeResolution(manifest)) {
    const resolveBaseUrl = (process.env.MARKETPLACE_BASE_URL || MARKETPLACE_BASE_URL).replace(/\/+$/, "");
    deps = await withMcpCallTool(
      { baseUrl: resolveBaseUrl, headers: {}, clientName: "cinatra-release-dep-resolve" },
      (callTool) =>
        buildRequiredDepsSidecar(manifest, {
          resolveRange: makeCaretRangeResolver({ callToolImpl: callTool }),
        }),
    );
  } else {
    deps = await buildRequiredDepsSidecar(manifest);
  }
  if (deps.length > 0) {
    process.stderr.write(`ℹ submit deps sidecar (required extension closure): ${deps.join(", ")}\n`);
  }

  const token = process.env.CINATRA_MARKETPLACE_VENDOR_TOKEN;
  if (!token) throw new Error("CINATRA_MARKETPLACE_VENDOR_TOKEN is not set (the submit-scope vendor token).");
  // GitHub-signed source-identity OIDC token, minted by the reusable release
  // workflow scoped to the marketplace audience. Optional: a missing token does
  // not stop the submission. A person approves the version either way.
  const sourceIdentityToken = process.env.CINATRA_SOURCE_IDENTITY_TOKEN;
  const baseUrl = (process.env.MARKETPLACE_BASE_URL || MARKETPLACE_BASE_URL).replace(/\/+$/, "");

  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl + MCP_ROUTE), {
    requestInit: { headers: vendorAuthHeader(token) },
  });
  const client = new Client({ name: "cinatra-release-submit", version: "1.0.0" });
  try {
    await client.connect(transport);
    process.stderr.write(`Submitting ${manifest.name}@${version} (${artifactSizeBytes} bytes) to the Cinatra Marketplace…\n`);
    // Observability only — NEVER print the token value.
    process.stderr.write(
      sourceIdentityToken
        ? "ℹ source-identity OIDC token present — sent with the submission.\n"
        : "ℹ no source-identity OIDC token (CINATRA_SOURCE_IDENTITY_TOKEN unset) — submitting without it.\n",
    );
    const result = await client.callTool(
      {
        name: "cinatra-extension-submit-for-review",
        arguments: buildSubmitArguments({
          namespace,
          extensionName,
          version,
          artifactDigestSha256,
          artifactSizeBytes,
          tarballBase64: tarballBytes.toString("base64"),
          description,
          sourceIdentityToken,
          deps,
        }),
      },
      // resultSchema: keep the SDK default (pass undefined, not null).
      undefined,
      { timeout: SUBMIT_TIMEOUT_MS },
    );
    if (result?.isError) {
      const txt = Array.isArray(result.content) ? result.content.find((c) => c.type === "text")?.text : null;
      throw new Error(`extension-submit-for-review error: ${txt ?? "unknown"}`);
    }
    const out = result?.structuredContent ?? {};
    const submissionId = out.submission_id ?? "?";
    const status = String(out.status ?? "?");
    // promotion_state is present only when the promotion saga already ran.
    const promotionState = out.promotion_state != null ? String(out.promotion_state) : null;
    process.stdout.write(`submission_id: ${submissionId}\nstatus: ${status}\npromotion_state: ${promotionState ?? "n/a"}\n`);
    assertSubmissionOutcome({ submissionId, status, promotionState });
  } finally {
    await client.close().catch(() => {});
  }
}

async function main() {
  const args = process.argv.slice(2);
  const tarballPath = args.find((a) => !a.startsWith("--"));
  if (!tarballPath) {
    throw new Error("Usage: node release-submit.mjs <tarball.tgz> [--description \"<text>\"] [--skip-dependency-check]");
  }
  const dIdx = args.indexOf("--description");
  const description = dIdx >= 0 ? args[dIdx + 1] : undefined;
  // Still accepted from callers that pass it; there is no check left to skip.
  if (args.includes("--skip-dependency-check")) {
    process.stderr.write("ℹ --skip-dependency-check has no effect: the marketplace checks the needed extensions.\n");
  }
  await submitTarball({
    tarballPath: resolvePath(process.cwd(), tarballPath),
    description,
  });
}

const invokedDirectly =
  process.argv[1] && resolvePath(process.argv[1]) === resolvePath(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
