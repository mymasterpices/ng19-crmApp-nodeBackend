import express from "express";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { XMLParser } from "fast-xml-parser";

const router = express.Router();

const VIDEO_MIME = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
};
const extOf = (name) => name.slice(name.lastIndexOf(".")).toLowerCase();

// Read .env lazily (ES module imports run before dotenv loads)
const nc = () => ({
  base: process.env.NC_URL.replace(/\/+$/, ""),
  user: process.env.NC_USER,
  auth:
    "Basic " +
    Buffer.from(
      `${process.env.NC_USER}:${process.env.NC_APP_PASSWORD}`,
    ).toString("base64"),
});

// ---------- Signed stream links (a <video> tag can't send your auth header) ----------
const sign = (body) =>
  crypto
    .createHmac("sha256", process.env.MEDIA_TOKEN_SECRET)
    .update(body)
    .digest("base64url");

function makeToken(filePath) {
  const body = Buffer.from(
    JSON.stringify({ p: filePath, e: Date.now() + 6 * 3600 * 1000 }),
  ).toString("base64url");
  return `${body}.${sign(body)}`;
}

function readToken(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig || sig !== sign(body)) return null;
  const data = JSON.parse(Buffer.from(body, "base64url").toString());
  return data.e > Date.now() ? data.p : null;
}

// ---------- Nextcloud server-side SEARCH across all folders ----------
const parser = new XMLParser({
  removeNSPrefix: true,
  isArray: (n) => n === "response" || n === "propstat",
});
const cache = new Map(); // tag -> { at, videos }

async function searchVideos(tag) {
  const hit = cache.get(tag.toLowerCase());
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.videos;

  const { base, user, auth } = nc();
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<d:searchrequest xmlns:d="DAV:">
  <d:basicsearch>
    <d:select><d:prop><d:displayname/><d:getcontentlength/></d:prop></d:select>
    <d:from><d:scope><d:href>/files/${user}</d:href><d:depth>infinity</d:depth></d:scope></d:from>
    <d:where><d:like><d:prop><d:displayname/></d:prop><d:literal>%${tag}%</d:literal></d:like></d:where>
    <d:orderby/>
  </d:basicsearch>
</d:searchrequest>`;

  const res = await fetch(`${base}/remote.php/dav/`, {
    method: "SEARCH",
    headers: { Authorization: auth, "Content-Type": "text/xml" },
    body,
  });
  if (res.status !== 207)
    throw new Error(`Nextcloud SEARCH failed: HTTP ${res.status}`);

  const prefix = `/remote.php/dav/files/${user}`;
  // tag must be a whole word in the file name: JL1234_front.mp4 yes, JL12345.mp4 no
  const wholeWord = new RegExp(
    `(^|[^a-z0-9])${tag.toLowerCase()}([^a-z0-9.]|\\.[^.]+$)`,
  );

  const responses = parser.parse(await res.text()).multistatus?.response ?? [];
  const videos = responses
    .map((r) => decodeURIComponent(r.href))
    .filter((href) => href.includes(prefix) && !href.endsWith("/"))
    .map((href) => href.slice(href.indexOf(prefix) + prefix.length))
    .filter((p) => {
      const name = p.split("/").pop();
      return VIDEO_MIME[extOf(name)] && wholeWord.test(name.toLowerCase());
    });

  cache.set(tag.toLowerCase(), { at: Date.now(), videos });
  return videos;
}

// GET /api/products/:tagNumber/videos
router.get("/products/:tagNumber/videos", async (req, res) => {
  const tag = req.params.tagNumber.trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(tag))
    return res.status(400).json({ message: "Invalid tag number" });

  try {
    const paths = await searchVideos(tag);
    const videos = paths.map((p) => ({
      type: "video",
      title: p.split("/").pop(),
      url: `${req.baseUrl}/media/stream?t=${makeToken(p)}`,
    }));
    res.json({ tagNumber: tag, videos });
  } catch (err) {
    console.error("Nextcloud search error:", err.message);
    res.status(502).json({ message: "Failed to fetch videos from Nextcloud" });
  }
});

// GET /api/media/stream?t=...   (forwards Range so seeking works)
router.get("/media/stream", async (req, res) => {
  const filePath = readToken(req.query.t);
  if (!filePath)
    return res.status(403).json({ message: "Invalid or expired link" });

  const { base, user, auth } = nc();
  const abort = new AbortController();
  res.on("close", () => abort.abort());

  try {
    const url = `${base}/remote.php/dav/files/${encodeURIComponent(user)}${filePath.split("/").map(encodeURIComponent).join("/")}`;
    const up = await fetch(url, {
      headers: {
        Authorization: auth,
        ...(req.headers.range && { Range: req.headers.range }),
      },
      signal: abort.signal,
    });
    if (up.status !== 200 && up.status !== 206)
      return res.sendStatus(up.status === 404 ? 404 : 502);

    res.status(up.status);
    for (const h of ["content-length", "content-range"]) {
      if (up.headers.get(h)) res.setHeader(h, up.headers.get(h));
    }
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", VIDEO_MIME[extOf(filePath)]);

    await pipeline(Readable.fromWeb(up.body), res);
  } catch (err) {
    if (!abort.signal.aborted) console.error("Stream error:", err.message);
  }
});

export default router;
