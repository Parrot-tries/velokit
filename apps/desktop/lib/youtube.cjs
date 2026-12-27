"use strict";

/**
 * Pure helpers for YouTube link validation and yt-dlp output handling.
 * Kept free of Electron imports so `node --test` can exercise them.
 */

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** Formats we can hand to Chromium's decodeAudioData without an ffmpeg step. */
const AUDIO_EXTENSIONS = ["m4a", "mp4", "webm", "opus", "ogg", "mp3", "aac", "wav"];

const MAX_DURATION_SEC = 900;
const MAX_FILE_BYTES = 120 * 1024 * 1024;

class YouTubeLinkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "YouTubeLinkError";
    this.code = code;
  }
}

/**
 * Accepts only https:// links on YouTube hosts and returns a normalised
 * watch URL. Rejects credentials, ports, other schemes and playlist-only URLs.
 */
function normalizeYouTubeUrl(raw) {
  if (typeof raw !== "string") {
    throw new YouTubeLinkError("INVALID_URL", "Paste a YouTube video link first.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new YouTubeLinkError("INVALID_URL", "Paste a YouTube video link first.");
  }
  if (trimmed.length > 2048) {
    throw new YouTubeLinkError("INVALID_URL", "That link is too long to be a YouTube video link.");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new YouTubeLinkError(
      "INVALID_URL",
      "That does not look like a link. Paste a youtube.com/watch?v=… or youtu.be/… link.",
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new YouTubeLinkError("INVALID_URL", "Only http and https YouTube links are accepted.");
  }
  if (parsed.username || parsed.password) {
    throw new YouTubeLinkError("INVALID_URL", "Links with embedded credentials are not accepted.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host)) {
    throw new YouTubeLinkError(
      "UNSUPPORTED_HOST",
      "Only YouTube links are supported: youtube.com, m.youtube.com, music.youtube.com or youtu.be.",
    );
  }

  let videoId = null;
  if (host === "youtu.be" || host === "www.youtu.be") {
    videoId = parsed.pathname.split("/").filter(Boolean)[0] || null;
  } else if (parsed.pathname === "/watch") {
    videoId = parsed.searchParams.get("v");
  } else {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if ((parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") && parts[1]) {
      videoId = parts[1];
    }
  }

  if (!videoId || !VIDEO_ID_PATTERN.test(videoId)) {
    throw new YouTubeLinkError(
      "INVALID_URL",
      "Paste a single video link such as https://www.youtube.com/watch?v=… or https://youtu.be/…",
    );
  }

  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

function buildYtDlpArgs(url, outputTemplate) {
  return [
    "--no-config",
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--no-part",
    "--write-info-json",
    "--restrict-filenames",
    `--max-filesize`,
    "120M",
    "--match-filter",
    `duration <= ${MAX_DURATION_SEC}`,
    "-f",
    "bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio[ext=webm]/bestaudio",
    "-o",
    outputTemplate,
    "--",
    url,
  ];
}

function mimeForExtension(ext) {
  switch (String(ext).toLowerCase()) {
    case "m4a":
    case "mp4":
      return "audio/mp4";
    case "webm":
      return "audio/webm";
    case "opus":
    case "ogg":
      return "audio/ogg";
    case "mp3":
      return "audio/mpeg";
    case "aac":
      return "audio/aac";
    case "wav":
      return "audio/wav";
    default:
      return "application/octet-stream";
  }
}

function findAudioFile(fileNames) {
  const pattern = new RegExp(`^audio\\.(${AUDIO_EXTENSIONS.join("|")})$`, "i");
  for (const name of fileNames) {
    const match = pattern.exec(name);
    if (match) return { name, ext: match[1].toLowerCase() };
  }
  return null;
}

/** yt-dlp info JSON -> the small metadata object the renderer needs. */
function metadataFromInfo(info, fallbackTitle) {
  const clean = (value, max) => {
    const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    return text.slice(0, max);
  };
  const title = clean(info && (info.track || info.title), 160) || clean(fallbackTitle, 160) || "YouTube import";
  const artist = clean(info && (info.artist || info.creator || info.uploader || info.channel), 160) || "YouTube";
  const rawDuration = info && Number(info.duration);
  const durationSec =
    Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration * 1000) / 1000 : 0;
  return { title, artist, durationSec };
}

/** Turns yt-dlp stderr into one readable line for the app. */
function describeYtDlpFailure(stderr, exitCode) {
  const text = String(stderr || "");
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = [...lines].reverse().find((line) => /^ERROR:/i.test(line)) || lines[lines.length - 1] || "";
  const lower = errorLine.toLowerCase();
  if (lower.includes("private video")) {
    return "That video is private, so its audio cannot be fetched.";
  }
  if (lower.includes("sign in") || lower.includes("login") || lower.includes("bot")) {
    return "YouTube asked for a sign-in or bot check for this link. Try another public video, or retry in a few minutes.";
  }
  if (lower.includes("not available") || lower.includes("unavailable")) {
    return "That video is not available in your region or has been removed.";
  }
  if (lower.includes("age") && lower.includes("confirm")) {
    return "That video is age-restricted; YouTube will not serve it without a signed-in account.";
  }
  if (lower.includes("duration") && lower.includes("match filter")) {
    return `That video is longer than ${MAX_DURATION_SEC / 60} minutes. Trim or choose a shorter clip.`;
  }
  if (lower.includes("max-filesize") || lower.includes("larger than max")) {
    return "That audio file is larger than the 120 MB import limit.";
  }
  if (lower.includes("unsupported url")) {
    return "yt-dlp did not recognise that link as a YouTube video.";
  }
  const cleaned = errorLine.replace(/^ERROR:\s*/i, "").slice(0, 220);
  return cleaned
    ? `yt-dlp failed (exit ${exitCode}): ${cleaned}`
    : `yt-dlp failed with exit code ${exitCode}.`;
}

module.exports = {
  AUDIO_EXTENSIONS,
  MAX_DURATION_SEC,
  MAX_FILE_BYTES,
  YouTubeLinkError,
  buildYtDlpArgs,
  describeYtDlpFailure,
  findAudioFile,
  metadataFromInfo,
  mimeForExtension,
  normalizeYouTubeUrl,
};
