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

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = "gemini-3.1-flash-image";

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const OTP_SECRET = process.env.OTP_SECRET;

const resend = RESEND_API_KEY
  ? new Resend(RESEND_API_KEY)
  : null;

// Firebase Admin
const serviceAccountPath =
  process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
  "/etc/secrets/firebase-service-account.json";

if (!fs.existsSync(serviceAccountPath)) {
  throw new Error("Firebase service account file is missing.");
}

const serviceAccount = JSON.parse(
  fs.readFileSync(serviceAccountPath, "utf8")
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const auth = admin.auth();

// Temporary OTP storage
const otpStore = new Map();
const requestLimits = new Map();

const OTP_EXPIRY = 5 * 60 * 1000;
const RESEND_COOLDOWN = 60 * 1000;
const MAX_ATTEMPTS = 5;

app.get("/", (req, res) => {
  res.json({
    name: "AIVEX API",
    status: "online",
    message: "AIVEX AI Photo Studio is ready!"
  });
});

// Secure OTP helpers
function createOTP() {
  return crypto.randomInt(100000, 1000000).toString();
}

function hashOTP(email, otp) {
  return crypto
    .createHmac("sha256", OTP_SECRET)
    .update(email + ":" + otp)
    .digest("hex");
}

function getImageBuffer(image) {
  const base64 = image.replace(/^data:image\/\w+;base64,/, "");
  return Buffer.from(base64, "base64");
}

// Request password reset OTP
app.post("/api/password-reset/request", async (req, res) => {
  const genericResponse = {
    success: true,
    message: "If this email is registered, a verification code will be sent."
  };

  try {
    if (!OTP_SECRET || !RESEND_API_KEY || !resend) {
      throw new Error("OTP service configuration is missing.");
    }

    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();

    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 254
    ) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid email address."
      });
    }

    const now = Date.now();
    const existing = requestLimits.get(email);

    if (existing && now - existing.lastSent < RESEND_COOLDOWN) {
      return res.json(genericResponse);
    }

    if (existing && now - existing.windowStart > 60 * 60 * 1000) {
      requestLimits.delete(email);
    }

    const current = requestLimits.get(email) || {
      count: 0,
      windowStart: now,
      lastSent: 0
    };

    if (current.count >= 5) {
      return res.json(genericResponse);
    }

    // Check whether the account exists
    let user;

    try {
      user = await auth.getUserByEmail(email);
    } catch (error) {
      if (error.code === "auth/user-not-found") {
        return res.json(genericResponse);
      }
      throw error;
    }

    const otp = createOTP();

    otpStore.set(email, {
      hash: hashOTP(email, otp),
      expiresAt: now + OTP_EXPIRY,
      attempts: 0
    });

    const sender =
      process.env.RESEND_FROM_EMAIL ||
      "AIVEX <onboarding@resend.dev>";

    const result = await resend.emails.send({
      from: sender,
      to: [user.email],
      subject: "Your AIVEX verification code",
      text:
        `Your AIVEX password reset code is ${otp}. ` +
        "It expires in 5 minutes. Do not share this code.",
      html: `
        <div style="font-family:Arial,sans-serif;padding:24px">
          <h2>AIVEX Password Reset</h2>
          <p>Your verification code is:</p>
          <h1 style="letter-spacing:8px">${otp}</h1>
          <p>This code expires in 5 minutes.</p>
          <p>Never share this code with anyone.</p>
        </div>
      `
    });

    if (result.error) {
      throw new Error("Email delivery failed.");
    }

    current.count += 1;
    current.lastSent = now;
    requestLimits.set(email, current);

    return res.json(genericResponse);

  } catch (error) {
    console.error("Password reset request failed:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to process your request right now."
    });
  }
});

// Verify OTP and update password
app.post("/api/password-reset/confirm", async (req, res) => {
  try {
    if (!OTP_SECRET) {
      throw new Error("OTP_SECRET is missing.");
    }

    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();

    const otp = String(req.body.otp || "").trim();
    const newPassword = String(req.body.newPassword || "");

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        success: false,
        message: "Invalid email address."
      });
    }

    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({
        success: false,
        message: "Enter the six-digit verification code."
      });
    }

    if (newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({
        success: false,
        message: "Password must be between 8 and 128 characters."
      });
    }

    const record = otpStore.get(email);

    if (!record || Date.now() > record.expiresAt) {
      otpStore.delete(email);

      return res.status(400).json({
        success: false,
        message: "Code expired or invalid. Request a new code."
      });
    }

    if (record.attempts >= MAX_ATTEMPTS) {
      otpStore.delete(email);

      return res.status(429).json({
        success: false,
        message: "Too many attempts. Request a new code."
      });
    }

    const submittedHash = hashOTP(email, otp);

    const valid =
      crypto.timingSafeEqual(
        Buffer.from(record.hash, "hex"),
        Buffer.from(submittedHash, "hex")
      );

    if (!valid) {
      record.attempts += 1;

      return res.status(400).json({
        success: false,
        message: "Incorrect verification code."
      });
    }

    // Consume the OTP before updating the password
    otpStore.delete(email);

    const user = await auth.getUserByEmail(email);

    await auth.updateUser(user.uid, {
      password: newPassword
    });

    return res.json({
      success: true,
      message: "Password updated successfully."
    });

  } catch (error) {
    console.error("Password reset confirmation failed:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to update password right now."
    });
  }
});

// Existing AI Photo Editing
async function aiEditPhoto(image, prompt) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is missing in Render.");
  }

  if (!image || !image.startsWith("data:image/")) {
    throw new Error("Please upload a valid image.");
  }

  const match = image.match(
    /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/
  );

  if (!match) {
    throw new Error("Use a JPG, PNG, or WebP image.");
  }

  const mimeType = match[1];
  const base64Data = match[2];

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{
          parts: [
            {
              inlineData: {
                mimeType,
                data: base64Data
              }
            },
            { text: prompt }
          ]
        }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"]
        }
      })
    }
  );

  const result = await response.json();

  if (!response.ok) {
    console.error("Gemini API error:", result);
    throw new Error(
      result.error?.message || "Gemini AI request failed."
    );
  }

  const parts = result.candidates?.[0]?.content?.parts || [];

  const imagePart = parts.find(
    part => part.inlineData?.data || part.inline_data?.data
  );

  if (!imagePart) {
    throw new Error("AI did not return an edited image. Try again.");
  }

  const data = imagePart.inlineData || imagePart.inline_data;
  const outputMime = data.mimeType || data.mime_type || "image/png";

  return `data:${outputMime};base64,${data.data}`;
}

// AI Image Enhancer
app.post("/api/resize-photo", async (req, res) => {
  try {
    const { image } = req.body;

    const editedImage = await aiEditPhoto(
      image,
      "Enhance this photograph professionally. Improve clarity, details, lighting, sharpness and natural colors. Preserve the person's identity, facial features, expression and original composition. Keep the result realistic and do not add unnecessary objects."
    );

    res.json({
      success: true,
      image: editedImage
    });

  } catch (error) {
    console.error("AI enhancement error:", error);

    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// Custom AI Photo Editor
app.post("/api/edit-photo", async (req, res) => {
  try {
    const { image, prompt } = req.body;

    if (!prompt || !prompt.trim()) {
      return res.status(400).json({
        success: false,
        message: "Please enter an editing instruction."
      });
    }

    const editedImage = await aiEditPhoto(image, prompt.trim());

    res.json({
      success: true,
      image: editedImage
    });

  } catch (error) {
    console.error("AI editing error:", error);

    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// Rotate Photo
app.post("/api/rotate-photo", async (req, res) => {
  try {
    const { image, angle } = req.body;

    if (!image) {
      return res.status(400).json({
        success: false,
        message: "Image required."
      });
    }

    const output = await sharp(getImageBuffer(image))
      .rotate(Number(angle) || 90)
      .jpeg({ quality: 90 })
      .toBuffer();

    res.json({
      success: true,
      image: "data:image/jpeg;base64," + output.toString("base64")
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: "Rotate failed."
    });
  }
});

// Convert Image Format
app.post("/api/convert-photo", async (req, res) => {
  try {
    const { image, format } = req.body;

    if (!image) {
      return res.status(400).json({
        success: false,
        message: "Image required."
      });
    }

    const allowed = ["jpeg", "png", "webp"];
    const selectedFormat = allowed.includes(format) ? format : "jpeg";

    const output = await sharp(getImageBuffer(image))
      .toFormat(selectedFormat)
      .toBuffer();

    res.json({
      success: true,
      format: selectedFormat,
      image:
        `data:image/${selectedFormat};base64,` +
        output.toString("base64")
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: "Conversion failed."
    });
  }
});

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
  console.log("AIVEX AI server started");
});
