// URL recognition and normalization for the downloaders.
//
// Users paste whatever a share sheet gives them: scheme-less hosts,
// short links, /shorts/ and /reel/ paths, tracking parameters. Each
// parser below accepts the common shapes for one site, rejects lookalike
// hosts (youtube.com.evil.example), and returns either a canonical URL
// the download engine can use or a short link flagged needsResolve.
// Short links are followed server-side with resolveRedirectUrl(), which
// only follows redirects that stay on the site's own hosts.

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function coerceUrl(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
  if (!s || /\s/.test(s)) return null;
  if (s.startsWith('//')) s = 'https:' + s;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  u.hostname = u.hostname.toLowerCase();
  return u;
}

function hostIs(host, domains) {
  return domains.some(d => host === d || host.endsWith('.' + d));
}

function segments(u) {
  return u.pathname.split('/').filter(Boolean).map(s => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
}

// Follow redirects by hand so a short link can only land on an allowed
// host; anything else (open-redirect abuse, login walls on other
// domains) is refused instead of fetched.
export async function resolveRedirectUrl(url, isAllowedHost, fetchImpl = fetch, isFinal = null) {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    // A redirect that already landed on a canonical post URL needs no
    // further request; fetching the page itself would be waste.
    if (hop > 0 && isFinal && isFinal(current)) return current;
    const res = await fetchImpl(current, {
      headers: { 'User-Agent': BROWSER_UA },
      redirect: 'manual',
    });
    const location = res.headers?.get?.('location');
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    if ([301, 302, 303, 307, 308].includes(res.status) && location) {
      const next = new URL(location, current);
      if ((next.protocol !== 'http:' && next.protocol !== 'https:')
          || !isAllowedHost(next.hostname.toLowerCase())) {
        throw new Error('Short link redirects off-site');
      }
      current = next.href;
      continue;
    }
    if (res.url && res.url !== current) {
      const final = new URL(res.url);
      if (!isAllowedHost(final.hostname.toLowerCase())) {
        throw new Error('Short link redirects off-site');
      }
      return final.href;
    }
    return current;
  }
  throw new Error('Too many redirects');
}

// --- YouTube ---

const YT_ID = /^[A-Za-z0-9_-]{11}$/;

export function extractYouTubeVideoId(input) {
  const u = coerceUrl(input);
  if (!u) return null;
  const host = u.hostname;
  const parts = segments(u);

  if (hostIs(host, ['youtu.be'])) {
    return parts.length && YT_ID.test(parts[0]) ? parts[0] : null;
  }
  if (!hostIs(host, ['youtube.com', 'youtube-nocookie.com'])) return null;

  if (parts[0] === 'watch') {
    const v = u.searchParams.get('v');
    return v && YT_ID.test(v) ? v : null;
  }
  if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
    return parts[1] && YT_ID.test(parts[1]) ? parts[1] : null;
  }
  if (parts[0] === 'attribution_link') {
    const inner = u.searchParams.get('u');
    if (inner) return extractYouTubeVideoId('https://www.youtube.com' + inner);
  }
  return null;
}

export function isYouTubeUrl(input) {
  return extractYouTubeVideoId(input) !== null;
}

// --- TikTok ---

const TIKTOK_HOSTS = ['tiktok.com'];
const isTikTokHost = host => hostIs(host, TIKTOK_HOSTS);

export function parseTikTokUrl(input) {
  const u = coerceUrl(input);
  if (!u || !isTikTokHost(u.hostname)) return null;
  const parts = segments(u);

  // vm./vt. short links and /t/<code> share links need a redirect hop.
  if (u.hostname === 'vm.tiktok.com' || u.hostname === 'vt.tiktok.com') {
    return parts.length ? { url: u.href, needsResolve: true } : null;
  }
  if (parts[0] === 't' && parts[1]) {
    return { url: u.href, needsResolve: true };
  }
  // /@user/video/<id> and /@user/photo/<id>
  if (parts[0]?.startsWith('@') && (parts[1] === 'video' || parts[1] === 'photo')
      && /^\d{5,}$/.test(parts[2] || '')) {
    return {
      url: `https://www.tiktok.com/${parts[0]}/${parts[1]}/${parts[2]}`,
      needsResolve: false,
    };
  }
  // /video/<id> and /embed/v2/<id>
  if (parts[0] === 'video' && /^\d{5,}$/.test(parts[1] || '')) {
    return { url: `https://www.tiktok.com/video/${parts[1]}`, needsResolve: false };
  }
  if (parts[0] === 'embed' && parts[1] === 'v2' && /^\d{5,}$/.test(parts[2] || '')) {
    return { url: `https://www.tiktok.com/video/${parts[2]}`, needsResolve: false };
  }
  return null;
}

export async function resolveTikTokUrl(input, fetchImpl = fetch) {
  const parsed = parseTikTokUrl(input);
  if (!parsed) throw new Error('Invalid TikTok URL');
  if (!parsed.needsResolve) return parsed.url;
  const final = await resolveRedirectUrl(parsed.url, isTikTokHost, fetchImpl,
    u => { const p = parseTikTokUrl(u); return !!p && !p.needsResolve; });
  const reparsed = parseTikTokUrl(final);
  if (!reparsed || reparsed.needsResolve) throw new Error('Invalid TikTok URL');
  return reparsed.url;
}

// --- Instagram ---

const isInstagramHost = host => hostIs(host, ['instagram.com']);
const IG_CODE = /^[A-Za-z0-9_-]{5,}$/;

export function parseInstagramUrl(input) {
  const u = coerceUrl(input);
  if (!u || !isInstagramHost(u.hostname)) return null;
  const parts = segments(u);

  // Login wall: /accounts/login/?next=/reel/<id>/
  if (parts[0] === 'accounts' && parts[1] === 'login') {
    const next = u.searchParams.get('next');
    return next ? parseInstagramUrl('https://www.instagram.com' + next) : null;
  }
  // /share/<token>, /share/reel/<token>, /share/p/<token>
  if (parts[0] === 'share' && parts.length >= 2) {
    return { url: u.href, needsResolve: true };
  }
  // /reel/<id>, /reels/<id>, /p/<id>, /tv/<id>
  if (['reel', 'reels', 'p', 'tv'].includes(parts[0]) && IG_CODE.test(parts[1] || '')) {
    const kind = parts[0] === 'reels' ? 'reel' : parts[0];
    return { url: `https://www.instagram.com/${kind}/${parts[1]}/`, needsResolve: false };
  }
  // /<username>/reel/<id> (and /p/, /tv/)
  if (parts.length >= 3 && ['reel', 'reels', 'p', 'tv'].includes(parts[1])
      && IG_CODE.test(parts[2])) {
    const kind = parts[1] === 'reels' ? 'reel' : parts[1];
    return { url: `https://www.instagram.com/${kind}/${parts[2]}/`, needsResolve: false };
  }
  return null;
}

export async function resolveInstagramUrl(input, fetchImpl = fetch) {
  const parsed = parseInstagramUrl(input);
  if (!parsed) throw new Error('Invalid Instagram URL');
  if (!parsed.needsResolve) return parsed.url;
  const final = await resolveRedirectUrl(parsed.url, isInstagramHost, fetchImpl,
    u => { const p = parseInstagramUrl(u); return !!p && !p.needsResolve; });
  const reparsed = parseInstagramUrl(final);
  if (!reparsed || reparsed.needsResolve) throw new Error('Invalid Instagram URL');
  return reparsed.url;
}

// --- Facebook ---

const isFacebookHost = host => hostIs(host, ['facebook.com', 'fb.watch', 'fb.com']);
const FB_ID = /^\d{5,}$/;

export function parseFacebookUrl(input) {
  const u = coerceUrl(input);
  if (!u || !isFacebookHost(u.hostname)) return null;
  const parts = segments(u);

  if (u.hostname === 'fb.watch' || u.hostname.endsWith('.fb.watch')) {
    return parts.length ? { url: u.href, needsResolve: true } : null;
  }
  // Login wall: /login/?next=<encoded video URL>
  if (parts[0] === 'login') {
    const next = u.searchParams.get('next');
    return next ? parseFacebookUrl(next) : null;
  }
  // /share/v/<code>, /share/r/<code>, /share/<code>
  if (parts[0] === 'share' && parts.length >= 2) {
    return { url: u.href, needsResolve: true };
  }
  // /watch?v=<id>, /watch/?v=<id>, /video.php?v=<id>
  if (parts[0] === 'watch' || parts[0] === 'video.php') {
    const v = u.searchParams.get('v');
    if (v && FB_ID.test(v)) {
      return { url: `https://www.facebook.com/watch/?v=${v}`, needsResolve: false };
    }
    if (FB_ID.test(parts[1] || '')) {
      return { url: `https://www.facebook.com/watch/?v=${parts[1]}`, needsResolve: false };
    }
    return null;
  }
  // /reel/<id>
  if (parts[0] === 'reel' && FB_ID.test(parts[1] || '')) {
    return { url: `https://www.facebook.com/reel/${parts[1]}`, needsResolve: false };
  }
  // /videos/<id> and /<page>/videos/<id>
  const vi = parts.indexOf('videos');
  if (vi >= 0 && FB_ID.test(parts[vi + 1] || '')) {
    return { url: `https://www.facebook.com/watch/?v=${parts[vi + 1]}`, needsResolve: false };
  }
  return null;
}

export async function resolveFacebookUrl(input, fetchImpl = fetch) {
  const parsed = parseFacebookUrl(input);
  if (!parsed) throw new Error('Invalid Facebook URL');
  if (!parsed.needsResolve) return parsed.url;
  const final = await resolveRedirectUrl(parsed.url, isFacebookHost, fetchImpl,
    u => { const p = parseFacebookUrl(u); return !!p && !p.needsResolve; });
  const reparsed = parseFacebookUrl(final);
  if (!reparsed || reparsed.needsResolve) throw new Error('Invalid Facebook URL');
  return reparsed.url;
}

// --- X / Twitter ---

const isXHost = host => hostIs(host, ['x.com', 'twitter.com']);

export function parseXUrl(input) {
  const u = coerceUrl(input);
  if (!u) return null;
  const parts = segments(u);

  // t.co short links from the X share sheet.
  if (u.hostname === 't.co') {
    return parts.length ? { url: u.href, needsResolve: true } : null;
  }
  if (!isXHost(u.hostname)) return null;
  // /<user>/status/<id>, /<user>/statuses/<id>, /i/status/<id>
  if ((parts[1] === 'status' || parts[1] === 'statuses')
      && /^[A-Za-z0-9_]{1,15}$/.test(parts[0] || '')
      && /^\d{5,}$/.test(parts[2] || '')) {
    return { url: `https://x.com/${parts[0]}/status/${parts[2]}`, needsResolve: false };
  }
  return null;
}

export async function resolveXUrl(input, fetchImpl = fetch) {
  const parsed = parseXUrl(input);
  if (!parsed) throw new Error('Invalid X URL');
  if (!parsed.needsResolve) return parsed.url;
  const final = await resolveRedirectUrl(parsed.url, isXHost, fetchImpl,
    u => { const p = parseXUrl(u); return !!p && !p.needsResolve; });
  const reparsed = parseXUrl(final);
  if (!reparsed || reparsed.needsResolve) throw new Error('Invalid X URL');
  return reparsed.url;
}

// --- Spotify ---

const isSpotifyHost = host => hostIs(host, ['spotify.com', 'spotify.link', 'spotify.app.link']);
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

export function parseSpotifyUrl(input) {
  if (typeof input === 'string') {
    const uri = input.trim().match(/^spotify:track:([A-Za-z0-9]{22})$/);
    if (uri) {
      return { url: `https://open.spotify.com/track/${uri[1]}`, needsResolve: false, trackId: uri[1] };
    }
  }
  const u = coerceUrl(input);
  if (!u || !isSpotifyHost(u.hostname)) return null;
  const parts = segments(u);

  // spotify.link/<code> and spotify.app.link/<code> share links.
  if (hostIs(u.hostname, ['spotify.link', 'spotify.app.link'])) {
    return parts.length ? { url: u.href, needsResolve: true, trackId: null } : null;
  }
  // /track/<id>, /intl-xx/track/<id>, /embed/track/<id>
  const ti = parts.indexOf('track');
  if (ti >= 0 && SPOTIFY_ID.test(parts[ti + 1] || '')) {
    const id = parts[ti + 1];
    return { url: `https://open.spotify.com/track/${id}`, needsResolve: false, trackId: id };
  }
  return null;
}

export async function resolveSpotifyUrl(input, fetchImpl = fetch) {
  const parsed = parseSpotifyUrl(input);
  if (!parsed) throw new Error('Invalid Spotify URL — only tracks are supported');
  if (!parsed.needsResolve) return parsed.url;
  const final = await resolveRedirectUrl(parsed.url, isSpotifyHost, fetchImpl,
    u => { const p = parseSpotifyUrl(u); return !!p && !p.needsResolve; });
  const reparsed = parseSpotifyUrl(final);
  if (!reparsed || reparsed.needsResolve) {
    throw new Error('Invalid Spotify URL — only tracks are supported');
  }
  return reparsed.url;
}
