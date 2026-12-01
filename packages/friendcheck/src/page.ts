import type { Challenge } from './challenge';

export const VERIFY_PATH = '/__friendcheck/verify';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Interstitial served with a challenge. The inline script searches for the proof with WebCrypto,
 * posts it to `VERIFY_PATH` and reloads the original URL once the pass cookie is set.
 * The page must be served with the `script-src` hash or nonce policy of the embedding edge;
 * `scriptNonce` is echoed into the script tag for that purpose.
 */
export function challengePage(challenge: Challenge, scriptNonce: string): string {
  const payload = JSON.stringify(challenge).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>FriendCheck</title>
<style>
body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#fff7f2;color:#2b1a12}
main{text-align:center;max-width:28rem;padding:2rem}
progress{width:100%}
</style>
</head>
<body>
<main>
<h1>Checking your browser</h1>
<p id="status">FriendCheck is running a short computation. This page continues on its own.</p>
<progress id="bar"></progress>
<noscript><p>FriendCheck needs JavaScript to complete the check.</p></noscript>
</main>
<script nonce="${escapeHtml(scriptNonce)}">
(async () => {
  const challenge = ${payload};
  const encoder = new TextEncoder();
  const status = document.getElementById('status');
  const zeroBits = (bytes) => {
    let bits = 0;
    for (const byte of bytes) {
      if (byte === 0) { bits += 8; continue; }
      return bits + Math.clz32(byte) - 24;
    }
    return bits;
  };
  let counter = 0;
  for (;; counter += 1) {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(challenge.nonce + ':' + counter));
    if (zeroBits(new Uint8Array(digest)) >= challenge.difficulty) break;
  }
  const response = await fetch(${JSON.stringify(VERIFY_PATH)}, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ ...challenge, counter }),
  });
  if (response.ok) { location.reload(); return; }
  status.textContent = 'The check could not be completed. Reload the page to try again.';
  document.getElementById('bar').remove();
})();
</script>
</body>
</html>
`;
}
