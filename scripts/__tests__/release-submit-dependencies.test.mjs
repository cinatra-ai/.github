// A whole release run of release-submit.mjs, with stand-ins for its two runtime
// dependencies (pacote and the MCP SDK), so no install and no network is needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT = fileURLToPath(new URL("../v622/templates/release/release-submit.mjs", import.meta.url));
const SUBMIT = "cinatra-extension-submit-for-review";
const RESOLVE = "cinatra-extension-dependency-resolve";
const EXISTS = "cinatra-extension-dependency-exists";

const root = mkdtempSync(join(tmpdir(), "release-submit-"));
after(() => rmSync(root, { recursive: true, force: true }));

function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

copyFileSync(SCRIPT, join(root, "release-submit.mjs"));
put(join(root, "node_modules/pacote/package.json"), '{"type":"module","exports":"./index.js"}');
put(
  join(root, "node_modules/pacote/index.js"),
  "export default { manifest: async () => JSON.parse(process.env.FAKE_MANIFEST) };\n",
);
const sdk = join(root, "node_modules/@modelcontextprotocol/sdk");
put(join(sdk, "package.json"), '{"type":"module"}');
put(join(sdk, "client/streamableHttp.js"), "export class StreamableHTTPClientTransport {}\n");
put(
  join(sdk, "client/index.js"),
  `import { appendFileSync } from "node:fs";
export class Client {
  async connect() {}
  async close() {}
  async callTool({ name, arguments: args }) {
    appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, args }) + "\\n");
    return JSON.parse(process.env.FAKE_ANSWERS)[name];
  }
}
`,
);

// A stand-in for GitHub's review history of the release run. It answers for
// api.github.com only, so no request leaves the test.
put(
  join(root, "github-stub.mjs"),
  `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://api.github.com/")) return real(url, init);
  const authorization = init?.headers?.authorization;
  appendFileSync(process.env.FAKE_GITHUB_LOG, String(url) + (authorization ? " " + authorization : "") + "\\n");
  return new Response(process.env.FAKE_APPROVALS, { status: Number(process.env.FAKE_APPROVALS_STATUS) });
};
`,
);
const STUB = pathToFileURL(join(root, "github-stub.mjs")).href;

const APPROVED_BY_A_PERSON = [
  { state: "approved", user: { login: "reviewer", type: "User" }, environments: [{ name: "release-approval" }] },
];

function needs(name, versionConstraint) {
  return { packageName: name, edgeType: "runtime", requirement: "required", versionConstraint };
}

const exact = (name) => needs(name, { kind: "exact", version: "1.2.0" });

let runs = 0;
function release({ dependencies, answers, flags = [], env = {}, approvals = APPROVED_BY_A_PERSON, approvalsStatus = 200 }) {
  const dir = join(root, `run-${++runs}`);
  const manifest = { name: "@cinatra-ai/sample-agent", version: "1.0.0", cinatra: { dependencies } };
  put(join(dir, "package/package.json"), JSON.stringify(manifest));
  const tar = spawnSync("tar", ["-czf", "sample.tgz", "package/package.json"], { cwd: dir });
  assert.equal(tar.status, 0);
  const log = join(dir, "calls.jsonl");
  const githubLog = join(dir, "github-reads.txt");
  const base = { ...process.env };
  for (const key of Object.keys(base)) {
    if (/^(CINATRA_|ACTIONS_ID_TOKEN_|GITHUB_(ACTIONS|REPOSITORY|RUN_ID|TOKEN)$|MARKETPLACE_)/.test(key)) delete base[key];
  }
  const args = ["--import", STUB, join(root, "release-submit.mjs"), join(dir, "sample.tgz"), ...flags];
  const run = spawnSync(process.execPath, args, {
    encoding: "utf8",
    env: {
      ...base,
      CINATRA_MARKETPLACE_VENDOR_TOKEN: "Basic test",
      FAKE_MANIFEST: JSON.stringify(manifest),
      FAKE_ANSWERS: JSON.stringify(answers),
      FAKE_LOG: log,
      FAKE_GITHUB_LOG: githubLog,
      FAKE_APPROVALS: typeof approvals === "string" ? approvals : JSON.stringify(approvals),
      FAKE_APPROVALS_STATUS: String(approvalsStatus),
      GITHUB_REPOSITORY: "example-org/sample-agent",
      GITHUB_RUN_ID: "4242",
      ...env,
    },
  });
  const calls = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  const githubReads = existsSync(githubLog) ? readFileSync(githubLog, "utf8").trim().split("\n") : [];
  return { ...run, calls, githubReads };
}

const PENDING = { structuredContent: { submission_id: "sub-1", status: "pending" } };
const refusal = (text) => ({ isError: true, content: [{ type: "text", text }] });

// The answer of the existence check: nothing is published yet.
const NOTHING_PUBLISHED = {
  structuredContent: {
    results: { "@cinatra-ai/email-connector": false, "@cinatra-ai/crm-connector": false },
  },
};

test("a needed extension that waits for approval does not stop the release", () => {
  const run = release({
    dependencies: [exact("@cinatra-ai/email-connector")],
    answers: { [EXISTS]: NOTHING_PUBLISHED, [SUBMIT]: PENDING },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls.map((c) => c.name), [SUBMIT]);
  assert.deepEqual(run.calls[0].args.deps, ["@cinatra-ai/email-connector@1.2.0"]);
  assert.match(run.stderr, /waits for the approval of a person/);
});

test("needed extensions that are neither published nor submitted fail the run by name", () => {
  const sentence =
    'This extension cannot be submitted: the needed extension "@cinatra-ai/email-connector@1.2.0" is neither ' +
    'published nor submitted for approval in this version; the needed extension "@cinatra-ai/crm-connector@1.2.0" ' +
    "is neither published nor submitted for approval in this version.";
  const run = release({
    dependencies: [exact("@cinatra-ai/email-connector"), exact("@cinatra-ai/crm-connector")],
    answers: { [EXISTS]: NOTHING_PUBLISHED, [SUBMIT]: refusal(sentence) },
  });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.calls.map((c) => c.name), [SUBMIT]);
  assert.ok(run.stderr.includes(`extension-submit-for-review error: ${sentence}`), run.stderr);
});

test("--skip-dependency-check is still accepted and changes nothing", () => {
  const run = release({
    dependencies: [exact("@cinatra-ai/email-connector")],
    answers: { [SUBMIT]: PENDING },
    flags: ["--skip-dependency-check"],
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls.map((c) => c.name), [SUBMIT]);
  assert.match(run.stderr, /--skip-dependency-check has no effect/);
});

// A data: URL stands in for the runner's token endpoint; the appended audience
// parameter falls into the fragment.
const CI_TOKEN_ENDPOINT = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'data:application/json,{"value":"test-token"}#',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test",
};
const caret = needs("@cinatra-ai/email-connector", { kind: "semver-range", range: "^1.2.0" });

test("a caret range is still resolved to a published version before the submit", () => {
  const run = release({
    dependencies: [caret],
    answers: { [RESOLVE]: { structuredContent: { version: "1.4.0" } }, [SUBMIT]: PENDING },
    env: CI_TOKEN_ENDPOINT,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls.map((c) => c.name), [RESOLVE, SUBMIT]);
  assert.deepEqual(run.calls[1].args.deps, ["@cinatra-ai/email-connector@1.4.0"]);
});

test("a caret range without a published or waiting version fails by name before the submit", () => {
  const run = release({
    dependencies: [caret],
    answers: { [RESOLVE]: refusal("No published or waiting version satisfies the range.") },
    env: CI_TOKEN_ENDPOINT,
  });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.calls.map((c) => c.name), [RESOLVE]);
  assert.match(run.stderr, /@cinatra-ai\/email-connector@\^1\.2\.0/);
});

function resolved(state) {
  return release({
    dependencies: [caret],
    answers: { [RESOLVE]: { structuredContent: { version: "1.4.0", state } }, [SUBMIT]: PENDING },
    env: CI_TOKEN_ENDPOINT,
  });
}

const WAITING_SENTENCE =
  "Needed extension @cinatra-ai/email-connector@1.4.0 is waiting: a person has to approve it first.";

test("a caret range resolved to a waiting version pins it and says so", () => {
  const run = resolved("waiting");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls[1].args.deps, ["@cinatra-ai/email-connector@1.4.0"]);
  assert.ok(run.stderr.includes(`\u2139 ${WAITING_SENTENCE}\n`), run.stderr);
});

test("a caret range resolved to a published version prints no approval sentence", () => {
  const run = resolved("published");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls.map((c) => c.name), [RESOLVE, SUBMIT]);
  assert.doesNotMatch(run.stderr, /has to approve it first/);
});

test("an unknown state of a resolved version fails clearly before the submit", () => {
  const run = resolved("archived");
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.calls.map((c) => c.name), [RESOLVE]);
  assert.match(
    run.stderr,
    /unknown state "archived" for @cinatra-ai\/email-connector@1\.4\.0 \(expected "published" or "waiting"\)/,
  );
});

test("an approved release reads the review history of its own run once and submits", () => {
  const run = release({ dependencies: [], answers: { [SUBMIT]: PENDING } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.githubReads, [
    "https://api.github.com/repos/example-org/sample-agent/actions/runs/4242/approvals",
  ]);
  assert.deepEqual(run.calls.map((c) => c.name), [SUBMIT]);
});

// The caret range would be the first thing sent to the marketplace.
test("without an approval by a person nothing is sent to the marketplace", () => {
  const run = release({
    dependencies: [caret],
    answers: { [RESOLVE]: { structuredContent: { version: "1.4.0" } }, [SUBMIT]: PENDING },
    env: CI_TOKEN_ENDPOINT,
    approvals: [],
  });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.calls, []);
  assert.match(run.stderr, /^Release not submitted: GitHub shows no approval by a person/m);
});

test("outside a GitHub Actions run nothing is sent to the marketplace", () => {
  const run = release({
    dependencies: [],
    answers: { [SUBMIT]: PENDING },
    env: { GITHUB_RUN_ID: undefined },
  });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.calls, []);
  assert.deepEqual(run.githubReads, []);
  assert.match(run.stderr, /^Release not submitted: /m);
});

for (const [what, options, reads] of [
  ["an answer 502", { approvalsStatus: 502, approvals: "bad gateway" }, 3],
  ["an answer that cannot be read", { approvals: "<html>" }, 3],
  ["a Bot as approver", { approvals: [{ ...APPROVED_BY_A_PERSON[0], user: { login: "bot[bot]", type: "Bot" } }] }, 1],
  ["a rejected review", { approvals: [{ ...APPROVED_BY_A_PERSON[0], state: "rejected" }] }, 1],
  ["an approval for another environment", { approvals: [{ ...APPROVED_BY_A_PERSON[0], environments: [{ name: "production" }] }] }, 1],
]) {
  test(`${what} in the review history ends the run with nothing sent to the marketplace`, () => {
    const run = release({
      dependencies: [caret],
      answers: { [RESOLVE]: { structuredContent: { version: "1.4.0" } }, [SUBMIT]: PENDING },
      env: CI_TOKEN_ENDPOINT,
      ...options,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.deepEqual(run.calls, []);
    assert.equal(run.githubReads.length, reads);
    assert.match(run.stderr, /^Release not submitted: /m);
  });
}

test("a release run with the job's token reads the history with it and prints it nowhere", () => {
  const run = release({ dependencies: [], answers: { [SUBMIT]: PENDING }, env: { GITHUB_TOKEN: "job-token" } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.githubReads, [
    "https://api.github.com/repos/example-org/sample-agent/actions/runs/4242/approvals Bearer job-token",
  ]);
  assert.doesNotMatch(run.stdout + run.stderr, /job-token/);
});
