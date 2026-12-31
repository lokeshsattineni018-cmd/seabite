import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import session from "express-session";
import axios from "axios";
import { OAuth2Client } from "google-auth-library";

// Ensure optional external service env vars do not trigger network calls during import
process.env.RESEND_API_KEY = "";
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "test-google-client-id.apps.googleusercontent.com";

const { ensureCsrfToken, csrfProtection } = await import("../middleware/csrfMiddleware.js");
const { default: authRoutes } = await import("../routes/authRoutes.js");
const { default: User } = await import("../models/User.js");
const { default: Order } = await import("../models/Order.js");
const { default: ActivityLog } = await import("../models/ActivityLog.js");

const makeQuery = (result) => ({
  select() {
    return makeQuery(result);
  },
  lean() {
    return Promise.resolve(result);
  },
  then(resolve, reject) {
    return Promise.resolve(result).then(resolve, reject);
  },
});

const createMockReq = ({ method = "GET", session: sess = {}, headers = {}, body = {}, query = {} } = {}) => ({
  method,
  session: sess,
  headers,
  body,
  query,
});

const createMockRes = () => {
  const res = {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.payload = data;
      return this;
    },
  };
  return res;
};

describe("csrfMiddleware unit checks", () => {
  test("ensureCsrfToken generates a 64-char hex token once and reuses it", () => {
    const sess = {};
    const token1 = ensureCsrfToken(sess);
    assert.match(token1, /^[a-f0-9]{64}$/);
    const token2 = ensureCsrfToken(sess);
    assert.equal(token2, token1);
    assert.equal(ensureCsrfToken(null), undefined);
  });

  test("csrfProtection generates a token on safe GET requests", () => {
    const req = createMockReq({ method: "GET", session: {} });
    const res = createMockRes();
    let nextCalled = false;

    csrfProtection(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.match(req.session.csrfToken, /^[a-f0-9]{64}$/);
  });

  test("csrfProtection allows unauthenticated POST requests (login / google auth)", () => {
    const req = createMockReq({ method: "POST", session: {} });
    const res = createMockRes();
    let nextCalled = false;

    csrfProtection(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
  });

  test("csrfProtection enforces CSRF for userId-authenticated sessions", () => {
    const missingTokenReq = createMockReq({
      method: "PUT",
      session: { userId: "u1", csrfToken: "expected-token" },
    });
    const missingRes = createMockRes();
    let nextCalled = false;
    csrfProtection(missingTokenReq, missingRes, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(missingRes.statusCode, 403);

    const wrongTokenReq = createMockReq({
      method: "POST",
      session: { userId: "u1", csrfToken: "expected-token" },
      headers: { "x-csrf-token": "wrong-token" },
    });
    const wrongRes = createMockRes();
    csrfProtection(wrongTokenReq, wrongRes, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(wrongRes.statusCode, 403);

    const validReq = createMockReq({
      method: "DELETE",
      session: { userId: "u1", csrfToken: "expected-token" },
      headers: { "x-csrf-token": "expected-token" },
    });
    const validRes = createMockRes();
    csrfProtection(validReq, validRes, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
    assert.equal(validRes.statusCode, 200);
  });

  test("csrfProtection enforces CSRF when only session.user.id is set (OAuth session shape)", () => {
    const req = createMockReq({
      method: "PUT",
      session: { user: { id: "oauth-user-1" }, csrfToken: "expected-token" },
    });
    const res = createMockRes();
    let nextCalled = false;

    csrfProtection(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });

  test("csrfProtection fails closed (403) if authenticated session lacks csrfToken", () => {
    const req = createMockReq({
      method: "PUT",
      session: { userId: "u1", user: { id: "u1" } },
      headers: { "x-csrf-token": "forged-token" },
    });
    const res = createMockRes();
    let nextCalled = false;

    csrfProtection(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });
});

describe("Auth & CSRF HTTP integration tests", () => {
  let server;
  let baseUrl;

  const createCookieClient = () => {
    let cookiePair = "";

    return async (path, { method = "GET", headers = {}, body } = {}) => {
      const reqHeaders = { ...headers };
      if (cookiePair) {
        reqHeaders.cookie = cookiePair;
      }
      if (body !== undefined) {
        reqHeaders["content-type"] = "application/json";
      }

      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      const setCookie = response.headers.get("set-cookie");
      if (setCookie) {
        cookiePair = setCookie.split(";")[0];
      }

      const data = await response.json().catch(() => null);
      return { status: response.status, data, cookiePair };
    };
  };

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use(
      session({
        name: "seabite.sid",
        secret: "test-session-secret-only",
        resave: false,
        saveUninitialized: false,
        cookie: {
          httpOnly: true,
          secure: false,
          sameSite: "lax",
        },
      })
    );
    app.use(csrfProtection);
    app.use("/api/v1/auth", authRoutes);

    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("Password login initializes CSRF and enforces X-CSRF-Token on protected mutations and logout", async (t) => {
    const mockUser = {
      _id: "65f000000000000000000101",
      name: "Password Test User",
      email: "password.user@example.com",
      phone: "9876543210",
      role: "user",
      isSuperAdmin: false,
      isBanned: false,
      wishlist: [],
      walletBalance: 0,
      referralCode: "REF101",
      matchPassword: async (candidate) => candidate === "CorrectPass123",
      save: async function save() {
        return this;
      },
    };

    t.mock.method(User, "findOne", ({ email }) =>
      makeQuery(email === mockUser.email ? mockUser : null)
    );
    t.mock.method(User, "findById", (id) =>
      makeQuery(String(id) === mockUser._id ? mockUser : null)
    );
    t.mock.method(User, "findByIdAndUpdate", (id, update) => {
      const updated = { ...mockUser, ...(update.$set || {}) };
      return makeQuery(String(id) === mockUser._id ? updated : null);
    });
    t.mock.method(Order, "countDocuments", async () => 2);
    t.mock.method(ActivityLog.prototype, "save", async function save() {
      return this;
    });

    const request = createCookieClient();

    // 1. Login directly in a brand-new session (no prior GET request)
    const loginRes = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: mockUser.email, password: "CorrectPass123" },
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.cookiePair.startsWith("seabite.sid="));
    assert.match(loginRes.data.csrfToken, /^[a-f0-9]{64}$/);

    // 2. Fetch /me to inspect authenticated session + CSRF token
    const meRes = await request("/api/v1/auth/me");
    assert.equal(meRes.status, 200);
    assert.equal(meRes.data.email, mockUser.email);
    assert.equal(meRes.data.csrfToken, loginRes.data.csrfToken);
    const csrfToken = meRes.data.csrfToken;

    // 3. Mutating request without CSRF token must fail with 403
    const noCsrfRes = await request("/api/v1/auth/me", {
      method: "PUT",
      body: { name: "Blocked Without CSRF", phone: "9876543210" },
    });
    assert.equal(noCsrfRes.status, 403);

    // 4. Mutating request with invalid CSRF token must fail with 403
    const badCsrfRes = await request("/api/v1/auth/me", {
      method: "PUT",
      headers: { "x-csrf-token": "invalid-csrf-token" },
      body: { name: "Blocked Wrong CSRF", phone: "9876543210" },
    });
    assert.equal(badCsrfRes.status, 403);

    // 5. Mutating request with valid CSRF token must succeed
    const validUpdateRes = await request("/api/v1/auth/me", {
      method: "PUT",
      headers: { "x-csrf-token": csrfToken },
      body: { name: "Updated Password User", phone: "9876543210" },
    });
    assert.equal(validUpdateRes.status, 200);
    assert.equal(validUpdateRes.data.name, "Updated Password User");

    // 6. Logout without CSRF fails with 403; logout with valid CSRF destroys session
    const logoutBlocked = await request("/api/v1/auth/logout", { method: "POST" });
    assert.equal(logoutBlocked.status, 403);

    const logoutOk = await request("/api/v1/auth/logout", {
      method: "POST",
      headers: { "x-csrf-token": csrfToken },
    });
    assert.equal(logoutOk.status, 200);

    const afterLogoutMe = await request("/api/v1/auth/me");
    assert.equal(afterLogoutMe.status, 200);
    assert.equal(afterLogoutMe.data.success, false);
    assert.equal(afterLogoutMe.data.user, null);
  });

  test("Google OAuth access-token login initializes session.userId + csrfToken and enforces CSRF", async (t) => {
    const mockGoogleUser = {
      _id: "65f000000000000000000202",
      name: "Google OAuth User",
      email: "google.user@example.com",
      phone: "9123456780",
      role: "user",
      isSuperAdmin: false,
      isBanned: false,
      googleId: "google-sub-202",
      avatar: "https://example.com/avatar.png",
      save: async function save() {
        return this;
      },
    };

    t.mock.method(axios, "get", async (url) => {
      assert.match(url, /^https:\/\/www\.googleapis\.com\/oauth2\/v3\/userinfo\?access_token=/);
      return {
        data: {
          email: mockGoogleUser.email,
          name: mockGoogleUser.name,
          sub: mockGoogleUser.googleId,
          email_verified: true,
          picture: mockGoogleUser.avatar,
        },
      };
    });
    t.mock.method(User, "findOne", ({ email }) =>
      makeQuery(email === mockGoogleUser.email ? mockGoogleUser : null)
    );
    t.mock.method(User, "findById", (id) =>
      makeQuery(String(id) === mockGoogleUser._id ? mockGoogleUser : null)
    );
    t.mock.method(User, "findByIdAndUpdate", (id, update) => {
      const updated = { ...mockGoogleUser, ...(update.$set || {}) };
      return makeQuery(String(id) === mockGoogleUser._id ? updated : null);
    });
    t.mock.method(Order, "countDocuments", async () => 1);
    t.mock.method(ActivityLog.prototype, "save", async function save() {
      return this;
    });

    const request = createCookieClient();

    // 1. Authenticate via Google access token in a fresh session (no prior GET)
    const googleRes = await request("/api/v1/auth/google", {
      method: "POST",
      body: { token: "mock-google-oauth-access-token" },
    });
    assert.equal(googleRes.status, 200);
    assert.ok(googleRes.cookiePair.startsWith("seabite.sid="));
    assert.equal(googleRes.data.user.email, mockGoogleUser.email);
    assert.match(googleRes.data.csrfToken, /^[a-f0-9]{64}$/);
    const csrfToken = googleRes.data.csrfToken;

    // 2. Verify /me confirms authenticated session and returns same csrfToken
    const meRes = await request("/api/v1/auth/me");
    assert.equal(meRes.status, 200);
    assert.equal(meRes.data.email, mockGoogleUser.email);
    assert.equal(meRes.data.csrfToken, csrfToken);

    // 3. Protected mutation without CSRF must be blocked (403)
    const noCsrfRes = await request("/api/v1/auth/me", {
      method: "PUT",
      body: { name: "Blocked Google Update", phone: "9123456780" },
    });
    assert.equal(noCsrfRes.status, 403);

    // 4. Protected mutation with wrong CSRF must be blocked (403)
    const badCsrfRes = await request("/api/v1/auth/me", {
      method: "PUT",
      headers: { "x-csrf-token": "wrong-google-csrf" },
      body: { name: "Blocked Google Update", phone: "9123456780" },
    });
    assert.equal(badCsrfRes.status, 403);

    // 5. Protected mutation with valid CSRF from Google login response succeeds
    const validUpdateRes = await request("/api/v1/auth/me", {
      method: "PUT",
      headers: { "x-csrf-token": csrfToken },
      body: { name: "Updated Google User", phone: "9123456780" },
    });
    assert.equal(validUpdateRes.status, 200);
    assert.equal(validUpdateRes.data.name, "Updated Google User");

    // 6. Logout enforces CSRF and clears session
    const logoutBlocked = await request("/api/v1/auth/logout", { method: "POST" });
    assert.equal(logoutBlocked.status, 403);

    const logoutOk = await request("/api/v1/auth/logout", {
      method: "POST",
      headers: { "x-csrf-token": csrfToken },
    });
    assert.equal(logoutOk.status, 200);

    const afterLogoutMe = await request("/api/v1/auth/me");
    assert.equal(afterLogoutMe.status, 200);
    assert.equal(afterLogoutMe.data.success, false);
    assert.equal(afterLogoutMe.data.user, null);
  });

  test("Google OAuth ID-token login initializes csrfToken and enforces CSRF", async (t) => {
    const mockGoogleUser = {
      _id: "65f000000000000000000303",
      name: "Google ID Token User",
      email: "google.idtoken@example.com",
      phone: "9988776655",
      role: "user",
      isSuperAdmin: false,
      isBanned: false,
      googleId: "google-sub-303",
      save: async function save() {
        return this;
      },
    };

    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ idToken }) => {
      assert.equal(idToken, "header.payload.signature");
      return {
        getPayload: () => ({
          email: mockGoogleUser.email,
          name: mockGoogleUser.name,
          sub: mockGoogleUser.googleId,
          email_verified: true,
        }),
      };
    });
    t.mock.method(User, "findOne", ({ email }) =>
      makeQuery(email === mockGoogleUser.email ? mockGoogleUser : null)
    );
    t.mock.method(User, "findById", (id) =>
      makeQuery(String(id) === mockGoogleUser._id ? mockGoogleUser : null)
    );
    t.mock.method(User, "findByIdAndUpdate", (id, update) => {
      const updated = { ...mockGoogleUser, ...(update.$set || {}) };
      return makeQuery(String(id) === mockGoogleUser._id ? updated : null);
    });
    t.mock.method(Order, "countDocuments", async () => 0);
    t.mock.method(ActivityLog.prototype, "save", async function save() {
      return this;
    });

    const request = createCookieClient();

    const googleRes = await request("/api/v1/auth/google", {
      method: "POST",
      body: { token: "header.payload.signature" },
    });
    assert.equal(googleRes.status, 200);
    assert.match(googleRes.data.csrfToken, /^[a-f0-9]{64}$/);
    const csrfToken = googleRes.data.csrfToken;

    const noCsrfRes = await request("/api/v1/auth/me", {
      method: "PUT",
      body: { name: "Blocked ID Token Update", phone: "9988776655" },
    });
    assert.equal(noCsrfRes.status, 403);

    const validRes = await request("/api/v1/auth/me", {
      method: "PUT",
      headers: { "x-csrf-token": csrfToken },
      body: { name: "Updated ID Token User", phone: "9988776655" },
    });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.data.name, "Updated ID Token User");

    const logoutOk = await request("/api/v1/auth/logout", {
      method: "POST",
      headers: { "x-csrf-token": csrfToken },
    });
    assert.equal(logoutOk.status, 200);
  });
});
