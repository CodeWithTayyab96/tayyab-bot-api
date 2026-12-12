// Local tests for src/download-url.js and its wiring into the
// downloaders (youtube/tiktok/social URL recognition).
// Run: node scripts/test-download-urls.mjs
// All network is mocked. No live requests.

import {
  extractYouTubeVideoId, isYouTubeUrl,
  parseTikTokUrl, resolveTikTokUrl,
  parseInstagramUrl, resolveInstagramUrl,
  parseFacebookUrl, resolveFacebookUrl,
  parseXUrl, resolveXUrl,
  parseSpotifyUrl, resolveSpotifyUrl,
} from '../src/download-url.js';
import { detectSite, socialDownload } from '../src/social.js';
import { tiktokDownload, tiktokViaRender } from '../src/tiktok.js';
import { instagramViaRender } from '../src/instagram.js';
import { renderYtdlpDownload } from '../src/youtube.js';

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`ok   ${name}`); }
  else { failed++; console.log(`FAIL ${name}`); }
}

// Mock fetch: map of url -> {status, location, body, url}
function mockFetch(routes, calls = []) {
  return async (url, opts = {}) => {
    calls.push({ url, opts });
    let r = routes[url];
    if (typeof r === 'function') r = r(opts);
    if (!r) throw new Error(`mockFetch: no route for ${url}`);
    return {
      status: r.status ?? 200,
      ok: (r.status ?? 200) < 400,
      url: r.url ?? url,
      headers: { get: h => (h.toLowerCase() === 'location' ? (r.location ?? null) : null) },
      body: { cancel: async () => {} },
      async text() { return r.body ?? ''; },
      async json() { return JSON.parse(r.body ?? '{}'); },
    };
  };
}

// --- YouTube ---

const YT = 'pS3ASjskFxg'; // the Shorts link from the bug report
for (const [name, url] of [
  ['shorts', `https://www.youtube.com/shorts/${YT}`],
  ['shorts with si', `https://www.youtube.com/shorts/${YT}?si=abc123`],
  ['shorts scheme-less', `youtube.com/shorts/${YT}`],
  ['shorts www scheme-less', `www.youtube.com/shorts/${YT}?feature=share`],
  ['watch', `https://www.youtube.com/watch?v=${YT}`],
  ['watch extra params', `https://www.youtube.com/watch?t=42&v=${YT}&si=x`],
  ['watch mobile', `https://m.youtube.com/watch?v=${YT}`],
  ['watch music', `https://music.youtube.com/watch?v=${YT}`],
  ['youtu.be', `https://youtu.be/${YT}?si=xyz`],
  ['youtu.be scheme-less', `youtu.be/${YT}`],
  ['embed', `https://www.youtube.com/embed/${YT}`],
  ['embed nocookie', `https://www.youtube-nocookie.com/embed/${YT}`],
  ['live', `https://www.youtube.com/live/${YT}?si=x`],
  ['v path', `https://www.youtube.com/v/${YT}`],
]) {
  check(`youtube ${name}`, extractYouTubeVideoId(url) === YT && isYouTubeUrl(url));
}
for (const [name, url] of [
  ['lookalike host', `https://youtube.com.evil.example/shorts/${YT}`],
  ['prefixed host', `https://notyoutube.com/watch?v=${YT}`],
  ['short id', 'https://www.youtube.com/shorts/abc'],
  ['long id', `https://www.youtube.com/shorts/${YT}extra`],
  ['watch without v', 'https://www.youtube.com/watch?t=42'],
  ['channel page', 'https://www.youtube.com/@somechannel'],
  ['garbage', 'not a url at all'],
]) {
  check(`youtube rejects ${name}`, extractYouTubeVideoId(url) === null && !isYouTubeUrl(url));
}

// --- TikTok ---

check('tiktok @user/video',
  parseTikTokUrl('https://www.tiktok.com/@some.user/video/7345678901234567890?lang=en')?.url
    === 'https://www.tiktok.com/@some.user/video/7345678901234567890');
check('tiktok scheme-less',
  parseTikTokUrl('www.tiktok.com/@u/video/7345678901234567890')?.needsResolve === false);
check('tiktok vm short needs resolve',
  parseTikTokUrl('https://vm.tiktok.com/ZMabc123/')?.needsResolve === true);
check('tiktok vt short needs resolve',
  parseTikTokUrl('vt.tiktok.com/ZSxyz789')?.needsResolve === true);
check('tiktok /t/ share needs resolve',
  parseTikTokUrl('https://www.tiktok.com/t/ZTabc123/')?.needsResolve === true);
check('tiktok profile rejected', parseTikTokUrl('https://www.tiktok.com/@some.user') === null);
check('tiktok lookalike rejected',
  parseTikTokUrl('https://tiktok.com.evil.example/@u/video/7345678901234567890') === null);

{
  const fetchImpl = mockFetch({
    'https://vm.tiktok.com/ZMabc123/': {
      status: 302,
      location: 'https://www.tiktok.com/@some.user/video/7345678901234567890?_r=1',
    },
  });
  const resolved = await resolveTikTokUrl('https://vm.tiktok.com/ZMabc123/', fetchImpl);
  check('tiktok vm resolves to canonical video',
    resolved === 'https://www.tiktok.com/@some.user/video/7345678901234567890');
}
{
  const fetchImpl = mockFetch({
    'https://vt.tiktok.com/ZSxyz789': { status: 302, location: 'https://evil.example/phish' },
  });
  let threw = false;
  try { await resolveTikTokUrl('https://vt.tiktok.com/ZSxyz789', fetchImpl); }
  catch { threw = true; }
  check('tiktok off-site redirect refused', threw);
}
{
  // End to end: short link -> resolved page -> direct extract.
  const page = '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'
    + JSON.stringify({
      __DEFAULT_SCOPE__: {
        'webapp.video-detail': {
          itemInfo: { itemStruct: {
            desc: 'clip', video: { downloadAddr: 'https://cdn.example/v.mp4', cover: '' },
          } },
        },
      },
    }) + '</script>';
  const fetchImpl = mockFetch({
    'https://vm.tiktok.com/ZMabc123/': {
      status: 302, location: 'https://www.tiktok.com/@u/video/7345678901234567890',
    },
    'https://www.tiktok.com/@u/video/7345678901234567890': { body: page },
  });
  const r = await tiktokDownload('https://vm.tiktok.com/ZMabc123/', fetchImpl);
  check('tiktok short link downloads via resolved URL',
    r.download === 'https://cdn.example/v.mp4' && r.site === 'tiktok');
}

// --- Instagram ---

check('instagram reel',
  parseInstagramUrl('https://www.instagram.com/reel/Cabc123XYZ_/')?.url
    === 'https://www.instagram.com/reel/Cabc123XYZ_/');
check('instagram reels plural canonicalizes',
  parseInstagramUrl('instagram.com/reels/Cabc123XYZ_?igsh=zz')?.url
    === 'https://www.instagram.com/reel/Cabc123XYZ_/');
check('instagram p',
  parseInstagramUrl('https://www.instagram.com/p/Cabc123XYZ_/')?.needsResolve === false);
check('instagram username/reel',
  parseInstagramUrl('https://www.instagram.com/some.user/reel/Cabc123XYZ_/')?.url
    === 'https://www.instagram.com/reel/Cabc123XYZ_/');
check('instagram share needs resolve',
  parseInstagramUrl('https://www.instagram.com/share/reel/_abcToken123')?.needsResolve === true);
check('instagram profile rejected', parseInstagramUrl('https://www.instagram.com/some.user/') === null);
check('instagram lookalike rejected',
  parseInstagramUrl('https://instagram.com.evil.example/reel/Cabc123XYZ_/') === null);
{
  const fetchImpl = mockFetch({
    'https://www.instagram.com/share/reel/_abcToken123': {
      status: 302, location: 'https://www.instagram.com/reel/Cabc123XYZ_/?igsh=zz',
    },
  });
  const resolved = await resolveInstagramUrl(
    'https://www.instagram.com/share/reel/_abcToken123', fetchImpl);
  check('instagram share resolves to reel',
    resolved === 'https://www.instagram.com/reel/Cabc123XYZ_/');
}

// --- Facebook ---

check('facebook watch?v=',
  parseFacebookUrl('https://www.facebook.com/watch?v=123456789012345')?.url
    === 'https://www.facebook.com/watch/?v=123456789012345');
check('facebook watch/?v= scheme-less',
  parseFacebookUrl('facebook.com/watch/?v=123456789012345&ref=share')?.needsResolve === false);
check('facebook page/videos/id',
  parseFacebookUrl('https://www.facebook.com/SomePage/videos/123456789012345/')?.url
    === 'https://www.facebook.com/watch/?v=123456789012345');
check('facebook reel',
  parseFacebookUrl('https://www.facebook.com/reel/123456789012345')?.url
    === 'https://www.facebook.com/reel/123456789012345');
check('facebook fb.watch needs resolve',
  parseFacebookUrl('https://fb.watch/abcXYZ123/')?.needsResolve === true);
check('facebook share/v needs resolve',
  parseFacebookUrl('https://www.facebook.com/share/v/1AbcDefGh/')?.needsResolve === true);
check('facebook lookalike rejected',
  parseFacebookUrl('https://facebook.com.evil.example/watch?v=123456789012345') === null);
{
  const fetchImpl = mockFetch({
    'https://fb.watch/abcXYZ123/': {
      status: 302, location: 'https://www.facebook.com/watch/?v=123456789012345',
    },
    'https://www.facebook.com/share/v/1AbcDefGh/': {
      status: 302, location: 'https://www.facebook.com/reel/123456789012345',
    },
  });
  check('facebook fb.watch resolves',
    await resolveFacebookUrl('https://fb.watch/abcXYZ123/', fetchImpl)
      === 'https://www.facebook.com/watch/?v=123456789012345');
  check('facebook share/v resolves',
    await resolveFacebookUrl('https://www.facebook.com/share/v/1AbcDefGh/', fetchImpl)
      === 'https://www.facebook.com/reel/123456789012345');
}

// --- X ---

check('x status',
  parseXUrl('https://x.com/someuser/status/1234567890123456789?s=20')?.url
    === 'https://x.com/someuser/status/1234567890123456789');
check('twitter status canonicalizes to x',
  parseXUrl('https://twitter.com/someuser/status/1234567890123456789')?.url
    === 'https://x.com/someuser/status/1234567890123456789');
check('x i/status scheme-less',
  parseXUrl('x.com/i/status/1234567890123456789')?.url
    === 'https://x.com/i/status/1234567890123456789');
check('x profile rejected', parseXUrl('https://x.com/someuser') === null);
check('x lookalike rejected',
  parseXUrl('https://x.com.evil.example/u/status/1234567890123456789') === null);
{
  const fetchImpl = mockFetch({
    'https://t.co/abcXYZ123': {
      status: 302, location: 'https://x.com/someuser/status/1234567890123456789',
    },
  });
  check('x t.co resolves to status',
    await resolveXUrl('https://t.co/abcXYZ123', fetchImpl)
      === 'https://x.com/someuser/status/1234567890123456789');
}

// --- Spotify ---

const SP = '4uLU6hMCjMI75M1A2tKUQC';
check('spotify track',
  parseSpotifyUrl(`https://open.spotify.com/track/${SP}?si=zz`)?.trackId === SP);
check('spotify intl track',
  parseSpotifyUrl(`https://open.spotify.com/intl-de/track/${SP}`)?.url
    === `https://open.spotify.com/track/${SP}`);
check('spotify embed track',
  parseSpotifyUrl(`open.spotify.com/embed/track/${SP}`)?.trackId === SP);
check('spotify URI',
  parseSpotifyUrl(`spotify:track:${SP}`)?.url === `https://open.spotify.com/track/${SP}`);
check('spotify.link needs resolve',
  parseSpotifyUrl('https://spotify.link/abcXYZ123')?.needsResolve === true);
check('spotify album rejected (tracks only)',
  parseSpotifyUrl(`https://open.spotify.com/album/${SP}`) === null);
check('spotify lookalike rejected',
  parseSpotifyUrl(`https://open.spotify.com.evil.example/track/${SP}`) === null);
{
  const fetchImpl = mockFetch({
    'https://spotify.link/abcXYZ123': {
      status: 302, location: `https://open.spotify.com/track/${SP}?si=zz`,
    },
  });
  check('spotify.link resolves to track',
    await resolveSpotifyUrl('https://spotify.link/abcXYZ123', fetchImpl)
      === `https://open.spotify.com/track/${SP}`);
}

// --- detectSite + socialDownload wiring ---

check('detectSite instagram share', detectSite('https://www.instagram.com/share/reel/_t') === 'instagram');
check('detectSite fb.watch', detectSite('fb.watch/abcXYZ123') === 'facebook');
check('detectSite x scheme-less', detectSite('x.com/u/status/1234567890123456789') === 'x');
check('detectSite lookalike null', detectSite('https://x.com.evil.example/u/status/1234567890123456789') === null);
check('detectSite youtube null (handled separately)',
  detectSite(`https://www.youtube.com/shorts/${YT}`) === null);

{
  // Instagram share link: resolver hop, then Render gets canonical reel.
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url === 'https://www.instagram.com/share/reel/_abcToken123') {
      return { status: 302, ok: false, url,
        headers: { get: h => h.toLowerCase() === 'location'
          ? 'https://www.instagram.com/reel/Cabc123XYZ_/' : null },
        body: { cancel: async () => {} } };
    }
    if (url === 'https://po-token-server.onrender.com/ytdlp-download') {
      return { status: 200, ok: true, url, body: 'video-bytes',
        headers: { get: () => null } };
    }
    throw new Error(`mockFetch: no route for ${url}`);
  };
  const r = await instagramViaRender(
    'https://www.instagram.com/share/reel/_abcToken123', fetchImpl);
  const renderCall = calls.find(c => c.url.includes('ytdlp-download'));
  check('instagram share -> canonical reel to Render, bytes streamed',
    r.status === 200
      && JSON.parse(renderCall.opts.body).url
        === 'https://www.instagram.com/reel/Cabc123XYZ_/');
}
{
  // TikTok short link: resolver hop, then Render gets canonical video.
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url === 'https://vm.tiktok.com/ZMabc123/') {
      return { status: 302, ok: false, url,
        headers: { get: h => h.toLowerCase() === 'location'
          ? 'https://www.tiktok.com/@u/video/7345678901234567890' : null },
        body: { cancel: async () => {} } };
    }
    if (url === 'https://po-token-server.onrender.com/ytdlp-download') {
      return { status: 200, ok: true, url, body: 'video-bytes',
        headers: { get: () => null } };
    }
    throw new Error(`mockFetch: no route for ${url}`);
  };
  const r = await tiktokViaRender('https://vm.tiktok.com/ZMabc123/', fetchImpl);
  const renderCall = calls.find(c => c.url.includes('ytdlp-download'));
  check('tiktok vm -> canonical video to Render, bytes streamed',
    r.status === 200
      && JSON.parse(renderCall.opts.body).url
        === 'https://www.tiktok.com/@u/video/7345678901234567890');
}
{
  const calls = [];
  const fetchImpl = mockFetch({
    'https://fb.watch/abcXYZ123/': {
      status: 302, location: 'https://www.facebook.com/watch/?v=123456789012345',
    },
    'https://getfvid.com/downloader': opts => (opts.method === 'POST'
      ? { body: '<a href="https://video.fbcdn.example/v.mp4">HD</a>' }
      : { body: '<input name="_token" value="tok123">' }),
  }, calls);
  const r = await socialDownload('https://fb.watch/abcXYZ123/', 'facebook', fetchImpl);
  const engineCall = calls.find(c => c.url.includes('getfvid') && c.opts.method === 'POST');
  check('social fb.watch -> canonical watch to engine',
    r.site === 'facebook' && r.download === 'https://video.fbcdn.example/v.mp4'
      && decodeURIComponent(engineCall.opts.body)
        .includes('https://www.facebook.com/watch/?v=123456789012345'));
}
{
  const calls = [];
  const fetchImpl = mockFetch({
    'https://po-token-server.onrender.com/ytdlp': {
      body: JSON.stringify({ title: 'clip', thumbnail: '',
        download: 'https://video.twimg.com/ext/v.mp4', format: 'mp4', site: 'x' }),
    },
  }, calls);
  const r = await socialDownload(
    'twitter.com/someuser/status/1234567890123456789?s=20', 'x', fetchImpl);
  check('social twitter status -> canonical x to Render yt-dlp',
    r.download === 'https://video.twimg.com/ext/v.mp4'
      && JSON.parse(calls[0].opts.body).url
        === 'https://x.com/someuser/status/1234567890123456789');
}

{
  // Render yt-dlp fallback: mweb fails, default client answers; the
  // reply is normalized to the API's shape.
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(JSON.parse(opts.body));
    if (calls.length === 1) {
      return { status: 502, ok: false,
        async json() { return { error: 'yt-dlp failed: bot check' }; } };
    }
    return { status: 200, ok: true,
      async json() { return { title: 'Short', thumbnail: 't.jpg', duration: 42,
        download: 'https://cdn.example/v.mp4', format: '18', site: 'youtube' }; } };
  };
  const r = await renderYtdlpDownload(YT, 'mp4', fetchImpl);
  check('youtube render fallback mweb->default, normalized',
    r.download === 'https://cdn.example/v.mp4' && r.format === 'mp4'
      && r.duration === '0:42' && r.site === 'youtube'
      && calls[0].client === 'mweb' && calls[1].client === 'default'
      && calls[0].url === `https://www.youtube.com/watch?v=${YT}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
