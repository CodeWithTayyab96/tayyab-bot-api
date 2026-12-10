// The bytes behind a third-party link, fetched by the worker itself.
//
// Some CDNs sign a link to the address that asked for it: TikTok's video URL
// is meant to work from the request that made it (the worker's) and answer
// 403 Access Denied to anyone else, browser User-Agent or not. In practice
// TikTok's CDN now answers 403 to the worker too, because it runs on a
// Cloudflare address. So a refused direct fetch is retried through the
// Render media proxy, whose WARP / residential exits are not blocked.
// The worker passes the bytes on, instead of handing the caller a link it
// cannot use.

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// The Render po-token server fetches a media file and streams its bytes
// back (POST { url }, TikTok media hosts only). Used as a fallback when
// a direct fetch is refused: TikTok's CDN answers 403 to Cloudflare's
// address (the worker), but not to Render's WARP / residential exits.
const RENDER_MEDIAFETCH_URL = 'https://po-token-server.onrender.com/mediafetch';

async function fetchViaRender(url) {
  const res = await fetch(RENDER_MEDIAFETCH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  if (!res.ok || !res.body) throw new Error(`Render media fetch failed: ${res.status}`);
  return res;
}

// A file name from a title: letters, digits and single dashes, at most 80
// characters, with the extension. "how many frogs? 🐸" -> "how-many-frogs.mp4".
export function fileName(title, ext) {
  const slug = String(title || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  return `${slug || 'download'}.${ext}`;
}

// Fetch the first of `urls` that answers with media, as a download for the
// caller: the bytes themselves, the title and thumbnail in headers.
// `meta`: { title, thumbnail, filename, contentType }.
// A direct fetch that is refused (403 from a CDN that blocks Cloudflare)
// is retried through the Render media proxy before moving to the next URL.
// Returns { response } or { error }.
export async function mediaFrom(urls, meta) {
  const errors = [];
  for (const url of urls) {
    let host = 'the media';
    try {
      host = new URL(url).hostname;
    } catch { /* not a URL: it fails below */ }
    let res = null;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': '*/*' },
        redirect: 'follow',
      });
      if (!res.ok || !res.body) {
        errors.push(`${host}: ${res.status}`);
        res = null;
      }
    } catch (e) {
      errors.push(`${host}: ${e.message}`);
      res = null;
    }
    if (!res) {
      try {
        res = await fetchViaRender(url);
      } catch (e) {
        errors.push(`${host} via Render: ${e.message}`);
        res = null;
      }
    }
    if (!res) continue;
    try {
      const headers = new Headers();
      const type = res.headers.get('Content-Type') || '';
      headers.set('Content-Type', type.startsWith('video/') || type.startsWith('audio/') ? type : meta.contentType);
      headers.set('Content-Disposition', `attachment; filename="${meta.filename}"`);
      // Titles are not ASCII: percent-encoded, as a header value must be.
      headers.set('X-Title', encodeURIComponent(meta.title || ''));
      if (meta.thumbnail) headers.set('X-Thumbnail', meta.thumbnail);
      const length = res.headers.get('Content-Length');
      if (length) headers.set('Content-Length', length);
      headers.set('Cache-Control', 'no-store');
      return { response: new Response(res.body, { headers }) };
    } catch (e) {
      errors.push(`${host}: ${e.message}`);
    }
  }
  return { error: errors.join('; ') || 'no media URL' };
}
