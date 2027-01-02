// The approval a release needs: GitHub's review history of the run has to show
// that a person approved it for the release-approval environment. The read is
// injected, so no request leaves the test and no retry waits.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import * as submit from "../v622/templates/release/release-submit.mjs";

const ENV = { GITHUB_REPOSITORY: "example-org/sample-agent", GITHUB_RUN_ID: "4242" };
const URL_OF_RUN = "https://api.github.com/repos/example-org/sample-agent/actions/runs/4242/approvals";

function entry({ state = "approved", type = "User", environments = ["release-approval"] } = {}) {
  return { state, comment: "", user: { login: "reviewer", type }, environments: environments.map((name) => ({ name })) };
}

const answer = (body, init) => new Response(typeof body === "string" ? body : JSON.stringify(body), init);

// Runs the check over a list of answers, one per request; the last one repeats.
async function check({ answers, env = ENV, now }) {
  const requests = [];
  const waits = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const next = answers[Math.min(requests.length, answers.length) - 1];
    if (next instanceof Error) throw next;
    return next();
  };
  let error = null;
  try {
    await submit.assertReleaseApproval({ env, fetchImpl, sleep: async (ms) => waits.push(ms), now });
  } catch (err) {
    error = err;
  }
  return { error, requests, waits };
}

const ok = (body) => () => answer(body, { status: 200 });

test("an approval by a person for release-approval lets the release through", async () => {
  const run = await check({ answers: [ok([entry()])] });
  assert.equal(run.error, null);
  assert.equal(run.requests.length, 1);
  assert.equal(run.requests[0].url, URL_OF_RUN);
  assert.deepEqual(run.waits, []);
});

const authorizationOf = (request) => request.init.headers.authorization ?? null;
const WITH_TOKEN = { ...ENV, GITHUB_TOKEN: "job-token" };

test("without GITHUB_TOKEN the review history is read without a login", async () => {
  const run = await check({ answers: [ok([entry()])], env: { ...ENV, GH_TOKEN: "another" } });
  assert.equal(run.error, null);
  assert.deepEqual(run.requests.map(authorizationOf), [null]);
});

test("with GITHUB_TOKEN the review history is read with it", async () => {
  const run = await check({ answers: [ok([entry()])], env: WITH_TOKEN });
  assert.equal(run.error, null);
  assert.deepEqual(run.requests.map(authorizationOf), ["Bearer job-token"]);
  assert.equal(run.requests[0].url, URL_OF_RUN);
});

test("a token that is no header value is not sent", async () => {
  const run = await check({ answers: [ok([entry()])], env: { ...ENV, GITHUB_TOKEN: "job token\n" } });
  assert.deepEqual(run.requests.map(authorizationOf), [null]);
});

for (const [what, status, headers] of [
  ["401", 401, {}],
  ["403", 403, { "x-ratelimit-remaining": "40" }],
  ["404", 404, {}],
]) {
  const refused = () => answer({}, { status, headers });

  test(`a token refused with ${what} is followed at once by a read without a login`, async () => {
    const run = await check({ answers: [refused, ok([entry()])], env: WITH_TOKEN });
    assert.equal(run.error, null);
    assert.deepEqual(run.requests.map(authorizationOf), ["Bearer job-token", null]);
    assert.deepEqual(run.waits, []);
  });

  test(`a token refused with ${what} never stands for an approval`, async () => {
    const run = await check({ answers: [refused, ok([])], env: WITH_TOKEN });
    assert.match(run.error?.message ?? "", /^Release not submitted: GitHub shows no approval by a person /);
  });
}

const NOW = Date.parse("2027-01-02T14:00:00Z");
const RESET = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2027-01-02T15:00:00Z") / 1000) };
const STOPPED =
  "Release not submitted: the approval of run 4242 of example-org/sample-agent could not be read from GitHub ";

for (const [what, status, headers, sentence] of [
  ["429 with no reads left", 429, RESET, "(HTTP 429, no reads left). Run the job again after 2027-01-02T15:00:00Z."],
  ["403 with no reads left", 403, RESET, "(HTTP 403, no reads left). Run the job again after 2027-01-02T15:00:00Z."],
  ["429 and a wait", 429, { "retry-after": "90" }, "(HTTP 429, a limit of reads is reached). Run the job again after 2027-01-02T14:01:30Z."],
  [
    "403 and a wait",
    403,
    { "retry-after": "90", "x-ratelimit-remaining": "40" },
    "(HTTP 403, a limit of reads is reached). Run the job again after 2027-01-02T14:01:30Z.",
  ],
  ["429 without a time", 429, {}, "(HTTP 429, a limit of reads is reached). Run the job again in an hour."],
  [
    "403, no reads left and a longer reset than the wait",
    403,
    { ...RESET, "retry-after": "90" },
    "(HTTP 403, no reads left). Run the job again after 2027-01-02T15:00:00Z.",
  ],
]) {
  for (const [road, env, authorization] of [
    ["the token read", WITH_TOKEN, "Bearer job-token"],
    ["the read without a login", ENV, null],
  ]) {
    test(`a limit answer (${what}) to ${road} stops at once and names the time`, async () => {
      const run = await check({ answers: [() => answer({}, { status, headers }), ok([entry()])], env, now: () => NOW });
      assert.equal(run.error?.message, STOPPED + sentence);
      assert.deepEqual(run.requests.map(authorizationOf), [authorization]);
      assert.deepEqual(run.waits, []);
    });
  }
}

test("a refused token and then no reads left without a login: two requests, no wait, the second answer's time", async () => {
  const refused = () => answer({}, { status: 403, headers: { "x-ratelimit-remaining": "40", "x-ratelimit-reset": "1" } });
  const run = await check({ answers: [refused, () => answer({}, { status: 403, headers: RESET })], env: WITH_TOKEN });
  assert.equal(run.error?.message, STOPPED + "(HTTP 403, no reads left). Run the job again after 2027-01-02T15:00:00Z.");
  assert.deepEqual(run.requests.map(authorizationOf), ["Bearer job-token", null]);
  assert.deepEqual(run.waits, []);
});

test("a server error keeps the token for the next try", async () => {
  const run = await check({ answers: [() => answer("oops", { status: 502 }), ok([entry()])], env: WITH_TOKEN });
  assert.equal(run.error, null);
  assert.deepEqual(run.requests.map(authorizationOf), ["Bearer job-token", "Bearer job-token"]);
  assert.deepEqual(run.waits, [2000]);
});

test("the environment name counts in any case", async () => {
  const run = await check({ answers: [ok([entry({ environments: ["Release-Approval"] })])] });
  assert.equal(run.error, null);
});

for (const status of [403, 429]) {
  for (const [what, reset, sentence] of [
    ["the reset time", "1798902000", "Run the job again after 2027-01-02T15:00:00Z."],
    ["no reset time", null, "Run the job again in an hour."],
    ["a reset time that is no date", "soon", "Run the job again in an hour."],
  ]) {
    test(`with no reads left (${status}) and ${what}, it stops at once and says when to run the job again`, async () => {
      const headers = { "x-ratelimit-remaining": "0", ...(reset ? { "x-ratelimit-reset": reset } : {}) };
      const run = await check({ answers: [() => answer({}, { status, headers })] });
      assert.equal(
        run.error?.message,
        "Release not submitted: the approval of run 4242 of example-org/sample-agent could not be read from GitHub " +
          `(HTTP ${status}, no reads left). ${sentence}`,
      );
      assert.equal(run.requests.length, 1);
      assert.deepEqual(run.waits, []);
    });
  }
}

test("one approval among other entries is enough", async () => {
  const run = await check({
    answers: [ok([entry({ state: "rejected" }), entry({ environments: ["other"] }), entry({ environments: ["other", "release-approval"] })])],
  });
  assert.equal(run.error, null);
});

const NOT_AN_APPROVAL = [
  ["no entry at all", []],
  ["a rejected review", [entry({ state: "rejected" })]],
  ["a pending review", [entry({ state: "pending" })]],
  ["an approval for another environment", [entry({ environments: ["production"] })]],
  ["an approval without an environment", [entry({ environments: [] })]],
  ["an approval by a bot", [entry({ type: "Bot" })]],
  ["an approval by an organization", [entry({ type: "Organization" })]],
  ["an approval without a user", [{ state: "approved", environments: [{ name: "release-approval" }] }]],
  ["an approval with no environment list", [{ state: "approved", user: { type: "User" } }]],
  ["entries that are not objects", [null, "approved", 1]],
];

for (const [what, entries] of NOT_AN_APPROVAL) {
  test(`does not release on ${what}`, async () => {
    const run = await check({ answers: [ok(entries)] });
    assert.equal(
      run.error?.message,
      "Release not submitted: GitHub shows no approval by a person for the release-approval environment " +
        "in run 4242 of example-org/sample-agent. The release job has to run in that environment, and a person has to approve it there.",
    );
    assert.equal(run.requests.length, 1);
  });
}

const NOT_A_RUN = [
  ["no repository", { GITHUB_RUN_ID: "4242" }],
  ["no run id", { GITHUB_REPOSITORY: "example-org/sample-agent" }],
  ["an empty run id", { ...ENV, GITHUB_RUN_ID: "" }],
  ["a run id that is no number", { ...ENV, GITHUB_RUN_ID: "4242/../1" }],
  ["a run id of zero", { ...ENV, GITHUB_RUN_ID: "0" }],
  ["a repository without an owner", { ...ENV, GITHUB_REPOSITORY: "sample-agent" }],
  ["a repository with a further path", { ...ENV, GITHUB_REPOSITORY: "example-org/sample-agent/actions" }],
  ["a repository that climbs out of the path", { ...ENV, GITHUB_REPOSITORY: "example-org/.." }],
  ["a repository with a query", { ...ENV, GITHUB_REPOSITORY: "example-org/sample-agent?x" }],
];

for (const [what, env] of NOT_A_RUN) {
  test(`does not release and asks nothing with ${what}`, async () => {
    const run = await check({ answers: [ok([entry()])], env });
    assert.match(run.error?.message ?? "", /^Release not submitted: GITHUB_REPOSITORY and GITHUB_RUN_ID /);
    assert.equal(run.requests.length, 0);
  });
}

const FAILED_READS = [
  ["the request fails", new Error("socket hang up"), "the request failed: socket hang up"],
  ["GitHub answers with a server error", () => answer("oops", { status: 502 }), "HTTP 502"],
  ["the run is not readable", () => answer({ message: "Not Found" }, { status: 404 }), "HTTP 404"],
  ["the access is refused", () => answer({}, { status: 403, headers: { "x-ratelimit-remaining": "12" } }), "HTTP 403"],
  ["the answer is no JSON", () => answer("<html>", { status: 200 }), "the answer is not JSON"],
  ["the answer is no list", ok({ state: "approved" }), "the answer is not a list"],
  ["the answer has another success status", () => answer([entry()], { status: 203 }), "HTTP 203"],
];

for (const [what, reply, reason] of FAILED_READS) {
  test(`does not release when ${what}, after three tries`, async () => {
    const run = await check({ answers: [reply] });
    assert.equal(
      run.error?.message,
      `Release not submitted: the approval of run 4242 of example-org/sample-agent could not be read from GitHub (${reason}).`,
    );
    assert.equal(run.requests.length, 3);
    assert.deepEqual(run.waits, [2000, 5000]);
  });
}

test("a read that fails once and then answers lets an approved release through", async () => {
  const run = await check({ answers: [new Error("reset"), ok([entry()])] });
  assert.equal(run.error, null);
  assert.equal(run.requests.length, 2);
  assert.deepEqual(run.waits, [2000]);
});

test("the release workflow hands the job's own token to the submit step and asks for no further right", () => {
  const yml = readFileSync(new URL("../../.github/workflows/reusable-extension-release.yml", import.meta.url), "utf8");
  const step = yml.split(/\n      - name: /).find((block) => block.startsWith("Submit through the marketplace proxy"));
  assert.match(step, /\n          GITHUB_TOKEN: \$\{\{ github\.token \}\}\n/);
  assert.doesNotMatch(yml, /\n\s+actions:\s*(read|write)\b/);
});
