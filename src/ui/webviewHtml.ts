import { randomBytes } from "node:crypto";

/** Escapes text for safe inclusion in HTML content or a quoted attribute. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** A fresh 128-bit nonce for the CSP; generate one per webview load. */
export function createNonce(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * The HTML shell for a webview. Strict CSP: nothing loads by default, styles only from the
 * extension's resource origin, and the single script only with the per-load nonce.
 */
export function webviewHtml(options: { title: string; cspSource: string; scriptUri: string; styleUri: string; nonce: string }): string {
  const { title, cspSource, scriptUri, styleUri, nonce } = options;
  const csp = [
    "default-src 'none'",
    `style-src ${cspSource}`,
    `font-src ${cspSource}`,
    `img-src ${cspSource} data:`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${escapeHtml(styleUri)}">
<title>${escapeHtml(title)}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${escapeHtml(nonce)}" src="${escapeHtml(scriptUri)}"></script>
</body>
</html>`;
}
