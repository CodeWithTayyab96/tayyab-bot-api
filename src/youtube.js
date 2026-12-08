const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// InnerTube requests go through the Render proxy (po-token-server) so they
// leave from that server's address instead of a blocked datacenter address.
// DNS on the proxy is resolved via Cloudflare 1.1.1.1.
const YT_PROXY_URL = 'https://po-token-server.onrender.com/youtubei';
const YT_DIRECT_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

function extractVideoId(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1).split('/')[0];
    if (u.hostname.includes('youtube.com')) return u.searchParams.get('v');
  } catch { /* ignore */ }
  const m = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

export function isYouTubeUrl(url) {
  return extractVideoId(url) !== null;
}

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
      const res = await fetch(target, { method: 'POST', headers, body });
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

  if (!chosen?.url) {
    // Since late 2025 the WEB player lists its formats with no URL at all
    // (it wants a poToken, or hands out signed URLs the player's own
    // JavaScript unlocks), so there is nothing to download from.
    throw new Error('YouTube gave no playable URL for this video');
  }

  return {
    title,
    thumbnail,
    duration: durationStr,
    format: type === 'mp3' ? 'mp3' : 'mp4',
    download: chosen.url,
    site: 'youtube',
  };
}

// SaveTube, the old second way, is gone: savetube.vip forwards to
// ytube.savetube.me, which no longer resolves.
export async function youtubeDownload(url, type, env) {
  const videoId = extractVideoId(url);
  if (!videoId) throw new Error('Invalid YouTube URL');
  try {
    return await innertubeDownload(videoId, type, env);
  } catch (e) {
    throw new Error(`YouTube download failed: ${e.message}`);
  }
}
