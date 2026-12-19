import { extractYouTubeVideoId } from './download-url.js';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// The Vision Pro player (VISIONOS, client 101). yt-dlp downloads from this
// same machine through it today, no login, no poToken, no proxy: the WEB
// player wants a fresh poToken and ours is a static secret, but VISIONOS
// answers a plain player request as long as it carries the cookie session
// and visitorData from a real watch-page visit. That is the whole trick:
// fetch the watch page first, keep its cookies and visitorData, then ask
// the player with them.
const VISIONOS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

// A watch-page visit the way a browser makes it: the cookies YouTube sets
// and the visitorData in the page, from the same visit. The visit goes
// through the Render /ytfetch endpoint first, so it leaves from the
// URnetwork residential exit instead of Cloudflare's flagged address,
// and falls back to a direct visit when that route is down.
async function watchPageSession(videoId) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const headers = { 'User-Agent': VISIONOS_UA, 'Accept-Language': 'en-US,en;q=0.5' };
  let html = '';
  let setCookie = [];
  try {
    const r = await viaRenderYtFetch(url, 'GET', headers, null);
    if (r.status !== 200) throw new Error(`Watch page failed: ${r.status}`);
    html = r.body || '';
    setCookie = r.headers['set-cookie'] || [];
  } catch (e) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Watch page failed: ${res.status}`);
    html = await res.text();
    setCookie = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') || '').split(/,(?=[^;]+=[^;]+;)/);
  }
  const visitorData = html.match(/"visitorData":"([^"]+)"/)?.[1] || '';
  if (!visitorData) throw new Error('No visitorData on watch page');
  const cookie = setCookie.map(c => c.split(';')[0].trim()).filter(Boolean).join('; ');
  return { visitorData, cookie };
}

// Pick the download URL out of a player reply: the best audio for mp3,
// the tallest video up to 720p for mp4. Returns the result the API
// answers with, or throws when the reply holds no playable URL.
function chooseFormat(data, type) {
  const title = data.videoDetails?.title || 'Unknown';
  const thumbnail = data.videoDetails?.thumbnail?.thumbnails?.slice(-1)[0]?.url || '';
  const durationSec = parseInt(data.videoDetails?.lengthSeconds || '0', 10);
  if (durationSec > 600) throw new Error('Video exceeds 10-minute limit');
  const durationStr = `${Math.floor(durationSec / 60)}:${String(durationSec % 60).padStart(2, '0')}`;

  const formats = [
    ...(data.streamingData?.formats || []),
    ...(data.streamingData?.adaptiveFormats || []),
  ];

  let chosen;
  if (type === 'mp3') {
    chosen = formats
      .filter(f => f.mimeType?.startsWith('audio/') && f.url)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  } else {
    chosen = formats
      .filter(f => f.mimeType?.startsWith('video/') && f.url && (f.height || 0) <= 720)
      .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0))[0];
  }

  if (!chosen?.url) throw new Error('YouTube gave no playable URL for this video');

  const result = {
    title,
    thumbnail,
    duration: durationStr,
    format: type === 'mp3' ? 'mp3' : 'mp4',
    download: chosen.url,
    site: 'youtube',
  };
  // VISIONOS (and the WEB player when it works) hands out adaptive
  // streams, so a video is picture-only: no sound track in it. Carry
  // the best audio URL alongside, so a caller with a merger (the
  // Jarvis app bundles ffmpeg) can join them into a video with sound.
  if (type !== 'mp3') {
    const audio = formats
      .filter(f => f.mimeType?.startsWith('audio/') && f.url)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    if (audio?.url) result.audio = audio.url;
  }
  return result;
}

async function visionosDownload(videoId, type, session) {
  const { visitorData, cookie } = session;

  const payload = {
    videoId,
    context: {
      client: {
        clientName: 'VISIONOS',
        clientVersion: '1.02',
        deviceMake: 'Apple',
        deviceModel: 'RealityDevice17,1',
        userAgent: VISIONOS_UA,
        osName: 'visionOS',
        osVersion: '26.5.23O471',
        hl: 'en',
        timeZone: 'UTC',
        utcOffsetMinutes: 0,
      },
    },
    playbackContext: {
      contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' },
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': VISIONOS_UA,
    'Cookie': cookie,
    'X-Youtube-Client-Name': '101',
    'X-Youtube-Client-Version': '1.02',
    'X-Goog-Visitor-Id': visitorData,
    'Origin': 'https://www.youtube.com',
  };

  // The player call goes through the Render /ytfetch endpoint first, so
  // it leaves from the URnetwork residential exit, and falls back to a
  // direct call when that route is down.
  const body = JSON.stringify(payload);
  let data;
  try {
    const r = await viaRenderYtFetch(YT_DIRECT_URL, 'POST', headers, body);
    if (r.status !== 200) throw new Error(`VisionOS player failed: ${r.status}`);
    data = JSON.parse(r.body);
  } catch (e) {
    const res = await fetch(YT_DIRECT_URL, {
      method: 'POST', headers, body, signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`VisionOS player failed: ${res.status}`);
    data = await res.json();
  }
  if (data.playabilityStatus?.status && data.playabilityStatus.status !== 'OK') {
    throw new Error(data.playabilityStatus.reason || 'Video not available');
  }
  return chooseFormat(data, type);
}

// A failure worth one more try: YouTube rate-limits the watch page (429)
// and sometimes answers the player with the bot check even for VISIONOS,
// and both clear on a fresh visit a moment later. A missing URL or an
// over-long video is final, not worth retrying.
function isTransientYouTubeError(message) {
  return /429|bot|Sign in to confirm/i.test(message);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// InnerTube requests go through the Render proxy (po-token-server) so they
// leave from that server's address instead of a blocked datacenter address.
// DNS on the proxy is resolved via Cloudflare 1.1.1.1.
const YT_PROXY_URL = 'https://po-token-server.onrender.com/youtubei';
const YT_DIRECT_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

// /ytfetch forwards one YouTube watch-page or player request through the
// Render server, which routes it via the URnetwork residential proxy when
// configured. It answers { status, headers, body } so the caller keeps
// the cookies and the page, exactly as a direct visit would give them.
const YT_FETCH_URL = 'https://po-token-server.onrender.com/ytfetch';
async function viaRenderYtFetch(url, method, headers, body) {
  const res = await fetch(YT_FETCH_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, method, headers, body }),
  });
  if (!res.ok) throw new Error(`ytfetch failed: ${res.status}`);
  return res.json();
}

export { extractYouTubeVideoId, isYouTubeUrl } from './download-url.js';

async function innertubeDownload(videoId, type, env) {
  const visitorData = env.VISITOR_DATA;
  if (!visitorData) throw new Error('VISITOR_DATA not configured');

  const payload = {
    videoId,
    context: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20261206.00.00',
        hl: 'en',
        gl: 'US',
        visitorData,
      },
    },
    playbackContext: {
      contentPlaybackContext: {
        signatureTimestamp: 20789,
      },
    },
  };

  if (env.PO_TOKEN) {
    payload.serviceIntegrityDimensions = { poToken: env.PO_TOKEN };
  }

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': BROWSER_UA,
    'X-YouTube-Client-Name': '1',
    'X-YouTube-Client-Version': '2.20261206.00.00',
    'Origin': 'https://www.youtube.com',
    'Referer': 'https://www.youtube.com/',
  };
  const body = JSON.stringify(payload);

  // The proxy first (it was added for YouTube's datacenter-address check),
  // then YouTube itself when the proxy is down or refused.
  let data = null;
  let why = '';
  for (const target of [YT_PROXY_URL, YT_DIRECT_URL]) {
    try {
      const res = await fetch(target, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
      if (!res.ok) {
        why = `Innertube failed: ${res.status}`;
        continue;
      }
      const d = await res.json();
      if (d.playabilityStatus?.status === 'OK') {
        data = d;
        break;
      }
      why = d.playabilityStatus?.reason || 'Video not available';
    } catch (e) {
      why = e.message;
    }
  }
  if (!data) throw new Error(why || 'Video not available');

  return chooseFormat(data, type);
}

// Last resort: yt-dlp on the Render server (through WARP, mweb client
// with the PO-token plugin first, then the default client). It answers
// { title, thumbnail, duration (seconds), download, format (format_id) };
// normalize to the shape the other routes answer with.
const RENDER_YTDLP_URL = 'https://po-token-server.onrender.com/ytdlp';
export async function renderYtdlpDownload(videoId, type, fetchImpl = fetch, timeoutMs = 40000) {
  const errors = [];
  for (const client of ['mweb', 'default']) {
    try {
      const res = await fetchImpl(RENDER_YTDLP_URL, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: `https://www.youtube.com/watch?v=${videoId}`,
          type: type === 'mp3' ? 'audio' : 'video',
          client,
        }),
      });
      let data = null;
      try { data = await res.json(); } catch { /* not JSON */ }
      if (!res.ok || !data?.download) {
        throw new Error(data?.error || `Render yt-dlp failed: ${res.status}`);
      }
      const durationSec = Number(data.duration) || 0;
      if (durationSec > 600) throw new Error('Video exceeds 10-minute limit');
      return {
        title: data.title || 'Unknown',
        thumbnail: data.thumbnail || '',
        duration: `${Math.floor(durationSec / 60)}:${String(durationSec % 60).padStart(2, '0')}`,
        format: type === 'mp3' ? 'mp3' : 'mp4',
        download: data.download,
        site: 'youtube',
      };
    } catch (e) {
      errors.push(e.message);
      if (/10-minute limit/.test(e.message)) break;
    }
  }
  throw new Error(errors.join('; '));
}

// SaveTube, the old second way, is gone: savetube.vip forwards to
// ytube.savetube.me, which no longer resolves.
export async function youtubeDownload(url, type, env) {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) throw new Error('Invalid YouTube URL');
  // WEB first (it still works when the poToken is fresh), then VISIONOS,
  // which needs no token at all, only a watch-page visit. VISIONOS goes
  // through the Render /ytfetch endpoint first, so both the watch-page
  // visit and the player call leave from the URnetwork residential exit,
  // and each falls back to direct when that route is down. One watch-page
  // visit serves every VISIONOS attempt: the watch page is what YouTube
  // rate-limits (429), so a fresh visit per attempt trips the throttle
  // faster than the retries help. A transient failure gets fresh player
  // tries on the same visit after a short pause. The error names every
  // way that failed, so a dead YouTube is honest, not a spinner.
  const errors = [];
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  try {
    return await innertubeDownload(videoId, type, env);
  } catch (e) {
    errors.push(e.message);
  }
  let session = null;
  let sessionError = '';
  for (let s = 0; s < 2 && !session && elapsed() < 30000; s++) {
    try {
      session = await watchPageSession(videoId);
    } catch (e) {
      sessionError = e.message;
      if (isTransientYouTubeError(e.message)) await sleep(2000);
    }
  }
  if (!session) {
    errors.push(sessionError);
  } else {
    for (let attempt = 0; attempt < 2 && elapsed() < 35000; attempt++) {
      try {
        return await visionosDownload(videoId, type, session);
      } catch (e) {
        errors.push(e.message);
        if (!isTransientYouTubeError(e.message)) break;
        await sleep(1000);
      }
    }
  }
  try {
    const remaining = 75000 - elapsed();
    if (remaining < 8000) throw new Error('YouTube routes timed out');
    return await renderYtdlpDownload(videoId, type, fetch, Math.min(40000, Math.floor(remaining / 2)));
  } catch (e) {
    errors.push(e.message);
  }
  throw new Error(`YouTube download failed: ${errors.join('; ')}`);
}
