
const express = require("express");
const cors = require("cors");
const sharp = require("sharp");
const crypto = require("crypto");
const fs = require("fs");
const admin = require("firebase-admin");
const { Resend } = require("resend");

const app = express();

app.use(cors());
app.use(express.json({ limit: "30mb" }));

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const OTP_SECRET = process.env.OTP_SECRET;

if (!OTP_SECRET) {
  throw new Error("OTP_SECRET environment variable is missing");
}

if (!admin.apps.length) {
  const servicePath =
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
    "/etc/secrets/firebase-service-account.json";

  if (!fs.existsSync(servicePath)) {
    throw new Error("Firebase service account file not found");
  }

  const serviceAccount = JSON.parse(
    fs.readFileSync(servicePath, "utf8")
  );

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const auth = admin.auth();
const db = admin.firestore();
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;

const otpStore = new Map();
const signupStore = new Map();
const requestLimits = new Map();

const OTP_EXPIRY = 5 * 60 * 1000;
const RESEND_WAIT = 60 * 1000;
const MAX_ATTEMPTS = 5;

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizeUsername(username) {
  return String(username || "").trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validUsername(username) {
  return /^[a-zA-Z0-9_]{3,20}$/.test(username);
}

function hashOTP(email, otp, purpose = "reset") {
  return crypto
    .createHmac("sha256", OTP_SECRET)
    .update(`${purpose}:${email}:${otp}`)
    .digest("hex");
}

function safeCompare(a, b) {
  const first = Buffer.from(String(a));
  const second = Buffer.from(String(b));

  return first.length === second.length &&
    crypto.timingSafeEqual(first, second);
}

function checkLimit(key, cooldown = RESEND_WAIT) {
  const now = Date.now();
  const last = requestLimits.get(key) || 0;

  if (now - last < cooldown) return false;

  requestLimits.set(key, now);
  return true;
}

function generateOTP() {
  return crypto.randomInt(100000, 1000000).toString();
}

async function sendOTP(email, otp, subject) {
  if (!resend) {
    throw new Error("Email service is not configured");
  }

  await resend.emails.send({
    from: "AIVEX <onboarding@resend.dev>",
    to: email,
    subject,
    html: `
      <div style="font-family:Arial,sans-serif;padding:25px">
        <h2 style="color:#12b8a5">AIVEX</h2>
        <p>Your verification code is:</p>
        <h1 style="letter-spacing:8px">${otp}</h1>
        <p>This code expires in 5 minutes.</p>
        <p>If you did not request this code, ignore this email.</p>
      </div>
    `
  });
}

function getImageBuffer(value) {
  if (!value) throw new Error("Image is required");

  const base64 = String(value).replace(
    /^data:image\/[a-zA-Z0-9.+-]+;base64,/,
    ""
  );

  return Buffer.from(base64, "base64");
}

function imageData(buffer, mime = "image/png") {
  return `data:${mime};base64,${buffer.toString("base64")}`;
}

app.get("/", (req, res) => {
  res.json({
    status: "online",
    name: "AIVEX API",
    version: "2.0.0"
  });
});

/* ---------------- SIGNUP OTP ---------------- */

app.post("/api/signup/request", async (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || "");

    if (!validUsername(username)) {
      return res.status(400).json({
        error: "Username must be 3-20 characters and use letters, numbers or underscore."
      });
    }

    if (!validEmail(email)) {
      return res.status(400).json({ error: "Enter a valid email." });
    }

    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({
        error: "Password must be at least 8 characters."
      });
    }

    const usernameKey = normalizeUsername(username);
    const limitKey = `signup:${email}`;

    if (!checkLimit(limitKey)) {
      return res.status(429).json({
        error: "Please wait 60 seconds before requesting another OTP."
      });
    }

    const usernameDoc = await db
      .collection("usernames")
      .doc(usernameKey)
      .get();

    if (usernameDoc.exists) {
      return res.status(409).json({ error: "Username is already taken." });
    }

    try {
      await auth.getUserByEmail(email);
      return res.status(409).json({
        error: "An account with this email already exists."
      });
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
    }

    const otp = generateOTP();

    signupStore.set(email, {
      username,
      usernameKey,
      password,
      otpHash: hashOTP(email, otp, "signup"),
      expiresAt: Date.now() + OTP_EXPIRY,
      attempts: 0
    });

    await sendOTP(email, otp, "Your AIVEX signup verification code");

    res.json({
      success: true,
      message: "Verification code sent to your email."
    });
  } catch (error) {
    console.error("Signup request:", error.message);
    res.status(500).json({
      error: "Could not send verification code. Please try again."
    });
  }
});

app.post("/api/signup/verify", async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const otp = String(req.body.otp || "");

    const pending = signupStore.get(email);

    if (!pending) {
      return res.status(400).json({
        error: "Request a new verification code."
      });
    }

    if (Date.now() > pending.expiresAt) {
      signupStore.delete(email);
      return res.status(400).json({ error: "OTP has expired." });
    }

    pending.attempts++;

    if (pending.attempts > MAX_ATTEMPTS) {
      signupStore.delete(email);
      return res.status(429).json({
        error: "Too many incorrect attempts. Request a new OTP."
      });
    }

    const submittedHash = hashOTP(email, otp, "signup");

    if (!safeCompare(submittedHash, pending.otpHash)) {
      return res.status(400).json({ error: "Incorrect OTP." });
    }

    const userRecord = await auth.createUser({
      email,
      password: pending.password,
      displayName: pending.username
    });

    try {
      await db.runTransaction(async (transaction) => {
        const usernameRef = db
          .collection("usernames")
          .doc(pending.usernameKey);

        const existing = await transaction.get(usernameRef);

        if (existing.exists) {
          throw new Error("USERNAME_TAKEN");
        }

        transaction.set(usernameRef, {
          uid: userRecord.uid,
          username: pending.username,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        transaction.set(
          db.collection("users")
            .doc(userRecord.uid)
            .collection("profile")
            .doc("main"),
          {
            uid: userRecord.uid,
            username: pending.username,
            displayName: pending.username,
            email,
            photoURL: "",
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          }
        );
      });
    } catch (error) {
      await auth.deleteUser(userRecord.uid);
      throw error;
    }

    signupStore.delete(email);

    res.json({
      success: true,
      message: "Account created successfully.",
      uid: userRecord.uid,
      username: pending.username
    });
  } catch (error) {
    console.error("Signup verify:", error.message);

    if (error.message === "USERNAME_TAKEN") {
      return res.status(409).json({
        error: "Username is already taken. Choose another."
      });
    }

    res.status(500).json({
      error: "Account creation failed. Please try again."
    });
  }
});

/* ---------------- USERNAME LOGIN LOOKUP ---------------- */

app.post("/api/auth/username-lookup", async (req, res) => {
  try {
    const username = normalizeUsername(req.body.username);

    if (!validUsername(username)) {
      return res.status(400).json({ error: "Invalid username." });
    }

    if (!checkLimit(`lookup:${req.ip}`, 3000)) {
      return res.status(429).json({ error: "Please try again shortly." });
    }

    const doc = await db.collection("usernames").doc(username).get();

    if (!doc.exists) {
      return res.status(404).json({
        error: "Username or password is incorrect."
      });
    }

    const data = doc.data();

    const user = await auth.getUser(data.uid);

    res.json({
      success: true,
      email: user.email
    });
  } catch (error) {
    console.error("Username lookup:", error.message);
    res.status(500).json({ error: "Login lookup failed." });
  }
});

/* ---------------- PASSWORD RESET OTP ---------------- */

app.post("/api/password-reset/request", async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);

    if (!validEmail(email)) {
      return res.status(400).json({ error: "Enter a valid email." });
    }

    if (!checkLimit(`reset:${email}`)) {
      return res.status(429).json({
        error: "Please wait before requesting another OTP."
      });
    }

    try {
      await auth.getUserByEmail(email);
    } catch {
      return res.json({
        success: true,
        message: "If the account exists, a verification code will be sent."
      });
    }

    const otp = generateOTP();

    otpStore.set(email, {
      hash: hashOTP(email, otp, "reset"),
      expiresAt: Date.now() + OTP_EXPIRY,
      attempts: 0
    });

    await sendOTP(email, otp, "Your AIVEX password reset code");

    res.json({
      success: true,
      message: "If the account exists, a verification code will be sent."
    });
  } catch (error) {
    console.error("Password reset request:", error.message);
    res.status(500).json({ error: "Could not send reset code." });
  }
});

app.post("/api/password-reset/confirm", async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const otp = String(req.body.otp || "");
    const newPassword = String(req.body.newPassword || "");

    if (newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({
        error: "Password must be at least 8 characters."
      });
    }

    const record = otpStore.get(email);

    if (!record || Date.now() > record.expiresAt) {
      otpStore.delete(email);
      return res.status(400).json({
        error: "OTP is invalid or expired."
      });
    }

    record.attempts++;

    if (record.attempts > MAX_ATTEMPTS) {
      otpStore.delete(email);
      return res.status(429).json({ error: "Too many attempts." });
    }

    if (!safeCompare(hashOTP(email, otp, "reset"), record.hash)) {
      return res.status(400).json({ error: "Incorrect OTP." });
    }

    const user = await auth.getUserByEmail(email);

    await auth.updateUser(user.uid, {
      password: newPassword
    });

    otpStore.delete(email);

    res.json({
      success: true,
      message: "Password updated successfully."
    });
  } catch (error) {
    console.error("Password reset confirm:", error.message);
    res.status(500).json({ error: "Password reset failed." });
  }
});

/* ---------------- AI PHOTO EDITOR ---------------- */

app.post("/api/edit-photo", async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(503).json({ error: "AI service is not configured." });
    }

    const image = req.body.image || req.body.imageData;
    const prompt = String(req.body.prompt || "Enhance this image naturally.");

    if (!image) {
      return res.status(400).json({ error: "Image is required." });
    }

    const base64 = String(image).replace(
      /^data:image\/[a-zA-Z0-9.+-]+;base64,/,
      ""
    );

    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent?key=" +
        GEMINI_API_KEY,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              {
                inline_data: {
                  mime_type: "image/png",
                  data: base64
                }
              }
            ]
          }],
          generationConfig: {
            responseModalities: ["IMAGE", "TEXT"]
          }
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      console.error("Gemini:", result);
      return res.status(502).json({ error: "AI image editing failed." });
    }

    const parts = result.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find(
      part => part.inlineData?.data || part.inline_data?.data
    );

    const output = imagePart?.inlineData?.data ||
      imagePart?.inline_data?.data;

    if (!output) {
      return res.status(502).json({
        error: "AI did not return an edited image."
      });
    }

    res.json({
      success: true,
      image: `data:image/png;base64,${output}`,
      imageData: `data:image/png;base64,${output}`
    });
  } catch (error) {
    console.error("AI edit:", error.message);
    res.status(500).json({ error: "Image editing failed." });
  }
});

app.post("/api/resize-photo", async (req, res) => {
  try {
    const input = getImageBuffer(
      req.body.image || req.body.imageData
    );

    const width = Math.min(
      4096,
      Math.max(64, Number(req.body.width) || 1920)
    );

    const output = await sharp(input)
      .resize({ width, withoutEnlargement: true })
      .png()
      .toBuffer();

    res.json({
      success: true,
      image: imageData(output),
      imageData: imageData(output)
    });
  } catch (error) {
    console.error("Resize:", error.message);
    res.status(400).json({ error: "Could not resize image." });
  }
});

app.post("/api/rotate-photo", async (req, res) => {
  try {
    const input = getImageBuffer(
      req.body.image || req.body.imageData
    );

    const angle = Number(req.body.angle) || 90;

    const output = await sharp(input)
      .rotate(angle)
      .png()
      .toBuffer();

    res.json({
      success: true,
      image: imageData(output),
      imageData: imageData(output)
    });
  } catch (error) {
    console.error("Rotate:", error.message);
    res.status(400).json({ error: "Could not rotate image." });
  }
});

app.post("/api/convert-photo", async (req, res) => {
  try {
    const input = getImageBuffer(
      req.body.image || req.body.imageData
    );

    const format = String(req.body.format || "png").toLowerCase();

    let pipeline = sharp(input);

    if (format === "jpg" || format === "jpeg") {
      pipeline = pipeline.jpeg({ quality: 90 });
    } else if (format === "webp") {
      pipeline = pipeline.webp({ quality: 90 });
    } else {
      pipeline = pipeline.png();
    }

    const output = await pipeline.toBuffer();
    const mime = format === "webp"
      ? "image/webp"
      : format === "jpg" || format === "jpeg"
        ? "image/jpeg"
        : "image/png";

    res.json({
      success: true,
      image: imageData(output, mime),
      imageData: imageData(output, mime)
    });
  } catch (error) {
    console.error("Convert:", error.message);
    res.status(400).json({ error: "Could not convert image." });
  }
});

/* ---------------- SERVER ---------------- */

app.listen(PORT, () => {
  console.log(`AIVEX API running on port ${PORT}`);
});
