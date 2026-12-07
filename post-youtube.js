// Upload one video to the Claude Cheats YOUTUBE channel as a Short.
//
//   node post-youtube.js --check
//   node post-youtube.js --url <video-url> --caption "..." [--title "..."] [--cover <jpg>] [--no-thumb] [--confirm]
//   node post-youtube.js --thumb-only <videoId> --cover <jpg>     (wait for processing, set 9:16 cover, verify)
//
// --no-thumb: upload only; queue.js records the upload to queue.json first, then runs --thumb-only.
// Prints a machine-readable `YT_VIDEO_ID=<id>` line right after the upload.
//
// Without --confirm this is a dry run: it shows exactly what would be sent and
// uploads nothing — the same safety rule as the Instagram and Facebook posters.

import {readFileSync} from 'node:fs';
import {loadYtEnv, getAccessToken, fetchVideo, uploadVideo, applyShortThumbnailAfterProcessing, buildSnippet, fail, Abort} from './yt-lib.js';

const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(`--${n}`); return i === -1 ? null : argv[i + 1]; };
const confirm = argv.includes('--confirm');

// Ask YouTube which channel this token owns, retrying only the failures that
// mean "we could not ask". A clean HTTP 200 whose items[] is empty is a real
// answer and is returned as-is, so the caller still refuses to upload.
async function confirmChannel(token, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(
        'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
        {headers: {Authorization: `Bearer ${token}`}});
      if (res.ok) {
        const who = await res.json();
        return who.items?.[0] ?? null;          // 200 with no channel = real answer
      }
      if (res.status < 500 && res.status !== 429) {
        console.log(`  channel check: HTTP ${res.status} — not retryable`);
        return null;
      }
      console.log(`  channel check: HTTP ${res.status}, retry ${i + 1}/${tries - 1}`);
    } catch (e) {
      console.log(`  channel check: ${e.message}, retry ${i + 1}/${tries - 1}`);
    }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
  }
  return null;
}

async function main() {
  const env = loadYtEnv(['YT_CLIENT_ID', 'YT_CLIENT_SECRET', 'YT_REFRESH_TOKEN']);

  // --check: prove the credentials resolve to the intended channel before any upload.
  if (argv.includes('--check')) {
    const token = await getAccessToken(env);
    const r = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
      {headers: {Authorization: `Bearer ${token}`}});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) fail(`Channel lookup failed (${r.status}): ${JSON.stringify(j).slice(0, 300)}`);
    const ch = j.items?.[0];
    if (!ch) fail('Token is valid but owns no channel. Re-run yt-auth.js and pick the Brand Account.');
    console.log(`\n✔ Authorised channel: ${ch.snippet.title} (${ch.id})`);
    console.log(`  Subscribers: ${ch.statistics?.subscriberCount ?? 'n/a'}   Videos: ${ch.statistics?.videoCount ?? 0}`);
    console.log(`  Uploads will be: ${env.YT_PRIVACY}, category ${env.YT_CATEGORY_ID}`);
    if (env.YT_CHANNEL_ID && env.YT_CHANNEL_ID !== ch.id) {
      fail(`.env pins YT_CHANNEL_ID=${env.YT_CHANNEL_ID}, but this token authorises ${ch.id}.\n` +
           '  Wrong channel — re-run yt-auth.js and choose the Claude Cheats one.');
    }
    console.log('');
    return;
  }

  // --thumb-only: the post-upload step on its own. Never fails the run.
  if (arg('thumb-only')) {
    const token = await getAccessToken(env);
    await applyShortThumbnailAfterProcessing({token, videoId: arg('thumb-only'), cover: arg('cover')});
    return;
  }

  const url = arg('url');
  const captionFile = arg('caption-file');
  const caption = captionFile ? readFileSync(captionFile, 'utf8') : (arg('caption') || '');
  const cover = arg('cover');

  if (!url) fail('Missing --url');
  if (!caption) fail('Missing --caption or --caption-file');
  if (/gofile\.io\/d\//.test(url)) fail('gofile.io/d/ links are HTML pages, not files. Use the catbox URL.');

  const snippet = buildSnippet({caption, title: arg('title'), categoryId: env.YT_CATEGORY_ID});
  const status = {privacyStatus: env.YT_PRIVACY, selfDeclaredMadeForKids: false};

  console.log(`\ntitle    ${snippet.title}`);
  console.log(`category ${snippet.categoryId}   privacy ${status.privacyStatus}`);
  console.log(`video    ${url}`);
  console.log(`desc     ${snippet.description.length} chars`);

  if (!confirm) {
    console.log('\nDRY RUN — nothing uploaded. Re-run with --confirm.\n');
    return;
  }

  // Identity guard: never upload before confirming which channel the token owns.
  //
  // This used to be one unretried call, so a transient blip on channels.list —
  // a 5xx, a rate limit, a dropped connection — read exactly like "wrong
  // channel" and aborted the upload. That cost the 19 Sept Short, which had to
  // go up by hand. The guard still refuses on a real answer it does not like;
  // it just no longer treats "could not ask" as "answered wrong".
  const token = await getAccessToken(env);
  const ch = await confirmChannel(token);
  if (!ch) fail('Could not confirm the channel this token owns — refusing to upload.');
  if (env.YT_CHANNEL_ID && env.YT_CHANNEL_ID !== ch.id) {
    fail(`REFUSING TO UPLOAD — token authorises "${ch.snippet.title}" (${ch.id}),\n` +
         `  but .env pins YT_CHANNEL_ID=${env.YT_CHANNEL_ID}.`);
  }
  console.log(`channel  ${ch.snippet.title} (${ch.id})`);

  const bytes = await fetchVideo(url);
  console.log(`fetched  ${(bytes.length / 1048576).toFixed(2)} MB, uploading...`);

  const video = await uploadVideo({token, bytes, snippet, status});
  console.log(`\n✔ PUBLISHED — https://youtube.com/watch?v=${video.id}`);
  console.log(`YT_VIDEO_ID=${video.id}`);

  // Standalone use waits for processing here. Under queue.js (--no-thumb) the caller records the
  // upload first and runs --thumb-only afterwards, so a job timeout can never cause a double upload.
  if (cover && !argv.includes('--no-thumb')) await applyShortThumbnailAfterProcessing({token, videoId: video.id, cover});

  const actual = video.status?.privacyStatus;
  if (actual && actual !== env.YT_PRIVACY) {
    console.log(`\nNOTE: requested "${env.YT_PRIVACY}" but YouTube returned "${actual}".\n` +
      'That is the unverified-project lock. The upload is fine — flip it to public in\n' +
      'YouTube Studio, or complete the API compliance audit to remove the restriction.');
  }
  console.log('');
}

main().catch((e) => {
  if (!(e instanceof Abort)) console.error(`\n✖ ${e.message}\n`);
  process.exitCode = 1;
});
