import assert from "node:assert/strict";
import test from "node:test";
import { canWrite, createAuthenticator } from "../src/auth.mjs";

const configuration = {
  SESSION_SECRET: "auth-test-session-secret-with-more-than-thirty-two-characters",
  SIS_ADMIN_EMAIL: "admin@example.test",
  SIS_ADMIN_PASSWORD: "admin-test-password"
};

test("configured email sign-in is case-insensitive and rejects incorrect passwords", async () => {
  const auth = await createAuthenticator(configuration);

  assert.deepEqual(
    await auth.authenticateCredentials("ADMIN@example.test", "admin-test-password"),
    {
      email: "admin@example.test",
      name: "System Administrator",
      role: "admin",
      campus: "All campuses"
    }
  );
  assert.equal(await auth.authenticateCredentials("admin@example.test", "wrong-password"), null);
});

test("sessions use HttpOnly cookies and become invalid after logout", async () => {
  const auth = await createAuthenticator(configuration);
  const user = await auth.authenticateCredentials("admin@example.test", "admin-test-password");
  const cookie = auth.issueSessionCookie(user);
  const request = { headers: { cookie: cookie.split(";")[0] } };

  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.equal(auth.getUser(request).email, user.email);
  auth.revokeSession(request);
  assert.equal(auth.getUser(request), null);
});

test("authentication rejects short signing keys and weak configured passwords", async () => {
  await assert.rejects(
    createAuthenticator({ ...configuration, SESSION_SECRET: "short" }),
    /SESSION_SECRET must contain at least 32 characters/
  );
  await assert.rejects(
    createAuthenticator({ ...configuration, SIS_ADMIN_PASSWORD: "short" }),
    /passwords must contain at least 12 characters/
  );
});

test("write permissions match each staff role across all academic resources", () => {
  const resources = ["students", "courses", "lecturers", "results"];
  const administrator = { role: "admin" };
  const registrar = { role: "registrar" };
  const examinationsOfficer = { role: "exams" };

  assert.deepEqual(resources.map((resource) => canWrite(administrator, resource)), [true, true, true, true]);
  assert.deepEqual(resources.map((resource) => canWrite(registrar, resource)), [true, true, true, false]);
  assert.deepEqual(resources.map((resource) => canWrite(examinationsOfficer, resource)), [false, false, false, true]);
  assert.equal(canWrite(null, "students"), false);
});
