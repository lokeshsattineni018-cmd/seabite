// controllers/authController.js
import User from "../models/User.js";
import Order from "../models/Order.js";
import { sendAuthEmail } from "../utils/emailService.js";
import { OAuth2Client } from "google-auth-library";
import axios from "axios";
import { logActivity } from "../utils/activityLogger.js";
import logger from "../utils/logger.js";
import geoip from "geoip-lite";
import { ensureCsrfToken } from "../middleware/csrfMiddleware.js";


const rawServerClientId = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_ID = (rawServerClientId && !rawServerClientId.includes("your_google_client_id"))
  ? rawServerClientId
  : "781532512036-kaouiapk5q6akjofr45t7ff7d7t6jm9k.apps.googleusercontent.com";

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

export const googleLogin = async (req, res) => {
  console.log("🔐 Google Login: Request received");
  console.log("📦 Request Body Keys:", Object.keys(req.body || {}));
  console.log("📦 Full Body (Truncated):", JSON.stringify(req.body).substring(0, 100));
  
  const { token } = req.body;
  console.log("📱 User-Agent:", req.headers["user-agent"]);
  console.log("🌐 Origin:", req.headers.origin);
  console.log("🍪 Has Cookie Header:", !!req.headers.cookie);

  if (!token) {
    console.log("❌ No token provided in Body");
    return res.status(400).json({ message: "No token provided" });
  }

  try {
    let userData;
    const segments = token.split(".");

    // Verify Google Token (ID Token vs Access Token)
    if (segments.length === 3) {
      console.log("🔑 Verifying ID token...");
      const ticket = await googleClient.verifyIdToken({
        idToken: token,
        audience: GOOGLE_CLIENT_ID,
      });
      userData = ticket.getPayload();
    } else {
      console.log("🔑 Verifying access token...");
      const googleRes = await axios.get(
        `https://www.googleapis.com/oauth2/v3/userinfo?access_token=${token}`
      );
      userData = googleRes.data;
    }

    if (!userData || !userData.email) {
      console.log("❌ Failed to retrieve Google data");
      return res
        .status(400)
        .json({ message: "Failed to retrieve Google data" });
    }

    console.log("✅ Google data retrieved for:", userData.email);

    const email = userData.email.toLowerCase();
    const name = userData.name || userData.given_name;
    const googleId = userData.sub || userData.id;

    let user = await User.findOne({ email });

    // 🔐 ENTERPRISE IAM: Brute-Force Check
    if (user && user.lockUntil && user.lockUntil > Date.now()) {
      console.log("❌ Login blocked: Account locked until", user.lockUntil);
      logger.security("Blocked login attempt: Account locked", { traceId: req.traceId, email: user.email });
      return res.status(403).json({ message: "Too many failed attempts. Account is temporarily locked." });
    }

    if (user) {
      console.log("🔍 Existing user found:", user.email, "Role:", user.role);
      if (!user.googleId) {
         console.log("🔗 Linking Google ID to existing account (Auto-merge).");
         user.googleId = googleId;
         await user.save();
      }
    } else {
      console.log("🆕 Creating new user via Google:", email);
      user = new User({ name, email, googleId, role: "user" });
      await user.save();
    }

    // 🚫 BAN CHECK
    if (user.isBanned) {
      console.log("❌ Login blocked: User is banned.");
      logger.security("Banned user attempted login", { traceId: req.traceId, email: user.email });
      return res.status(403).json({ message: "Your account is restricted, please contact customer care" });
    }

    // ✅ Reset login attempts on success
    if (user.loginAttempts > 0) {
      user.loginAttempts = 0;
      user.lockUntil = undefined;
      await user.save();
    }

    if (!req.session) {
      console.log("❌ Server Session Error: req.session is undefined");
      return res.status(500).json({ message: "Server Session Error" });
    }

    req.session.userId = user._id;
    req.session.role = user.role;
    req.session.user = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: user.role,
      isSuperAdmin: !!user.isSuperAdmin,
    };
    ensureCsrfToken(req.session);

    console.log("💾 Saving session for user:", user.email);
    req.session.save(async (err) => {
      if (err) {
        console.log("❌ Session save failed:", err.message);
        logger.error("Session save failed", { traceId: req.traceId, error: err.message });
        return res.status(500).json({ message: "Session save failed" });
      }

      console.log("✅ Session saved successfully. Finalizing response.");
      logger.info("User Authenticated", { traceId: req.traceId, userId: user._id, email: user.email });

      // Send welcome email (non-blocking)
      sendAuthEmail(user.email, user.name, user.createdAt > (Date.now() - 5000)).catch((err) => {
        logger.warn("Welcome Email Failed", { traceId: req.traceId, error: err.message });
      });

      // 🛡️ [ACCESS SENTINEL] Geofence Anomaly Detection
      const callerIp = req.headers["x-forwarded-for"] || req.socket.remoteAddress;
      const geo = geoip.lookup(callerIp);
      if (geo && geo.country !== "IN") {
        console.log("⚠️ Geo-Anomaly detected:", geo.country, "for user:", user.email);
        logActivity("SECURITY", `Geo-Anomaly Login: ${user.email} from ${geo.country} (${callerIp})`, req);
        
        // 🔒 CRITICAL: Lock Admin accounts immediately on Geo-Anomaly
        if (user.role === "admin") {
          console.log("🔒 Locking Admin account due to Geo-Anomaly.");
          user.lockUntil = Date.now() + 15 * 60 * 1000; // 15 Minute Lock
          await user.save();
          logger.security("Admin Account Locked: Geo-Anomaly Detected", { traceId: req.traceId, email: user.email, country: geo.country });
          return res.status(403).json({ message: "Security Protocol: Account locked due to suspicious login location." });
        }
      } else {
        logActivity("LOGIN", `User Logged In: ${user.name} (${user.email})`, req);
      }

      res.status(200).json({
        user: req.session.user,
        csrfToken: req.session.csrfToken
      });
    });
  } catch (error) {
    logger.error("Auth Failure", { traceId: req.traceId, error: error.message });
    res.status(401).json({ message: "Google verification failed." });
  }
};



// ✅ Use req.user from protect, do not re-query Mongo unless needed
export const getLoggedUser = async (req, res) => {
  if (!req.user) return res.status(401).json({ message: "Not authenticated" });

  try {
    // Full DB fetch to get createdAt, picture, phone, addresses
    const dbUser = await User.findById(req.user.id || req.user._id)
      .select("name email role phone picture avatar addresses wishlist createdAt googleId walletBalance walletTransactions")
      .lean();

    if (!dbUser) return res.status(404).json({ message: "User not found" });

    const totalOrders = await Order.countDocuments({ user: dbUser._id });

    res.json({
      id: dbUser._id,
      name: dbUser.name,
      email: dbUser.email,
      role: dbUser.role,
      phone: dbUser.phone || "",
      picture: dbUser.picture || dbUser.avatar || "",
      addresses: dbUser.addresses || [],
      wishlist: dbUser.wishlist || [],
      createdAt: dbUser.createdAt,
      isGoogleUser: !!dbUser.googleId,
      totalOrders: totalOrders,
      walletBalance: dbUser.walletBalance || 0,
      walletTransactions: dbUser.walletTransactions || [],
      csrfToken: req.session?.csrfToken
    });
  } catch (err) {
    logger.error("getLoggedUser DB failure", { traceId: req.traceId, error: err.message });
    res.status(500).json({ message: "Server error" });
  }
};

export const updateUserProfile = async (req, res) => {
  console.log("✏️ updateUserProfile called");



  try {
    const userId = req.user?.id || req.user?._id || req.session?.user?.id;
    
    if (!userId) {
      return res.status(401).json({ message: "User identity not found" });
    }

    // 🔐 SECURITY: Whitelist allowed fields to prevent mass assignment / privilege escalation
    const allowedFields = ['name', 'phone', 'birthday', 'anniversary'];
    const sanitizedUpdate = {};
    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        sanitizedUpdate[field] = req.body[field];
      }
    });

    if (Object.keys(sanitizedUpdate).length === 0) {
      return res.status(400).json({ message: "No valid fields to update" });
    }

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $set: sanitizedUpdate },
      { returnDocument: "after", runValidators: true, select: "-password" }
    );

    console.log("✅ Profile updated for:", updatedUser.email);

    res.json({
      message: "Profile updated successfully",
      name: updatedUser.name,
      phone: updatedUser.phone,
      email: updatedUser.email,
    });
  } catch (error) {
    console.error("❌ Profile update failed:", error);
    res.status(500).json({ message: "Profile update failed" });
  }
};