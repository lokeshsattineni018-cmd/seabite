import crypto from "crypto";

/**
 * Ensures the active session has a CSRF token before persisting or responding.
 */
export const ensureCsrfToken = (session) => {
  if (session && !session.csrfToken) {
    session.csrfToken = crypto.randomBytes(32).toString("hex");
  }
  return session?.csrfToken;
};

export const csrfProtection = (req, res, next) => {
  // 1. Safe methods: generate and sync token if session exists
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    ensureCsrfToken(req.session);
    return next();
  }

  // 2. State-changing methods: enforce check for authenticated sessions
  // (Supports both userId-based sessions and legacy OAuth sessions with user.id)
  const isAuthenticatedSession = Boolean(
    req.session && (req.session.userId || req.session.user?.id)
  );

  if (isAuthenticatedSession) {
    const clientToken = req.headers["x-csrf-token"] || req.body?._csrf || req.query?._csrf;

    if (!clientToken || !req.session.csrfToken || clientToken !== req.session.csrfToken) {
      console.warn(`🚨 [CSRF ALERT] Mismatch or missing token. IP: ${req.ip} | Path: ${req.path}`);
      return res.status(403).json({
        success: false,
        message: "Invalid or missing CSRF token. Please refresh the page.",
      });
    }
  }

  next();
};
