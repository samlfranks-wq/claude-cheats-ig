// Self-healing sweep for Shorts covers. queue.js calls sweep() at the start of EVERY --confirm tick
// (the workflow file is untouched).
//
//   node yt-thumb-sweep.js          re-sets the cover where it is missing
//   node yt-thumb-sweep.js --dry    prints what it would do, calls thumbnails.set never
//
// Candidates: queue items uploaded to YouTube in the last SWEEP_DAYS (default 3) with a `ytId` and a
// portrait cover (ytCover || cover). If processing has succeeded and snippet.thumbnails.shortsAspectRatio
// is absent, the Short is showing YouTube's auto frame: call thumbnails.set again and quick-verify (<=20 s).
// Max SWEEP_MAX_SETS (default 1) set per tick. Read-only on queue.json. Never throws: problems are ::warning::.
// Quota: one batched videos.list = 1 unit, thumbnails.set = 50 each. Items uploaded before 7 Dec have no
// `ytId` in queue.json, so they are not swept.

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {loadYtEnv, getAccessToken, coverShape, setThumbnail, confirmShortsThumb} from './yt-lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRY = process.argv.includes('--dry');
const DAYS = Number(process.env.SWEEP_DAYS || 3);
const MAX_SETS = Number(process.env.SWEEP_MAX_SETS || 1);   // 1 per tick: the job has a 5 min limit and Instagram publishes in the same run

export async function sweep() {
  try {
    const items = JSON.parse(readFileSync(process.env.SWEEP_QUEUE || join(HERE, 'queue.json'), 'utf8'));
    const cutoff = Date.now() - DAYS * 86400000;
    const cands = items.filter((it) => it.ytId && it.yt && Date.parse(it.yt) >= cutoff && (it.ytCover || it.cover));
    console.log(`thumb sweep${DRY ? ' (dry)' : ''}: ${cands.length} item(s) uploaded to YouTube in the last ${DAYS} day(s) with a ytId and cover`);
    if (!cands.length) return;

    const env = loadYtEnv(['YT_CLIENT_ID', 'YT_CLIENT_SECRET', 'YT_REFRESH_TOKEN']);
    const token = await getAccessToken(env);
    const r = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=snippet,processingDetails&id=${cands.map((c) => c.ytId).join(',')}`,
      {headers: {Authorization: `Bearer ${token}`}}
    );
    if (!r.ok) { console.log(`::warning::thumb sweep: videos.list ${r.status} ${(await r.text()).slice(0, 160)}`); return; }
    const byId = new Map(((await r.json()).items || []).map((v) => [v.id, v]));

    let sets = 0;
    for (const it of cands) {
      const cover = it.ytCover || it.cover;
      const tag = `${it.ytId} "${(it.ytTitle || it.caption || '').split('\n')[0].slice(0, 40)}"`;
      const v = byId.get(it.ytId);
      if (!v) { console.log(`  skip ${tag}: not returned by videos.list`); continue; }
      if (v.snippet?.thumbnails?.shortsAspectRatio) { console.log(`  ok   ${tag}: shortsAspectRatio present`); continue; }
      const ps = v.processingDetails?.processingStatus;
      if (ps !== 'succeeded') { console.log(`  skip ${tag}: processing ${ps}`); continue; }
      if (sets >= MAX_SETS) { console.log(`  skip ${tag}: SWEEP_MAX_SETS (${MAX_SETS}) reached`); continue; }
      const shape = await coverShape(cover);
      if (!shape.ok || !shape.portrait) { console.log(`  skip ${tag}: cover not a usable portrait (${shape.note})`); continue; }
      sets++;
      if (DRY) { console.log(`  WOULD set ${tag}: processed, no shortsAspectRatio, ${shape.note}`); continue; }
      const t = await setThumbnail({token, videoId: it.ytId, url: cover});
      if (!t.ok) { console.log(`::warning::shorts thumbnail NOT confirmed ${it.ytId} (sweep set failed: ${t.skipped})`); continue; }
      const url = await confirmShortsThumb(token, it.ytId, {everyMs: 4000, maxMs: 8000});
      console.log(url ? `shorts thumbnail APPLIED ${it.ytId} ${url} (sweep)`
                      : `::warning::shorts thumbnail NOT confirmed ${it.ytId} (sweep: set ok, no shortsAspectRatio yet; next tick re-checks)`);
    }
  } catch (e) {
    console.log(`::warning::thumb sweep error: ${e.message}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) sweep();
