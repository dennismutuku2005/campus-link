import {
  createHmac,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual
} from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const cookieName = "campuslink_session";
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const demoAccounts = [
  { email: "admin1@campuslink.local", password: "AdminDemo01!", name: "Demo Administrator 1", role: "admin", campus: "All campuses" },
  { email: "admin2@campuslink.local", password: "AdminDemo02!", name: "Demo Administrator 2", role: "admin", campus: "All campuses" },
  { email: "admin3@campuslink.local", password: "AdminDemo03!", name: "Demo Administrator 3", role: "admin", campus: "All campuses" },
  { email: "registrar1@campuslink.local", password: "RegistrarDemo01!", name: "Demo Registrar 1", role: "registrar", campus: "Campus A" },
  { email: "registrar2@campuslink.local", password: "RegistrarDemo02!", name: "Demo Registrar 2", role: "registrar", campus: "Campus B" },
  { email: "registrar3@campuslink.local", password: "RegistrarDemo03!", name: "Demo Registrar 3", role: "registrar", campus: "Campus C" },
  { email: "exams1@campuslink.local", password: "ExamsDemo01!", name: "Demo Examinations Officer 1", role: "exams", campus: "All campuses" },
  { email: "exams2@campuslink.local", password: "ExamsDemo02!", name: "Demo Examinations Officer 2", role: "exams", campus: "All campuses" },
  { email: "exams3@campuslink.local", password: "ExamsDemo03!", name: "Demo Examinations Officer 3", role: "exams", campus: "All campuses" }
];

export function canWrite(user, resource) {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (user.role === "registrar") return resource !== "results";
  if (user.role === "exams") return resource === "results";
  return false;
}

function publicUser(account) {
  return {
    email: account.email,
    name: account.name,
    role: account.role,
    campus: account.campus
  };
}

export async function createAuthenticator(environment) {
  const secret = environment.SESSION_SECRET || "";
  if (secret.length < 32) {
    throw new Error("SESSION_SECRET must contain at least 32 characters.");
  }

  const configuredAccounts = [
    {
      email: environment.SIS_ADMIN_EMAIL,
      password: environment.SIS_ADMIN_PASSWORD,
      name: environment.SIS_ADMIN_NAME || "System Administrator",
      role: "admin",
      campus: "All campuses"
    },
    {
      email: environment.SIS_REGISTRAR_EMAIL,
      password: environment.SIS_REGISTRAR_PASSWORD,
      name: environment.SIS_REGISTRAR_NAME || "Campus Registrar",
      role: "registrar",
      campus: environment.SIS_REGISTRAR_CAMPUS || "Campus A"
    },
    {
      email: environment.SIS_EXAMS_EMAIL,
      password: environment.SIS_EXAMS_PASSWORD,
      name: environment.SIS_EXAMS_NAME || "Examinations Officer",
      role: "exams",
      campus: environment.SIS_EXAMS_CAMPUS || "All campuses"
    }
  ].filter((account) => account.email && account.password);
  const accountsToProvision = environment.SEED_DEMO_USERS === "true"
    ? [...configuredAccounts, ...demoAccounts]
    : configuredAccounts;

  if (!accountsToProvision.some((account) => account.role === "admin")) {
    throw new Error("Configure an administrator account or enable SEED_DEMO_USERS.");
  }
  if (accountsToProvision.some((account) => account.password.length < 12)) {
    throw new Error("Configured account passwords must contain at least 12 characters.");
  }
  const normalizedEmails = accountsToProvision.map((account) => account.email.trim().toLowerCase());
  if (new Set(normalizedEmails).size !== normalizedEmails.length) {
    throw new Error("Configured and demo account email addresses must be unique.");
  }

  const accounts = await Promise.all(accountsToProvision.map(async (account) => {
    const salt = randomBytes(16);
    const passwordHash = await scrypt(account.password, salt, 64);
    return {
      email: account.email.trim().toLowerCase(),
      name: account.name,
      role: account.role,
      campus: account.campus,
      salt,
      passwordHash
    };
  }));
  const accountsByEmail = new Map(accounts.map((account) => [account.email, account]));
  const activeSessions = new Map();
  const dummySalt = randomBytes(16);
  const dummyHash = await scrypt(randomBytes(32).toString("hex"), dummySalt, 64);
  const secureCookie = environment.COOKIE_SECURE === "true" ? "; Secure" : "";

  function sign(payload) {
    return createHmac("sha256", secret).update(payload).digest("base64url");
  }

  function readPayload(request) {
    const cookie = (request.headers.cookie || "").split(";")
      .map((item) => item.trim())
      .find((item) => item.startsWith(`${cookieName}=`));
    if (!cookie) return null;

    const [payload, signature, extra] = cookie.slice(cookieName.length + 1).split(".");
    if (!payload || !signature || extra) return null;
    const expected = Buffer.from(sign(payload), "base64url");
    const received = Buffer.from(signature, "base64url");
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;

    try {
      const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (!session.sub || !session.jti) return null;
      if (session.exp <= Date.now()) {
        activeSessions.delete(session.jti);
        return null;
      }
      if (activeSessions.get(session.jti) !== session.sub) return null;
      const account = accountsByEmail.get(session.sub);
      return account ? { account, session } : null;
    } catch {
      return null;
    }
  }

  async function authenticateCredentials(email, password) {
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    const account = accountsByEmail.get(normalizedEmail);
    if (typeof password === "string" && password.length > 256) return null;
    const salt = account ? account.salt : dummySalt;
    const expected = account ? account.passwordHash : dummyHash;
    const candidate = await scrypt(typeof password === "string" ? password : "", salt, 64);
    if (!account || !timingSafeEqual(candidate, expected)) return null;
    return publicUser(account);
  }

  function issueSessionCookie(user) {
    const account = accountsByEmail.get(user.email.toLowerCase());
    if (!account) throw new Error("Cannot issue a session for an unknown account.");
    const session = {
      sub: account.email,
      jti: randomUUID(),
      exp: Date.now() + sessionLifetimeMs
    };
    const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
    activeSessions.set(session.jti, session.sub);
    const value = `${payload}.${sign(payload)}`;
    return `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionLifetimeMs / 1000}${secureCookie}`;
  }

  function getUser(request) {
    const result = readPayload(request);
    return result ? publicUser(result.account) : null;
  }

  function revokeSession(request) {
    const result = readPayload(request);
    if (result) activeSessions.delete(result.session.jti);
  }

  function clearSessionCookie() {
    return `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie}`;
  }

  return { authenticateCredentials, issueSessionCookie, getUser, revokeSession, clearSessionCookie };
}
