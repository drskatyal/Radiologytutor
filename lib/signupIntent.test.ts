import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SIGNUP_INTENT_COOKIE,
  SIGNUP_INTENT_HEADER,
  intentFromCookieHeader,
  parseSignupIntent,
  resolveSignupIntent,
} from "./signupIntent.ts";

test("all public sign-up intents resolve to student", () => {
  assert.equal(parseSignupIntent("student"), "student");
  assert.equal(parseSignupIntent(" teacher "), "student");
  assert.equal(parseSignupIntent("teacher"), "student");
  assert.equal(parseSignupIntent(undefined), "student");
  assert.equal(parseSignupIntent(null), "student");
  assert.equal(parseSignupIntent(""), "student");
});

test("admin, owner, super_admin, and teacher are not public sign-up roles", () => {
  assert.equal(parseSignupIntent("admin"), "student");
  assert.equal(parseSignupIntent("super_admin"), "student");
  assert.equal(parseSignupIntent("owner"), "student");
  assert.equal(parseSignupIntent("teacher"), "student");
});

test("cookie, header, and body resolution always yields student for public sign-up", () => {
  const cookie = `theme=dark; ${SIGNUP_INTENT_COOKIE}=student; other=1`;
  assert.equal(intentFromCookieHeader(cookie), "student");
  assert.equal(intentFromCookieHeader(`${SIGNUP_INTENT_COOKIE}=admin`), "student");
  assert.equal(intentFromCookieHeader(null), "student");

  assert.equal(
    resolveSignupIntent({
      cookieHeader: `${SIGNUP_INTENT_COOKIE}=student`,
      headerIntent: "teacher",
    }),
    "student"
  );
  assert.equal(
    resolveSignupIntent({
      cookieHeader: `${SIGNUP_INTENT_COOKIE}=teacher`,
      headerIntent: "student",
    }),
    "student"
  );
  assert.equal(
    resolveSignupIntent({
      cookieHeader: `${SIGNUP_INTENT_COOKIE}=student`,
      bodyIntent: "super_admin",
    }),
    "student"
  );
  assert.equal(resolveSignupIntent({ bodyIntent: "super_admin" }), "student");
  assert.equal(resolveSignupIntent({ headerIntent: "admin" }), "student");
  assert.equal(
    resolveSignupIntent({ cookieHeader: `${SIGNUP_INTENT_COOKIE}=student` }),
    "student"
  );
  assert.equal(SIGNUP_INTENT_HEADER, "x-flowrad-signup-intent");
});
