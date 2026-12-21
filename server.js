
const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    name: "AIVEX API",
    status: "online",
    message: "AIVEX Backend is running!"
  });
});

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
  console.log("AIVEX server started");
});
