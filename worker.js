// Your ListenBrainz username. Can also be set as a LISTENBRAINZ_USER
// variable in the Cloudflare dashboard, which wins over this one.
const LISTENBRAINZ_USER = "hp173011";
const DISCORD_ID = "783776027846639688";

// gemini-2.0-flash has been retired by Google. Override with a GEMINI_MODEL
// variable in the Cloudflare dashboard / wrangler.toml if this one is retired too.
const DEFAULT_GEMINI_MODEL = "gemini-3.6-flash";

const MOOD_CACHE_SECONDS = 600;
const GUESTBOOK_COOLDOWN_SECONDS = 30;

// How fresh the stored Discord presence must be before we ask Lanyard again
const PRESENCE_MAX_AGE_SECONDS = 45;

// How long the home page's "Listening to" and history answer is reused
const MUSIC_CACHE_SECONDS = 30;

// ListenBrainz returns at most 1000 listens per request
const LISTENS_PAGE_SIZE = 1000;
const ARCHIVE_PAGES_PER_RUN = 5;

// Most Spotify cover lookups made in one go (new plays, or old archived
// plays that are still missing a cover)
const COVER_LOOKUPS_PER_RUN = 40;

// A song Spotify had no cover for is asked about again after this long
const COVER_RETRY_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

// Cloudflare can keep a cached entry past its max-age, so cache keys carry
// a time slot: once the slot has passed, the old entry is never looked up.
function cacheKeyFor(request, path, seconds) {
  const slot = Math.floor(Date.now() / (seconds * 1000));
  return new Request(new URL(`${path}?slot=${slot}`, request.url).toString());
}

// Cloudflare rewrites anything served from its cache to "keep for 4 hours"
// in the browser, so a cached answer is copied into a new response that
// tells browsers not to keep it.
async function fresh(cached) {
  return new Response(await cached.text(), {
    status: cached.status,
    headers: {
      "Content-Type": cached.headers.get("Content-Type") || "application/json",
      "Cache-Control": "no-store"
    }
  });
}

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers });
}

// D1's CURRENT_TIMESTAMP is "YYYY-MM-DD HH:MM:SS" in UTC with no timezone
// marker, which browsers read as local time (or not at all). Make it ISO.
function toISO(timestamp) {
  if (!timestamp) return null;
  if (timestamp.includes("T")) return timestamp;
  return timestamp.replace(" ", "T") + "Z";
}

/* ------------------------------------------------------------------ */
/* Database setup                                                      */
/* ------------------------------------------------------------------ */

// Creates anything that's missing, so new features work without having to
// run schema.sql by hand. Runs once each time the worker starts up.
let schemaReady = null;

function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = setUpSchema(env).catch(error => {
      schemaReady = null;
      throw error;
    });
  }

  return schemaReady;
}

async function setUpSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS guestbook (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        message TEXT NOT NULL,
        ip TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS nowplaying_archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_name TEXT NOT NULL,
        artist TEXT NOT NULL,
        album_art TEXT,
        track_url TEXT,
        played_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),
    env.DB.prepare(`
      CREATE INDEX IF NOT EXISTS idx_archive_played_at
      ON nowplaying_archive (played_at)
    `),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS discord_presence (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL,
        since TEXT NOT NULL,
        last_online_at TEXT,
        checked_at TEXT NOT NULL,
        payload TEXT
      )
    `),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS cover_cache (
        track_url TEXT PRIMARY KEY,
        art TEXT NOT NULL,
        checked_at TEXT NOT NULL
      )
    `),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS site_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `)
  ]);

  // Older databases were created before the guestbook stored an IP address
  try {
    await env.DB.prepare("ALTER TABLE guestbook ADD COLUMN ip TEXT").run();
  } catch {
    // The column is already there
  }
}

async function getState(env, key) {
  const row = await env.DB.prepare(
    "SELECT value FROM site_state WHERE key = ?"
  ).bind(key).first();

  if (!row) return null;

  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

async function setState(env, key, value) {
  await env.DB.prepare(`
    INSERT INTO site_state (key, value) VALUES (?1, ?2)
    ON CONFLICT (key) DO UPDATE SET value = ?2
  `).bind(key, JSON.stringify(value)).run();
}

/* ------------------------------------------------------------------ */
/* Guestbook                                                           */
/* ------------------------------------------------------------------ */

async function getGuestbook(env) {
  const messages = await env.DB.prepare(
    "SELECT name, message, created_at FROM guestbook ORDER BY id DESC LIMIT 25"
  ).all();

  return json(
    messages.results.map(row => ({
      ...row,
      created_at: toISO(row.created_at)
    }))
  );
}

async function postGuestbook(request, env) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request" }, 400);
  }

  if (!body || typeof body !== "object") {
    return json({ error: "Invalid request" }, 400);
  }

  // Honeypot field - real visitors never fill this in
  if (body.website) {
    return json({ success: true });
  }

  const name = String(body.name || "").trim().slice(0, 24);
  const message = String(body.message || "").trim().slice(0, 180);

  if (!name || !message) {
    return json({ error: "Name and message required" }, 400);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  const recent = await env.DB.prepare(
    "SELECT id FROM guestbook WHERE ip = ? AND created_at > datetime('now', ?) LIMIT 1"
  ).bind(ip, `-${GUESTBOOK_COOLDOWN_SECONDS} seconds`).first();

  if (recent) {
    return json(
      { error: "Slow down! Wait a moment before signing again." },
      429,
      { "Retry-After": String(GUESTBOOK_COOLDOWN_SECONDS) }
    );
  }

  await env.DB.prepare(
    "INSERT INTO guestbook (name, message, ip) VALUES (?, ?, ?)"
  ).bind(name, message, ip).run();

  return json({ success: true });
}

/* ------------------------------------------------------------------ */
/* ListenBrainz                                                        */
/* ------------------------------------------------------------------ */

// Last.fm stopped letting free API keys read listening history on
// 1 December 2026, so plays now come from ListenBrainz (free, no key).

function listenBrainzUser(env) {
  const user = (env.LISTENBRAINZ_USER || LISTENBRAINZ_USER).trim();

  if (!user || user === "CHANGE_ME") {
    throw new Error("Set LISTENBRAINZ_USER in worker.js or the Cloudflare dashboard");
  }

  return user;
}

async function listenBrainz(env, path, params = {}) {
  const user = encodeURIComponent(listenBrainzUser(env));
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== undefined && value !== null)
  );

  const response = await fetch(
    `https://api.listenbrainz.org/1/user/${user}/${path}?${query}`,
    { headers: { "User-Agent": "weeluke.co.uk (https://weeluke.co.uk)" } }
  );

  if (!response.ok) {
    throw new Error(`ListenBrainz responded with ${response.status}`);
  }

  const data = await response.json();

  return data.payload?.listens || [];
}

// Turns a ListenBrainz listen into the shape the site uses everywhere
function normalizeListen(listen) {
  const meta = listen.track_metadata || {};
  const info = meta.additional_info || {};
  const mapping = meta.mbid_mapping || {};

  const trackName = meta.track_name || "";
  const artist = meta.artist_name || "";

  let albumArt = "";

  if (mapping.caa_release_mbid && mapping.caa_id) {
    albumArt = `https://coverartarchive.org/release/${mapping.caa_release_mbid}/${mapping.caa_id}-250.jpg`;
  }

  let trackUrl = "";

  if (/^https?:\/\//i.test(info.origin_url || "")) {
    trackUrl = info.origin_url;
  } else if (info.spotify_id) {
    trackUrl = info.spotify_id;
  } else if (trackName) {
    trackUrl = `https://open.spotify.com/search/${encodeURIComponent(`${trackName} ${artist}`)}`;
  }

  return {
    track_name: trackName,
    artist,
    album: meta.release_name || "",
    album_art: albumArt,
    track_url: trackUrl,
    played_at: listen.listened_at
      ? new Date(listen.listened_at * 1000).toISOString()
      : null
  };
}

async function fetchListens(env, { count = 25, maxTs, minTs } = {}) {
  const listens = await listenBrainz(env, "listens", {
    count: String(count),
    max_ts: maxTs === undefined ? undefined : String(maxTs),
    min_ts: minTs === undefined ? undefined : String(minTs)
  });

  return listens.map(listen => ({ ...normalizeListen(listen), uts: listen.listened_at }));
}

/* ------------------------------------------------------------------ */
/* Spotify covers                                                      */
/* ------------------------------------------------------------------ */

// ListenBrainz only has a cover once it has matched a play to MusicBrainz,
// which can take hours (or never happen). Spotify's public oEmbed endpoint
// gives the cover for any Spotify track link, with no key.

function spotifyTrackUrl(url) {
  const match = /open\.spotify\.com\/track\/([A-Za-z0-9]+)/.exec(url || "");
  return match ? `https://open.spotify.com/track/${match[1]}` : null;
}

async function fetchSpotifyCover(trackUrl) {
  const response = await fetch(
    `https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`
  );

  // A removed or unknown track: remember that there's no cover
  if (response.status === 404 || response.status === 400) return "";

  if (!response.ok) {
    throw new Error(`Spotify oEmbed responded with ${response.status}`);
  }

  const data = await response.json();

  return /^https:\/\//.test(data.thumbnail_url || "") ? data.thumbnail_url : "";
}

// Returns a Map of Spotify track link -> cover URL ("" if there is none).
// Answers are saved, so each song is only looked up once.
async function lookupCovers(env, links, limit = COVER_LOOKUPS_PER_RUN) {
  const covers = new Map();
  const wanted = [...new Set(links.map(spotifyTrackUrl).filter(Boolean))];

  if (!wanted.length) return covers;

  const retryBefore = new Date(Date.now() - COVER_RETRY_DAYS * DAY_MS).toISOString();
  const missing = [];

  // D1 allows up to 100 bound values per query
  for (let i = 0; i < wanted.length; i += 90) {
    const chunk = wanted.slice(i, i + 90);

    const rows = await env.DB.prepare(
      `SELECT track_url, art, checked_at FROM cover_cache
       WHERE track_url IN (${chunk.map(() => "?").join(",")})`
    ).bind(...chunk).all();

    const known = new Map(rows.results.map(row => [row.track_url, row]));

    for (const url of chunk) {
      const row = known.get(url);

      if (row && (row.art || row.checked_at > retryBefore)) {
        covers.set(url, row.art);
      } else {
        missing.push(url);
      }
    }
  }

  const lookups = await Promise.allSettled(
    missing.slice(0, limit).map(async url => [url, await fetchSpotifyCover(url)])
  );

  const now = new Date().toISOString();
  const saves = [];

  for (const result of lookups) {
    if (result.status !== "fulfilled") {
      console.error("Cover lookup failed:", result.reason);
      continue;
    }

    const [url, art] = result.value;

    covers.set(url, art);

    saves.push(
      env.DB.prepare(`
        INSERT INTO cover_cache (track_url, art, checked_at) VALUES (?1, ?2, ?3)
        ON CONFLICT (track_url) DO UPDATE SET art = ?2, checked_at = ?3
      `).bind(url, art, now)
    );
  }

  if (saves.length) await env.DB.batch(saves);

  return covers;
}

// Fills in album_art from Spotify for any track that doesn't have one
async function fillCovers(env, tracks, limit) {
  const needCover = tracks.filter(track => track && !track.album_art && spotifyTrackUrl(track.track_url));

  if (!needCover.length) return;

  const covers = await lookupCovers(env, needCover.map(track => track.track_url), limit);

  for (const track of needCover) {
    const art = covers.get(spotifyTrackUrl(track.track_url));
    if (art) track.album_art = art;
  }
}

// Gives archived plays that were saved without a cover one, a batch per run
async function backfillArchiveCovers(env) {
  const rows = await env.DB.prepare(`
    SELECT DISTINCT track_url
    FROM nowplaying_archive
    WHERE (album_art IS NULL OR album_art = '')
    AND track_url LIKE '%open.spotify.com/track/%'
    AND track_url NOT IN (
      SELECT track_url FROM cover_cache
      WHERE art = '' AND checked_at > ?
    )
    LIMIT ?
  `).bind(
    new Date(Date.now() - COVER_RETRY_DAYS * DAY_MS).toISOString(),
    COVER_LOOKUPS_PER_RUN
  ).all();

  const links = rows.results.map(row => row.track_url);
  const covers = await lookupCovers(env, links);

  const updates = links
    .map(link => [link, covers.get(spotifyTrackUrl(link))])
    .filter(([, art]) => art)
    .map(([link, art]) =>
      env.DB.prepare(`
        UPDATE nowplaying_archive SET album_art = ?
        WHERE track_url = ? AND (album_art IS NULL OR album_art = '')
      `).bind(art, link)
    );

  if (updates.length) await env.DB.batch(updates);

  return updates.length;
}

async function fetchPlayingNow(env) {
  const listens = await listenBrainz(env, "playing-now");

  return listens[0] ? normalizeListen(listens[0]) : null;
}

/* ------------------------------------------------------------------ */
/* Mood                                                                */
/* ------------------------------------------------------------------ */

async function getMood(request, env, ctx) {
  // Cache the answer so every page view doesn't spend Gemini quota
  const cache = caches.default;
  const cacheKey = cacheKeyFor(request, "/api/mood", MOOD_CACHE_SECONDS);

  const cached = await cache.match(cacheKey);
  if (cached) return fresh(cached);

  try {
    if (!env.GEMINI_API_KEY) {
      throw new Error("GEMINI_API_KEY is not set");
    }

    const tracks = await fetchListens(env, { count: 5 });

    const songs = tracks
      .map(track => `${track.track_name} by ${track.artist || "unknown"}`)
      .join(", ");

    if (!songs) {
      return json({ mood: "suspiciously silent" });
    }

    const prompt = `
Based on these recently played songs:

${songs}

Describe the user's mood in ONE short sentence.
Make it dramatic, funny, internet-y and stylish.
No quotation marks.
`;

    const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;

    const gemini = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        })
      }
    );

    const geminiData = await gemini.json();

    if (!gemini.ok) {
      throw new Error(geminiData?.error?.message || `Gemini responded with ${gemini.status}`);
    }

    const mood = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();

    if (!mood) {
      return json({ mood: "too mysterious to analyse" });
    }

    ctx.waitUntil(cache.put(cacheKey, json({ mood }, 200, {
      "Cache-Control": `public, max-age=${MOOD_CACHE_SECONDS}`
    })));

    return json({ mood }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    // Log the real reason for `wrangler tail`, but don't show it to visitors
    console.error("Mood failed:", error);
    return json({ mood: "emotionally unavailable" });
  }
}

/* ------------------------------------------------------------------ */
/* Discord presence                                                    */
/* ------------------------------------------------------------------ */

// The site remembers when the Discord status last flipped between online
// and offline, so every visitor sees the same "online for" / "last seen".

function presenceResponse(row) {
  let payload = {};

  try {
    payload = JSON.parse(row.payload || "{}");
  } catch {
    // Fall back to the bare status below
  }

  return {
    ...payload,
    status: row.status,
    since: row.since,
    last_online_at: row.last_online_at,
    checked_at: row.checked_at
  };
}

async function refreshPresence(env) {
  const existing = await env.DB.prepare(
    "SELECT status, since, last_online_at, checked_at, payload FROM discord_presence WHERE id = 1"
  ).first();

  const res = await fetch(`https://api.lanyard.rest/v1/users/${DISCORD_ID}`);
  const data = await res.json();

  if (!data.success) {
    throw new Error("Lanyard request failed");
  }

  const d = data.data;
  const user = d.discord_user || {};
  const status = d.discord_status || "offline";
  const now = new Date().toISOString();

  const customStatus = d.activities?.find(activity => activity.type === 4);

  const devices = [];
  if (d.active_on_discord_desktop) devices.push("Desktop");
  if (d.active_on_discord_mobile) devices.push("Mobile");
  if (d.active_on_discord_web) devices.push("Web");

  const payload = JSON.stringify({
    username: user.username || "",
    avatar_url: user.avatar
      ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
      : "https://cdn.discordapp.com/embed/avatars/0.png",
    custom_status: customStatus?.state || "",
    devices,
    spotify: d.listening_to_spotify && d.spotify
      ? {
          track_name: d.spotify.song || "",
          artist: (d.spotify.artist || "").replaceAll(";", ","),
          album: d.spotify.album || "",
          album_art: d.spotify.album_art_url || "",
          track_url: d.spotify.track_id
            ? `https://open.spotify.com/track/${d.spotify.track_id}`
            : ""
        }
      : null
  });

  const isOnline = status !== "offline";
  const wasOnline = existing ? existing.status !== "offline" : null;

  // "since" only moves when the status flips between online and offline,
  // not when it changes between online, idle and do not disturb.
  const since = existing && wasOnline === isOnline ? existing.since : now;
  const lastOnlineAt = isOnline ? now : existing?.last_online_at || null;

  const row = {
    status,
    since,
    last_online_at: lastOnlineAt,
    checked_at: now,
    payload
  };

  await env.DB.prepare(`
    INSERT INTO discord_presence (id, status, since, last_online_at, checked_at, payload)
    VALUES (1, ?1, ?2, ?3, ?4, ?5)
    ON CONFLICT (id) DO UPDATE SET
      status = ?1,
      since = ?2,
      last_online_at = ?3,
      checked_at = ?4,
      payload = ?5
  `).bind(status, since, lastOnlineAt, now, payload).run();

  return row;
}

async function getDiscord(env) {
  const stored = await env.DB.prepare(
    "SELECT status, since, last_online_at, checked_at, payload FROM discord_presence WHERE id = 1"
  ).first();

  const age = stored ? Date.now() - new Date(stored.checked_at).getTime() : Infinity;

  if (stored && age < PRESENCE_MAX_AGE_SECONDS * 1000) {
    return json(presenceResponse(stored));
  }

  try {
    return json(presenceResponse(await refreshPresence(env)));
  } catch (error) {
    console.error("Discord failed:", error);

    // Lanyard is down - the last known state is better than nothing
    if (stored) return json({ ...presenceResponse(stored), stale: true });

    return json({ error: "Discord failed" }, 502);
  }
}

/* ------------------------------------------------------------------ */
/* Music archive                                                       */
/* ------------------------------------------------------------------ */

async function archiveTracks(env, tracks) {
  // Only inserts a play that isn't already archived, in one round trip
  const statements = [];

  for (const track of tracks) {
    if (!track.track_name || !track.played_at) continue;

    statements.push(
      env.DB.prepare(`
        INSERT INTO nowplaying_archive
        (track_name, artist, album_art, track_url, played_at)
        SELECT ?1, ?2, ?3, ?4, ?5
        WHERE NOT EXISTS (
          SELECT 1
          FROM nowplaying_archive
          WHERE track_name = ?1
          AND artist = ?2
          AND played_at = ?5
        )
      `).bind(track.track_name, track.artist, track.album_art, track.track_url, track.played_at)
    );
  }

  if (!statements.length) return 0;

  const results = await env.DB.batch(statements);

  return results.reduce((total, result) => total + (result.meta?.changes || 0), 0);
}

// Imports listens older than `before` (or the newest, if not set) and newer
// than `since`, a page at a time. Returns where it stopped if it ran out of
// pages before reaching `since`.
async function importListens(env, { since, before, pages }) {
  let maxTs = before;
  let inserted = 0;

  for (let page = 0; page < pages; page++) {
    const listens = await fetchListens(env, { count: LISTENS_PAGE_SIZE, maxTs });
    const fresh = listens.filter(listen => listen.uts > since);

    try {
      await fillCovers(env, fresh);
    } catch (error) {
      // Saving the plays matters more; the backfill adds covers later
      console.error("Covers for new plays failed:", error);
    }

    inserted += await archiveTracks(env, fresh);

    if (!listens.length || fresh.length < listens.length || listens.length < LISTENS_PAGE_SIZE) {
      return { inserted, pagesUsed: page + 1, stoppedAt: null };
    }

    maxTs = listens[listens.length - 1].uts;
  }

  return { inserted, pagesUsed: pages, stoppedAt: maxTs };
}

// Saves every ListenBrainz listen newer than the newest archived play. If
// there are more than one run can fetch, the gap that is left is saved and
// filled in on the following runs.
async function syncArchive(env) {
  const [newest, gap] = await Promise.all([
    env.DB.prepare("SELECT MAX(played_at) AS played_at FROM nowplaying_archive").first(),
    getState(env, "archive_gap")
  ]);

  const newestTs = newest?.played_at
    ? Math.floor(new Date(newest.played_at).getTime() / 1000)
    : 0;

  const latest = await importListens(env, {
    since: newestTs,
    pages: ARCHIVE_PAGES_PER_RUN
  });

  let inserted = latest.inserted;
  let nextGap = gap;

  if (latest.stoppedAt) {
    // Ran out of pages: an older gap is left (and takes over any older one,
    // which ends earlier on the timeline and is filled in after it)
    nextGap = { since: gap ? gap.since : newestTs, before: latest.stoppedAt };
  } else if (gap) {
    const pagesLeft = ARCHIVE_PAGES_PER_RUN - latest.pagesUsed;

    if (pagesLeft > 0) {
      const older = await importListens(env, {
        since: gap.since,
        before: gap.before,
        pages: pagesLeft
      });

      inserted += older.inserted;
      nextGap = older.stoppedAt ? { since: gap.since, before: older.stoppedAt } : null;
    }
  }

  await Promise.all([
    setState(env, "archive_gap", nextGap || null),
    setState(env, "archive_synced_at", new Date().toISOString())
  ]);

  return { inserted, caughtUp: !nextGap };
}

async function updateArchive(env) {
  try {
    const result = await syncArchive(env);

    return json({
      success: true,
      inserted: result.inserted,
      catching_up: !result.caughtUp
    });
  } catch (error) {
    console.error("Archive update failed:", error);
    return json({ success: false, error: "Music history unavailable" }, 502);
  }
}

function archiveSince(range) {
  if (range === "week") return new Date(Date.now() - 7 * DAY_MS).toISOString();
  if (range === "month") return new Date(Date.now() - 30 * DAY_MS).toISOString();
  return "";
}

async function getArchiveTop(url, env) {
  const since = archiveSince(url.searchParams.get("range"));

  if (url.searchParams.get("type") === "artists") {
    const artists = await env.DB.prepare(`
      SELECT
        artist,
        MAX(album_art) AS album_art,
        COUNT(*) AS plays
      FROM nowplaying_archive
      WHERE played_at >= ? AND artist != ''
      GROUP BY artist
      ORDER BY plays DESC, MAX(played_at) DESC
      LIMIT 10
    `).bind(since).all();

    return json(artists.results);
  }

  const tracks = await env.DB.prepare(`
    SELECT
      track_name,
      artist,
      MAX(album_art) AS album_art,
      MAX(track_url) AS track_url,
      COUNT(*) AS plays
    FROM nowplaying_archive
    WHERE played_at >= ?
    GROUP BY track_name, artist
    ORDER BY plays DESC, MAX(played_at) DESC
    LIMIT 10
  `).bind(since).all();

  return json(tracks.results);
}

async function getArchiveRecent(env) {
  const tracks = await env.DB.prepare(`
    SELECT track_name, artist, album_art, track_url, played_at
    FROM nowplaying_archive
    ORDER BY played_at DESC
    LIMIT 30
  `).all();

  return json(tracks.results);
}

async function getArchiveStats(env) {
  const [totals, syncedAt] = await Promise.all([
    env.DB.prepare(`
      SELECT
        COUNT(*) AS plays,
        COUNT(DISTINCT artist) AS artists,
        COUNT(DISTINCT track_name || '|' || artist) AS tracks,
        MIN(played_at) AS first_played_at
      FROM nowplaying_archive
    `).first(),
    getState(env, "archive_synced_at")
  ]);

  return json({
    plays: totals?.plays || 0,
    artists: totals?.artists || 0,
    tracks: totals?.tracks || 0,
    first_played_at: totals?.first_played_at || null,
    synced_at: syncedAt,
    catching_up: false
  });
}

/* ------------------------------------------------------------------ */
/* Home page music                                                     */
/* ------------------------------------------------------------------ */

async function getMusic(request, env, ctx) {
  const cache = caches.default;
  const cacheKey = cacheKeyFor(request, "/api/music", MUSIC_CACHE_SECONDS);

  const cached = await cache.match(cacheKey);
  if (cached) return fresh(cached);

  let nowPlaying = null;
  let recent = [];
  let failed = false;

  const [playingResult, recentResult] = await Promise.allSettled([
    fetchPlayingNow(env),
    fetchListens(env, { count: 6 })
  ]);

  if (playingResult.status === "fulfilled") {
    nowPlaying = playingResult.value;
  } else {
    failed = true;
    console.error("Playing now failed:", playingResult.reason);
  }

  if (recentResult.status === "fulfilled") {
    recent = recentResult.value.map(({ uts, ...track }) => track);
  } else {
    failed = true;
    console.error("Recent listens failed:", recentResult.reason);

    // Show the newest archived plays rather than an empty list
    const archived = await env.DB.prepare(`
      SELECT track_name, artist, album_art, track_url, played_at
      FROM nowplaying_archive
      ORDER BY played_at DESC
      LIMIT 6
    `).all();

    recent = archived.results;
  }

  // ListenBrainz can lag behind Spotify, so Discord's live Spotify
  // activity wins when there is one.
  const presence = await env.DB.prepare(
    "SELECT status, payload FROM discord_presence WHERE id = 1"
  ).first();

  if (presence && presence.status !== "offline") {
    try {
      const spotify = JSON.parse(presence.payload || "{}").spotify;
      if (spotify?.track_name) nowPlaying = spotify;
    } catch {
      // Keep the ListenBrainz answer
    }
  }

  try {
    await fillCovers(env, [nowPlaying, ...recent]);
  } catch (error) {
    console.error("Covers for home page failed:", error);
  }

  if (failed && !nowPlaying && !recent.length) {
    return json({ error: "Music history unavailable" }, 502);
  }

  // Browsers always ask again; only a complete answer is shared for 30s
  const response = json(
    { now_playing: nowPlaying, recent },
    200,
    { "Cache-Control": "no-store" }
  );

  if (!failed) {
    const shared = json(
      { now_playing: nowPlaying, recent },
      200,
      { "Cache-Control": `public, max-age=${MUSIC_CACHE_SECONDS}` }
    );

    ctx.waitUntil(cache.put(cacheKey, shared));
  }

  return response;
}

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */

async function handleApi(request, env, ctx, url) {
  const { pathname } = url;
  const { method } = request;

  if (pathname === "/api/mood") return getMood(request, env, ctx);

  await ensureSchema(env);

  if (pathname === "/api/guestbook") {
    if (method === "GET") return getGuestbook(env);
    if (method === "POST") return postGuestbook(request, env);
    return json({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
  }

  if (pathname === "/api/discord") return getDiscord(env);
  if (pathname === "/api/music") return getMusic(request, env, ctx);

  if (pathname === "/api/archive/update") return updateArchive(env);
  if (pathname === "/api/archive/top") return getArchiveTop(url, env);
  if (pathname === "/api/archive/recent") return getArchiveRecent(env);
  if (pathname === "/api/archive/stats") return getArchiveStats(env);

  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      try {
        const response = await handleApi(request, env, ctx, url);

        // Live data: browsers should always ask again
        if (!response.headers.has("Cache-Control")) {
          response.headers.set("Cache-Control", "no-store");
        }

        return response;
      } catch (error) {
        console.error("API error:", error);
        return json({ error: "Something went wrong" }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  },

  // Runs on the schedule in wrangler.toml, whether or not anyone is visiting:
  // every minute it records the Discord status, and every tenth minute it
  // saves new ListenBrainz plays to the music archive and fills in covers.
  async scheduled(controller, env, ctx) {
    await ensureSchema(env);

    const jobs = [
      refreshPresence(env).catch(error => console.error("Presence check failed:", error))
    ];

    if (new Date(controller.scheduledTime).getUTCMinutes() % 10 === 0) {
      jobs.push(
        syncArchive(env)
          .catch(error => console.error("Archive sync failed:", error))
          .then(() => backfillArchiveCovers(env))
          .catch(error => console.error("Cover backfill failed:", error))
      );
    }

    await Promise.all(jobs);
  }
};
