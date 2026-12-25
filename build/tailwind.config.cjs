// Scans the app for class names; matches the Tailwind Play CDN defaults the dev loader uses.
const path = require("path");
module.exports = {
  content: [path.join(__dirname, "..", "App.jsx"), path.join(__dirname, "..", "index.html")],
  theme: { extend: {} },
};
