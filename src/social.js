const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function detectSite(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes('facebook.com') || host.includes('fb.watch') || host.includes('fb.com')) return 'facebook';
    if (host.includes('twitter.com') || host.includes('x.com')) return 'x';
  } catch { /* ignore */ }
  return null;
}

async function facebookDownload(url) {
  // getfvid's form needs the page's own token and session cookie (a Laravel
  // form): a plain POST is answered with the form again.
  const apiUrl = `https://getfvid.com/downloader`;
  const pageRes = await fetch(apiUrl, { headers: { 'User-Agent': BROWSER_UA } });
  if (!pageRes.ok) throw new Error(`Facebook page failed: ${pageRes.status}`);
  const page = await pageRes.text();
  const token = page.match(/name="_token"[^>]*value="([^"]+)"/)?.[1];
  if (!token) throw new Error('No form token on getfvid');
  const cookie = (pageRes.headers.getSetCookie?.() || [pageRes.headers.get('set-cookie')])
    .filter(Boolean)
    .map(c => c.split(';')[0])
    .join('; ');
  const res = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': BROWSER_UA,
      'Referer': apiUrl,
      'Origin': 'https://getfvid.com',
      ...(cookie ? { 'Cookie': cookie } : {}),
    },
    body: `url=${encodeURIComponent(url)}&_token=${encodeURIComponent(token)}`,
  });

  if (!res.ok) throw new Error(`Facebook API failed: ${res.status}`);
  const html = await res.text();

  // Only a real media URL: the page's own links (".../facebook-private-video")
  // once passed for a video.
  const m = html.match(/href="(https?:\/\/[^"]*fbcdn[^"]*\.mp4[^"]*)"/i)
    || html.match(/<(?:video|source)[^>]*src="(https?:\/\/[^"]+\.mp4[^"]*)"/i);
  if (!m) throw new Error('Could not extract Facebook video URL');

  return {
    title: 'Facebook Video',
    thumbnail: '',
    type: 'video',
    download: m[1],
    site: 'facebook',
  };
}

// The video's URL in a twitsave page: in the <video src>, or in a download
// link (which now carries it base64'd behind /download?file=, so the plain
// video.twimg.com URL in the page is what is read). Exported for its test.
export function xMediaUrl(html) {
  const m = html.match(/(https?:\/\/video\.twimg\.com\/[^"'\s<]+)/i)
    || html.match(/class="[^"]*download[^"]*"[^>]*href="(https?:\/\/[^"]+)"/i);
  return m ? m[1] : null;
}

async function xDownload(url) {
  const apiUrl = `https://twitsave.com/info?url=${encodeURIComponent(url)}`;
  const res = await fetch(apiUrl, {
    headers: { 'User-Agent': BROWSER_UA },
  });

  if (!res.ok) throw new Error(`X/Twitter API failed: ${res.status}`);
  const html = await res.text();

  const found = xMediaUrl(html);
  if (!found) throw new Error('Could not extract X/Twitter video URL');

  return {
    title: 'X Post Video',
    thumbnail: '',
    type: 'video',
    download: found,
    site: 'x',
  };
}

export async function socialDownload(url, site) {
  switch (site) {
    case 'facebook': return facebookDownload(url);
    case 'x': return xDownload(url);
    default: throw new Error(`Unsupported site: ${site}`);
  }
}
