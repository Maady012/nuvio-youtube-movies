const http = require("http");
const url = require("url");
const { execFile } = require("child_process");
const path = require("path");

const PORT = process.env.PORT || 8767;
const YOUTUBE_API_KEY = (process.env.YOUTUBE_API_KEY || "").trim();
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`;
const YTDLP_BIN = path.join(__dirname, "yt-dlp");

const MANIFEST = {
  id: "org.nuvio.youtubemovies",
  version: "1.0.0",
  name: "YouTube Full Movies",
  description: "Finds full-length (60m+) HD movies on YouTube by IMDb ID",
  resources: ["stream"],
  types: ["movie"],
  idPrefixes: ["tt"],
  catalogs: []
};

function parseDurationSeconds(text) {
  if (!text) return 0;
  const parts = text.split(":").map(Number);
  if (parts.some(isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

async function getMovieMeta(imdbId) {
  try {
    const r = await fetch(`https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`, {
      signal: AbortSignal.timeout(5000)
    });
    if (!r.ok) return null;
    const data = await r.json();
    const m = data.meta;
    if (!m || !m.name) return null;
    return { name: m.name, year: m.releaseInfo ? String(m.releaseInfo).slice(0, 4) : "" };
  } catch {
    return null;
  }
}

async function searchYouTubeFullMovies(query, movieName) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/([a-z])\1+/g, "$1");
  if (YOUTUBE_API_KEY) {
    const apiUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoDuration=long&maxResults=10&q=${encodeURIComponent(query)}&key=${YOUTUBE_API_KEY}`;
    const r = await fetch(apiUrl, { signal: AbortSignal.timeout(8000) });
    const data = await r.json();
    const streams = [];
    for (const item of data.items || []) {
      const vid = item.id?.videoId;
      const title = item.snippet?.title || "";
      const tl = title.toLowerCase();
      if (!vid || !norm(tl).includes(norm(movieName))) continue;
      if (/\b(trailer|teaser|review|reaction|making|interview|explained|songs)\b/.test(tl)) continue;
      streams.push({
        name: "YouTube HD",
        title: `${title}\n📺 ${item.snippet?.channelTitle || "YouTube"}`,
        url: `${PUBLIC_URL}/play/${vid}`
      });
      if (streams.length >= 5) break;
    }
    return streams;
  }
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIYAg%3D%3D`;
  const r = await fetch(searchUrl, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9"
    },
    signal: AbortSignal.timeout(8000)
  });
  const html = await r.text();
  const match = html.match(/var ytInitialData = (\{.+?\});<\/script>/);
  if (!match) return [];

  const data = JSON.parse(match[1]);
  const contents =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

  const streams = [];
  for (const section of contents) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const v = item.videoRenderer;
      if (!v || !v.videoId) continue;
      const title = v.title?.runs?.[0]?.text || "";
      const tl = title.toLowerCase();
      const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/([a-z])\1+/g, "$1");
      if (!norm(tl).includes(norm(movieName))) continue;
      if (/\b(trailer|teaser|review|reaction|making|interview|explained|songs)\b/.test(tl)) continue;
      const durText = v.lengthText?.simpleText || "";
      const secs = parseDurationSeconds(durText);
      if (secs < 3600) continue; // Only full movies (>= 60 mins)
      const channel = v.ownerText?.runs?.[0]?.text || "YouTube";
      streams.push({
        name: "YouTube HD",
        title: `${title}\n⏱ ${durText} • ${channel}`,
        url: `${PUBLIC_URL}/play/${v.videoId}`
      });
      if (streams.length >= 5) return streams;
    }
  }
  return streams;
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathName = parsed.pathname.replace(/\/+$/, "") || "/";

  if (pathName === "/health") return sendJson(res, { status: "ok" });
  if (pathName === "/manifest.json") return sendJson(res, MANIFEST);

  if (pathName.startsWith("/play/")) {
    const vid = pathName.slice("/play/".length).replace(/[^a-zA-Z0-9_-]/g, "");
    if (!vid) return sendJson(res, { error: "Invalid ID" }, 400);
    const piped = ["https://pipedapi.kavin.rocks", "https://pipedapi.tokhmi.xyz", "https://pipedapi.moomoo.me"];
    for (const host of piped) {
      try {
        const r = await fetch(`${host}/streams/${vid}`, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) continue;
        const d = await r.json();
        const mp4 = (d.videoStreams || []).find(s => !s.videoOnly && s.url) || (d.hls ? { url: d.hls } : null);
        if (mp4 && mp4.url) {
          res.writeHead(302, { Location: mp4.url, "Access-Control-Allow-Origin": "*" });
          return res.end();
        }
      } catch (_) {}
    }
    return execFile(
      YTDLP_BIN,
      ["-f", "best[ext=mp4]/best", "-g", `https://www.youtube.com/watch?v=${vid}`],
      { timeout: 15000 },
      (err, stdout) => {
        const streamUrl = (stdout || "").trim().split("\n")[0];
        if (err || !streamUrl) {
          return sendJson(res, { error: "Could not resolve stream" }, 502);
        }
        res.writeHead(302, { Location: streamUrl, "Access-Control-Allow-Origin": "*" });
        res.end();
      }
    );
  }

  if (pathName.startsWith("/stream/movie/") && pathName.endsWith(".json")) {
    const imdbId = pathName.slice("/stream/movie/".length, -".json".length).split(":")[0];
    const meta = await getMovieMeta(imdbId);
    if (!meta) return sendJson(res, { streams: [] });
    const query = `${meta.name} ${meta.year} full movie`.trim();
    const streams = await searchYouTubeFullMovies(query, meta.name).catch(() => []);
    return sendJson(res, { streams });
  }

  sendJson(res, { error: "Not found" }, 404);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[*] YouTube Full Movies Addon listening on port ${PORT}`);
});
