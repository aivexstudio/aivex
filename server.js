
const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json({ limit: "15mb" }));

// AIVEX Backend Status
app.get("/", (req, res) => {
  res.json({
    name: "AIVEX API",
    status: "online",
    message: "AIVEX Backend is running!"
  });
});

// AI Photo Editing Endpoint
app.post("/api/edit-photo", async (req, res) => {
  try {
    const { prompt, image } = req.body;

    if (!prompt || !image) {
      return res.status(400).json({
        success: false,
        message: "Photo and editing prompt are required."
      });
    }

    res.status(501).json({
      success: false,
      message: "AI image processing is not connected yet."
    });

  } catch (error) {
    console.error("AIVEX Editing Error:", error);

    res.status(500).json({
      success: false,
      message: "Image editing failed."
    });
  }
});

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
  console.log("AIVEX server started");
});
