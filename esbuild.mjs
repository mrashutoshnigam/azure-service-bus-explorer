import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");

/** @type {import("esbuild").BuildOptions} */
const options = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node20",
  sourcemap: true,
  minify: !watch,
};

/** Webview bundles: browser IIFE scripts and their CSS, served from dist/webview (the only localResourceRoot). */
/** @type {import("esbuild").BuildOptions} */
const webviewOptions = {
  entryPoints: ["src/ui/webview/entity.ts", "src/ui/webview/entity.css", "src/ui/webview/send.ts", "src/ui/webview/send.css"],
  bundle: true,
  outdir: "dist/webview",
  format: "iife",
  platform: "browser",
  target: "es2022",
  // The codicon font is copied next to the CSS (hashed name) and loaded under the CSP's font-src.
  loader: { ".ttf": "file" },
  assetNames: "[name]-[hash]",
  sourcemap: true,
  minify: !watch,
};

if (watch) {
  await Promise.all([options, webviewOptions].map(async (o) => (await context(o)).watch()));
} else {
  await Promise.all([build(options), build(webviewOptions)]);
}
