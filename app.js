"use strict";

/* ==================================
   KBTV PRO - OTT-style live TV engine
================================== */

const $ = (id) => document.getElementById(id);

const els = {
    video: $("videoPlayer"),
    frame: $("videoFrame"),
    placeholder: $("placeholder"),
    loading: $("playerLoading"),
    error: $("playerError"),
    errorText: $("errorText"),
    retryBtn: $("retryButton"),
    nextBtn: $("nextButton"),
    playPause: $("playPause"),
    mute: $("muteBtn"),
    ctrlText: $("ctrlText"),
    pipBtn: $("pipBtn"),
    rotateBtn: $("rotateButton"),
    fullscreenBtn: $("fullscreenButton"),
    badge: $("liveBadge"),
    nowTitle: $("currentChannel"),
    nowGroup: $("currentGroup"),
    favBtn: $("favCurrent"),
    rows: $("rows"),
    chips: $("categories"),
    status: $("statusLine"),
    empty: $("emptyMessage"),
    count: $("channelCount"),
    searchBar: $("searchBar"),
    search: $("searchChannel"),
    refresh: $("refreshButton"),
    toast: $("toast")
};

const KEYS = {
    FAV: "kbtvpro.favorites",
    RECENT: "kbtvpro.recent",
    STATUS: "kbtvpro.status"
};

// Playback tuning
const CONNECT_TIMEOUT_MS = 12000;  // time allowed to start playing
const STALL_MS = 10000;            // no progress for this long = stalled
const RECONNECT_MAX = 3;           // reconnect attempts before DEAD
const LOADING_DELAY_MS = 1200;     // show spinner only after this delay

let channels = [];
let byUrl = new Map();
let groups = [];
let signature = "";
let loadedOnce = false;
let fetching = false;

let view = "home";          // home | favorites | recent
let category = "ALL";
let query = "";
let searchOpen = false;

let current = null;         // channel currently loaded
let generation = 0;         // changes on every play/stop
let hls = null;
let hlsRetries = 0;
let reconnects = 0;
let connectTimer = null;
let busyTimer = null;
let hideTimer = null;
let toastTimer = null;
let wakeLock = null;
let lastProgress = 0;
let wantLandscape = false;

let favorites = readList(KEYS.FAV);
let recent = readList(KEYS.RECENT);
let statusMap = readMap(KEYS.STATUS);


/* ==================================
   STORAGE + HELPERS
================================== */

function readRaw(key) {
    try {
        return JSON.parse(localStorage.getItem(key));
    } catch {
        return null;
    }
}

function readList(key) {
    const value = readRaw(key);
    return Array.isArray(value) ? value : [];
}

function readMap(key) {
    const value = readRaw(key);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function writeJSON(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // storage blocked or full
    }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function safeURL(value) {
    try {
        const url = new URL(value);
        return url.protocol === "https:" || url.protocol === "http:";
    } catch {
        return false;
    }
}

function isFav(url) {
    return favorites.includes(url);
}

function toast(message) {
    els.toast.textContent = message;
    els.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove("show"), 2200);
}

function setStatus(message = "", isError = false) {
    els.status.textContent = message;
    els.status.classList.toggle("error", isError);
    els.status.hidden = !message;
}


/* ==================================
   CHANNEL STATUS (LIVE / DEAD)
================================== */

function channelState(url) {
    const record = statusMap[url];
    if (!record) return "unknown";

    const age = Date.now() - record.t;

    if (record.s === "live" && age < CONFIG.LIVE_TTL_MS) return "live";
    if (record.s === "dead" && age < CONFIG.DEAD_TTL_MS) return "dead";

    return "unknown";
}

function setChannelState(url, state) {
    if (channelState(url) === state) return;

    statusMap[url] = { s: state, t: Date.now() };

    const cutoff = Date.now() - CONFIG.LIVE_TTL_MS;
    for (const key in statusMap) {
        if (statusMap[key].t < cutoff) delete statusMap[key];
    }

    writeJSON(KEYS.STATUS, statusMap);
    updateCards();
}


/* ==================================
   PLAYLIST PARSER
================================== */

function readAttr(line, name) {
    const match = line.match(new RegExp(name + '="([^"]*)"', "i"));
    return match ? match[1].trim() : "";
}

function isHiddenEntry(name, group) {
    return (
        CONFIG.HIDDEN_GROUPS.includes(group) ||
        name.toUpperCase().includes("IPTV LINKS")
    );
}

function parseM3U(text) {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
    const result = [];
    const seen = new Set();
    let pending = null;

    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;

        if (line.startsWith("#EXTINF")) {
            const comma = line.lastIndexOf(",");
            const title = comma >= 0 ? line.slice(comma + 1).trim() : "";

            pending = {
                name: title || readAttr(line, "tvg-name") || "Unknown channel",
                logo: readAttr(line, "tvg-logo"),
                group: (readAttr(line, "group-title") || "OTHER").toUpperCase(),
                url: ""
            };
        }
        else if (!line.startsWith("#") && pending) {
            if (
                safeURL(line) &&
                !seen.has(line) &&
                !isHiddenEntry(pending.name, pending.group)
            ) {
                seen.add(line);

                pending.url = line;
                pending.logo = safeURL(pending.logo)
                    ? pending.logo
                    : CONFIG.FALLBACK_LOGO;

                result.push(pending);

                if (result.length >= CONFIG.MAX_CHANNELS) break;
            }

            pending = null;
        }
    }

    return result;
}


/* ==================================
   PLAYLIST LOADER
================================== */

function setChannels(list) {
    channels = list;
    byUrl = new Map(list.map(c => [c.url, c]));
    groups = [...new Set(list.map(c => c.group))]
        .sort((a, b) => a.localeCompare(b));

    if (category !== "ALL" && !groups.includes(category)) {
        category = "ALL";
    }
}

async function loadPlaylist({ silent = false } = {}) {
    if (fetching) return;

    fetching = true;
    els.refresh.classList.add("spinning");

    if (!silent || !channels.length) {
        setStatus("Loading channels…");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT);

    try {
        const response = await fetch(CONFIG.PLAYLIST, {
            cache: "no-store",
            signal: controller.signal
        });

        if (!response.ok) throw new Error("HTTP " + response.status);

        const text = await response.text();

        if (!text.trimStart().startsWith("#EXTM3U")) {
            throw new Error("Invalid playlist");
        }

        const parsed = parseM3U(text);

        if (!parsed.length) throw new Error("No valid channels");

        loadedOnce = true;

        const sig = parsed.map(c => c.url).join("\n");

        if (sig !== signature) {
            signature = sig;
            setChannels(parsed);
            renderAll();
        }

        setStatus("");
    }
    catch (error) {
        console.error("KBTV PRO playlist error:", error);

        loadedOnce = true;

        setStatus(
            channels.length
                ? "Couldn't refresh. Showing the last loaded channels."
                : "Playlist unavailable. Check your connection, then tap ↻.",
            true
        );

        renderAll();
    }
    finally {
        clearTimeout(timeout);
        fetching = false;
        els.refresh.classList.remove("spinning");
    }
}


/* ==================================
   FILTERING
================================== */

function baseList() {
    if (view === "favorites") {
        return favorites.map(u => byUrl.get(u)).filter(Boolean);
    }
    if (view === "recent") {
        return recent.map(u => byUrl.get(u)).filter(Boolean);
    }
    return channels;
}

function visibleChannels() {
    const q = query.trim().toLowerCase();

    return baseList().filter(channel => {
        const categoryMatch = category === "ALL" || channel.group === category;
        const searchMatch = !q || channel.name.toLowerCase().includes(q);
        return categoryMatch && searchMatch;
    });
}

function isGridMode() {
    return view !== "home" || query.trim() !== "" || category !== "ALL";
}

function gridTitle() {
    if (view === "favorites") return "Favourites";
    if (view === "recent") return "Recently watched";
    if (query.trim()) return "Search results";
    if (category === "ALL") return "All channels";
    return category;
}

function emptyText() {
    if (view === "favorites") return "No favourites yet. Tap ☆ on a channel to save it.";
    if (view === "recent") return "You haven't watched anything yet.";
    return "No channel found.";
}


/* ==================================
   RENDERING
================================== */

function renderAll() {
    renderChips();
    renderRows();
    updateNowBar();
    highlightNav();
}

function renderChips() {
    const frag = document.createDocumentFragment();

    ["ALL", ...groups].forEach(name => {
        const chip = el("button", "chip", name === "ALL" ? "All" : name);
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(category === name));

        chip.addEventListener("click", () => {
            category = name;
            renderAll();
        });

        frag.append(chip);
    });

    els.chips.replaceChildren(frag);
}

function skeletonRow() {
    const section = el("section", "row");
    const track = el("div", "track");

    for (let i = 0; i < 6; i++) {
        const card = el("div", "card skeleton");
        card.append(
            el("div", "thumb"),
            el("div", "card-name", "\u00a0"),
            el("div", "card-meta", "\u00a0")
        );
        track.append(card);
    }

    section.append(track);
    return section;
}

function renderRows() {
    const scrolls = [...els.rows.querySelectorAll(".track")]
        .map(track => track.scrollLeft);

    const list = visibleChannels();
    const frag = document.createDocumentFragment();

    if (!loadedOnce && !channels.length) {
        frag.append(skeletonRow(), skeletonRow());
    }
    else if (isGridMode()) {
        if (list.length) frag.append(buildRow(gridTitle(), list, true, null));
    }
    else {
        const watched = recent.map(u => byUrl.get(u)).filter(Boolean);
        const favs = favorites.map(u => byUrl.get(u)).filter(Boolean);

        if (watched.length) {
            frag.append(buildRow("Continue watching", watched, false, () => setView("recent")));
        }
        if (favs.length) {
            frag.append(buildRow("Favourites", favs, false, () => setView("favorites")));
        }

        for (const name of groups) {
            const items = channels.filter(c => c.group === name);
            if (items.length) {
                frag.append(buildRow(name, items, false, () => {
                    category = name;
                    renderAll();
                }));
            }
        }
    }

    els.rows.replaceChildren(frag);

    els.rows.querySelectorAll(".track").forEach((track, i) => {
        if (scrolls[i] !== undefined) track.scrollLeft = scrolls[i];
    });

    els.empty.textContent = emptyText();
    els.empty.hidden = list.length > 0 || !loadedOnce;

    updateCount();
}

function buildRow(title, items, grid, onAll) {
    const section = el("section", "row");

    const head = el("div", "row-head");
    head.append(
        el("h3", "", title),
        el("span", "row-count", String(items.length))
    );

    const shown = grid ? items.slice(0, 300) : items.slice(0, CONFIG.ROW_LIMIT);

    if (!grid && onAll && items.length > CONFIG.ROW_LIMIT) {
        const all = el("button", "see-all", "সব দেখুন ›");
        all.type = "button";
        all.addEventListener("click", onAll);
        head.append(all);
    }

    const track = el("div", grid ? "grid" : "track");
    const frag = document.createDocumentFragment();

    for (const channel of shown) {
        frag.append(makeCard(channel));
    }

    track.append(frag);
    section.append(head, track);

    return section;
}

function makeCard(channel) {
    const card = el("button", "card");
    card.type = "button";
    card.title = channel.name;
    card.dataset.url = channel.url;

    const thumb = el("div", "thumb");

    const img = el("img");
    img.loading = "lazy";
    img.decoding = "async";
    img.alt = "";
    img.src = channel.logo;
    img.onerror = () => {
        img.onerror = null;
        img.src = CONFIG.FALLBACK_LOGO;
    };

    const liveTag = el("span", "tag tag-live", "LIVE");
    const nowTag = el("span", "tag tag-now", "PLAYING NOW");
    const deadVeil = el("div", "dead-veil", "DEAD");

    thumb.append(img, liveTag, nowTag, deadVeil);

    const star = isFav(channel.url) ? "★ " : "";

    card.append(
        thumb,
        el("div", "card-name", channel.name),
        el("div", "card-meta", star + channel.group)
    );

    applyCardState(card);

    card.addEventListener("click", () => playChannel(channel));

    return card;
}

function applyCardState(card) {
    const url = card.dataset.url;
    card.dataset.state = channelState(url);
    card.classList.toggle("is-active", !!current && current.url === url);
}

function updateCards() {
    els.rows.querySelectorAll(".card[data-url]").forEach(applyCardState);
    updateCount();
}

function updateCount() {
    if (!channels.length) {
        els.count.textContent = loadedOnce ? "No channels" : "Loading…";
        return;
    }

    const live = channels.reduce(
        (n, c) => n + (channelState(c.url) === "live" ? 1 : 0),
        0
    );

    els.count.textContent = channels.length + " channels · " + live + " live";
}

function updateNowBar() {
    const fav = !!current && isFav(current.url);

    els.favBtn.textContent = fav ? "★" : "☆";
    els.favBtn.setAttribute("aria-pressed", String(fav));
    els.favBtn.disabled = !current;

    if (!current) {
        els.nowTitle.textContent = "Select a channel";
        els.nowGroup.textContent = "";
    }
}

function highlightNav() {
    document.querySelectorAll(".nav-btn").forEach(btn => {
        const name = btn.dataset.view;
        const on = name === "search" ? searchOpen : !searchOpen && name === view;

        if (on) btn.setAttribute("aria-current", "page");
        else btn.removeAttribute("aria-current");
    });
}


/* ==================================
   FAVOURITES + RECENT
================================== */

function toggleFavorite() {
    if (!current) return;

    const url = current.url;

    favorites = isFav(url)
        ? favorites.filter(u => u !== url)
        : [url, ...favorites];

    writeJSON(KEYS.FAV, favorites);

    updateNowBar();
    renderRows();

    toast(isFav(url) ? "Added to Favourites" : "Removed from Favourites");
}

function addRecent(url) {
    recent = [url, ...recent.filter(u => u !== url)].slice(0, 30);
    writeJSON(KEYS.RECENT, recent);
}


/* ==================================
   PLAYER CORE
================================== */

function setBadge(state) {
    const labels = {
        off: "OFF",
        loading: "CONNECTING",
        playing: "PLAYING NOW",
        paused: "PAUSED",
        dead: "DEAD"
    };

    els.badge.textContent = labels[state] || "OFF";
    els.badge.className = "live-badge " + (labels[state] ? state : "off");
}

function showSpinner(on) {
    els.loading.hidden = !on;
}

// Show the spinner only if the stream is still not moving after a short delay
function spinnerSoon() {
    clearTimeout(busyTimer);
    busyTimer = setTimeout(() => showSpinner(true), LOADING_DELAY_MS);
}

function spinnerOff() {
    clearTimeout(busyTimer);
    showSpinner(false);
}

function clearTimers() {
    clearTimeout(connectTimer);
    clearTimeout(busyTimer);
}

function destroyHls() {
    if (hls) {
        hls.destroy();
        hls = null;
    }
}

function tryPlay(gen) {
    const promise = els.video.play();

    if (promise && promise.catch) {
        promise.catch(error => {
            if (gen !== generation) return;

            if (error.name === "NotAllowedError") {
                // autoplay blocked: user taps play
                spinnerOff();
                setBadge("paused");
                syncControls();
            }
            else if (error.name !== "AbortError") {
                console.warn("Playback:", error);
            }
        });
    }
}

function fail(message) {
    if (!current) return;

    clearTimers();
    destroyHls();
    els.video.pause();

    spinnerOff();
    els.errorText.textContent = message;
    els.error.hidden = false;

    setBadge("dead");
    showControls();
    setChannelState(current.url, "dead");
}

function startHls(url, gen) {
    const instance = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startLevel: -1,
        startFragPrefetch: true,
        maxBufferLength: 20,
        maxMaxBufferLength: 40,
        maxBufferHole: 0.5,
        manifestLoadingTimeOut: 8000,
        levelLoadingTimeOut: 8000,
        fragLoadingTimeOut: 10000,
        manifestLoadingMaxRetry: 1,
        levelLoadingMaxRetry: 1,
        fragLoadingMaxRetry: 3
    });

    hls = instance;

    instance.on(Hls.Events.MANIFEST_PARSED, () => {
        if (gen === generation && hls === instance) tryPlay(gen);
    });

    instance.on(Hls.Events.ERROR, (_event, data) => {
        if (gen !== generation || hls !== instance || !data.fatal) return;

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && hlsRetries < 2) {
            hlsRetries++;
            instance.startLoad();
        }
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsRetries < 2) {
            hlsRetries++;
            instance.recoverMediaError();
        }
        else {
            reconnect(gen);
        }
    });

    instance.loadSource(url);
    instance.attachMedia(els.video);
}

// Load the current channel's stream into the player (used for first play and reconnects)
function startSource(channel, gen) {
    destroyHls();
    hlsRetries = 0;

    const url = channel.url;
    const isHls = /\.m3u8(?:$|[?#])/i.test(url);
    const nativeHls = els.video.canPlayType("application/vnd.apple.mpegurl") !== "";

    els.video.pause();
    els.video.removeAttribute("src");
    els.video.load();

    if (isHls && !nativeHls && window.Hls && Hls.isSupported()) {
        startHls(url, gen);
    }
    else {
        els.video.src = url;
        tryPlay(gen);
    }

    lastProgress = Date.now();
    clearTimeout(connectTimer);
    connectTimer = setTimeout(() => {
        if (gen === generation) reconnect(gen);
    }, CONNECT_TIMEOUT_MS);
}

// Try to reconnect the same channel before marking it dead
function reconnect(gen) {
    if (gen !== generation || !current) return;

    if (reconnects >= RECONNECT_MAX) {
        fail("This stream is offline or blocked.");
        return;
    }

    reconnects++;
    spinnerSoon();
    startSource(current, gen);
}

function playChannel(channel) {
    if (!channel || !safeURL(channel.url)) return;

    const gen = ++generation;

    current = channel;
    reconnects = 0;
    clearTimers();

    els.frame.classList.add("has-source");
    els.placeholder.hidden = true;
    els.error.hidden = true;
    spinnerSoon();

    els.ctrlText.textContent = channel.name;
    els.nowTitle.textContent = channel.name;
    els.nowGroup.textContent = channel.group;

    addRecent(channel.url);
    setBadge("loading");
    updateNowBar();
    updateCards();
    showControls();

    startSource(channel, gen);
}

function playNext() {
    const list = visibleChannels();
    const working = list.filter(c => channelState(c.url) !== "dead");
    const pool = working.length ? working : list;

    if (!pool.length) return;

    const index = current
        ? pool.findIndex(c => c.url === current.url)
        : -1;

    playChannel(pool[(index + 1) % pool.length]);
}

// Watchdog: if a playing stream stops moving, reconnect it
setInterval(() => {
    if (!current || els.video.paused || !els.error.hidden) return;

    if (Date.now() - lastProgress > STALL_MS) {
        reconnect(generation);
    }
}, 2000);


/* ==================================
   CONTROLS (inside player)
================================== */

function syncControls() {
    const v = els.video;

    els.playPause.textContent = v.paused ? "▶" : "❚❚";
    els.mute.textContent = v.muted || v.volume === 0 ? "🔇" : "🔊";

    syncPip();
}

function syncPip() {
    const on =
        document.pictureInPictureElement === els.video ||
        els.video.webkitPresentationMode === "picture-in-picture";

    els.pipBtn.classList.toggle("on", on);
    els.pipBtn.setAttribute("aria-pressed", String(on));
}

function showControls() {
    els.frame.classList.add("show-controls");
    clearTimeout(hideTimer);

    hideTimer = setTimeout(() => {
        if (!els.video.paused) {
            els.frame.classList.remove("show-controls");
        }
    }, CONFIG.CONTROLS_HIDE_MS);
}


/* ==================================
   PICTURE-IN-PICTURE (manual only)
   - Starts only when the ⧉ button is pressed
   - Leaves fullscreen first so orientation returns to normal
   - Shows a message when the browser cannot do PiP
================================== */

function pipSupported() {
    const v = els.video;

    return !!(
        (document.pictureInPictureEnabled && v.requestPictureInPicture) ||
        (v.webkitSupportsPresentationMode &&
         v.webkitSupportsPresentationMode("picture-in-picture"))
    );
}

async function togglePip() {
    if (!current) {
        toast("আগে একটি চ্যানেল চালান");
        return;
    }

    if (!pipSupported()) {
        toast("এই browser বা ফোনে Picture-in-Picture সমর্থিত নয়");
        return;
    }

    const v = els.video;

    try {
        if (document.pictureInPictureElement) {
            await document.exitPictureInPicture();
            return;
        }

        if (v.webkitPresentationMode === "picture-in-picture") {
            v.webkitSetPresentationMode("inline");
            return;
        }

        // Leave fullscreen first, so the phone goes back to portrait
        if (document.fullscreenElement) {
            await document.exitFullscreen();
        }

        if (v.requestPictureInPicture) {
            await v.requestPictureInPicture();
        }
        else {
            v.webkitSetPresentationMode("picture-in-picture");
        }
    }
    catch (error) {
        console.warn("PiP:", error);
        toast("PiP চালু করা গেল না। ভিডিও চলার সময় আবার চাপুন");
    }

    syncPip();
}


/* ==================================
   FULLSCREEN + LANDSCAPE ROTATE
   ⛶ = fullscreen (portrait)
   ⟳ = fullscreen in landscape
   If the phone will not rotate itself,
   CSS turns the player to landscape.
   Leaving fullscreen or PiP restores portrait.
================================== */

// CSS fallback only applies when landscape was asked for and the screen is still portrait
function updateForceLandscape() {
    const on =
        wantLandscape &&
        document.fullscreenElement === els.frame &&
        window.innerHeight > window.innerWidth;

    els.frame.classList.toggle("force-landscape", on);
}

async function lockLandscape() {
    try {
        if (screen.orientation && screen.orientation.lock) {
            await screen.orientation.lock("landscape");
        }
    }
    catch (error) {
        console.log("Orientation lock failed:", error);
    }

    setTimeout(updateForceLandscape, 400);
    setTimeout(updateForceLandscape, 1000);
}

function unlockOrientation() {
    try {
        if (screen.orientation && screen.orientation.unlock) {
            screen.orientation.unlock();
        }
    }
    catch { /* not supported */ }
}

async function enterFullscreen(landscape) {
    if (!els.frame.requestFullscreen) {
        // iPhone Safari: native video fullscreen
        if (els.video.webkitEnterFullscreen) els.video.webkitEnterFullscreen();
        return;
    }

    wantLandscape = landscape;
    await els.frame.requestFullscreen();

    if (landscape) await lockLandscape();
    updateForceLandscape();
}

async function toggleFullscreen() {
    try {
        if (document.fullscreenElement) {
            await document.exitFullscreen();
        }
        else {
            await enterFullscreen(false);
        }
    }
    catch (error) {
        console.warn("Fullscreen:", error);
    }
}

async function toggleRotate() {
    try {
        if (!document.fullscreenElement) {
            await enterFullscreen(true);
            return;
        }

        if (wantLandscape) {
            await document.exitFullscreen();
        }
        else {
            wantLandscape = true;
            await lockLandscape();
        }
    }
    catch (error) {
        console.warn("Rotate:", error);
    }
}

document.addEventListener("fullscreenchange", () => {
    if (document.fullscreenElement) {
        updateForceLandscape();
    }
    else {
        wantLandscape = false;
        unlockOrientation();
        els.frame.classList.remove("force-landscape");
    }
});

window.addEventListener("resize", updateForceLandscape);
window.addEventListener("orientationchange", () => {
    setTimeout(updateForceLandscape, 300);
});


/* ==================================
   VIDEO EVENTS
================================== */

function bindVideo() {
    const v = els.video;

    v.addEventListener("loadedmetadata", () => {
        if (current && !hls) tryPlay(generation);
    });

    v.addEventListener("playing", () => {
        clearTimeout(connectTimer);
        clearTimeout(busyTimer);
        showSpinner(false);
        els.error.hidden = true;
        reconnects = 0;
        lastProgress = Date.now();

        if (current) {
            setBadge("playing");
            setChannelState(current.url, "live");
        }

        syncControls();
        acquireWake();
    });

    // Real progress: the picture is moving, so the spinner must go away
    v.addEventListener("timeupdate", () => {
        lastProgress = Date.now();
        spinnerOff();
    });

    v.addEventListener("waiting", () => {
        if (current && els.error.hidden) spinnerSoon();
    });

    v.addEventListener("canplay", () => {
        spinnerOff();
    });

    v.addEventListener("play", syncControls);

    v.addEventListener("pause", () => {
        syncControls();
        releaseWake();

        if (current && v.readyState > 0 && !v.ended && els.error.hidden) {
            setBadge("paused");
        }

        showControls();
    });

    v.addEventListener("ended", () => {
        releaseWake();
        if (current) fail("The stream has ended.");
    });

    v.addEventListener("error", () => {
        if (!current || hls || !v.currentSrc) return;
        reconnect(generation);
    });

    v.addEventListener("volumechange", syncControls);

    // PiP closed (by the user or the browser): restore controls and orientation
    v.addEventListener("enterpictureinpicture", syncPip);
    v.addEventListener("leavepictureinpicture", () => {
        syncPip();
        if (!document.fullscreenElement) unlockOrientation();
    });
    v.addEventListener("webkitpresentationmodechanged", syncPip);
}


/* ==================================
   SCREEN WAKE LOCK
================================== */

async function acquireWake() {
    if (!("wakeLock" in navigator) || wakeLock) return;

    try {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => {
            wakeLock = null;
        });
    }
    catch (error) {
        console.log("Wake lock unavailable:", error);
    }
}

function releaseWake() {
    if (wakeLock) {
        wakeLock.release().catch(() => {});
        wakeLock = null;
    }
}


/* ==================================
   VIEWS + SEARCH
================================== */

function closeSearch() {
    searchOpen = false;
    query = "";
    els.search.value = "";
    els.searchBar.hidden = true;
}

function setView(name) {
    if (name === "search") {
        if (searchOpen) {
            closeSearch();
        }
        else {
            searchOpen = true;
            els.searchBar.hidden = false;
            els.search.focus();
        }

        renderAll();
        return;
    }

    if (searchOpen) closeSearch();

    view = name;

    if (name === "home") {
        category = "ALL";
        window.scrollTo({ top: 0, behavior: "smooth" });
    }

    renderAll();
}


/* ==================================
   EVENTS
================================== */

function bindUI() {
    els.retryBtn.addEventListener("click", () => {
        if (current) playChannel(current);
    });

    els.nextBtn.addEventListener("click", playNext);

    els.favBtn.addEventListener("click", toggleFavorite);

    els.playPause.addEventListener("click", () => {
        if (!current) return;

        if (!els.error.hidden) {
            playChannel(current);
            return;
        }

        if (els.video.paused) tryPlay(generation);
        else els.video.pause();
    });

    els.mute.addEventListener("click", () => {
        els.video.muted = !els.video.muted;
        syncControls();
    });

    els.pipBtn.addEventListener("click", togglePip);
    els.rotateBtn.addEventListener("click", toggleRotate);
    els.fullscreenBtn.addEventListener("click", toggleFullscreen);

    // tap on the video toggles the control bar
    els.frame.addEventListener("click", (event) => {
        if (event.target.closest("button")) return;

        if (els.frame.classList.contains("show-controls")) {
            els.frame.classList.remove("show-controls");
            clearTimeout(hideTimer);
        }
        else {
            showControls();
        }
    });

    els.refresh.addEventListener("click", () => {
        loadPlaylist();
    });

    els.search.addEventListener("input", () => {
        query = els.search.value;
        renderRows();
    });

    els.search.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            closeSearch();
            renderAll();
        }
    });

    document.querySelectorAll(".nav-btn").forEach(btn => {
        btn.addEventListener("click", () => setView(btn.dataset.view));
    });
}


/* ==================================
   ZOOM + GESTURE BLOCK
================================== */

function blockZoom() {
    ["gesturestart", "gesturechange", "gestureend"].forEach(type => {
        document.addEventListener(type, e => e.preventDefault());
    });

    document.addEventListener("touchmove", e => {
        if (e.touches.length > 1) e.preventDefault();
    }, { passive: false });
}


/* ==================================
   INIT
================================== */

function init() {
    bindVideo();
    bindUI();
    blockZoom();

    setBadge("off");
    renderAll();
    loadPlaylist();

    setInterval(() => {
        loadPlaylist({ silent: true });
    }, CONFIG.AUTO_REFRESH_MINUTES * 60 * 1000);

    window.addEventListener("online", () => {
        loadPlaylist({ silent: true });
    });

    document.addEventListener("visibilitychange", () => {
        if (
            document.visibilityState === "visible" &&
            current &&
            !els.video.paused
        ) {
            acquireWake();
        }
    });

    window.addEventListener("pagehide", releaseWake);
}

init();