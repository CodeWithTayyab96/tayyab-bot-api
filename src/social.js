import {
  parseInstagramUrl, parseFacebookUrl, parseXUrl,
  resolveFacebookUrl, resolveXUrl,
} from './download-url.js';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// X video extraction runs on the Render po-token server, which has yt-dlp
// (twitsave.com now renders its result with JavaScript, so the video link
// is no longer in the page it serves). POST { url, type: 'video' } and it
// answers { title, thumbnail, duration, download, format, site: 'x' }.
const RENDER_YTDLP_URL = 'https://po-token-server.onrender.com/ytdlp';

export function detectSite(url) {
  if (parseInstagramUrl(url)) return 'instagram';
  if (parseFacebookUrl(url)) return 'facebook';
  if (parseXUrl(url)) return 'x';
  return null;
}

async function facebookDownload(url, fetchImpl = fetch) {
  // getfvid's form needs the page's own token and session cookie (a Laravel
  // form): a plain POST is answered with the form again.
  const apiUrl = `https://getfvid.com/downloader`;
  const pageRes = await fetchImpl(apiUrl, { headers: { 'User-Agent': BROWSER_UA } });
  if (!pageRes.ok) throw new Error(`Facebook page failed: ${pageRes.status}`);
  const page = await pageRes.text();
  const token = page.match(/name="_token"[^>]*value="([^"]+)"/)?.[1];
  if (!token) throw new Error('No form token on getfvid');
  const cookie = (pageRes.headers.getSetCookie?.() || [pageRes.headers.get('set-cookie')])
    .filter(Boolean)
    .map(c => c.split(';')[0])
    .join('; ');
  const res = await fetchImpl(apiUrl, {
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

async function xDownload(url, fetchImpl = fetch) {
  const res = await fetchImpl(RENDER_YTDLP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, type: 'video', client: 'default' }),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`X/Twitter API failed: ${res.status}`);
  }
  if (!res.ok || data.error) throw new Error(data.error || `X/Twitter API failed: ${res.status}`);
  if (!data.download) throw new Error('Could not extract X/Twitter video URL');

  return {
    title: data.title || 'X Post Video',
    thumbnail: data.thumbnail || '',
    type: 'video',
    download: data.download,
    site: 'x',
  };
}

export async function socialDownload(url, site, fetchImpl = fetch) {
  // Share/short links resolve to the canonical post URL first; the
  // engines below only ever see a link they recognize. Instagram is
  // routed to instagramViaRender by the handler (it streams bytes,
  // it does not answer with a result object like these two).
  switch (site) {
    case 'facebook':
      return facebookDownload(await resolveFacebookUrl(url, fetchImpl), fetchImpl);
    case 'x':
      return xDownload(await resolveXUrl(url, fetchImpl), fetchImpl);
    default: throw new Error(`Unsupported site: ${site}`);
  }
}
