"use strict";

const CONFIG = Object.freeze({

    // APP INFORMATION
    APP_NAME: "KB TV PRO",
    VERSION: "4.0.0",
    DEVELOPER: "KALLYAN BISWAS",

    // BRANDING
    FALLBACK_LOGO:
    "https://raw.githubusercontent.com/Mrbotrx/Mrbotrx/refs/heads/main/KBPROTV.jpg",

    // PLAYLIST
    PLAYLIST:
    "https://raw.githubusercontent.com/Mrbotrx/All-playlist-pro/refs/heads/main/bestiptvlinks.m3u",

    // AUTO UPDATE
    AUTO_REFRESH: true,
    AUTO_REFRESH_MINUTES: 20,

    // CHANNEL MANAGEMENT
    MAX_CHANNELS: 5000,
    ROW_LIMIT: 50,
    REMOVE_DUPLICATES: true,
    AUTO_CATEGORIZE: true,
    PRESERVE_CHANNEL_ORDER: true,

    // NETWORK
    REQUEST_TIMEOUT: 25000,
    STREAM_TIMEOUT: 15000,
    CONNECTION_RETRIES: 4,
    RETRY_DELAY: 1500,

    // SMART CHANNEL DETECTION
    ENABLE_CHANNEL_CHECK: true,
    AUTO_RECHECK_DEAD: true,
    LIVE_TTL_MS: 30 * 60 * 1000,
    DEAD_TTL_MS: 5 * 60 * 1000,

    // PLAYER ENGINE
    ENABLE_HLS: true,
    ENABLE_M3U: true,
    ENABLE_M3U8: true,
    HLS_MAX_RETRIES: 5,
    HLS_RETRY_DELAY: 2000,
    AUTO_RECONNECT: true,
    AUTO_PLAY_NEXT: false,

    // PLAYBACK
    AUTO_QUALITY: true,
    PREFERRED_QUALITY: "AUTO",
    ENABLE_BUFFER_RECOVERY: true,
    ENABLE_ERROR_RECOVERY: true,

    // UI
    CONTROLS_HIDE_MS: 3000,
    ENABLE_FAVORITES: true,
    ENABLE_SEARCH: true,
    ENABLE_CATEGORY: true,
    ENABLE_RECENTLY_WATCHED: true,

    // PERFORMANCE
    ENABLE_LAZY_LOADING: true,
    ENABLE_CACHE: true,
    ENABLE_SMART_REFRESH: true,
    MAX_CONCURRENT_CHECKS: 8,

    // CHANNEL VISIBILITY
    SHOW_WORKING_CHANNELS: true,
    HIDE_DEAD_CHANNELS: true,
    TEMPORARY_HIDE_ONLY: true,

    // SECURITY
    ENABLE_PLAYER_LOCK: true,
    ENABLE_CHANNEL_PIN: true,

    HIDDEN_GROUPS: ["INFO"]
});