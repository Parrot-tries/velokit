"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_DURATION_SEC,
  buildYtDlpArgs,
  describeYtDlpFailure,
  findAudioFile,
  metadataFromInfo,
  mimeForExtension,
  normalizeYouTubeUrl,
} = require("../lib/youtube.cjs");

test("normalizeYouTubeUrl accepts common video link shapes", () => {
  const cases = [
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s&list=PL123", "dQw4w9WgXcQ"],
    ["https://youtu.be/dQw4w9WgXcQ?si=abc", "dQw4w9WgXcQ"],
    ["https://m.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://music.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/live/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["  https://www.youtube.com/embed/dQw4w9WgXcQ  ", "dQw4w9WgXcQ"],
  ];
  for (const [input, expectedId] of cases) {
    const result = normalizeYouTubeUrl(input);
    assert.equal(result.videoId, expectedId);
    assert.equal(result.canonicalUrl, `https://www.youtube.com/watch?v=${expectedId}`);
  }
});

test("normalizeYouTubeUrl rejects anything that is not a single YouTube video", () => {
  const bad = [
    "",
    "   ",
    "not a url",
    "javascript:alert(1)",
    "file:///C:/video.mp4",
    "https://vimeo.com/123456",
    "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
    "https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/playlist?list=PL123",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/@channel",
    "https://youtu.be/",
    `https://www.youtube.com/watch?v=${"a".repeat(12)}`,
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&" + "x".repeat(2100),
  ];
  for (const input of bad) {
    assert.throws(() => normalizeYouTubeUrl(input), { name: "YouTubeLinkError" }, input.slice(0, 60));
  }
});

test("buildYtDlpArgs always pins safety flags and passes the URL after --", () => {
  const args = buildYtDlpArgs("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "C:/tmp/audio.%(ext)s");
  assert.ok(args.includes("--no-config"));
  assert.ok(args.includes("--no-playlist"));
  assert.ok(args.includes("--no-part"));
  assert.ok(args.includes("--write-info-json"));
  assert.ok(args.includes(`duration <= ${MAX_DURATION_SEC}`));
  assert.equal(args[args.length - 2], "--");
  assert.equal(args[args.length - 1], "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.ok(args.includes("bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio[ext=webm]/bestaudio"));
});

test("findAudioFile picks the downloaded audio and ignores the info json", () => {
  assert.deepEqual(findAudioFile(["audio.info.json", "audio.m4a"]), { name: "audio.m4a", ext: "m4a" });
  assert.deepEqual(findAudioFile(["audio.webm", "audio.info.json"]), { name: "audio.webm", ext: "webm" });
  assert.equal(findAudioFile(["audio.info.json", "audio.part"]), null);
  assert.equal(findAudioFile([]), null);
});

test("mimeForExtension maps decodable container types", () => {
  assert.equal(mimeForExtension("m4a"), "audio/mp4");
  assert.equal(mimeForExtension("WEBM"), "audio/webm");
  assert.equal(mimeForExtension("opus"), "audio/ogg");
  assert.equal(mimeForExtension("mp3"), "audio/mpeg");
  assert.equal(mimeForExtension("weird"), "application/octet-stream");
});

test("metadataFromInfo clamps long fields and falls back cleanly", () => {
  const full = metadataFromInfo(
    { track: "  Song\n Title  ", artist: "Artist", duration: 123.4567 },
    "Fallback",
  );
  assert.deepEqual(full, { title: "Song Title", artist: "Artist", durationSec: 123.457 });

  const fallback = metadataFromInfo({ title: "", uploader: "Channel" }, "YouTube import");
  assert.deepEqual(fallback, { title: "YouTube import", artist: "Channel", durationSec: 0 });

  const long = metadataFromInfo({ title: "x".repeat(400) }, "fallback");
  assert.equal(long.title.length, 160);
  assert.equal(long.artist, "YouTube");
});

test("describeYtDlpFailure turns common yt-dlp errors into plain guidance", () => {
  assert.match(
    describeYtDlpFailure("ERROR: Sign in to confirm you're not a bot", 1),
    /sign-in or bot check/i,
  );
  assert.match(describeYtDlpFailure("ERROR: Private video. Sign in", 1), /private/i);
  assert.match(describeYtDlpFailure("ERROR: Video unavailable", 1), /not available/i);
  assert.match(describeYtDlpFailure("ERROR: Unsupported URL: https://x", 1), /did not recognise/i);
  const generic = describeYtDlpFailure("ERROR: something odd happened\n", 2);
  assert.match(generic, /exit 2/);
  assert.match(generic, /something odd happened/);
  assert.match(describeYtDlpFailure("", 7), /exit code 7/);
});
