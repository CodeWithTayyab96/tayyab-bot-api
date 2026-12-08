// The pure parts of the download endpoints: the file name a download gets and
// the media URL read out of twitsave's page. No network, no worker.
//
//   npm test     (node --test, built in)

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileName } from '../src/media.js';
import { xMediaUrl, detectSite } from '../src/social.js';

test('a file name comes from the title, safely', () => {
  assert.equal(fileName('how many frogs? 🐸 #Minecraft', 'mp4'), 'how-many-frogs-Minecraft.mp4');
  assert.equal(fileName('  --Hello   World--  ', 'mp3'), 'Hello-World.mp3');
  assert.equal(fileName('', 'mp4'), 'download.mp4');
  assert.equal(fileName('🐸🐸', 'mp4'), 'download.mp4', 'nothing to read: a plain name');
  const long = fileName('x'.repeat(200), 'mp4');
  assert.ok(long.length <= 84, `cut to 80 plus .mp4: ${long.length}`);
  assert.ok(!long.includes('--'), 'runs of dashes become one');
});

test("X's video URL is read from twitsave's page", () => {
  const video = '<video class="w-full" src="https://video.twimg.com/ext_tw_video/1/pu/vid/720/x.mp4?tag=6" controls></video>';
  assert.equal(xMediaUrl(video), 'https://video.twimg.com/ext_tw_video/1/pu/vid/720/x.mp4?tag=6');
  // The download links carry it base64'd; the plain URL in the page is enough.
  const both = '<a href="https://twitsave.com/download?file=aHR0cA%3D%3D">Download</a>' + video;
  assert.equal(xMediaUrl(both), 'https://video.twimg.com/ext_tw_video/1/pu/vid/720/x.mp4?tag=6');
  // The old shape, a plain href.
  assert.equal(xMediaUrl('<a href="https://video.twimg.com/a/b.mp4">x</a>'), 'https://video.twimg.com/a/b.mp4');
  assert.equal(xMediaUrl('<p>No video here</p>'), null);
});

test('each site is recognised by its hosts', () => {
  assert.equal(detectSite('https://x.com/someone/status/1'), 'x');
  assert.equal(detectSite('https://twitter.com/someone/status/1'), 'x');
  assert.equal(detectSite('https://www.facebook.com/watch/?v=1'), 'facebook');
  assert.equal(detectSite('https://fb.watch/abc/'), 'facebook');
  // saveig.app, Instagram's extractor, no longer resolves: not offered.
  assert.equal(detectSite('https://www.instagram.com/p/C7zO5QMNluy'), null);
  assert.equal(detectSite('not a url'), null);
});
