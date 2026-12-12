// Instagram downloads go through Render's yt-dlp. Instagram's media
// needs the Referer that only yt-dlp sends, so a bare media URL answers
// 403 even from a good address. Doing the whole download on Render is
// what works. The Render endpoint picks a progressive mp4 (already
// video+audio) and streams the bytes back.

import { parseInstagramUrl, resolveInstagramUrl } from './download-url.js';

const RENDER_YTDLP_DOWNLOAD_URL = 'https://po-token-server.onrender.com/ytdlp-download';

// Download the Instagram video through Render's yt-dlp. Returns a
// Response streaming the bytes (with X-Title / X-Thumbnail), or throws.
export async function instagramViaRender(url, fetchImpl = fetch) {
  const parsed = parseInstagramUrl(url);
  if (!parsed) throw new Error('Invalid Instagram URL');
  let target = parsed.url;
  if (parsed.needsResolve) {
    // yt-dlp follows share links itself, so a failed resolve here is
    // not fatal: hand Render the original link.
    try { target = await resolveInstagramUrl(url, fetchImpl); } catch { /* keep share link */ }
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
