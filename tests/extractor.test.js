const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createFFmpegStream } = require("discord-player");
const {
  TEST_IDS,
  TEST_QUERIES,
  TEST_URLS,
  createTestPlayer
} = require("./factories");

let extractor;
let player;

test.before(async () => {
  const setup = await createTestPlayer();
  player = setup.player;
  extractor = player.extractors.get(TEST_IDS.EXTRACTOR_ID);
});

function assertValidTrack(track) {
  assert.ok(track);
  assert.ok(track.title);
  assert.ok(track.url);
  assert.ok(track.duration);
  assert.notEqual(track.duration, "0:00");
}

function assertValidPlaylist(result) {
  assert.ok(result);
  assert.ok(result.hasPlaylist());
  assert.ok(result.playlist);
  assert.ok(result.playlist.title);
  assert.ok(result.playlist.tracks.length > 0);
}

async function assertValidStream(track) {
  const stream = await track.extractor.stream(track);
  assert.ok(stream);
  if (typeof stream === "string") {
    assert.ok(stream.startsWith("https://"));
  } else {
    assert.equal(typeof stream.pipe, "function");
  }
  return stream;
}

test(
  "YouTubeExtractor - initialization and registration",
  { concurrency: true },
  () => {
    assert.ok(extractor);
    assert.equal(extractor.identifier, TEST_IDS.EXTRACTOR_ID);
  }
);

test("YouTubeExtractor - query validation", { concurrency: true }, async () => {
  const validQueries = [
    TEST_URLS.VIDEO_URL,
    TEST_URLS.VIDEO_SHORT_URL,
    TEST_QUERIES.SEARCH_QUERY,
    TEST_QUERIES.YT_SEARCH_QUERY,
    "ytvideo: The Weeknd",
    "general: The Weeknd",
    TEST_URLS.PLAYLIST_URL,
    TEST_QUERIES.YT_PLAYLIST_QUERY,
    TEST_URLS.MIX_URL
  ];

  for (const query of validQueries) {
    assert.equal(await extractor.validate(query), true);
  }
  assert.equal(
    await extractor.validate(TEST_URLS.INVALID_URL, TEST_URLS.INVALID_URL),
    false
  );
});

test(
  "YouTubeExtractor - track search and metadata",
  { concurrency: true },
  async () => {
    const result = await player.search(TEST_QUERIES.SEARCH_QUERY);
    assert.ok(result?.tracks.length > 0);
    assertValidTrack(result.tracks[0]);
    assert.equal(result.tracks[0].source, "youtube");
  }
);

test(
  "YouTubeExtractor - general video search mode",
  { concurrency: true },
  async () => {
    const result = await player.search("ytvideo: The Weeknd - Blinding Lights");
    assert.ok(result?.tracks.length > 0);
    assertValidTrack(result.tracks[0]);
    assert.equal(result.tracks[0].source, "youtube");
  }
);

test(
  "YouTubeExtractor - direct video URL lookup",
  { concurrency: true },
  async () => {
    const result = await player.search(TEST_URLS.VIDEO_URL);
    assert.ok(result?.tracks.length > 0);
    assert.equal(result.tracks[0].url, TEST_URLS.CANONICAL_VIDEO_URL);
    assertValidTrack(result.tracks[0]);
  }
);

test("YouTubeExtractor - non-music video stream", async () => {
  const result = await player.search(TEST_URLS.NON_MUSIC_VIDEO_URL);
  assert.ok(result?.tracks.length > 0);
  assertValidTrack(result.tracks[0]);

  const stream = await assertValidStream(result.tracks[0]);
  const transcoder = createFFmpegStream(stream, {
    fmt: "s16le",
    seek: 0
  });
  assert.ok(transcoder);

  const receivedChunk = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Stream chunk timeout"));
    }, 45000);

    transcoder.once("data", (chunk) => {
      clearTimeout(timeout);
      resolve(chunk);
    });

    transcoder.once("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });

  assert.ok(receivedChunk.length > 0);
  if (!transcoder.destroyed) {
    transcoder.destroy();
  }
});

test(
  "YouTubeExtractor - mix URL resolves single video without mix option",
  { concurrency: true },
  async () => {
    const result = await player.search(TEST_URLS.MIX_URL);
    assert.equal(result.hasPlaylist(), false);
    assert.equal(result.tracks.length, 1);
    assert.equal(
      result.tracks[0].url,
      `https://youtube.com/watch?v=${TEST_IDS.MIX_VIDEO_ID}`
    );
    assertValidTrack(result.tracks[0]);
  }
);

test(
  "YouTubeExtractor - mix and radio playlist URL resolution with mix option",
  { concurrency: true },
  async () => {
    const result = await player.search(TEST_URLS.MIX_URL, {
      ignoreCache: true,
      requestOptions: { mix: true }
    });
    assertValidPlaylist(result);
    assertValidTrack(result.playlist.tracks[0]);
  }
);

test(
  "YouTubeExtractor - non-PL playlist URL without video ID is ignored",
  { concurrency: true },
  async () => {
    const nonPlUrl =
      "https://www.youtube.com/playlist?" + `list=RD${TEST_IDS.VIDEO_ID}`;
    const result = await player.search(nonPlUrl);
    assert.equal(result.hasPlaylist(), false);
    assert.equal(result.tracks.length, 0);
  }
);

test(
  "YouTubeExtractor - playlist search and extraction",
  { concurrency: true },
  async () => {
    const result = await player.search(TEST_URLS.PLAYLIST_URL);
    assertValidPlaylist(result);
    assertValidTrack(result.playlist.tracks[0]);
  }
);

test("YouTubeExtractor - audio streaming and seek", async () => {
  const result = await player.search(TEST_QUERIES.SEARCH_QUERY);
  assert.ok(result.tracks.length > 0);

  const stream = await assertValidStream(result.tracks[0]);
  const transcoder = createFFmpegStream(stream, {
    fmt: "s16le",
    seek: 0
  });
  assert.ok(transcoder);

  const receivedChunk = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Stream chunk timeout"));
    }, 45000);

    transcoder.once("data", (chunk) => {
      clearTimeout(timeout);
      resolve(chunk);
    });

    transcoder.once("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });

  assert.ok(receivedChunk.length > 0);
  if (!transcoder.destroyed) {
    transcoder.destroy();
  }
});

test("YouTubeExtractor - cache reset and reinitialization", async () => {
  const cacheDir =
    process.env.CACHE_DIR ||
    (process.platform === "win32"
      ? path.join(os.tmpdir(), "musicbro")
      : "/tmp/musicbro");
  await fs.promises.mkdir(cacheDir, { recursive: true });
  const dummyFile = path.join(cacheDir, "test_stale_cache.tmp");
  await fs.promises.writeFile(dummyFile, "stale_data");
  assert.equal(fs.existsSync(dummyFile), true);

  await extractor.resetCache();

  assert.equal(fs.existsSync(dummyFile), false);
  const cacheFiles = await fs.promises.readdir(cacheDir);
  assert.ok(cacheFiles.length > 0);
  assert.ok(extractor);
  const isValid = await extractor.validate(TEST_URLS.VIDEO_URL, "youtube");
  assert.equal(isValid, true);
});

test(
  "patchFFmpegStream - ensures FFmpeg implements _write and _final",
  { concurrency: true },
  () => {
    const { FFmpeg } = require("@discord-player/ffmpeg");
    const { patchFFmpegStream } = require("../extractors/helpers");
    patchFFmpegStream();
    assert.equal(typeof FFmpeg.prototype._write, "function");
    assert.equal(typeof FFmpeg.prototype._final, "function");
  }
);

test("clearPoTokenCache - resets minter cache without errors", () => {
  const { clearPoTokenCache } = require("../extractors/tokenGenerator");
  assert.equal(typeof clearPoTokenCache, "function");
  clearPoTokenCache();
});

test("YouTubeExtractor - handles age-restricted as unplayable", async () => {
  const track = {
    title: "Szmitek mix BUDOWA",
    url: "https://youtube.com/watch?v=fCbaKnTLqf8",
    errorAttempts: 0
  };

  await assert.rejects(
    async () => {
      await extractor.stream(track);
    },
    (err) => {
      assert.equal(track.unplayableStatus, "LOGIN_REQUIRED");
      assert.ok(track.unplayableReason);
      assert.ok(
        err.message.includes("Sign in") ||
          err.message.includes("unplayable") ||
          err.message.includes("No suitable audio")
      );
      return true;
    }
  );
});

test("YouTubeExtractor - delays consecutive unplayable tracks", async () => {
  extractor.constructor.cooldownMs = 150;
  extractor.constructor.resetUnplayableCooldown();

  const track1 = {
    title: "Szmitek mix BUDOWA",
    url: "https://youtube.com/watch?v=fCbaKnTLqf8",
    errorAttempts: 0
  };
  const track2 = {
    title: "Szmitek mix BUDOWA",
    url: "https://youtube.com/watch?v=fCbaKnTLqf8",
    errorAttempts: 0
  };

  const start = Date.now();
  await assert.rejects(async () => extractor.stream(track1));
  await assert.rejects(async () => extractor.stream(track2));
  const duration = Date.now() - start;

  extractor.constructor.cooldownMs = 0;
  extractor.constructor.resetUnplayableCooldown();
  assert.ok(duration >= 130);
});
