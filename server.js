
const express = require("express");
const cors = require("cors");
const sharp = require("sharp");

const app = express();

app.use(cors());
app.use(express.json({ limit: "25mb" }));

// Backend Status
app.get("/", (req, res) => {
  res.json({
    name: "AIVEX API",
    status: "online",
    message: "AIVEX Photo Processing is ready!"
  });
});

// Convert Base64 to Image Buffer
function getImageBuffer(image) {
  const base64 = image.replace(/^data:image\/\w+;base64,/, "");
  return Buffer.from(base64, "base64");
}

// Resize Photo
app.post("/api/resize-photo", async (req, res) => {
  try {
    const { image, width, height } = req.body;

    if (!image) {
      return res.status(400).json({ success: false, message: "Image required." });
    }

    const output = await sharp(getImageBuffer(image))
      .resize({
        width: Number(width) || 1200,
        height: Number(height) || 1200,
        fit: "inside",
        withoutEnlargement: true
      })
      .jpeg({ quality: 90 })
      .toBuffer();

    res.json({
      success: true,
      image: "data:image/jpeg;base64," + output.toString("base64")
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "Resize failed." });
  }
});

// Rotate Photo
app.post("/api/rotate-photo", async (req, res) => {
  try {
    const { image, angle } = req.body;

    if (!image) {
      return res.status(400).json({ success: false, message: "Image required." });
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
    res.status(500).json({ success: false, message: "Rotate failed." });
  }
});

// Convert Image Format
app.post("/api/convert-photo", async (req, res) => {
  try {
    const { image, format } = req.body;

    if (!image) {
      return res.status(400).json({ success: false, message: "Image required." });
    }

    const allowed = ["jpeg", "png", "webp"];
    const selectedFormat = allowed.includes(format) ? format : "jpeg";

    const output = await sharp(getImageBuffer(image))
      .toFormat(selectedFormat)
      .toBuffer();

    res.json({
      success: true,
      format: selectedFormat,
      image: `data:image/${selectedFormat};base64,` + output.toString("base64")
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: "Conversion failed." });
  }
});

// AI endpoint placeholder
app.post("/api/edit-photo", (req, res) => {
  res.status(501).json({
    success: false,
    message: "AI image editing service is not connected yet."
  });
});

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
  console.log("AIVEX server started");
});
