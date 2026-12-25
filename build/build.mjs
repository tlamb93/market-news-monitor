// Builds the deployed site into _site/:
//   app.js   App.jsx bundled with React and only the icons it uses (minified, production React)
//   app.css  only the Tailwind classes App.jsx uses
//   index.html with the CDN scripts and in-browser compiler swapped for those two files
//   plus guide.html, guide/ images, data/feed.json, data/watchlist.json and App.jsx (unchanged)
// Usage: npm ci --prefix build && node build/build.mjs
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const out = join(root, "_site");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(here, "main.jsx")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2019"],
  loader: { ".jsx": "jsx" },
  jsx: "transform",
  define: { "process.env.NODE_ENV": '"production"' },
  outfile: join(out, "app.js"),
  legalComments: "none",
  nodePaths: [join(here, "node_modules")], // App.jsx sits outside build/, next to index.html
  logLevel: "warning",
});

const twInput = join(here, "tailwind.css");
writeFileSync(twInput, "@tailwind base;\n@tailwind components;\n@tailwind utilities;\n");
execFileSync(
  process.execPath,
  [join(here, "node_modules", "tailwindcss", "lib", "cli.js"), "-c", join(here, "tailwind.config.cjs"), "-i", twInput, "-o", join(out, "app.css"), "--minify"],
  { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, BROWSERSLIST_IGNORE_OLD_DATA: "1" } }
);

const hash = (file) => createHash("sha256").update(readFileSync(join(out, file))).digest("hex").slice(0, 10);
const prodTags =
  `<link rel="stylesheet" href="./app.css?v=${hash("app.css")}" />\n` +
  `  <script defer src="./app.js?v=${hash("app.js")}"></script>`;

let html = readFileSync(join(root, "index.html"), "utf8");
const blocks = html.match(/<!-- build:dev[\s\S]*?<!-- \/build:dev -->/g) || [];
if (blocks.length !== 2) throw new Error(`index.html: expected 2 build:dev blocks, found ${blocks.length}`);
html = html.replace(blocks[0], prodTags).replace(blocks[1], "");
writeFileSync(join(out, "index.html"), html);

for (const path of ["guide.html", "guide", "App.jsx", "data/feed.json", "data/watchlist.json"]) {
  if (existsSync(join(root, path))) cpSync(join(root, path), join(out, path), { recursive: true });
}
writeFileSync(join(out, ".nojekyll"), "");

const size = (f) => `${(readFileSync(join(out, f)).length / 1024).toFixed(0)} KB`;
console.log(`built _site/: app.js ${size("app.js")}, app.css ${size("app.css")}`);
