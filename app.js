import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import mediaTags from "jsmediatags/dist/jsmediatags.min.js";

(() => {
  "use strict";

  const isDesktopApp = "__TAURI_INTERNALS__" in window;
  const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent;
  const isWindowsDesktop = isDesktopApp && /windows|win32|win64/i.test(platform);
  window.jsmediatags = mediaTags;
  const deck = [document.querySelector("#audio"), document.querySelector("#audio-b")];
  if (isDesktopApp) deck.forEach((element) => { element.crossOrigin = "anonymous"; });
  let slot = 0;
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const trackList = $("#track-list");
  const tracks = [];
  const LIBRARY_DB_NAME = "sonic-deck-library";
  const LIBRARY_STORE_NAME = "tracks";
  let libraryDatabase;
  let libraryReady;
  let audioGraphUnavailable = false;
  const mediaSources = [];
  let favoritesOnly = false;
  let favoritesAnimationTimer;
  let activeIndex = -1;
  let shuffle = false;
  let repeatMode = 0;
  let previousVolume = 0.8;
  let audioContext;
  let analyser;
  let filters = [];
  let voice = [];
  let slotGain = [];
  let masterGain;
  let sideGain;
  let visualizerMode = 0;
  let animationId;
  let layoutAnimations = [];
  let layoutSnapshots = [];
  let isScrubbing = false;
  let activePreset = "flat";
  let extraBassEnabled = false;
  let extraBassFilter;
  let welcomeTimeout;
  let playbackFeedbackAnimation;
  let focusLibraryScrollTop = 0;
  const DEFAULT_USERNAME = "JJ";

  const current = () => deck[slot];
  function showPlaybackFeedback(type, seconds = 0) {
    const feedback = $("#playback-feedback");
    const icon = $(".playback-feedback-icon");
    const label = $(".playback-feedback-label");
    const feedbackContent = {
      backward: { icon: "↶", label: `−${seconds}` },
      forward: { icon: "↷", label: `+${seconds}` },
      play: { icon: "▶", label: "PLAY" },
      pause: { icon: "Ⅱ", label: "PAUSE" }
    }[type];
    if (!feedbackContent) return;
    if (playbackFeedbackAnimation) playbackFeedbackAnimation.cancel();
    icon.textContent = feedbackContent.icon;
    label.textContent = feedbackContent.label;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animation = feedback.animate(
      reducedMotion
        ? [{ opacity: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 1, offset: 0.72 }, { opacity: 0 }]
        : [
            { opacity: 0, transform: "translate(-50%, -50%) scale(.78)" },
            { opacity: 1, transform: "translate(-50%, -50%) scale(1.06)", offset: 0.2 },
            { opacity: 1, transform: "translate(-50%, -50%) scale(1)", offset: 0.7 },
            { opacity: 0, transform: "translate(-50%, -50%) scale(.94)" }
          ],
      { duration: 720, easing: "cubic-bezier(.2,.8,.2,1)" }
    );
    playbackFeedbackAnimation = animation;
    animation.onfinish = () => {
      if (playbackFeedbackAnimation !== animation) return;
      playbackFeedbackAnimation = undefined;
      animation.cancel();
    };
  }
  function seekBy(seconds) {
    if (!tracks.length) return;
    const audio = current();
    const previousTime = audio.currentTime;
    const duration = Number.isFinite(audio.duration) ? audio.duration : Infinity;
    const nextTime = Math.max(0, Math.min(duration, previousTime + seconds));
    if (nextTime === previousTime) return;
    audio.currentTime = nextTime;
    showPlaybackFeedback(seconds < 0 ? "backward" : "forward", Math.abs(seconds));
  }

  function updatePlaybackUI() {
    const playing = !current().paused && !current().ended;
    $("#play-button").classList.toggle("playing", playing);
    $("#player-panel").classList.toggle("playing", playing);
    $("#play-button").setAttribute("aria-label", playing ? "Pause" : "Play");
    $("#play-button").setAttribute("aria-pressed", String(playing));
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
  }

  async function persistTrackFavorite(track) {
    if (isDesktopApp) {
      await invoke("update_track_metadata", {
        updates: [{
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          cover: track.cover,
          duration: track.duration,
          liked: track.liked
        }]
      });
      return;
    }

    await libraryTransaction("readwrite", (store) => {
      const request = store.get(track.id);
      request.onsuccess = () => {
        if (!request.result) {
          store.transaction.abort();
          return;
        }
        request.result.liked = track.liked;
        store.put(request.result);
      };
    });
  }

  function normalizeUsername(value) {
    return String(value || "").trim().slice(0, 32) || DEFAULT_USERNAME;
  }

  function getSavedUsername() {
    try {
      return normalizeUsername(localStorage.getItem("w4v3-username") || DEFAULT_USERNAME);
    } catch (error) {
      console.warn("Could not read the saved display name.", error);
      return DEFAULT_USERNAME;
    }
  }

  function updateWelcomeMessage(username) {
    $("#welcome-message").textContent = `Welcome, ${normalizeUsername(username)}!`;
  }

  function showWelcomeToast(username) {
    const toast = $("#welcome-toast");
    updateWelcomeMessage(username);
    toast.setAttribute("aria-hidden", "false");
    toast.classList.add("visible");
    if (welcomeTimeout !== undefined) window.clearTimeout(welcomeTimeout);
    welcomeTimeout = window.setTimeout(() => {
      toast.classList.remove("visible");
      toast.setAttribute("aria-hidden", "true");
      welcomeTimeout = undefined;
    }, 5000);
  }

  function saveUsername(value) {
    const username = normalizeUsername(value);
    try {
      localStorage.setItem("w4v3-username", username);
      $("#username-saved-note").textContent = "Name saved on this device.";
    } catch (error) {
      console.error("Could not save the display name.", error);
      $("#username-saved-note").textContent = "Could not save your name in this browser.";
    }
    return username;
  }

  const frequencies = [60, 230, 910, 3600, 14000];
  const presets = {
    flat: { bands: [0, 0, 0, 0, 0], voice: [0, 0, 0, 0], width: 0 },
    headphones: { bands: [2, 1, 0, 1, 1.5], voice: [0.5, -0.5, 0.6, 1.2], width: 0.35 },
    "iem-balanced": { bands: [1, 0.5, 0, -0.5, 0], voice: [0, 0, 0, 0], width: 0 },
    "iem-warm": { bands: [1.5, 1, 0, -1, -0.5], voice: [0, 0, 0, 0], width: 0 },
    bass: { bands: [6, 4, 1, 0, -1], voice: [2, -1, 0, 0], width: 0.05 },
    vocal: { bands: [-2, 1, 4, 3, 1], voice: [0, -2, 1.5, 0.5], width: 0.12 },
    night: { bands: [2, 1, 0, -3, -5], voice: [-2, 0, -1, -3], width: 0 }
  };
  try {
    const savedPreset = localStorage.getItem("sonic-sound");
    if (savedPreset && presets[savedPreset]) activePreset = savedPreset;
  } catch (error) { /* storage unavailable */ }
  try {
    extraBassEnabled = localStorage.getItem("w4v3-extra-bass") === "true";
  } catch (error) { console.warn("Could not read the Extra Bass setting.", error); }
  const playable = document.createElement("audio");
  const mimeByExtension = { mp3: "audio/mpeg", flac: "audio/flac", wav: "audio/wav", ogg: "audio/ogg", mp4: "audio/mp4", m4a: "audio/mp4", aac: "audio/aac", aif: "audio/aiff", aiff: "audio/aiff" };
  const supportedAudioExtensions = Object.keys(mimeByExtension);
  const DEFAULT_THEME = { accent: "#7eb6ff", blur: 0, opacity: 96, radius: 18, artworkRadius: 16 };
  const hardware = {
    cores: navigator.hardwareConcurrency || 4,
    reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    dpr: Math.min(window.devicePixelRatio || 1, 2)
  };
  hardware.fftSize = hardware.reducedMotion ? 256 : hardware.cores >= 8 ? 2048 : hardware.cores >= 4 ? 1024 : 512;
  hardware.barCount = hardware.reducedMotion ? 24 : hardware.cores >= 8 ? 64 : 44;
  let visualizer;

  function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return "0:00";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60).toString().padStart(2, "0");
    return `${mins}:${secs}`;
  }

  function readMetadata(file) {
    return new Promise((resolve) => {
      if (!window.jsmediatags?.read) {
        resolve({});
        return;
      }
      window.jsmediatags.read(file, {
        onSuccess: ({ tags = {} }) => {
          let cover;
          if (tags.picture?.data?.length) {
            const bytes = new Uint8Array(tags.picture.data);
            let binary = "";
            for (let i = 0; i < bytes.length; i += 0x8000) {
              binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            }
            cover = `data:${tags.picture.format || "image/jpeg"};base64,${btoa(binary)}`;
          }
          resolve({ title: tags.title, artist: tags.artist, album: tags.album, cover });
        },
        onError: () => resolve({})
      });
    });
  }

  function titleFromFilename(file) {
    return file.name.replace(/\.[^.]+$/, "").replace(/^\d+[\s._-]+/, "").replace(/_/g, " ");
  }

  function openLibraryDatabase() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("This browser does not support saving a music library."));
        return;
      }
      const request = indexedDB.open(LIBRARY_DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(LIBRARY_STORE_NAME)) {
          request.result.createObjectStore(LIBRARY_STORE_NAME, { keyPath: "id", autoIncrement: true });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Could not open the saved music library."));
      request.onblocked = () => reject(new Error("The saved music library is blocked by another open app tab."));
    });
  }

  function libraryTransaction(mode, action) {
    return new Promise((resolve, reject) => {
      const transaction = libraryDatabase.transaction(LIBRARY_STORE_NAME, mode);
      const store = transaction.objectStore(LIBRARY_STORE_NAME);
      let result;
      try {
        result = action(store);
      } catch (error) {
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(result && typeof result === "object" && "result" in result ? result.result : result);
      transaction.onerror = () => reject(transaction.error || new Error("Could not update the saved music library."));
      transaction.onabort = () => reject(transaction.error || new Error("The saved music library update was cancelled."));
    });
  }

  function trackFromRecord(record) {
    if (isDesktopApp) {
      return { ...record, liked: Boolean(record.liked), url: convertFileSrc(record.path) };
    }
    const file = new File([record.blob], record.fileName, {
      type: record.fileType,
      lastModified: record.lastModified
    });
    return {
      id: record.id,
      file,
      title: record.title,
      artist: record.artist,
      album: record.album,
      cover: record.cover,
      duration: record.duration,
      liked: Boolean(record.liked),
      url: URL.createObjectURL(file)
    };
  }

  function readTrackDuration(url) {
    return new Promise((resolve, reject) => {
      const audio = new Audio();
      if (isDesktopApp) audio.crossOrigin = "anonymous";
      let timeoutId;
      let finished = false;
      const finish = (error, duration) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timeoutId);
        audio.removeEventListener("loadedmetadata", onLoadedMetadata);
        audio.removeEventListener("error", onError);
        audio.removeAttribute("src");
        audio.load();
        if (error) reject(error);
        else resolve(duration);
      };
      const onLoadedMetadata = () => {
        const duration = audio.duration;
        if (Number.isFinite(duration)) finish(undefined, duration);
        else finish(new Error("The audio file did not report a valid duration."));
      };
      const onError = () => finish(new Error(audio.error?.message || "Could not read the audio duration."));
      audio.preload = "metadata";
      audio.addEventListener("loadedmetadata", onLoadedMetadata);
      audio.addEventListener("error", onError);
      timeoutId = window.setTimeout(
        () => finish(new Error("Timed out while reading the audio duration.")),
        15000
      );
      audio.src = url;
      audio.load();
    });
  }

  async function persistTrackDurations(updatedTracks) {
    if (!updatedTracks.length) return;
    if (isDesktopApp) {
      await invoke("update_track_metadata", {
        updates: updatedTracks.map(({ id, title, artist, album, cover, duration }) => ({
          id, title, artist, album, cover, duration
        }))
      });
      return;
    }

    await libraryTransaction("readwrite", (store) => {
      updatedTracks.forEach((track) => {
        const request = store.get(track.id);
        request.onsuccess = () => {
          if (!request.result) return;
          request.result.duration = track.duration;
          store.put(request.result);
        };
      });
    });
  }

  async function populateMissingDurations(trackItems) {
    const pending = trackItems.filter((track) => !Number.isFinite(track.duration));
    let failedCount = 0;
    for (let offset = 0; offset < pending.length; offset += 4) {
      const batch = pending.slice(offset, offset + 4);
      const results = await Promise.all(batch.map(async (track) => {
        try {
          track.duration = await readTrackDuration(track.url);
          return track;
        } catch (error) {
          console.warn(`Could not read duration for ${track.fileName || track.file?.name || track.title}.`, error);
          failedCount++;
          return null;
        }
      }));
      const measured = results.filter(Boolean);
      renderQueue();
      try {
        await persistTrackDurations(measured);
      } catch (error) {
        console.error("Could not save music durations.", error);
      }
    }
    return failedCount;
  }

  function reportDurationFailures(count) {
    if (!count) return;
    $("#library-status").textContent = `Could not read duration for ${count} ${count === 1 ? "track" : "tracks"}`;
  }

  async function loadSavedLibrary() {
    if (isDesktopApp) {
      const records = await invoke("list_tracks");
      tracks.push(...records.map(trackFromRecord));
      renderQueue();
      $("#library-status").textContent = tracks.length ? `${tracks.length} saved ${tracks.length === 1 ? "track" : "tracks"}` : "No music yet";
      if (activeIndex === -1 && tracks.length) loadTrack(0, false);
      void populateMissingDurations(tracks).then(reportDurationFailures);
      return;
    }
    libraryDatabase = await openLibraryDatabase();
    const records = await libraryTransaction("readonly", (store) => store.getAll());
    records.sort((a, b) => a.id - b.id);
    tracks.push(...records.map(trackFromRecord));
    renderQueue();
    $("#library-status").textContent = tracks.length ? `${tracks.length} saved ${tracks.length === 1 ? "track" : "tracks"}` : "No music yet";
    if (activeIndex === -1 && tracks.length) loadTrack(0, false);
    void populateMissingDurations(tracks).then(reportDurationFailures);
  }

  async function saveTracks(newTracks) {
    await libraryTransaction("readwrite", (store) => {
      newTracks.forEach((track) => {
        const request = store.add({
          blob: track.file,
          fileName: track.file.name,
          fileType: track.file.type,
          lastModified: track.file.lastModified,
          title: track.title,
          artist: track.artist,
          album: track.album,
          cover: track.cover,
          duration: track.duration
        });
        request.onsuccess = () => { track.id = request.result; };
      });
    });
  }

  async function importNativePaths(paths) {
    if (!paths.length) return;

    $("#library-status").textContent = "Copying music";
    try {
      const imported = await invoke("import_tracks", { paths, allowedExtensions: supportedAudioExtensions });
      if (!imported.length) {
        $("#library-status").textContent = "All selected music is already in your library";
        return;
      }
      const newTracks = await Promise.all(imported.map(async (record) => {
        const url = convertFileSrc(record.path);
        let metadata = {};
        try {
          const response = await fetch(url);
          if (!response.ok) throw new Error(`Could not read the copied file: ${record.fileName}`);
          const blob = await response.blob();
          const extension = record.fileName.split(".").pop()?.toLowerCase();
          const file = new File([blob], record.fileName, { type: mimeByExtension[extension] || blob.type });
          metadata = await readMetadata(file);
        } catch (error) {
          console.warn(`Could not read tags for ${record.fileName}.`, error);
        }
        return {
          ...record,
          title: metadata.title || titleFromFilename({ name: record.fileName }),
          artist: metadata.artist || record.artist,
          album: metadata.album || record.album,
          cover: metadata.cover || record.cover,
          url
        };
      }));
      $("#library-status").textContent = "Reading music details";
      const durationFailures = await populateMissingDurations(newTracks);

      let metadataSaved = true;
      try {
        await invoke("update_track_metadata", {
          updates: newTracks.map(({ id, title, artist, album, cover, duration }) => ({
            id, title, artist, album, cover, duration
          }))
        });
      } catch (error) {
        metadataSaved = false;
        console.error("Could not save imported track metadata.", error);
      }

      tracks.push(...newTracks);
      renderQueue();
      $("#library-status").textContent = metadataSaved
        ? `Saved ${newTracks.length} new ${newTracks.length === 1 ? "track" : "tracks"}${durationFailures ? `; ${durationFailures} duration${durationFailures === 1 ? "" : "s"} unavailable` : ""}`
        : "Music copied; some details could not be saved";
      if (activeIndex === -1) loadTrack(0, false);
    } catch (error) {
      console.error("Could not copy music into the app library.", error);
      $("#library-status").textContent = `Could not save music: ${error}`;
    }
  }

  async function chooseNativeFolder() {
    try {
      const selection = await open({ directory: true, multiple: false });
      if (selection) await importNativePaths(Array.isArray(selection) ? selection : [selection]);
    } catch (error) {
      console.error("Could not open the folder picker.", error);
      $("#library-status").textContent = `Could not open folder picker: ${error}`;
    }
  }

  function openFolderPicker() {
    if (isDesktopApp) void chooseNativeFolder();
    else $("#folder-input").click();
  }

  async function importFiles(fileList) {
    const selectedFiles = [...fileList];
    await libraryReady;
    const supportedFiles = selectedFiles.filter((file) => {
      const extension = file.name.split(".").pop()?.toLowerCase();
      const mime = mimeByExtension[extension];
      return mime ? playable.canPlayType(mime) !== "" : false;
    });
    const seenFiles = new Set();
    const files = supportedFiles.filter((file) => {
      const identity = JSON.stringify([file.name, file.size, file.lastModified]);
      if (seenFiles.has(identity) || tracks.some((track) =>
        track.file?.name === file.name &&
        track.file.size === file.size &&
        track.file.lastModified === file.lastModified
      )) return false;
      seenFiles.add(identity);
      return true;
    });
    if (!files.length) {
      if (supportedFiles.length) $("#library-status").textContent = "All selected music is already in your library";
      return;
    }
    $("#library-status").textContent = "Reading music";
    const newTracks = await Promise.all(files.map(async (file) => {
      const metadata = await readMetadata(file);
      return {
        file,
        title: metadata.title || titleFromFilename(file),
        artist: metadata.artist || "Unknown artist",
        album: metadata.album || "",
        cover: metadata.cover || "",
        url: URL.createObjectURL(file)
      };
    }));
    tracks.push(...newTracks);
    renderQueue();
    try {
      await saveTracks(newTracks);
      $("#library-status").textContent = `Saved ${newTracks.length} new ${newTracks.length === 1 ? "track" : "tracks"}`;
      await populateMissingDurations(newTracks);
    } catch (error) {
      console.error("Could not save imported music.", error);
      $("#library-status").textContent = "Added for this session; could not save";
    }
    if (activeIndex === -1) loadTrack(0, false);
  }

  function renderQueue(animateFavorites = false) {
    const scrollTop = trackList.scrollTop;
    const query = $("#search-input").value.trim().toLowerCase();
    $$(".track-row").forEach((row) => row.remove());
    $$(".no-results").forEach((message) => message.remove());
    const favoriteCount = tracks.filter((track) => track.liked).length;
    const visibleTracks = tracks.map((track, index) => ({ track, index })).filter(({ track }) =>
      (!favoritesOnly || track.liked) &&
      `${track.title} ${track.artist} ${track.album}`.toLowerCase().includes(query)
    );
    $("#track-count").textContent = String(tracks.length);
    $("#favorites-count").textContent = String(favoriteCount);
    $("#favorites-filter").setAttribute("aria-pressed", String(favoritesOnly));
    $("#empty-state").hidden = tracks.length > 0 || (favoritesOnly && favoriteCount === 0 && !query);
    $("#favorites-empty").hidden = !(favoritesOnly && favoriteCount === 0 && !query);
    if (favoritesAnimationTimer !== undefined) window.clearTimeout(favoritesAnimationTimer);
    trackList.classList.toggle("animate-favorites", animateFavorites);
    updateTrackListFades();
    if (!tracks.length) {
      window.requestAnimationFrame(updateTrackListFades);
      return;
    }
    if (favoritesOnly && favoriteCount === 0 && !query) {
      trackList.scrollTop = 0;
      window.requestAnimationFrame(updateTrackListFades);
      return;
    }
    if (!visibleTracks.length) {
      const empty = document.createElement("p");
      empty.className = "no-results";
      empty.textContent = "No tracks match your search.";
      trackList.append(empty);
      window.requestAnimationFrame(updateTrackListFades);
      return;
    }
    for (const [rowIndex, { track, index }] of visibleTracks.entries()) {
      const row = document.createElement("button");
      row.className = `track-row${index === activeIndex ? " selected" : ""}`;
      if (animateFavorites) row.style.animationDelay = `${Math.min(rowIndex, 12) * 22}ms`;
      row.type = "button";
      row.setAttribute("role", "listitem");
      row.setAttribute("aria-label", `Play ${track.title} by ${track.artist}`);
      const cover = document.createElement("span");
      cover.className = "queue-cover";
      if (track.cover) {
        const image = document.createElement("img");
        image.src = track.cover;
        image.alt = "";
        image.decoding = "async";
        image.loading = "lazy";
        cover.append(image);
      } else {
        cover.innerHTML = '<span class="mini-disc">◉</span>';
      }
      const details = document.createElement("span");
      details.className = "queue-track-details";
      const title = document.createElement("span");
      title.className = "queue-track-title";
      title.textContent = track.title;
      const artist = document.createElement("span");
      artist.className = "queue-track-artist";
      artist.textContent = track.artist;
      details.append(title, artist);
      const duration = document.createElement("span");
      duration.className = "queue-duration";
      duration.textContent = Number.isFinite(track.duration) ? formatTime(track.duration) : "···";
      row.append(cover, details, duration);
      row.addEventListener("click", () => loadTrack(index, true));
      trackList.append(row);
    }
    trackList.scrollTop = scrollTop;
    window.requestAnimationFrame(() => {
      trackList.scrollTop = scrollTop;
      updateTrackListFades();
    });
    if (animateFavorites) {
      favoritesAnimationTimer = window.setTimeout(() => {
        trackList.classList.remove("animate-favorites");
        favoritesAnimationTimer = undefined;
      }, 800);
    }
  }

  function updateTrackListFades() {
    const frame = $(".track-list-frame");
    frame.classList.toggle("has-scroll-top", trackList.scrollTop > 0);
    frame.classList.toggle(
      "has-scroll-bottom",
      trackList.scrollTop + trackList.clientHeight < trackList.scrollHeight - 1
    );
  }

  function setCover(track) {
    const cover = $("#cover-image");
    const placeholder = $(".artwork-placeholder");
    if (track?.cover) {
      cover.src = track.cover;
      cover.hidden = false;
      placeholder.hidden = true;
      $("#player-panel").style.setProperty("--cover-bg", `url("${track.cover}")`);
      $("#player-panel").classList.add("has-cover");
      cover.onload = () => sampleCoverGlow(cover);
    } else {
      cover.removeAttribute("src");
      cover.hidden = true;
      placeholder.hidden = false;
      $("#player-panel").style.removeProperty("--cover-bg");
      $("#player-panel").classList.remove("has-cover");
      document.documentElement.style.setProperty(
        "--cover-glow",
        getComputedStyle(document.documentElement).getPropertyValue("--accent-rgb").trim()
      );
    }
  }

  function sampleCoverGlow(image) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 16;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(image, 0, 0, 16, 16);
      const pixels = context.getImageData(0, 0, 16, 16).data;
      let r = 0, g = 0, b = 0, count = 0;
      for (let i = 0; i < pixels.length; i += 16) {
        const red = pixels[i], green = pixels[i + 1], blue = pixels[i + 2];
        const max = Math.max(red, green, blue), min = Math.min(red, green, blue);
        if (max < 35 || max - min < 16) continue;
        r += red; g += green; b += blue; count++;
      }
      if (count) {
        const color = [r, g, b].map((value) => Math.round(value / count));
        document.documentElement.style.setProperty("--cover-glow", color.join(", "));
      }
    } catch (error) {
      console.warn("Could not sample album artwork colors.", error);
    }
  }

  function updateMediaSession(track) {
    if (!("mediaSession" in navigator) || !track) return;
    const artwork = track.cover ? [{ src: track.cover, sizes: "512x512", type: "image/jpeg" }] : [];
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album || "sonic",
      artwork
    });
  }

  function setAccentColor(hex) {
    if (!/^#[\da-f]{6}$/i.test(hex)) return;
    const rgb = hex.match(/[\da-f]{2}/gi).map((part) => parseInt(part, 16));
    document.documentElement.style.setProperty("--accent-color", hex);
    document.documentElement.style.setProperty("--accent-rgb", rgb.join(", "));
    if ($("#cover-image").hidden) {
      document.documentElement.style.setProperty("--cover-glow", rgb.join(", "));
    }
    $("#accent-picker").value = hex;
  }

  function ramp(param, value, seconds = 0.03) {
    if (!audioContext) {
      param.value = value;
      return;
    }
    const now = audioContext.currentTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(value, now + seconds);
  }

  function setFilterGain(filter, db) {
    if (filter) ramp(filter.gain, db, 0.04);
  }

  function applyPreset(name) {
    const preset = presets[name];
    if (!preset) return;
    activePreset = name;
    $$(".eq-slider").forEach((slider, index) => {
      slider.value = preset.bands[index];
      setRangeProgress(slider, preset.bands[index]);
      setFilterGain(filters[index], preset.bands[index]);
    });
    voice.forEach((filter, index) => setFilterGain(filter, preset.voice[index]));
    if (sideGain) ramp(sideGain.gain, 1 + preset.width, 0.05);
    $$(".preset-button").forEach((button) => button.classList.toggle("active", button.dataset.preset === name));
    try { localStorage.setItem("sonic-sound", name); } catch (error) { /* storage unavailable */ }
  }

  function setExtraBass(enabled) {
    extraBassEnabled = enabled;
    $("#extra-bass-toggle").setAttribute("aria-checked", String(enabled));
    $("#extra-bass-toggle").classList.toggle("active", enabled);
    if (extraBassFilter) ramp(extraBassFilter.gain, enabled ? 8 : 0, 0.08);
    try {
      localStorage.setItem("w4v3-extra-bass", String(enabled));
    } catch (error) {
      console.error("Could not save the Extra Bass setting.", error);
    }
  }

  function setVolume(value, remember = true) {
    const level = Math.min(1, Math.max(0, Number(value)));
    if (remember && level > 0) previousVolume = level;
    if (masterGain) ramp(masterGain.gain, level, 0.02);
    else deck.forEach((element) => { element.volume = level; });
  }

  function prepareElement(element, track) {
    element.preservesPitch = true;
    element.playbackRate = Number($("#speed-select").value);
    element.loop = repeatMode === 1;
    if (element.src !== track.url) element.src = track.url;
    else element.currentTime = 0;
  }

  function preloadNext() {
    if (repeatMode === 1 || tracks.length < 2) return;
    const next = shuffle ? activeIndex : (activeIndex + 1) % tracks.length;
    const idle = deck[1 - slot];
    if (idle.paused && idle.src !== tracks[next].url) idle.src = tracks[next].url;
  }

  function loadTrack(index, autoplay) {
    if (!tracks.length) return;
    activeIndex = (index + tracks.length) % tracks.length;
    const track = tracks[activeIndex];
    const crossfade = autoplay && audioContext && current().src && !current().paused && !current().ended;
    const targetSlot = crossfade ? 1 - slot : slot;
    const element = deck[targetSlot];
    prepareElement(element, track);
    $("#current-title").textContent = track.title;
    $("#current-artist").textContent = track.album ? `${track.artist} · ${track.album}` : track.artist;
    const liked = Boolean(track.liked);
    $("#like-button").classList.toggle("liked", liked);
    $("#like-button").setAttribute("aria-pressed", String(liked));
    setCover(track);
    updateMediaSession(track);
    renderQueue();
    if (!autoplay) {
      slot = targetSlot;
      return;
    }
    ensureAudioGraph();
    element.play().then(() => {
      if (targetSlot !== slot && slotGain.length) {
        ramp(slotGain[slot].gain, 0, 0.16);
        ramp(slotGain[targetSlot].gain, 1, 0.16);
        const previous = deck[slot];
        slot = targetSlot;
        window.setTimeout(() => { if (previous !== current()) previous.pause(); }, 200);
      } else {
        slot = targetSlot;
      }
      updatePlaybackUI();
      preloadNext();
    }).catch((error) => reportPlaybackError(element, error));
  }

  function reportPlaybackError(element, error) {
    console.error("Playback could not start.", error);
    const mediaError = element.error;
    const reason = mediaError?.message || ({
      1: "playback was interrupted",
      2: "the audio file could not be read",
      3: "the audio format could not be decoded",
      4: "this audio format is not supported"
    }[mediaError?.code] || error?.message || "unknown playback error");
    $("#library-status").textContent = `Could not play audio: ${reason}`;
  }

  function bypassAudioGraph(error) {
    if (audioGraphUnavailable) return;
    audioGraphUnavailable = true;
    console.error("Audio effects could not start; using direct audio output.", error);

    const context = audioContext;
    if (context) {
      for (const source of mediaSources) {
        try {
          source.disconnect();
          source.connect(context.destination);
        } catch (connectionError) {
          console.error("Could not connect an audio track to direct output.", connectionError);
        }
      }
    }

    audioContext = undefined;
    slotGain = [];
    filters = [];
    voice = [];
    masterGain = undefined;
    sideGain = undefined;
    extraBassFilter = undefined;
    const volume = Number($("#volume-slider").value);
    deck.forEach((element) => { element.volume = volume; });
    $("#hardware-status").textContent = "Audio effects unavailable; using direct audio output.";
  }

  function ensureAudioGraph() {
    if (audioGraphUnavailable) return;
    if (audioContext) {
      if (audioContext.state !== "running") {
        try {
          audioContext.resume().catch(bypassAudioGraph);
        } catch (error) {
          bypassAudioGraph(error);
        }
      }
      return;
    }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    try {
      if (navigator.audioSession) navigator.audioSession.type = "playback";
      audioContext = new AudioContextClass({ latencyHint: "playback" });
      const input = audioContext.createGain();
      deck.forEach((element, index) => {
        element.preservesPitch = true;
        element.volume = 1;
        const source = audioContext.createMediaElementSource(element);
        mediaSources.push(source);
        const gain = audioContext.createGain();
        gain.gain.value = index === slot ? 1 : 0;
        source.connect(gain);
        gain.connect(input);
        slotGain[index] = gain;
      });
      const rumble = audioContext.createBiquadFilter();
      rumble.type = "highpass";
      rumble.frequency.value = 28;
      rumble.Q.value = 0.707;
      filters = frequencies.map((frequency, index) => {
        const filter = audioContext.createBiquadFilter();
        filter.type = ["lowshelf", "peaking", "peaking", "peaking", "highshelf"][index];
        filter.frequency.value = frequency;
        filter.Q.value = index === 0 || index === 4 ? 0.7 : 0.9;
        return filter;
      });
      const voiceSpec = [
        ["lowshelf", 110, 0.7],
        ["peaking", 280, 0.9],
        ["peaking", 2800, 0.85],
        ["highshelf", 9000, 0.7]
      ];
      voice = voiceSpec.map(([type, frequency, q]) => {
        const filter = audioContext.createBiquadFilter();
        filter.type = type;
        filter.frequency.value = frequency;
        filter.Q.value = q;
        return filter;
      });
      extraBassFilter = audioContext.createBiquadFilter();
      extraBassFilter.type = "lowshelf";
      extraBassFilter.frequency.value = 100;
      extraBassFilter.gain.value = extraBassEnabled ? 8 : 0;
      extraBassFilter.Q.value = 0.7;
      const splitter = audioContext.createChannelSplitter(2);
      const merger = audioContext.createChannelMerger(2);
      const mid = audioContext.createGain();
      const sideLeft = audioContext.createGain();
      const sideRight = audioContext.createGain();
      const sideSum = audioContext.createGain();
      const side = audioContext.createGain();
      const sideInvert = audioContext.createGain();
      mid.gain.value = 0.5;
      sideLeft.gain.value = 0.5;
      sideRight.gain.value = -0.5;
      side.gain.value = 1;
      sideInvert.gain.value = -1;
      sideGain = side;
      const limiter = audioContext.createDynamicsCompressor();
      limiter.threshold.value = -1.2;
      limiter.knee.value = 3;
      limiter.ratio.value = 16;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.08;
      masterGain = audioContext.createGain();
      masterGain.gain.value = Number($("#volume-slider").value) || 0.8;
      analyser = audioContext.createAnalyser();
      analyser.fftSize = hardware.fftSize;
      analyser.smoothingTimeConstant = 0.8;
      input.connect(rumble);
      rumble.connect(filters[0]);
      filters.slice(1).forEach((filter, index) => filters[index].connect(filter));
      filters[filters.length - 1].connect(voice[0]);
      voice.slice(1).forEach((filter, index) => voice[index].connect(filter));
      voice[voice.length - 1].connect(extraBassFilter);
      extraBassFilter.connect(splitter);
      splitter.connect(mid, 0);
      splitter.connect(mid, 1);
      mid.connect(merger, 0, 0);
      mid.connect(merger, 0, 1);
      splitter.connect(sideLeft, 0);
      splitter.connect(sideRight, 1);
      sideLeft.connect(sideSum);
      sideRight.connect(sideSum);
      sideSum.connect(side);
      side.connect(merger, 0, 0);
      side.connect(sideInvert);
      sideInvert.connect(merger, 0, 1);
      merger.connect(limiter);
      limiter.connect(masterGain);
      masterGain.connect(audioContext.destination);
      masterGain.connect(analyser);
      applyPreset(activePreset);
      if (!visualizer) visualizer = createVisualizer();
      visualizer.start();
      if (audioContext.state !== "running") {
        audioContext.resume().catch(bypassAudioGraph);
      }
    } catch (error) {
      bypassAudioGraph(error);
    }
  }

  function togglePlayback() {
    if (!tracks.length) {
      openFolderPicker();
      return;
    }
    ensureAudioGraph();
    if (current().paused) {
      showPlaybackFeedback("play");
      current().play().catch((error) => reportPlaybackError(current(), error));
    } else {
      showPlaybackFeedback("pause");
      current().pause();
    }
  }

  function moveTrack(direction) {
    if (!tracks.length) return;
    if (shuffle && tracks.length > 1) {
      let next;
      do { next = Math.floor(Math.random() * tracks.length); } while (next === activeIndex);
      loadTrack(next, true);
    } else {
      loadTrack(activeIndex + direction, true);
    }
  }

  function hexToRgb(hex) {
    const match = hex.trim().match(/^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i);
    if (!match) return [0.3, 0.66, 1];
    return match.slice(1).map((part) => parseInt(part, 16) / 255);
  }

  function createGLVisualizer(canvas) {
    const options = { alpha: true, antialias: false, desynchronized: true, powerPreference: "high-performance", premultipliedAlpha: true };
    const gl = canvas.getContext("webgl2", options) || canvas.getContext("webgl", options);
    if (!gl) return null;
    const vsSource = `
      attribute vec2 aPos;
      varying vec2 vUv;
      void main() {
        vUv = aPos * 0.5 + 0.5;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }
    `;
    const fsSource = `
      precision mediump float;
      varying vec2 vUv;
      uniform sampler2D uFreq;
      uniform vec3 uAccent;
      uniform float uMode;
      uniform float uBins;
      float band(float x) {
        float mapped = (exp(x * 2.4) - 1.0) / (exp(2.4) - 1.0);
      float idx = clamp(mapped, 0.0, 0.999);
        return texture2D(uFreq, vec2(idx, 0.5)).r;
      }
      void main() {
        vec3 color = vec3(0.0);
        float alpha = 0.0;
        if (uMode < 0.5) {
          float bars = uBins;
          float x = vUv.x;
          float i = floor(x * bars);
          float inner = fract(x * bars);
          float gap = 0.18;
          float value = band((i + 0.5) / bars);
          float h = max(0.04, value * 0.92);
          float bar = step(gap, inner) * step(inner, 1.0 - gap) * step(1.0 - h, vUv.y);
          color = mix(uAccent * 0.45, uAccent, value);
          alpha = bar * (0.4 + value * 0.6);
        } else if (uMode < 1.5) {
          vec2 p = vUv * 2.0 - 1.0;
          p.x *= 1.7;
          float ang = atan(p.y, p.x);
          float dist = length(p);
          float t = (ang + 3.14159265) / 6.2831853;
          float value = band(t);
          float inner = 0.22;
          float outer = inner + 0.08 + value * 0.55;
          float ring = smoothstep(inner - 0.02, inner, dist) * (1.0 - smoothstep(outer, outer + 0.03, dist));
          color = mix(uAccent * 0.4, uAccent, value);
          alpha = ring * (0.35 + value * 0.65);
        } else {
          float value = band(vUv.x);
          float y = value;
          float d = abs(vUv.y - y);
          float line = 1.0 - smoothstep(0.0, 0.035, d);
          color = uAccent;
          alpha = line * 0.92;
        }
        gl_FragColor = vec4(color, alpha);
      }
    `;
    function compile(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    }
    const vs = compile(gl.VERTEX_SHADER, vsSource);
    const fs = compile(gl.FRAGMENT_SHADER, fsSource);
    if (!vs || !fs) return null;
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, "aPos");
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const uniforms = {
      freq: gl.getUniformLocation(program, "uFreq"),
      accent: gl.getUniformLocation(program, "uAccent"),
      mode: gl.getUniformLocation(program, "uMode"),
      bins: gl.getUniformLocation(program, "uBins")
    };
    return {
      backend: typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext ? "WEBGL2" : "WEBGL",
      resize(width, height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      },
      draw(data, mode, accentHex) {
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, data.length, 1, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, data);
        const rgb = hexToRgb(accentHex);
        gl.uniform1i(uniforms.freq, 0);
        gl.uniform3f(uniforms.accent, rgb[0], rgb[1], rgb[2]);
        gl.uniform1f(uniforms.mode, mode);
        gl.uniform1f(uniforms.bins, Math.max(8, Math.min(hardware.barCount, data.length)));
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    };
  }

  function createCanvas2DVisualizer(canvas) {
    const context = canvas.getContext("2d", { alpha: true, desynchronized: true });
    return {
      backend: "CANVAS2D",
      resize(width, height, ratio) {
        canvas.width = width;
        canvas.height = height;
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
      },
      draw(data, mode, accentHex) {
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        context.clearRect(0, 0, width, height);
        context.strokeStyle = accentHex;
        context.fillStyle = accentHex;
        context.shadowColor = accentHex;
        context.shadowBlur = hardware.reducedMotion ? 0 : 8;
        if (mode === 0) {
          const bars = hardware.barCount;
          const gap = 3;
          const barWidth = (width - (bars - 1) * gap) / bars;
          for (let i = 0; i < bars; i++) {
            const value = data[Math.floor(i * data.length / bars)] / 255;
            const barHeight = Math.max(2, value * (height - 8));
            context.globalAlpha = 0.4 + value * 0.6;
            context.beginPath();
            if (context.roundRect) context.roundRect(i * (barWidth + gap), height - barHeight, barWidth, barHeight, 2);
            else context.rect(i * (barWidth + gap), height - barHeight, barWidth, barHeight);
            context.fill();
          }
        } else if (mode === 1) {
          const centerX = width / 2;
          const centerY = height / 2 + 1;
          const radius = Math.min(height * .27, width * .13);
          const count = Math.min(80, data.length);
          for (let i = 0; i < count; i++) {
            const value = data[Math.floor(i * data.length / count)] / 255;
            const angle = (i / count) * Math.PI * 2;
            const length = 3 + value * height * .32;
            context.globalAlpha = .35 + value * .65;
            context.lineWidth = 2;
            context.beginPath();
            context.moveTo(centerX + Math.cos(angle) * radius, centerY + Math.sin(angle) * radius);
            context.lineTo(centerX + Math.cos(angle) * (radius + length), centerY + Math.sin(angle) * (radius + length));
            context.stroke();
          }
          context.globalAlpha = .45;
          context.beginPath();
          context.arc(centerX, centerY, radius - 2, 0, Math.PI * 2);
          context.stroke();
        } else {
          context.lineWidth = 1.7;
          context.globalAlpha = .92;
          context.beginPath();
          for (let i = 0; i < data.length; i++) {
            const x = (i / (data.length - 1)) * width;
            const y = (data[i] / 255) * height;
            if (i === 0) context.moveTo(x, y);
            else context.lineTo(x, y);
          }
          context.stroke();
        }
        context.globalAlpha = 1;
        context.shadowBlur = 0;
      }
    };
  }

  function createVisualizer() {
    let canvas = $("#visualizer");
    const playbackCanvas = $("#playback-waveform");
    const playbackContext = playbackCanvas.getContext("2d", { alpha: true, desynchronized: true });
    let renderer = createGLVisualizer(canvas);
    if (!renderer) {
      const replacement = canvas.cloneNode();
      canvas.replaceWith(replacement);
      replacement.id = "visualizer";
      canvas = replacement;
      renderer = createCanvas2DVisualizer(canvas);
    }
    let freqBuffer = new Uint8Array(128);
    let waveformBuffer = new Uint8Array(512);
    const status = $("#hardware-status");
    if (status) {
      const rate = audioContext?.sampleRate ? `${Math.round(audioContext.sampleRate / 1000)} kHz` : "native rate";
      status.textContent = `${renderer.backend} · ${hardware.cores} cores · ${rate} · EQ and limiter on the audio thread`;
    }
    const resizePlaybackWaveform = () => {
      const rect = playbackCanvas.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width * hardware.dpr));
      const height = Math.max(1, Math.floor(rect.height * hardware.dpr));
      if (playbackCanvas.width === width && playbackCanvas.height === height) return;
      playbackCanvas.width = width;
      playbackCanvas.height = height;
      playbackContext.setTransform(hardware.dpr, 0, 0, hardware.dpr, 0, 0);
    };
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const ratio = hardware.dpr;
      const width = Math.max(1, Math.floor(rect.width * ratio));
      const height = Math.max(1, Math.floor(rect.height * ratio));
      if (canvas.width !== width || canvas.height !== height) {
        if (renderer.backend === "CANVAS2D") renderer.resize(width, height, ratio);
        else renderer.resize(width, height);
      }
      resizePlaybackWaveform();
    };
    resize();
    window.addEventListener("resize", resize);
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(canvas);
    resizeObserver.observe(playbackCanvas);
    const drawPlaybackWaveform = (playing, sliderHighlight) => {
      const width = playbackCanvas.clientWidth;
      const height = playbackCanvas.clientHeight;
      playbackContext.clearRect(0, 0, width, height);
      if (!width || !height) return;
      const hasAudioData = playing && analyser && !hardware.reducedMotion;
      if (hasAudioData) {
        if (waveformBuffer.length !== analyser.fftSize) waveformBuffer = new Uint8Array(analyser.fftSize);
        analyser.getByteTimeDomainData(waveformBuffer);
      }
      const samples = hasAudioData ? waveformBuffer : null;
      const phase = hardware.reducedMotion ? 0 : performance.now() * .003;
      const pointCount = Math.min(256, Math.max(64, Math.floor(width)));
      playbackContext.beginPath();
      for (let i = 0; i < pointCount; i++) {
        const progress = i / (pointCount - 1);
        const sample = samples
          ? samples[Math.floor(progress * (samples.length - 1))]
          : playing ? 128 + Math.sin(progress * Math.PI * 12 + phase) * 28 : 128;
        const y = height / 2 + ((sample - 128) / 128) * height * .44;
        if (i === 0) playbackContext.moveTo(0, y);
        else playbackContext.lineTo(progress * width, y);
      }
      playbackContext.strokeStyle = sliderHighlight;
      playbackContext.lineWidth = 1.15;
      playbackContext.lineCap = "round";
      playbackContext.lineJoin = "round";
      playbackContext.shadowColor = sliderHighlight;
      playbackContext.shadowBlur = playing ? 8 : 0;
      playbackContext.globalAlpha = playing ? .82 : 0;
      playbackContext.stroke();
      playbackContext.globalAlpha = 1;
      playbackContext.shadowBlur = 0;
    };
    const draw = () => {
      animationId = requestAnimationFrame(draw);
      if (document.hidden) return;
      const playing = !current().paused && !current().ended;
      if (!playing && hardware.reducedMotion) return;
      const binCount = analyser?.frequencyBinCount || 128;
      if (freqBuffer.length !== binCount) freqBuffer = new Uint8Array(binCount);
      if (analyser) {
        if (visualizerMode === 2) analyser.getByteTimeDomainData(freqBuffer);
        else analyser.getByteFrequencyData(freqBuffer);
      } else freqBuffer.fill(0);
      const rootStyle = getComputedStyle(document.documentElement);
      const accent = rootStyle.getPropertyValue("--accent-color") || "#4ea8ff";
      const sliderHighlight = rootStyle.getPropertyValue("--slider-highlight").trim() || "#f2f5fa";
      renderer.draw(freqBuffer, visualizerMode, accent);
      drawPlaybackWaveform(playing, sliderHighlight);
    };
    return {
      start() {
        if (animationId) cancelAnimationFrame(animationId);
        draw();
      },
      resize
    };
  }

  function setRangeProgress(input, value) {
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    input.style.setProperty("--range-progress", `${((value - min) / (max - min)) * 100}%`);
  }

  function getSavedTheme() {
    try { return JSON.parse(localStorage.getItem("sonic-deck-theme-v2") || "null"); }
    catch (error) { console.warn("Could not read saved theme.", error); return null; }
  }

  function applyTheme(theme) {
    setAccentColor(theme.accent || DEFAULT_THEME.accent);
    document.documentElement.style.setProperty("--glass-blur", `${theme.blur ?? 18}px`);
    document.documentElement.style.setProperty("--panel-opacity", (theme.opacity ?? 72) / 100);
    document.documentElement.style.setProperty("--border-radius", `${theme.radius ?? 22}px`);
    $("#blur-slider").value = theme.blur ?? 18;
    $("#opacity-slider").value = theme.opacity ?? 72;
    $("#radius-slider").value = theme.radius ?? 22;
    $("#artwork-radius-slider").value = theme.artworkRadius ?? DEFAULT_THEME.artworkRadius;
    document.documentElement.style.setProperty("--artwork-radius", `${theme.artworkRadius ?? DEFAULT_THEME.artworkRadius}px`);
    $("#blur-value").textContent = $("#blur-slider").value;
    $("#opacity-value").textContent = $("#opacity-slider").value;
    $("#radius-value").textContent = $("#radius-slider").value;
    $("#artwork-radius-value").textContent = $("#artwork-radius-slider").value;
  }

  function openDrawer() {
    $("#theme-drawer").classList.add("open");
    $("#theme-drawer").setAttribute("aria-hidden", "false");
    $("#drawer-scrim").classList.add("open");
  }

  function closeDrawer() {
    $("#theme-drawer").classList.remove("open");
    $("#theme-drawer").setAttribute("aria-hidden", "true");
    $("#drawer-scrim").classList.remove("open");
  }

  $("#library-status").textContent = "Loading library";
  libraryReady = loadSavedLibrary().catch((error) => {
    console.error("Could not load the saved music library.", error);
    $("#library-status").textContent = "Could not load saved library";
  });

  $("#choose-folder").addEventListener("click", () => {
    openFolderPicker();
  });
  $("#empty-add").addEventListener("click", openFolderPicker);
  $("#folder-input").addEventListener("change", (event) => {
    importFiles(event.target.files);
    event.target.value = "";
  });
  $("#play-button").addEventListener("click", togglePlayback);
  $("#next-button").addEventListener("click", () => moveTrack(1));
  $("#previous-button").addEventListener("click", () => {
    if (current().currentTime > 3) current().currentTime = 0;
    else moveTrack(-1);
  });
  $("#shuffle-button").addEventListener("click", (event) => {
    shuffle = !shuffle;
    event.currentTarget.classList.toggle("active", shuffle);
    event.currentTarget.setAttribute("aria-pressed", String(shuffle));
  });
  $("#repeat-button").addEventListener("click", (event) => {
    repeatMode = (repeatMode + 1) % 3;
    deck.forEach((element) => { element.loop = repeatMode === 1; });
    event.currentTarget.classList.toggle("active", repeatMode > 0);
    event.currentTarget.title = ["Repeat off", "Repeat track", "Repeat queue"][repeatMode];
    event.currentTarget.setAttribute("aria-label", event.currentTarget.title);
    event.currentTarget.setAttribute("aria-pressed", String(repeatMode > 0));
    $("#repeat-indicator").textContent = repeatMode === 1 ? "1" : "";
    if (repeatMode === 2) event.currentTarget.classList.add("queue-repeat");
    else event.currentTarget.classList.remove("queue-repeat");
  });
  $("#extra-bass-toggle").addEventListener("click", () => {
    ensureAudioGraph();
    setExtraBass(!extraBassEnabled);
  });
  $("#like-button").addEventListener("click", async (event) => {
    const track = tracks[activeIndex];
    if (!track) return;
    const button = event.currentTarget;
    const previousLiked = Boolean(track.liked);
    track.liked = !previousLiked;
    button.disabled = true;
    button.classList.toggle("liked", track.liked);
    button.setAttribute("aria-pressed", String(track.liked));
    if (track.liked && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      button.querySelector("svg").animate([
        { transform: "scale(1)" },
        { transform: "scale(1.38)", offset: 0.55 },
        { transform: "scale(1.08)" }
      ], { duration: 360, easing: "cubic-bezier(.2,.8,.2,1)" });
    }
    renderQueue(true);
    try {
      await persistTrackFavorite(track);
    } catch (error) {
      console.error("Could not save the favorite track.", error);
      track.liked = previousLiked;
      button.classList.toggle("liked", previousLiked);
      button.setAttribute("aria-pressed", String(previousLiked));
      $("#library-status").textContent = "Could not save favorite";
      renderQueue(true);
    } finally {
      button.disabled = false;
    }
  });
  $("#favorites-filter").addEventListener("click", () => {
    favoritesOnly = !favoritesOnly;
    trackList.scrollTop = 0;
    renderQueue(true);
  });
  $("#volume-slider").addEventListener("input", (event) => {
    setVolume(event.target.value);
    setRangeProgress(event.target, event.target.value);
  });
  $("#mute-button").addEventListener("click", () => {
    const nextVolume = Number($("#volume-slider").value) > 0 ? 0 : previousVolume;
    $("#volume-slider").value = nextVolume;
    setVolume(nextVolume);
    setRangeProgress($("#volume-slider"), nextVolume);
  });
  $("#speed-select").addEventListener("change", (event) => {
    deck.forEach((element) => { element.playbackRate = Number(event.target.value); });
  });
  $("#progress-slider").addEventListener("input", (event) => {
    isScrubbing = true;
    setRangeProgress(event.target, Number(event.target.value));
    $("#current-time").textContent = formatTime(current().duration * Number(event.target.value) / 1000);
  });
  $("#progress-slider").addEventListener("change", (event) => {
    if (Number.isFinite(current().duration)) current().currentTime = current().duration * Number(event.target.value) / 1000;
    isScrubbing = false;
  });
  $("#search-input").addEventListener("input", () => {
    trackList.scrollTop = 0;
    renderQueue();
  });
  trackList.addEventListener("scroll", updateTrackListFades, { passive: true });
  $("#search-input").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.target.value = "";
      trackList.scrollTop = 0;
      renderQueue();
      event.target.blur();
    }
  });
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      $("#search-input").focus();
    }
    if (event.target.matches("input,textarea,select,[contenteditable=true]") || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key.toLowerCase() === "f") {
      event.preventDefault();
      const nextLayout = document.body.classList.contains("showcase-mode") ? "studio" : "showcase";
      document.querySelector(`.layout-tab[data-layout="${nextLayout}"]`).click();
      return;
    }
    if (event.key.toLowerCase() === "j") {
      if (!tracks.length) return;
      event.preventDefault();
      seekBy(-10);
      return;
    }
    if (event.key.toLowerCase() === "k") {
      if (!tracks.length) return;
      event.preventDefault();
      togglePlayback();
      return;
    }
    if (event.key.toLowerCase() === "l") {
      if (!tracks.length) return;
      event.preventDefault();
      seekBy(10);
      return;
    }
    if (event.code === "Space") { event.preventDefault(); togglePlayback(); }
    if (event.key === "ArrowLeft") { event.preventDefault(); seekBy(-5); }
    if (event.key === "ArrowRight") { event.preventDefault(); seekBy(5); }
  });
  deck.forEach((element) => {
    element.addEventListener("play", () => {
      if (element === current()) updatePlaybackUI();
    });
    element.addEventListener("error", () => {
      if (element === current()) reportPlaybackError(element, new Error("The audio element failed to load."));
    });
    element.addEventListener("pause", () => {
      if (element === current()) updatePlaybackUI();
    });
    element.addEventListener("loadedmetadata", () => {
      if (element !== current()) return;
      $("#total-time").textContent = formatTime(element.duration);
      if (tracks[activeIndex]) {
        tracks[activeIndex].duration = element.duration;
        renderQueue();
      }
    });
    element.addEventListener("timeupdate", () => {
      if (element !== current()) return;
      $("#current-time").textContent = formatTime(element.currentTime);
      if (!isScrubbing && Number.isFinite(element.duration)) {
        const value = element.currentTime / element.duration * 1000;
        $("#progress-slider").value = value;
        setRangeProgress($("#progress-slider"), value);
      }
    });
    element.addEventListener("ended", () => {
      if (element === current() && repeatMode !== 1) moveTrack(1);
    });
  });

  $$(".eq-slider").forEach((slider) => slider.addEventListener("input", (event) => {
    ensureAudioGraph();
    const band = Number(event.target.dataset.band);
    if (filters[band]) setFilterGain(filters[band], Number(event.target.value));
    setRangeProgress(event.target, event.target.value);
    $$(".preset-button").forEach((button) => button.classList.remove("active"));
  }));
  $$(".preset-button").forEach((button) => button.addEventListener("click", () => {
    ensureAudioGraph();
    applyPreset(button.dataset.preset);
  }));
  const visualizerNames = ["BARS", "RADIAL", "WAVE"];
  $("#visualizer-toggle").addEventListener("click", () => {
    visualizerMode = (visualizerMode + 1) % visualizerNames.length;
    $("#visualizer-toggle").innerHTML = `${visualizerNames[visualizerMode]} <span aria-hidden="true">⌄</span>`;
  });
  $$(".layout-tab").forEach((button) => button.addEventListener("click", () => {
    const layout = button.dataset.layout;
    if (button.classList.contains("active")) return;
    layoutAnimations.forEach((animation) => {
      if (animation.playState === "running") animation.finish();
    });
    layoutAnimations = [];
    layoutSnapshots.forEach((snapshot) => snapshot.remove());
    layoutSnapshots = [];
    const player = $("#player-panel");
    const enteringFocus = layout === "showcase";
    if (enteringFocus) focusLibraryScrollTop = trackList.scrollTop;
    const updateLayout = () => {
      document.body.classList.toggle("showcase-mode", layout === "showcase");
      $$(".layout-tab").forEach((tab) => tab.classList.toggle("active", tab === button));
      if (!enteringFocus) {
        window.requestAnimationFrame(() => {
          trackList.scrollTop = focusLibraryScrollTop;
          updateTrackListFades();
        });
      }
    };
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      updateLayout();
      window.requestAnimationFrame(() => visualizer?.resize());
      return;
    }
    const snapshots = enteringFocus
      ? [$(".library-panel"), $(".studio-panel")].map((panel) => {
          const rect = panel.getBoundingClientRect();
          const snapshot = panel.cloneNode(true);
          const sourceScrollPositions = [panel, ...panel.querySelectorAll("*")].map((element) => ({
            scrollTop: element.scrollTop,
            scrollLeft: element.scrollLeft
          }));
          snapshot.removeAttribute("id");
          snapshot.querySelectorAll("[id]").forEach((element) => element.removeAttribute("id"));
          snapshot.classList.add("layout-transition-snapshot");
          snapshot.setAttribute("aria-hidden", "true");
          snapshot.inert = true;
          Object.assign(snapshot.style, {
            position: "fixed",
            display: "block",
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            margin: "0",
            zIndex: "0",
            pointerEvents: "none",
            transformOrigin: "center"
          });
          snapshot.style.setProperty("display", getComputedStyle(panel).display, "important");
          $(".app-shell").append(snapshot);
          [snapshot, ...snapshot.querySelectorAll("*")].forEach((element, index) => {
            element.scrollTop = sourceScrollPositions[index].scrollTop;
            element.scrollLeft = sourceScrollPositions[index].scrollLeft;
          });
          return snapshot;
        })
      : [];
    layoutSnapshots = snapshots;
    const before = player.getBoundingClientRect();
    const childRectsBefore = new Map(
      [...player.children].map((element) => [element, element.getBoundingClientRect()])
    );
    const trackMeta = $(".track-meta");
    const trackMetaBefore = trackMeta.getBoundingClientRect();
    const getTextRect = (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect();
    };
    const textMorphs = [$("#current-title"), $("#current-artist")].map((element) => ({
      element,
      before: getTextRect(element)
    }));
    updateLayout();
    const after = player.getBoundingClientRect();
    const childRectsAfter = new Map(
      [...player.children].map((element) => [element, element.getBoundingClientRect()])
    );
    const trackMetaAfter = trackMeta.getBoundingClientRect();
    const textMorphsAfter = new Map(
      textMorphs.map(({ element }) => [element, getTextRect(element)])
    );
    if (before.width && before.height && after.width && after.height) {
      const translateX = before.left - after.left;
      const translateY = before.top - after.top;
      const scaleX = before.width / after.width;
      const scaleY = before.height / after.height;
      const midpoint = 0.48;
      const midpointTransform = `translate(${translateX * (1 - midpoint)}px, ${translateY * (1 - midpoint)}px) scale(${1 + (scaleX - 1) * (1 - midpoint)}, ${1 + (scaleY - 1) * (1 - midpoint)})`;
      const timing = {
        duration: 680,
        easing: "cubic-bezier(.22, 1, .36, 1)"
      };
      snapshots.forEach((snapshot) => {
        const fromLeft = snapshot.classList.contains("library-panel");
        const edgeClip = fromLeft
          ? "inset(0 100% 0 0 round var(--border-radius))"
          : "inset(100% 0 0 0 round var(--border-radius))";
        const moveTowardPlayer = fromLeft ? "translateX(18px)" : "translateY(-18px)";
        const animation = snapshot.animate([
          {
            opacity: 1,
            filter: "blur(0px)",
            clipPath: "inset(0 0 0 0 round var(--border-radius))",
            transform: "none"
          },
          {
            offset: 0.62,
            opacity: 0.55,
            filter: "blur(10px)",
            clipPath: fromLeft
              ? "inset(0 58% 0 0 round var(--border-radius))"
              : "inset(58% 0 0 0 round var(--border-radius))",
            transform: `${moveTowardPlayer} scale(.99)`
          },
          {
            opacity: 0,
            filter: "blur(22px)",
            clipPath: edgeClip,
            transform: `${moveTowardPlayer} scale(.98)`
          }
        ], { duration: 680, easing: "cubic-bezier(.38, 0, .22, 1)" });
        animation.onfinish = () => {
          snapshot.remove();
          layoutSnapshots = layoutSnapshots.filter((candidate) => candidate !== snapshot);
        };
        layoutAnimations.push(animation);
      });
      layoutAnimations.push(player.animate([
        {
          offset: 0,
          transformOrigin: "top left",
          transform: `translate(${translateX}px, ${translateY}px) scale(${scaleX}, ${scaleY})`,
          filter: "blur(0px)"
        },
        {
          offset: midpoint,
          transformOrigin: "top left",
          transform: midpointTransform,
          filter: "blur(2.5px)"
        },
        { offset: 1, transformOrigin: "top left", transform: "none", filter: "blur(0px)" }
      ], timing));
      for (const [element, childBefore] of childRectsBefore) {
        const childAfter = childRectsAfter.get(element);
        if (!childAfter?.width || !childAfter.height) continue;
        const childScaleX = childBefore.width / (scaleX * childAfter.width);
        const childScaleY = childBefore.height / (scaleY * childAfter.height);
        const childTranslateX = (childBefore.left - before.left) / scaleX - (childAfter.left - after.left);
        const childTranslateY = (childBefore.top - before.top) / scaleY - (childAfter.top - after.top);
        layoutAnimations.push(element.animate([
          {
            offset: 0,
            transformOrigin: "top left",
            transform: `translate(${childTranslateX}px, ${childTranslateY}px) scale(${childScaleX}, ${childScaleY})`
          },
          { offset: 1, transformOrigin: "top left", transform: "none" }
        ], timing));
      }
      for (const [index, { element, before: textBefore }] of textMorphs.entries()) {
        const textAfter = textMorphsAfter.get(element);
        if (!textAfter?.width || !textAfter.height || !textBefore.width || !textBefore.height) continue;
        const parentScaleX = trackMetaBefore.width / trackMetaAfter.width;
        const parentScaleY = trackMetaBefore.height / trackMetaAfter.height;
        const beforeX = textBefore.left - trackMetaBefore.left;
        const beforeY = textBefore.top - trackMetaBefore.top;
        const afterX = textAfter.left - trackMetaAfter.left;
        const afterY = textAfter.top - trackMetaAfter.top;
        const textScaleX = textBefore.width / (textAfter.width * parentScaleX);
        const textScaleY = textBefore.height / (textAfter.height * parentScaleY);
        const textTranslateX = (beforeX - afterX * parentScaleX) / parentScaleX;
        const textTranslateY = (beforeY - afterY * parentScaleY) / parentScaleY;
        layoutAnimations.push(element.animate([
          {
            transformOrigin: "left top",
            transform: `translate(${textTranslateX}px, ${textTranslateY}px) scale(${textScaleX}, ${textScaleY})`,
            filter: "blur(.25px)"
          },
          { transformOrigin: "left top", transform: "none", filter: "blur(0px)" }
        ], { ...timing, duration: 740, easing: "cubic-bezier(.2, .8, .2, 1)", delay: index * 24 }));
      }
      if (!enteringFocus) {
        [$(".library-panel"), $(".studio-panel")].forEach((panel) => {
          const fromLeft = panel.classList.contains("library-panel");
          const edgeClip = fromLeft
            ? "inset(0 100% 0 0 round var(--border-radius))"
            : "inset(100% 0 0 0 round var(--border-radius))";
          const moveTowardPlayer = fromLeft ? "translateX(18px)" : "translateY(-18px)";
          layoutAnimations.push(panel.animate([
            {
              opacity: 0,
              filter: "blur(22px)",
              clipPath: edgeClip,
              transform: `${moveTowardPlayer} scale(.98)`
            },
            {
              offset: 0.38,
              opacity: 0.55,
              filter: "blur(10px)",
              clipPath: fromLeft
                ? "inset(0 58% 0 0 round var(--border-radius))"
                : "inset(58% 0 0 0 round var(--border-radius))",
              transform: `${moveTowardPlayer} scale(.99)`
            },
            {
              opacity: 1,
              filter: "blur(0px)",
              clipPath: "inset(0 0 0 0 round var(--border-radius))",
              transform: "none"
            }
          ], { duration: 680, easing: "cubic-bezier(.38, 0, .22, 1)" }));
        });
      }
    } else {
      snapshots.forEach((snapshot) => snapshot.remove());
      layoutSnapshots = [];
    }
    window.requestAnimationFrame(() => visualizer?.resize());
  }));

  $("#theme-open").addEventListener("click", openDrawer);
  $("#more-button").addEventListener("click", openDrawer);
  $("#theme-close").addEventListener("click", closeDrawer);
  $("#drawer-scrim").addEventListener("click", closeDrawer);
  $("#username-input").addEventListener("input", (event) => {
    updateWelcomeMessage(event.target.value);
    $("#username-saved-note").textContent = "Name saves when you leave this field.";
  });
  $("#username-input").addEventListener("change", (event) => {
    const username = saveUsername(event.target.value);
    event.target.value = username;
    updateWelcomeMessage(username);
  });
  $("#accent-picker").addEventListener("input", (event) => setAccentColor(event.target.value));
  $("#blur-slider").addEventListener("input", (event) => {
    $("#blur-value").textContent = event.target.value;
    document.documentElement.style.setProperty("--glass-blur", `${event.target.value}px`);
  });
  $("#opacity-slider").addEventListener("input", (event) => {
    $("#opacity-value").textContent = event.target.value;
    document.documentElement.style.setProperty("--panel-opacity", Number(event.target.value) / 100);
  });
  $("#radius-slider").addEventListener("input", (event) => {
    $("#radius-value").textContent = event.target.value;
    document.documentElement.style.setProperty("--border-radius", `${event.target.value}px`);
  });
  $("#artwork-radius-slider").addEventListener("input", (event) => {
    $("#artwork-radius-value").textContent = event.target.value;
    document.documentElement.style.setProperty("--artwork-radius", `${event.target.value}px`);
  });
  $("#theme-save").addEventListener("click", () => {
    const theme = {
      accent: $("#accent-picker").value,
      blur: Number($("#blur-slider").value),
      opacity: Number($("#opacity-slider").value),
      radius: Number($("#radius-slider").value),
      artworkRadius: Number($("#artwork-radius-slider").value)
    };
    try {
      localStorage.setItem("sonic-deck-theme-v2", JSON.stringify(theme));
      $("#saved-note").textContent = "Your preset is saved on this device.";
    } catch (error) {
      console.error("Could not save your theme preset.", error);
      $("#saved-note").textContent = "Could not save preset in this browser.";
    }
  });
  $("#theme-reset").addEventListener("click", () => {
    try {
      localStorage.removeItem("sonic-deck-theme-v2");
      applyTheme(DEFAULT_THEME);
      $("#saved-note").textContent = "Default studio settings restored.";
    } catch (error) {
      console.error("Could not reset your theme preset.", error);
      $("#saved-note").textContent = "Could not reset settings in this browser.";
    }
  });
  const dropOverlay = $("#drop-overlay");
  let dragDepth = 0;
  window.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    dragDepth++;
    dropOverlay.classList.add("visible");
  });
  window.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  window.addEventListener("dragleave", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropOverlay.classList.remove("visible");
  });
  window.addEventListener("drop", (event) => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.remove("visible");
    if (!isDesktopApp) importFiles(event.dataTransfer.files);
  });
  if (isDesktopApp) {
    getCurrentWindow().onDragDropEvent((event) => {
      if (event.payload.type === "enter" || event.payload.type === "over") {
        dropOverlay.classList.add("visible");
      } else {
        dropOverlay.classList.remove("visible");
      }
      if (event.payload.type === "drop") importNativePaths(event.payload.paths);
    }).catch((error) => console.error("Could not enable native file dropping.", error));
  }
  $("#volume-slider").value = 0.8;
  setVolume(0.8);
  setRangeProgress($("#volume-slider"), 0.8);
  setRangeProgress($("#progress-slider"), 0);
  $$(".eq-slider").forEach((slider) => setRangeProgress(slider, Number(slider.value)));
  applyTheme(getSavedTheme() || DEFAULT_THEME);
  $("#extra-bass-toggle").setAttribute("aria-checked", String(extraBassEnabled));
  $("#extra-bass-toggle").classList.toggle("active", extraBassEnabled);
  const savedUsername = getSavedUsername();
  $("#username-input").value = savedUsername;
  showWelcomeToast(savedUsername);
  visualizer = createVisualizer();
  visualizer.start();
  if (isWindowsDesktop) {
    $("#hardware-status").textContent = "Windows audio effects enabled";
  }
  if ("mediaSession" in navigator) {
    const bindSession = (action, handler) => {
      try { navigator.mediaSession.setActionHandler(action, handler); }
      catch (error) { /* unsupported on this device */ }
    };
    bindSession("play", () => togglePlayback());
    bindSession("pause", () => current().pause());
    bindSession("previoustrack", () => moveTrack(-1));
    bindSession("nexttrack", () => moveTrack(1));
    bindSession("seekbackward", () => seekBy(-5));
    bindSession("seekforward", () => seekBy(5));
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && visualizer) visualizer.start();
  });
})();
