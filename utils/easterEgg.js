const crypto = require("crypto");
const { useMainPlayer, useQueue } = require("discord-player");
const { ChannelType } = require("discord.js");
const fs = require("fs");
const path = require("path");
const { logInfo } = require("./logger");
const { sleep, waitForPlaying } = require("./time");

const DATE_GETTERS = {
  year: (d) => d.getFullYear(),
  month: (d) => d.getMonth() + 1,
  day: (d) => d.getDate(),
  hour: (d) => d.getHours(),
  minute: (d) => d.getMinutes()
};

function createDateTrigger(dateStr) {
  const req = {};
  const parts = dateStr.trim().split(/\s+/);

  parts.forEach((part) => {
    const vals = part.split(/[:-]/).map(Number);

    if (part.includes(":")) {
      [req.hour, req.minute] = vals;
    } else if (part.includes("-")) {
      if (vals.length === 3) [req.year, req.month, req.day] = vals;
      else [req.month, req.day] = vals;
    } else {
      const v = Number(part);
      if (!isNaN(v)) {
        if (req.day !== undefined) {
          req.hour = v;
        } else {
          req[v > 31 ? "year" : "day"] = v;
        }
      }
    }
  });

  return (date) => {
    return Object.keys(req).every((key) => {
      if (req[key] === undefined) return true;
      return DATE_GETTERS[key](date) === req[key];
    });
  };
}

function loadEvents() {
  if (process.argv.includes("load")) return [];

  const configPath = path.join(__dirname, "../easter_eggs.js");

  if (!fs.existsSync(configPath)) {
    logInfo("[EasterEgg] Configuration file 'easter_eggs.js' not found.");
    return [];
  }

  try {
    const config = require(configPath);
    if (!config?.guilds || typeof config.guilds !== "object") return [];

    const isDev = process.argv.includes("dev");
    const guildIdDev = config.guildIdDev;

    return Object.entries(config.guilds)
      .flatMap(([guildId, events]) =>
        Array.isArray(events)
          ? events.map((e) => ({
            ...e,
            targetGuildId: isDev && guildIdDev ? guildIdDev : guildId
          }))
          : []
      )
      .filter(
        (e) =>
          e.date &&
          e.message &&
          Array.isArray(e.videos) &&
          e.videos.length > 0 &&
          e.targetGuildId
      )
      .map((e) => ({
        id: e.id || "UNKNOWN_EVENT",
        guildId: e.targetGuildId,
        blockingMessage: e.message,
        trigger: createDateTrigger(e.date),
        action: async (client, activeEventInstance) => {
          await runAudioLoop(
            client,
            e.targetGuildId,
            e.videos,
            activeEventInstance.instanceId
          );
        }
      }));
  } catch (err) {
    logInfo("[EasterEgg] Error loading 'easter_eggs.js'", err);
    return [];
  }
}

const EVENTS = loadEvents();

if (EVENTS.length > 0) {
  logInfo(`[EasterEgg] Loaded ${EVENTS.length} events.`);
}

async function checkEasterEggs(client) {
  const now = new Date();
  const localTime = new Date(
    now.toLocaleString("en-US", { timeZone: "Europe/Warsaw" })
  );

  const activeEvent = EVENTS.find((e) => e.trigger(localTime));

  if (activeEvent) {
    if (
      !client.activeEasterEgg ||
      client.activeEasterEgg.id !== activeEvent.id
    ) {
      const instanceId = crypto.randomUUID();

      client.activeEasterEgg = {
        ...activeEvent,
        instanceId: instanceId
      };

      logInfo(
        "[EasterEgg] Event activated: " +
          `${activeEvent.id} (Instance: ${instanceId})`
      );

      activeEvent.action(client, client.activeEasterEgg).catch((err) => {
        logInfo(`[EasterEgg] Error in event ${activeEvent.id}`, err);
      });
    }
  } else {
    client.activeEasterEgg = null;
  }
}

function isInstanceActive(client, instanceId) {
  return client.activeEasterEgg?.instanceId === instanceId;
}

function getShuffledTracks(videoList) {
  const shuffledTracks = [...videoList];

  for (let i = shuffledTracks.length - 1; i > 0; i--) {
    const randomIndex = Math.floor(Math.random() * (i + 1));
    [shuffledTracks[i], shuffledTracks[randomIndex]] = [
      shuffledTracks[randomIndex],
      shuffledTracks[i]
    ];
  }

  return shuffledTracks;
}

function safeCleanupQueue(queue, client, instanceId) {
  if (!queue) return;
  try {
    if (
      isInstanceActive(client, instanceId) ||
      client.activeEasterEgg === null
    ) {
      queue.delete();
    } else {
      logInfo(
        `[EasterEgg] Instance changed (Old: ${instanceId}, ` +
          `Current: ${client.activeEasterEgg?.instanceId}). ` +
          "Skipping queue deletion."
      );
    }
  } catch (err) {
    logInfo(
      `[EasterEgg] Error during queue cleanup for instance: ${instanceId}`,
      err
    );
  }
}

async function playTrackInChannel(
  client,
  player,
  guild,
  channel,
  trackUrl,
  instanceId
) {
  const MAX_RETRIES = 3;
  let attempts = 0;
  let success = false;

  while (attempts < MAX_RETRIES && !success) {
    attempts++;
    let queue;

    try {
      if (!isInstanceActive(client, instanceId)) return;

      logInfo(
        `[EasterEgg] [Instance: ${instanceId}] Joining #${channel.name} ` +
          `(Attempt ${attempts}/${MAX_RETRIES})`
      );

      const existingQueue = useQueue(guild.id);
      safeCleanupQueue(existingQueue, client, instanceId);

      queue = player.nodes.create(guild, {
        leaveOnEnd: false,
        leaveOnStop: false,
        leaveOnEmpty: false,
        pauseOnEmpty: false,
        metadata: {
          channel: channel,
          isEasterEgg: true,
          statusMessage: null
        }
      });

      const searchResult = await player.search(trackUrl, {
        requestedBy: client.user
      });

      if (!searchResult || !searchResult.tracks.length) {
        logInfo(`[EasterEgg] Track not found: ${trackUrl}`);
        safeCleanupQueue(queue, client, instanceId);
        await sleep(1000);
        continue;
      }

      const track = searchResult.tracks[0];
      const durationMs = track.durationMS || 10000;

      if (!queue.connection) await queue.connect(channel);
      queue.addTrack(track);

      await queue.node.play();

      const isPlaying = await waitForPlaying(queue);

      if (!isPlaying) {
        throw new Error("Track failed to start playing within expected time.");
      }

      const finishAt = new Date(Date.now() + durationMs).toLocaleTimeString(
        "pl-PL",
        {
          timeZone: "Europe/Warsaw",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit"
        }
      );

      logInfo(`[EasterEgg] Track started! Estimated finish time: ${finishAt}.`);
      success = true;

      await sleep(durationMs + 1000);
      safeCleanupQueue(queue, client, instanceId);
    } catch (error) {
      logInfo(
        `[EasterEgg] Error processing channel #${channel.name} ` +
          `(Attempt ${attempts})`,
        error.message
      );
      safeCleanupQueue(queue, client, instanceId);

      if (attempts >= MAX_RETRIES) {
        logInfo(
          `[EasterEgg] Giving up on #${channel.name} after ` +
            `${MAX_RETRIES} attempts.`
        );
        await sleep(1000);
      } else {
        await sleep(2000);
      }
    }
  }
}

async function runAudioLoop(client, targetGuildId, videoList, instanceId) {
  const player = useMainPlayer();
  let shuffledTracks = getShuffledTracks(videoList);
  let trackIndex = 0;

  while (isInstanceActive(client, instanceId)) {
    const guild = client.guilds.cache.get(targetGuildId);

    if (!guild) {
      logInfo(`[EasterEgg] Guild ${targetGuildId} not found`);
      await sleep(10000);
      continue;
    }

    const voiceChannels = guild.channels.cache
      .filter(
        (c) =>
          c.type === ChannelType.GuildVoice &&
          c.permissionsFor(client.user).has("ViewChannel") &&
          c.permissionsFor(client.user).has("Connect") &&
          c.permissionsFor(client.user).has("Speak")
      )
      .sort((a, b) => a.position - b.position);

    if (!voiceChannels.size) {
      logInfo(
        `[EasterEgg] No accessible voice channels in guild ${targetGuildId}`
      );
      await sleep(10000);
      continue;
    }

    for (const [, channel] of voiceChannels) {
      if (!isInstanceActive(client, instanceId)) break;

      const currentTrackUrl = shuffledTracks[trackIndex];
      trackIndex++;

      if (trackIndex >= shuffledTracks.length) {
        shuffledTracks = getShuffledTracks(videoList);
        trackIndex = 0;
      }

      await playTrackInChannel(
        client,
        player,
        guild,
        channel,
        currentTrackUrl,
        instanceId
      );
      await sleep(1000);
    }
  }

  logInfo(`[EasterEgg] Loop terminated for instance: ${instanceId}`);
}

module.exports = { checkEasterEggs };
