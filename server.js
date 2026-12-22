const express = require("express");
const cors = require("cors");
const sharp = require("sharp");

const app = express();

app.use(cors());
app.use(express.json({ limit: "30mb" }));

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = "gemini-3.1-flash-image";

app.get("/", (req, res) => {
  res.json({
    name: "AIVEX API",
    status: "online",
    message: "AIVEX AI Photo Studio is ready!"
  });
});

function getImageBuffer(image) {
  const base64 = image.replace(/^data:image\/\w+;base64,/, "");
  return Buffer.from(base64, "base64");
}

async function aiEditPhoto(image, prompt) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is missing in Render.");
  }

  if (!image || !image.startsWith("data:image/")) {
    throw new Error("Please upload a valid image.");
  }

  const match = image.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);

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
            {
              text: prompt
            }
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

// Existing Image Enhancer button now uses real AI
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

// Custom AI photo editing endpoint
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
      image: `data:image/${selectedFormat};base64,` +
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
