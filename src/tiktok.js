import { parseTikTokUrl, resolveTikTokUrl } from './download-url.js';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// The Render po-token server downloads the TikTok video with yt-dlp and
// streams the bytes back. TikTok's CDN needs the session cookies and
// Referer that only yt-dlp sends, so a bare media URL answers 403 even
// from a good address. Doing the whole download on Render is what works.
const RENDER_YTDLP_DOWNLOAD_URL = 'https://po-token-server.onrender.com/ytdlp-download';

// Download the TikTok video through Render's yt-dlp. Returns a Response
// streaming the bytes (with X-Title / X-Thumbnail), or throws.
export async function tiktokViaRender(url, fetchImpl = fetch) {
  const parsed = parseTikTokUrl(url);
  if (!parsed) throw new Error('Invalid TikTok URL');
  let target = parsed.url;
  if (parsed.needsResolve) {
    // yt-dlp follows short links itself, so a failed resolve here is
    // not fatal: hand Render the original link.
    try { target = await resolveTikTokUrl(url, fetchImpl); } catch { /* keep short link */ }
  }
  const res = await fetchImpl(RENDER_YTDLP_DOWNLOAD_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: target, type: 'video' }),
  });
  if (!res.ok || !res.body) {
    let msg = `Render download failed: ${res.status}`;
    try {
      const j = await res.json();
      if (j.error) msg = j.error;
    } catch { /* not JSON: keep the status */ }
    throw new Error(msg);
  }
  const headers = new Headers();
  const type = res.headers.get('Content-Type') || 'video/mp4';
  headers.set('Content-Type', type);
  for (const name of ['Content-Disposition', 'X-Title', 'X-Thumbnail', 'Content-Length']) {
    const value = res.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Cache-Control', 'no-store');
  return new Response(res.body, { headers });
}

async function directExtract(resolved, fetchImpl = fetch) {
  const res = await fetchImpl(resolved, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (!res.ok) throw new Error(`TikTok page fetch failed: ${res.status}`);
  const html = await res.text();

  const scriptMatch = html.match(/<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([^<]+)<\/script>/);
  if (!scriptMatch) throw new Error('Could not find rehydration data on TikTok page');

  const json = JSON.parse(scriptMatch[1]);

  const defaultScope = json['__DEFAULT_SCOPE__'];
  if (!defaultScope) throw new Error('No default scope in rehydration data');

  const videoModule = defaultScope['webapp.video-detail'] || defaultScope['webapp.video.detail'];
  if (!videoModule) throw new Error('No video detail module in rehydration data');

  const videoData = videoModule.itemInfo?.itemStruct || videoModule.itemStruct;
  if (!videoData) throw new Error('No video data in rehydration data');

  const video = videoData.video;
  if (!video) throw new Error('No video object in data');

  const downloadUrl = video.downloadAddr || video.playAddr;
  if (!downloadUrl) throw new Error('No video URL in TikTok data');

  return {
    title: videoData.desc || 'TikTok Video',
    thumbnail: video.cover || video.originCover || '',
    type: 'video',
    download: downloadUrl,
    site: 'tiktok',
  };
}

async function tikwmDownload(url, fetchImpl = fetch) {
  const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`;
  const res = await fetchImpl(apiUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept': 'application/json',
    },
  });

  if (!res.ok) throw new Error(`TikWM API failed: ${res.status}`);
  const json = await res.json();

  if (json.code !== 0 && json.code !== undefined) {
    throw new Error(json.msg || 'TikWM download failed');
  }

  const data = json.data;
  if (!data) throw new Error('No data from TikWM API');

  const raw = data.play || data.hdplay || null;
  const download = raw
    ? (raw.startsWith('http') ? raw : `https://www.tikwm.com${raw}`)
    : null;

  if (!download) throw new Error('No download URL from TikWM API');

  return {
    title: data.title || 'TikTok Video',
    thumbnail: data.cover || data.origin_cover || '',
    type: 'video',
    download,
    site: 'tiktok',
  };
}

// The video's details and where its bytes are, best first: the direct page's
// signed CDN link (only the worker's own request can fetch it, hence the
// caller gets the streamed bytes, not this link), then TikWM's. Every
// extractor that succeeds contributes its link, so the handler streams
// `urls` in order: a link that answers 403 on the worker's fetch falls
// through to the next one instead of failing the download.
export async function tiktokDownload(url, fetchImpl = fetch) {
  const parsed = parseTikTokUrl(url);
  if (!parsed) throw new Error('Invalid TikTok URL');

  // Short links (vm./vt./ /t/) resolve to the canonical video URL once,
  // so both extractors see the same link a browser would land on.
  let resolved = parsed.url;
  if (parsed.needsResolve) {
    try {
      resolved = await resolveTikTokUrl(url, fetchImpl);
    } catch {
      resolved = null; // TikWM can still try the short link itself.
    }
  }
  if (!resolved) return tikwmDownload(parsed.url, fetchImpl);

  const errors = [];
  const found = [];
  for (const extract of [directExtract, tikwmDownload]) {
    try {
      found.push(await extract(resolved, fetchImpl));
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (!found.length) throw new Error(`TikTok download failed. ${errors.join('; ')}`);
  const first = found[0];
  return { ...first, urls: found.map(f => f.download) };
}
