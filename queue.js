// Scheduled posting. Reads queue.json, finds the first entry whose `at` time
// has passed and which hasn't posted yet, publishes it, and records the result
// back into queue.json.
//
//   node queue.js            ← dry run: shows what is due, publishes nothing
//   node queue.js --confirm  ← publishes the one due item
//
// Run it on a schedule (Windows Task Scheduler, hourly) to post unattended.
// It publishes at most ONE item per run, so a misconfigured queue can never
// dump your whole backlog onto the account at once.
//
// queue.json format. `at` is UTC — in British Summer Time that is one hour
// BEHIND the clock, so 18:00Z fires at 19:00 local.
// [
//   {
//     "at": "2026-07-31T18:00:00Z",
//     "url": "https://.../video.mp4",
//     "cover": "https://.../thumb.jpg",     // optional poster frame
//     "trial": "manual",                     // optional: manual | performance
//     "caption": "..."
//   }
// ]

import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {fail} from './lib.js';
import {ytConfigured} from './yt-lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const QUEUE = join(HERE, 'queue.json');

if (!existsSync(QUEUE)) fail(`No queue.json at ${QUEUE}. See the format in this file's header.`);

const items = JSON.parse(readFileSync(QUEUE, 'utf8'));
const now = new Date();
const confirm = process.argv.includes('--confirm');
const save = () => writeFileSync(QUEUE, JSON.stringify(items, null, 2) + '\n');

// 7 Dec: the workflow job has timeout-minutes: 5 and the Commit step only runs if this step finishes, so
// every thumbnail wait is capped by a deadline (setup ~30 s is already spent; JOB_BUDGET_S counts from here).
process.env.YT_JOB_DEADLINE_MS = String(Date.now() + Number(process.env.JOB_BUDGET_S || 240) * 1000);

// Self-heal recent Shorts whose 9:16 cover did not take. Read-only on queue.json; can never throw into the publisher.
if (confirm) {
  try { await (await import('./yt-thumb-sweep.js')).sweep(); }
  catch (e) { console.log(`::warning::thumb sweep error: ${e.message}`); }
}

// --- Facebook cross-post (API route, OPT-IN) ---------------------------------
// Primary route is Instagram's own "Automatically share to Facebook" toggle
// (Sam, 2026-09-07: "you can crosspost from insta") — one post, both surfaces.
// This API route is the fallback if that toggle does not cover API-published
// Reels. It only runs when FB_CROSSPOST=1 is set (repo variable/secret or .env);
// with the toggle on AND this on, every Reel would land on the Page TWICE.
// When enabled: runs right after the IG publish, plus a backfill pass at the
// top of every run for anything that missed. Items carry:
//   fb: ISO time      -> cross-posted
//   fbSkip: true      -> never cross-post (the pre-Sept-7 backlog)
//   fbAttempts/fbError-> retried up to 3 times, then given up with fbSkip
const fbEnabled = () => {
  if (process.env.FB_CROSSPOST) return process.env.FB_CROSSPOST === '1';
  if (!existsSync(join(HERE, '.env'))) return false;
  return /^FB_CROSSPOST=1/m.test(readFileSync(join(HERE, '.env'), 'utf8'));
};
const fbCreds = () => {
  if (process.env.FB_PAGE_ID && process.env.FB_PAGE_TOKEN) return true;
  if (!existsSync(join(HERE, '.env'))) return false;
  const env = readFileSync(join(HERE, '.env'), 'utf8');
  return /^FB_PAGE_ID=\S+/m.test(env) && /^FB_PAGE_TOKEN=\S+/m.test(env);
};
function crossPostFB(it) {
  if (!fbEnabled()) return 'off';
  if (it.fb) { console.log('  FB: already on the Page (' + it.fb + ') - skipped.'); return 'already'; }   // re-posted IG item (12 Oct)
  if (!fbCreds()) { console.log('  FB: no FB_PAGE_ID/FB_PAGE_TOKEN here — skipped (backfill will retry).'); return 'skipped'; }
  const args = ['post-facebook.js', '--url', it.url, '--caption', it.caption ?? '', '--reel'];
  if (it.cover) args.push('--cover', it.cover);
  if (confirm) args.push('--confirm');
  const r = spawnSync(process.execPath, args, {cwd: HERE, stdio: 'inherit'});
  if (!confirm) return 'dry';
  if (r.status === 0) { it.fb = new Date().toISOString(); delete it.fbError; return 'ok'; }
  it.fbAttempts = (it.fbAttempts || 0) + 1; it.fbError = `exit ${r.status} at ${new Date().toISOString()}`;
  if (it.fbAttempts >= 3) { it.fbSkip = true; console.error('  FB: given up after 3 attempts — marked fbSkip.'); }
  return 'fail';
}
// backfill: at most ONE missed cross-post per run
const missed = fbEnabled() ? items.find((it) => it.posted && it.type !== 'carousel' && !it.fb && !it.fbSkip) : null;
if (missed) {
  console.log(`FB backfill due: ${missed.at}\n  ${missed.url}`);
  const r = crossPostFB(missed);
  if (r === 'ok' || r === 'fail') save();
}

// --- YouTube cross-post ------------------------------------------------------
// Same queue entry, third surface (Sam, 2026-09-07). Instagram caps this account
// at roughly its follower count for reach; YouTube Shorts pushes to non-followers
// and is searchable, which is why the same file is worth uploading twice.
// ON by default; set YT_UPLOAD=0 to disable. Items carry:
//   yt: ISO time       -> uploaded
//   ytSkip: true       -> never upload (the backlog that predates the channel)
//   ytAttempts/ytError -> retried up to 3 times, then given up with ytSkip
// A queue item should carry `ytTitle`: a real YouTube headline. Without one the
// uploader derives a title from the caption and warns.
const ytEnabled = () => (process.env.YT_UPLOAD || '1') !== '0';
function crossPostYT(it) {
  if (!ytEnabled()) return 'off';
  if (it.yt) { console.log('  YT: already uploaded (' + it.yt + ') - skipped.'); return 'already'; }
  if (!ytConfigured()) { console.log('  YT: no YouTube credentials here - skipped (backfill will retry).'); return 'skipped'; }
  const args = ['post-youtube.js', '--url', it.url, '--caption', it.caption ?? ''];
  if (it.ytTitle) args.push('--title', it.ytTitle);
  // YouTube gets the same 9:16 plate as the Reel (2026-10-27). ytCover still
  // overrides it if an item ever needs a different thumbnail.
  const ytThumb = it.ytCover || it.cover;
  if (ytThumb) args.push('--cover', ytThumb);
  if (confirm) args.push('--confirm', '--no-thumb');
  // stdout is piped (and echoed) so the new video id can be recorded the moment the upload returns.
  const r = spawnSync(process.execPath, args, {cwd: HERE, stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 1 << 24});
  if (r.stdout) process.stdout.write(r.stdout);
  if (!confirm) return 'dry';
  if (r.status === 0) {
    it.yt = new Date().toISOString(); delete it.ytError;
    const id = /^YT_VIDEO_ID=([\w-]{6,})$/m.exec(r.stdout || '')?.[1];
    if (id) it.ytId = id;
    save();   // record the upload FIRST: the thumbnail wait takes up to ~1-2 min and must never risk a double upload
    if (id && ytThumb) {
      try { spawnSync(process.execPath, ['post-youtube.js', '--thumb-only', id, '--cover', ytThumb], {cwd: HERE, stdio: 'inherit'}); }
      catch (e) { console.log(`::warning::shorts thumbnail NOT confirmed ${id} (${e.message})`); }
    }
    return 'ok';
  }
  it.ytAttempts = (it.ytAttempts || 0) + 1; it.ytError = 'exit ' + r.status + ' at ' + new Date().toISOString();
  if (it.ytAttempts >= 3) { it.ytSkip = true; console.error('  YT: given up after 3 attempts - marked ytSkip.'); }
  return 'fail';
}
const today = new Date().toISOString().slice(0, 10);
// Backfill: at most one missed upload per run AND at most one per DAY.
//
// The per-day guard is not optional. This block runs on every invocation, and
// the schedule fires 18 times a day - without it Actions would attempt 18
// YouTube uploads daily. The YouTube Data API allows 10,000 quota units a day
// and an upload costs 1,600, so everything past the sixth attempt 403s, and
// three failures on an item set ytSkip and abandon it permanently.
const ytToday = items.some((it) => it.yt && it.yt.slice(0, 10) === today);
//
// Order: ytPriority first (lowest number wins), then oldest. The channel opens
// at zero subscribers, so the first uploads should be the reels that actually
// performed on Instagram rather than whatever happens to be oldest.
const ytCandidates = items
  .filter((it) => it.posted && it.type !== 'carousel' && !it.yt && !it.ytSkip)
  .sort((a, b) => (a.ytPriority ?? 99) - (b.ytPriority ?? 99) || a.at.localeCompare(b.at));
const missedYT = (ytEnabled() && !ytToday) ? ytCandidates[0] : null;
if (missedYT) {
  console.log('YT backfill due: ' + missedYT.at);
  console.log('  ' + missedYT.url);
  const r = crossPostYT(missedYT);
  if (r === 'ok' || r === 'fail') save();
}

const dueIndex = items.findIndex((it) => !it.posted && new Date(it.at) <= now);

if (dueIndex === -1) {
  const next = items.filter((it) => !it.posted).sort((a, b) => new Date(a.at) - new Date(b.at))[0];
  console.log(next ? `Nothing due. Next: ${next.at} — ${next.url}` : 'Queue empty.');
  process.exit(0);
}

// Daily cap. Burst posting on 27 Aug 2026 cost 30x reach (posts 3 and 4 got 4
// and 6 views against 179 for post 2), so this was one per day until 20 Oct.
// From 20 Oct Sam is testing TWO a day (13:00 + 18:00 London): at most
// MAX_PER_DAY posts, and never within MIN_GAP_H hours of the last one, so a
// late or missed run can never fire two back to back. Without a cap a missed
// day would drain the backlog at one per tick. Set MAX_PER_DAY=1 to go back.
// Carousels (from 28 Oct, Sam's carousel test) sit OUTSIDE the reel cap: the cap protects Reels
// distribution, and a carousel is a feed post. They still wait CAROUSEL_GAP_H after the last post
// of any kind, and never cross-post to Facebook or YouTube.
// 11 Nov 2026 (Sam: maximise trial posts): THREE a day, slots 12:00 / 15:00 / 18:00Z, 3 h apart. Every queued reel is a trial
// (non-followers only). Instagram publishes no trial cap; reports range from ~5 to 20 a day, so 3 leaves headroom.
// 13 Nov 2026: reel gap cut 3 h -> 1 h. The 15:00Z slot posts ~2 h late on GitHub cron lag (16:50, 17:18), and a 3 h gap then pushed the 18:00Z evening reel to 21:00Z+ two days running.
const MAX_PER_DAY = Number(process.env.MAX_PER_DAY || 3), MIN_GAP_H = 1, CAROUSEL_GAP_H = 3;
const item = items[dueIndex];
const isCarousel = item.type === 'carousel';
const postedToday = items.filter((it) => it.posted && it.posted.slice(0, 10) === today)
  .sort((a, b) => a.posted.localeCompare(b.posted));
// 28 Nov 2026: the cap counts reels by SLOT date (`at`), not by the UTC date they actually posted.
// Counting by posted date made a self-perpetuating lag: one 18:00Z reel that slipped past midnight ate
// the next day's cap, so every evening sitcom from 21-27 Nov went out at 00:49-02:51 UK.
const slotDay = item.at.slice(0, 10);
const reelsToday = items.filter((it) => it.posted && it.type !== 'carousel' && it.at.slice(0, 10) === slotDay);
if (!isCarousel && reelsToday.length >= MAX_PER_DAY) {
  console.log(`Already posted ${reelsToday.length} reels for slot day ${slotDay} (cap ${MAX_PER_DAY}) — stopping.`);
  process.exit(0);
}
const lastToday = postedToday[postedToday.length - 1];
const gapH = isCarousel ? CAROUSEL_GAP_H : MIN_GAP_H;
if (lastToday && now - new Date(lastToday.posted) < gapH * 3.6e6) {
  console.log(`Last post was ${((now - new Date(lastToday.posted)) / 3.6e6).toFixed(1)} h ago — waiting for the ${gapH} h gap.`);
  process.exit(0);
}

console.log(`Due: ${item.at}\n  ${isCarousel ? item.urls.length + ' slides' : item.url}`);

const args = isCarousel
  ? ['post-carousel.js', '--urls', item.urls.join(','), '--caption', item.caption ?? '']
  : ['post-reel.js', '--url', item.url, '--caption', item.caption ?? ''];
if (!isCarousel && item.cover) args.push('--cover', item.cover);
if (!isCarousel && item.trial) args.push('--trial', item.trial);
if (confirm) args.push('--confirm');
const res = spawnSync(process.execPath, args, {cwd: HERE, stdio: 'inherit'});

if (!confirm) process.exit(0);

if (res.status === 0) {
  item.posted = new Date().toISOString();
  save();
  console.log('✔ Marked as posted in queue.json');
  if (!isCarousel) {
    crossPostFB(item);        // same Reel to the Facebook Page
    crossPostYT(item);        // and to YouTube Shorts
  }
  save();                     // record fb / yt results
} else {
  console.error('✖ Publish failed — leaving the item in the queue to retry next run.');
  process.exit(1);
}
