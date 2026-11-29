// Which browser origins may call the API cross-origin, in production.
//
// Its own file, with no imports, so the rule can be exercised directly:
// `npm run check:cors` runs the self-check at the bottom.

// Loopback origins, which includes the desktop app's webview: Linux presents
// `tauri://localhost`, Windows `http://tauri.localhost`. Anything under
// `.localhost` is reserved to loopback by RFC 6761, so no remote page can ever
// present one of these origins — and the device gate and bearer token still
// apply either way. Without the subdomain case a packaged Windows client is
// CORS-blocked out of the box, since the bundled server runs in production
// mode with no CORS_ORIGINS set.
//
// The suffix test is deliberate: `hostname.includes("localhost")` would also
// match `localhost.attacker.example`, which is a real domain someone else can
// point anywhere.
export function isLocalOrigin(origin: string) {
  try {
    const hostname = new URL(origin).hostname;
    return (
      hostname === "127.0.0.1" ||
      // URL keeps the brackets on an IPv6 host, so the bare form never matched.
      hostname === "[::1]" ||
      hostname === "::1" ||
      hostname === "localhost" ||
      hostname.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const check = (origin: string, expected: boolean) => {
    if (isLocalOrigin(origin) !== expected) {
      console.error(`FAIL: ${origin || "(empty)"} should be ${expected ? "allowed" : "rejected"}`);
      process.exit(1);
    }
  };

  // The desktop app, on both platforms it ships to, plus a browser on the
  // machine itself.
  for (const origin of [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:4000",
    "http://127.0.0.1:4000",
    "http://[::1]:4000",
  ]) {
    check(origin, true);
  }

  // Anything a stranger can register must be rejected, however it is dressed up.
  for (const origin of [
    "https://localhost.attacker.example",
    "https://tauri.localhost.attacker.example",
    "https://notlocalhost",
    "https://evil.example",
    "https://127.0.0.1.attacker.example",
    "not a url",
    "",
  ]) {
    check(origin, false);
  }

  console.log("cors origin check passed");
}
