// transcode.mjs - Twemax: turns each new video / reel into HLS (like YouTube): 1080p | 720p | 480p | 360p | 240p | 144p
// (only the ones at or under the video's own size), saved in Supabase Storage (content/hls/<post id>/...),
// then written on the post: posts.settings.hls = { master, levels: { "720p": url, ... } }.
// Run by GitHub Actions every 10 minutes (.github/workflows/transcode.yml). Needs Node 20+ and ffmpeg.
// Secrets: SUPABASE_URL, SUPABASE_SERVICE_KEY (never in the code).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_KEY;
const BUCKET = 'content';
const PER_RUN = Number(process.env.PER_RUN || 3);
if (!URL_ || !KEY) { console.error('SUPABASE_URL / SUPABASE_SERVICE_KEY missing'); process.exit(1); }

const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
// (like YouTube: each level as light as it can look good - quality fixed by CRF, capped by `max` so a hard
// scene never asks more than the net of that level)
const LADDER = [
    { h: 1080, max: 3500, a: '128k' },
    { h: 720, max: 2000, a: '128k' },
    { h: 480, max: 1000, a: '96k' },
    { h: 360, max: 600, a: '96k' },
    { h: 240, max: 350, a: '64k' },
    { h: 144, max: 180, a: '64k' }
];

async function api(path, init = {}) {
    const r = await fetch(`${URL_}${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
    if (!r.ok) throw new Error(`${init.method || 'GET'} ${path} -> ${r.status} ${await r.text()}`);
    return r.status === 204 ? null : r.json().catch(() => null);
}

// the videos still without HLS (newest first; one that failed is not tried again)
async function todo() {
    const q = 'select=id,media_urls,settings&content_type=in.(video,reel)&media_urls=not.is.null'
        + '&settings->hls=is.null&settings->hls_error=is.null&order=created_at.desc&limit=' + PER_RUN;
    return (await api(`/rest/v1/posts?${q}`)) || [];
}

async function setSettings(id, patch) {
    const [row] = await api(`/rest/v1/posts?id=eq.${id}&select=settings`);
    const settings = { ...(row?.settings || {}), ...patch };
    await api(`/rest/v1/posts?id=eq.${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify({ settings }) });
}

const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file]).toString()).streams;

async function upload(dir, prefix) {
    const files = [];
    const walk = d => readdirSync(d).forEach(f => { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); });
    walk(dir);
    // (a few at a time)
    for (let i = 0; i < files.length; i += 8) {
        await Promise.all(files.slice(i, i + 8).map(async f => {
            const path = `${prefix}/${relative(dir, f).replace(/\\/g, '/')}`;
            // (audio/mpegurl: a name of the HLS list the bucket accepts - it takes image/*, video/*, audio/* only)
            const type = f.endsWith('.m3u8') ? 'audio/mpegurl' : 'video/mp2t';
            const r = await fetch(`${URL_}/storage/v1/object/${BUCKET}/${path}`, {
                method: 'POST', headers: { ...H, 'Content-Type': type, 'x-upsert': 'true', 'cache-control': 'max-age=31536000' }, body: readFileSync(f)
            });
            if (!r.ok) throw new Error(`upload ${path} -> ${r.status} ${await r.text()}`);
        }));
    }
    return files.length;
}

async function one(post) {
    const src = post.media_urls?.[0];
    const work = join(process.cwd(), 'work', String(post.id));
    rmSync(work, { recursive: true, force: true }); mkdirSync(join(work, 'out'), { recursive: true });
    console.log(`#${post.id} ${src}`);
    const input = join(work, 'in');
    writeFileSync(input, Buffer.from(await (await fetch(src)).arrayBuffer()));

    const streams = probe(input);
    const v = streams.find(s => s.codec_type === 'video');
    if (!v) throw new Error('no video stream');
    // (a phone video turned on its side: its width and height swap)
    const rot = Math.abs(Number(v.tags?.rotate || v.side_data_list?.find(d => d.rotation != null)?.rotation || 0)) % 180 === 90;
    const w = rot ? v.height : v.width, h = rot ? v.width : v.height;
    const short = Math.min(w, h), wide = w >= h;
    const hasAudio = streams.some(s => s.codec_type === 'audio');
    // (never bigger than the video itself; at least the smallest one)
    let levels = LADDER.filter(l => l.h <= short * 1.05);
    if (!levels.length) levels = [LADDER[LADDER.length - 1]];

    const n = levels.length;
    const filter = `[0:v]split=${n}${levels.map((_, i) => `[s${i}]`).join('')};`
        + levels.map((l, i) => `[s${i}]scale=${wide ? `-2:${l.h}` : `${l.h}:-2`}[v${i}]`).join(';');
    const args = ['-y', '-i', input, '-filter_complex', filter];
    levels.forEach((l, i) => {
        args.push('-map', `[v${i}]`);
        args.push(`-c:v:${i}`, 'libx264', `-crf:v:${i}`, '23', `-maxrate:v:${i}`, `${l.max}k`, `-bufsize:v:${i}`, `${l.max * 2}k`);
        if (hasAudio) args.push('-map', '0:a:0', `-c:a:${i}`, 'aac', `-b:a:${i}`, l.a, '-ac', '2');
    });
    args.push(
        '-preset', 'medium', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
        // (a key picture every 4 s in every level: the player can change level at each piece)
        '-force_key_frames', 'expr:gte(t,n_forced*4)', '-sc_threshold', '0',
        '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
        '-hls_segment_filename', join(work, 'out', 'v%v', 'seg%03d.ts'),
        '-master_pl_name', 'master.m3u8',
        '-var_stream_map', levels.map((l, i) => hasAudio ? `v:${i},a:${i},name:${l.h}` : `v:${i},name:${l.h}`).join(' '),
        join(work, 'out', 'v%v', 'index.m3u8')
    );
    execFileSync('ffmpeg', args, { stdio: 'inherit' });

    const prefix = `hls/${post.id}`;
    const count = await upload(join(work, 'out'), prefix);
    const base = `${URL_}/storage/v1/object/public/${BUCKET}/${prefix}`;
    const hls = { master: `${base}/master.m3u8`, levels: Object.fromEntries(levels.map(l => [`${l.h}p`, `${base}/v${l.h}/index.m3u8`])), at: new Date().toISOString() };
    await setSettings(post.id, { hls });
    rmSync(work, { recursive: true, force: true });
    console.log(`#${post.id} done: ${levels.map(l => l.h + 'p').join(', ')} (${count} files)`);
}

const list = await todo();
console.log(`${list.length} video(s) to do`);
for (const p of list) {
    try { await one(p); }
    catch (e) {
        console.error(`#${p.id} failed:`, e.message);
        await setSettings(p.id, { hls_error: String(e.message).slice(0, 300) }).catch(() => {});
    }
}
