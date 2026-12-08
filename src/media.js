// The bytes behind a third-party link, fetched by the worker itself.
//
// Some CDNs sign a link to the address that asked for it: TikTok's video URL
// works from the request that made it (the worker's) and answers 403 Access
// Denied to anyone else, browser User-Agent or not. So the worker fetches the
// media and passes the bytes on, instead of handing the caller a link it
// cannot use.

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
// Returns { response } or { error }.
export async function mediaFrom(urls, meta) {
  const errors = [];
  for (const url of urls) {
    let host = 'the media';
    try {
      host = new URL(url).hostname;
    } catch { /* not a URL: it fails below */ }
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept': '*/*' },
        redirect: 'follow',
      });
      if (!res.ok || !res.body) {
        errors.push(`${host}: ${res.status}`);
        continue;
      }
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
