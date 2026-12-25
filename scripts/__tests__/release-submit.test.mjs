import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const SCRIPT_URL = new URL("../v622/templates/release/release-submit.mjs", import.meta.url).href;

const PENDING_SENTENCE =
  "Submission sub-1: the version was submitted and waits for the approval of a person on the marketplace; " +
  "it is not listed or installable until then.";

// Runs the outcome assertion in a child process, so the exit code and both
// output streams are the ones a release step sees.
function runOutcome(outcome, env = {}) {
  const code =
    `import { assertSubmissionOutcome } from ${JSON.stringify(SCRIPT_URL)};` +
    `assertSubmissionOutcome(${JSON.stringify(outcome)});`;
  const base = { ...process.env };
  delete base.GITHUB_ACTIONS;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { ...base, ...env },
  });
}

const PENDING = { submissionId: "sub-1", status: "pending", promotionState: null };

test("pending is the normal end: exit 0, one information sentence, no warning", () => {
  const run = runOutcome(PENDING);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, `ℹ ${PENDING_SENTENCE}\n`);
  assert.equal(run.stdout, "");
});

test("pending in a GitHub Actions run also emits a notice line", () => {
  const run = runOutcome(PENDING, { GITHUB_ACTIONS: "true" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, `ℹ ${PENDING_SENTENCE}\n`);
  assert.equal(run.stdout, `::notice::${PENDING_SENTENCE}\n`);
});

test("a failed promotion still fails", () => {
  const run = runOutcome({ submissionId: "sub-1", status: "approved", promotionState: "failed" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /promotion_state=failed/);
});

test("listed stays silent", () => {
  const run = runOutcome({ submissionId: "sub-1", status: "promoted", promotionState: "complete" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "");
});

test("an unconfirmed outcome stays a warning", () => {
  const run = runOutcome(
    { submissionId: "sub-1", status: "approved", promotionState: "in_flight" },
    { GITHUB_ACTIONS: "true" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /⚠ Submission sub-1 accepted but NOT confirmed-listed/);
  assert.equal(run.stdout, "");
});
