import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExamAttempt } from "./exam/types";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "learning-exam-history-"));
process.env.MONGODB_URI = "";

test("listExamAttemptsForUser hides active scores, exposes closed scores, and isolates org/user", async () => {
  const store = await import("./cases");
  const activeAttempt: ExamAttempt = {
    id: "att-active",
    orgId: "org-a",
    userId: "user-1",
    caseId: "case-1",
    keyId: "key-1",
    rubricVersion: "v1",
    status: "active",
    round: 2,
    createdAt: "2026-11-10T10:00:00.000Z",
    // Even if a score field somehow existed on a dirty record, summary must hide it while active.
    finalScore: { rubricVersion: "v1", score: 88, evidence: [] },
    answers: [
      {
        answer: { kind: "report", text: "Subtle opacity" },
        score: { rubricVersion: "v1", score: 88, evidence: [] },
        round: 2,
        at: "2026-11-12T10:00:00.000Z",
      },
    ],
  };
  const closedAttempt: ExamAttempt = {
    id: "att-closed",
    orgId: "org-a",
    userId: "user-1",
    caseId: "case-2",
    keyId: "key-2",
    rubricVersion: "v1",
    status: "closed",
    round: 1,
    createdAt: "2026-11-15T10:00:00.000Z",
    closedAt: "2026-11-15T10:05:00.000Z",
    finalScore: { rubricVersion: "v1", score: 92, evidence: [{ item: 1, correct: true }] },
    answers: [],
  };
  const foreignUserAttempt: ExamAttempt = {
    ...closedAttempt,
    id: "att-other-user",
    userId: "user-2",
  };
  const foreignOrgAttempt: ExamAttempt = {
    ...closedAttempt,
    id: "att-other-org",
    orgId: "org-b",
  };

  await Promise.all([
    store.writeExamAttempt(activeAttempt),
    store.writeExamAttempt(closedAttempt),
    store.writeExamAttempt(foreignUserAttempt),
    store.writeExamAttempt(foreignOrgAttempt),
  ]);

  const list = await store.listExamAttemptsForUser("org-a", "user-1");
  assert.equal(list.length, 2);
  // Sorted newest first: closedAttempt (Nov 15) before activeAttempt (Nov 12 answer).
  assert.equal(list[0].attemptId, "att-closed");
  assert.equal(list[0].status, "closed");
  assert.equal(list[0].scorePercent, 92);

  assert.equal(list[1].attemptId, "att-active");
  assert.equal(list[1].status, "active");
  assert.equal(list[1].round, 2);
  assert.equal(list[1].answerCount, 1);
  assert.equal(list[1].scorePercent, undefined);
  assert.ok(!("scorePercent" in list[1]));

  const emptyOrg = await store.listExamAttemptsForUser("", "user-1");
  assert.deepEqual(emptyOrg, []);
});
