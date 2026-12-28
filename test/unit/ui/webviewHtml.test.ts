import { describe, expect, it } from "vitest";
import { createNonce, escapeHtml, webviewHtml } from "../../../src/ui/webviewHtml";

describe("escapeHtml", () => {
  /** Every HTML-significant character. Expected: replaced with entities. */
  it("escapes markup", () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;",
    );
  });
});

describe("createNonce", () => {
  /** Two nonces. Expected: different, base64url, long enough (128 bits). */
  it("creates unique, unguessable nonces", () => {
    const a = createNonce();
    expect(a).not.toBe(createNonce());
    expect(a).toMatch(/^[A-Za-z0-9_-]{22,}$/);
  });
});

describe("webviewHtml", () => {
  const html = webviewHtml({
    title: `<img src=x onerror="alert(1)">`,
    cspSource: "https://file+.vscode-resource.vscode-cdn.net",
    scriptUri: "https://res/entity.js",
    styleUri: "https://res/styles.css",
    nonce: "abc123",
  });

  /** The CSP. Expected: default-src none, script only by nonce, no unsafe-* or remote hosts. */
  it("sets a strict content security policy", () => {
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'nonce-abc123'");
    expect(csp).toContain("style-src https://file+.vscode-resource.vscode-cdn.net");
    expect(csp).not.toMatch(/unsafe|\*/);
  });

  /** The script tag. Expected: carries the nonce and loads only the local bundle. */
  it("loads the bundle with the nonce", () => {
    expect(html).toContain(`<script nonce="abc123" src="https://res/entity.js"></script>`);
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  /** A hostile title (entity names are user data). Expected: escaped, never live markup. */
  it("escapes the title", () => {
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });
});
