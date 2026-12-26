(() => {
  // src/ads.ts
  var AD_CONFIG = {
    /** Offline-first build: external ad networks are disabled so zero network requests occur. */
    offlineOnly: true,
    onlyOnGameOver: true,
    browserFallbackSeconds: 5
  };
  var AdManager = class {
    config = AD_CONFIG;
    /** No-op in offline mode: never initializes external ad SDKs or waits for network. */
    async init() {
      return;
    }
    /** Disabled in offline mode so internet-dependent ad flows are hidden. */
    canShowAd(_screen) {
      return false;
    }
    /** Disabled in offline mode. */
    async showRewardedReviveAd(_screen) {
      return "dismissed";
    }
  };

  // ../opt/pillowfort/web-kit/platform.ts
  var HOST_STORAGE_TIMEOUT_MS = 2e3;
  var timedOutStorages = /* @__PURE__ */ new WeakSet();
  function getPillowfort() {
    return globalThis.pillowfort;
  }
  function callHostStorage(storage, fn) {
    if (timedOutStorages.has(storage)) {
      return Promise.reject(new Error("Host storage timed out"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timedOutStorages.add(storage);
        console.warn(
          "[web-kit] host storage timed out; falling back to localStorage for this session."
        );
        reject(new Error("Host storage timed out"));
      }, HOST_STORAGE_TIMEOUT_MS);
      Promise.resolve().then(fn).then(
        (value) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            resolve(value);
          }
        },
        (err) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      );
    });
  }
  function readLocalStorage(key, defaultValue) {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      if (raw === null || raw === void 0) return defaultValue;
      return JSON.parse(raw);
    } catch {
      return defaultValue;
    }
  }
  function writeLocalStorage(key, value) {
    try {
      if (value === void 0) {
        globalThis.localStorage?.removeItem(key);
        return;
      }
      const serialized = JSON.stringify(value);
      if (serialized !== void 0) {
        globalThis.localStorage?.setItem(key, serialized);
      }
    } catch {
    }
  }
  async function loadState(key, defaultValue) {
    const storage = getPillowfort()?.storage;
    if (storage?.get) {
      try {
        const value = await callHostStorage(
          storage,
          () => storage.get(key, defaultValue)
        );
        return value === null || value === void 0 ? defaultValue : value;
      } catch {
      }
    }
    return readLocalStorage(key, defaultValue);
  }
  async function saveState(key, value) {
    const storage = getPillowfort()?.storage;
    if (storage?.set) {
      try {
        return await callHostStorage(storage, () => storage.set(key, value));
      } catch {
      }
    }
    writeLocalStorage(key, value);
    return value;
  }

  // ../opt/pillowfort/web-kit/audio.ts
  function clamp01(v) {
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  }
  async function readSavedMute(key) {
    const val = await loadState(key, null);
    return typeof val === "boolean" ? val : null;
  }
  function writeSavedMute(key, muted) {
    void saveState(key, muted);
  }
  function createAudio(options = {}) {
    let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
    let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
    let muted = Boolean(options.muted ?? false);
    const muteStorageKey = options.muteStorageKey;
    const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
    const now = options.now ?? (() => performance.now());
    let ctx = null;
    let masterGain = null;
    let bgmGain = null;
    let sfxGain = null;
    let disposed = false;
    let muteExplicitlySet = false;
    const rawBytes = /* @__PURE__ */ new Map();
    const decoded = /* @__PURE__ */ new Map();
    const pendingLoads = /* @__PURE__ */ new Map();
    const registeredKeys = /* @__PURE__ */ new Set();
    const pendingDecodes = /* @__PURE__ */ new Map();
    const lastSfxAt = /* @__PURE__ */ new Map();
    let currentBgm = null;
    let pendingBgm = null;
    let loadingBgmKey = null;
    let bgmGeneration = 0;
    if (muteStorageKey) {
      void readSavedMute(muteStorageKey).then((saved) => {
        if (!disposed && !muteExplicitlySet && saved !== null) {
          muted = saved;
          syncGains();
        }
      });
    }
    function syncGains() {
      if (masterGain) masterGain.gain.value = muted ? 0 : 1;
      if (bgmGain) bgmGain.gain.value = bgmVolume;
      if (sfxGain) sfxGain.gain.value = sfxVolume;
    }
    function ensureContext() {
      if (disposed) return null;
      if (ctx) return ctx;
      const ctor = options.createContext ?? (() => {
        const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
        if (!AudioCtx) throw new Error("AudioContext unavailable");
        return new AudioCtx();
      });
      try {
        ctx = ctor();
        masterGain = ctx.createGain();
        bgmGain = ctx.createGain();
        sfxGain = ctx.createGain();
        bgmGain.connect(masterGain);
        sfxGain.connect(masterGain);
        masterGain.connect(ctx.destination);
        syncGains();
        return ctx;
      } catch {
        ctx = null;
        return null;
      }
    }
    async function fetchBytes(url) {
      try {
        const res = await fetch(String(url));
        if (!res.ok) return null;
        return await res.arrayBuffer();
      } catch {
        return null;
      }
    }
    async function resolveBuffer(keyOrUrl) {
      if (disposed) return null;
      const cached = decoded.get(keyOrUrl);
      if (cached) return cached;
      const inflight = pendingDecodes.get(keyOrUrl);
      if (inflight) return inflight;
      const task = (async () => {
        try {
          const pendingLoad = pendingLoads.get(keyOrUrl);
          if (pendingLoad) {
            await pendingLoad;
            if (disposed) return null;
            const afterLoad = decoded.get(keyOrUrl);
            if (afterLoad) return afterLoad;
          }
          const audioCtx = ensureContext();
          if (!audioCtx) return null;
          let bytes = rawBytes.get(keyOrUrl);
          if (!bytes) {
            if (registeredKeys.has(keyOrUrl)) return null;
            const fetched = await fetchBytes(keyOrUrl);
            if (!fetched || disposed) return null;
            bytes = fetched;
          }
          const buf = await audioCtx.decodeAudioData(bytes.slice(0));
          if (disposed) return null;
          rawBytes.delete(keyOrUrl);
          decoded.set(keyOrUrl, buf);
          return buf;
        } catch {
          rawBytes.delete(keyOrUrl);
          return null;
        } finally {
          pendingDecodes.delete(keyOrUrl);
        }
      })();
      pendingDecodes.set(keyOrUrl, task);
      return task;
    }
    function stopBgm(fadeMs = 0) {
      bgmGeneration++;
      pendingBgm = null;
      loadingBgmKey = null;
      if (!currentBgm) return;
      const active = currentBgm;
      currentBgm = null;
      try {
        if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
          const t = ctx.currentTime;
          active.gain.gain.cancelScheduledValues?.(t);
          active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
          active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
          active.source.stop(t + fadeMs / 1e3);
        } else {
          active.source.stop();
        }
      } catch {
      }
    }
    function startBgmNow(key, opts, gen) {
      loadingBgmKey = key;
      void resolveBuffer(key).then((buffer) => {
        if (gen === bgmGeneration && loadingBgmKey === key) {
          loadingBgmKey = null;
        }
        if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
          return;
        }
        if (ctx.state === "suspended") {
          pendingBgm = { key, opts };
          return;
        }
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        const targetVol = clamp01(opts.volume ?? 1);
        source.buffer = buffer;
        source.loop = opts.loop ?? true;
        source.connect(gain);
        gain.connect(bgmGain);
        const fadeMs = Math.max(0, opts.fadeMs ?? 0);
        if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
          const t = ctx.currentTime;
          gain.gain.setValueAtTime?.(0, t);
          gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
        } else {
          gain.gain.value = targetVol;
        }
        source.onended = () => {
          if (currentBgm?.source === source) {
            currentBgm = null;
          }
        };
        source.start();
        currentBgm = { key, source, gain };
      });
    }
    function playBgm(keyOrUrl, opts = {}) {
      if (disposed) return;
      if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
      stopBgm(opts.fadeMs ?? 0);
      const gen = ++bgmGeneration;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended") {
        pendingBgm = { key: keyOrUrl, opts };
        return;
      }
      startBgmNow(keyOrUrl, opts, gen);
    }
    async function unlock() {
      if (disposed) return;
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      if (audioCtx.state === "suspended") {
        try {
          await audioCtx.resume();
        } catch {
          return;
        }
      }
      if (audioCtx.state === "running") {
        abort.abort();
        if (pendingBgm && !disposed) {
          const { key, opts } = pendingBgm;
          pendingBgm = null;
          startBgmNow(key, opts, bgmGeneration);
        }
      }
    }
    const abort = new AbortController();
    const win = globalThis.window;
    if (win?.addEventListener) {
      const onGesture = () => {
        void unlock();
      };
      win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
      win.addEventListener("keydown", onGesture, { signal: abort.signal });
    }
    return {
      get context() {
        return ctx;
      },
      get bgmGain() {
        return bgmGain;
      },
      get sfxGain() {
        return sfxGain;
      },
      unlock,
      async load(tracks) {
        if (disposed) return { loaded: [], failed: Object.keys(tracks) };
        const loaded = [];
        const failed = [];
        await Promise.all(
          Object.entries(tracks).map(([key, url]) => {
            registeredKeys.add(key);
            const task = (async () => {
              const bytes = await fetchBytes(url);
              if (!bytes || disposed) {
                failed.push(key);
                return;
              }
              if (ctx) {
                try {
                  const buf = await ctx.decodeAudioData(bytes.slice(0));
                  if (disposed) {
                    failed.push(key);
                    return;
                  }
                  decoded.set(key, buf);
                  loaded.push(key);
                  return;
                } catch {
                  failed.push(key);
                  return;
                }
              }
              rawBytes.set(key, bytes);
              loaded.push(key);
            })();
            const tracked = task.finally(() => {
              if (pendingLoads.get(key) === tracked) {
                pendingLoads.delete(key);
              }
            });
            pendingLoads.set(key, tracked);
            return tracked;
          })
        );
        return { loaded, failed };
      },
      playBgm,
      stopBgm,
      playSfx(keyOrUrl, opts = {}) {
        if (disposed || muted) return;
        const audioCtx = ensureContext();
        if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
        const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
        const t = now();
        const prev = lastSfxAt.get(keyOrUrl);
        if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
        lastSfxAt.set(keyOrUrl, t);
        void resolveBuffer(keyOrUrl).then((buffer) => {
          if (disposed || muted || !buffer || !ctx || !sfxGain) return;
          const source = ctx.createBufferSource();
          const gain = ctx.createGain();
          source.buffer = buffer;
          const baseRate = opts.rate ?? 1;
          const jitter = opts.jitter ?? 0;
          if (source.playbackRate) {
            source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
          }
          gain.gain.value = clamp01(opts.volume ?? 1);
          source.connect(gain);
          gain.connect(sfxGain);
          source.start();
        });
      },
      setMuted(next) {
        muteExplicitlySet = true;
        muted = Boolean(next);
        syncGains();
        if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      },
      toggleMute() {
        muteExplicitlySet = true;
        muted = !muted;
        syncGains();
        if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
        return muted;
      },
      isMuted: () => muted,
      setBgmVolume(volume) {
        bgmVolume = clamp01(volume);
        syncGains();
      },
      setSfxVolume(volume) {
        sfxVolume = clamp01(volume);
        syncGains();
      },
      dispose() {
        disposed = true;
        stopBgm();
        abort.abort();
        const toClose = ctx;
        ctx = null;
        masterGain = null;
        bgmGain = null;
        sfxGain = null;
        void toClose?.close?.().catch(() => {
        });
      }
    };
  }

  // src/audio.ts
  var SoundSystem = class {
    audio;
    noiseBuffer = null;
    whiteNoiseBuffer = null;
    ambientSource = null;
    ambientFilter = null;
    ambientGain = null;
    currentBiome = "forest";
    boostRig = null;
    lastBoostOnsetTime = 0;
    lastEatTime = 0;
    eatStreak = 0;
    lastVenomImpactTime = 0;
    lastNearMissTime = 0;
    lastHeartbeatTime = 0;
    constructor(initialMuted = false) {
      this.audio = createAudio({
        bgmVolume: 0.28,
        sfxVolume: 0.65,
        muted: initialMuted,
        muteStorageKey: "hisss_muted",
        defaultSfxMinGapMs: 35
      });
    }
    async preload() {
    }
    unlockAndStartBgm() {
      this.audio.unlock();
      this.ensureNoiseBuffers();
      this.startBiomeAmbience(this.currentBiome);
    }
    setBiome(biome) {
      this.currentBiome = biome;
      if (this.ambientFilter && this.audio.context) {
        this.tuneBiomeFilter(this.ambientFilter, this.ambientGain, biome, this.audio.context.currentTime);
      }
    }
    ensureNoiseBuffers() {
      const ctx = this.audio.context;
      if (!ctx) return null;
      if (!this.noiseBuffer) {
        const length = ctx.sampleRate * 2;
        const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        for (let i = 0; i < length; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.997 * b0 + white * 0.029;
          b1 = 0.985 * b1 + white * 0.032;
          b2 = 0.95 * b2 + white * 0.048;
          data[i] = (b0 + b1 + b2 + white * 0.18) * 0.55;
        }
        this.noiseBuffer = buffer;
      }
      if (!this.whiteNoiseBuffer) {
        const length = ctx.sampleRate * 2;
        const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < length; i++) {
          data[i] = (Math.random() * 2 - 1) * 0.85;
        }
        this.whiteNoiseBuffer = buffer;
      }
      return this.noiseBuffer;
    }
    startBiomeAmbience(biome) {
      const ctx = this.audio.context;
      const bgmOut = this.audio.bgmGain;
      if (!ctx || !bgmOut || this.ambientSource) return;
      const buf = this.ensureNoiseBuffers();
      if (!buf) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      this.tuneBiomeFilter(filter, gain, biome, ctx.currentTime);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(bgmOut);
      src.start();
      this.ambientSource = src;
      this.ambientFilter = filter;
      this.ambientGain = gain;
    }
    tuneBiomeFilter(filter, gain, biome, t) {
      if (biome === "forest") {
        filter.type = "bandpass";
        filter.frequency.setTargetAtTime(620, t, 0.2);
        filter.Q.setTargetAtTime(0.8, t, 0.2);
        gain?.gain.setTargetAtTime(0.18, t, 0.2);
      } else if (biome === "desert") {
        filter.type = "bandpass";
        filter.frequency.setTargetAtTime(950, t, 0.2);
        filter.Q.setTargetAtTime(1.6, t, 0.2);
        gain?.gain.setTargetAtTime(0.16, t, 0.2);
      } else if (biome === "jungle") {
        filter.type = "lowpass";
        filter.frequency.setTargetAtTime(1100, t, 0.2);
        filter.Q.setTargetAtTime(0.7, t, 0.2);
        gain?.gain.setTargetAtTime(0.2, t, 0.2);
      } else if (biome === "cave") {
        filter.type = "lowpass";
        filter.frequency.setTargetAtTime(240, t, 0.2);
        filter.Q.setTargetAtTime(2.2, t, 0.2);
        gain?.gain.setTargetAtTime(0.22, t, 0.2);
      } else {
        filter.type = "bandpass";
        filter.frequency.setTargetAtTime(1350, t, 0.2);
        filter.Q.setTargetAtTime(1.4, t, 0.2);
        gain?.gain.setTargetAtTime(0.14, t, 0.2);
      }
    }
    setMuted(muted) {
      this.audio.setMuted(muted);
      if (muted) {
        this.stopBoostImmediate();
      }
    }
    isMuted() {
      return this.audio.isMuted();
    }
    toggleMute() {
      const muted = this.audio.toggleMute();
      if (muted) {
        this.stopBoostImmediate();
      }
      return muted;
    }
    suspend() {
      this.stopBoostImmediate();
      if (this.audio.context && this.audio.context.state === "running") {
        void this.audio.context.suspend();
      }
    }
    resume() {
      if (this.audio.context && this.audio.context.state === "suspended" && !this.audio.isMuted()) {
        void this.audio.context.resume();
      }
    }
    getCtx() {
      if (this.audio.isMuted()) return null;
      const ctx = this.audio.context;
      const out = this.audio.sfxGain;
      if (!ctx || !out || ctx.state !== "running") return null;
      this.ensureNoiseBuffers();
      return { ctx, out };
    }
    stopBoostImmediate() {
      const rig = this.boostRig;
      if (!rig) return;
      this.boostRig = null;
      if (rig.stopTimer !== null) {
        window.clearTimeout(rig.stopTimer);
      }
      for (const node of [rig.hissSrc, rig.whooshSrc, rig.rattleSrc, rig.lfo, rig.rattleLfo]) {
        try {
          node.stop();
        } catch {
        }
        try {
          node.disconnect();
        } catch {
        }
      }
      try {
        rig.masterGain.disconnect();
      } catch {
      }
    }
    /**
     * Continuous tactile boosting hiss/whoosh rush with subtle organic LFO modulation,
     * plus a distinct dry keratin rattle layer when using the rattlesnake skin.
     */
    setBoosting(active, hasRattle = false) {
      if (!active) {
        const rig = this.boostRig;
        if (!rig || rig.fadingOut) return;
        rig.fadingOut = true;
        const ctx2 = this.audio.context;
        if (ctx2 && ctx2.state === "running") {
          const t2 = ctx2.currentTime;
          rig.masterGain.gain.cancelScheduledValues(t2);
          rig.masterGain.gain.setTargetAtTime(1e-4, t2, 0.045);
          rig.stopTimer = window.setTimeout(() => {
            if (this.boostRig === rig && rig.fadingOut) {
              this.stopBoostImmediate();
            }
          }, 230);
        } else {
          this.stopBoostImmediate();
        }
        return;
      }
      const env = this.getCtx();
      if (!env || !this.noiseBuffer || !this.whiteNoiseBuffer) {
        this.stopBoostImmediate();
        return;
      }
      const { ctx, out } = env;
      const t = ctx.currentTime;
      if (this.boostRig) {
        const rig = this.boostRig;
        if (rig.fadingOut) {
          rig.fadingOut = false;
          if (rig.stopTimer !== null) {
            window.clearTimeout(rig.stopTimer);
            rig.stopTimer = null;
          }
          rig.masterGain.gain.cancelScheduledValues(t);
          rig.masterGain.gain.setTargetAtTime(1, t, 0.035);
        }
        rig.rattleGain.gain.setTargetAtTime(hasRattle ? 0.24 : 1e-4, t, 0.04);
        return;
      }
      const masterGain = ctx.createGain();
      masterGain.gain.setValueAtTime(1e-4, t);
      masterGain.gain.setTargetAtTime(1, t, 0.035);
      masterGain.connect(out);
      const lfo = ctx.createOscillator();
      lfo.type = "sine";
      lfo.frequency.setValueAtTime(3.6, t);
      const hissSrc = ctx.createBufferSource();
      hissSrc.buffer = this.whiteNoiseBuffer;
      hissSrc.loop = true;
      const hissFilter = ctx.createBiquadFilter();
      hissFilter.type = "bandpass";
      hissFilter.frequency.setValueAtTime(3650, t);
      hissFilter.Q.setValueAtTime(2.5, t);
      const hissLfoDepth = ctx.createGain();
      hissLfoDepth.gain.setValueAtTime(520, t);
      lfo.connect(hissLfoDepth);
      hissLfoDepth.connect(hissFilter.frequency);
      const hissGain = ctx.createGain();
      hissGain.gain.setValueAtTime(0.115, t);
      const hissAmpMod = ctx.createGain();
      hissAmpMod.gain.setValueAtTime(0.022, t);
      lfo.connect(hissAmpMod);
      hissAmpMod.connect(hissGain.gain);
      hissSrc.connect(hissFilter);
      hissFilter.connect(hissGain);
      hissGain.connect(masterGain);
      const whooshSrc = ctx.createBufferSource();
      whooshSrc.buffer = this.noiseBuffer;
      whooshSrc.loop = true;
      const whooshFilter = ctx.createBiquadFilter();
      whooshFilter.type = "bandpass";
      whooshFilter.frequency.setValueAtTime(560, t);
      whooshFilter.Q.setValueAtTime(1.15, t);
      const whooshLfoDepth = ctx.createGain();
      whooshLfoDepth.gain.setValueAtTime(115, t);
      lfo.connect(whooshLfoDepth);
      whooshLfoDepth.connect(whooshFilter.frequency);
      const whooshGain = ctx.createGain();
      whooshGain.gain.setValueAtTime(0.24, t);
      whooshSrc.connect(whooshFilter);
      whooshFilter.connect(whooshGain);
      whooshGain.connect(masterGain);
      const rattleSrc = ctx.createBufferSource();
      rattleSrc.buffer = this.whiteNoiseBuffer;
      rattleSrc.loop = true;
      const rattleHp = ctx.createBiquadFilter();
      rattleHp.type = "highpass";
      rattleHp.frequency.setValueAtTime(4600, t);
      const rattleBp = ctx.createBiquadFilter();
      rattleBp.type = "bandpass";
      rattleBp.frequency.setValueAtTime(6500, t);
      rattleBp.Q.setValueAtTime(3, t);
      const rattleBodyBp = ctx.createBiquadFilter();
      rattleBodyBp.type = "bandpass";
      rattleBodyBp.frequency.setValueAtTime(3850, t);
      rattleBodyBp.Q.setValueAtTime(4.2, t);
      const rattleModGain = ctx.createGain();
      rattleModGain.gain.setValueAtTime(0.55, t);
      const rattleLfo = ctx.createOscillator();
      rattleLfo.type = "triangle";
      rattleLfo.frequency.setValueAtTime(38, t);
      const rattleLfoDepth = ctx.createGain();
      rattleLfoDepth.gain.setValueAtTime(0.48, t);
      rattleLfo.connect(rattleLfoDepth);
      rattleLfoDepth.connect(rattleModGain.gain);
      const rattleGain = ctx.createGain();
      rattleGain.gain.setValueAtTime(hasRattle ? 0.24 : 1e-4, t);
      rattleSrc.connect(rattleHp);
      rattleHp.connect(rattleBp);
      rattleHp.connect(rattleBodyBp);
      rattleBp.connect(rattleModGain);
      rattleBodyBp.connect(rattleModGain);
      rattleModGain.connect(rattleGain);
      rattleGain.connect(masterGain);
      const randOffset = Math.random() * 1.2;
      hissSrc.start(t, randOffset);
      whooshSrc.start(t, (randOffset + 0.5) % 1.5);
      rattleSrc.start(t, (randOffset + 0.9) % 1.5);
      lfo.start(t);
      rattleLfo.start(t);
      this.boostRig = {
        hissSrc,
        whooshSrc,
        rattleSrc,
        lfo,
        rattleLfo,
        masterGain,
        rattleGain,
        fadingOut: false,
        stopTimer: null
      };
      const nowMs = performance.now();
      if (nowMs - this.lastBoostOnsetTime > 220) {
        this.lastBoostOnsetTime = nowMs;
        const puff = ctx.createBufferSource();
        puff.buffer = this.whiteNoiseBuffer;
        const pBp = ctx.createBiquadFilter();
        pBp.type = "bandpass";
        pBp.frequency.setValueAtTime(2400, t);
        pBp.frequency.exponentialRampToValueAtTime(4600, t + 0.09);
        pBp.Q.setValueAtTime(2, t);
        const pGain = ctx.createGain();
        pGain.gain.setValueAtTime(1e-3, t);
        pGain.gain.linearRampToValueAtTime(0.14, t + 0.018);
        pGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.11);
        puff.connect(pBp);
        pBp.connect(pGain);
        pGain.connect(out);
        puff.start(t, Math.random() * 1.4, 0.12);
      }
    }
    /** Backwards-compatible boost tick wrapper */
    playBoostTick(hasRattle = false) {
      this.setBoosting(true, hasRattle);
    }
    /**
     * Crisp, satisfying organic crunch & wet gulp when eating pellets/prey.
     * Includes combo pitch variation so consecutive pickups feel lively,
     * plus a richer double-crunch for larger/special prey.
     */
    playEat(isSpecial = false, preyValue = 1) {
      const nowMs = performance.now();
      if (!isSpecial && nowMs - this.lastEatTime < 55) return;
      if (nowMs - this.lastEatTime < 440) {
        this.eatStreak = Math.min(8, this.eatStreak + 1);
      } else {
        this.eatStreak = 0;
      }
      this.lastEatTime = nowMs;
      const env = this.getCtx();
      if (!env || !this.noiseBuffer || !this.whiteNoiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const isLarge = isSpecial || preyValue >= 2.2;
      const streakMult = 1 + this.eatStreak * 0.032;
      const jitter = 0.92 + Math.random() * 0.16;
      const sizePitch = isSpecial ? 0.92 : isLarge ? 0.88 : 1;
      const pitch = streakMult * jitter * sizePitch;
      const crunchSrc = ctx.createBufferSource();
      crunchSrc.buffer = this.whiteNoiseBuffer;
      const crunchBp = ctx.createBiquadFilter();
      crunchBp.type = "bandpass";
      crunchBp.frequency.setValueAtTime(Math.min(4800, 1450 * pitch), t);
      crunchBp.frequency.exponentialRampToValueAtTime(Math.max(420, 820 * pitch), t + 0.075);
      crunchBp.Q.setValueAtTime(2, t);
      const crunchDur = isSpecial ? 0.11 : isLarge ? 0.09 : 0.068;
      const crunchGain = ctx.createGain();
      crunchGain.gain.setValueAtTime(1e-3, t);
      crunchGain.gain.linearRampToValueAtTime(isSpecial ? 0.28 : isLarge ? 0.23 : 0.18, t + 6e-3);
      crunchGain.gain.exponentialRampToValueAtTime(1e-3, t + crunchDur);
      crunchSrc.connect(crunchBp);
      crunchBp.connect(crunchGain);
      crunchGain.connect(out);
      crunchSrc.start(t, Math.random() * 1.4, crunchDur + 0.02);
      if (isLarge) {
        const t2 = t + 0.032;
        const crunch2 = ctx.createBufferSource();
        crunch2.buffer = this.whiteNoiseBuffer;
        const bp2 = ctx.createBiquadFilter();
        bp2.type = "bandpass";
        bp2.frequency.setValueAtTime(Math.min(5200, 1850 * pitch), t2);
        bp2.frequency.exponentialRampToValueAtTime(Math.max(480, 960 * pitch), t2 + 0.07);
        bp2.Q.setValueAtTime(2.3, t2);
        const g2 = ctx.createGain();
        g2.gain.setValueAtTime(1e-3, t2);
        g2.gain.linearRampToValueAtTime(isSpecial ? 0.24 : 0.16, t2 + 7e-3);
        g2.gain.exponentialRampToValueAtTime(1e-3, t2 + 0.085);
        crunch2.connect(bp2);
        bp2.connect(g2);
        g2.connect(out);
        crunch2.start(t2, Math.random() * 1.4, 0.1);
      }
      const gulp = ctx.createOscillator();
      const gGain = ctx.createGain();
      gulp.type = "sine";
      const gulpStartFreq = (isSpecial ? 230 : isLarge ? 185 : 175) * pitch;
      gulp.frequency.setValueAtTime(gulpStartFreq, t);
      gulp.frequency.exponentialRampToValueAtTime(Math.max(55, 72 * sizePitch), t + 0.068);
      gGain.gain.setValueAtTime(1e-3, t);
      gGain.gain.linearRampToValueAtTime(isSpecial ? 0.19 : isLarge ? 0.14 : 0.1, t + 8e-3);
      gGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.078);
      gulp.connect(gGain);
      gGain.connect(out);
      gulp.start(t);
      gulp.stop(t + 0.085);
      if (isSpecial) {
        for (const [offset, freq] of [
          [0.012, 587.33],
          [0.068, 783.99]
        ]) {
          const osc = ctx.createOscillator();
          const og = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(freq * jitter, t + offset);
          og.gain.setValueAtTime(1e-3, t + offset);
          og.gain.linearRampToValueAtTime(0.11, t + offset + 0.01);
          og.gain.exponentialRampToValueAtTime(1e-3, t + offset + 0.15);
          osc.connect(og);
          og.connect(out);
          osc.start(t + offset);
          osc.stop(t + offset + 0.16);
        }
      }
    }
    /** Low heartbeat when a larger enemy is close (proximity 0..1) */
    playHeartbeat(proximity) {
      const intervalMs = 880 - proximity * 420;
      const nowMs = performance.now();
      if (nowMs - this.lastHeartbeatTime < intervalMs) return;
      this.lastHeartbeatTime = nowMs;
      const env = this.getCtx();
      if (!env) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const vol = 0.08 + proximity * 0.2;
      for (const [offset, freq, amp] of [
        [0, 58, vol],
        [0.14, 46, vol * 0.72]
      ]) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, t + offset);
        osc.frequency.exponentialRampToValueAtTime(30, t + offset + 0.11);
        gain.gain.setValueAtTime(amp, t + offset);
        gain.gain.exponentialRampToValueAtTime(1e-3, t + offset + 0.12);
        osc.connect(gain);
        gain.connect(out);
        osc.start(t + offset);
        osc.stop(t + offset + 0.13);
      }
    }
    /**
     * Tense, organic close-call cue when player's head narrowly grazes a rival snake:
     * Doppler air-slip whoosh + dry scale rustle/breath-catch + low tense heart-thump.
     */
    playNearMiss(intensity = 0.7, isHeadGraze = false) {
      const nowMs = performance.now();
      if (nowMs - this.lastNearMissTime < 900) return;
      this.lastNearMissTime = nowMs;
      const env = this.getCtx();
      if (!env || !this.noiseBuffer || !this.whiteNoiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const c = Math.max(0.25, Math.min(1, intensity));
      const whoosh = ctx.createBufferSource();
      whoosh.buffer = this.noiseBuffer;
      const wBp = ctx.createBiquadFilter();
      wBp.type = "bandpass";
      wBp.frequency.setValueAtTime(480, t);
      wBp.frequency.exponentialRampToValueAtTime(1750 + c * 650, t + 0.085);
      wBp.frequency.exponentialRampToValueAtTime(360, t + 0.26);
      wBp.Q.setValueAtTime(2.6, t);
      const wGain = ctx.createGain();
      wGain.gain.setValueAtTime(1e-3, t);
      wGain.gain.linearRampToValueAtTime(0.2 + c * 0.14, t + 0.075);
      wGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.27);
      whoosh.connect(wBp);
      wBp.connect(wGain);
      wGain.connect(out);
      whoosh.start(t, Math.random() * 1.2, 0.29);
      const rustle = ctx.createBufferSource();
      rustle.buffer = this.whiteNoiseBuffer;
      const rBp = ctx.createBiquadFilter();
      rBp.type = "bandpass";
      rBp.frequency.setValueAtTime(3200, t + 0.03);
      rBp.frequency.exponentialRampToValueAtTime(1850, t + 0.16);
      rBp.Q.setValueAtTime(2.2, t + 0.03);
      const rGain = ctx.createGain();
      rGain.gain.setValueAtTime(1e-3, t + 0.03);
      rGain.gain.linearRampToValueAtTime(0.1 + c * 0.08, t + 0.07);
      rGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.17);
      rustle.connect(rBp);
      rBp.connect(rGain);
      rGain.connect(out);
      rustle.start(t + 0.03, Math.random() * 1.4, 0.16);
      const thump = ctx.createOscillator();
      const tGain = ctx.createGain();
      thump.type = "sine";
      thump.frequency.setValueAtTime(isHeadGraze ? 74 : 62, t);
      thump.frequency.exponentialRampToValueAtTime(32, t + 0.14);
      tGain.gain.setValueAtTime(1e-3, t);
      tGain.gain.linearRampToValueAtTime(0.15 + c * 0.16, t + 0.012);
      tGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.15);
      thump.connect(tGain);
      tGain.connect(out);
      thump.start(t);
      thump.stop(t + 0.16);
      if (isHeadGraze || c > 0.72) {
        const dub = ctx.createOscillator();
        const dGain = ctx.createGain();
        dub.type = "sine";
        dub.frequency.setValueAtTime(52, t + 0.11);
        dub.frequency.exponentialRampToValueAtTime(28, t + 0.21);
        dGain.gain.setValueAtTime(1e-3, t + 0.11);
        dGain.gain.linearRampToValueAtTime(0.12 * c, t + 0.122);
        dGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.22);
        dub.connect(dGain);
        dGain.connect(out);
        dub.start(t + 0.11);
        dub.stop(t + 0.23);
      }
    }
    /** Sharp, wet, pressurized venom spit/hiss burst */
    playVenomSpit() {
      const env = this.getCtx();
      if (!env || !this.noiseBuffer || !this.whiteNoiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const jet = ctx.createBufferSource();
      jet.buffer = this.whiteNoiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(4400, t);
      bp.frequency.exponentialRampToValueAtTime(1300, t + 0.17);
      bp.Q.setValueAtTime(2.6, t);
      const jGain = ctx.createGain();
      jGain.gain.setValueAtTime(1e-3, t);
      jGain.gain.linearRampToValueAtTime(0.3, t + 8e-3);
      jGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.18);
      jet.connect(bp);
      bp.connect(jGain);
      jGain.connect(out);
      jet.start(t, Math.random() * 1.4, 0.2);
      const squirt = ctx.createOscillator();
      const sGain = ctx.createGain();
      squirt.type = "sine";
      squirt.frequency.setValueAtTime(760, t);
      squirt.frequency.exponentialRampToValueAtTime(210, t + 0.055);
      sGain.gain.setValueAtTime(1e-3, t);
      sGain.gain.linearRampToValueAtTime(0.21, t + 6e-3);
      sGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.062);
      squirt.connect(sGain);
      sGain.connect(out);
      squirt.start(t);
      squirt.stop(t + 0.068);
      const drop = ctx.createOscillator();
      const dGain = ctx.createGain();
      drop.type = "triangle";
      drop.frequency.setValueAtTime(1620, t + 0.018);
      drop.frequency.exponentialRampToValueAtTime(860, t + 0.062);
      dGain.gain.setValueAtTime(1e-3, t + 0.018);
      dGain.gain.linearRampToValueAtTime(0.09, t + 0.025);
      dGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.068);
      drop.connect(dGain);
      dGain.connect(out);
      drop.start(t + 0.018);
      drop.stop(t + 0.075);
      const mist = ctx.createBufferSource();
      mist.buffer = this.whiteNoiseBuffer;
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.setValueAtTime(3600, t);
      const mGain = ctx.createGain();
      mGain.gain.setValueAtTime(1e-3, t);
      mGain.gain.linearRampToValueAtTime(0.11, t + 0.022);
      mGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.19);
      mist.connect(hp);
      hp.connect(mGain);
      mGain.connect(out);
      mist.start(t, Math.random() * 1.4, 0.21);
    }
    /** Wet splat & acidic sizzle when venom impacts a rival snake or splashes out */
    playVenomImpact(isHit = true, distanceScale = 1) {
      const nowMs = performance.now();
      if (nowMs - this.lastVenomImpactTime < 40) return;
      this.lastVenomImpactTime = nowMs;
      const env = this.getCtx();
      if (!env || !this.noiseBuffer || !this.whiteNoiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const scale = Math.max(0.15, Math.min(1, distanceScale));
      const hitMult = isHit ? 1 : 0.6;
      const pop = ctx.createOscillator();
      const pGain = ctx.createGain();
      pop.type = "sine";
      pop.frequency.setValueAtTime(isHit ? 290 : 230, t);
      pop.frequency.exponentialRampToValueAtTime(84, t + 0.06);
      pGain.gain.setValueAtTime(1e-3, t);
      pGain.gain.linearRampToValueAtTime(0.2 * scale * hitMult, t + 6e-3);
      pGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.068);
      pop.connect(pGain);
      pGain.connect(out);
      pop.start(t);
      pop.stop(t + 0.075);
      const splat = ctx.createBufferSource();
      splat.buffer = this.noiseBuffer;
      const sBp = ctx.createBiquadFilter();
      sBp.type = "bandpass";
      sBp.frequency.setValueAtTime(1080, t);
      sBp.frequency.exponentialRampToValueAtTime(380, t + 0.09);
      sBp.Q.setValueAtTime(2, t);
      const sGain = ctx.createGain();
      sGain.gain.setValueAtTime(1e-3, t);
      sGain.gain.linearRampToValueAtTime(0.22 * scale * hitMult, t + 8e-3);
      sGain.gain.exponentialRampToValueAtTime(1e-3, t + 0.1);
      splat.connect(sBp);
      sBp.connect(sGain);
      sGain.connect(out);
      splat.start(t, Math.random() * 1.4, 0.11);
      const sizzleDur = isHit ? 0.28 : 0.11;
      const sizzle = ctx.createBufferSource();
      sizzle.buffer = this.whiteNoiseBuffer;
      const szHp = ctx.createBiquadFilter();
      szHp.type = "highpass";
      szHp.frequency.setValueAtTime(3800, t);
      const szBp = ctx.createBiquadFilter();
      szBp.type = "bandpass";
      szBp.frequency.setValueAtTime(6100, t);
      szBp.Q.setValueAtTime(1.4, t);
      const szGain = ctx.createGain();
      szGain.gain.setValueAtTime(1e-3, t);
      szGain.gain.linearRampToValueAtTime((isHit ? 0.17 : 0.06) * scale, t + 0.018);
      szGain.gain.exponentialRampToValueAtTime(1e-3, t + sizzleDur);
      sizzle.connect(szHp);
      szHp.connect(szBp);
      szBp.connect(szGain);
      szGain.connect(out);
      sizzle.start(t, Math.random() * 1.4, sizzleDur + 0.02);
      if (isHit) {
        for (const [offset, freq] of [
          [0.055, 5200],
          [0.125, 6800]
        ]) {
          const crk = ctx.createBufferSource();
          crk.buffer = this.whiteNoiseBuffer;
          const cBp = ctx.createBiquadFilter();
          cBp.type = "bandpass";
          cBp.frequency.setValueAtTime(freq, t + offset);
          cBp.Q.setValueAtTime(3.2, t + offset);
          const cGain = ctx.createGain();
          cGain.gain.setValueAtTime(1e-3, t + offset);
          cGain.gain.linearRampToValueAtTime(0.085 * scale, t + offset + 5e-3);
          cGain.gain.exponentialRampToValueAtTime(1e-3, t + offset + 0.032);
          crk.connect(cBp);
          cBp.connect(cGain);
          cGain.connect(out);
          crk.start(t + offset, Math.random() * 1.4, 0.04);
        }
      }
    }
    playShed() {
      const env = this.getCtx();
      if (!env || !this.noiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(2100, t);
      bp.frequency.linearRampToValueAtTime(3600, t + 0.35);
      bp.Q.setValueAtTime(1.5, t);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.01, t);
      g.gain.linearRampToValueAtTime(0.22, t + 0.1);
      g.gain.exponentialRampToValueAtTime(1e-3, t + 0.4);
      src.connect(bp);
      bp.connect(g);
      g.connect(out);
      src.start(t, Math.random(), 0.42);
    }
    playEagleScreech() {
      const env = this.getCtx();
      if (!env) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(1850, t);
      osc.frequency.exponentialRampToValueAtTime(2350, t + 0.12);
      osc.frequency.exponentialRampToValueAtTime(1150, t + 0.55);
      g.gain.setValueAtTime(1e-3, t);
      g.gain.linearRampToValueAtTime(0.16, t + 0.06);
      g.gain.exponentialRampToValueAtTime(1e-3, t + 0.58);
      osc.connect(g);
      g.connect(out);
      osc.start(t);
      osc.stop(t + 0.6);
    }
    playPowerUp() {
      const env = this.getCtx();
      if (!env) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      for (const [offset, freq] of [
        [0, 392],
        [0.08, 523.25]
      ]) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, t + offset);
        gain.gain.setValueAtTime(0.18, t + offset);
        gain.gain.exponentialRampToValueAtTime(1e-3, t + offset + 0.16);
        osc.connect(gain);
        gain.connect(out);
        osc.start(t + offset);
        osc.stop(t + offset + 0.17);
      }
    }
    playKill() {
      const env = this.getCtx();
      if (!env || !this.noiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(180, t);
      osc.frequency.exponentialRampToValueAtTime(52, t + 0.18);
      gain.gain.setValueAtTime(0.28, t);
      gain.gain.exponentialRampToValueAtTime(1e-3, t + 0.2);
      osc.connect(gain);
      gain.connect(out);
      osc.start(t);
      osc.stop(t + 0.22);
      this.playEat(true);
    }
    playShieldBreak() {
      const env = this.getCtx();
      if (!env || !this.noiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(1200, t);
      bp.frequency.exponentialRampToValueAtTime(320, t + 0.2);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.28, t);
      g.gain.exponentialRampToValueAtTime(1e-3, t + 0.22);
      src.connect(bp);
      bp.connect(g);
      g.connect(out);
      src.start(t, Math.random(), 0.24);
    }
    playDeath() {
      const env = this.getCtx();
      if (!env || !this.noiseBuffer) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(140, t);
      osc.frequency.exponentialRampToValueAtTime(38, t + 0.36);
      gain.gain.setValueAtTime(0.32, t);
      gain.gain.exponentialRampToValueAtTime(1e-3, t + 0.38);
      osc.connect(gain);
      gain.connect(out);
      osc.start(t);
      osc.stop(t + 0.4);
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(1200, t);
      lp.frequency.exponentialRampToValueAtTime(240, t + 0.35);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.22, t);
      ng.gain.exponentialRampToValueAtTime(1e-3, t + 0.36);
      src.connect(lp);
      lp.connect(ng);
      ng.connect(out);
      src.start(t, Math.random(), 0.38);
    }
    /** Natural celebratory wooden chime arpeggio + gentle leaf rustle on victory */
    playVictory() {
      const env = this.getCtx();
      if (!env) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const notes = [
        [0, 523.25, 0.22],
        [0.11, 659.25, 0.22],
        [0.22, 783.99, 0.24],
        [0.34, 1046.5, 0.28]
      ];
      for (const [offset, freq, amp] of notes) {
        const start = t + offset;
        const decay = offset >= 0.3 ? 0.55 : 0.28;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(1e-3, start);
        gain.gain.linearRampToValueAtTime(amp, start + 0.012);
        gain.gain.exponentialRampToValueAtTime(1e-3, start + decay);
        osc.connect(gain);
        gain.connect(out);
        osc.start(start);
        osc.stop(start + decay + 0.02);
        const overtone = ctx.createOscillator();
        const oGain = ctx.createGain();
        overtone.type = "triangle";
        overtone.frequency.setValueAtTime(freq * 2, start);
        oGain.gain.setValueAtTime(1e-3, start);
        oGain.gain.linearRampToValueAtTime(amp * 0.22, start + 8e-3);
        oGain.gain.exponentialRampToValueAtTime(1e-3, start + decay * 0.45);
        overtone.connect(oGain);
        oGain.connect(out);
        overtone.start(start);
        overtone.stop(start + decay * 0.5);
      }
      if (this.noiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(1600, t);
        bp.frequency.linearRampToValueAtTime(2600, t + 0.45);
        bp.Q.setValueAtTime(1.4, t);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(1e-3, t);
        ng.gain.linearRampToValueAtTime(0.09, t + 0.08);
        ng.gain.exponentialRampToValueAtTime(1e-3, t + 0.5);
        src.connect(bp);
        bp.connect(ng);
        ng.connect(out);
        src.start(t, Math.random(), 0.52);
      }
    }
    /** Soft tactile wooden UI click (no synth beep) */
    playClick() {
      const env = this.getCtx();
      if (!env) return;
      const { ctx, out } = env;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(320, t);
      osc.frequency.exponentialRampToValueAtTime(140, t + 0.032);
      gain.gain.setValueAtTime(0.14, t);
      gain.gain.exponentialRampToValueAtTime(1e-3, t + 0.038);
      osc.connect(gain);
      gain.connect(out);
      osc.start(t);
      osc.stop(t + 0.042);
    }
    dispose() {
      this.stopBoostImmediate();
      try {
        this.ambientSource?.stop();
      } catch {
      }
      this.ambientSource = null;
      this.audio.dispose();
    }
  };

  // src/config.ts
  var ARENA_RADIUS = 2500;
  var BASE_FOOD_TARGET = 460;
  var SPECIAL_FOOD_TARGET = 18;
  var POWERUP_TARGET = 11;
  var BOT_COUNT = 18;
  var TIMED_MODE_SECONDS = 180;
  var TEAM_TARGET_SCORE = 3e3;
  var HIGH_SCORE_MILESTONE = 300;
  var HIDING_SPOT_COUNT = 20;
  var WORM_BASE_SPEED = 205;
  var WORM_BOOST_MULTIPLIER = 1.76;
  var WORM_TURN_RATE = 5.3;
  var WORM_MIN_MASS = 16;
  var WORM_START_MASS = 28;
  var BOOST_MASS_COST_PER_SEC = 5.2;
  var VENOM_COOLDOWN = 6.5;
  var VENOM_SPEED = 640;
  var VENOM_SLOW_DURATION = 3;
  var VENOM_SLOW_FACTOR = 0.55;
  var SHED_MILESTONES = [55, 95, 145, 210, 290, 390, 520, 680, 900];
  var PALETTE = {
    forestGreen: "#2F4F2F",
    moss: "#5B7B3A",
    sand: "#D8C79A",
    clay: "#A8643C",
    barkBrown: "#4A3626",
    boneWhite: "#F2EBDD",
    warningRed: "#B23A2E",
    accentAmber: "#E0A030"
  };
  var RARITY_COLORS = {
    common: "#5B7B3A",
    rare: "#2F4F2F",
    epic: "#A8643C",
    legendary: "#E0A030"
  };
  var PREY_TYPES = ["mouse", "frog", "egg", "bird", "fruit", "insect"];
  var PREY_STATS = {
    insect: { value: 1, radius: 7.5, hunger: 8, color: "#5B7B3A" },
    fruit: { value: 1.3, radius: 8.5, hunger: 11, color: "#B23A2E" },
    egg: { value: 1.8, radius: 9.5, hunger: 14, color: "#F2EBDD" },
    frog: { value: 2.2, radius: 10.5, hunger: 17, color: "#5B7B3A" },
    mouse: { value: 2.6, radius: 11.5, hunger: 20, color: "#9C8D7B" },
    bird: { value: 3, radius: 11.5, hunger: 22, color: "#A8643C" },
    golden_prey: { value: 7.5, radius: 14.5, hunger: 36, color: "#E0A030" }
  };
  var POWERUP_INFO = {
    magnet: {
      name: "Scent Pull",
      icon: "magnet",
      color: "#A8643C",
      duration: 10,
      desc: "Draws nearby prey"
    },
    shield: {
      name: "Thick Scales",
      icon: "shield",
      color: "#2F4F2F",
      duration: 10,
      desc: "Survive one hit"
    },
    speed: {
      name: "Adrenaline",
      icon: "speed",
      color: "#E0A030",
      duration: 8,
      desc: "Free boost, no shrink"
    },
    double: {
      name: "2x Feast",
      icon: "double",
      color: "#5B7B3A",
      duration: 10,
      desc: "Double points"
    },
    ghost: {
      name: "Mist Slip",
      icon: "ghost",
      color: "#4A3626",
      duration: 7,
      desc: "Phase through snakes"
    },
    camouflage: {
      name: "Camouflage",
      icon: "camo",
      color: "#5B7B3A",
      duration: 10,
      desc: "Blend into ground"
    }
  };
  var POWERUP_TYPES = ["magnet", "shield", "speed", "double", "ghost", "camouflage"];
  var SKINS = [
    {
      id: "reticulated_python",
      name: "Reticulated Python",
      species: "Malayopython reticulatus",
      rarity: "common",
      baseColor: "#B8955E",
      secondaryColor: "#664628",
      accentColor: "#36271A",
      bellyColor: "#E5D5B2",
      eyeColor: "#D69A3A",
      colors: ["#B8955E", "#664628", "#36271A"],
      unlockType: "free",
      unlockValue: 0,
      description: "Diamond geometric tan, brown & dark bark pattern"
    },
    {
      id: "corn_snake",
      name: "Corn Snake",
      species: "Pantherophis guttatus",
      rarity: "common",
      baseColor: "#CC6E33",
      secondaryColor: "#9E3124",
      accentColor: "#3A281E",
      bellyColor: "#EDE0C8",
      eyeColor: "#D68638",
      colors: ["#CC6E33", "#9E3124", "#3A281E"],
      unlockType: "free",
      unlockValue: 0,
      description: "Warm russet with dark-outlined crimson saddles"
    },
    {
      id: "ball_python",
      name: "Ball Python",
      species: "Python regius",
      rarity: "common",
      baseColor: "#4A3626",
      secondaryColor: "#C49645",
      accentColor: "#2E2016",
      bellyColor: "#E4D8BE",
      eyeColor: "#A87D43",
      colors: ["#4A3626", "#C49645", "#2E2016"],
      unlockType: "free",
      unlockValue: 0,
      description: "Rich bark brown with golden-ochre blotches"
    },
    {
      id: "green_tree_python",
      name: "Green Tree Python",
      species: "Morelia viridis",
      rarity: "rare",
      baseColor: "#4E8C44",
      secondaryColor: "#DCE8DF",
      accentColor: "#2B5427",
      bellyColor: "#C9D98A",
      eyeColor: "#D9C952",
      colors: ["#4E8C44", "#DCE8DF", "#2B5427"],
      unlockType: "coins",
      unlockValue: 120,
      description: "Canopy leaf green with pale dorsal dashes"
    },
    {
      id: "coral_snake",
      name: "Coral Snake",
      species: "Micrurus fulvius",
      rarity: "rare",
      baseColor: "#B23A2E",
      secondaryColor: "#E0B446",
      accentColor: "#2D2520",
      bellyColor: "#E8C8A2",
      eyeColor: "#3A2C26",
      colors: ["#B23A2E", "#E0B446", "#2D2520"],
      unlockType: "coins",
      unlockValue: 150,
      description: "Venomous red, ochre-yellow & charcoal rings"
    },
    {
      id: "milk_snake",
      name: "Milk Snake",
      species: "Lampropeltis triangulum",
      rarity: "rare",
      baseColor: "#B53B2C",
      secondaryColor: "#EAE0CC",
      accentColor: "#2C2622",
      bellyColor: "#EDE4D2",
      eyeColor: "#8F3C28",
      colors: ["#B53B2C", "#2C2622", "#EAE0CC"],
      unlockType: "level",
      unlockValue: 2,
      description: "Red, dark bark & cream tricolored bands"
    },
    {
      id: "western_diamondback",
      name: "Western Diamondback",
      species: "Crotalus atrox",
      rarity: "epic",
      baseColor: "#A89172",
      secondaryColor: "#59422C",
      accentColor: "#E5DCC8",
      bellyColor: "#DDD2BC",
      eyeColor: "#C4A156",
      colors: ["#A89172", "#59422C", "#E5DCC8"],
      unlockType: "coins",
      unlockValue: 240,
      hasRattle: true,
      description: "Diamond blotches, banded tail & boost rattle"
    },
    {
      id: "black_mamba",
      name: "Black Mamba",
      species: "Dendroaspis polylepis",
      rarity: "epic",
      baseColor: "#464A47",
      secondaryColor: "#5E645F",
      accentColor: "#2E312E",
      bellyColor: "#B2B8AB",
      eyeColor: "#8C7A56",
      colors: ["#464A47", "#5E645F", "#B2B8AB"],
      unlockType: "level",
      unlockValue: 4,
      description: "Sleek olive-charcoal scales with pale slate belly"
    },
    {
      id: "emerald_tree_boa",
      name: "Emerald Tree Boa",
      species: "Corallus caninus",
      rarity: "epic",
      baseColor: "#2F6F42",
      secondaryColor: "#EDEBE1",
      accentColor: "#1E4A2B",
      bellyColor: "#DFD67E",
      eyeColor: "#E0B843",
      colors: ["#2F6F42", "#EDEBE1", "#DFD67E"],
      unlockType: "coins",
      unlockValue: 280,
      description: "Deep forest emerald with crisp ivory zigzags"
    },
    {
      id: "king_cobra",
      name: "King Cobra",
      species: "Ophiophagus hannah",
      rarity: "legendary",
      baseColor: "#565C3A",
      secondaryColor: "#363A24",
      accentColor: "#D8C79A",
      bellyColor: "#E2D4A6",
      eyeColor: "#D49D2A",
      colors: ["#565C3A", "#D8C79A", "#363A24"],
      unlockType: "coins",
      unlockValue: 420,
      hasHood: true,
      iridescent: true,
      description: "Olive bands, pale chevrons & flaring boost hood"
    },
    {
      id: "albino_burmese",
      name: "Albino Burmese",
      species: "Python bivittatus",
      rarity: "legendary",
      baseColor: "#E0B94E",
      secondaryColor: "#F5EEDB",
      accentColor: "#B8872C",
      bellyColor: "#F7F3E6",
      eyeColor: "#B85448",
      colors: ["#E0B94E", "#F5EEDB", "#B8872C"],
      unlockType: "level",
      unlockValue: 6,
      iridescent: true,
      description: "Warm gold & bone-ivory blotches with natural sheen"
    },
    {
      id: "gaboon_viper",
      name: "Gaboon Viper",
      species: "Bitis gabonica",
      rarity: "legendary",
      baseColor: "#826458",
      secondaryColor: "#DFCFAF",
      accentColor: "#4A3626",
      bellyColor: "#D4C3A3",
      eyeColor: "#CFC094",
      colors: ["#826458", "#DFCFAF", "#4A3626"],
      unlockType: "mission",
      unlockValue: 3,
      iridescent: true,
      description: "Ornate cream, umber & dusty mauve kite geometry"
    }
  ];
  var BIOMES = [
    {
      id: "forest",
      name: "Forest Floor",
      groundBase: "#738552",
      groundAlt: "#647546",
      groundDetail: "#879662",
      borderOuter: "#4A3626",
      borderInner: "#5B7B3A",
      dustColor: "#B5A27E",
      ambientTone: "forest",
      vignetteColor: "rgba(74, 54, 38, 0.24)"
    },
    {
      id: "desert",
      name: "Desert Sand",
      groundBase: "#D8C79A",
      groundAlt: "#C9B482",
      groundDetail: "#E3D5AE",
      borderOuter: "#7A5434",
      borderInner: "#A8643C",
      dustColor: "#E5D8B5",
      ambientTone: "desert",
      vignetteColor: "rgba(74, 54, 38, 0.20)"
    },
    {
      id: "jungle",
      name: "Jungle Leaves",
      groundBase: "#577344",
      groundAlt: "#4A6339",
      groundDetail: "#6C8A52",
      borderOuter: "#2F4F2F",
      borderInner: "#5B7B3A",
      dustColor: "#8E8462",
      ambientTone: "jungle",
      vignetteColor: "rgba(47, 79, 47, 0.28)"
    },
    {
      id: "cave",
      name: "Rocky Cave",
      groundBase: "#877E72",
      groundAlt: "#756C61",
      groundDetail: "#9C9284",
      borderOuter: "#4A3626",
      borderInner: "#63594E",
      dustColor: "#B0A696",
      ambientTone: "cave",
      vignetteColor: "rgba(74, 54, 38, 0.34)"
    },
    {
      id: "snow",
      name: "Snowy Ground",
      groundBase: "#DCE3E0",
      groundAlt: "#CBD4D0",
      groundDetail: "#EDF2EF",
      borderOuter: "#5D6661",
      borderInner: "#8F9B94",
      dustColor: "#F2EBDD",
      ambientTone: "snow",
      vignetteColor: "rgba(74, 54, 38, 0.18)"
    }
  ];
  var REACTION_ICONS = [
    { id: "snake", label: "Hiss" },
    { id: "crown", label: "King" },
    { id: "target", label: "Hunt" },
    { id: "leaf", label: "Hide" }
  ];
  var DAILY_REWARDS = [40, 65, 90, 120, 160, 220, 320];
  var SPIN_WHEEL_SLICES = [
    { label: "+50 Coins", type: "coins", amount: 50, color: "#5B7B3A" },
    { label: "+100 XP", type: "xp", amount: 100, color: "#A8643C" },
    { label: "+120 Coins", type: "coins", amount: 120, color: "#E0A030" },
    { label: "+40 Coins", type: "coins", amount: 40, color: "#4A3626" },
    { label: "+250 Coins", type: "coins", amount: 250, color: "#2F4F2F" },
    { label: "+180 XP", type: "xp", amount: 180, color: "#A8643C" },
    { label: "+80 Coins", type: "coins", amount: 80, color: "#5B7B3A" },
    { label: "+500 Coins", type: "coins", amount: 500, color: "#B23A2E" }
  ];
  var MISSIONS = [
    { id: "eat_60", title: "Eat 60 prey items", type: "eat", target: 60, rewardCoins: 60, rewardXp: 90 },
    { id: "kills_3", title: "Eliminate 3 rival snakes", type: "kills", target: 3, rewardCoins: 100, rewardXp: 140 },
    { id: "len_100", title: "Reach length 100", type: "length", target: 100, rewardCoins: 85, rewardXp: 120 },
    { id: "venom_4", title: "Slow 4 snakes with Venom Spit", type: "venom", target: 4, rewardCoins: 90, rewardXp: 130 },
    { id: "shed_2", title: "Shed your skin 2 times", type: "shed", target: 2, rewardCoins: 80, rewardXp: 110 },
    { id: "surv_120", title: "Survive 120 seconds", type: "survive", target: 120, rewardCoins: 95, rewardXp: 130 }
  ];
  var ACHIEVEMENTS = [
    { id: "first_kill", title: "First Strike", desc: "Eliminate your first rival snake", icon: "skull", rewardCoins: 50 },
    { id: "apex_10", title: "Apex Predator", desc: "Reach 10 total eliminations", icon: "crown", rewardCoins: 150 },
    { id: "giant_150", title: "Titan Serpent", desc: "Grow to length 150 in one run", icon: "snake", rewardCoins: 120 },
    { id: "shed_master", title: "Fresh Scales", desc: "Shed your skin 3 times total", icon: "star", rewardCoins: 80 },
    { id: "venom_sniper", title: "Venom Sniper", desc: "Land 5 Venom Spit hits", icon: "venom", rewardCoins: 100 },
    { id: "boss_slayer", title: "Anaconda Slayer", desc: "Defeat a Giant Boss Anaconda", icon: "trophy", rewardCoins: 250 },
    { id: "eagle_dodger", title: "Shadow Lurker", desc: "Hide in a bush or burrow", icon: "leaf", rewardCoins: 60 },
    { id: "collector_6", title: "Herpetologist", desc: "Unlock 6 real snake species", icon: "shield", rewardCoins: 180 }
  ];
  var SEASON_PASS_TIERS = [
    { tier: 1, xpRequired: 100, rewardType: "coins", rewardValue: 60, label: "60 Coins" },
    { tier: 2, xpRequired: 250, rewardType: "coins", rewardValue: 90, label: "90 Coins" },
    { tier: 3, xpRequired: 450, rewardType: "coins", rewardValue: 130, label: "130 Coins" },
    { tier: 4, xpRequired: 700, rewardType: "coins", rewardValue: 175, label: "175 Coins" },
    { tier: 5, xpRequired: 1e3, rewardType: "skin", rewardValue: "green_tree_python", label: "Green Tree Python" },
    { tier: 6, xpRequired: 1350, rewardType: "coins", rewardValue: 220, label: "220 Coins" },
    { tier: 7, xpRequired: 1750, rewardType: "coins", rewardValue: 280, label: "280 Coins" },
    { tier: 8, xpRequired: 2200, rewardType: "skin", rewardValue: "emerald_tree_boa", label: "Emerald Tree Boa" }
  ];
  var GLOBAL_LEADERBOARD_PLAYERS = [
    { name: "ViperKing_99", score: 14820, kills: 64, skinId: "king_cobra" },
    { name: "SerpentQueen", score: 12450, kills: 51, skinId: "gaboon_viper" },
    { name: "RattleStrike", score: 10980, kills: 47, skinId: "western_diamondback" },
    { name: "MambaShadow", score: 9340, kills: 39, skinId: "black_mamba" },
    { name: "EmeraldFang", score: 8120, kills: 33, skinId: "emerald_tree_boa" },
    { name: "GoldenBoa", score: 6890, kills: 28, skinId: "albino_burmese" },
    { name: "DuneSlither", score: 5410, kills: 21, skinId: "reticulated_python" },
    { name: "CoralBite", score: 4280, kills: 17, skinId: "coral_snake" },
    { name: "MossStalker", score: 3150, kills: 12, skinId: "green_tree_python" },
    { name: "AmberScale", score: 2190, kills: 9, skinId: "corn_snake" }
  ];
  var BOT_NAMES = [
    "FangViper",
    "MossCoil",
    "DuneScale",
    "TimberRattle",
    "ShadowMamba",
    "JungleBoa",
    "CanyonAdder",
    "AmberSerpent",
    "ObsidianFang",
    "JadePython",
    "FrostViper",
    "Copperhead",
    "SavannaCoil",
    "SwampKrait",
    "RidgeTaipan",
    "CanopyBoa",
    "BrambleSnek",
    "PebbleAdder",
    "GoldenAsp",
    "CobraMist"
  ];
  function xpForLevel(level) {
    return Math.floor(120 * Math.pow(level, 1.32));
  }
  function createDefaultSave() {
    return {
      schemaVersion: 2,
      nickname: "WildSerpent",
      bestScore: 0,
      longestLength: WORM_START_MASS,
      totalScore: 0,
      totalKills: 0,
      totalFood: 0,
      bossKills: 0,
      shedCount: 0,
      venomHits: 0,
      eagleDodges: 0,
      royaleWins: 0,
      coins: 150,
      xp: 0,
      level: 1,
      seasonXp: 0,
      claimedSeasonTiers: [],
      selectedSkinId: "reticulated_python",
      selectedBiome: "forest",
      unlockedSkins: ["reticulated_python", "corn_snake", "ball_python"],
      skinUsage: {},
      achievements: [],
      dailyStreak: 0,
      lastDailyClaimDate: "",
      lastSpinDate: "",
      spinsUsedToday: 0,
      missions: MISSIONS.map((m) => ({ id: m.id, progress: 0, claimed: false })),
      emojis: ["snake", "crown", "target", "leaf"],
      settings: {
        muted: false,
        quality: "auto",
        batterySaver: false,
        touchControls: "auto",
        handedness: "right",
        haptics: true,
        colorblind: false,
        dayNightCycle: false,
        // Bright daylight by default; toggleable in settings!
        weather: "none"
      }
    };
  }
  function getSkinById(id) {
    return SKINS.find((s) => s.id === id) ?? SKINS[0];
  }
  function getBiomeById(id) {
    return BIOMES.find((b) => b.id === id) ?? BIOMES[0];
  }
  function getWeeklyResetLabel() {
    const now = /* @__PURE__ */ new Date();
    const day = now.getUTCDay();
    const daysLeft = (7 - day) % 7 || 7;
    const hrsLeft = 23 - now.getUTCHours();
    return `Resets in ${daysLeft}d ${hrsLeft}h`;
  }

  // src/ai.ts
  var segQueryBuf = [];
  var foodQueryBuf = [];
  function updateBotAI(bot, dt, worms, foodGrid, segGrid, powerUps, safeZoneRadius, hidingSpots, eagle, onSpitVenom) {
    if (!bot.alive) return;
    bot.aiTimer -= dt;
    bot.wantsBoost = false;
    const distFromCenter = Math.hypot(bot.x, bot.y);
    const effectiveBorder = Math.min(ARENA_RADIUS, safeZoneRadius);
    const safeMargin = effectiveBorder - 260;
    if (distFromCenter > safeMargin) {
      const toCenter = Math.atan2(-bot.y, -bot.x);
      bot.targetAngle = toCenter;
      bot.wantsBoost = distFromCenter > effectiveBorder - 130 && bot.mass > WORM_MIN_MASS + 10;
      return;
    }
    if (eagle.active && eagle.targetWormId === bot.id && !bot.isHidden) {
      let bestSpot = null;
      let bestD2 = Infinity;
      for (let i = 0; i < hidingSpots.length; i++) {
        const h = hidingSpots[i];
        const d2 = (h.x - bot.x) ** 2 + (h.y - bot.y) ** 2;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestSpot = h;
        }
      }
      if (bestSpot) {
        bot.targetAngle = Math.atan2(bestSpot.y - bot.y, bestSpot.x - bot.x);
        bot.wantsBoost = bot.mass > WORM_MIN_MASS + 10;
        return;
      }
    }
    const lookAhead = bot.radius * 5.2 + (bot.isBoosting ? 70 : 30);
    const probeX = bot.x + Math.cos(bot.angle) * lookAhead * 0.65;
    const probeY = bot.y + Math.sin(bot.angle) * lookAhead * 0.65;
    segGrid.query(probeX, probeY, lookAhead, segQueryBuf);
    let avoidX = 0;
    let avoidY = 0;
    let dangerCount = 0;
    if (!bot.hasPowerUp("ghost")) {
      for (let i = 0; i < segQueryBuf.length; i++) {
        const s = segQueryBuf[i];
        if (s.wormId === bot.id) continue;
        if (bot.team !== 0 && s.team === bot.team) continue;
        const dx = bot.x - s.x;
        const dy = bot.y - s.y;
        const d2 = dx * dx + dy * dy;
        const minSafe = (bot.radius + s.radius + 76) ** 2;
        if (d2 < minSafe && d2 > 0.01) {
          const d = Math.sqrt(d2);
          const weight = 1 - d / Math.sqrt(minSafe);
          avoidX += dx / d * weight;
          avoidY += dy / d * weight;
          dangerCount++;
        }
      }
    }
    if (dangerCount > 0) {
      bot.targetAngle = Math.atan2(avoidY, avoidX);
      if (dangerCount >= 3 && bot.mass > WORM_MIN_MASS + 12) {
        bot.wantsBoost = true;
      }
      return;
    }
    if (bot.aiTimer <= 0) {
      bot.aiTimer = 0.22 + Math.random() * 0.25;
      let bestPower = null;
      let bestPowerD2 = 340 * 340;
      for (let i = 0; i < powerUps.length; i++) {
        const p = powerUps[i];
        const d2 = (p.x - bot.x) ** 2 + (p.y - bot.y) ** 2;
        if (d2 < bestPowerD2) {
          bestPowerD2 = d2;
          bestPower = p;
        }
      }
      if (bestPower) {
        bot.aiTargetAngle = Math.atan2(bestPower.y - bot.y, bestPower.x - bot.x);
        bot.targetAngle = bot.aiTargetAngle;
        return;
      }
      let nearestEnemy = null;
      let nearestD2 = (bot.isBoss ? 680 : 460) ** 2;
      for (let i = 0; i < worms.length; i++) {
        const other = worms[i];
        if (!other.alive || other.id === bot.id) continue;
        if (bot.team !== 0 && other.team === bot.team) continue;
        if (other.isHidden || other.hasPowerUp("camouflage")) continue;
        const d2 = (other.x - bot.x) ** 2 + (other.y - bot.y) ** 2;
        if (d2 < nearestD2) {
          nearestD2 = d2;
          nearestEnemy = other;
        }
      }
      if ((bot.personality === "hunter" || bot.personality === "boss") && nearestEnemy && bot.mass > WORM_MIN_MASS + 8) {
        const leadX = nearestEnemy.x + Math.cos(nearestEnemy.angle) * 115;
        const leadY = nearestEnemy.y + Math.sin(nearestEnemy.angle) * 115;
        bot.aiTargetAngle = Math.atan2(leadY - bot.y, leadX - bot.x);
        bot.wantsBoost = nearestD2 < 270 * 270 && bot.mass > WORM_MIN_MASS + 14;
        bot.targetAngle = bot.aiTargetAngle;
        if (onSpitVenom && bot.canSpitVenom() && nearestD2 < 320 * 320 && Math.random() < 0.25) {
          let angDiff = bot.aiTargetAngle - bot.angle;
          while (angDiff > Math.PI) angDiff -= Math.PI * 2;
          while (angDiff < -Math.PI) angDiff += Math.PI * 2;
          if (Math.abs(angDiff) < 0.35) {
            onSpitVenom(bot);
          }
        }
        return;
      }
      if (bot.personality === "trickster" && nearestEnemy) {
        bot.aiCircleTimer += dt * 4;
        const toEnemy = Math.atan2(nearestEnemy.y - bot.y, nearestEnemy.x - bot.x);
        const dist = Math.sqrt(nearestD2);
        if (dist < 250 && bot.mass > 42) {
          bot.aiTargetAngle = toEnemy + bot.aiWanderDir * 1.15;
          bot.wantsBoost = dist < 170 && bot.mass > 48;
        } else {
          bot.aiTargetAngle = toEnemy + Math.sin(bot.aiCircleTimer) * 0.7;
        }
        bot.targetAngle = bot.aiTargetAngle;
        return;
      }
      foodGrid.query(bot.x, bot.y, 350, foodQueryBuf);
      let bestFood = null;
      let bestScore = -1;
      for (let i = 0; i < foodQueryBuf.length; i++) {
        const f = foodQueryBuf[i];
        if (!f.active) continue;
        const d2 = (f.x - bot.x) ** 2 + (f.y - bot.y) ** 2 + 400;
        const score = f.value * (f.isSpecial ? 4.5 : f.isDrop ? 2.5 : 1) / d2;
        if (score > bestScore) {
          bestScore = score;
          bestFood = f;
        }
      }
      if (bestFood) {
        bot.aiTargetAngle = Math.atan2(bestFood.y - bot.y, bestFood.x - bot.x);
        if ((bestFood.isSpecial || bestFood.isDrop) && bot.mass > WORM_MIN_MASS + 12) {
          bot.wantsBoost = true;
        }
      } else {
        bot.aiTargetAngle = bot.angle + (Math.random() - 0.5) * 0.9;
      }
    }
    bot.targetAngle = bot.aiTargetAngle;
  }

  // src/textures.ts
  function seededRand(seed) {
    let s = seed | 0;
    return () => {
      s = s * 1664525 + 1013904223 | 0;
      return (s >>> 0) / 4294967296;
    };
  }
  var ProceduralTextureCache = class {
    skinCache = /* @__PURE__ */ new Map();
    biomeTileCache = /* @__PURE__ */ new Map();
    getSkinTexture(skinId) {
      const existing = this.skinCache.get(skinId);
      if (existing) return existing;
      const skin = getSkinById(skinId);
      const dorsal = this.buildSkinCanvas(skin);
      const previewUrl = this.buildPreviewUrl(skin, dorsal);
      const entry = { dorsal, previewUrl };
      this.skinCache.set(skinId, entry);
      return entry;
    }
    getBiomeTile(biomeId) {
      const existing = this.biomeTileCache.get(biomeId);
      if (existing) return existing;
      const canvas = this.buildBiomeTile(biomeId);
      this.biomeTileCache.set(biomeId, canvas);
      return canvas;
    }
    buildSkinCanvas(skin) {
      const W = 256;
      const H = 128;
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d");
      const rand = seededRand(skin.id.split("").reduce((a, ch) => a * 31 + ch.charCodeAt(0), 7));
      const baseGrad = ctx.createLinearGradient(0, 0, 0, H);
      baseGrad.addColorStop(0, skin.bellyColor);
      baseGrad.addColorStop(0.14, skin.baseColor);
      baseGrad.addColorStop(0.5, skin.baseColor);
      baseGrad.addColorStop(0.86, skin.baseColor);
      baseGrad.addColorStop(1, skin.bellyColor);
      ctx.fillStyle = baseGrad;
      ctx.fillRect(0, 0, W, H);
      this.drawSpeciesPattern(ctx, skin, W, H, rand);
      this.overlayReptileScales(ctx, W, H, skin, rand);
      this.drawBellyPlates(ctx, W, H, skin);
      return c;
    }
    drawSpeciesPattern(ctx, skin, W, H, rand) {
      const midY = H * 0.5;
      ctx.save();
      switch (skin.id) {
        case "reticulated_python": {
          for (let x = 0; x < W; x += 42.666) {
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.moveTo(x + 21, midY - 34);
            ctx.lineTo(x + 42, midY);
            ctx.lineTo(x + 21, midY + 34);
            ctx.lineTo(x, midY);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = skin.accentColor;
            ctx.lineWidth = 4.5;
            ctx.stroke();
            ctx.fillStyle = skin.baseColor;
            ctx.beginPath();
            ctx.moveTo(x + 21, midY - 14);
            ctx.lineTo(x + 31, midY);
            ctx.lineTo(x + 21, midY + 14);
            ctx.lineTo(x + 11, midY);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = "#e5cfa0";
            ctx.beginPath();
            ctx.ellipse(x + 42, midY - 32, 8, 12, 0.2, 0, Math.PI * 2);
            ctx.ellipse(x + 42, midY + 32, 8, 12, -0.2, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case "western_diamondback": {
          for (let x = 0; x < W; x += 64) {
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.moveTo(x + 32, midY - 38);
            ctx.lineTo(x + 62, midY);
            ctx.lineTo(x + 32, midY + 38);
            ctx.lineTo(x + 2, midY);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = skin.accentColor;
            ctx.lineWidth = 3.5;
            ctx.stroke();
            ctx.fillStyle = "rgba(30, 22, 14, 0.35)";
            for (let s = 0; s < 10; s++) {
              ctx.beginPath();
              ctx.arc(x + 18 + rand() * 28, midY - 18 + rand() * 36, 2.2, 0, Math.PI * 2);
              ctx.fill();
            }
          }
          break;
        }
        case "king_cobra": {
          for (let x = 0; x < W; x += 32) {
            ctx.fillStyle = skin.secondaryColor;
            ctx.fillRect(x, 10, 18, H - 20);
            ctx.strokeStyle = skin.accentColor;
            ctx.lineWidth = 4.5;
            ctx.beginPath();
            ctx.moveTo(x + 12, 14);
            ctx.lineTo(x + 26, midY);
            ctx.lineTo(x + 12, H - 14);
            ctx.stroke();
          }
          break;
        }
        case "green_tree_python": {
          ctx.fillStyle = "rgba(20, 90, 30, 0.28)";
          for (let x = 0; x < W; x += 16) {
            ctx.fillRect(x, 0, 8, H);
          }
          for (let x = 8; x < W; x += 28) {
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.ellipse(x + 6, midY + (rand() - 0.5) * 14, 7, 3.2, (rand() - 0.5) * 0.4, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = "rgba(100, 195, 255, 0.55)";
            ctx.lineWidth = 1.6;
            ctx.stroke();
          }
          break;
        }
        case "coral_snake": {
          const segW = W / 4;
          for (let i = 0; i < 4; i++) {
            const x = i * segW;
            ctx.fillStyle = "#c9261e";
            ctx.fillRect(x, 0, 26, H);
            ctx.fillStyle = "#f2cf2c";
            ctx.fillRect(x + 26, 0, 7, H);
            ctx.fillStyle = "#141418";
            ctx.fillRect(x + 33, 0, 24, H);
            ctx.fillStyle = "#f2cf2c";
            ctx.fillRect(x + 57, 0, 7, H);
          }
          break;
        }
        case "milk_snake": {
          const segW = W / 4;
          for (let i = 0; i < 4; i++) {
            const x = i * segW;
            ctx.fillStyle = "#c42b1c";
            ctx.fillRect(x, 0, 26, H);
            ctx.fillStyle = "#17171c";
            ctx.fillRect(x + 26, 0, 11, H);
            ctx.fillStyle = "#f2e8d2";
            ctx.fillRect(x + 37, 0, 16, H);
            ctx.fillStyle = "#17171c";
            ctx.fillRect(x + 53, 0, 11, H);
          }
          break;
        }
        case "corn_snake": {
          for (let x = 0; x < W; x += 51.2) {
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.roundRect(x + 8, midY - 30, 32, 60, 12);
            ctx.fill();
            ctx.strokeStyle = skin.accentColor;
            ctx.lineWidth = 3.6;
            ctx.stroke();
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.ellipse(x + 48, 22, 8, 6, 0, 0, Math.PI * 2);
            ctx.ellipse(x + 48, H - 22, 8, 6, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = skin.accentColor;
            ctx.lineWidth = 2;
            ctx.stroke();
          }
          break;
        }
        case "ball_python": {
          for (let x = 0; x < W; x += 64) {
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.ellipse(x + 28, 28, 22, 17, 0.1, 0, Math.PI * 2);
            ctx.fill();
            ctx.beginPath();
            ctx.ellipse(x + 44, H - 28, 22, 17, -0.1, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = skin.accentColor;
            ctx.beginPath();
            ctx.arc(x + 22, 28, 4.5, 0, Math.PI * 2);
            ctx.arc(x + 35, 29, 4.2, 0, Math.PI * 2);
            ctx.arc(x + 38, H - 28, 4.5, 0, Math.PI * 2);
            ctx.arc(x + 51, H - 27, 4.2, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case "black_mamba": {
          const sheen = ctx.createLinearGradient(0, 0, 0, H);
          sheen.addColorStop(0, "#96a094");
          sheen.addColorStop(0.18, "#363b40");
          sheen.addColorStop(0.5, "#25292e");
          sheen.addColorStop(0.82, "#363b40");
          sheen.addColorStop(1, "#96a094");
          ctx.fillStyle = sheen;
          ctx.fillRect(0, 0, W, H);
          ctx.fillStyle = "rgba(255,255,255,0.05)";
          for (let x = 0; x < W; x += 24) {
            ctx.beginPath();
            ctx.ellipse(x + 12, midY, 10, 26, 0.35, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case "emerald_tree_boa": {
          ctx.strokeStyle = skin.secondaryColor;
          ctx.lineWidth = 6;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          for (let x = 14; x < W; x += 36) {
            ctx.beginPath();
            ctx.moveTo(x - 6, midY - 26);
            ctx.lineTo(x + 6, midY - 6);
            ctx.lineTo(x - 4, midY + 8);
            ctx.lineTo(x + 7, midY + 26);
            ctx.stroke();
          }
          break;
        }
        case "albino_burmese": {
          for (let x = 0; x < W; x += 64) {
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.roundRect(x + 8, midY - 32, 42, 64, 16);
            ctx.fill();
            ctx.strokeStyle = skin.accentColor;
            ctx.lineWidth = 3.5;
            ctx.stroke();
            ctx.fillStyle = skin.baseColor;
            ctx.beginPath();
            ctx.ellipse(x + 29, midY, 12, 18, 0, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case "gaboon_viper": {
          for (let x = 0; x < W; x += 64) {
            ctx.fillStyle = skin.accentColor;
            ctx.beginPath();
            ctx.moveTo(x, 12);
            ctx.lineTo(x + 32, midY - 12);
            ctx.lineTo(x + 64, 12);
            ctx.closePath();
            ctx.fill();
            ctx.beginPath();
            ctx.moveTo(x, H - 12);
            ctx.lineTo(x + 32, midY + 12);
            ctx.lineTo(x + 64, H - 12);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = skin.secondaryColor;
            ctx.beginPath();
            ctx.moveTo(x + 12, midY);
            ctx.lineTo(x + 32, midY - 16);
            ctx.lineTo(x + 52, midY);
            ctx.lineTo(x + 32, midY + 16);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = "#b08b5c";
            ctx.beginPath();
            ctx.moveTo(x + 22, midY);
            ctx.lineTo(x + 32, midY - 8);
            ctx.lineTo(x + 42, midY);
            ctx.lineTo(x + 32, midY + 8);
            ctx.closePath();
            ctx.fill();
          }
          break;
        }
      }
      ctx.restore();
    }
    overlayReptileScales(ctx, W, H, skin, rand) {
      const scaleW = 11;
      const scaleH = 9.5;
      ctx.save();
      for (let row = -1; row <= Math.ceil(H / scaleH) + 1; row++) {
        const y = row * scaleH;
        const offsetX = (row & 1) * (scaleW * 0.5);
        for (let col = -1; col <= Math.ceil(W / scaleW) + 1; col++) {
          const x = col * scaleW + offsetX;
          const n = (rand() - 0.5) * 0.16;
          if (n > 0) {
            ctx.fillStyle = `rgba(255, 255, 245, ${n.toFixed(3)})`;
          } else {
            ctx.fillStyle = `rgba(0, 0, 0, ${(-n * 1.15).toFixed(3)})`;
          }
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.quadraticCurveTo(x + scaleW * 0.55, y - scaleH * 0.52, x + scaleW, y);
          ctx.quadraticCurveTo(x + scaleW * 0.55, y + scaleH * 0.52, x, y);
          ctx.fill();
          ctx.strokeStyle = "rgba(0, 0, 0, 0.26)";
          ctx.lineWidth = 0.85;
          ctx.stroke();
          ctx.strokeStyle = skin.iridescent ? `rgba(${180 + Math.floor(rand() * 75)}, ${210 + Math.floor(rand() * 45)}, 255, 0.22)` : "rgba(255, 255, 255, 0.14)";
          ctx.lineWidth = 0.65;
          ctx.beginPath();
          ctx.moveTo(x + scaleW * 0.2, y);
          ctx.lineTo(x + scaleW * 0.78, y);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    drawBellyPlates(ctx, W, H, skin) {
      ctx.save();
      ctx.fillStyle = skin.bellyColor;
      ctx.globalAlpha = 0.72;
      ctx.fillRect(0, 0, W, 10);
      ctx.fillRect(0, H - 10, W, 10);
      ctx.strokeStyle = "rgba(0,0,0,0.28)";
      ctx.lineWidth = 1;
      for (let x = 0; x < W; x += 8) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, 10);
        ctx.moveTo(x, H - 10);
        ctx.lineTo(x, H);
        ctx.stroke();
      }
      ctx.restore();
    }
    buildPreviewUrl(skin, dorsal) {
      const pw = 128;
      const ph = 40;
      const c = document.createElement("canvas");
      c.width = pw;
      c.height = ph;
      const ctx = c.getContext("2d");
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(4, 7, pw - 8, ph - 14, 13);
      ctx.clip();
      ctx.drawImage(dorsal, 0, 0, 256, 128, 0, 4, pw, ph - 8);
      const shade = ctx.createLinearGradient(0, 7, 0, ph - 7);
      shade.addColorStop(0, "rgba(0,0,0,0.52)");
      shade.addColorStop(0.28, "rgba(255,255,255,0.18)");
      shade.addColorStop(0.45, "rgba(255,255,255,0.06)");
      shade.addColorStop(0.75, "rgba(0,0,0,0.22)");
      shade.addColorStop(1, "rgba(0,0,0,0.62)");
      ctx.fillStyle = shade;
      ctx.fillRect(0, 0, pw, ph);
      if (skin.iridescent) {
        const iri = ctx.createLinearGradient(0, 0, pw, ph);
        iri.addColorStop(0, "rgba(110, 255, 220, 0.16)");
        iri.addColorStop(0.5, "rgba(255, 210, 100, 0.18)");
        iri.addColorStop(1, "rgba(180, 130, 255, 0.18)");
        ctx.fillStyle = iri;
        ctx.fillRect(0, 0, pw, ph);
      }
      ctx.restore();
      return c.toDataURL("image/png");
    }
    buildBiomeTile(biomeId) {
      const S = 512;
      const c = document.createElement("canvas");
      c.width = S;
      c.height = S;
      const ctx = c.getContext("2d");
      const biome = getBiomeById(biomeId);
      const rand = seededRand(biomeId.charCodeAt(0) * 97 + biomeId.charCodeAt(1) * 13);
      ctx.fillStyle = biome.groundBase;
      ctx.fillRect(0, 0, S, S);
      for (let i = 0; i < 36; i++) {
        const x = rand() * S;
        const y = rand() * S;
        const rx = 34 + rand() * 88;
        const ry = 20 + rand() * 54;
        const rot = rand() * Math.PI;
        const col = rand() > 0.5 ? biome.groundAlt : biome.groundDetail;
        ctx.save();
        ctx.globalAlpha = 0.22;
        ctx.fillStyle = col;
        for (const ox of [-S, 0, S]) {
          for (const oy of [-S, 0, S]) {
            if (x + ox + rx < 0 || x + ox - rx > S || y + oy + rx < 0 || y + oy - rx > S) continue;
            ctx.beginPath();
            ctx.ellipse(x + ox, y + oy, rx, ry, rot, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.restore();
      }
      ctx.globalAlpha = 1;
      if (biomeId === "desert") {
        ctx.strokeStyle = "rgba(255, 240, 210, 0.15)";
        ctx.lineWidth = 2;
        for (let y = 16; y < S; y += 32) {
          ctx.beginPath();
          for (let x = 0; x <= S; x += 16) {
            const wy = y + Math.sin(x / S * Math.PI * 4 + y * 0.05) * 5;
            if (x === 0) ctx.moveTo(x, wy);
            else ctx.lineTo(x, wy);
          }
          ctx.stroke();
        }
      } else if (biomeId === "cave") {
        ctx.strokeStyle = "rgba(10, 12, 18, 0.25)";
        ctx.lineWidth = 1.4;
        for (let i = 0; i < 24; i++) {
          let px = rand() * S;
          let py = rand() * S;
          ctx.beginPath();
          ctx.moveTo(px, py);
          for (let s = 0; s < 4; s++) {
            px += (rand() - 0.5) * 44;
            py += (rand() - 0.5) * 44;
            ctx.lineTo(px, py);
          }
          ctx.stroke();
        }
      } else if (biomeId === "snow") {
        for (let i = 0; i < 80; i++) {
          ctx.fillStyle = rand() > 0.4 ? "rgba(255,255,255,0.45)" : "rgba(130,170,205,0.22)";
          ctx.beginPath();
          ctx.arc(rand() * S, rand() * S, 1 + rand() * 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        for (let i = 0; i < 160; i++) {
          const gx = rand() * S;
          const gy = rand() * S;
          ctx.fillStyle = rand() > 0.5 ? "rgba(0,0,0,0.14)" : "rgba(130, 175, 95, 0.13)";
          ctx.beginPath();
          ctx.arc(gx, gy, 1.2 + rand() * 2.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      return c;
    }
  };

  // src/renderer.ts
  var ArenaRenderer = class {
    canvas;
    ctx;
    width = 1280;
    height = 720;
    dpr = 1;
    qualityDprCap = 2;
    textures = new ProceduralTextureCache();
    biomePatterns = /* @__PURE__ */ new Map();
    rainDrops = [];
    boundaryProps = [];
    spineBuf = [];
    rawPtsBuf = [];
    constructor(canvas) {
      this.canvas = canvas;
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) throw new Error("Could not acquire 2D canvas context");
      this.ctx = ctx;
      this.initRain();
      this.initBoundaryProps();
      this.resize();
    }
    initRain() {
      this.rainDrops = [];
      for (let i = 0; i < 85; i++) {
        this.rainDrops.push({
          x: Math.random(),
          y: Math.random(),
          len: 12 + Math.random() * 14,
          spd: 0.75 + Math.random() * 0.45
        });
      }
    }
    initBoundaryProps() {
      const count = 170;
      let seed = 1337;
      const rand = () => {
        seed = seed * 1664525 + 1013904223 | 0;
        return (seed >>> 0) / 4294967296;
      };
      for (let i = 0; i < count; i++) {
        const angle = i / count * Math.PI * 2 + (rand() - 0.5) * 0.015;
        const rPick = rand();
        const kind = rPick < 0.48 ? "rock" : rPick < 0.82 ? "bush" : "log";
        this.boundaryProps.push({
          angle,
          kind,
          size: 46 + rand() * 38,
          offset: 18 + rand() * 26,
          rot: (rand() - 0.5) * 1.4,
          shade: 0.88 + rand() * 0.24
        });
      }
    }
    setQualityDpr(quality) {
      const nextCap = quality === "low" ? 1.25 : quality === "medium" ? 1.5 : 2;
      if (nextCap !== this.qualityDprCap) {
        this.qualityDprCap = nextCap;
        this.resize();
      }
    }
    resize() {
      this.width = window.innerWidth || 1280;
      this.height = window.innerHeight || 720;
      this.dpr = Math.min(window.devicePixelRatio || 1, this.qualityDprCap, 2);
      this.canvas.width = Math.floor(this.width * this.dpr);
      this.canvas.height = Math.floor(this.height * this.dpr);
    }
    getSize() {
      return { width: this.width, height: this.height };
    }
    getBiomePattern(biomeId) {
      if (this.biomePatterns.has(biomeId)) {
        return this.biomePatterns.get(biomeId) ?? null;
      }
      const tile = this.textures.getBiomeTile(biomeId);
      const pat = this.ctx.createPattern(tile, "repeat");
      this.biomePatterns.set(biomeId, pat);
      return pat;
    }
    render(state, dt) {
      const ctx = this.ctx;
      const w = this.width;
      const h = this.height;
      const biome = getBiomeById(state.biomeId);
      ctx.save();
      ctx.scale(this.dpr, this.dpr);
      ctx.fillStyle = biome.borderOuter;
      ctx.fillRect(0, 0, w, h);
      ctx.save();
      let shakeX = 0;
      let shakeY = 0;
      if (state.deathShake > 0) {
        const mag = state.deathShake * 14;
        shakeX = (Math.random() - 0.5) * mag;
        shakeY = (Math.random() - 0.5) * mag;
      }
      ctx.translate(w * 0.5 + shakeX, h * 0.5 + shakeY);
      ctx.scale(state.zoom, state.zoom);
      ctx.translate(-state.camX, -state.camY);
      const viewHalfW = w * 0.5 / state.zoom + 160;
      const viewHalfH = h * 0.5 / state.zoom + 160;
      const minX = state.camX - viewHalfW;
      const maxX = state.camX + viewHalfW;
      const minY = state.camY - viewHalfH;
      const maxY = state.camY + viewHalfH;
      this.drawBiomeFloor(ctx, biome, state.camX, state.camY, minX, maxX, minY, maxY);
      this.drawDecor(ctx, state.decor, biome, minX, maxX, minY, maxY);
      this.drawHoles(ctx, state.hidingSpots, minX, maxX, minY, maxY);
      this.drawPrey(ctx, state, minX, maxX, minY, maxY);
      this.drawPowerUps(ctx, state, minX, maxX, minY, maxY);
      this.drawVenomProjectiles(ctx, state.venomProjectiles, state.colorblind, minX, maxX, minY, maxY);
      for (let i = 0; i < state.worms.length; i++) {
        const worm = state.worms[i];
        if (!worm.alive && worm.dyingTimer <= 0 || worm.isPlayer) continue;
        this.drawRealisticSnake(ctx, worm, state, worm.id === state.leaderId, minX, maxX, minY, maxY);
      }
      if (state.player && (state.player.alive || state.player.dyingTimer > 0)) {
        this.drawRealisticSnake(
          ctx,
          state.player,
          state,
          state.player.id === state.leaderId,
          minX,
          maxX,
          minY,
          maxY
        );
      }
      this.drawBushes(ctx, state.hidingSpots, biome, state.time, minX, maxX, minY, maxY);
      this.drawPhysicalBoundary(ctx, biome, minX, maxX, minY, maxY);
      if (state.mode === "royale" && state.safeZoneRadius < ARENA_RADIUS - 2) {
        this.drawSafeZone(ctx, state.safeZoneRadius, state.colorblind);
      }
      this.drawParticles(ctx, state.particles, minX, maxX, minY, maxY);
      this.drawCallouts(ctx, state.emojis);
      if (state.eagle.active) {
        this.drawEagleShadow(ctx, state.eagle, state.worms);
      }
      ctx.restore();
      if (state.dayNightCycle) {
        this.drawDayNightOverlay(ctx, w, h, state.time);
      }
      if (state.weather === "rain") {
        this.drawRainOverlay(ctx, w, h, dt, state.quality);
      } else if (state.weather === "fog") {
        this.drawFogOverlay(ctx, w, h, state.time);
      }
      this.drawVignette(ctx, w, h, biome.vignetteColor);
      if (state.showMiniMap) {
        this.drawMiniMap(ctx, w, h, state);
      }
      if (state.touchActive && state.joystick.active) {
        this.drawJoystick(ctx, state.joystick);
      }
      ctx.restore();
    }
    drawBiomeFloor(ctx, biome, camX, camY, minX, maxX, minY, maxY) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(0, 0, ARENA_RADIUS + 20, 0, Math.PI * 2);
      ctx.clip();
      const pat = this.getBiomePattern(biome.id);
      ctx.fillStyle = pat ?? biome.groundBase;
      ctx.fillRect(minX - 20, minY - 20, maxX - minX + 40, maxY - minY + 40);
      if (Math.hypot(camX, camY) > ARENA_RADIUS - 1350) {
        const rimGrad = ctx.createRadialGradient(0, 0, ARENA_RADIUS - 240, 0, 0, ARENA_RADIUS + 18);
        rimGrad.addColorStop(0, "rgba(74, 54, 38, 0)");
        rimGrad.addColorStop(1, "rgba(74, 54, 38, 0.36)");
        ctx.fillStyle = rimGrad;
        ctx.fillRect(minX - 20, minY - 20, maxX - minX + 40, maxY - minY + 40);
      }
      ctx.restore();
    }
    drawDecor(ctx, decor, biome, minX, maxX, minY, maxY) {
      ctx.save();
      for (let i = 0; i < decor.length; i++) {
        const d = decor[i];
        if (d.x < minX - 40 || d.x > maxX + 40 || d.y < minY - 40 || d.y > maxY + 40) continue;
        ctx.save();
        ctx.translate(d.x, d.y);
        ctx.rotate(d.rotation);
        if (d.kind === "rock" || d.kind === "pebble") {
          ctx.fillStyle = "rgba(74, 54, 38, 0.24)";
          ctx.beginPath();
          ctx.ellipse(3, 4, d.size * 1.05, d.size * 0.78, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = biome.id === "desert" ? "#B89B72" : biome.id === "snow" ? "#8E9994" : "#7D7568";
          ctx.beginPath();
          ctx.ellipse(0, 0, d.size, d.size * 0.76, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "rgba(242, 235, 221, 0.22)";
          ctx.beginPath();
          ctx.ellipse(-d.size * 0.25, -d.size * 0.2, d.size * 0.45, d.size * 0.3, 0, 0, Math.PI * 2);
          ctx.fill();
        } else if (d.kind === "leaf") {
          ctx.fillStyle = "rgba(74, 54, 38, 0.16)";
          ctx.beginPath();
          ctx.ellipse(2, 3, d.size, d.size * 0.46, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = d.shade > 0.5 ? "#A8643C" : "#5B7B3A";
          ctx.beginPath();
          ctx.ellipse(0, 0, d.size, d.size * 0.45, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "rgba(74, 54, 38, 0.35)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(-d.size * 0.8, 0);
          ctx.lineTo(d.size * 0.8, 0);
          ctx.stroke();
        } else if (d.kind === "grass") {
          ctx.strokeStyle = biome.id === "desert" ? "#9C8B58" : "#43612B";
          ctx.lineWidth = 2;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(-4, 2);
          ctx.lineTo(-8, -d.size);
          ctx.moveTo(0, 2);
          ctx.lineTo(0, -d.size * 1.15);
          ctx.moveTo(4, 2);
          ctx.lineTo(8, -d.size * 0.9);
          ctx.stroke();
        } else {
          ctx.fillStyle = "#E8EFEA";
          ctx.beginPath();
          ctx.moveTo(-d.size, 0);
          ctx.lineTo(0, -d.size * 0.7);
          ctx.lineTo(d.size, 0);
          ctx.lineTo(0, d.size * 0.6);
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      }
      ctx.restore();
    }
    drawPhysicalBoundary(ctx, biome, minX, maxX, minY, maxY) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(0, 0, ARENA_RADIUS + 46, 0, Math.PI * 2);
      ctx.strokeStyle = biome.borderOuter;
      ctx.lineWidth = 92;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, ARENA_RADIUS + 4, 0, Math.PI * 2);
      ctx.strokeStyle = PALETTE.barkBrown;
      ctx.lineWidth = 8;
      ctx.stroke();
      for (let i = 0; i < this.boundaryProps.length; i++) {
        const p = this.boundaryProps[i];
        const dist = ARENA_RADIUS + p.offset;
        const x = Math.cos(p.angle) * dist;
        const y = Math.sin(p.angle) * dist;
        if (x < minX - 100 || x > maxX + 100 || y < minY - 100 || y > maxY + 100) continue;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(p.angle + p.rot);
        ctx.fillStyle = "rgba(74, 54, 38, 0.34)";
        ctx.beginPath();
        ctx.ellipse(8, 10, p.size * 0.95, p.size * 0.78, 0, 0, Math.PI * 2);
        ctx.fill();
        if (p.kind === "rock") {
          ctx.fillStyle = biome.id === "desert" ? "#9C734B" : biome.id === "snow" ? "#7E8A84" : "#6B6257";
          ctx.beginPath();
          ctx.ellipse(0, 0, p.size * 0.88, p.size * 0.68, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = PALETTE.barkBrown;
          ctx.lineWidth = 3;
          ctx.stroke();
          ctx.fillStyle = "rgba(242, 235, 221, 0.16)";
          ctx.beginPath();
          ctx.ellipse(-p.size * 0.2, -p.size * 0.18, p.size * 0.42, p.size * 0.26, 0, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.kind === "log") {
          ctx.fillStyle = "#5E442F";
          ctx.beginPath();
          ctx.roundRect(-p.size * 0.9, -p.size * 0.32, p.size * 1.8, p.size * 0.64, 12);
          ctx.fill();
          ctx.strokeStyle = PALETTE.barkBrown;
          ctx.lineWidth = 3;
          ctx.stroke();
        } else {
          ctx.fillStyle = biome.id === "desert" ? "#7A7A42" : biome.id === "snow" ? "#58705C" : "#2F4F2F";
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.78, 0, Math.PI * 2);
          ctx.arc(-p.size * 0.4, p.size * 0.2, p.size * 0.55, 0, Math.PI * 2);
          ctx.arc(p.size * 0.4, -p.size * 0.2, p.size * 0.55, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = biome.id === "desert" ? "#919050" : "#5B7B3A";
          ctx.beginPath();
          ctx.arc(-p.size * 0.15, -p.size * 0.15, p.size * 0.46, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
      ctx.restore();
    }
    drawSafeZone(ctx, radius, colorblind) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(0, 0, ARENA_RADIUS + 40, 0, Math.PI * 2);
      ctx.arc(0, 0, radius, 0, Math.PI * 2, true);
      ctx.fillStyle = colorblind ? "rgba(224, 160, 48, 0.22)" : "rgba(178, 58, 46, 0.22)";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.strokeStyle = colorblind ? PALETTE.accentAmber : PALETTE.warningRed;
      ctx.lineWidth = 6;
      ctx.setLineDash([22, 14]);
      ctx.stroke();
      ctx.restore();
    }
    drawHoles(ctx, spots, minX, maxX, minY, maxY) {
      for (let i = 0; i < spots.length; i++) {
        const h = spots[i];
        if (h.type !== "hole") continue;
        if (h.x < minX - h.radius || h.x > maxX + h.radius || h.y < minY - h.radius || h.y > maxY + h.radius) continue;
        ctx.save();
        ctx.translate(h.x, h.y);
        ctx.rotate(h.rotation);
        ctx.fillStyle = "#8F6A47";
        ctx.beginPath();
        ctx.ellipse(0, 0, h.radius * 1.15, h.radius * 0.92, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = PALETTE.barkBrown;
        ctx.lineWidth = 2.5;
        ctx.stroke();
        ctx.fillStyle = "#332419";
        ctx.beginPath();
        ctx.ellipse(0, 2, h.radius * 0.78, h.radius * 0.62, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#241911";
        ctx.beginPath();
        ctx.ellipse(2, 4, h.radius * 0.52, h.radius * 0.4, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
    drawBushes(ctx, spots, biome, time, minX, maxX, minY, maxY) {
      const darkLeaf = biome.id === "desert" ? "#6D7039" : biome.id === "snow" ? "#4F6954" : "#2F4F2F";
      const midLeaf = biome.id === "desert" ? "#8C8E4B" : biome.id === "snow" ? "#6E8A73" : "#5B7B3A";
      const lightLeaf = biome.id === "desert" ? "#B0AB68" : biome.id === "snow" ? "#A4BAA8" : "#7A9952";
      for (let i = 0; i < spots.length; i++) {
        const h = spots[i];
        if (h.type !== "bush") continue;
        if (h.x < minX - h.radius - 20 || h.x > maxX + h.radius + 20 || h.y < minY - h.radius - 20 || h.y > maxY + h.radius + 20) continue;
        const sway = Math.sin(time * 1.4 + h.seed) * 2.2;
        ctx.save();
        ctx.translate(h.x + sway, h.y);
        ctx.fillStyle = "rgba(74, 54, 38, 0.30)";
        ctx.beginPath();
        ctx.arc(8, 10, h.radius * 0.98, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = darkLeaf;
        for (let k = 0; k < 6; k++) {
          const a = h.rotation + k * Math.PI * 2 / 6;
          ctx.beginPath();
          ctx.arc(Math.cos(a) * h.radius * 0.42, Math.sin(a) * h.radius * 0.42, h.radius * 0.56, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = midLeaf;
        for (let k = 0; k < 5; k++) {
          const a = h.rotation + 0.4 + k * Math.PI * 2 / 5;
          ctx.beginPath();
          ctx.arc(Math.cos(a) * h.radius * 0.28, Math.sin(a) * h.radius * 0.28, h.radius * 0.44, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = lightLeaf;
        ctx.beginPath();
        ctx.arc(-h.radius * 0.2, -h.radius * 0.2, h.radius * 0.34, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "rgba(74, 54, 38, 0.4)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, h.radius * 0.92, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }
    drawPrey(ctx, state, minX, maxX, minY, maxY) {
      const items = state.foodPool.items;
      const t = state.time;
      for (let i = 0; i < items.length; i++) {
        const f = items[i];
        if (!f.active) continue;
        if (f.x < minX || f.x > maxX || f.y < minY || f.y > maxY) continue;
        this.drawSinglePrey(ctx, f, t);
      }
    }
    drawSinglePrey(ctx, f, t) {
      const r = f.radius;
      const wiggle = Math.sin(t * 4.2 + f.pulsePhase);
      ctx.save();
      ctx.translate(f.x, f.y);
      ctx.fillStyle = "rgba(74, 54, 38, 0.28)";
      ctx.beginPath();
      ctx.ellipse(2.5, 3.5, r * 1.05, r * 0.78, f.heading, 0, Math.PI * 2);
      ctx.fill();
      ctx.rotate(f.heading + wiggle * 0.12);
      switch (f.preyType) {
        case "mouse": {
          ctx.strokeStyle = "#B89B8C";
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.moveTo(-r * 0.8, 0);
          ctx.quadraticCurveTo(-r * 1.4, wiggle * 4, -r * 1.9, -wiggle * 3);
          ctx.stroke();
          ctx.fillStyle = "#9C8D7B";
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 1, r * 0.68, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = PALETTE.barkBrown;
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.fillStyle = "#C9A896";
          ctx.beginPath();
          ctx.arc(r * 0.35, -r * 0.55, r * 0.34, 0, Math.PI * 2);
          ctx.arc(r * 0.35, r * 0.55, r * 0.34, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#4A3626";
          ctx.beginPath();
          ctx.arc(r * 0.95, 0, 1.8, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case "frog": {
          const hop = Math.max(0, wiggle) * 1.6;
          ctx.scale(1 + hop * 0.06, 1 - hop * 0.04);
          ctx.fillStyle = "#46662D";
          ctx.beginPath();
          ctx.ellipse(-r * 0.45, -r * 0.72, r * 0.5, r * 0.28, -0.5, 0, Math.PI * 2);
          ctx.ellipse(-r * 0.45, r * 0.72, r * 0.5, r * 0.28, 0.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#5B7B3A";
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 0.92, r * 0.74, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "#2F4F2F";
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.fillStyle = "#E0A030";
          ctx.beginPath();
          ctx.arc(r * 0.55, -r * 0.42, r * 0.24, 0, Math.PI * 2);
          ctx.arc(r * 0.55, r * 0.42, r * 0.24, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case "egg": {
          ctx.fillStyle = PALETTE.boneWhite;
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 0.95, r * 0.72, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = "#8C7A5B";
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.fillStyle = "#A8643C";
          ctx.beginPath();
          ctx.arc(-r * 0.25, -r * 0.15, 1.8, 0, Math.PI * 2);
          ctx.arc(r * 0.2, r * 0.2, 1.5, 0, Math.PI * 2);
          ctx.arc(r * 0.05, -r * 0.28, 1.3, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case "bird": {
          const flap = Math.sin(t * 9 + f.pulsePhase) * 0.35;
          ctx.fillStyle = "#8C5230";
          ctx.beginPath();
          ctx.ellipse(-r * 0.1, -r * (0.72 + flap * 0.25), r * 0.55, r * 0.32, -0.35, 0, Math.PI * 2);
          ctx.ellipse(-r * 0.1, r * (0.72 + flap * 0.25), r * 0.55, r * 0.32, 0.35, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#A8643C";
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 0.88, r * 0.56, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = PALETTE.barkBrown;
          ctx.lineWidth = 1.3;
          ctx.stroke();
          ctx.fillStyle = PALETTE.accentAmber;
          ctx.beginPath();
          ctx.moveTo(r * 0.82, -2.5);
          ctx.lineTo(r * 1.28, 0);
          ctx.lineTo(r * 0.82, 2.5);
          ctx.closePath();
          ctx.fill();
          break;
        }
        case "fruit": {
          ctx.fillStyle = PALETTE.warningRed;
          ctx.beginPath();
          ctx.arc(0, 0, r * 0.85, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = PALETTE.barkBrown;
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.fillStyle = PALETTE.moss;
          ctx.beginPath();
          ctx.ellipse(r * 0.55, -r * 0.55, r * 0.42, r * 0.22, -0.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "rgba(242, 235, 221, 0.45)";
          ctx.beginPath();
          ctx.arc(-r * 0.28, -r * 0.26, r * 0.22, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case "golden_prey": {
          ctx.fillStyle = PALETTE.accentAmber;
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 1.05, r * 0.78, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = PALETTE.barkBrown;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(-r * 0.8, 0);
          ctx.lineTo(r * 0.85, 0);
          ctx.stroke();
          ctx.fillStyle = PALETTE.boneWhite;
          ctx.beginPath();
          ctx.ellipse(-r * 0.2, -r * 0.28, r * 0.36, r * 0.16, -0.2, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        default: {
          ctx.fillStyle = "#4E6B32";
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 0.86, r * 0.58, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = PALETTE.barkBrown;
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.fillStyle = "rgba(242, 235, 221, 0.55)";
          const buzz = Math.sin(t * 18 + f.pulsePhase) * 0.2;
          ctx.beginPath();
          ctx.ellipse(-1, -r * 0.55, r * 0.45, r * 0.2, -0.4 + buzz, 0, Math.PI * 2);
          ctx.ellipse(-1, r * 0.55, r * 0.45, r * 0.2, 0.4 - buzz, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
      }
      ctx.restore();
    }
    drawPowerUps(ctx, state, minX, maxX, minY, maxY) {
      for (let i = 0; i < state.powerUps.length; i++) {
        const p = state.powerUps[i];
        if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY) continue;
        const info = POWERUP_INFO[p.type];
        const r = p.radius;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.fillStyle = "rgba(74, 54, 38, 0.30)";
        ctx.beginPath();
        ctx.arc(4, 5, r + 1, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = PALETTE.boneWhite;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 3.2;
        ctx.strokeStyle = PALETTE.barkBrown;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, r - 4, 0, Math.PI * 2);
        ctx.fillStyle = info.color;
        ctx.fill();
        this.drawPowerUpGlyph(ctx, p.type, r * 0.48);
        ctx.restore();
      }
    }
    drawPowerUpGlyph(ctx, type, s) {
      ctx.strokeStyle = PALETTE.boneWhite;
      ctx.fillStyle = PALETTE.boneWhite;
      ctx.lineWidth = 2.2;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      if (type === "shield") {
        ctx.moveTo(0, -s);
        ctx.lineTo(s * 0.85, -s * 0.55);
        ctx.lineTo(s * 0.72, s * 0.35);
        ctx.lineTo(0, s);
        ctx.lineTo(-s * 0.72, s * 0.35);
        ctx.lineTo(-s * 0.85, -s * 0.55);
        ctx.closePath();
        ctx.stroke();
      } else if (type === "speed") {
        ctx.moveTo(s * 0.2, -s);
        ctx.lineTo(-s * 0.6, s * 0.1);
        ctx.lineTo(0, s * 0.1);
        ctx.lineTo(-s * 0.2, s);
        ctx.lineTo(s * 0.65, -s * 0.1);
        ctx.lineTo(0, -s * 0.1);
        ctx.closePath();
        ctx.fill();
      } else if (type === "magnet") {
        ctx.arc(0, s * 0.1, s * 0.65, 0, Math.PI, false);
        ctx.moveTo(-s * 0.65, s * 0.1);
        ctx.lineTo(-s * 0.65, -s * 0.75);
        ctx.moveTo(s * 0.65, s * 0.1);
        ctx.lineTo(s * 0.65, -s * 0.75);
        ctx.stroke();
      } else if (type === "camouflage") {
        ctx.moveTo(-s * 0.7, s * 0.7);
        ctx.quadraticCurveTo(-s * 0.7, -s * 0.7, s * 0.75, -s * 0.75);
        ctx.quadraticCurveTo(s * 0.7, s * 0.7, -s * 0.7, s * 0.7);
        ctx.stroke();
      } else if (type === "double") {
        ctx.font = "700 12px VarelaRound, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("2X", 0, 1);
      } else {
        ctx.arc(0, -s * 0.15, s * 0.65, Math.PI, 0);
        ctx.lineTo(s * 0.65, s * 0.75);
        ctx.lineTo(-s * 0.65, s * 0.75);
        ctx.closePath();
        ctx.stroke();
      }
    }
    drawVenomProjectiles(ctx, projectiles, colorblind, minX, maxX, minY, maxY) {
      for (let i = 0; i < projectiles.length; i++) {
        const v = projectiles[i];
        if (v.x < minX || v.x > maxX || v.y < minY || v.y > maxY) continue;
        const ang = Math.atan2(v.vy, v.vx);
        ctx.save();
        ctx.translate(v.x, v.y);
        ctx.rotate(ang);
        ctx.fillStyle = "rgba(74, 54, 38, 0.25)";
        ctx.beginPath();
        ctx.ellipse(2, 4, v.radius * 1.4, v.radius * 0.7, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = colorblind ? PALETTE.accentAmber : "#6B8E23";
        ctx.beginPath();
        ctx.moveTo(v.radius * 1.5, 0);
        ctx.quadraticCurveTo(0, -v.radius * 1.1, -v.radius * 1.4, 0);
        ctx.quadraticCurveTo(0, v.radius * 1.1, v.radius * 1.5, 0);
        ctx.fill();
        ctx.strokeStyle = PALETTE.barkBrown;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.fillStyle = PALETTE.boneWhite;
        ctx.beginPath();
        ctx.arc(v.radius * 0.35, -v.radius * 0.25, v.radius * 0.26, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
    // =========================================================================
    // REALISTIC CONTINUOUS CATMULL-ROM SPLINE SNAKE RENDERER
    // =========================================================================
    buildSplineSamples(worm, quality, isNear) {
      const segs = worm.segments;
      const n = segs.length;
      const out = this.spineBuf;
      out.length = 0;
      if (n < 2) return out;
      const subDiv = !isNear || quality === "low" ? 1 : quality === "medium" ? 1 : 2;
      const stepSeg = !isNear && n > 36 ? 2 : 1;
      const baseR = worm.radius;
      const slitherAmp = (worm.isBoosting ? 0.34 : 0.19) * baseR;
      const rawPts = this.rawPtsBuf;
      rawPts.length = 0;
      for (let i = 0; i < n - 1; i += stepSeg) {
        const p0 = segs[Math.max(0, i - stepSeg)];
        const p1 = segs[i];
        const p2 = segs[Math.min(n - 1, i + stepSeg)];
        const p3 = segs[Math.min(n - 1, i + stepSeg * 2)];
        for (let s = 0; s < subDiv; s++) {
          const u = s / subDiv;
          const u2 = u * u;
          const u3 = u2 * u;
          const x = 0.5 * (2 * p1.x + (-p0.x + p2.x) * u + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * u2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * u3);
          const y = 0.5 * (2 * p1.y + (-p0.y + p2.y) * u + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * u2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * u3);
          const t = (i + u * stepSeg) / (n - 1);
          rawPts.push({ x, y, t });
        }
      }
      rawPts.push({ x: segs[n - 1].x, y: segs[n - 1].y, t: 1 });
      const m = rawPts.length;
      for (let i = 0; i < m; i++) {
        const prev = rawPts[Math.max(0, i - 1)];
        const next = rawPts[Math.min(m - 1, i + 1)];
        let tx = prev.x - next.x;
        let ty = prev.y - next.y;
        const len = Math.hypot(tx, ty) || 1;
        tx /= len;
        ty /= len;
        const nx = -ty;
        const ny = tx;
        const t = rawPts[i].t;
        const envelope = Math.min(1, t * 11) * (1 - t * 0.3);
        const wave = Math.sin(worm.wigglePhase - t * Math.max(7, n * 0.34)) * slitherAmp * envelope;
        const sx = rawPts[i].x + nx * wave;
        const sy = rawPts[i].y + ny * wave;
        const r = baseR * worm.widthAt(t);
        out.push({ x: sx, y: sy, nx, ny, tx, ty, r, t, curv: 0 });
      }
      for (let i = 0; i < m; i++) {
        const prev = out[Math.max(0, i - 1)];
        const next = out[Math.min(m - 1, i + 1)];
        let tx = prev.x - next.x;
        let ty = prev.y - next.y;
        const len = Math.hypot(tx, ty) || 1;
        tx /= len;
        ty /= len;
        out[i].tx = tx;
        out[i].ty = ty;
        out[i].nx = -ty;
        out[i].ny = tx;
        if (i > 0 && i < m - 1) {
          const ax = out[i - 1].x - out[i].x;
          const ay = out[i - 1].y - out[i].y;
          const bx = out[i].x - out[i + 1].x;
          const by = out[i].y - out[i + 1].y;
          const cross = ax * by - ay * bx;
          const denom = Math.hypot(ax, ay) * Math.hypot(bx, by) || 1;
          out[i].curv = Math.max(-1, Math.min(1, cross / denom * 3.5));
        }
      }
      return out;
    }
    drawRealisticSnake(ctx, worm, state, isLeader, minX, maxX, minY, maxY) {
      const segs = worm.segments;
      if (segs.length < 2) return;
      let anyVisible = false;
      for (let i = 0; i < segs.length; i += 3) {
        const s = segs[i];
        if (s.x >= minX - 80 && s.x <= maxX + 80 && s.y >= minY - 80 && s.y <= maxY + 80) {
          anyVisible = true;
          break;
        }
      }
      if (!anyVisible) return;
      const distToCam = Math.hypot(worm.x - state.camX, worm.y - state.camY);
      const isNear = worm.isPlayer || distToCam < 920;
      const pts = this.buildSplineSamples(worm, state.quality, isNear);
      if (pts.length < 2) return;
      const skin = worm.skin;
      const skinTex = this.textures.getSkinTexture(skin.id);
      const isGhost = worm.hasPowerUp("ghost");
      const isCamo = worm.hasPowerUp("camouflage");
      const isShield = worm.hasPowerUp("shield");
      ctx.save();
      if (!worm.alive) {
        ctx.globalAlpha = Math.max(0, worm.dyingTimer / 0.65);
      } else if (isCamo) {
        ctx.globalAlpha = worm.isPlayer ? 0.38 : 0.24;
      } else if (isGhost) {
        ctx.globalAlpha = 0.45;
      } else if (worm.invulnTimer > 0) {
        ctx.globalAlpha = Math.floor(state.time * 12) % 2 === 0 ? 0.92 : 0.62;
      }
      const traceBodyPath = (ox, oy) => {
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          const lx = p.x + p.nx * p.r + ox;
          const ly = p.y + p.ny * p.r + oy;
          if (i === 0) ctx.moveTo(lx, ly);
          else ctx.lineTo(lx, ly);
        }
        const tail = pts[pts.length - 1];
        ctx.lineTo(tail.x - tail.tx * tail.r * 1.4 + ox, tail.y - tail.ty * tail.r * 1.4 + oy);
        for (let i = pts.length - 1; i >= 0; i--) {
          const p = pts[i];
          const rx = p.x - p.nx * p.r + ox;
          const ry = p.y - p.ny * p.r + oy;
          ctx.lineTo(rx, ry);
        }
        ctx.closePath();
      };
      ctx.fillStyle = "rgba(58, 42, 28, 0.30)";
      traceBodyPath(5, 7);
      ctx.fill();
      if (skin.hasHood && worm.hoodFlare > 0.04 && pts.length > 4) {
        this.drawCobraHood(ctx, worm, pts, skinTex.dorsal);
      }
      ctx.save();
      traceBodyPath(0, 0);
      ctx.fillStyle = skin.baseColor;
      ctx.fill();
      ctx.clip();
      if (state.quality !== "low" && isNear) {
        const tex = skinTex.dorsal;
        const texW = tex.width;
        const texH = tex.height;
        const texStep = state.quality === "high" ? 2 : 1;
        let distAccum = 0;
        for (let i = 0; i < pts.length - 1; i += texStep) {
          const a = pts[i];
          const b = pts[Math.min(pts.length - 1, i + texStep)];
          const segLen = Math.hypot(b.x - a.x, b.y - a.y);
          if (segLen < 0.5) continue;
          if (Math.max(a.x, b.x) < minX - 40 || Math.min(a.x, b.x) > maxX + 40 || Math.max(a.y, b.y) < minY - 40 || Math.min(a.y, b.y) > maxY + 40) {
            distAccum += segLen;
            continue;
          }
          const midX = (a.x + b.x) * 0.5;
          const midY = (a.y + b.y) * 0.5;
          const ang = Math.atan2(b.y - a.y, b.x - a.x);
          const avgR = (a.r + b.r) * 0.5;
          const scaleRatio = Math.max(0.45, avgR / Math.max(10, worm.radius));
          const srcX = distAccum / scaleRatio * 1.4 % (texW - 16);
          const srcW = Math.max(4, Math.min(texW - srcX, segLen / scaleRatio * 1.45 + 2));
          ctx.save();
          ctx.translate(midX, midY);
          ctx.rotate(ang);
          ctx.drawImage(tex, srcX, 0, srcW, texH, -segLen * 0.5 - 1.5, -avgR * 1.12, segLen + 3, avgR * 2.24);
          if (skin.hasRattle && a.t > 0.82) {
            const band = Math.floor(a.t * 58) % 2 === 0;
            ctx.fillStyle = band ? "#2D2520" : "#EFE8D8";
            ctx.globalAlpha = 0.85;
            ctx.fillRect(-segLen * 0.5 - 1, -avgR * 1.12, segLen + 2, avgR * 2.24);
            ctx.globalAlpha = 1;
          }
          ctx.restore();
          distAccum += segLen;
        }
      } else {
        ctx.strokeStyle = skin.secondaryColor;
        ctx.lineCap = "round";
        ctx.lineWidth = worm.radius * 0.9;
        ctx.setLineDash([worm.radius * 1.1, worm.radius * 1.1]);
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          if (i === 0) ctx.moveTo(pts[i].x, pts[i].y);
          else ctx.lineTo(pts[i].x, pts[i].y);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (state.quality !== "low" && isNear) {
        ctx.fillStyle = skin.bellyColor;
        for (let i = 2; i < pts.length - 3; i += 2) {
          const p = pts[i];
          if (Math.abs(p.curv) < 0.22) continue;
          const side = p.curv > 0 ? 1 : -1;
          const reveal = Math.min(0.45, (Math.abs(p.curv) - 0.22) * 0.55);
          ctx.globalAlpha = 0.72;
          ctx.beginPath();
          ctx.arc(p.x + p.nx * side * p.r * 0.82, p.y + p.ny * side * p.r * 0.82, p.r * reveal, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = "rgba(42, 30, 18, 0.54)";
      ctx.lineWidth = Math.max(4, worm.radius * 0.45);
      ctx.lineJoin = "round";
      traceBodyPath(0, 0);
      ctx.stroke();
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (i === 0) ctx.moveTo(p.x - 1.5, p.y - 2);
        else ctx.lineTo(p.x - 1.5, p.y - 2);
      }
      ctx.strokeStyle = "rgba(255, 250, 236, 0.22)";
      ctx.lineWidth = Math.max(3, worm.radius * 0.62);
      ctx.lineCap = "round";
      ctx.stroke();
      ctx.strokeStyle = skin.iridescent ? `hsla(${(state.time * 42 + worm.id * 45) % 360}, 34%, 76%, 0.34)` : "rgba(255, 252, 242, 0.24)";
      ctx.lineWidth = Math.max(1.8, worm.radius * 0.22);
      ctx.stroke();
      if (worm.slowTimer > 0) {
        ctx.fillStyle = state.colorblind ? "rgba(224, 160, 48, 0.28)" : "rgba(91, 123, 58, 0.36)";
        traceBodyPath(0, 0);
        ctx.fill();
      }
      if (worm.shedTimer > 0) {
        ctx.strokeStyle = "rgba(242, 235, 221, 0.65)";
        ctx.lineWidth = worm.radius * 0.55;
        ctx.setLineDash([12, 10]);
        ctx.beginPath();
        for (let i = Math.floor(pts.length * 0.15); i < pts.length; i++) {
          const p = pts[i];
          if (i === Math.floor(pts.length * 0.15)) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
      ctx.strokeStyle = "rgba(54, 38, 24, 0.58)";
      ctx.lineWidth = 1.6;
      traceBodyPath(0, 0);
      ctx.stroke();
      if (skin.hasRattle && pts.length >= 2) {
        this.drawRattle(ctx, worm, pts[pts.length - 1]);
      }
      const head = pts[0];
      if (head.x >= minX - 70 && head.x <= maxX + 70 && head.y >= minY - 70 && head.y <= maxY + 70) {
        this.drawRealisticHead(ctx, worm, skinTex.dorsal, state.time, isShield, isLeader, state.colorblind);
      }
      ctx.restore();
    }
    drawCobraHood(ctx, worm, pts, skinTex) {
      const neck = pts[Math.min(3, pts.length - 1)];
      const r = worm.radius;
      const flare = worm.hoodFlare;
      const hoodW = r * (1.2 + flare * 1.15);
      const hoodL = r * (1.6 + flare * 0.6);
      ctx.save();
      ctx.translate(neck.x, neck.y);
      ctx.rotate(worm.angle);
      ctx.fillStyle = "rgba(58, 42, 28, 0.28)";
      ctx.beginPath();
      ctx.ellipse(3, 5, hoodL, hoodW, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(0, 0, hoodL, hoodW, 0, 0, Math.PI * 2);
      ctx.save();
      ctx.clip();
      ctx.drawImage(skinTex, 0, 0, 128, 128, -hoodL, -hoodW, hoodL * 2, hoodW * 2);
      ctx.strokeStyle = worm.skin.accentColor;
      ctx.lineWidth = Math.max(2, r * 0.18);
      ctx.beginPath();
      ctx.moveTo(-hoodL * 0.35, -hoodW * 0.55);
      ctx.quadraticCurveTo(hoodL * 0.2, 0, -hoodL * 0.35, hoodW * 0.55);
      ctx.stroke();
      ctx.restore();
      ctx.strokeStyle = PALETTE.barkBrown;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }
    drawRattle(ctx, worm, tail) {
      const tailAng = Math.atan2(-tail.ty, -tail.tx);
      const shake = worm.isBoosting ? Math.sin(worm.rattlePhase) * 0.28 : 0;
      const beadSize = Math.max(3.2, worm.radius * 0.24);
      ctx.save();
      ctx.translate(tail.x, tail.y);
      ctx.rotate(tailAng + shake);
      for (let k = 0; k < 5; k++) {
        const bx = k * beadSize * 1.18 + beadSize * 0.6;
        const br = beadSize * (1 - k * 0.11);
        ctx.fillStyle = k % 2 === 0 ? "#D8C79A" : "#BFA878";
        ctx.beginPath();
        ctx.ellipse(bx, 0, br * 0.85, br * 0.68, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = PALETTE.barkBrown;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
      ctx.restore();
    }
    drawRealisticHead(ctx, worm, skinTex, time, isShield, isLeader, colorblind) {
      const r = worm.radius;
      const headLen = r * 1.48;
      const jawW = r * 1.14;
      const snoutW = r * 0.56;
      const headAng = worm.angle + worm.headTilt;
      ctx.save();
      ctx.translate(worm.x, worm.y);
      ctx.rotate(headAng);
      if (worm.alive && worm.tongueOut > 0) {
        const tLen = r * (0.95 + Math.sin(time * 36) * 0.16);
        const tWave = Math.sin(time * 42) * r * 0.16;
        ctx.strokeStyle = "#9E2A2B";
        ctx.lineWidth = Math.max(1.5, r * 0.1);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(headLen * 0.82, 0);
        ctx.quadraticCurveTo(headLen + tLen * 0.45, tWave, headLen + tLen * 0.78, tWave * 0.5);
        ctx.moveTo(headLen + tLen * 0.78, tWave * 0.5);
        ctx.lineTo(headLen + tLen, tWave * 0.5 - r * 0.22);
        ctx.moveTo(headLen + tLen * 0.78, tWave * 0.5);
        ctx.lineTo(headLen + tLen, tWave * 0.5 + r * 0.22);
        ctx.stroke();
      }
      if (worm.mouthOpen > 0.08) {
        const mOpen = worm.mouthOpen;
        ctx.fillStyle = "#8C3B3B";
        ctx.beginPath();
        ctx.ellipse(headLen * 0.62, 0, headLen * 0.42 * mOpen, jawW * 0.56 * mOpen, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = PALETTE.barkBrown;
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.fillStyle = PALETTE.boneWhite;
        ctx.beginPath();
        ctx.moveTo(headLen * 0.78, -jawW * 0.22 * mOpen);
        ctx.lineTo(headLen * 0.96, -jawW * 0.16 * mOpen);
        ctx.lineTo(headLen * 0.74, -jawW * 0.1 * mOpen);
        ctx.moveTo(headLen * 0.78, jawW * 0.22 * mOpen);
        ctx.lineTo(headLen * 0.96, jawW * 0.16 * mOpen);
        ctx.lineTo(headLen * 0.74, jawW * 0.1 * mOpen);
        ctx.fill();
      }
      const traceHead = (ox, oy) => {
        ctx.beginPath();
        ctx.moveTo(headLen + ox, oy);
        ctx.bezierCurveTo(headLen * 0.78 + ox, -snoutW + oy, -r * 0.25 + ox, -jawW + oy, -r * 0.85 + ox, -r * 0.68 + oy);
        ctx.quadraticCurveTo(-r * 1.05 + ox, oy, -r * 0.85 + ox, r * 0.68 + oy);
        ctx.bezierCurveTo(-r * 0.25 + ox, jawW + oy, headLen * 0.78 + ox, snoutW + oy, headLen + ox, oy);
        ctx.closePath();
      };
      ctx.fillStyle = "rgba(58, 42, 28, 0.30)";
      traceHead(4, 6);
      ctx.fill();
      ctx.save();
      traceHead(0, 0);
      ctx.fillStyle = worm.skin.baseColor;
      ctx.fill();
      ctx.clip();
      ctx.drawImage(skinTex, 0, 0, 128, 128, -r * 1.1, -jawW * 1.1, headLen * 2.2, jawW * 2.2);
      const crownGrad = ctx.createRadialGradient(headLen * 0.1, -jawW * 0.25, 2, 0, 0, headLen * 1.25);
      crownGrad.addColorStop(0, "rgba(255, 250, 236, 0.24)");
      crownGrad.addColorStop(0.6, "rgba(0, 0, 0, 0)");
      crownGrad.addColorStop(1, "rgba(42, 30, 18, 0.52)");
      ctx.fillStyle = crownGrad;
      ctx.fillRect(-r * 1.2, -jawW * 1.2, headLen * 2.5, jawW * 2.5);
      ctx.restore();
      ctx.strokeStyle = PALETTE.barkBrown;
      ctx.lineWidth = 1.8;
      traceHead(0, 0);
      ctx.stroke();
      ctx.fillStyle = "#2B1F16";
      ctx.beginPath();
      ctx.ellipse(headLen * 0.74, -snoutW * 0.34, r * 0.08, r * 0.05, 0.3, 0, Math.PI * 2);
      ctx.ellipse(headLen * 0.74, snoutW * 0.34, r * 0.08, r * 0.05, -0.3, 0, Math.PI * 2);
      ctx.fill();
      let lookDelta = worm.eyeLookAngle - headAng;
      while (lookDelta > Math.PI) lookDelta -= Math.PI * 2;
      while (lookDelta < -Math.PI) lookDelta += Math.PI * 2;
      const glanceY = Math.max(-0.28, Math.min(0.28, lookDelta * 0.25));
      const eyeX = headLen * 0.26;
      const eyeY = jawW * 0.54;
      const eyeRx = r * 0.27;
      const eyeRy = r * 0.2;
      for (const side of [-1, 1]) {
        const ey = side * eyeY;
        ctx.fillStyle = "rgba(42, 30, 18, 0.45)";
        ctx.beginPath();
        ctx.ellipse(eyeX - r * 0.04, ey - side * r * 0.04, eyeRx * 1.22, eyeRy * 1.18, side * 0.18, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = worm.alive ? worm.skin.eyeColor : "#8A7E70";
        ctx.beginPath();
        ctx.ellipse(eyeX, ey, eyeRx, eyeRy, side * 0.16, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#2A1E15";
        ctx.lineWidth = 1.2;
        ctx.stroke();
        if (worm.alive) {
          ctx.fillStyle = "#1D1610";
          ctx.beginPath();
          ctx.ellipse(
            eyeX + eyeRx * 0.14,
            ey + glanceY * eyeRy * 1.4,
            eyeRx * 0.22,
            eyeRy * 0.86,
            0,
            0,
            Math.PI * 2
          );
          ctx.fill();
          ctx.fillStyle = "#FFFFFF";
          ctx.beginPath();
          ctx.arc(eyeX - eyeRx * 0.26, ey - eyeRy * 0.28, Math.max(1.2, r * 0.075), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      if (isShield) {
        ctx.beginPath();
        ctx.arc(0, 0, r * 1.85, 0, Math.PI * 2);
        ctx.strokeStyle = PALETTE.forestGreen;
        ctx.lineWidth = 3.5;
        ctx.setLineDash([8, 6]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
      if (worm.alive && (!worm.hasPowerUp("camouflage") || worm.isPlayer)) {
        ctx.save();
        ctx.globalAlpha = 1;
        const fontSize = Math.max(11, Math.round(r * 0.72));
        ctx.font = `700 ${fontSize}px VarelaRound, sans-serif`;
        const teamPrefix = worm.team === 1 ? colorblind ? "[A] " : "[E] " : worm.team === 2 ? colorblind ? "[B] " : "[C] " : "";
        const bossPrefix = worm.isBoss ? "BOSS: " : "";
        const label = bossPrefix + teamPrefix + worm.name;
        const tw = ctx.measureText(label).width;
        const pw = tw + (isLeader ? 24 : 12);
        const ph = fontSize + 6;
        const px = worm.x - pw * 0.5;
        const py = worm.y - r - ph - 10;
        ctx.fillStyle = worm.isBoss ? PALETTE.warningRed : worm.team === 1 ? PALETTE.forestGreen : worm.team === 2 ? PALETTE.clay : PALETTE.barkBrown;
        ctx.beginPath();
        ctx.roundRect(px, py, pw, ph, 6);
        ctx.fill();
        ctx.fillStyle = PALETTE.boneWhite;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, worm.x + (isLeader ? 5 : 0), py + ph * 0.5 + 0.5);
        if (isLeader) {
          const cx = px + 9;
          const cy = py + ph * 0.5;
          ctx.fillStyle = PALETTE.accentAmber;
          ctx.beginPath();
          ctx.moveTo(cx - 5, cy + 3);
          ctx.lineTo(cx - 5, cy - 3);
          ctx.lineTo(cx - 2, cy);
          ctx.lineTo(cx, cy - 4);
          ctx.lineTo(cx + 2, cy);
          ctx.lineTo(cx + 5, cy - 3);
          ctx.lineTo(cx + 5, cy + 3);
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      }
    }
    drawEagleShadow(ctx, eagle, worms) {
      ctx.save();
      if (eagle.targetWormId !== null && eagle.phase !== "exit") {
        const target = worms.find((w) => w.id === eagle.targetWormId && w.alive);
        if (target && !target.isHidden) {
          ctx.beginPath();
          ctx.arc(target.x, target.y, target.radius * 2.6, 0, Math.PI * 2);
          ctx.strokeStyle = PALETTE.warningRed;
          ctx.lineWidth = 4;
          ctx.setLineDash([10, 8]);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
      const wingSpan = 160 + Math.sin(eagle.wingPhase) * 26;
      ctx.translate(eagle.x, eagle.y);
      ctx.rotate(eagle.angle);
      ctx.fillStyle = "rgba(54, 38, 24, 0.44)";
      ctx.beginPath();
      ctx.moveTo(64, 0);
      ctx.quadraticCurveTo(35, -18, 12, -24);
      ctx.quadraticCurveTo(22, -wingSpan * 0.55, -24, -wingSpan);
      ctx.quadraticCurveTo(-56, -wingSpan * 0.68, -42, -24);
      ctx.lineTo(-96, -28);
      ctx.lineTo(-104, 0);
      ctx.lineTo(-96, 28);
      ctx.lineTo(-42, 24);
      ctx.quadraticCurveTo(-56, wingSpan * 0.68, -24, wingSpan);
      ctx.quadraticCurveTo(22, wingSpan * 0.55, 12, 24);
      ctx.quadraticCurveTo(35, 18, 64, 0);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    drawParticles(ctx, pool, minX, maxX, minY, maxY) {
      const items = pool.items;
      ctx.save();
      for (let i = 0; i < items.length; i++) {
        const p = items[i];
        if (!p.active) continue;
        if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY) continue;
        ctx.globalAlpha = p.alpha;
        ctx.fillStyle = p.color;
        if (p.shape === "flake" || p.shape === "leaf") {
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rotation);
          ctx.beginPath();
          ctx.ellipse(0, 0, p.radius * 1.4, p.radius * 0.65, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }
    drawCallouts(ctx, callouts) {
      if (callouts.length === 0) return;
      ctx.save();
      ctx.font = "700 13px VarelaRound, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < callouts.length; i++) {
        const e = callouts[i];
        const ratio = e.life / e.maxLife;
        ctx.globalAlpha = Math.min(1, ratio * 2);
        const text = e.emoji.toUpperCase();
        const tw = ctx.measureText(text).width + 16;
        ctx.fillStyle = PALETTE.boneWhite;
        ctx.strokeStyle = PALETTE.barkBrown;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(e.x - tw * 0.5, e.y - 12, tw, 24, 8);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = PALETTE.barkBrown;
        ctx.fillText(text, e.x, e.y + 0.5);
      }
      ctx.restore();
    }
    drawDayNightOverlay(ctx, w, h, time) {
      const phase = time % 120 / 120;
      const nightAmt = Math.max(0, Math.sin((phase - 0.35) * Math.PI * 2));
      if (nightAmt < 0.02) return;
      ctx.save();
      ctx.fillStyle = `rgba(54, 40, 28, ${(nightAmt * 0.34).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
    drawRainOverlay(ctx, w, h, dt, quality) {
      const count = quality === "low" ? 35 : quality === "medium" ? 60 : this.rainDrops.length;
      ctx.save();
      ctx.strokeStyle = "rgba(242, 235, 221, 0.36)";
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const d = this.rainDrops[i];
        d.y = (d.y + d.spd * dt) % 1;
        d.x = (d.x - d.spd * 0.22 * dt + 1) % 1;
        const px = d.x * w;
        const py = d.y * h;
        ctx.moveTo(px, py);
        ctx.lineTo(px - d.len * 0.22, py + d.len);
      }
      ctx.stroke();
      ctx.restore();
    }
    drawFogOverlay(ctx, w, h, time) {
      ctx.save();
      const drift = Math.sin(time * 0.25) * 40;
      const g = ctx.createRadialGradient(w * 0.5 + drift, h * 0.5, Math.min(w, h) * 0.2, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
      g.addColorStop(0, "rgba(242, 235, 221, 0.04)");
      g.addColorStop(1, "rgba(216, 199, 154, 0.38)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
    drawVignette(ctx, w, h, color) {
      ctx.save();
      const g = ctx.createRadialGradient(w * 0.5, h * 0.5, Math.min(w, h) * 0.36, w * 0.5, h * 0.5, Math.max(w, h) * 0.74);
      g.addColorStop(0, "rgba(74, 54, 38, 0)");
      g.addColorStop(1, color);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
    drawMiniMap(ctx, w, h, state) {
      const safe = state.safeInsets;
      const isPortraitMobile = w < 680;
      const isLandscapeMobile = !isPortraitMobile && (h < 520 || state.touchActive);
      let mapR;
      let cx;
      let cy;
      if (isPortraitMobile) {
        mapR = 36;
        const topOffset = state.hasModePill ? 132 : 98;
        cx = safe.left + 12 + mapR;
        cy = safe.top + topOffset + mapR;
      } else if (isLandscapeMobile) {
        mapR = 34;
        cx = safe.left + 196 + mapR;
        cy = safe.top + 10 + mapR;
      } else {
        mapR = 54;
        cx = safe.left + 20 + mapR;
        cy = h - safe.bottom - 20 - mapR;
      }
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, mapR, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.sand;
      ctx.fill();
      ctx.lineWidth = 2.8;
      ctx.strokeStyle = PALETTE.barkBrown;
      ctx.stroke();
      const scale = (mapR - 5) / ARENA_RADIUS;
      if (state.mode === "royale" && state.safeZoneRadius < ARENA_RADIUS) {
        ctx.beginPath();
        ctx.arc(cx, cy, state.safeZoneRadius * scale, 0, Math.PI * 2);
        ctx.strokeStyle = PALETTE.warningRed;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.fillStyle = PALETTE.accentAmber;
      for (let i = 0; i < state.powerUps.length; i++) {
        const p = state.powerUps[i];
        ctx.fillRect(cx + p.x * scale - 1.4, cy + p.y * scale - 1.4, 2.8, 2.8);
      }
      for (let i = 0; i < state.worms.length; i++) {
        const worm = state.worms[i];
        if (!worm.alive || worm.isPlayer || worm.hasPowerUp("camouflage")) continue;
        const isLeader = worm.id === state.leaderId;
        ctx.fillStyle = worm.isBoss ? PALETTE.warningRed : isLeader ? PALETTE.clay : worm.team === 1 ? PALETTE.forestGreen : worm.team === 2 ? PALETTE.warningRed : PALETTE.barkBrown;
        ctx.beginPath();
        ctx.arc(cx + worm.x * scale, cy + worm.y * scale, worm.isBoss ? 3.8 : isLeader ? 2.8 : 1.9, 0, Math.PI * 2);
        ctx.fill();
      }
      if (state.player && state.player.alive) {
        ctx.fillStyle = PALETTE.forestGreen;
        ctx.beginPath();
        ctx.arc(cx + state.player.x * scale, cy + state.player.y * scale, 3.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = PALETTE.boneWhite;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
      ctx.restore();
    }
    drawJoystick(ctx, j) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(j.baseX, j.baseY, j.radius, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(216, 199, 154, 0.36)";
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = "rgba(74, 54, 38, 0.85)";
      ctx.stroke();
      if (j.deadZone > 0) {
        ctx.beginPath();
        ctx.arc(j.baseX, j.baseY, j.deadZone, 0, Math.PI * 2);
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = "rgba(74, 54, 38, 0.45)";
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.beginPath();
      ctx.arc(j.knobX, j.knobY, j.radius * 0.42, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.clay;
      ctx.fill();
      ctx.strokeStyle = PALETTE.barkBrown;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
    }
  };

  // src/spatial.ts
  var SpatialGrid = class {
    cellSize;
    invCellSize;
    cells = /* @__PURE__ */ new Map();
    poolArrays = [];
    constructor(cellSize) {
      this.cellSize = cellSize;
      this.invCellSize = 1 / cellSize;
    }
    hash(cx, cy) {
      return cx + 512 << 12 | cy + 512 & 4095;
    }
    clear() {
      for (const arr of this.cells.values()) {
        arr.length = 0;
        this.poolArrays.push(arr);
      }
      this.cells.clear();
    }
    insert(x, y, item) {
      const cx = Math.floor(x * this.invCellSize);
      const cy = Math.floor(y * this.invCellSize);
      const key = this.hash(cx, cy);
      let bucket = this.cells.get(key);
      if (!bucket) {
        bucket = this.poolArrays.pop() ?? [];
        this.cells.set(key, bucket);
      }
      bucket.push(item);
    }
    query(x, y, radius, out) {
      out.length = 0;
      const minX = Math.floor((x - radius) * this.invCellSize);
      const maxX = Math.floor((x + radius) * this.invCellSize);
      const minY = Math.floor((y - radius) * this.invCellSize);
      const maxY = Math.floor((y + radius) * this.invCellSize);
      for (let cx = minX; cx <= maxX; cx++) {
        for (let cy = minY; cy <= maxY; cy++) {
          const bucket = this.cells.get(this.hash(cx, cy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            out.push(bucket[i]);
          }
        }
      }
      return out;
    }
  };
  var FoodPool = class {
    items = [];
    activeCount = 0;
    specialCount = 0;
    freeIndices = [];
    constructor(capacity = 1400) {
      for (let i = 0; i < capacity; i++) {
        this.items.push({
          active: false,
          id: i,
          x: 0,
          y: 0,
          value: 1,
          radius: 8,
          color: "#8C7A5B",
          preyType: "insect",
          isSpecial: false,
          isDrop: false,
          pulsePhase: Math.random() * Math.PI * 2,
          heading: Math.random() * Math.PI * 2,
          vx: 0,
          vy: 0
        });
        this.freeIndices.push(capacity - 1 - i);
      }
    }
    spawn(x, y, value, radius, color, preyType = "insect", isSpecial = false, isDrop = false) {
      const idx = this.freeIndices.pop();
      if (idx === void 0) return null;
      const f = this.items[idx];
      f.active = true;
      f.x = x;
      f.y = y;
      f.value = value;
      f.radius = radius;
      f.color = color;
      f.preyType = preyType;
      f.isSpecial = isSpecial;
      f.isDrop = isDrop;
      f.pulsePhase = Math.random() * Math.PI * 2;
      f.heading = Math.random() * Math.PI * 2;
      f.vx = 0;
      f.vy = 0;
      this.activeCount++;
      if (isSpecial) this.specialCount++;
      return f;
    }
    release(f) {
      if (!f.active) return;
      f.active = false;
      this.activeCount--;
      if (f.isSpecial) this.specialCount--;
      this.freeIndices.push(f.id);
    }
    clear() {
      this.freeIndices.length = 0;
      this.activeCount = 0;
      this.specialCount = 0;
      for (let i = this.items.length - 1; i >= 0; i--) {
        this.items[i].active = false;
        this.freeIndices.push(i);
      }
    }
  };
  var ParticlePool = class {
    items = [];
    cursor = 0;
    maxParticles;
    constructor(capacity = 220) {
      this.maxParticles = capacity;
      for (let i = 0; i < capacity; i++) {
        this.items.push({
          active: false,
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          radius: 3,
          color: "#B5A27E",
          alpha: 1,
          life: 0,
          maxLife: 0.45,
          shape: "circle",
          rotation: 0,
          vRot: 0
        });
      }
    }
    setMaxParticles(limit) {
      this.maxParticles = Math.max(20, Math.min(this.items.length, Math.floor(limit)));
      for (let i = this.maxParticles; i < this.items.length; i++) {
        this.items[i].active = false;
      }
      if (this.cursor >= this.maxParticles) {
        this.cursor = 0;
      }
    }
    burst(x, y, color, count, speed = 110, radius = 4, shape = "circle") {
      const cap = this.maxParticles;
      for (let i = 0; i < count; i++) {
        const p = this.items[this.cursor];
        this.cursor = (this.cursor + 1) % cap;
        const ang = Math.random() * Math.PI * 2;
        const spd = speed * (0.3 + Math.random() * 0.8);
        p.active = true;
        p.x = x + (Math.random() - 0.5) * 6;
        p.y = y + (Math.random() - 0.5) * 6;
        p.vx = Math.cos(ang) * spd;
        p.vy = Math.sin(ang) * spd;
        p.radius = radius * (0.65 + Math.random() * 0.65);
        p.color = color;
        p.alpha = 0.9;
        p.maxLife = 0.34 + Math.random() * 0.36;
        p.life = p.maxLife;
        p.shape = shape;
        p.rotation = Math.random() * Math.PI * 2;
        p.vRot = (Math.random() - 0.5) * 6;
      }
    }
    update(dt) {
      for (let i = 0; i < this.items.length; i++) {
        const p = this.items[i];
        if (!p.active) continue;
        p.life -= dt;
        if (p.life <= 0) {
          p.active = false;
          continue;
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vx *= 0.91;
        p.vy *= 0.91;
        p.rotation += p.vRot * dt;
        p.alpha = p.life / p.maxLife * 0.88;
      }
    }
    clear() {
      for (let i = 0; i < this.items.length; i++) {
        this.items[i].active = false;
      }
    }
  };

  // src/worm.ts
  var nextWormId = 1;
  var Worm = class {
    id;
    name;
    isPlayer;
    personality;
    skin;
    x;
    y;
    angle;
    targetAngle;
    speed = WORM_BASE_SPEED;
    mass;
    score = 0;
    kills = 0;
    alive = true;
    dyingTimer = 0;
    // > 0 while slumping & fading into prey
    team = 0;
    // 0 = FFA, 1 = Forest/Emerald, 2 = Clay/Crimson
    isBoss = false;
    wantsBoost = false;
    isBoosting = false;
    boostDropAccum = 0;
    // Realistic snake physiology & abilities
    hunger = 100;
    // 0..100
    venomCooldown = 0;
    slowTimer = 0;
    shedTimer = 0;
    // active shedding visual
    shedBoostTimer = 0;
    // temporary speed boost after shedding
    nextShedIndex = 0;
    isHidden = false;
    // Head & body animation states
    wigglePhase = Math.random() * Math.PI * 2;
    headTilt = 0;
    // leans into turns
    mouthOpen = 0;
    // 0..1 opens when eating
    tongueTimer = 1.6 + Math.random() * 2.2;
    tongueOut = 0;
    // 0..1
    nearFood = false;
    eyeLookAngle = 0;
    hoodFlare = 0;
    // 0..1 for King Cobra
    rattlePhase = 0;
    // for Western Diamondback
    segments = [];
    path = [];
    powerUps = [];
    invulnTimer = 0;
    // AI memory
    aiTimer = 0;
    aiTargetAngle = 0;
    aiWanderDir = 1;
    aiCircleTimer = 0;
    constructor(name, x, y, skin, isPlayer, personality = "collector", startMass = WORM_START_MASS, team = 0, isBoss = false) {
      this.id = nextWormId++;
      this.name = name;
      this.x = x;
      this.y = y;
      this.skin = skin;
      this.isPlayer = isPlayer;
      this.personality = personality;
      this.mass = startMass;
      this.team = team;
      this.isBoss = isBoss;
      this.score = Math.floor((startMass - WORM_MIN_MASS) * 5);
      this.angle = Math.random() * Math.PI * 2;
      this.targetAngle = this.angle;
      this.aiTargetAngle = this.angle;
      this.eyeLookAngle = this.angle;
      while (this.nextShedIndex < SHED_MILESTONES.length && SHED_MILESTONES[this.nextShedIndex] <= startMass) {
        this.nextShedIndex++;
      }
      const count = this.targetSegmentCount();
      const spacing = this.segmentSpacing();
      for (let i = 0; i < count; i++) {
        const sx = x - Math.cos(this.angle) * i * spacing;
        const sy = y - Math.sin(this.angle) * i * spacing;
        this.segments.push({ x: sx, y: sy });
      }
      const pathLen = Math.max(48, count * 4);
      for (let i = 0; i < pathLen; i++) {
        this.path.push({
          x: x - Math.cos(this.angle) * i * (spacing * 0.45),
          y: y - Math.sin(this.angle) * i * (spacing * 0.45)
        });
      }
    }
    get radius() {
      const base = this.isBoss ? 22 : 11.2;
      const growth = Math.pow(Math.max(0, this.mass - 10), 0.34) * (this.isBoss ? 2.4 : 1.95);
      return Math.min(this.isBoss ? 36 : 27, base + growth);
    }
    /**
     * Realistic anatomical width multiplier along the snake's length:
     * t = 0 at neck/head junction, t = 1 at pointed tail tip.
     * Narrower neck (~0.76), thickest around 35-45% from head (~1.12), thin pointed tail (~0.10).
     */
    widthAt(t) {
      if (t < 0.08) {
        const u2 = t / 0.08;
        return 0.76 + u2 * 0.14;
      }
      if (t < 0.4) {
        const u2 = (t - 0.08) / 0.32;
        return 0.9 + Math.sin(u2 * Math.PI * 0.5) * 0.22;
      }
      const u = (t - 0.4) / 0.6;
      return Math.max(0.09, 1.12 * Math.pow(1 - u, 1.28));
    }
    get lengthStat() {
      return Math.floor(this.mass);
    }
    targetSegmentCount() {
      const cap = this.isBoss ? 140 : 185;
      return Math.max(12, Math.min(cap, Math.floor(12 + Math.pow(this.mass, 0.7) * 2.05)));
    }
    segmentSpacing() {
      return this.radius * 0.72;
    }
    hasPowerUp(type) {
      return this.powerUps.some((p) => p.type === type && p.remaining > 0);
    }
    addPowerUp(type, customDuration) {
      const dur = customDuration ?? POWERUP_INFO[type].duration;
      const existing = this.powerUps.find((p) => p.type === type);
      if (existing) {
        existing.remaining = Math.max(existing.remaining, dur);
        existing.duration = Math.max(existing.duration, dur);
      } else {
        this.powerUps.push({ type, remaining: dur, duration: dur });
      }
    }
    consumeShield() {
      const idx = this.powerUps.findIndex((p) => p.type === "shield");
      if (idx === -1) return false;
      this.powerUps.splice(idx, 1);
      this.invulnTimer = 1.35;
      return true;
    }
    canSpitVenom() {
      return this.alive && this.venomCooldown <= 0;
    }
    triggerVenomCooldown() {
      this.venomCooldown = VENOM_COOLDOWN;
      this.mouthOpen = 1;
    }
    addFood(value, hungerRestore = 14) {
      const mult = this.hasPowerUp("double") ? 2 : 1;
      const gainedScore = Math.round(value * 10 * mult);
      this.score += gainedScore;
      this.mass += value * 0.85;
      this.hunger = Math.min(100, this.hunger + hungerRestore);
      this.mouthOpen = Math.min(1, this.mouthOpen + 0.85);
      let triggeredShed = false;
      if (!this.isBoss && this.nextShedIndex < SHED_MILESTONES.length && this.mass >= SHED_MILESTONES[this.nextShedIndex]) {
        this.nextShedIndex++;
        this.shedTimer = 1.3;
        this.shedBoostTimer = 4;
        triggeredShed = true;
      }
      return { gainedScore, triggeredShed };
    }
    update(dt, onDropPellet) {
      if (!this.alive) {
        if (this.dyingTimer > 0) {
          this.dyingTimer = Math.max(0, this.dyingTimer - dt);
          this.headTilt += (0.55 - this.headTilt) * Math.min(1, dt * 6);
        }
        return;
      }
      for (let i = this.powerUps.length - 1; i >= 0; i--) {
        this.powerUps[i].remaining -= dt;
        if (this.powerUps[i].remaining <= 0) {
          this.powerUps.splice(i, 1);
        }
      }
      if (this.invulnTimer > 0) this.invulnTimer = Math.max(0, this.invulnTimer - dt);
      if (this.venomCooldown > 0) this.venomCooldown = Math.max(0, this.venomCooldown - dt);
      if (this.slowTimer > 0) this.slowTimer = Math.max(0, this.slowTimer - dt);
      if (this.shedTimer > 0) this.shedTimer = Math.max(0, this.shedTimer - dt);
      if (this.shedBoostTimer > 0) this.shedBoostTimer = Math.max(0, this.shedBoostTimer - dt);
      if (this.isPlayer) {
        const drainRate = this.isBoosting ? 2.4 : 1.35;
        this.hunger = Math.max(0, this.hunger - drainRate * dt);
      } else {
        this.hunger = Math.max(40, this.hunger - 0.6 * dt);
      }
      if (this.mouthOpen > 0) {
        this.mouthOpen = Math.max(0, this.mouthOpen - dt * 3.4);
      }
      this.tongueTimer -= dt * (this.nearFood ? 2.4 : 1);
      if (this.tongueTimer <= 0) {
        if (this.tongueOut > 0) {
          this.tongueOut = 0;
          this.tongueTimer = this.nearFood ? 0.8 + Math.random() * 0.7 : 2.4 + Math.random() * 2.2;
        } else {
          this.tongueOut = 1;
          this.tongueTimer = 0.34;
        }
      }
      let diff = this.targetAngle - this.angle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      const turnScale = Math.max(0.62, (this.isBoss ? 0.72 : 1.04) - this.radius * 0.011);
      const maxTurn = WORM_TURN_RATE * turnScale * dt;
      let appliedTurn = 0;
      if (Math.abs(diff) <= maxTurn) {
        appliedTurn = diff;
        this.angle = this.targetAngle;
      } else {
        appliedTurn = Math.sign(diff) * maxTurn;
        this.angle += appliedTurn;
      }
      const desiredTilt = Math.max(-0.28, Math.min(0.28, appliedTurn / Math.max(1e-3, dt) * 0.065));
      this.headTilt += (desiredTilt - this.headTilt) * Math.min(1, dt * 10);
      const freeSpeed = this.hasPowerUp("speed") || this.shedBoostTimer > 0;
      const canPaidBoost = this.wantsBoost && this.mass > WORM_MIN_MASS + 1.5;
      this.isBoosting = freeSpeed || canPaidBoost;
      let speedMult = 1;
      if (this.isBoss) speedMult *= 0.86;
      if (this.isBoosting) speedMult *= WORM_BOOST_MULTIPLIER;
      if (this.shedBoostTimer > 0) speedMult *= 1.15;
      if (this.slowTimer > 0) speedMult *= VENOM_SLOW_FACTOR;
      if (this.hunger < 25) {
        speedMult *= 0.82 + this.hunger / 25 * 0.18;
      }
      const targetSpd = WORM_BASE_SPEED * speedMult;
      this.speed += (targetSpd - this.speed) * Math.min(1, dt * 11);
      const targetHood = this.skin.hasHood && this.isBoosting ? 1 : 0;
      this.hoodFlare += (targetHood - this.hoodFlare) * Math.min(1, dt * 7);
      if (this.skin.hasRattle && this.isBoosting) {
        this.rattlePhase += dt * 48;
      }
      if (this.isBoosting && !freeSpeed) {
        const loss = BOOST_MASS_COST_PER_SEC * dt;
        this.mass = Math.max(WORM_MIN_MASS, this.mass - loss);
        this.boostDropAccum += dt;
        if (this.boostDropAccum >= 0.28) {
          this.boostDropAccum = 0;
          const tail = this.segments[this.segments.length - 1] ?? { x: this.x, y: this.y };
          onDropPellet(
            tail.x + (Math.random() - 0.5) * 8,
            tail.y + (Math.random() - 0.5) * 8,
            this.skin.baseColor
          );
        }
      }
      this.x += Math.cos(this.angle) * this.speed * dt;
      this.y += Math.sin(this.angle) * this.speed * dt;
      this.wigglePhase += dt * (this.isBoosting ? 11.5 : 6.4);
      const headPath = this.path[0];
      const stepDist = Math.max(3.5, this.segmentSpacing() * 0.45);
      const dx = this.x - headPath.x;
      const dy = this.y - headPath.y;
      const dist = Math.hypot(dx, dy);
      if (dist >= stepDist) {
        const steps = Math.min(6, Math.floor(dist / stepDist));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          this.path.unshift({
            x: headPath.x + dx * t,
            y: headPath.y + dy * t
          });
        }
      } else {
        headPath.x = this.x;
        headPath.y = this.y;
      }
      const desiredCount = this.targetSegmentCount();
      const spacing = this.segmentSpacing();
      this.segments.length = 0;
      this.segments.push({ x: this.x, y: this.y });
      let accum = 0;
      let prev = this.path[0];
      let pIdx = 1;
      while (this.segments.length < desiredCount && pIdx < this.path.length) {
        const curr = this.path[pIdx];
        const segD = Math.hypot(curr.x - prev.x, curr.y - prev.y);
        if (accum + segD >= spacing) {
          const remain = spacing - accum;
          const ratio = segD > 1e-4 ? remain / segD : 0;
          const nx = prev.x + (curr.x - prev.x) * ratio;
          const ny = prev.y + (curr.y - prev.y) * ratio;
          this.segments.push({ x: nx, y: ny });
          prev = { x: nx, y: ny };
          accum = 0;
        } else {
          accum += segD;
          prev = curr;
          pIdx++;
        }
      }
      const maxPath = Math.max(64, pIdx + 24);
      if (this.path.length > maxPath) {
        this.path.length = maxPath;
      }
    }
  };

  // src/game.ts
  var HisssGame = class {
    screen = "title";
    mode = "classic";
    renderer;
    save;
    sound;
    callbacks;
    worms = [];
    player = null;
    foodPool = new FoodPool(1400);
    particles = new ParticlePool(220);
    powerUps = [];
    venomProjectiles = [];
    hidingSpots = [];
    decor = [];
    emojis = [];
    safeZoneRadius = ARENA_RADIUS;
    effectiveQuality = "high";
    eagle = {
      active: false,
      phase: "warning",
      timer: 0,
      x: 0,
      y: 0,
      startX: 0,
      startY: 0,
      targetX: 0,
      targetY: 0,
      targetWormId: null,
      angle: 0,
      wingPhase: 0,
      grabbed: false
    };
    foodGrid = new SpatialGrid(140);
    segGrid = new SpatialGrid(90);
    foodQueryBuf = [];
    segQueryBuf = [];
    wormById = /* @__PURE__ */ new Map();
    nextPowerUpId = 1;
    nextVenomId = 1;
    camX = 0;
    camY = 0;
    zoom = 1;
    elapsedTime = 0;
    runTime = 0;
    runMaxLength = WORM_START_MASS;
    deathShake = 0;
    revivedThisRun = false;
    savedReviveMass = WORM_START_MASS;
    savedReviveScore = 0;
    savedReviveKills = 0;
    cachedLeaderId = -1;
    hudAccum = 0;
    botRespawnAccum = 0;
    boostDustAccum = 0;
    eagleCooldown = 46;
    bossCooldown = 38;
    rafId = 0;
    lastFrameTime = 0;
    lastRenderTime = 0;
    // Auto-quality FPS tracking
    fpsFrameCount = 0;
    fpsAccumSec = 0;
    lowFpsStreak = 0;
    highFpsStreak = 0;
    // Haptic & audio pacing
    lastEatVibeMs = 0;
    wasPlayerBoosting = false;
    boostVibeAccum = 0;
    nearMissCooldown = 0;
    // Safe area insets for canvas HUD elements (minimap)
    safeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
    safeProbeEl = null;
    // Inputs
    mouseX = 0;
    mouseY = 0;
    hasMouse = false;
    keys = /* @__PURE__ */ new Set();
    mouseBoost = false;
    touchBoost = false;
    isCoarsePointer = false;
    joystickTouchId = null;
    joystick = {
      active: false,
      baseX: 0,
      baseY: 0,
      knobX: 0,
      knobY: 0,
      radius: 56,
      deadZone: 12
    };
    joystickAngle = null;
    gamepadVenomWasDown = false;
    constructor(canvas, save, sound, callbacks) {
      this.renderer = new ArenaRenderer(canvas);
      this.save = save;
      this.sound = sound;
      this.callbacks = callbacks;
      this.isCoarsePointer = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
      this.effectiveQuality = this.save.data.settings.quality === "auto" ? this.isCoarsePointer ? "medium" : "high" : this.save.data.settings.quality;
      this.initSafeAreaProbe();
      this.syncQualityAndPerformance();
      this.sound.setBiome(this.save.data.selectedBiome);
      this.bindInputs(canvas);
      this.initAttractArena();
    }
    initSafeAreaProbe() {
      const el = document.createElement("div");
      el.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);";
      document.body.appendChild(el);
      this.safeProbeEl = el;
      this.refreshSafeInsets();
    }
    refreshSafeInsets() {
      if (!this.safeProbeEl) return;
      const cs = window.getComputedStyle(this.safeProbeEl);
      this.safeInsets = {
        top: parseFloat(cs.paddingTop) || 0,
        right: parseFloat(cs.paddingRight) || 0,
        bottom: parseFloat(cs.paddingBottom) || 0,
        left: parseFloat(cs.paddingLeft) || 0
      };
    }
    syncQualityAndPerformance() {
      const pref = this.save.data.settings.quality;
      if (pref !== "auto") {
        this.effectiveQuality = pref;
      }
      this.renderer.setQualityDpr(this.effectiveQuality);
      const maxP = this.effectiveQuality === "low" ? 60 : this.effectiveQuality === "medium" ? 130 : 220;
      this.particles.setMaxParticles(maxP);
    }
    isTouchControlsVisible() {
      const pref = this.save.data.settings.touchControls;
      if (pref === "on") return true;
      if (pref === "off") return false;
      return this.isCoarsePointer || "ontouchstart" in window;
    }
    vibrate(pattern) {
      if (this.save.data.settings.haptics) {
        try {
          navigator.vibrate?.(pattern);
        } catch {
        }
      }
    }
    bindInputs(canvas) {
      const onResize = () => {
        this.renderer.resize();
        this.refreshSafeInsets();
      };
      window.addEventListener("resize", onResize);
      window.addEventListener("orientationchange", () => {
        window.setTimeout(onResize, 120);
      });
      window.addEventListener("mousemove", (e) => {
        this.mouseX = e.clientX;
        this.mouseY = e.clientY;
        this.hasMouse = true;
      });
      canvas.addEventListener("mousedown", (e) => {
        this.sound.unlockAndStartBgm();
        if (this.screen !== "playing") return;
        if (e.button === 0) {
          this.mouseBoost = true;
        } else if (e.button === 2) {
          this.triggerPlayerVenom();
        }
      });
      canvas.addEventListener("contextmenu", (e) => {
        if (this.screen === "playing") e.preventDefault();
      });
      window.addEventListener("mouseup", () => {
        this.mouseBoost = false;
      });
      window.addEventListener("keydown", (e) => {
        if (document.activeElement && document.activeElement.tagName === "INPUT") return;
        this.keys.add(e.code);
        if (e.code === "Escape" || e.code === "KeyP") {
          if (this.screen === "playing") this.pause();
          else if (this.screen === "paused") this.resume();
        }
        if (this.screen === "playing") {
          this.sound.unlockAndStartBgm();
          if (e.code === "KeyE" || e.code === "KeyF") {
            this.triggerPlayerVenom();
          }
          if (e.code === "Digit1") this.triggerEmoji(0);
          if (e.code === "Digit2") this.triggerEmoji(1);
          if (e.code === "Digit3") this.triggerEmoji(2);
          if (e.code === "Digit4") this.triggerEmoji(3);
        }
      });
      window.addEventListener("keyup", (e) => {
        this.keys.delete(e.code);
      });
      canvas.addEventListener(
        "touchstart",
        (e) => {
          this.sound.unlockAndStartBgm();
          this.isCoarsePointer = true;
          if (this.screen !== "playing") return;
          e.preventDefault();
          const { width } = this.renderer.getSize();
          const leftHanded = this.save.data.settings.handedness === "left";
          const topHudGuard = this.safeInsets.top + 84;
          for (let i = 0; i < e.changedTouches.length; i++) {
            const t = e.changedTouches[i];
            if (this.joystickTouchId !== null) break;
            if (t.clientY < topHudGuard) continue;
            const inSteerZone = leftHanded ? t.clientX >= width * 0.32 : t.clientX <= width * 0.68;
            if (!inSteerZone) continue;
            this.joystickTouchId = t.identifier;
            this.joystick.active = true;
            this.joystick.baseX = t.clientX;
            this.joystick.baseY = t.clientY;
            this.joystick.knobX = t.clientX;
            this.joystick.knobY = t.clientY;
          }
        },
        { passive: false }
      );
      canvas.addEventListener(
        "touchmove",
        (e) => {
          if (this.screen !== "playing") return;
          e.preventDefault();
          if (this.joystickTouchId === null) return;
          for (let i = 0; i < e.changedTouches.length; i++) {
            const t = e.changedTouches[i];
            if (t.identifier === this.joystickTouchId) {
              const dx = t.clientX - this.joystick.baseX;
              const dy = t.clientY - this.joystick.baseY;
              const dist = Math.hypot(dx, dy);
              const clamped = Math.min(dist, this.joystick.radius);
              if (dist > 0.5) {
                const ang = Math.atan2(dy, dx);
                this.joystick.knobX = this.joystick.baseX + Math.cos(ang) * clamped;
                this.joystick.knobY = this.joystick.baseY + Math.sin(ang) * clamped;
                if (dist >= this.joystick.deadZone) {
                  if (this.joystickAngle === null) {
                    this.joystickAngle = ang;
                  } else {
                    let diff = ang - this.joystickAngle;
                    while (diff > Math.PI) diff -= Math.PI * 2;
                    while (diff < -Math.PI) diff += Math.PI * 2;
                    this.joystickAngle += diff * 0.45;
                  }
                }
              }
            }
          }
        },
        { passive: false }
      );
      const endTouch = (e) => {
        for (let i = 0; i < e.changedTouches.length; i++) {
          if (e.changedTouches[i].identifier === this.joystickTouchId) {
            this.joystickTouchId = null;
            this.joystick.active = false;
          }
        }
      };
      canvas.addEventListener("touchend", endTouch, { passive: true });
      canvas.addEventListener("touchcancel", endTouch, { passive: true });
    }
    setTouchBoost(active) {
      this.touchBoost = active;
    }
    triggerPlayerVenom() {
      if (!this.player || !this.player.canSpitVenom()) return false;
      this.spitVenom(this.player);
      return true;
    }
    spitVenom(worm) {
      worm.triggerVenomCooldown();
      const cos = Math.cos(worm.angle);
      const sin = Math.sin(worm.angle);
      this.venomProjectiles.push({
        id: this.nextVenomId++,
        ownerId: worm.id,
        ownerTeam: worm.team,
        x: worm.x + cos * (worm.radius * 1.6),
        y: worm.y + sin * (worm.radius * 1.6),
        vx: cos * VENOM_SPEED,
        vy: sin * VENOM_SPEED,
        life: 0.95,
        radius: 8
      });
      if (worm.isPlayer) {
        this.sound.playVenomSpit();
        this.vibrate(14);
      }
    }
    triggerSkinChangeEffect() {
      const cx = this.player ? this.player.x : this.camX;
      const cy = this.player ? this.player.y : this.camY;
      this.particles.burst(cx, cy, PALETTE.boneWhite, 14, 90, 5, "flake");
    }
    triggerEmoji(slotIndex) {
      if (!this.player || !this.player.alive) return;
      const react = REACTION_ICONS[slotIndex] ?? REACTION_ICONS[0];
      this.emojis.push({
        x: this.player.x,
        y: this.player.y - this.player.radius - 32,
        emoji: react.label,
        life: 1.35,
        maxLife: 1.35
      });
      this.sound.playClick();
    }
    initAttractArena() {
      this.screen = "title";
      this.sound.setBoosting(false);
      this.nearMissCooldown = 0;
      this.worms = [];
      this.player = null;
      this.foodPool.clear();
      this.particles.clear();
      this.powerUps = [];
      this.venomProjectiles = [];
      this.emojis = [];
      this.safeZoneRadius = ARENA_RADIUS;
      this.eagle.active = false;
      this.sound.setBiome(this.save.data.selectedBiome);
      this.populateArenaWorld();
      this.camX = 0;
      this.camY = 0;
      this.zoom = 0.88;
      this.callbacks.onScreenChange("title");
    }
    startRun(mode) {
      this.mode = mode;
      this.screen = "playing";
      this.sound.setBoosting(false);
      this.nearMissCooldown = 0;
      this.worms = [];
      this.foodPool.clear();
      this.particles.clear();
      this.powerUps = [];
      this.venomProjectiles = [];
      this.emojis = [];
      this.runTime = 0;
      this.runMaxLength = WORM_START_MASS;
      this.deathShake = 0;
      this.revivedThisRun = false;
      this.safeZoneRadius = ARENA_RADIUS;
      this.eagle.active = false;
      this.eagleCooldown = 44 + Math.random() * 14;
      this.bossCooldown = 36;
      this.joystickAngle = null;
      this.joystick.active = false;
      this.mouseBoost = false;
      this.touchBoost = false;
      this.sound.setBiome(this.save.data.selectedBiome);
      this.populateArenaWorld();
      const skin = getSkinById(this.save.data.selectedSkinId);
      this.save.recordSkinUsage(skin.id);
      const spawnPos = this.randomSafePoint(680);
      const playerTeam = mode === "team" ? 1 : 0;
      this.player = new Worm(
        this.save.data.nickname || "WildSerpent",
        spawnPos.x,
        spawnPos.y,
        skin,
        true,
        "collector",
        WORM_START_MASS,
        playerTeam,
        false
      );
      this.player.invulnTimer = 2.5;
      if (mode === "timed") {
        this.callbacks.onToast("3-Minute Hunt: Reach Rank #1!", PALETTE.accentAmber);
      } else if (mode === "royale") {
        this.callbacks.onToast("Battle Royale: Stay Inside the Safe Zone!", PALETTE.warningRed);
      } else if (mode === "team") {
        this.callbacks.onToast("Team Mode: Emerald Fang vs Crimson Viper!", PALETTE.moss);
      }
      this.worms.push(this.player);
      this.camX = this.player.x;
      this.camY = this.player.y;
      this.zoom = 1;
      this.callbacks.onScreenChange("playing");
      this.pushHudUpdate();
    }
    revivePlayer() {
      if (this.revivedThisRun) return;
      this.revivedThisRun = true;
      this.screen = "playing";
      this.sound.setBoosting(false);
      this.nearMissCooldown = 0;
      const skin = getSkinById(this.save.data.selectedSkinId);
      const spawnPos = this.randomSafePoint(Math.min(900, this.safeZoneRadius - 240));
      const playerTeam = this.mode === "team" ? 1 : 0;
      this.player = new Worm(
        this.save.data.nickname || "WildSerpent",
        spawnPos.x,
        spawnPos.y,
        skin,
        true,
        "collector",
        Math.max(WORM_START_MASS, this.savedReviveMass),
        playerTeam,
        false
      );
      this.player.score = this.savedReviveScore;
      this.player.kills = this.savedReviveKills;
      this.player.addPowerUp("shield", 8);
      this.player.invulnTimer = 2.5;
      this.worms.push(this.player);
      this.camX = this.player.x;
      this.camY = this.player.y;
      this.callbacks.onScreenChange("playing");
      this.callbacks.onToast("Revived with Thick Scales Shield!", PALETTE.accentAmber);
      this.pushHudUpdate();
    }
    pause() {
      if (this.screen !== "playing") return;
      this.screen = "paused";
      this.mouseBoost = false;
      this.touchBoost = false;
      this.sound.setBoosting(false);
      this.callbacks.onScreenChange("paused");
    }
    resume() {
      if (this.screen !== "paused") return;
      this.screen = "playing";
      this.lastFrameTime = performance.now();
      this.callbacks.onScreenChange("playing");
    }
    returnHome() {
      this.initAttractArena();
    }
    populateArenaWorld() {
      this.generateBiomeDecorAndHidingSpots();
      for (let i = 0; i < BASE_FOOD_TARGET; i++) {
        this.spawnRandomFood(false);
      }
      for (let i = 0; i < SPECIAL_FOOD_TARGET; i++) {
        this.spawnRandomFood(true);
      }
      for (let i = 0; i < POWERUP_TARGET; i++) {
        this.spawnRandomPowerUp();
      }
      for (let i = 0; i < BOT_COUNT; i++) {
        this.spawnBot(true, i);
      }
    }
    generateBiomeDecorAndHidingSpots() {
      this.decor = [];
      this.hidingSpots = [];
      const biomeId = this.save.data.selectedBiome;
      for (let i = 0; i < 140; i++) {
        const p = this.randomPointInArena(140);
        const r = Math.random();
        let kind = "pebble";
        if (biomeId === "forest" || biomeId === "jungle") {
          kind = r < 0.38 ? "leaf" : r < 0.72 ? "grass" : "rock";
        } else if (biomeId === "desert") {
          kind = r < 0.55 ? "pebble" : r < 0.8 ? "rock" : "grass";
        } else if (biomeId === "cave") {
          kind = r < 0.6 ? "rock" : "pebble";
        } else {
          kind = r < 0.5 ? "crystal" : "rock";
        }
        this.decor.push({
          x: p.x,
          y: p.y,
          kind,
          size: 6 + Math.random() * 12,
          rotation: Math.random() * Math.PI * 2,
          shade: Math.random()
        });
      }
      for (let i = 0; i < HIDING_SPOT_COUNT; i++) {
        const p = this.randomPointInArena(300);
        const type = i % 3 === 0 ? "hole" : "bush";
        this.hidingSpots.push({
          id: i + 1,
          type,
          x: p.x,
          y: p.y,
          radius: type === "bush" ? 58 + Math.random() * 16 : 40 + Math.random() * 10,
          rotation: Math.random() * Math.PI * 2,
          seed: Math.random() * 100
        });
      }
    }
    randomPointInArena(margin = 140) {
      const maxR = Math.max(220, Math.min(ARENA_RADIUS, this.safeZoneRadius) - margin);
      const r = Math.sqrt(Math.random()) * maxR;
      const a = Math.random() * Math.PI * 2;
      return { x: Math.cos(a) * r, y: Math.sin(a) * r };
    }
    randomSafePoint(maxR = ARENA_RADIUS - 350) {
      let best = { x: 0, y: 0 };
      let bestMinD2 = -1;
      const clampedR = Math.max(180, Math.min(maxR, this.safeZoneRadius - 220));
      for (let attempt = 0; attempt < 12; attempt++) {
        const r = Math.sqrt(Math.random()) * clampedR;
        const a = Math.random() * Math.PI * 2;
        const px = Math.cos(a) * r;
        const py = Math.sin(a) * r;
        let minD2 = Infinity;
        for (let i = 0; i < this.worms.length; i++) {
          const w = this.worms[i];
          if (!w.alive) continue;
          const d2 = (w.x - px) ** 2 + (w.y - py) ** 2;
          if (d2 < minD2) minD2 = d2;
        }
        if (minD2 > bestMinD2) {
          bestMinD2 = minD2;
          best = { x: px, y: py };
        }
      }
      return best;
    }
    spawnRandomFood(isSpecial) {
      const p = this.randomPointInArena(120);
      const preyType = isSpecial ? "golden_prey" : PREY_TYPES[Math.floor(Math.random() * PREY_TYPES.length)];
      const st = PREY_STATS[preyType];
      this.foodPool.spawn(p.x, p.y, st.value, st.radius, st.color, preyType, isSpecial, false);
    }
    spawnRandomPowerUp() {
      const p = this.randomPointInArena(280);
      const type = POWERUP_TYPES[Math.floor(Math.random() * POWERUP_TYPES.length)];
      this.powerUps.push({
        id: this.nextPowerUpId++,
        type,
        x: p.x,
        y: p.y,
        radius: 20,
        pulsePhase: Math.random() * Math.PI * 2
      });
    }
    spawnBot(initial = false, idx = 0) {
      const pos = this.randomSafePoint(ARENA_RADIUS - 320);
      const name = BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)];
      const skin = SKINS[Math.floor(Math.random() * SKINS.length)];
      const personalities = ["collector", "hunter", "trickster"];
      const personality = personalities[Math.floor(Math.random() * personalities.length)];
      const startMass = initial ? WORM_START_MASS + Math.random() * 80 : WORM_START_MASS + Math.random() * 26;
      const team = this.mode === "team" ? idx % 2 === 0 ? 2 : 1 : 0;
      const bot = new Worm(name, pos.x, pos.y, skin, false, personality, startMass, team, false);
      bot.invulnTimer = 1.2;
      this.worms.push(bot);
    }
    spawnBossAnaconda() {
      if (this.worms.some((w) => w.alive && w.isBoss)) return;
      const pos = this.randomSafePoint(this.safeZoneRadius - 400);
      const skin = getSkinById("emerald_tree_boa");
      const boss = new Worm("Giant Anaconda", pos.x, pos.y, skin, false, "boss", 210, 0, true);
      boss.invulnTimer = 2;
      this.worms.push(boss);
      if (this.screen === "playing") {
        this.callbacks.onToast("Giant Boss Anaconda Entered the Arena!", PALETTE.warningRed);
        this.vibrate([25, 20, 25]);
      }
    }
    startLoop() {
      const nowInit = performance.now();
      this.lastFrameTime = nowInit;
      this.lastRenderTime = nowInit;
      const tick = (now) => {
        this.rafId = requestAnimationFrame(tick);
        const batterySaver = this.save.data.settings.batterySaver;
        if (batterySaver && now - this.lastRenderTime < 32.5) {
          return;
        }
        this.lastRenderTime = now;
        const maxDt = batterySaver ? 0.068 : 0.05;
        const rawDt = Math.min(maxDt, Math.max(1e-3, (now - this.lastFrameTime) / 1e3));
        this.lastFrameTime = now;
        if (this.screen === "playing" && this.save.data.settings.quality === "auto") {
          this.fpsFrameCount++;
          this.fpsAccumSec += rawDt;
          if (this.fpsAccumSec >= 1.5) {
            const avgFps = this.fpsFrameCount / this.fpsAccumSec;
            this.fpsFrameCount = 0;
            this.fpsAccumSec = 0;
            const lowThresh = batterySaver ? 23 : 42;
            const highThresh = batterySaver ? 29 : 56;
            if (avgFps < lowThresh) {
              this.lowFpsStreak++;
              this.highFpsStreak = 0;
              if (this.lowFpsStreak >= 2) {
                this.lowFpsStreak = 0;
                const next = this.effectiveQuality === "high" ? "medium" : "low";
                if (next !== this.effectiveQuality) {
                  this.effectiveQuality = next;
                  this.syncQualityAndPerformance();
                }
              }
            } else if (avgFps >= highThresh) {
              this.highFpsStreak++;
              this.lowFpsStreak = 0;
              if (this.highFpsStreak >= 4) {
                this.highFpsStreak = 0;
                const next = this.effectiveQuality === "low" ? "medium" : "high";
                if (next !== this.effectiveQuality) {
                  this.effectiveQuality = next;
                  this.syncQualityAndPerformance();
                }
              }
            } else {
              this.lowFpsStreak = 0;
              this.highFpsStreak = 0;
            }
          }
        }
        if (this.screen === "playing" || this.screen === "title" || this.screen === "gameover") {
          this.step(rawDt);
        }
        this.renderFrame(rawDt);
      };
      this.rafId = requestAnimationFrame(tick);
    }
    stopLoop() {
      cancelAnimationFrame(this.rafId);
    }
    sim(seconds) {
      const stepSize = 1 / 60;
      let remaining = Math.max(0, seconds);
      while (remaining > 1e-4) {
        const dt = Math.min(stepSize, remaining);
        if (this.screen === "playing" || this.screen === "title") {
          this.step(dt);
        }
        remaining -= dt;
      }
      this.renderFrame(stepSize);
    }
    step(dt) {
      this.elapsedTime += dt;
      if (this.deathShake > 0) {
        this.deathShake = Math.max(0, this.deathShake - dt * 2.8);
      }
      if (this.nearMissCooldown > 0) {
        this.nearMissCooldown = Math.max(0, this.nearMissCooldown - dt);
      }
      if (this.screen !== "playing" || !this.player || !this.player.alive) {
        this.sound.setBoosting(false);
      }
      if (this.screen === "playing" && this.player && this.player.alive) {
        this.runTime += dt;
        this.applyPlayerInput();
        if (this.mode === "timed" && this.runTime >= TIMED_MODE_SECONDS) {
          const { rank } = this.computeLeaderboardAndRank();
          const isRecord = this.player.score > this.save.data.bestScore && this.player.score > 0;
          const isWin = rank <= 3 || isRecord;
          const reason = rank === 1 ? "3-Minute Hunt Champion! Rank #1" : rank <= 3 ? `3-Minute Hunt Podium! Rank #${rank}` : isRecord ? "New High Score in 3-Minute Hunt!" : `Time Up! Finished Rank #${rank}`;
          this.finishRun(reason, false, isWin);
          return;
        }
        if (this.mode === "royale") {
          this.safeZoneRadius = Math.max(460, this.safeZoneRadius - 11.5 * dt);
          const aliveCount = this.worms.filter((w) => w.alive).length;
          if (aliveCount <= 1 && this.player.alive) {
            this.save.data.royaleWins += 1;
            this.finishRun("Last Serpent Standing!", false, true);
            return;
          }
        }
        if (this.mode === "team") {
          let emerald = 0;
          let crimson = 0;
          for (let i = 0; i < this.worms.length; i++) {
            const w = this.worms[i];
            if (!w.alive) continue;
            if (w.team === 1) emerald += w.score;
            else if (w.team === 2) crimson += w.score;
          }
          if (emerald >= TEAM_TARGET_SCORE) {
            this.finishRun(`Emerald Fang Wins! (${emerald} - ${crimson})`, false, true);
            return;
          }
          if (crimson >= TEAM_TARGET_SCORE) {
            this.finishRun(`Crimson Viper Reached ${TEAM_TARGET_SCORE} (${crimson} - ${emerald})`, false, false);
            return;
          }
        }
        this.bossCooldown -= dt;
        if (this.bossCooldown <= 0) {
          this.bossCooldown = 105;
          this.spawnBossAnaconda();
        }
        this.updateEagleEvent(dt);
      }
      this.foodGrid.clear();
      const foodItems = this.foodPool.items;
      for (let i = 0; i < foodItems.length; i++) {
        const f = foodItems[i];
        if (f.active) {
          this.foodGrid.insert(f.x, f.y, f);
        }
      }
      this.segGrid.clear();
      this.wormById.clear();
      for (let i = 0; i < this.worms.length; i++) {
        const w = this.worms[i];
        this.wormById.set(w.id, w);
        if (!w.alive) continue;
        for (let s = 0; s < w.segments.length; s++) {
          const seg = w.segments[s];
          this.segGrid.insert(seg.x, seg.y, {
            wormId: w.id,
            team: w.team,
            segIndex: s,
            x: seg.x,
            y: seg.y,
            radius: w.radius
          });
        }
      }
      const biome = getBiomeById(this.save.data.selectedBiome);
      this.boostDustAccum += dt;
      const emitDust = this.boostDustAccum >= 0.08;
      if (emitDust) this.boostDustAccum = 0;
      for (let i = 0; i < this.worms.length; i++) {
        const w = this.worms[i];
        if (!w.alive) {
          w.update(dt, () => {
          });
          continue;
        }
        let hidden = false;
        for (let h = 0; h < this.hidingSpots.length; h++) {
          const spot = this.hidingSpots[h];
          const d2 = (w.x - spot.x) ** 2 + (w.y - spot.y) ** 2;
          if (d2 < (spot.radius * 0.88) ** 2) {
            hidden = true;
            break;
          }
        }
        if (w.isPlayer && hidden && !w.isHidden) {
          this.save.data.eagleDodges += 1;
          this.announceNewAchievements();
        }
        w.isHidden = hidden;
        if (!w.isPlayer) {
          updateBotAI(
            w,
            dt,
            this.worms,
            this.foodGrid,
            this.segGrid,
            this.powerUps,
            this.safeZoneRadius,
            this.hidingSpots,
            this.eagle,
            (bot) => this.spitVenom(bot)
          );
        }
        w.update(dt, (dx, dy, color) => {
          this.foodPool.spawn(dx, dy, 0.9, 6.5, color, "insect", false, true);
        });
        if (w.isBoosting && emitDust && Math.hypot(w.x - this.camX, w.y - this.camY) < 900) {
          const tail = w.segments[Math.min(w.segments.length - 1, 6)] ?? { x: w.x, y: w.y };
          const shape = biome.id === "forest" || biome.id === "jungle" ? "leaf" : "circle";
          this.particles.burst(tail.x, tail.y, biome.dustColor, 1, 55, 4.2, shape);
        }
        if (w.isPlayer) {
          this.sound.setBoosting(w.isBoosting, Boolean(w.skin.hasRattle));
          if (w.isBoosting) {
            if (!this.wasPlayerBoosting) {
              this.vibrate(12);
              this.boostVibeAccum = 0;
            } else {
              this.boostVibeAccum += dt;
              if (this.boostVibeAccum >= 0.48) {
                this.boostVibeAccum = 0;
                this.vibrate(6);
              }
            }
          }
          this.wasPlayerBoosting = w.isBoosting;
        }
      }
      if (this.screen === "playing" && this.player && this.player.alive) {
        let maxDanger = 0;
        for (let i = 0; i < this.worms.length; i++) {
          const other = this.worms[i];
          if (!other.alive || other.isPlayer) continue;
          if (this.player.team !== 0 && other.team === this.player.team) continue;
          if (other.mass <= this.player.mass * 1.15 && !other.isBoss) continue;
          const d = Math.hypot(other.x - this.player.x, other.y - this.player.y);
          if (d < 420) {
            const prox = 1 - d / 420;
            if (prox > maxDanger) maxDanger = prox;
          }
        }
        if (maxDanger > 0.1) {
          this.sound.playHeartbeat(maxDanger);
        }
      }
      this.updateVenomProjectiles(dt);
      for (let i = 0; i < this.worms.length; i++) {
        const w = this.worms[i];
        if (!w.alive) continue;
        const hasMagnet = w.hasPowerUp("magnet");
        const queryR = hasMagnet ? 185 : Math.max(120, w.radius + 95);
        this.foodGrid.query(w.x, w.y, queryR, this.foodQueryBuf);
        const eatDist = w.radius + 14;
        let closestFoodD2 = Infinity;
        let closestFoodAng = w.angle;
        w.nearFood = false;
        for (let j = 0; j < this.foodQueryBuf.length; j++) {
          const f = this.foodQueryBuf[j];
          if (!f.active) continue;
          const dx = f.x - w.x;
          const dy = f.y - w.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < closestFoodD2) {
            closestFoodD2 = d2;
            closestFoodAng = Math.atan2(dy, dx);
          }
          if (d2 < 110 * 110) {
            w.nearFood = true;
          }
          if (d2 < (eatDist + f.radius) ** 2) {
            const st = PREY_STATS[f.preyType] ?? PREY_STATS.insect;
            const res = w.addFood(f.value, st.hunger);
            if (w.isPlayer) {
              this.sound.playEat(f.isSpecial, f.value);
              const nowMs = performance.now();
              if (f.isSpecial) {
                this.lastEatVibeMs = nowMs;
                this.vibrate(14);
              } else if (nowMs - this.lastEatVibeMs >= 180) {
                this.lastEatVibeMs = nowMs;
                this.vibrate(8);
              }
              this.save.data.totalFood += 1;
              this.save.updateMission("eat", 1, false);
              this.runMaxLength = Math.max(this.runMaxLength, w.lengthStat);
              this.save.data.longestLength = Math.max(this.save.data.longestLength, this.runMaxLength);
              this.save.updateMission("length", this.runMaxLength, true);
              const burstCount = this.effectiveQuality === "low" ? 2 : 5;
              this.particles.burst(f.x, f.y, biome.dustColor, burstCount, 80, 3.2, "circle");
              if (res.triggeredShed) {
                this.save.data.shedCount += 1;
                this.save.updateMission("shed", 1, false);
                this.sound.playShed();
                this.particles.burst(w.x, w.y, PALETTE.boneWhite, 16, 110, 5.5, "flake");
                this.callbacks.onToast("Skin Shed! Temporary Speed Boost!", PALETTE.accentAmber);
                this.vibrate([15, 15, 20]);
                this.announceNewAchievements();
              }
            }
            this.foodPool.release(f);
          } else if (hasMagnet && d2 < 185 * 185 && d2 > 1) {
            const d = Math.sqrt(d2);
            const pull = 390 * dt;
            f.x -= dx / d * pull;
            f.y -= dy / d * pull;
          }
        }
        if (closestFoodD2 < 170 * 170) {
          w.eyeLookAngle = closestFoodAng;
        } else {
          w.eyeLookAngle = w.targetAngle;
        }
      }
      for (let i = this.powerUps.length - 1; i >= 0; i--) {
        const p = this.powerUps[i];
        let picked = false;
        for (let j = 0; j < this.worms.length; j++) {
          const w = this.worms[j];
          if (!w.alive) continue;
          const d2 = (w.x - p.x) ** 2 + (w.y - p.y) ** 2;
          if (d2 < (w.radius + p.radius + 6) ** 2) {
            w.addPowerUp(p.type);
            if (w.isPlayer) {
              const info = POWERUP_INFO[p.type];
              this.sound.playPowerUp();
              this.save.updateMission("powerups", 1, false);
              this.particles.burst(p.x, p.y, biome.dustColor, 10, 120, 4, "leaf");
              this.callbacks.onToast(`${info.name} Active (${info.duration}s)`, info.color);
              this.vibrate(16);
            }
            this.powerUps.splice(i, 1);
            picked = true;
            break;
          }
        }
        if (picked) continue;
      }
      const toKill = [];
      for (let i = 0; i < this.worms.length; i++) {
        const w = this.worms[i];
        if (!w.alive) continue;
        const distCenter = Math.hypot(w.x, w.y);
        if (distCenter + w.radius * 0.7 >= ARENA_RADIUS) {
          toKill.push({ victim: w, killer: null, reason: "Struck the rocky arena boundary" });
          continue;
        }
        if (this.mode === "royale" && distCenter > this.safeZoneRadius) {
          w.mass -= 10 * dt;
          w.hunger = Math.max(0, w.hunger - 18 * dt);
          if (w.mass <= WORM_START_MASS * 0.55) {
            toKill.push({ victim: w, killer: null, reason: "Eliminated outside the safe zone" });
            continue;
          }
        }
        if (w.invulnTimer > 0 || w.hasPowerUp("ghost")) continue;
        const checkNearMiss = w.isPlayer && this.screen === "playing" && this.nearMissCooldown <= 0;
        const queryRadius = checkNearMiss ? w.radius + 76 : w.radius + 38;
        this.segGrid.query(w.x, w.y, queryRadius, this.segQueryBuf);
        let collided = false;
        let bestNearMissIntensity = 0;
        let nearMissHeadGraze = false;
        const nearMissMargin = 26 + w.radius * 0.65;
        for (let j = 0; j < this.segQueryBuf.length; j++) {
          const ref = this.segQueryBuf[j];
          if (ref.wormId === w.id) continue;
          if (w.team !== 0 && ref.team === w.team) continue;
          const other = this.wormById.get(ref.wormId);
          if (!other || !other.alive || other.hasPowerUp("ghost")) continue;
          const hitDist = (w.radius + ref.radius) * 0.78;
          const dx = w.x - ref.x;
          const dy = w.y - ref.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < hitDist * hitDist) {
            collided = true;
            if (w.consumeShield()) {
              const pushAng = Math.atan2(dy, dx);
              w.x += Math.cos(pushAng) * 32;
              w.y += Math.sin(pushAng) * 32;
              w.angle = pushAng;
              w.targetAngle = pushAng;
              if (w.isPlayer) {
                this.sound.playShieldBreak();
                this.particles.burst(w.x, w.y, PALETTE.boneWhite, 14, 150, 4.5, "flake");
                this.callbacks.onToast("Thick Scales Saved You!", PALETTE.forestGreen);
                this.vibrate(24);
              }
              break;
            }
            if (ref.segIndex === 0) {
              toKill.push({ victim: w, killer: other, reason: `Head-on clash with ${other.name}` });
            } else {
              toKill.push({ victim: w, killer: other, reason: `Eliminated by ${other.name}` });
            }
            break;
          } else if (checkNearMiss) {
            const outerDist = hitDist + nearMissMargin;
            if (d2 < outerDist * outerDist) {
              const gap = Math.sqrt(d2) - hitDist;
              const closeness = 1 - Math.max(0, gap) / nearMissMargin;
              const boostBonus = w.isBoosting ? 0.16 : 0;
              const headBonus = ref.segIndex === 0 ? 0.14 : 0;
              const intensity = Math.min(1, 0.3 + closeness * 0.7 + boostBonus + headBonus);
              if (intensity > bestNearMissIntensity) {
                bestNearMissIntensity = intensity;
                nearMissHeadGraze = ref.segIndex === 0;
              }
            }
          }
        }
        if (checkNearMiss && !collided && bestNearMissIntensity > 0) {
          this.nearMissCooldown = 1.15;
          this.sound.playNearMiss(bestNearMissIntensity, nearMissHeadGraze);
          this.vibrate(10);
        }
      }
      const killedIds = /* @__PURE__ */ new Set();
      for (let i = 0; i < toKill.length; i++) {
        const { victim, killer, reason } = toKill[i];
        if (!victim.alive || killedIds.has(victim.id)) continue;
        killedIds.add(victim.id);
        this.killWorm(victim, killer, reason);
      }
      for (let i = this.worms.length - 1; i >= 0; i--) {
        const w = this.worms[i];
        if (!w.alive && w.dyingTimer <= 0 && !w.isPlayer) {
          this.worms.splice(i, 1);
        }
      }
      if (this.mode !== "royale") {
        this.botRespawnAccum += dt;
        if (this.botRespawnAccum >= 0.5) {
          this.botRespawnAccum = 0;
          const aliveBots = this.worms.filter((w) => !w.isPlayer && !w.isBoss && w.alive).length;
          if (aliveBots < BOT_COUNT) {
            this.spawnBot(false, aliveBots);
          }
        }
      }
      if (this.foodPool.activeCount < BASE_FOOD_TARGET) {
        for (let k = 0; k < 4; k++) {
          if (this.foodPool.activeCount < BASE_FOOD_TARGET) this.spawnRandomFood(false);
        }
      }
      if (this.foodPool.specialCount < SPECIAL_FOOD_TARGET && Math.random() < dt * 2) {
        this.spawnRandomFood(true);
      }
      if (this.powerUps.length < POWERUP_TARGET && Math.random() < dt * 0.75) {
        this.spawnRandomPowerUp();
      }
      this.particles.update(dt);
      for (let i = this.emojis.length - 1; i >= 0; i--) {
        const e = this.emojis[i];
        e.life -= dt;
        e.y -= 30 * dt;
        if (e.life <= 0) this.emojis.splice(i, 1);
      }
      this.updateCamera(dt);
      if (this.screen === "playing") {
        this.hudAccum += dt;
        if (this.hudAccum >= 0.1) {
          this.hudAccum = 0;
          if (this.player && this.player.alive) {
            this.save.updateMission("survive", Math.floor(this.runTime), true);
          }
          this.pushHudUpdate();
        }
      }
    }
    updateVenomProjectiles(dt) {
      for (let i = this.venomProjectiles.length - 1; i >= 0; i--) {
        const v = this.venomProjectiles[i];
        v.x += v.vx * dt;
        v.y += v.vy * dt;
        v.life -= dt;
        if (v.life <= 0 || Math.hypot(v.x, v.y) > ARENA_RADIUS) {
          if (v.ownerId === this.player?.id) {
            this.sound.playVenomImpact(false, 0.5);
          }
          this.venomProjectiles.splice(i, 1);
          continue;
        }
        let hit = false;
        for (let j = 0; j < this.worms.length; j++) {
          const w = this.worms[j];
          if (!w.alive || w.id === v.ownerId) continue;
          if (v.ownerTeam !== 0 && w.team === v.ownerTeam) continue;
          const maxSeg = Math.min(w.segments.length, 16);
          for (let s = 0; s < maxSeg; s++) {
            const seg = w.segments[s];
            const d2 = (v.x - seg.x) ** 2 + (v.y - seg.y) ** 2;
            if (d2 < (w.radius + v.radius + 4) ** 2) {
              w.slowTimer = VENOM_SLOW_DURATION;
              this.particles.burst(v.x, v.y, PALETTE.moss, 8, 95, 3.5, "circle");
              if (v.ownerId === this.player?.id || w.isPlayer) {
                this.sound.playVenomImpact(true, 1);
              } else if (this.screen === "playing") {
                const camDist = Math.hypot(v.x - this.camX, v.y - this.camY);
                if (camDist < 750) {
                  this.sound.playVenomImpact(true, Math.max(0.2, 1 - camDist / 750) * 0.65);
                }
              }
              if (v.ownerId === this.player?.id) {
                this.save.data.venomHits += 1;
                this.save.updateMission("venom", 1, false);
                this.callbacks.onToast(`Venom Hit! ${w.name} Slowed 3s`, PALETTE.moss);
                this.announceNewAchievements();
              }
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
        if (hit) {
          this.venomProjectiles.splice(i, 1);
        }
      }
    }
    updateEagleEvent(dt) {
      const e = this.eagle;
      if (!e.active) {
        this.eagleCooldown -= dt;
        if (this.eagleCooldown <= 0) {
          let longest = null;
          for (let i = 0; i < this.worms.length; i++) {
            const w = this.worms[i];
            if (!w.alive || w.isBoss || w.isHidden) continue;
            if (!longest || w.mass > longest.mass) longest = w;
          }
          if (longest) {
            const entryAng = Math.random() * Math.PI * 2;
            e.active = true;
            e.phase = "warning";
            e.timer = 2.6;
            e.targetWormId = longest.id;
            e.startX = longest.x - Math.cos(entryAng) * 1400;
            e.startY = longest.y - Math.sin(entryAng) * 1400;
            e.x = e.startX;
            e.y = e.startY;
            e.targetX = longest.x;
            e.targetY = longest.y;
            e.angle = entryAng;
            e.wingPhase = 0;
            e.grabbed = false;
            this.sound.playEagleScreech();
            if (longest.isPlayer) {
              this.callbacks.onToast("Eagle Swooping! Hide in a Bush or Burrow!", PALETTE.warningRed);
              this.vibrate([30, 25, 30]);
            } else {
              this.callbacks.onToast(`Eagle Hunting ${longest.name}!`, PALETTE.clay);
            }
          } else {
            this.eagleCooldown = 25;
          }
        }
        return;
      }
      e.wingPhase += dt * 7.5;
      e.timer -= dt;
      const target = this.worms.find((w) => w.id === e.targetWormId && w.alive) ?? null;
      if (e.phase === "warning") {
        if (target && !target.isHidden) {
          e.targetX = target.x;
          e.targetY = target.y;
          e.angle = Math.atan2(e.targetY - e.y, e.targetX - e.x);
        }
        const p = 1 - Math.max(0, e.timer / 2.6);
        e.x = e.startX + (e.targetX - e.startX) * p * 0.55;
        e.y = e.startY + (e.targetY - e.startY) * p * 0.55;
        if (e.timer <= 0) {
          e.phase = "swoop";
          e.timer = 1.1;
          e.startX = e.x;
          e.startY = e.y;
        }
      } else if (e.phase === "swoop") {
        if (target && !target.isHidden) {
          e.targetX = target.x;
          e.targetY = target.y;
        }
        const p = 1 - Math.max(0, e.timer / 1.1);
        e.x = e.startX + (e.targetX - e.startX) * p;
        e.y = e.startY + (e.targetY - e.startY) * p;
        e.angle = Math.atan2(e.targetY - e.startY, e.targetX - e.startX);
        if (e.timer <= 0) {
          if (target && !target.isHidden && !target.hasPowerUp("camouflage")) {
            if (target.consumeShield()) {
              if (target.isPlayer) {
                this.sound.playShieldBreak();
                this.callbacks.onToast("Thick Scales Repelled the Eagle!", PALETTE.forestGreen);
              }
            } else {
              this.killWorm(target, null, "Snatched by the hunting Eagle");
            }
          } else if (target && target.isPlayer && target.isHidden) {
            this.callbacks.onToast("Hidden Safely from the Eagle!", PALETTE.moss);
          }
          e.phase = "exit";
          e.timer = 1.6;
        }
      } else {
        e.x += Math.cos(e.angle) * 950 * dt;
        e.y += Math.sin(e.angle) * 950 * dt;
        if (e.timer <= 0) {
          e.active = false;
          this.eagleCooldown = 50 + Math.random() * 18;
        }
      }
    }
    applyPlayerInput() {
      const p = this.player;
      if (!p || !p.alive) return;
      let gamepadUsed = false;
      let gamepadBoost = false;
      if (navigator.getGamepads) {
        const pads = navigator.getGamepads();
        for (let i = 0; i < pads.length; i++) {
          const gp = pads[i];
          if (!gp) continue;
          const ax = gp.axes[0] ?? 0;
          const ay = gp.axes[1] ?? 0;
          if (Math.hypot(ax, ay) > 0.22) {
            p.targetAngle = Math.atan2(ay, ax);
            gamepadUsed = true;
          }
          if (gp.buttons[0]?.pressed || gp.buttons[7]?.pressed) {
            gamepadBoost = true;
          }
          const venomDown = Boolean(gp.buttons[1]?.pressed || gp.buttons[2]?.pressed);
          if (venomDown && !this.gamepadVenomWasDown) {
            this.triggerPlayerVenom();
          }
          this.gamepadVenomWasDown = venomDown;
          break;
        }
      }
      if (!gamepadUsed && this.joystick.active && this.joystickAngle !== null) {
        p.targetAngle = this.joystickAngle;
      } else if (!gamepadUsed) {
        let kx = 0;
        let ky = 0;
        if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) ky -= 1;
        if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) ky += 1;
        if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) kx -= 1;
        if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) kx += 1;
        if (kx !== 0 || ky !== 0) {
          p.targetAngle = Math.atan2(ky, kx);
        } else if (this.hasMouse) {
          const { width, height } = this.renderer.getSize();
          const dx = this.mouseX - width * 0.5;
          const dy = this.mouseY - height * 0.5;
          if (dx * dx + dy * dy > 36) {
            p.targetAngle = Math.atan2(dy, dx);
          }
        }
      }
      p.wantsBoost = this.mouseBoost || this.touchBoost || gamepadBoost || this.keys.has("Space") || this.keys.has("ShiftLeft") || this.keys.has("ShiftRight");
    }
    killWorm(victim, killer, reason) {
      victim.alive = false;
      victim.dyingTimer = 0.65;
      const biome = getBiomeById(this.save.data.selectedBiome);
      const burstAmt = this.effectiveQuality === "low" ? 8 : 16;
      this.particles.burst(victim.x, victim.y, biome.dustColor, burstAmt, 160, 5, "circle");
      this.particles.burst(victim.x, victim.y, victim.skin.baseColor, Math.floor(burstAmt * 0.5), 120, 4.5, "flake");
      const dropCount = victim.isBoss ? 36 : 22;
      const step = Math.max(1, Math.floor(victim.segments.length / dropCount));
      for (let i = 0; i < victim.segments.length; i += step) {
        const seg = victim.segments[i];
        const prey = victim.isBoss ? "golden_prey" : PREY_TYPES[i % PREY_TYPES.length];
        const st = PREY_STATS[prey];
        this.foodPool.spawn(
          seg.x + (Math.random() - 0.5) * 18,
          seg.y + (Math.random() - 0.5) * 18,
          victim.isBoss ? 6.5 : 2.6,
          st.radius,
          st.color,
          prey,
          victim.isBoss,
          true
        );
      }
      if (killer && killer.alive && killer.id !== victim.id) {
        killer.kills += 1;
        const baseBonus = victim.isBoss ? 400 : 60;
        const bonus = killer.hasPowerUp("double") ? baseBonus * 2 : baseBonus;
        killer.score += bonus;
        if (killer.isPlayer) {
          this.sound.playKill();
          this.save.data.totalKills += 1;
          this.save.updateMission("kills", 1, false);
          if (victim.isBoss) {
            this.save.data.bossKills += 1;
            this.save.data.coins += 150;
            this.callbacks.onToast(`Boss Anaconda Slain! +${bonus} pts & +150 Coins!`, PALETTE.accentAmber);
          } else {
            this.callbacks.onToast(`Eliminated ${victim.name}! (+${bonus})`, PALETTE.moss);
          }
          this.vibrate([24, 18, 34]);
          this.announceNewAchievements();
        }
      }
      if (victim.isPlayer) {
        this.deathShake = 1;
        this.savedReviveMass = victim.mass;
        this.savedReviveScore = victim.score;
        this.savedReviveKills = victim.kills;
        const prevBest = this.save.data.bestScore;
        const beatHighScoreMilestone = victim.score > prevBest && (prevBest > 0 || victim.score >= HIGH_SCORE_MILESTONE);
        if (beatHighScoreMilestone) {
          this.finishRun("New High Score Milestone!", false, true);
        } else {
          this.sound.playDeath();
          this.vibrate([45, 30, 65]);
          this.finishRun(reason, !this.revivedThisRun && this.mode !== "royale", false);
        }
      }
    }
    announceNewAchievements() {
      const unlocked = this.save.checkAchievements();
      if (unlocked.length > 0) {
        this.callbacks.onToast(`Achievement Unlocked: ${unlocked[0]}!`, PALETTE.accentAmber);
      }
    }
    triggerVictoryTest(opts) {
      if (!this.player) {
        this.startRun(this.mode);
      }
      const p = this.player;
      if (p) {
        const targetScore = opts?.score ?? Math.max(this.save.data.bestScore + 120, 480);
        p.score = targetScore;
        p.kills = Math.max(p.kills, 5);
        p.mass = Math.max(p.mass, 96);
        this.runMaxLength = Math.max(this.runMaxLength, p.lengthStat);
        this.runTime = Math.max(this.runTime, 128);
        if (opts?.isNewRecord === false && this.save.data.bestScore < targetScore) {
          this.save.data.bestScore = targetScore + 200;
        } else if (opts?.isNewRecord === true && this.save.data.bestScore >= targetScore) {
          this.save.data.bestScore = Math.max(0, targetScore - 80);
        }
      }
      this.finishRun(opts?.reason ?? "3-Minute Hunt Champion! Rank #1", false, true);
    }
    finishRun(reason, canRevive, victory = false) {
      this.screen = "gameover";
      this.mouseBoost = false;
      this.touchBoost = false;
      this.sound.setBoosting(false);
      const p = this.player;
      const score = p ? p.score : 0;
      const kills = p ? p.kills : 0;
      const finalLength = p ? p.lengthStat : WORM_START_MASS;
      const maxLen = Math.max(this.runMaxLength, finalLength);
      const { rank, total } = this.computeLeaderboardAndRank();
      const previousBestScore = this.save.data.bestScore;
      const highScore = Math.max(previousBestScore, score);
      const isNewRecord = score > previousBestScore && score > 0;
      const coinsEarned = Math.max(
        8,
        Math.floor(score / 40) + kills * 14 + (rank === 1 || victory ? 45 : 0)
      );
      const xpEarned = Math.max(
        18,
        Math.floor(score / 16) + kills * 28 + Math.floor(this.runTime * 0.5)
      );
      this.save.data.coins += coinsEarned;
      this.save.data.totalScore += score;
      this.save.data.bestScore = highScore;
      this.save.data.longestLength = Math.max(this.save.data.longestLength, maxLen);
      const { leveledUp, newLevel } = this.save.addXp(xpEarned);
      void this.save.persist();
      if (victory) {
        this.sound.playVictory();
        this.vibrate([22, 45, 22, 45, 42]);
        const cx = p ? p.x : this.camX;
        const cy = p ? p.y : this.camY;
        this.particles.burst(cx, cy, PALETTE.moss, 14, 150, 5.5, "leaf");
        this.particles.burst(cx, cy, PALETTE.accentAmber, 12, 130, 5, "leaf");
        this.particles.burst(cx, cy, PALETTE.sand, 10, 110, 4, "flake");
      }
      this.callbacks.onScreenChange("gameover");
      this.callbacks.onGameOver({
        score,
        highScore,
        previousBestScore,
        isNewRecord,
        maxLength: maxLen,
        finalLength,
        kills,
        timeSurvived: Math.floor(this.runTime),
        rank,
        totalPlayers: total,
        coinsEarned,
        xpEarned,
        leveledUp,
        newLevel,
        canRevive: victory ? false : canRevive,
        reason,
        mode: this.mode,
        victory
      });
    }
    updateCamera(dt) {
      if (this.player && this.player.alive) {
        const follow = 1 - Math.exp(-dt * 9);
        this.camX += (this.player.x - this.camX) * follow;
        this.camY += (this.player.y - this.camY) * follow;
        const { width, height } = this.renderer.getSize();
        const baseScale = Math.min(width, height) < 520 ? 0.78 : 1;
        const targetZoom = baseScale * Math.max(0.5, 1.04 - Math.pow(this.player.mass, 0.34) * 0.08);
        this.zoom += (targetZoom - this.zoom) * (1 - Math.exp(-dt * 3.5));
      } else {
        this.camX = Math.cos(this.elapsedTime * 0.14) * 480;
        this.camY = Math.sin(this.elapsedTime * 0.11) * 380;
        this.zoom += (0.82 - this.zoom) * Math.min(1, dt * 2);
      }
    }
    computeLeaderboardAndRank() {
      const list = [];
      for (let i = 0; i < this.worms.length; i++) {
        const w = this.worms[i];
        if (!w.alive && !w.isPlayer) continue;
        list.push({
          id: w.id,
          name: w.name,
          score: w.score,
          length: w.lengthStat,
          isPlayer: w.isPlayer,
          team: w.team,
          isBoss: w.isBoss
        });
      }
      list.sort((a, b) => b.score - a.score);
      const pIdx = list.findIndex((e) => e.isPlayer);
      return {
        entries: list.slice(0, 10),
        rank: pIdx >= 0 ? pIdx + 1 : list.length + 1,
        total: Math.max(1, list.length),
        leaderId: list[0]?.id ?? -1
      };
    }
    pushHudUpdate() {
      const p = this.player;
      const { entries, rank, total, leaderId } = this.computeLeaderboardAndRank();
      this.cachedLeaderId = leaderId;
      const boss = this.worms.find((w) => w.alive && w.isBoss) ?? null;
      let teamScores = null;
      if (this.mode === "team") {
        let emerald = 0;
        let crimson = 0;
        for (let i = 0; i < this.worms.length; i++) {
          const w = this.worms[i];
          if (!w.alive) continue;
          if (w.team === 1) emerald += w.score;
          else if (w.team === 2) crimson += w.score;
        }
        teamScores = { emerald, crimson };
      }
      this.callbacks.onHudUpdate({
        score: p ? p.score : 0,
        length: p ? p.lengthStat : 0,
        kills: p ? p.kills : 0,
        hunger: p ? p.hunger : 100,
        venomCooldown: p ? p.venomCooldown : 0,
        venomMaxCooldown: VENOM_COOLDOWN,
        isHidden: Boolean(p && p.isHidden),
        timeRemaining: this.mode === "timed" ? Math.max(0, TIMED_MODE_SECONDS - this.runTime) : null,
        safeZonePct: this.mode === "royale" ? Math.round(this.safeZoneRadius / ARENA_RADIUS * 100) : null,
        teamScores,
        bossActive: Boolean(boss),
        bossHpPct: boss ? Math.min(100, Math.round(boss.mass / 210 * 100)) : 0,
        eagleWarning: this.eagle.active && this.eagle.phase !== "exit" && this.eagle.targetWormId === p?.id,
        leaderboard: entries,
        powerUps: p ? p.powerUps.map((u) => ({ ...u })) : [],
        rank,
        total
      });
    }
    renderFrame(dt) {
      const s = this.save.data.settings;
      this.renderer.render(
        {
          camX: this.camX,
          camY: this.camY,
          zoom: this.zoom,
          time: this.elapsedTime,
          mode: this.mode,
          biomeId: this.save.data.selectedBiome,
          quality: this.effectiveQuality,
          dayNightCycle: s.dayNightCycle,
          weather: s.weather,
          colorblind: s.colorblind,
          safeZoneRadius: this.safeZoneRadius,
          deathShake: this.deathShake,
          worms: this.worms,
          player: this.player,
          leaderId: this.cachedLeaderId,
          foodPool: this.foodPool,
          powerUps: this.powerUps,
          venomProjectiles: this.venomProjectiles,
          hidingSpots: this.hidingSpots,
          decor: this.decor,
          eagle: this.eagle,
          particles: this.particles,
          emojis: this.emojis,
          showMiniMap: this.screen === "playing" || this.screen === "paused",
          hasModePill: this.mode !== "classic",
          safeInsets: this.safeInsets,
          touchActive: this.isTouchControlsVisible(),
          handedness: s.handedness,
          joystick: this.joystick
        },
        dt
      );
    }
  };

  // src/storage.ts
  var SAVE_KEY = "hisss_save_v1";
  function readLocalSave() {
    try {
      const raw = window.localStorage.getItem(SAVE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  function writeLocalSave(data) {
    try {
      window.localStorage.setItem(SAVE_KEY, JSON.stringify(data));
    } catch {
    }
  }
  var SaveManager = class {
    data = createDefaultSave();
    unsubscribeAutoSave = null;
    async init() {
      const def = createDefaultSave();
      const raw = readLocalSave();
      if (raw && typeof raw === "object") {
        const validSkinIds = new Set(SKINS.map((s) => s.id));
        const validBiomes = new Set(BIOMES.map((b) => b.id));
        const rawUnlocked = Array.isArray(raw.unlockedSkins) ? raw.unlockedSkins.filter((id) => validSkinIds.has(id)) : [];
        const unlockedSkins = Array.from(/* @__PURE__ */ new Set([...def.unlockedSkins, ...rawUnlocked]));
        const selectedSkinId = typeof raw.selectedSkinId === "string" && validSkinIds.has(raw.selectedSkinId) ? raw.selectedSkinId : def.selectedSkinId;
        const selectedBiome = typeof raw.selectedBiome === "string" && validBiomes.has(raw.selectedBiome) ? raw.selectedBiome : def.selectedBiome;
        const rawSettings = raw.settings && typeof raw.settings === "object" ? raw.settings : {};
        this.data = {
          ...def,
          ...raw,
          schemaVersion: 2,
          nickname: typeof raw.nickname === "string" && raw.nickname.trim() ? raw.nickname.slice(0, 16) : def.nickname,
          bestScore: Number.isFinite(raw.bestScore) ? Math.max(0, raw.bestScore) : def.bestScore,
          longestLength: Number.isFinite(raw.longestLength) ? Math.max(28, raw.longestLength) : def.longestLength,
          totalScore: Number.isFinite(raw.totalScore) ? Math.max(0, raw.totalScore) : def.totalScore,
          totalKills: Number.isFinite(raw.totalKills) ? Math.max(0, raw.totalKills) : def.totalKills,
          totalFood: Number.isFinite(raw.totalFood) ? Math.max(0, raw.totalFood) : def.totalFood,
          bossKills: Number.isFinite(raw.bossKills) ? Math.max(0, raw.bossKills) : 0,
          shedCount: Number.isFinite(raw.shedCount) ? Math.max(0, raw.shedCount) : 0,
          venomHits: Number.isFinite(raw.venomHits) ? Math.max(0, raw.venomHits) : 0,
          eagleDodges: Number.isFinite(raw.eagleDodges) ? Math.max(0, raw.eagleDodges) : 0,
          royaleWins: Number.isFinite(raw.royaleWins) ? Math.max(0, raw.royaleWins) : 0,
          coins: Number.isFinite(raw.coins) ? Math.max(0, raw.coins) : def.coins,
          xp: Number.isFinite(raw.xp) ? Math.max(0, raw.xp) : def.xp,
          level: Number.isFinite(raw.level) ? Math.max(1, raw.level) : def.level,
          seasonXp: Number.isFinite(raw.seasonXp) ? Math.max(0, raw.seasonXp) : 0,
          claimedSeasonTiers: Array.isArray(raw.claimedSeasonTiers) ? raw.claimedSeasonTiers : [],
          selectedSkinId,
          selectedBiome,
          unlockedSkins,
          skinUsage: raw.skinUsage && typeof raw.skinUsage === "object" ? { ...raw.skinUsage } : {},
          achievements: Array.isArray(raw.achievements) ? raw.achievements : [],
          dailyStreak: Number.isFinite(raw.dailyStreak) ? Math.max(0, raw.dailyStreak) : 0,
          lastDailyClaimDate: typeof raw.lastDailyClaimDate === "string" ? raw.lastDailyClaimDate : "",
          lastSpinDate: typeof raw.lastSpinDate === "string" ? raw.lastSpinDate : "",
          spinsUsedToday: Number.isFinite(raw.spinsUsedToday) ? Math.max(0, raw.spinsUsedToday) : 0,
          emojis: Array.isArray(raw.emojis) && raw.emojis.length === 4 ? raw.emojis : [...def.emojis],
          settings: {
            ...def.settings,
            ...rawSettings,
            quality: rawSettings.quality === "auto" || rawSettings.quality === "low" || rawSettings.quality === "medium" || rawSettings.quality === "high" ? rawSettings.quality : def.settings.quality,
            batterySaver: Boolean(rawSettings.batterySaver)
          },
          missions: MISSIONS.map((m) => {
            const existing = Array.isArray(raw.missions) ? raw.missions.find((x) => x && x.id === m.id) : void 0;
            return {
              id: m.id,
              progress: Number.isFinite(existing?.progress) ? Math.max(0, existing.progress) : 0,
              claimed: Boolean(existing?.claimed)
            };
          })
        };
      }
      this.checkAutoUnlocks();
      writeLocalSave(this.data);
      const flushSave = () => writeLocalSave(this.data);
      const onVisibility = () => {
        if (document.hidden) flushSave();
      };
      const intervalId = window.setInterval(flushSave, 15e3);
      window.addEventListener("beforeunload", flushSave);
      window.addEventListener("pagehide", flushSave);
      document.addEventListener("visibilitychange", onVisibility);
      this.unsubscribeAutoSave = () => {
        window.clearInterval(intervalId);
        window.removeEventListener("beforeunload", flushSave);
        window.removeEventListener("pagehide", flushSave);
        document.removeEventListener("visibilitychange", onVisibility);
      };
      return this.data;
    }
    async persist() {
      this.checkAutoUnlocks();
      writeLocalSave(this.data);
    }
    dispose() {
      this.unsubscribeAutoSave?.();
      this.unsubscribeAutoSave = null;
    }
    todayKey() {
      const d = /* @__PURE__ */ new Date();
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    }
    canClaimDaily() {
      return this.data.lastDailyClaimDate !== this.todayKey();
    }
    claimDaily() {
      if (!this.canClaimDaily()) return null;
      const dayIndex = this.data.dailyStreak % DAILY_REWARDS.length;
      const coins = DAILY_REWARDS[dayIndex];
      this.data.coins += coins;
      this.data.dailyStreak = (this.data.dailyStreak + 1) % DAILY_REWARDS.length;
      this.data.lastDailyClaimDate = this.todayKey();
      void this.persist();
      return { coins, dayIndex };
    }
    spinsRemainingToday() {
      if (this.data.lastSpinDate !== this.todayKey()) {
        return 2;
      }
      return Math.max(0, 2 - this.data.spinsUsedToday);
    }
    spinWheel() {
      const today = this.todayKey();
      if (this.data.lastSpinDate !== today) {
        this.data.lastSpinDate = today;
        this.data.spinsUsedToday = 0;
      }
      if (this.data.spinsUsedToday >= 2) return null;
      this.data.spinsUsedToday += 1;
      const sliceIndex = Math.floor(Math.random() * SPIN_WHEEL_SLICES.length);
      const slice = SPIN_WHEEL_SLICES[sliceIndex];
      if (slice.type === "coins") {
        this.data.coins += slice.amount;
      } else {
        this.addXp(slice.amount);
      }
      void this.persist();
      return { sliceIndex, ...slice };
    }
    addXp(amount) {
      let leveledUp = false;
      const gain = Math.max(0, Math.floor(amount));
      this.data.xp += gain;
      this.data.seasonXp += gain;
      while (this.data.xp >= xpForLevel(this.data.level)) {
        this.data.xp -= xpForLevel(this.data.level);
        this.data.level += 1;
        this.data.coins += 50;
        leveledUp = true;
      }
      this.checkAutoUnlocks();
      return { leveledUp, newLevel: this.data.level };
    }
    claimSeasonTier(tierNum) {
      const def = SEASON_PASS_TIERS.find((t) => t.tier === tierNum);
      if (!def) return null;
      if (this.data.claimedSeasonTiers.includes(tierNum)) return null;
      if (this.data.seasonXp < def.xpRequired) return null;
      this.data.claimedSeasonTiers.push(tierNum);
      if (def.rewardType === "coins") {
        this.data.coins += Number(def.rewardValue);
      } else if (def.rewardType === "skin") {
        const sid = String(def.rewardValue);
        if (!this.data.unlockedSkins.includes(sid)) {
          this.data.unlockedSkins.push(sid);
        }
      }
      void this.persist();
      return { label: def.label };
    }
    getCompletedMissionCount() {
      return this.data.missions.filter((m) => m.claimed).length;
    }
    checkAutoUnlocks() {
      const completedMissions = this.getCompletedMissionCount();
      for (const skin of SKINS) {
        if (this.data.unlockedSkins.includes(skin.id)) continue;
        if (skin.unlockType === "free") {
          this.data.unlockedSkins.push(skin.id);
        } else if (skin.unlockType === "level" && this.data.level >= skin.unlockValue) {
          this.data.unlockedSkins.push(skin.id);
        } else if (skin.unlockType === "mission" && completedMissions >= skin.unlockValue) {
          this.data.unlockedSkins.push(skin.id);
        }
      }
      this.checkAchievements();
    }
    checkAchievements() {
      const newlyUnlocked = [];
      const unlock = (id, cond) => {
        if (!cond || this.data.achievements.includes(id)) return;
        const def = ACHIEVEMENTS.find((a) => a.id === id);
        if (!def) return;
        this.data.achievements.push(id);
        this.data.coins += def.rewardCoins;
        newlyUnlocked.push(def.title);
      };
      unlock("first_kill", this.data.totalKills >= 1);
      unlock("apex_10", this.data.totalKills >= 10);
      unlock("giant_150", this.data.longestLength >= 150);
      unlock("shed_master", this.data.shedCount >= 3);
      unlock("venom_sniper", this.data.venomHits >= 5);
      unlock("boss_slayer", this.data.bossKills >= 1);
      unlock("eagle_dodger", this.data.eagleDodges >= 1);
      unlock("collector_6", this.data.unlockedSkins.length >= 6);
      return newlyUnlocked;
    }
    recordSkinUsage(skinId) {
      this.data.skinUsage[skinId] = (this.data.skinUsage[skinId] ?? 0) + 1;
    }
    getFavoriteSkinId() {
      let bestId = this.data.selectedSkinId;
      let bestCount = -1;
      for (const [id, count] of Object.entries(this.data.skinUsage)) {
        if (count > bestCount) {
          bestCount = count;
          bestId = id;
        }
      }
      return bestId;
    }
    buySkin(skinId) {
      const skin = SKINS.find((s) => s.id === skinId);
      if (!skin || this.data.unlockedSkins.includes(skinId)) return false;
      if (skin.unlockType !== "coins" || this.data.coins < skin.unlockValue) return false;
      this.data.coins -= skin.unlockValue;
      this.data.unlockedSkins.push(skinId);
      this.data.selectedSkinId = skinId;
      void this.persist();
      return true;
    }
    updateMission(type, deltaOrMax, isMax = false) {
      for (const def of MISSIONS) {
        if (def.type !== type) continue;
        const prog = this.data.missions.find((m) => m.id === def.id);
        if (!prog || prog.claimed) continue;
        if (isMax) {
          prog.progress = Math.max(prog.progress, Math.floor(deltaOrMax));
        } else {
          prog.progress = Math.min(def.target, prog.progress + deltaOrMax);
        }
      }
    }
    claimMission(missionId) {
      const def = MISSIONS.find((m) => m.id === missionId);
      const prog = this.data.missions.find((m) => m.id === missionId);
      if (!def || !prog || prog.claimed || prog.progress < def.target) return null;
      prog.claimed = true;
      this.data.coins += def.rewardCoins;
      this.addXp(def.rewardXp);
      void this.persist();
      return { coins: def.rewardCoins, xp: def.rewardXp };
    }
    hasUnclaimedRewards() {
      if (this.canClaimDaily()) return true;
      if (this.spinsRemainingToday() > 0) return true;
      if (SEASON_PASS_TIERS.some(
        (t) => this.data.seasonXp >= t.xpRequired && !this.data.claimedSeasonTiers.includes(t.tier)
      )) {
        return true;
      }
      return MISSIONS.some((def) => {
        const p = this.data.missions.find((m) => m.id === def.id);
        return p && !p.claimed && p.progress >= def.target;
      });
    }
  };

  // src/icons.ts
  var PATHS = {
    play: '<polygon points="6,4 20,12 6,20" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    pause: '<rect x="5" y="4" width="5" height="16" rx="1.5" fill="currentColor"/><rect x="14" y="4" width="5" height="16" rx="1.5" fill="currentColor"/>',
    soundOn: '<path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    soundOff: '<path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor"/><path d="M16 9l5 6M21 9l-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    snake: '<path d="M4 17c0-3 3-4 6-4s5-1.5 5-4.5S12.5 4 9.5 4C7 4 6 5.5 6 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M4 17c0 2 2 3 5 3h9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="8.5" cy="6.2" r="1.1" fill="currentColor"/>',
    coin: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="12" cy="12" r="4.8" fill="none" stroke="currentColor" stroke-width="1.6"/>',
    trophy: '<path d="M7 4h10v5a5 5 0 0 1-10 0V4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3M12 14v5M8 19h8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    trophyLaurel: '<path d="M8.5 5h7v4.5a3.5 3.5 0 0 1-7 0V5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M8.5 6.8H6.3v1.5a2.1 2.1 0 0 0 2.2 2M15.5 6.8h2.2v1.5a2.1 2.1 0 0 1-2.2 2M12 13v4.2M9.2 17.6h5.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M6.8 19.5c-2.6-2-4.2-5.1-4.2-8.7 0-2 .6-3.9 1.7-5.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M17.2 19.5c2.6-2 4.2-5.1 4.2-8.7 0-2-.6-3.9-1.7-5.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M3.1 13.8l-1.5-.8M2.8 10.6l-1.6-.4M3.6 7.8l-1.3-.9M4.7 16.5l-1.4.3M20.9 13.8l1.5-.8M21.2 10.6l1.6-.4M20.4 7.8l1.3-.9M19.3 16.5l1.4.3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
    crown: '<path d="M3 17l2-9 4.5 4L12 6l2.5 6L19 8l2 9H3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    shield: '<path d="M12 3l7 3v5c0 4.8-3 8.2-7 10-4-1.8-7-5.2-7-10V6l7-3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    magnet: '<path d="M6 4v7a6 6 0 0 0 12 0V4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M4 7h4M16 7h4" stroke="currentColor" stroke-width="2"/>',
    speed: '<path d="M13 3L5 14h6l-1 7 9-11h-6l0-7z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    double: '<path d="M4 16l4-8 4 8M5.5 13.5h5M14 9l6 6M20 9l-6 6" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',
    ghost: '<path d="M6 20V11a6 6 0 0 1 12 0v9l-2.5-2-2 2-1.5-2-1.5 2-2-2L6 20z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="10" cy="11" r="1.2" fill="currentColor"/><circle cx="14" cy="11" r="1.2" fill="currentColor"/>',
    camo: '<path d="M5 19C6 11 11 6 19 5c-1 8-6 13-14 14z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M5 19l9-9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    venom: '<path d="M12 3c-3 5-6 8.2-6 11.5a6 6 0 0 0 12 0C18 11.2 15 8 12 3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M9.5 14.5a2.5 2.5 0 0 0 2.5 2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    boost: '<path d="M5 15l7-9 7 9M7 19l5-6 5 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    skull: '<path d="M12 4a7 7 0 0 0-7 7c0 2.7 1.5 4.8 3 5.8V19h8v-2.2c1.5-1 3-3.1 3-5.8a7 7 0 0 0-7-7z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="9.5" cy="11.5" r="1.3" fill="currentColor"/><circle cx="14.5" cy="11.5" r="1.3" fill="currentColor"/>',
    gift: '<rect x="4" y="10" width="16" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M3 7h18v3H3zM12 7v13M12 7c0-2-1.5-3.5-3-3.5S6.5 5 8 7M12 7c0-2 1.5-3.5 3-3.5S17.5 5 16 7" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
    wheel: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.5"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/>',
    profile: '<circle cx="12" cy="8" r="3.8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 20a7 7 0 0 1 14 0" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    settings: '<circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    lock: '<rect x="6" y="11" width="12" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3" fill="none" stroke="currentColor" stroke-width="2"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
    close: '<path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
    restart: '<path d="M5 12a7 7 0 1 1 2 5" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/><path d="M5 17v-5h5" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',
    home: '<path d="M4 11.5L12 4l8 7.5M6.5 10v9.5h11V10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    leaf: '<path d="M5 19C6 11 11 6 19 5c-1 8-6 13-14 14z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M5 19l9-9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    eagle: '<path d="M2 10c4-4 8-3 10 1 2-4 6-5 10-1-3 2-5 3-7 3l-3 5-3-5c-2 0-4-1-7-3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    hunger: '<path d="M12 4c-4.5 0-7.5 3.5-7.5 8 0 3.5 2.5 7 7.5 7s7.5-3.5 7.5-7c0-4.5-3-8-7.5-8z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9 12h6M12 9v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    clock: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3.5 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    target: '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3.5" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="1" fill="currentColor"/>',
    star: '<polygon points="12,3 14.8,8.8 21,9.6 16.5,14 17.6,20.2 12,17.2 6.4,20.2 7.5,14 3,9.6 9.2,8.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    heart: '<path d="M12 19.5S4.5 14.5 4.5 9.2A4.2 4.2 0 0 1 12 6.8a4.2 4.2 0 0 1 7.5 2.4c0 5.3-7.5 10.3-7.5 10.3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    flag: '<path d="M6 20V4h11l-2.5 4L17 12H6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    fullscreen: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    fullscreenExit: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    vibrate: '<rect x="8" y="4" width="8" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4.5 8.5v7M19.5 8.5v7M2 10.5v3M22 10.5v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    vibrateOff: '<rect x="8" y="4" width="8" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4 4l16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    battery: '<rect x="3" y="7" width="16" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M21 10v4M7 10v4M11 10v4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    chevronDown: '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
    chevronUp: '<path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>'
  };
  function svgIcon(name, size = 18, extraClass = "") {
    return `<svg class="ico ${extraClass}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name]}</svg>`;
  }

  // src/ui.ts
  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, "0")}`;
  }
  var UIManager = class {
    root;
    save;
    sound;
    ads;
    game;
    selectedMode = "classic";
    rewardsTab = "daily";
    profileTab = "stats";
    wheelAngle = 0;
    wheelSpinning = false;
    wheelResultText = "";
    lbCollapsed = typeof window !== "undefined" ? window.innerHeight < 500 : false;
    reviveInterval = null;
    toastTimeout = null;
    lastSummary = null;
    victoryConfettiRaf = null;
    victoryConfettiResize = null;
    // Persistent DOM refs
    menuEl;
    hudEl;
    pauseEl;
    gameOverEl;
    modalHostEl;
    toastEl;
    // HUD live nodes
    hudScoreEl;
    hudLenEl;
    hudKillsEl;
    hudHungerFillEl;
    hudModePillEl;
    hudPowerUpsEl;
    hudLbPanelEl;
    hudLbListEl;
    hudLbChevronEl;
    hudRankEl;
    hudActionCluster;
    hudBoostBtn;
    hudVenomBtn;
    hudVenomLabel;
    hudEmojiBar;
    constructor(root, save, sound, ads) {
      this.root = root;
      this.save = save;
      this.sound = sound;
      this.ads = ads;
      this.buildBaseDOM();
    }
    attachGame(game) {
      this.game = game;
      this.refreshMenu();
      this.refreshReactionBar();
      this.syncTouchVisibility();
      this.syncMuteIcons();
      this.syncVibrateIcons();
    }
    buildBaseDOM() {
      this.root.innerHTML = `
      <div id="menu-overlay" class="interactive"></div>
      <div id="hud-overlay" class="hidden">
        <div class="hud-top-left">
          <div class="stat-plate">
            <div class="stat-row">
              <div class="stat-item"><span class="stat-label">Score</span><span id="hud-score" class="stat-val score">0</span></div>
              <div class="stat-item"><span class="stat-label">Len</span><span id="hud-len" class="stat-val len">28</span></div>
              <div class="stat-item"><span class="stat-label">Kills</span><span id="hud-kills" class="stat-val kills">0</span></div>
            </div>
            <div class="hunger-wrap">
              <span class="hunger-label">Feed</span>
              <div class="hunger-track"><div id="hud-hunger-fill" class="hunger-fill" style="width:100%"></div></div>
            </div>
          </div>
          <div id="hud-mode-pill" class="mode-pill hidden"></div>
        </div>

        <div id="hud-powerups" class="hud-top-center"></div>
        <div id="toast-banner"></div>

        <div class="hud-top-right">
          <div class="hud-controls-row interactive">
            <button id="hud-mute-btn" class="btn btn-bark btn-icon" aria-label="Toggle Sound" title="Toggle Sound">${svgIcon("soundOn", 20)}</button>
            <button id="hud-vibrate-btn" class="btn btn-bark btn-icon hud-vibrate-btn" aria-label="Toggle Vibration" title="Toggle Vibration">${svgIcon("vibrate", 20)}</button>
            <button id="hud-pause-btn" class="btn btn-bark btn-icon" aria-label="Pause" title="Pause">${svgIcon("pause", 20)}</button>
          </div>
          <div id="hud-lb-panel" class="leaderboard-panel interactive ${this.lbCollapsed ? "collapsed" : ""}">
            <button id="hud-lb-toggle" class="lb-title" type="button" aria-label="Toggle Top 5 Leaderboard">
              <span>Top 5</span>
              <span class="lb-meta-right">
                <span id="hud-rank">#1</span>
                <span id="hud-lb-chevron">${svgIcon(this.lbCollapsed ? "chevronDown" : "chevronUp", 16)}</span>
              </span>
            </button>
            <ul id="hud-lb-list" class="lb-list ${this.lbCollapsed ? "hidden" : ""}"></ul>
          </div>
        </div>

        <div id="hud-emoji-bar" class="emoji-bar interactive"></div>

        <div id="hud-action-cluster" class="action-cluster interactive">
          <button id="touch-venom-btn" class="action-round-btn venom" aria-label="Venom Spit" title="Venom Spit (E / Right-Click)">
            ${svgIcon("venom", 20)}
            <span id="hud-venom-label">VENOM</span>
          </button>
          <button id="touch-boost-btn" class="action-round-btn boost hidden" aria-label="Boost" title="Boost (Space / Click)">
            ${svgIcon("boost", 24)}
            <span>BOOST</span>
          </button>
        </div>
      </div>
      <div id="pause-overlay" class="modal-backdrop interactive hidden"></div>
      <div id="gameover-overlay" class="modal-backdrop interactive hidden"></div>
      <div id="modal-host" class="modal-backdrop interactive hidden"></div>
    `;
      this.menuEl = this.root.querySelector("#menu-overlay");
      this.hudEl = this.root.querySelector("#hud-overlay");
      this.pauseEl = this.root.querySelector("#pause-overlay");
      this.gameOverEl = this.root.querySelector("#gameover-overlay");
      this.modalHostEl = this.root.querySelector("#modal-host");
      this.toastEl = this.root.querySelector("#toast-banner");
      this.hudScoreEl = this.root.querySelector("#hud-score");
      this.hudLenEl = this.root.querySelector("#hud-len");
      this.hudKillsEl = this.root.querySelector("#hud-kills");
      this.hudHungerFillEl = this.root.querySelector("#hud-hunger-fill");
      this.hudModePillEl = this.root.querySelector("#hud-mode-pill");
      this.hudPowerUpsEl = this.root.querySelector("#hud-powerups");
      this.hudLbPanelEl = this.root.querySelector("#hud-lb-panel");
      this.hudLbListEl = this.root.querySelector("#hud-lb-list");
      this.hudLbChevronEl = this.root.querySelector("#hud-lb-chevron");
      this.hudRankEl = this.root.querySelector("#hud-rank");
      this.hudActionCluster = this.root.querySelector("#hud-action-cluster");
      this.hudBoostBtn = this.root.querySelector("#touch-boost-btn");
      this.hudVenomBtn = this.root.querySelector("#touch-venom-btn");
      this.hudVenomLabel = this.root.querySelector("#hud-venom-label");
      this.hudEmojiBar = this.root.querySelector("#hud-emoji-bar");
      this.root.querySelector("#hud-pause-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.game.pause();
      });
      this.root.querySelector("#hud-mute-btn").addEventListener("click", () => {
        const muted = this.sound.toggleMute();
        this.save.data.settings.muted = muted;
        void this.save.persist();
        this.syncMuteIcons();
      });
      this.root.querySelector("#hud-vibrate-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.save.data.settings.haptics = !this.save.data.settings.haptics;
        if (this.save.data.settings.haptics) this.game.vibrate(14);
        void this.save.persist();
        this.syncVibrateIcons();
      });
      this.root.querySelector("#hud-lb-toggle").addEventListener("click", () => {
        this.sound.playClick();
        this.lbCollapsed = !this.lbCollapsed;
        this.hudLbPanelEl.classList.toggle("collapsed", this.lbCollapsed);
        this.hudLbListEl.classList.toggle("hidden", this.lbCollapsed);
        this.hudLbChevronEl.innerHTML = svgIcon(this.lbCollapsed ? "chevronDown" : "chevronUp", 16);
      });
      const fireVenom = (e) => {
        e.preventDefault();
        this.sound.unlockAndStartBgm();
        this.game.triggerPlayerVenom();
      };
      this.hudVenomBtn.addEventListener("touchstart", fireVenom, { passive: false });
      this.hudVenomBtn.addEventListener("mousedown", fireVenom);
      const startBoost = (e) => {
        e.preventDefault();
        this.sound.unlockAndStartBgm();
        this.hudBoostBtn.classList.add("active");
        this.game.setTouchBoost(true);
      };
      const endBoost = (e) => {
        e.preventDefault();
        this.hudBoostBtn.classList.remove("active");
        this.game.setTouchBoost(false);
      };
      this.hudBoostBtn.addEventListener("touchstart", startBoost, { passive: false });
      this.hudBoostBtn.addEventListener("touchend", endBoost, { passive: false });
      this.hudBoostBtn.addEventListener("touchcancel", endBoost, { passive: false });
      this.hudBoostBtn.addEventListener("mousedown", startBoost);
      window.addEventListener("mouseup", () => {
        this.hudBoostBtn.classList.remove("active");
        this.game?.setTouchBoost(false);
      });
    }
    syncMuteIcons() {
      const html = svgIcon(this.sound.isMuted() ? "soundOff" : "soundOn", 20);
      const hudBtn = this.root.querySelector("#hud-mute-btn");
      if (hudBtn) hudBtn.innerHTML = html;
      const menuBtn = this.menuEl.querySelector("#menu-mute-btn");
      if (menuBtn) menuBtn.innerHTML = html;
    }
    syncVibrateIcons() {
      const on = this.save.data.settings.haptics;
      const html = svgIcon(on ? "vibrate" : "vibrateOff", 20);
      const hudBtn = this.root.querySelector("#hud-vibrate-btn");
      if (hudBtn) hudBtn.innerHTML = html;
    }
    syncTouchVisibility() {
      if (!this.game) return;
      const show = this.game.isTouchControlsVisible();
      this.hudBoostBtn.classList.toggle("hidden", !show);
      this.hudActionCluster.classList.toggle("left-handed", this.save.data.settings.handedness === "left");
    }
    onScreenChange(screen) {
      this.closeModal();
      if (screen !== "gameover") {
        this.stopVictoryConfetti();
      }
      this.menuEl.classList.toggle("hidden", screen !== "title");
      this.hudEl.classList.toggle("hidden", screen !== "playing" && screen !== "paused");
      this.pauseEl.classList.toggle("hidden", screen !== "paused");
      this.gameOverEl.classList.toggle("hidden", screen !== "gameover");
      if (screen === "title") {
        this.refreshMenu();
      } else if (screen === "playing") {
        this.refreshReactionBar();
        this.syncTouchVisibility();
        this.syncMuteIcons();
        this.syncVibrateIcons();
      } else if (screen === "paused") {
        this.renderPauseMenu();
      }
    }
    showToast(text, borderColor = PALETTE.forestGreen) {
      this.toastEl.textContent = text;
      this.toastEl.style.borderColor = borderColor;
      this.toastEl.classList.add("show");
      if (this.toastTimeout) window.clearTimeout(this.toastTimeout);
      this.toastTimeout = window.setTimeout(() => {
        this.toastEl.classList.remove("show");
      }, 2200);
    }
    updateHud(data) {
      this.hudScoreEl.textContent = String(data.score);
      this.hudLenEl.textContent = String(data.length);
      this.hudKillsEl.textContent = String(data.kills);
      this.hudRankEl.textContent = `#${data.rank}`;
      const hungerPct = Math.max(0, Math.min(100, Math.round(data.hunger)));
      this.hudHungerFillEl.style.width = `${hungerPct}%`;
      this.hudHungerFillEl.classList.toggle("low", hungerPct < 25);
      if (data.venomCooldown > 0.05) {
        this.hudVenomBtn.classList.add("cooldown");
        this.hudVenomLabel.textContent = `${data.venomCooldown.toFixed(1)}s`;
      } else {
        this.hudVenomBtn.classList.remove("cooldown");
        this.hudVenomLabel.textContent = "VENOM";
      }
      if (data.timeRemaining !== null) {
        this.hudModePillEl.classList.remove("hidden");
        this.hudModePillEl.innerHTML = `${svgIcon("clock", 14)} ${formatTime(data.timeRemaining)}`;
      } else if (data.safeZonePct !== null) {
        this.hudModePillEl.classList.remove("hidden");
        this.hudModePillEl.innerHTML = `${svgIcon("target", 14)} Zone ${data.safeZonePct}%`;
      } else if (data.teamScores) {
        this.hudModePillEl.classList.remove("hidden");
        this.hudModePillEl.innerHTML = `${svgIcon("flag", 14)} Emerald ${data.teamScores.emerald} : ${data.teamScores.crimson} Crimson`;
      } else {
        this.hudModePillEl.classList.add("hidden");
      }
      const chips = [];
      if (data.eagleWarning) {
        chips.push(`<div class="powerup-chip danger">${svgIcon("eagle", 15)} EAGLE! HIDE!</div>`);
      }
      if (data.bossActive) {
        chips.push(`<div class="powerup-chip danger">${svgIcon("snake", 15)} BOSS ANACONDA</div>`);
      }
      if (data.isHidden) {
        chips.push(`<div class="powerup-chip safe">${svgIcon("leaf", 14)} HIDDEN</div>`);
      }
      for (const p of data.powerUps) {
        const info = POWERUP_INFO[p.type];
        chips.push(
          `<div class="powerup-chip" style="border-color:${info.color}">${svgIcon(info.icon, 14)} <span>${info.name}</span> <span>${p.remaining.toFixed(1)}s</span></div>`
        );
      }
      this.hudPowerUpsEl.innerHTML = chips.join("");
      if (!this.lbCollapsed) {
        this.hudLbListEl.innerHTML = data.leaderboard.slice(0, 5).map(
          (entry, idx) => `
          <li class="lb-row ${entry.isPlayer ? "me" : ""}">
            <span class="lb-name">${idx + 1}. ${this.escapeHtml(entry.name)}</span>
            <span class="lb-score">${entry.score}</span>
          </li>`
        ).join("");
      }
    }
    refreshReactionBar() {
      this.hudEmojiBar.innerHTML = REACTION_ICONS.map(
        (r, idx) => `<button class="emoji-btn" data-slot="${idx}" title="${r.label} (${idx + 1})">${svgIcon(r.id, 18)}</button>`
      ).join("");
      this.hudEmojiBar.querySelectorAll(".emoji-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const slot = Number(btn.dataset.slot);
          this.game.triggerEmoji(slot);
        });
      });
    }
    refreshMenu() {
      const d = this.save.data;
      const hasBadge = this.save.hasUnclaimedRewards();
      this.menuEl.innerHTML = `
      <div class="panel menu-card">
        <div class="menu-top-bar">
          <div class="profile-pill">
            <span class="lvl-tag">LVL ${d.level}</span>
            <span>|</span>
            <span class="coin-tag">${svgIcon("coin", 15)} ${d.coins}</span>
            <span>|</span>
            <span>Best ${d.bestScore}</span>
          </div>
          <button id="menu-mute-btn" class="btn btn-bark btn-icon" aria-label="Toggle Sound" title="Toggle Sound">${svgIcon(this.sound.isMuted() ? "soundOff" : "soundOn", 20)}</button>
        </div>

        <div class="title-block">
          <h1 class="game-title">HISSS</h1>
          <p class="game-subtitle">Slither. Strike. Survive.</p>
        </div>

        <div class="nick-row">
          <input id="nick-input" class="nick-input" type="text" maxlength="16" placeholder="Serpent Name" value="${this.escapeAttr(d.nickname)}" />
        </div>

        <div class="section-label">Game Mode</div>
        <div class="mode-grid">
          <button class="mode-btn ${this.selectedMode === "classic" ? "active" : ""}" data-mode="classic">
            <span class="mode-name">CLASSIC</span>
            <span class="mode-sub">Endless Wilds</span>
          </button>
          <button class="mode-btn ${this.selectedMode === "timed" ? "active" : ""}" data-mode="timed">
            <span class="mode-name">3-MIN HUNT</span>
            <span class="mode-sub">Timed Rank</span>
          </button>
          <button class="mode-btn ${this.selectedMode === "royale" ? "active" : ""}" data-mode="royale">
            <span class="mode-name">ROYALE</span>
            <span class="mode-sub">Shrinking Zone</span>
          </button>
          <button class="mode-btn ${this.selectedMode === "team" ? "active" : ""}" data-mode="team">
            <span class="mode-name">TEAM 2V2</span>
            <span class="mode-sub">Shared Score</span>
          </button>
        </div>

        <button id="play-btn" class="btn btn-primary">${svgIcon("play", 20)} PLAY NOW</button>

        <div class="menu-actions">
          <button id="open-skins-btn" class="btn btn-bark">
            ${svgIcon("snake", 16)} Skins (${d.unlockedSkins.length}/${SKINS.length})
          </button>
          <button id="open-rewards-btn" class="btn btn-amber">
            ${svgIcon("gift", 16)} Rewards
            ${hasBadge ? '<span class="badge-dot"></span>' : ""}
          </button>
          <button id="open-profile-btn" class="btn btn-sand">
            ${svgIcon("trophy", 16)} Profile
          </button>
          <button id="open-settings-btn2" class="btn btn-clay">
            ${svgIcon("settings", 16)} Settings
          </button>
        </div>
      </div>
    `;
      const nickInput = this.menuEl.querySelector("#nick-input");
      nickInput.addEventListener("input", () => {
        const val = nickInput.value.trim().slice(0, 16);
        this.save.data.nickname = val || "WildSerpent";
      });
      nickInput.addEventListener("blur", () => void this.save.persist());
      this.menuEl.querySelector("#menu-mute-btn").addEventListener("click", () => {
        this.sound.unlockAndStartBgm();
        const muted = this.sound.toggleMute();
        this.save.data.settings.muted = muted;
        void this.save.persist();
        this.syncMuteIcons();
      });
      this.menuEl.querySelector("#open-settings-btn2").addEventListener("click", () => {
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.openSettingsModal();
      });
      this.menuEl.querySelectorAll(".mode-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.sound.unlockAndStartBgm();
          this.sound.playClick();
          this.selectedMode = btn.dataset.mode;
          this.refreshMenu();
        });
      });
      this.menuEl.querySelector("#play-btn").addEventListener("click", () => {
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        const val = nickInput.value.trim().slice(0, 16);
        if (val) this.save.data.nickname = val;
        void this.save.persist();
        this.game.startRun(this.selectedMode);
      });
      this.menuEl.querySelector("#open-skins-btn").addEventListener("click", () => {
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.openSkinsModal();
      });
      this.menuEl.querySelector("#open-rewards-btn").addEventListener("click", () => {
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.openRewardsModal();
      });
      this.menuEl.querySelector("#open-profile-btn").addEventListener("click", () => {
        this.sound.unlockAndStartBgm();
        this.sound.playClick();
        this.openProfileModal();
      });
    }
    openSkinsModal() {
      const d = this.save.data;
      this.modalHostEl.classList.remove("hidden");
      this.modalHostEl.innerHTML = `
      <div class="panel modal-card">
        <div class="modal-header">
          <h2 class="modal-title">${svgIcon("snake", 22)} Real Snake Species</h2>
          <div style="display:flex;align-items:center;gap:10px">
            <span class="coin-tag">${svgIcon("coin", 16)} ${d.coins}</span>
            <button id="close-modal-btn" class="btn btn-bark btn-sm">${svgIcon("close", 14)} Close</button>
          </div>
        </div>
        <div class="modal-body">
          <div class="skins-grid">
            ${SKINS.map((s) => {
        const isUnlocked = d.unlockedSkins.includes(s.id);
        const isSelected = d.selectedSkinId === s.id;
        const previewUrl = this.game.renderer.textures.getSkinTexture(s.id).previewUrl;
        let statusText = isSelected ? "Equipped" : "Unlocked";
        if (!isUnlocked) {
          if (s.unlockType === "coins") statusText = `${s.unlockValue} Coins`;
          else if (s.unlockType === "level") statusText = `Reach LVL ${s.unlockValue}`;
          else if (s.unlockType === "mission") statusText = `Complete ${s.unlockValue} Missions`;
        }
        return `
                <button class="skin-card ${isSelected ? "selected" : ""} ${!isUnlocked ? "locked" : ""}" data-skin="${s.id}">
                  <span class="rarity-tag" style="background:${RARITY_COLORS[s.rarity]}">${s.rarity}</span>
                  <img class="skin-preview-img" src="${previewUrl}" alt="${s.name}" />
                  <div class="skin-name">${s.name}</div>
                  <div class="skin-desc">${s.description}</div>
                  <div class="skin-meta">${!isUnlocked ? svgIcon("lock", 12) + " " : isSelected ? svgIcon("check", 12) + " " : ""}${statusText}</div>
                </button>
              `;
      }).join("")}
          </div>
        </div>
      </div>
    `;
      this.modalHostEl.querySelector("#close-modal-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.closeModal();
        this.refreshMenu();
      });
      this.modalHostEl.querySelectorAll(".skin-card").forEach((card) => {
        card.addEventListener("click", () => {
          const id = card.dataset.skin;
          const unlocked = this.save.data.unlockedSkins.includes(id);
          if (unlocked) {
            this.sound.playClick();
            this.save.data.selectedSkinId = id;
            this.game.triggerSkinChangeEffect();
            void this.save.persist();
            this.openSkinsModal();
          } else {
            const bought = this.save.buySkin(id);
            if (bought) {
              this.sound.playPowerUp();
              this.game.triggerSkinChangeEffect();
              this.openSkinsModal();
            } else {
              this.sound.playClick();
            }
          }
        });
      });
    }
    openRewardsModal() {
      const d = this.save.data;
      const canClaimDaily = this.save.canClaimDaily();
      const todayIdx = d.dailyStreak % DAILY_REWARDS.length;
      const spinsLeft = this.save.spinsRemainingToday();
      let tabBody = "";
      if (this.rewardsTab === "daily") {
        tabBody = `
        <div class="wood-section">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <h4>Daily Login Rewards</h4>
            <button id="claim-daily-btn" class="btn btn-sm ${canClaimDaily ? "btn-amber" : "btn-sand"}" ${canClaimDaily ? "" : "disabled"}>
              ${canClaimDaily ? `Claim +${DAILY_REWARDS[todayIdx]} Coins` : "Claimed Today"}
            </button>
          </div>
          <div class="daily-strip">
            ${DAILY_REWARDS.map((amt, idx) => {
          const isPast = idx < todayIdx;
          const isToday = idx === todayIdx && canClaimDaily;
          return `<div class="day-box ${isPast ? "claimed" : ""} ${isToday ? "today" : ""}">
                <div>Day ${idx + 1}</div>
                <div style="margin-top:3px;color:var(--forest)">+${amt}</div>
              </div>`;
        }).join("")}
          </div>
        </div>
      `;
      } else if (this.rewardsTab === "wheel") {
        tabBody = `
        <div class="wood-section">
          <h4>Daily Spin Wheel (${spinsLeft} free spins left today)</h4>
          <div class="wheel-wrap">
            <div class="wheel-pointer"></div>
            <canvas id="spin-wheel-canvas" width="220" height="220" style="border-radius:50%;border:3px solid var(--bark)"></canvas>
            <div id="wheel-result" style="font-family:var(--font-display);font-size:15px;min-height:20px;color:var(--forest)">${this.wheelResultText}</div>
            <button id="spin-wheel-btn" class="btn btn-amber" ${spinsLeft > 0 && !this.wheelSpinning ? "" : "disabled"}>
              ${svgIcon("wheel", 16)} ${spinsLeft > 0 ? "SPIN WHEEL" : "Come Back Tomorrow"}
            </button>
          </div>
        </div>
      `;
      } else if (this.rewardsTab === "missions") {
        tabBody = `
        <div class="wood-section">
          <h4>Wilderness Missions</h4>
          ${MISSIONS.map((def) => {
          const p = d.missions.find((m) => m.id === def.id) ?? { id: def.id, progress: 0, claimed: false };
          const pct = Math.min(100, Math.round(p.progress / def.target * 100));
          const ready = !p.claimed && p.progress >= def.target;
          return `
              <div class="mission-row">
                <div class="mission-info">
                  <div style="font-size:13px;font-weight:700">${def.title}</div>
                  <div style="font-size:11px;color:var(--clay)">${Math.min(p.progress, def.target)} / ${def.target} | +${def.rewardCoins} Coins & +${def.rewardXp} XP</div>
                  <div class="mission-bar"><div class="mission-fill" style="width:${pct}%"></div></div>
                </div>
                <button class="btn btn-sm mission-claim-btn ${ready ? "btn-amber" : "btn-sand"}" data-mid="${def.id}" ${ready ? "" : "disabled"}>
                  ${p.claimed ? "Done" : ready ? "Claim" : `${pct}%`}
                </button>
              </div>
            `;
        }).join("")}
        </div>
      `;
      } else {
        tabBody = `
        <div class="wood-section">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <h4>Season Pass (Wildlands Season)</h4>
            <span style="font-family:var(--font-display);font-size:13px;color:var(--clay)">Season XP: ${d.seasonXp}</span>
          </div>
          ${SEASON_PASS_TIERS.map((t) => {
          const unlocked = d.seasonXp >= t.xpRequired;
          const claimed = d.claimedSeasonTiers.includes(t.tier);
          const pct = Math.min(100, Math.round(d.seasonXp / t.xpRequired * 100));
          return `
              <div class="mission-row">
                <div class="mission-info">
                  <div style="font-size:13px;font-weight:700">Tier ${t.tier}: ${t.label}</div>
                  <div style="font-size:11px;color:var(--clay)">Requires ${t.xpRequired} Season XP</div>
                  <div class="mission-bar"><div class="mission-fill" style="width:${pct}%"></div></div>
                </div>
                <button class="btn btn-sm pass-claim-btn ${unlocked && !claimed ? "btn-amber" : "btn-sand"}" data-tier="${t.tier}" ${unlocked && !claimed ? "" : "disabled"}>
                  ${claimed ? "Claimed" : unlocked ? "Claim" : `${pct}%`}
                </button>
              </div>
            `;
        }).join("")}
        </div>
      `;
      }
      this.modalHostEl.classList.remove("hidden");
      this.modalHostEl.innerHTML = `
      <div class="panel modal-card">
        <div class="modal-header">
          <h2 class="modal-title">${svgIcon("gift", 22)} Rewards & Season Pass</h2>
          <div style="display:flex;align-items:center;gap:10px">
            <span class="coin-tag">${svgIcon("coin", 16)} ${d.coins}</span>
            <button id="close-modal-btn" class="btn btn-bark btn-sm">${svgIcon("close", 14)} Close</button>
          </div>
        </div>
        <div class="tab-row">
          <button class="tab-btn ${this.rewardsTab === "daily" ? "active" : ""}" data-rtab="daily">Daily Login</button>
          <button class="tab-btn ${this.rewardsTab === "wheel" ? "active" : ""}" data-rtab="wheel">Spin Wheel</button>
          <button class="tab-btn ${this.rewardsTab === "missions" ? "active" : ""}" data-rtab="missions">Missions</button>
          <button class="tab-btn ${this.rewardsTab === "pass" ? "active" : ""}" data-rtab="pass">Season Pass</button>
        </div>
        <div class="modal-body">${tabBody}</div>
      </div>
    `;
      this.modalHostEl.querySelector("#close-modal-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.closeModal();
        this.refreshMenu();
      });
      this.modalHostEl.querySelectorAll("[data-rtab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.sound.playClick();
          this.rewardsTab = btn.dataset.rtab;
          this.openRewardsModal();
        });
      });
      this.modalHostEl.querySelector("#claim-daily-btn")?.addEventListener("click", () => {
        if (this.save.claimDaily()) {
          this.sound.playPowerUp();
          this.openRewardsModal();
        }
      });
      this.modalHostEl.querySelectorAll(".mission-claim-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const mid = btn.dataset.mid;
          if (this.save.claimMission(mid)) {
            this.sound.playPowerUp();
            this.openRewardsModal();
          }
        });
      });
      this.modalHostEl.querySelectorAll(".pass-claim-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tier = Number(btn.dataset.tier);
          if (this.save.claimSeasonTier(tier)) {
            this.sound.playPowerUp();
            this.openRewardsModal();
          }
        });
      });
      if (this.rewardsTab === "wheel") {
        this.drawWheelCanvas(this.wheelAngle);
        this.modalHostEl.querySelector("#spin-wheel-btn")?.addEventListener("click", () => {
          if (this.wheelSpinning) return;
          const res = this.save.spinWheel();
          if (!res) return;
          this.sound.playClick();
          this.wheelSpinning = true;
          this.wheelResultText = "Spinning...";
          const resEl = this.modalHostEl.querySelector("#wheel-result");
          if (resEl) resEl.textContent = "Spinning...";
          const sliceArc = Math.PI * 2 / SPIN_WHEEL_SLICES.length;
          const targetAngle = this.wheelAngle + Math.PI * 8 - (this.wheelAngle + res.sliceIndex * sliceArc + sliceArc * 0.5 + Math.PI * 0.5) % (Math.PI * 2);
          const startAngle = this.wheelAngle;
          const startTime = performance.now();
          const duration = 2200;
          const animateSpin = (now) => {
            const t = Math.min(1, (now - startTime) / duration);
            const ease = 1 - Math.pow(1 - t, 3);
            this.wheelAngle = startAngle + (targetAngle - startAngle) * ease;
            this.drawWheelCanvas(this.wheelAngle);
            if (t < 1) {
              requestAnimationFrame(animateSpin);
            } else {
              this.wheelSpinning = false;
              this.wheelResultText = `Won ${res.label}!`;
              this.sound.playPowerUp();
              this.openRewardsModal();
            }
          };
          requestAnimationFrame(animateSpin);
        });
      }
    }
    drawWheelCanvas(angle) {
      const canvas = this.modalHostEl.querySelector("#spin-wheel-canvas");
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      const cx = canvas.width * 0.5;
      const cy = canvas.height * 0.5;
      const r = cx - 4;
      const n = SPIN_WHEEL_SLICES.length;
      const arc = Math.PI * 2 / n;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angle);
      for (let i = 0; i < n; i++) {
        const s = SPIN_WHEEL_SLICES[i];
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, r, i * arc, (i + 1) * arc);
        ctx.closePath();
        ctx.fillStyle = s.color;
        ctx.fill();
        ctx.strokeStyle = PALETTE.barkBrown;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.save();
        ctx.rotate(i * arc + arc * 0.5);
        ctx.fillStyle = PALETTE.boneWhite;
        ctx.font = "700 11px VarelaRound, sans-serif";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(s.label, r - 12, 0);
        ctx.restore();
      }
      ctx.beginPath();
      ctx.arc(0, 0, 18, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.boneWhite;
      ctx.fill();
      ctx.strokeStyle = PALETTE.barkBrown;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.restore();
    }
    openProfileModal() {
      const d = this.save.data;
      const favSkin = getSkinById(this.save.getFavoriteSkinId());
      let bodyHtml = "";
      if (this.profileTab === "stats") {
        bodyHtml = `
        <div class="wood-section">
          <h4>Hunter Profile: ${this.escapeHtml(d.nickname)}</h4>
          <div class="go-stats-grid">
            <div class="go-stat"><div class="label">Total Kills</div><div class="val">${d.totalKills}</div></div>
            <div class="go-stat"><div class="label">Longest Length</div><div class="val">${d.longestLength}</div></div>
            <div class="go-stat"><div class="label">Best Score</div><div class="val">${d.bestScore}</div></div>
            <div class="go-stat"><div class="label">Favorite Species</div><div class="val" style="font-size:15px">${favSkin.name}</div></div>
            <div class="go-stat"><div class="label">Bosses Slain</div><div class="val">${d.bossKills}</div></div>
            <div class="go-stat"><div class="label">Skins Shed</div><div class="val">${d.shedCount}</div></div>
          </div>
        </div>
      `;
      } else if (this.profileTab === "achievements") {
        bodyHtml = `
        <div class="wood-section">
          <h4>Achievements (${d.achievements.length}/${ACHIEVEMENTS.length})</h4>
          ${ACHIEVEMENTS.map((a) => {
          const done = d.achievements.includes(a.id);
          return `
              <div class="mission-row" style="${done ? "background:#EFE6CE" : "opacity:0.75"}">
                <div style="display:flex;align-items:center;gap:10px">
                  <div style="width:34px;height:34px;border-radius:9px;background:${done ? "var(--moss)" : "var(--sand)"};color:${done ? "var(--bone)" : "var(--bark)"};border:2px solid var(--bark);display:flex;align-items:center;justify-content:center">
                    ${svgIcon(a.icon, 18)}
                  </div>
                  <div>
                    <div style="font-weight:700;font-size:13px">${a.title}</div>
                    <div style="font-size:11px;color:var(--clay)">${a.desc}</div>
                  </div>
                </div>
                <span style="font-family:var(--font-display);font-size:12px;color:${done ? "var(--forest)" : "var(--clay)"}">
                  ${done ? "Unlocked" : `+${a.rewardCoins} Coins`}
                </span>
              </div>
            `;
        }).join("")}
        </div>
      `;
      } else {
        const merged = [
          ...GLOBAL_LEADERBOARD_PLAYERS,
          {
            name: d.nickname,
            score: d.bestScore,
            kills: d.totalKills,
            skinId: favSkin.id,
            isPlayer: true
          }
        ].sort((a, b) => b.score - a.score);
        bodyHtml = `
        <div class="wood-section">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <h4>Simulated Bot Leaderboard</h4>
            <span style="font-size:12px;font-weight:700;color:var(--clay)">Offline Bots &middot; ${getWeeklyResetLabel()}</span>
          </div>
          ${merged.slice(0, 12).map((entry, idx) => {
          const sk = getSkinById(entry.skinId);
          return `
                <div class="mission-row" style="${entry.isPlayer ? "background:var(--amber)" : ""}">
                  <div style="display:flex;align-items:center;gap:8px">
                    <span style="font-family:var(--font-display);min-width:24px">#${idx + 1}</span>
                    <div>
                      <div style="font-weight:700;font-size:13px">${this.escapeHtml(entry.name)} ${entry.isPlayer ? "(You)" : ""}</div>
                      <div style="font-size:11px;color:var(--clay)">${sk.name} | ${entry.kills} kills</div>
                    </div>
                  </div>
                  <span style="font-family:var(--font-display);font-size:14px;color:var(--forest)">${entry.score}</span>
                </div>
              `;
        }).join("")}
        </div>
      `;
      }
      this.modalHostEl.classList.remove("hidden");
      this.modalHostEl.innerHTML = `
      <div class="panel modal-card">
        <div class="modal-header">
          <h2 class="modal-title">${svgIcon("trophy", 22)} Profile & Rankings</h2>
          <button id="close-modal-btn" class="btn btn-bark btn-sm">${svgIcon("close", 14)} Close</button>
        </div>
        <div class="tab-row">
          <button class="tab-btn ${this.profileTab === "stats" ? "active" : ""}" data-ptab="stats">Profile</button>
          <button class="tab-btn ${this.profileTab === "achievements" ? "active" : ""}" data-ptab="achievements">Achievements</button>
          <button class="tab-btn ${this.profileTab === "global" ? "active" : ""}" data-ptab="global">Bot Rankings</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
      </div>
    `;
      this.modalHostEl.querySelector("#close-modal-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.closeModal();
      });
      this.modalHostEl.querySelectorAll("[data-ptab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.sound.playClick();
          this.profileTab = btn.dataset.ptab;
          this.openProfileModal();
        });
      });
    }
    formatQualityLabel() {
      const q = this.save.data.settings.quality;
      if (q === "auto") {
        return `AUTO (${this.game.effectiveQuality.toUpperCase()})`;
      }
      return q.toUpperCase();
    }
    openSettingsModal() {
      const d = this.save.data;
      const s = d.settings;
      this.modalHostEl.classList.remove("hidden");
      this.modalHostEl.innerHTML = `
      <div class="panel modal-card compact">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <h2 class="modal-title">${svgIcon("settings", 22)} Settings</h2>
            <span class="offline-mode-note" aria-label="Offline mode">
              <span class="offline-dot" aria-hidden="true"></span>
              <span>Offline mode</span>
            </span>
          </div>
          <button id="close-modal-btn" class="btn btn-bark btn-sm">${svgIcon("close", 16)} Done</button>
        </div>
        <div class="modal-body">
          <div class="wood-section">
            <h4>Biome Habitat</h4>
            <div class="biome-strip">
              ${BIOMES.map(
        (b) => `
                <button class="biome-btn ${d.selectedBiome === b.id ? "active" : ""}" data-biome="${b.id}">
                  <span class="biome-dot" style="background:${b.groundBase}"></span>
                  <span>${b.name.split(" ")[0]}</span>
                </button>`
      ).join("")}
            </div>
          </div>
          <div class="setting-row">
            <span>Graphics Quality</span>
            <button id="set-quality" class="btn btn-bark btn-sm">${this.formatQualityLabel()}</button>
          </div>
          <div class="setting-row">
            <span>Battery Saver (30 FPS)</span>
            <button id="set-battery" class="btn ${s.batterySaver ? "btn-amber" : "btn-bark"} btn-sm">${s.batterySaver ? "ON (30 FPS)" : "OFF (60 FPS)"}</button>
          </div>
          <div class="setting-row">
            <span>Control Handedness</span>
            <button id="set-hand" class="btn btn-bark btn-sm">${s.handedness === "right" ? "RIGHT-HANDED" : "LEFT-HANDED"}</button>
          </div>
          <div class="setting-row">
            <span>Vibration / Haptics</span>
            <button id="set-haptics" class="btn btn-bark btn-sm">${s.haptics ? "ON" : "OFF"}</button>
          </div>
          <div class="setting-row">
            <span>Colorblind Markers</span>
            <button id="set-colorblind" class="btn btn-bark btn-sm">${s.colorblind ? "ON" : "OFF"}</button>
          </div>
          <div class="setting-row">
            <span>Day / Night Cycle</span>
            <button id="set-daynight" class="btn btn-bark btn-sm">${s.dayNightCycle ? "ON" : "OFF (DAY)"}</button>
          </div>
          <div class="setting-row">
            <span>Weather Effects</span>
            <button id="set-weather" class="btn btn-bark btn-sm">${s.weather.toUpperCase()}</button>
          </div>
          <div class="setting-row">
            <span>Touch Controls</span>
            <button id="set-touch" class="btn btn-bark btn-sm">${s.touchControls.toUpperCase()}</button>
          </div>
        </div>
      </div>
    `;
      this.modalHostEl.querySelector("#close-modal-btn").addEventListener("click", () => {
        this.sound.playClick();
        void this.save.persist();
        this.closeModal();
      });
      this.modalHostEl.querySelectorAll(".biome-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.sound.playClick();
          this.save.data.selectedBiome = btn.dataset.biome;
          this.sound.setBiome(this.save.data.selectedBiome);
          void this.save.persist();
          this.game.initAttractArena();
          this.openSettingsModal();
        });
      });
      this.modalHostEl.querySelector("#set-quality").addEventListener("click", () => {
        this.sound.playClick();
        const order = ["auto", "low", "medium", "high"];
        s.quality = order[(order.indexOf(s.quality) + 1) % order.length];
        this.game.syncQualityAndPerformance();
        void this.save.persist();
        this.openSettingsModal();
      });
      this.modalHostEl.querySelector("#set-battery").addEventListener("click", () => {
        this.sound.playClick();
        s.batterySaver = !s.batterySaver;
        void this.save.persist();
        this.openSettingsModal();
      });
      this.modalHostEl.querySelector("#set-hand").addEventListener("click", () => {
        this.sound.playClick();
        s.handedness = s.handedness === "right" ? "left" : "right";
        this.syncTouchVisibility();
        void this.save.persist();
        this.openSettingsModal();
      });
      this.modalHostEl.querySelector("#set-haptics").addEventListener("click", () => {
        this.sound.playClick();
        s.haptics = !s.haptics;
        if (s.haptics) this.game.vibrate(14);
        this.syncVibrateIcons();
        void this.save.persist();
        this.openSettingsModal();
      });
      this.modalHostEl.querySelector("#set-colorblind").addEventListener("click", () => {
        this.sound.playClick();
        s.colorblind = !s.colorblind;
        void this.save.persist();
        this.openSettingsModal();
      });
      this.modalHostEl.querySelector("#set-daynight").addEventListener("click", () => {
        this.sound.playClick();
        s.dayNightCycle = !s.dayNightCycle;
        void this.save.persist();
        this.openSettingsModal();
      });
      this.modalHostEl.querySelector("#set-weather").addEventListener("click", () => {
        this.sound.playClick();
        const order = ["none", "rain", "fog"];
        s.weather = order[(order.indexOf(s.weather) + 1) % order.length];
        void this.save.persist();
        this.openSettingsModal();
      });
      this.modalHostEl.querySelector("#set-touch").addEventListener("click", () => {
        this.sound.playClick();
        const order = ["auto", "on", "off"];
        s.touchControls = order[(order.indexOf(s.touchControls) + 1) % order.length];
        this.syncTouchVisibility();
        void this.save.persist();
        this.openSettingsModal();
      });
    }
    renderPauseMenu() {
      const s = this.save.data.settings;
      this.pauseEl.innerHTML = `
      <div class="panel modal-card compact">
        <div class="modal-header">
          <h2 class="modal-title">${svgIcon("pause", 20)} Paused</h2>
        </div>
        <div class="modal-body">
          <div class="setting-row">
            <span>Sound & Ambience</span>
            <button id="pause-sound-btn" class="btn btn-bark btn-sm">${this.sound.isMuted() ? "OFF" : "ON"}</button>
          </div>
          <div class="setting-row">
            <span>Vibration / Haptics</span>
            <button id="pause-vibrate-btn" class="btn btn-bark btn-sm">${s.haptics ? "ON" : "OFF"}</button>
          </div>
          <div class="setting-row">
            <span>Graphics Quality</span>
            <button id="pause-quality-btn" class="btn btn-bark btn-sm">${this.formatQualityLabel()}</button>
          </div>
          <div class="setting-row">
            <span>Battery Saver (30 FPS)</span>
            <button id="pause-battery-btn" class="btn ${s.batterySaver ? "btn-amber" : "btn-bark"} btn-sm">${s.batterySaver ? "ON (30 FPS)" : "OFF (60 FPS)"}</button>
          </div>
          <div class="setting-row">
            <span>Control Side</span>
            <button id="pause-hand-btn" class="btn btn-bark btn-sm">${s.handedness === "right" ? "RIGHT-HANDED" : "LEFT-HANDED"}</button>
          </div>
          <button id="pause-resume-btn" class="btn btn-primary" style="font-size:18px">${svgIcon("play", 18)} Resume</button>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <button id="pause-restart-btn" class="btn btn-sand">${svgIcon("restart", 16)} Restart</button>
            <button id="pause-home-btn" class="btn btn-bark">${svgIcon("home", 16)} Home</button>
          </div>
        </div>
      </div>
    `;
      this.pauseEl.querySelector("#pause-sound-btn").addEventListener("click", () => {
        const muted = this.sound.toggleMute();
        this.save.data.settings.muted = muted;
        void this.save.persist();
        this.syncMuteIcons();
        this.renderPauseMenu();
      });
      this.pauseEl.querySelector("#pause-vibrate-btn").addEventListener("click", () => {
        this.sound.playClick();
        s.haptics = !s.haptics;
        if (s.haptics) this.game.vibrate(14);
        this.syncVibrateIcons();
        void this.save.persist();
        this.renderPauseMenu();
      });
      this.pauseEl.querySelector("#pause-quality-btn").addEventListener("click", () => {
        this.sound.playClick();
        const order = ["auto", "low", "medium", "high"];
        s.quality = order[(order.indexOf(s.quality) + 1) % order.length];
        this.game.syncQualityAndPerformance();
        void this.save.persist();
        this.renderPauseMenu();
      });
      this.pauseEl.querySelector("#pause-battery-btn").addEventListener("click", () => {
        this.sound.playClick();
        s.batterySaver = !s.batterySaver;
        void this.save.persist();
        this.renderPauseMenu();
      });
      this.pauseEl.querySelector("#pause-hand-btn").addEventListener("click", () => {
        this.sound.playClick();
        s.handedness = s.handedness === "right" ? "left" : "right";
        this.syncTouchVisibility();
        void this.save.persist();
        this.renderPauseMenu();
      });
      this.pauseEl.querySelector("#pause-resume-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.game.resume();
      });
      this.pauseEl.querySelector("#pause-restart-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.game.startRun(this.game.mode);
      });
      this.pauseEl.querySelector("#pause-home-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.game.returnHome();
      });
    }
    showGameOver(summary) {
      this.lastSummary = summary;
      this.stopVictoryConfetti();
      if (summary.victory) {
        this.renderVictoryCelebration(summary);
        return;
      }
      this.gameOverEl.innerHTML = `
      <div class="panel modal-card compact">
        <div class="modal-header" style="justify-content:center;flex-direction:column;gap:4px">
          <h2 class="modal-title" style="font-size:24px;color:var(--red)">HUNT ENDED</h2>
          <div style="font-size:13px;color:var(--clay);font-weight:700">${this.escapeHtml(summary.reason)}</div>
        </div>
        <div class="modal-body">
          <div class="go-stats-grid">
            <div class="go-stat"><div class="label">Final Score</div><div class="val">${summary.score}</div></div>
            <div class="go-stat"><div class="label">Max Length</div><div class="val">${summary.maxLength}</div></div>
            <div class="go-stat"><div class="label">Kills</div><div class="val">${summary.kills}</div></div>
            <div class="go-stat"><div class="label">Survived</div><div class="val">${formatTime(summary.timeSurvived)}</div></div>
          </div>

          <div class="reward-strip">
            <span>+${summary.coinsEarned} Coins</span>
            <span>+${summary.xpEarned} XP</span>
            ${summary.leveledUp ? `<span>LVL ${summary.newLevel}!</span>` : ""}
          </div>

          ${summary.canRevive && this.ads.canShowAd(this.game.screen) ? `<button id="go-revive-btn" class="btn btn-amber">${svgIcon("shield", 16)} Watch Ad to Revive (+Shield)</button>` : ""}

          <div class="go-actions-row">
            <button id="go-retry-btn" class="btn btn-primary" style="font-size:17px">${svgIcon("restart", 18)} Play Again</button>
            <button id="go-home-btn" class="btn btn-bark">${svgIcon("home", 16)} Main Menu</button>
          </div>
        </div>
      </div>
    `;
      this.gameOverEl.querySelector("#go-retry-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.game.startRun(this.game.mode);
      });
      this.gameOverEl.querySelector("#go-home-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.game.returnHome();
      });
      this.gameOverEl.querySelector("#go-revive-btn")?.addEventListener("click", () => {
        if (!this.ads.canShowAd(this.game.screen)) return;
        this.sound.playClick();
        void this.handlePostGameReviveAd();
      });
    }
    renderVictoryCelebration(summary) {
      this.gameOverEl.innerHTML = `
      <canvas id="victory-confetti-canvas" class="victory-confetti-canvas" aria-hidden="true"></canvas>
      <div class="victory-card" role="dialog" aria-labelledby="victory-heading">
        <div class="victory-banner">
          <div class="victory-trophy-badge" aria-hidden="true">
            ${svgIcon("trophyLaurel", 36)}
          </div>
          <div class="victory-title-wrap">
            <h2 id="victory-heading" class="victory-title">VICTORY!</h2>
            <div class="victory-reason">${this.escapeHtml(summary.reason)}</div>
          </div>
        </div>

        <div class="victory-score-hero">
          <div class="victory-score-box">
            <div class="victory-score-label">Final Score</div>
            <div class="victory-score-val">${summary.score}</div>
          </div>
          <div class="victory-score-box ${summary.isNewRecord ? "record" : ""}">
            <div class="victory-score-label">High Score</div>
            <div class="victory-score-val best">${summary.highScore}</div>
            ${summary.isNewRecord ? `<div class="victory-record-badge">${svgIcon("crown", 13)} NEW RECORD!</div>` : ""}
          </div>
        </div>

        <div class="victory-stats-grid">
          <div class="victory-stat">
            <div class="label">Final Length</div>
            <div class="val">${summary.finalLength}</div>
          </div>
          <div class="victory-stat">
            <div class="label">Kills</div>
            <div class="val">${summary.kills}</div>
          </div>
          <div class="victory-stat">
            <div class="label">Survived</div>
            <div class="val">${formatTime(summary.timeSurvived)}</div>
          </div>
        </div>

        <div class="victory-reward-strip">
          <span class="victory-reward-item">${svgIcon("coin", 16)} +${summary.coinsEarned} Coins</span>
          <span class="victory-reward-item">${svgIcon("star", 16)} +${summary.xpEarned} XP</span>
          ${summary.leveledUp ? `<span class="victory-lvl-badge">LVL ${summary.newLevel}!</span>` : ""}
        </div>

        <div class="go-actions-row">
          <button id="go-retry-btn" class="btn btn-primary" style="font-size:18px;min-height:52px">${svgIcon("restart", 18)} Play Again</button>
          <button id="go-home-btn" class="btn btn-bark" style="font-size:16px;min-height:52px">${svgIcon("home", 16)} Main Menu</button>
        </div>
      </div>
    `;
      this.gameOverEl.querySelector("#go-retry-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.stopVictoryConfetti();
        this.game.startRun(this.game.mode);
      });
      this.gameOverEl.querySelector("#go-home-btn").addEventListener("click", () => {
        this.sound.playClick();
        this.stopVictoryConfetti();
        this.game.returnHome();
      });
      const canvas = this.gameOverEl.querySelector("#victory-confetti-canvas");
      if (canvas) {
        this.startVictoryConfetti(canvas);
      }
    }
    startVictoryConfetti(canvas) {
      this.stopVictoryConfetti();
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      let width = window.innerWidth;
      let height = window.innerHeight;
      const resize = () => {
        width = window.innerWidth;
        height = window.innerHeight;
        canvas.width = Math.max(1, Math.floor(width * dpr));
        canvas.height = Math.max(1, Math.floor(height * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      };
      resize();
      this.victoryConfettiResize = resize;
      window.addEventListener("resize", resize);
      const leafColors = [
        PALETTE.moss,
        PALETTE.forestGreen,
        PALETTE.accentAmber,
        PALETTE.clay,
        PALETTE.sand
      ];
      const dustColors = [PALETTE.sand, PALETTE.boneWhite, PALETTE.clay];
      const totalCount = this.game?.effectiveQuality === "low" ? 28 : 54;
      const pieces = [];
      const spawnPiece = (initialBurst) => {
        const isLeaf = Math.random() < 0.68;
        return {
          x: Math.random() * width,
          y: initialBurst ? Math.random() * height * 0.72 - height * 0.1 : -20 - Math.random() * 60,
          vx: (Math.random() - 0.5) * 26,
          vy: isLeaf ? 42 + Math.random() * 54 : 28 + Math.random() * 44,
          size: isLeaf ? 7 + Math.random() * 7 : 2.5 + Math.random() * 3,
          rot: Math.random() * Math.PI * 2,
          vRot: (Math.random() - 0.5) * 2.8,
          swayAmp: isLeaf ? 16 + Math.random() * 24 : 6 + Math.random() * 10,
          swayFreq: 1.2 + Math.random() * 1.6,
          swayPhase: Math.random() * Math.PI * 2,
          kind: isLeaf ? "leaf" : "dust",
          color: isLeaf ? leafColors[Math.floor(Math.random() * leafColors.length)] : dustColors[Math.floor(Math.random() * dustColors.length)],
          alpha: isLeaf ? 0.88 : 0.65
        };
      };
      for (let i = 0; i < totalCount; i++) {
        pieces.push(spawnPiece(true));
      }
      let lastTs = performance.now();
      let elapsed = 0;
      const frame = (now) => {
        this.victoryConfettiRaf = requestAnimationFrame(frame);
        const dt = Math.min(0.05, Math.max(1e-3, (now - lastTs) / 1e3));
        lastTs = now;
        elapsed += dt;
        ctx.clearRect(0, 0, width, height);
        for (let i = 0; i < pieces.length; i++) {
          const p = pieces[i];
          p.y += p.vy * dt;
          p.x += (p.vx + Math.sin(elapsed * p.swayFreq + p.swayPhase) * p.swayAmp) * dt;
          p.rot += p.vRot * dt;
          if (p.y > height + 24) {
            pieces[i] = spawnPiece(false);
            continue;
          }
          if (p.x < -30) p.x = width + 24;
          if (p.x > width + 30) p.x = -24;
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rot);
          ctx.globalAlpha = p.alpha;
          if (p.kind === "leaf") {
            const s = p.size;
            ctx.beginPath();
            ctx.moveTo(-s, 0);
            ctx.quadraticCurveTo(0, -s * 0.72, s, 0);
            ctx.quadraticCurveTo(0, s * 0.72, -s, 0);
            ctx.closePath();
            ctx.fillStyle = p.color;
            ctx.fill();
            ctx.lineWidth = 1.2;
            ctx.strokeStyle = PALETTE.barkBrown;
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(-s * 0.8, 0);
            ctx.lineTo(s * 0.8, 0);
            ctx.lineWidth = 0.9;
            ctx.strokeStyle = "rgba(54, 38, 26, 0.55)";
            ctx.stroke();
          } else {
            ctx.beginPath();
            ctx.ellipse(0, 0, p.size, p.size * 0.65, 0, 0, Math.PI * 2);
            ctx.fillStyle = p.color;
            ctx.fill();
          }
          ctx.restore();
        }
      };
      this.victoryConfettiRaf = requestAnimationFrame(frame);
    }
    stopVictoryConfetti() {
      if (this.victoryConfettiRaf !== null) {
        cancelAnimationFrame(this.victoryConfettiRaf);
        this.victoryConfettiRaf = null;
      }
      if (this.victoryConfettiResize) {
        window.removeEventListener("resize", this.victoryConfettiResize);
        this.victoryConfettiResize = null;
      }
    }
    async handlePostGameReviveAd() {
      const result = await this.ads.showRewardedReviveAd(this.game.screen);
      if (result === "rewarded") {
        this.closeModal();
        this.game.revivePlayer();
      } else if (result === "fallback") {
        this.openReviveCountdown();
      } else {
        this.showToast("Ad closed before reward. Try again or Play Again.", PALETTE.clay);
      }
    }
    openReviveCountdown() {
      if (!this.ads.canShowAd(this.game.screen)) return;
      let remaining = AD_CONFIG.browserFallbackSeconds;
      this.modalHostEl.classList.remove("hidden");
      this.modalHostEl.innerHTML = `
      <div class="panel modal-card compact" style="text-align:center">
        <div class="modal-header" style="justify-content:center">
          <h2 class="modal-title">${svgIcon("shield", 20)} Rewarded Ad</h2>
        </div>
        <div class="modal-body">
          <div style="font-size:14px;color:var(--clay);font-weight:700">Reviving in Hisss with Thick Scales Shield...</div>
          <div id="revive-count" class="revive-circle">${remaining}</div>
          <button id="revive-cancel-btn" class="btn btn-sand btn-sm" style="align-self:center">Cancel</button>
        </div>
      </div>
    `;
      const clearTimer = () => {
        if (this.reviveInterval !== null) {
          window.clearInterval(this.reviveInterval);
          this.reviveInterval = null;
        }
      };
      this.modalHostEl.querySelector("#revive-cancel-btn").addEventListener("click", () => {
        clearTimer();
        this.closeModal();
        if (this.lastSummary) this.showGameOver(this.lastSummary);
      });
      this.reviveInterval = window.setInterval(() => {
        remaining -= 1;
        const el = this.modalHostEl.querySelector("#revive-count");
        if (el) el.textContent = String(Math.max(0, remaining));
        if (remaining <= 0) {
          clearTimer();
          this.closeModal();
          this.game.revivePlayer();
        }
      }, 1e3);
    }
    closeModal() {
      if (this.reviveInterval !== null) {
        window.clearInterval(this.reviveInterval);
        this.reviveInterval = null;
      }
      this.modalHostEl.classList.add("hidden");
      this.modalHostEl.innerHTML = "";
    }
    escapeHtml(str) {
      return str.replace(/[&<>"']/g, (ch) => {
        switch (ch) {
          case "&":
            return "&amp;";
          case "<":
            return "&lt;";
          case ">":
            return "&gt;";
          case '"':
            return "&quot;";
          default:
            return "&#39;";
        }
      });
    }
    escapeAttr(str) {
      return this.escapeHtml(str);
    }
  };

  // src/main.ts
  function setLoadProgress(pct, status) {
    const fill = document.getElementById("loading-bar-fill");
    const label = document.getElementById("loading-status");
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    if (label) label.textContent = status;
  }
  function hideLoadingOverlay() {
    const overlay = document.getElementById("loading-overlay");
    if (!overlay) return;
    overlay.classList.add("fade-out");
    window.setTimeout(() => {
      overlay.remove();
    }, 260);
  }
  function installMobileGestureGuards() {
    const prevent = (e) => e.preventDefault();
    document.addEventListener("gesturestart", prevent, { passive: false });
    document.addEventListener("gesturechange", prevent, { passive: false });
    document.addEventListener("gestureend", prevent, { passive: false });
    document.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches.length > 1) {
          e.preventDefault();
        }
      },
      { passive: false }
    );
    let lastTouchEnd = 0;
    document.addEventListener(
      "touchend",
      (e) => {
        const target = e.target;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
        const now = Date.now();
        if (now - lastTouchEnd <= 300) {
          e.preventDefault();
        }
        lastTouchEnd = now;
      },
      { passive: false }
    );
  }
  function registerOfflineServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
      return;
    }
    navigator.serviceWorker.register("./sw.js").catch(() => {
    });
  }
  async function bootstrap() {
    const canvas = document.getElementById("game-canvas");
    const uiRoot = document.getElementById("ui-root");
    if (!canvas || !uiRoot) {
      throw new Error("Missing #game-canvas or #ui-root");
    }
    installMobileGestureGuards();
    registerOfflineServiceWorker();
    setLoadProgress(35, "Loading saved progress...");
    const save = new SaveManager();
    await save.init();
    const sound = new SoundSystem(save.data.settings.muted);
    void sound.preload();
    const ads = new AdManager();
    void ads.init();
    setLoadProgress(72, "Preparing arena...");
    const ui = new UIManager(uiRoot, save, sound, ads);
    const game = new HisssGame(canvas, save, sound, {
      onHudUpdate: (data) => ui.updateHud(data),
      onToast: (text, color) => ui.showToast(text, color),
      onGameOver: (summary) => ui.showGameOver(summary),
      onScreenChange: (screen) => ui.onScreenChange(screen)
    });
    game.renderer.textures.getBiomeTile(save.data.selectedBiome);
    game.renderer.textures.getSkinTexture(save.data.selectedSkinId);
    ui.attachGame(game);
    game.startLoop();
    setLoadProgress(100, "Ready!");
    hideLoadingOverlay();
    const handleAppBackground = () => {
      sound.suspend();
      if (game.screen === "playing") {
        game.pause();
      }
    };
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        handleAppBackground();
      } else {
        sound.resume();
      }
    });
    window.addEventListener("blur", handleAppBackground);
    window.addEventListener("pagehide", handleAppBackground);
    window.addEventListener("focus", () => {
      if (!document.hidden) sound.resume();
    });
    window.game = {
      get state() {
        const p = game.player;
        return {
          screen: game.screen,
          score: p ? p.score : 0,
          lives: p && p.alive ? 1 : 0,
          kills: p ? p.kills : 0,
          length: p ? p.lengthStat : 0,
          hunger: p ? Math.round(p.hunger) : 100,
          mode: game.mode,
          biome: save.data.selectedBiome,
          player: p ? {
            x: Math.round(p.x),
            y: Math.round(p.y),
            alive: p.alive,
            angle: Number(p.angle.toFixed(2)),
            boosting: p.isBoosting,
            hidden: p.isHidden
          } : null,
          botCount: game.worms.filter((w) => !w.isPlayer && w.alive).length,
          foodCount: game.foodPool.activeCount,
          bossActive: game.worms.some((w) => w.alive && w.isBoss),
          safeZoneRadius: Math.round(game.safeZoneRadius),
          effectiveQuality: game.effectiveQuality,
          batterySaver: save.data.settings.batterySaver
        };
      },
      sim(seconds) {
        game.sim(seconds);
      },
      pause() {
        game.pause();
      },
      resume() {
        game.resume();
      },
      startPlay(mode) {
        game.startRun(mode ?? "classic");
      },
      spitVenom() {
        return game.triggerPlayerVenom();
      },
      triggerVictory(opts) {
        game.triggerVictoryTest(opts);
      }
    };
  }
  void bootstrap();
})();
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vc3JjL2Fkcy50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L3BsYXRmb3JtLnRzIiwgIi4uLy4uL29wdC9waWxsb3dmb3J0L3dlYi1raXQvYXVkaW8udHMiLCAiLi4vc3JjL2F1ZGlvLnRzIiwgIi4uL3NyYy9jb25maWcudHMiLCAiLi4vc3JjL2FpLnRzIiwgIi4uL3NyYy90ZXh0dXJlcy50cyIsICIuLi9zcmMvcmVuZGVyZXIudHMiLCAiLi4vc3JjL3NwYXRpYWwudHMiLCAiLi4vc3JjL3dvcm0udHMiLCAiLi4vc3JjL2dhbWUudHMiLCAiLi4vc3JjL3N0b3JhZ2UudHMiLCAiLi4vc3JjL2ljb25zLnRzIiwgIi4uL3NyYy91aS50cyIsICIuLi9zcmMvbWFpbi50cyJdLAogICJzb3VyY2VzQ29udGVudCI6IFsiaW1wb3J0IHR5cGUgeyBTY3JlZW5TdGF0ZSB9IGZyb20gJy4vdHlwZXMnO1xuXG5leHBvcnQgY29uc3QgQURfQ09ORklHID0ge1xuICAvKiogT2ZmbGluZS1maXJzdCBidWlsZDogZXh0ZXJuYWwgYWQgbmV0d29ya3MgYXJlIGRpc2FibGVkIHNvIHplcm8gbmV0d29yayByZXF1ZXN0cyBvY2N1ci4gKi9cbiAgb2ZmbGluZU9ubHk6IHRydWUsXG4gIG9ubHlPbkdhbWVPdmVyOiB0cnVlLFxuICBicm93c2VyRmFsbGJhY2tTZWNvbmRzOiA1LFxufSBhcyBjb25zdDtcblxuZXhwb3J0IHR5cGUgUmV3YXJkZWRBZFJlc3VsdCA9ICdyZXdhcmRlZCcgfCAnZGlzbWlzc2VkJyB8ICdmYWxsYmFjayc7XG5cbmV4cG9ydCBjbGFzcyBBZE1hbmFnZXIge1xuICBwdWJsaWMgcmVhZG9ubHkgY29uZmlnID0gQURfQ09ORklHO1xuXG4gIC8qKiBOby1vcCBpbiBvZmZsaW5lIG1vZGU6IG5ldmVyIGluaXRpYWxpemVzIGV4dGVybmFsIGFkIFNES3Mgb3Igd2FpdHMgZm9yIG5ldHdvcmsuICovXG4gIGFzeW5jIGluaXQoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgcmV0dXJuO1xuICB9XG5cbiAgLyoqIERpc2FibGVkIGluIG9mZmxpbmUgbW9kZSBzbyBpbnRlcm5ldC1kZXBlbmRlbnQgYWQgZmxvd3MgYXJlIGhpZGRlbi4gKi9cbiAgcHVibGljIGNhblNob3dBZChfc2NyZWVuOiBTY3JlZW5TdGF0ZSk6IGJvb2xlYW4ge1xuICAgIHJldHVybiBmYWxzZTtcbiAgfVxuXG4gIC8qKiBEaXNhYmxlZCBpbiBvZmZsaW5lIG1vZGUuICovXG4gIGFzeW5jIHNob3dSZXdhcmRlZFJldml2ZUFkKF9zY3JlZW46IFNjcmVlblN0YXRlKTogUHJvbWlzZTxSZXdhcmRlZEFkUmVzdWx0PiB7XG4gICAgcmV0dXJuICdkaXNtaXNzZWQnO1xuICB9XG59XG4iLCAiLyoqXG4gKiBAZmlsZW92ZXJ2aWV3IFBsYXRmb3JtIHN0b3JhZ2UsIGF1dG8tc2F2ZSwgYW5kIHRvdWNoLWdhbWVwYWQgaGVscGVycyBmb3JcbiAqIFBpbGxvd2ZvcnQgV2ViIGdhbWVzLlxuICpcbiAqIFdyYXBzIGB3aW5kb3cucGlsbG93Zm9ydD8uc3RvcmFnZWAgKHdpdGggYSBzYWZlIGBsb2NhbFN0b3JhZ2VgIGZhbGxiYWNrIGZvclxuICogbG9jYWwgcGxheXRlc3RzIGFuZCBzdGFuZGFsb25lIHByZXZpZXdzKSBhbmQgYHdpbmRvdy5waWxsb3dmb3J0Py5nYW1lcGFkYFxuICogc28gZ2FtZXMgZG8gbm90IG5lZWQgdG8gcmUtaW1wbGVtZW50IHBlcnNpc3RlbmNlIHBsdW1iaW5nIG9yIHJlYWQgU0RLIGAuZC50c2BcbiAqIGZpbGVzIG9uIGV2ZXJ5IGJ1aWxkLlxuICovXG5cbi8qKiBBIHRvdWNoLWdhbWVwYWQgYnV0dG9uIHNwZWMgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvZ2FtZXBhZC5kLnRzYC4gKi9cbmV4cG9ydCB0eXBlIEdhbWVwYWRCdXR0b24gPSB0cnVlIHwgc3RyaW5nIHwge2xhYmVsOiBzdHJpbmc7IGtleTogc3RyaW5nfTtcblxuLyoqIFRvdWNoLWdhbWVwYWQgY29udHJvbCBsYXlvdXQgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvZ2FtZXBhZC5kLnRzYC4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgR2FtZXBhZENvbnRyb2xzIHtcbiAgZHBhZD86IHRydWUgfCAnYXJyb3dzJyB8ICd3YXNkJztcbiAgYT86IEdhbWVwYWRCdXR0b247XG4gIGI/OiBHYW1lcGFkQnV0dG9uO1xuICB4PzogR2FtZXBhZEJ1dHRvbjtcbiAgeT86IEdhbWVwYWRCdXR0b247XG4gIGxvb2s/OiAoZHg6IG51bWJlciwgZHk6IG51bWJlcikgPT4gdm9pZDtcbiAgem9vbT86IHRydWU7XG59XG5cbi8qKiBPcHRpb25zIGZvciByZWdpc3RlckF1dG9TYXZlKCksIG1hdGNoaW5nIGBwaWxsb3dmb3J0L3N0b3JhZ2UuZC50c2AuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1dG9TYXZlT3B0aW9ucyB7XG4gIC8qKiBQZXJpb2RpYyBzYXZlIGludGVydmFsIGluIG1zIChkZWZhdWx0IDEwMDAwLCBtaW4gMTAwMDsgMCBkaXNhYmxlcykuICovXG4gIGludGVydmFsTXM/OiBudW1iZXI7XG4gIC8qKiBXaGVuIHNldCwgcGVyc2lzdHMgdGhlIGNhbGxiYWNrJ3MgcmV0dXJuIHZhbHVlIHVuZGVyIHRoaXMgc2luZ2xlIGtleS4gKi9cbiAga2V5Pzogc3RyaW5nO1xufVxuXG4vKiogQ2FsbGJhY2sgcGFzc2VkIHRvIHJlZ2lzdGVyQXV0b1NhdmUoKS4gKi9cbmV4cG9ydCB0eXBlIEF1dG9TYXZlQ2FsbGJhY2sgPSAoXG4gIHJlYXNvbjogc3RyaW5nLFxuKSA9PlxuICB8IFJlY29yZDxzdHJpbmcsIHVua25vd24+XG4gIHwgdW5rbm93blxuICB8IHZvaWRcbiAgfCBQcm9taXNlPFJlY29yZDxzdHJpbmcsIHVua25vd24+IHwgdW5rbm93biB8IHZvaWQ+O1xuXG5pbnRlcmZhY2UgUGlsbG93Zm9ydFN0b3JhZ2Uge1xuICBnZXQ8VCA9IHVua25vd24+KGtleTogc3RyaW5nLCBkZWZhdWx0VmFsdWU/OiBUKTogUHJvbWlzZTxUIHwgbnVsbD47XG4gIHNldDxUPihrZXk6IHN0cmluZywgdmFsdWU6IFQpOiBQcm9taXNlPFQ+O1xuICBkZWxldGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPHZvaWQ+O1xuICBvbkF1dG9TYXZlKGNhbGxiYWNrOiBBdXRvU2F2ZUNhbGxiYWNrLCBvcHRpb25zPzogQXV0b1NhdmVPcHRpb25zKTogKCkgPT4gdm9pZDtcbn1cblxuaW50ZXJmYWNlIFBpbGxvd2ZvcnRHbG9iYWwge1xuICBzdG9yYWdlPzogUGlsbG93Zm9ydFN0b3JhZ2U7XG4gIGdhbWVwYWQ/OiB7XG4gICAgc2V0Q29udHJvbHMoY29udHJvbHM6IEdhbWVwYWRDb250cm9scyB8IG51bGwpOiB2b2lkO1xuICB9O1xufVxuXG4vKipcbiAqIE1heCB0aW1lIChtcykgdG8gd2FpdCBmb3IgdGhlIHBhcmVudC1mcmFtZSBzdG9yYWdlIGJyaWRnZSBiZWZvcmUgZmFsbGluZyBiYWNrXG4gKiB0byBgbG9jYWxTdG9yYWdlYC4gUHJldmVudHMgMTVzIGZyZWV6ZXMgd2hlbiBhIGdhbWUgaXMgZW1iZWRkZWQgaW4gYW4gaWZyYW1lXG4gKiB3aXRob3V0IFBpbGxvd2ZvcnQncyBzdG9yYWdlIGhvc3QgKGUuZy4gWmlwbGluZSBTeFMgb3IgQ3Jvd2RQaXgpLlxuICovXG5jb25zdCBIT1NUX1NUT1JBR0VfVElNRU9VVF9NUyA9IDIwMDA7XG5cbi8qKiBTdG9yYWdlIGluc3RhbmNlcyB0aGF0IHRpbWVkIG91dCB3aXRoIG5vIGhvc3QgcmVzcG9uZGVyIChjaXJjdWl0IGJyZWFrZXIpLiAqL1xuY29uc3QgdGltZWRPdXRTdG9yYWdlcyA9IG5ldyBXZWFrU2V0PFBpbGxvd2ZvcnRTdG9yYWdlPigpO1xuXG5mdW5jdGlvbiBnZXRQaWxsb3dmb3J0KCk6IFBpbGxvd2ZvcnRHbG9iYWwgfCB1bmRlZmluZWQge1xuICByZXR1cm4gKGdsb2JhbFRoaXMgYXMge3BpbGxvd2ZvcnQ/OiBQaWxsb3dmb3J0R2xvYmFsfSkucGlsbG93Zm9ydDtcbn1cblxuZnVuY3Rpb24gY2FsbEhvc3RTdG9yYWdlPFQ+KFxuICBzdG9yYWdlOiBQaWxsb3dmb3J0U3RvcmFnZSxcbiAgZm46ICgpID0+IFByb21pc2U8VD4sXG4pOiBQcm9taXNlPFQ+IHtcbiAgaWYgKHRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgcmV0dXJuIFByb21pc2UucmVqZWN0KG5ldyBFcnJvcignSG9zdCBzdG9yYWdlIHRpbWVkIG91dCcpKTtcbiAgfVxuICByZXR1cm4gbmV3IFByb21pc2U8VD4oKHJlc29sdmUsIHJlamVjdCkgPT4ge1xuICAgIGxldCBzZXR0bGVkID0gZmFsc2U7XG4gICAgY29uc3QgdGltZXIgPSBzZXRUaW1lb3V0KCgpID0+IHtcbiAgICAgIGlmIChzZXR0bGVkKSByZXR1cm47XG4gICAgICBzZXR0bGVkID0gdHJ1ZTtcbiAgICAgIHRpbWVkT3V0U3RvcmFnZXMuYWRkKHN0b3JhZ2UpO1xuICAgICAgY29uc29sZS53YXJuKFxuICAgICAgICAnW3dlYi1raXRdIGhvc3Qgc3RvcmFnZSB0aW1lZCBvdXQ7IGZhbGxpbmcgYmFjayB0byBsb2NhbFN0b3JhZ2UgZm9yIHRoaXMgc2Vzc2lvbi4nLFxuICAgICAgKTtcbiAgICAgIHJlamVjdChuZXcgRXJyb3IoJ0hvc3Qgc3RvcmFnZSB0aW1lZCBvdXQnKSk7XG4gICAgfSwgSE9TVF9TVE9SQUdFX1RJTUVPVVRfTVMpO1xuXG4gICAgUHJvbWlzZS5yZXNvbHZlKClcbiAgICAgIC50aGVuKGZuKVxuICAgICAgLnRoZW4oXG4gICAgICAgICh2YWx1ZSkgPT4ge1xuICAgICAgICAgIGNsZWFyVGltZW91dCh0aW1lcik7XG4gICAgICAgICAgaWYgKCFzZXR0bGVkKSB7XG4gICAgICAgICAgICBzZXR0bGVkID0gdHJ1ZTtcbiAgICAgICAgICAgIHJlc29sdmUodmFsdWUpO1xuICAgICAgICAgIH1cbiAgICAgICAgfSxcbiAgICAgICAgKGVycikgPT4ge1xuICAgICAgICAgIGNsZWFyVGltZW91dCh0aW1lcik7XG4gICAgICAgICAgaWYgKCFzZXR0bGVkKSB7XG4gICAgICAgICAgICBzZXR0bGVkID0gdHJ1ZTtcbiAgICAgICAgICAgIHJlamVjdChlcnIpO1xuICAgICAgICAgIH1cbiAgICAgICAgfSxcbiAgICAgICk7XG4gIH0pO1xufVxuXG5mdW5jdGlvbiByZWFkTG9jYWxTdG9yYWdlPFQ+KGtleTogc3RyaW5nLCBkZWZhdWx0VmFsdWU6IFQpOiBUIHtcbiAgdHJ5IHtcbiAgICBjb25zdCByYXcgPSBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8uZ2V0SXRlbShrZXkpO1xuICAgIGlmIChyYXcgPT09IG51bGwgfHwgcmF3ID09PSB1bmRlZmluZWQpIHJldHVybiBkZWZhdWx0VmFsdWU7XG4gICAgcmV0dXJuIEpTT04ucGFyc2UocmF3KSBhcyBUO1xuICB9IGNhdGNoIHtcbiAgICByZXR1cm4gZGVmYXVsdFZhbHVlO1xuICB9XG59XG5cbmZ1bmN0aW9uIHdyaXRlTG9jYWxTdG9yYWdlKGtleTogc3RyaW5nLCB2YWx1ZTogdW5rbm93bik6IHZvaWQge1xuICB0cnkge1xuICAgIGlmICh2YWx1ZSA9PT0gdW5kZWZpbmVkKSB7XG4gICAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8ucmVtb3ZlSXRlbShrZXkpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBjb25zdCBzZXJpYWxpemVkID0gSlNPTi5zdHJpbmdpZnkodmFsdWUpO1xuICAgIGlmIChzZXJpYWxpemVkICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5zZXRJdGVtKGtleSwgc2VyaWFsaXplZCk7XG4gICAgfVxuICB9IGNhdGNoIHtcbiAgICAvLyBPcGFxdWUgYmxvYjogaWZyYW1lcyBhbmQgcXVvdGEgZXJyb3JzIHRocm93OyBpZ25vcmUgc2FmZWx5LlxuICB9XG59XG5cbi8qKlxuICogUmVhZHMgcGVyc2lzdGVkIEpTT04gZm9yIGBrZXlgLCBmYWxsaW5nIGJhY2sgdG8gYGxvY2FsU3RvcmFnZWAgYW5kIHRoZW5cbiAqIGBkZWZhdWx0VmFsdWVgIHdoZW4gbWlzc2luZyBvciB1bnJlYWRhYmxlLlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gbG9hZFN0YXRlPFQ+KGtleTogc3RyaW5nLCBkZWZhdWx0VmFsdWU6IFQpOiBQcm9taXNlPFQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LmdldCkge1xuICAgIHRyeSB7XG4gICAgICBjb25zdCB2YWx1ZSA9IGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PlxuICAgICAgICBzdG9yYWdlLmdldDxUPihrZXksIGRlZmF1bHRWYWx1ZSksXG4gICAgICApO1xuICAgICAgcmV0dXJuIHZhbHVlID09PSBudWxsIHx8IHZhbHVlID09PSB1bmRlZmluZWQgPyBkZWZhdWx0VmFsdWUgOiB2YWx1ZTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHJldHVybiByZWFkTG9jYWxTdG9yYWdlKGtleSwgZGVmYXVsdFZhbHVlKTtcbn1cblxuLyoqXG4gKiBQZXJzaXN0cyBKU09OLXNlcmlhbGl6YWJsZSBgdmFsdWVgIHVuZGVyIGBrZXlgIHZpYSBwbGF0Zm9ybSBzdG9yYWdlLCBmYWxsaW5nXG4gKiBiYWNrIHRvIGBsb2NhbFN0b3JhZ2VgLiBOZXZlciB0aHJvd3Mgb24gc3RvcmFnZSB1bmF2YWlsYWJpbGl0eS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHNhdmVTdGF0ZTxUPihrZXk6IHN0cmluZywgdmFsdWU6IFQpOiBQcm9taXNlPFQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LnNldCkge1xuICAgIHRyeSB7XG4gICAgICByZXR1cm4gYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+IHN0b3JhZ2Uuc2V0KGtleSwgdmFsdWUpKTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHdyaXRlTG9jYWxTdG9yYWdlKGtleSwgdmFsdWUpO1xuICByZXR1cm4gdmFsdWU7XG59XG5cbi8qKiBEZWxldGVzIGBrZXlgIGZyb20gcGxhdGZvcm0gc3RvcmFnZSAob3IgYGxvY2FsU3RvcmFnZWAgZmFsbGJhY2spLiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGRlbGV0ZVN0YXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5kZWxldGUpIHtcbiAgICB0cnkge1xuICAgICAgYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+IHN0b3JhZ2UuZGVsZXRlKGtleSkpO1xuICAgICAgcmV0dXJuO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgdHJ5IHtcbiAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8ucmVtb3ZlSXRlbShrZXkpO1xuICB9IGNhdGNoIHtcbiAgICAvLyBJZ25vcmUgaW4gb3BhcXVlIGlmcmFtZXMuXG4gIH1cbn1cblxuZnVuY3Rpb24gbWlycm9yQXV0b1NhdmVUb0xvY2FsU3RvcmFnZShcbiAgZGF0YTogdW5rbm93bixcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zLFxuKTogdm9pZCB7XG4gIGlmIChkYXRhID09PSB1bmRlZmluZWQgfHwgZGF0YSA9PT0gbnVsbCkgcmV0dXJuO1xuICBpZiAob3B0aW9ucy5rZXkpIHtcbiAgICB3cml0ZUxvY2FsU3RvcmFnZShvcHRpb25zLmtleSwgZGF0YSk7XG4gIH0gZWxzZSBpZiAodHlwZW9mIGRhdGEgPT09ICdvYmplY3QnICYmICFBcnJheS5pc0FycmF5KGRhdGEpKSB7XG4gICAgZm9yIChjb25zdCBbaywgdl0gb2YgT2JqZWN0LmVudHJpZXMoZGF0YSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPikpIHtcbiAgICAgIGlmICh2ICE9PSB1bmRlZmluZWQpIHdyaXRlTG9jYWxTdG9yYWdlKGssIHYpO1xuICAgIH1cbiAgfVxufVxuXG5hc3luYyBmdW5jdGlvbiBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoXG4gIGRhdGE6IHVua25vd24sXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyxcbik6IFByb21pc2U8dm9pZD4ge1xuICBpZiAoZGF0YSA9PT0gdW5kZWZpbmVkIHx8IGRhdGEgPT09IG51bGwpIHJldHVybjtcbiAgaWYgKG9wdGlvbnMua2V5KSB7XG4gICAgYXdhaXQgc2F2ZVN0YXRlKG9wdGlvbnMua2V5LCBkYXRhKTtcbiAgfSBlbHNlIGlmICh0eXBlb2YgZGF0YSA9PT0gJ29iamVjdCcgJiYgIUFycmF5LmlzQXJyYXkoZGF0YSkpIHtcbiAgICBhd2FpdCBQcm9taXNlLmFsbChcbiAgICAgIE9iamVjdC5lbnRyaWVzKGRhdGEgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pXG4gICAgICAgIC5maWx0ZXIoKFssIHZdKSA9PiB2ICE9PSB1bmRlZmluZWQpXG4gICAgICAgIC5tYXAoKFtrLCB2XSkgPT4gc2F2ZVN0YXRlKGssIHYpKSxcbiAgICApO1xuICB9XG59XG5cbi8qKlxuICogUmVnaXN0ZXJzIGFuIGF1dG8tc2F2ZSBjYWxsYmFjayB1c2luZyBgcGlsbG93Zm9ydC5zdG9yYWdlLm9uQXV0b1NhdmVgIHdoZW5cbiAqIGF2YWlsYWJsZSwgb3IgZmFsbHMgYmFjayB0byBgdmlzaWJpbGl0eWNoYW5nZWAsIGBwYWdlaGlkZWAsIGFuZCBhIHBlcmlvZGljXG4gKiB0aW1lciB3cml0aW5nIHRocm91Z2ggYHNhdmVTdGF0ZWAuIFJldHVybnMgYHVuc3Vic2NyaWJlKClgLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcmVnaXN0ZXJBdXRvU2F2ZShcbiAgY2FsbGJhY2s6IEF1dG9TYXZlQ2FsbGJhY2ssXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyA9IHt9LFxuKTogKCkgPT4gdm9pZCB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5vbkF1dG9TYXZlICYmICF0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgIHJldHVybiBzdG9yYWdlLm9uQXV0b1NhdmUoYXN5bmMgKHJlYXNvbikgPT4ge1xuICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IGNhbGxiYWNrKHJlYXNvbik7XG4gICAgICBpZiAodGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICAgICAgYXdhaXQgcGVyc2lzdEF1dG9TYXZlUmVzdWx0KGRhdGEsIG9wdGlvbnMpO1xuICAgICAgICByZXR1cm4gdW5kZWZpbmVkO1xuICAgICAgfVxuICAgICAgLy8gTWlycm9yIHRvIGxvY2FsU3RvcmFnZSAoY2F1Z2h0IG5vLW9wIGluIHJlYWwgUGlsbG93Zm9ydCBnYW1lIGlmcmFtZXMpXG4gICAgICAvLyBzbyBob3N0bGVzcyBpZnJhbWVzIHN0aWxsIHBlcnNpc3QgaWYgbm8gZWFybGllciByZWFkIHRpbWVkIG91dCwgd2hpbGVcbiAgICAgIC8vIHJldHVybmluZyBgZGF0YWAgcHJlc2VydmVzIHN0b3JhZ2UuanMncyBzZXRCYXRjaCArIGZsdXNoSW1tZWRpYXRlLlxuICAgICAgbWlycm9yQXV0b1NhdmVUb0xvY2FsU3RvcmFnZShkYXRhLCBvcHRpb25zKTtcbiAgICAgIHJldHVybiBkYXRhO1xuICAgIH0sIG9wdGlvbnMpO1xuICB9XG5cbiAgbGV0IGRpc3Bvc2VkID0gZmFsc2U7XG4gIGNvbnN0IHJ1biA9IGFzeW5jIChyZWFzb246IHN0cmluZykgPT4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuO1xuICAgIHRyeSB7XG4gICAgICBjb25zdCBkYXRhID0gYXdhaXQgY2FsbGJhY2socmVhc29uKTtcbiAgICAgIGF3YWl0IHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChkYXRhLCBvcHRpb25zKTtcbiAgICB9IGNhdGNoIChlcnJvcikge1xuICAgICAgY29uc29sZS5lcnJvcignW3dlYi1raXRdIGF1dG8tc2F2ZTonLCBlcnJvcik7XG4gICAgfVxuICB9O1xuXG4gIGNvbnN0IGFib3J0ID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICBjb25zdCBsaXN0ZW5lck9wdHMgPSB7c2lnbmFsOiBhYm9ydC5zaWduYWx9O1xuICBjb25zdCBkb2MgPSAoZ2xvYmFsVGhpcyBhcyB7ZG9jdW1lbnQ/OiBEb2N1bWVudH0pLmRvY3VtZW50O1xuICBjb25zdCB3aW4gPSAoZ2xvYmFsVGhpcyBhcyB7d2luZG93PzogV2luZG93fSkud2luZG93O1xuICBkb2M/LmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgJ3Zpc2liaWxpdHljaGFuZ2UnLFxuICAgICgpID0+IHtcbiAgICAgIGlmIChkb2M/LnZpc2liaWxpdHlTdGF0ZSA9PT0gJ2hpZGRlbicpIHZvaWQgcnVuKCd2aXNpYmlsaXR5Y2hhbmdlJyk7XG4gICAgfSxcbiAgICBsaXN0ZW5lck9wdHMsXG4gICk7XG4gIHdpbj8uYWRkRXZlbnRMaXN0ZW5lcigncGFnZWhpZGUnLCAoKSA9PiB2b2lkIHJ1bigncGFnZWhpZGUnKSwgbGlzdGVuZXJPcHRzKTtcblxuICBjb25zdCByYXdJbnRlcnZhbCA9IG9wdGlvbnMuaW50ZXJ2YWxNcyA/PyAxMDAwMDtcbiAgbGV0IHRpbWVyOiBSZXR1cm5UeXBlPHR5cGVvZiBzZXRJbnRlcnZhbD4gfCBudWxsID0gbnVsbDtcbiAgaWYgKE51bWJlci5pc0Zpbml0ZShyYXdJbnRlcnZhbCkgJiYgcmF3SW50ZXJ2YWwgPiAwKSB7XG4gICAgY29uc3QgY2xhbXBlZE1zID0gTWF0aC5tYXgoMTAwMCwgcmF3SW50ZXJ2YWwpO1xuICAgIHRpbWVyID0gc2V0SW50ZXJ2YWwoKCkgPT4gdm9pZCBydW4oJ2ludGVydmFsJyksIGNsYW1wZWRNcyk7XG4gIH1cblxuICByZXR1cm4gKCkgPT4ge1xuICAgIGRpc3Bvc2VkID0gdHJ1ZTtcbiAgICBhYm9ydC5hYm9ydCgpO1xuICAgIGlmICh0aW1lciAhPT0gbnVsbCkgY2xlYXJJbnRlcnZhbCh0aW1lcik7XG4gIH07XG59XG5cbi8qKlxuICogU2hvd3Mgb3IgdXBkYXRlcyB0b3VjaCBjb250cm9scyBvbiBwaG9uZXMsIG9yIGhpZGVzIHRoZW0gd2hlbiBgbnVsbGAuXG4gKiBTYWZlIG5vLW9wIHdoZW4gdGhlIHRvdWNoLWdhbWVwYWQgc2NyaXB0IGlzIG5vdCBsb2FkZWQuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBzZXRUb3VjaENvbnRyb2xzKGNvbnRyb2xzOiBHYW1lcGFkQ29udHJvbHMgfCBudWxsKTogdm9pZCB7XG4gIHRyeSB7XG4gICAgKFxuICAgICAgZ2xvYmFsVGhpcyBhcyB7cGlsbG93Zm9ydD86IFBpbGxvd2ZvcnRHbG9iYWx9XG4gICAgKS5waWxsb3dmb3J0Py5nYW1lcGFkPy5zZXRDb250cm9scyhjb250cm9scyk7XG4gIH0gY2F0Y2gge1xuICAgIC8vIElnbm9yZSBpZiB0b3VjaC1nYW1lcGFkIGhvc3Qgc2NyaXB0IGlzIHVuYXZhaWxhYmxlLlxuICB9XG59XG4iLCAiLyoqXG4gKiBAZmlsZW92ZXJ2aWV3IEVuZ2luZS1hZ25vc3RpYyBXZWIgQXVkaW8gcGx1bWJpbmcgZm9yIFBpbGxvd2ZvcnQgV2ViIGdhbWVzLlxuICpcbiAqIEhhbmRsZXMgZmlyc3QtZ2VzdHVyZSBBdWRpb0NvbnRleHQgdW5sb2NrLCBpZnJhbWUtc2FmZSBgZmV0Y2goc3RyaW5nKWAgYXVkaW9cbiAqIGxvYWRpbmcsIGxvb3BpbmcgQkdNIHdpdGggY3Jvc3NmYWRlL3N0b3AsIHJhdGUtbGltaXRlZCBvbmUtc2hvdCBTRlgsIHZvbHVtZVxuICogYnVzZXMsIGFuZCBvcHRpb25hbCBtdXRlIHBlcnNpc3RlbmNlLiBDb250YWlucyBubyBwcmVzZXQgc291bmRzOyBleHBvc2VzXG4gKiBgY29udGV4dGAgYW5kIGBzZnhHYWluYC9gYmdtR2FpbmAgc28gZ2FtZXMgd2l0aCBjdXN0b20gV2ViIEF1ZGlvIHN5bnRocyBjYW5cbiAqIGNvbm5lY3QgaW50byB0aGUgc2FtZSB1bmxvY2tlZCwgbXV0ZS1hd2FyZSBidXMuXG4gKi9cblxuaW1wb3J0IHtsb2FkU3RhdGUsIHNhdmVTdGF0ZX0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybSc7XG5cbi8qKiBPcHRpb25zIGZvciBjcmVhdGVBdWRpbygpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdWRpb09wdGlvbnMge1xuICAvKiogSW5pdGlhbCBCR00gYnVzIGdhaW4gaW4gWzAsIDFdLiBEZWZhdWx0IDAuNS4gKi9cbiAgYmdtVm9sdW1lPzogbnVtYmVyO1xuICAvKiogSW5pdGlhbCBTRlggYnVzIGdhaW4gaW4gWzAsIDFdLiBEZWZhdWx0IDAuOC4gKi9cbiAgc2Z4Vm9sdW1lPzogbnVtYmVyO1xuICAvKiogSW5pdGlhbCBtdXRlIHN0YXRlIChvdmVycmlkZGVuIGlmIGBtdXRlU3RvcmFnZUtleWAgaGFzIGEgc2F2ZWQgdmFsdWUpLiAqL1xuICBtdXRlZD86IGJvb2xlYW47XG4gIC8qKiBXaGVuIHNldCwgbG9hZHMgYW5kIHBlcnNpc3RzIHRoZSBtdXRlIGJvb2xlYW4gdW5kZXIgdGhpcyBzdG9yYWdlIGtleS4gKi9cbiAgbXV0ZVN0b3JhZ2VLZXk/OiBzdHJpbmc7XG4gIC8qKiBEZWZhdWx0IG1pbmltdW0gbXMgYmV0d2VlbiBpZGVudGljYWwgU0ZYIHBsYXlzLiBEZWZhdWx0IDQwLiAqL1xuICBkZWZhdWx0U2Z4TWluR2FwTXM/OiBudW1iZXI7XG4gIC8qKiBUZXN0IGhvb2sgZm9yIHN1cHBseWluZyBhIGZha2UgQXVkaW9Db250ZXh0LiAqL1xuICBjcmVhdGVDb250ZXh0PzogKCkgPT4gQXVkaW9Db250ZXh0O1xuICAvKiogVGVzdCBob29rIGZvciB0aGUgbW9ub3RvbmljIGNsb2NrIChtcykuIERlZmF1bHRzIHRvIGBwZXJmb3JtYW5jZS5ub3dgLiAqL1xuICBub3c/OiAoKSA9PiBudW1iZXI7XG59XG5cbi8qKiBPcHRpb25zIGZvciBwbGF5QmdtKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEJnbVBsYXlPcHRpb25zIHtcbiAgbG9vcD86IGJvb2xlYW47XG4gIC8qKiBQZXItdHJhY2sgZ2FpbiBtdWx0aXBsaWVyIGluIFswLCAxXS4gRGVmYXVsdCAxLiAqL1xuICB2b2x1bWU/OiBudW1iZXI7XG4gIC8qKiBPcHRpb25hbCBmYWRlLWluL291dCBkdXJhdGlvbiBpbiBtcy4gRGVmYXVsdCAwLiAqL1xuICBmYWRlTXM/OiBudW1iZXI7XG59XG5cbi8qKiBPcHRpb25zIGZvciBwbGF5U2Z4KCkuICovXG5leHBvcnQgaW50ZXJmYWNlIFNmeFBsYXlPcHRpb25zIHtcbiAgLyoqIFBlci1wbGF5IGdhaW4gbXVsdGlwbGllciBpbiBbMCwgMV0uIERlZmF1bHQgMS4gKi9cbiAgdm9sdW1lPzogbnVtYmVyO1xuICAvKiogQmFzZSBwbGF5YmFjayByYXRlLiBEZWZhdWx0IDEuICovXG4gIHJhdGU/OiBudW1iZXI7XG4gIC8qKiBSYW5kb20gXHUwMEIxIHBsYXliYWNrIHJhdGUgc3ByZWFkIChlLmcuIDAuMDggXHUyMTkyIFtyYXRlLTAuMDgsIHJhdGUrMC4wOF0pLiAqL1xuICBqaXR0ZXI/OiBudW1iZXI7XG4gIC8qKiBNaW5pbXVtIG1zIGJldHdlZW4gcGxheXMgb2YgdGhlIHNhbWUga2V5LiBEZWZhdWx0cyB0byBgZGVmYXVsdFNmeE1pbkdhcE1zYC4gKi9cbiAgbWluR2FwTXM/OiBudW1iZXI7XG59XG5cbi8qKiBIYW5kbGUgcmV0dXJuZWQgYnkgY3JlYXRlQXVkaW8oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXVkaW9NYW5hZ2VyIHtcbiAgLyoqIFVubG9ja2VkIEF1ZGlvQ29udGV4dCAobnVsbCBiZWZvcmUgZmlyc3QgdW5sb2NrIG9yIHdoZW4gdW5zdXBwb3J0ZWQpLiAqL1xuICByZWFkb25seSBjb250ZXh0OiBBdWRpb0NvbnRleHQgfCBudWxsO1xuICAvKiogQkdNIGdhaW4gYnVzIGZvciBjdXN0b20gcm91dGluZy4gKi9cbiAgcmVhZG9ubHkgYmdtR2FpbjogR2Fpbk5vZGUgfCBudWxsO1xuICAvKiogU0ZYIGdhaW4gYnVzIGZvciBjdXN0b20gV2ViIEF1ZGlvIHN5bnRocy4gKi9cbiAgcmVhZG9ubHkgc2Z4R2FpbjogR2Fpbk5vZGUgfCBudWxsO1xuICAvKiogTGF6aWx5IGNyZWF0ZXMgYW5kIHJlc3VtZXMgdGhlIEF1ZGlvQ29udGV4dDsgc2FmZSB0byBjYWxsIHJlcGVhdGVkbHkuICovXG4gIHVubG9jaygpOiBQcm9taXNlPHZvaWQ+O1xuICAvKiogUHJlbG9hZHMgbmFtZWQgYXVkaW8gVVJMcyBpbiBwYXJhbGxlbDsgbmV2ZXIgcmVqZWN0cyBvbiBtaXNzaW5nIGZpbGVzLiAqL1xuICBsb2FkKFxuICAgIHRyYWNrczogUmVjb3JkPHN0cmluZywgc3RyaW5nIHwgVVJMPixcbiAgKTogUHJvbWlzZTx7bG9hZGVkOiBzdHJpbmdbXTsgZmFpbGVkOiBzdHJpbmdbXX0+O1xuICAvKiogUGxheXMgYSBwcmVsb2FkZWQga2V5IG9yIFVSTCBhcyBsb29waW5nIEJHTS4gKi9cbiAgcGxheUJnbShrZXlPclVybDogc3RyaW5nLCBvcHRpb25zPzogQmdtUGxheU9wdGlvbnMpOiB2b2lkO1xuICAvKiogU3RvcHMgYWN0aXZlIEJHTSAod2l0aCBvcHRpb25hbCBmYWRlLW91dCBpbiBtcykuICovXG4gIHN0b3BCZ20oZmFkZU1zPzogbnVtYmVyKTogdm9pZDtcbiAgLyoqIFBsYXlzIGEgcHJlbG9hZGVkIGtleSBvciBVUkwgYXMgYSBvbmUtc2hvdCBTRlguICovXG4gIHBsYXlTZngoa2V5T3JVcmw6IHN0cmluZywgb3B0aW9ucz86IFNmeFBsYXlPcHRpb25zKTogdm9pZDtcbiAgc2V0TXV0ZWQobXV0ZWQ6IGJvb2xlYW4pOiB2b2lkO1xuICB0b2dnbGVNdXRlKCk6IGJvb2xlYW47XG4gIGlzTXV0ZWQoKTogYm9vbGVhbjtcbiAgc2V0QmdtVm9sdW1lKHZvbHVtZTogbnVtYmVyKTogdm9pZDtcbiAgc2V0U2Z4Vm9sdW1lKHZvbHVtZTogbnVtYmVyKTogdm9pZDtcbiAgLyoqIFN0b3BzIGF1ZGlvLCByZW1vdmVzIGdlc3R1cmUgbGlzdGVuZXJzLCBhbmQgY2xvc2VzIHRoZSBBdWRpb0NvbnRleHQuICovXG4gIGRpc3Bvc2UoKTogdm9pZDtcbn1cblxuZnVuY3Rpb24gY2xhbXAwMSh2OiBudW1iZXIpOiBudW1iZXIge1xuICByZXR1cm4gTnVtYmVyLmlzRmluaXRlKHYpID8gTWF0aC5taW4oMSwgTWF0aC5tYXgoMCwgdikpIDogMDtcbn1cblxuYXN5bmMgZnVuY3Rpb24gcmVhZFNhdmVkTXV0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8Ym9vbGVhbiB8IG51bGw+IHtcbiAgY29uc3QgdmFsID0gYXdhaXQgbG9hZFN0YXRlPGJvb2xlYW4gfCBudWxsPihrZXksIG51bGwpO1xuICByZXR1cm4gdHlwZW9mIHZhbCA9PT0gJ2Jvb2xlYW4nID8gdmFsIDogbnVsbDtcbn1cblxuZnVuY3Rpb24gd3JpdGVTYXZlZE11dGUoa2V5OiBzdHJpbmcsIG11dGVkOiBib29sZWFuKTogdm9pZCB7XG4gIHZvaWQgc2F2ZVN0YXRlKGtleSwgbXV0ZWQpO1xufVxuXG4vKiogQ3JlYXRlcyBhbiBlbmdpbmUtYWdub3N0aWMgV2ViIEF1ZGlvIG1hbmFnZXIgd2l0aCBhdXRvbWF0aWMgZ2VzdHVyZSB1bmxvY2suICovXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlQXVkaW8ob3B0aW9uczogQXVkaW9PcHRpb25zID0ge30pOiBBdWRpb01hbmFnZXIge1xuICBsZXQgYmdtVm9sdW1lID0gY2xhbXAwMShvcHRpb25zLmJnbVZvbHVtZSA/PyAwLjUpO1xuICBsZXQgc2Z4Vm9sdW1lID0gY2xhbXAwMShvcHRpb25zLnNmeFZvbHVtZSA/PyAwLjgpO1xuICBsZXQgbXV0ZWQgPSBCb29sZWFuKG9wdGlvbnMubXV0ZWQgPz8gZmFsc2UpO1xuICBjb25zdCBtdXRlU3RvcmFnZUtleSA9IG9wdGlvbnMubXV0ZVN0b3JhZ2VLZXk7XG4gIGNvbnN0IGRlZmF1bHRTZnhNaW5HYXBNcyA9IE1hdGgubWF4KDAsIG9wdGlvbnMuZGVmYXVsdFNmeE1pbkdhcE1zID8/IDQwKTtcbiAgY29uc3Qgbm93ID0gb3B0aW9ucy5ub3cgPz8gKCgpID0+IHBlcmZvcm1hbmNlLm5vdygpKTtcblxuICBsZXQgY3R4OiBBdWRpb0NvbnRleHQgfCBudWxsID0gbnVsbDtcbiAgbGV0IG1hc3RlckdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBiZ21HYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgc2Z4R2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IGRpc3Bvc2VkID0gZmFsc2U7XG4gIGxldCBtdXRlRXhwbGljaXRseVNldCA9IGZhbHNlO1xuXG4gIGNvbnN0IHJhd0J5dGVzID0gbmV3IE1hcDxzdHJpbmcsIEFycmF5QnVmZmVyPigpO1xuICBjb25zdCBkZWNvZGVkID0gbmV3IE1hcDxzdHJpbmcsIEF1ZGlvQnVmZmVyPigpO1xuICBjb25zdCBwZW5kaW5nTG9hZHMgPSBuZXcgTWFwPHN0cmluZywgUHJvbWlzZTx2b2lkPj4oKTtcbiAgY29uc3QgcmVnaXN0ZXJlZEtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgY29uc3QgcGVuZGluZ0RlY29kZXMgPSBuZXcgTWFwPHN0cmluZywgUHJvbWlzZTxBdWRpb0J1ZmZlciB8IG51bGw+PigpO1xuICBjb25zdCBsYXN0U2Z4QXQgPSBuZXcgTWFwPHN0cmluZywgbnVtYmVyPigpO1xuXG4gIGxldCBjdXJyZW50QmdtOiB7XG4gICAga2V5OiBzdHJpbmc7XG4gICAgc291cmNlOiBBdWRpb0J1ZmZlclNvdXJjZU5vZGU7XG4gICAgZ2FpbjogR2Fpbk5vZGU7XG4gIH0gfCBudWxsID0gbnVsbDtcbiAgbGV0IHBlbmRpbmdCZ206IHtrZXk6IHN0cmluZzsgb3B0czogQmdtUGxheU9wdGlvbnN9IHwgbnVsbCA9IG51bGw7XG4gIGxldCBsb2FkaW5nQmdtS2V5OiBzdHJpbmcgfCBudWxsID0gbnVsbDtcbiAgbGV0IGJnbUdlbmVyYXRpb24gPSAwO1xuXG4gIGlmIChtdXRlU3RvcmFnZUtleSkge1xuICAgIHZvaWQgcmVhZFNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSkudGhlbigoc2F2ZWQpID0+IHtcbiAgICAgIGlmICghZGlzcG9zZWQgJiYgIW11dGVFeHBsaWNpdGx5U2V0ICYmIHNhdmVkICE9PSBudWxsKSB7XG4gICAgICAgIG11dGVkID0gc2F2ZWQ7XG4gICAgICAgIHN5bmNHYWlucygpO1xuICAgICAgfVxuICAgIH0pO1xuICB9XG5cbiAgZnVuY3Rpb24gc3luY0dhaW5zKCk6IHZvaWQge1xuICAgIGlmIChtYXN0ZXJHYWluKSBtYXN0ZXJHYWluLmdhaW4udmFsdWUgPSBtdXRlZCA/IDAgOiAxO1xuICAgIGlmIChiZ21HYWluKSBiZ21HYWluLmdhaW4udmFsdWUgPSBiZ21Wb2x1bWU7XG4gICAgaWYgKHNmeEdhaW4pIHNmeEdhaW4uZ2Fpbi52YWx1ZSA9IHNmeFZvbHVtZTtcbiAgfVxuXG4gIGZ1bmN0aW9uIGVuc3VyZUNvbnRleHQoKTogQXVkaW9Db250ZXh0IHwgbnVsbCB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICBpZiAoY3R4KSByZXR1cm4gY3R4O1xuICAgIGNvbnN0IGN0b3IgPVxuICAgICAgb3B0aW9ucy5jcmVhdGVDb250ZXh0ID8/XG4gICAgICAoKCkgPT4ge1xuICAgICAgICBjb25zdCBBdWRpb0N0eCA9XG4gICAgICAgICAgZ2xvYmFsVGhpcy5BdWRpb0NvbnRleHQgPz9cbiAgICAgICAgICAoZ2xvYmFsVGhpcyBhcyB7d2Via2l0QXVkaW9Db250ZXh0PzogdHlwZW9mIEF1ZGlvQ29udGV4dH0pXG4gICAgICAgICAgICAud2Via2l0QXVkaW9Db250ZXh0O1xuICAgICAgICBpZiAoIUF1ZGlvQ3R4KSB0aHJvdyBuZXcgRXJyb3IoJ0F1ZGlvQ29udGV4dCB1bmF2YWlsYWJsZScpO1xuICAgICAgICByZXR1cm4gbmV3IEF1ZGlvQ3R4KCk7XG4gICAgICB9KTtcbiAgICB0cnkge1xuICAgICAgY3R4ID0gY3RvcigpO1xuICAgICAgbWFzdGVyR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBiZ21HYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIHNmeEdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgYmdtR2Fpbi5jb25uZWN0KG1hc3RlckdhaW4pO1xuICAgICAgc2Z4R2Fpbi5jb25uZWN0KG1hc3RlckdhaW4pO1xuICAgICAgbWFzdGVyR2Fpbi5jb25uZWN0KGN0eC5kZXN0aW5hdGlvbik7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIHJldHVybiBjdHg7XG4gICAgfSBjYXRjaCB7XG4gICAgICBjdHggPSBudWxsO1xuICAgICAgcmV0dXJuIG51bGw7XG4gICAgfVxuICB9XG5cbiAgYXN5bmMgZnVuY3Rpb24gZmV0Y2hCeXRlcyh1cmw6IHN0cmluZyB8IFVSTCk6IFByb21pc2U8QXJyYXlCdWZmZXIgfCBudWxsPiB7XG4gICAgdHJ5IHtcbiAgICAgIC8vIFBsYWluIHN0cmluZyBmZXRjaCgpIHdvcmtzIGluc2lkZSB0aGUgYmxvYjogcHJldmlldyBpZnJhbWUgYnJpZGdlLlxuICAgICAgY29uc3QgcmVzID0gYXdhaXQgZmV0Y2goU3RyaW5nKHVybCkpO1xuICAgICAgaWYgKCFyZXMub2spIHJldHVybiBudWxsO1xuICAgICAgcmV0dXJuIGF3YWl0IHJlcy5hcnJheUJ1ZmZlcigpO1xuICAgIH0gY2F0Y2gge1xuICAgICAgcmV0dXJuIG51bGw7XG4gICAgfVxuICB9XG5cbiAgYXN5bmMgZnVuY3Rpb24gcmVzb2x2ZUJ1ZmZlcihrZXlPclVybDogc3RyaW5nKTogUHJvbWlzZTxBdWRpb0J1ZmZlciB8IG51bGw+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgIGNvbnN0IGNhY2hlZCA9IGRlY29kZWQuZ2V0KGtleU9yVXJsKTtcbiAgICBpZiAoY2FjaGVkKSByZXR1cm4gY2FjaGVkO1xuICAgIGNvbnN0IGluZmxpZ2h0ID0gcGVuZGluZ0RlY29kZXMuZ2V0KGtleU9yVXJsKTtcbiAgICBpZiAoaW5mbGlnaHQpIHJldHVybiBpbmZsaWdodDtcblxuICAgIGNvbnN0IHRhc2sgPSAoYXN5bmMgKCkgPT4ge1xuICAgICAgdHJ5IHtcbiAgICAgICAgY29uc3QgcGVuZGluZ0xvYWQgPSBwZW5kaW5nTG9hZHMuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgaWYgKHBlbmRpbmdMb2FkKSB7XG4gICAgICAgICAgYXdhaXQgcGVuZGluZ0xvYWQ7XG4gICAgICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBjb25zdCBhZnRlckxvYWQgPSBkZWNvZGVkLmdldChrZXlPclVybCk7XG4gICAgICAgICAgaWYgKGFmdGVyTG9hZCkgcmV0dXJuIGFmdGVyTG9hZDtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICAgICAgaWYgKCFhdWRpb0N0eCkgcmV0dXJuIG51bGw7XG4gICAgICAgIGxldCBieXRlcyA9IHJhd0J5dGVzLmdldChrZXlPclVybCk7XG4gICAgICAgIGlmICghYnl0ZXMpIHtcbiAgICAgICAgICBpZiAocmVnaXN0ZXJlZEtleXMuaGFzKGtleU9yVXJsKSkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgY29uc3QgZmV0Y2hlZCA9IGF3YWl0IGZldGNoQnl0ZXMoa2V5T3JVcmwpO1xuICAgICAgICAgIGlmICghZmV0Y2hlZCB8fCBkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgYnl0ZXMgPSBmZXRjaGVkO1xuICAgICAgICB9XG4gICAgICAgIC8vIFNsaWNlIHNvIGRlY29kZUF1ZGlvRGF0YSBkZXRhY2hpbmcgdGhlIGJ1ZmZlciBkb2VzIG5vdCBjb3JydXB0IGNhY2hlLlxuICAgICAgICBjb25zdCBidWYgPSBhd2FpdCBhdWRpb0N0eC5kZWNvZGVBdWRpb0RhdGEoYnl0ZXMuc2xpY2UoMCkpO1xuICAgICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICByYXdCeXRlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgICBkZWNvZGVkLnNldChrZXlPclVybCwgYnVmKTtcbiAgICAgICAgcmV0dXJuIGJ1ZjtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICByYXdCeXRlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgICByZXR1cm4gbnVsbDtcbiAgICAgIH0gZmluYWxseSB7XG4gICAgICAgIHBlbmRpbmdEZWNvZGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICB9XG4gICAgfSkoKTtcbiAgICBwZW5kaW5nRGVjb2Rlcy5zZXQoa2V5T3JVcmwsIHRhc2spO1xuICAgIHJldHVybiB0YXNrO1xuICB9XG5cbiAgZnVuY3Rpb24gc3RvcEJnbShmYWRlTXMgPSAwKTogdm9pZCB7XG4gICAgYmdtR2VuZXJhdGlvbisrO1xuICAgIHBlbmRpbmdCZ20gPSBudWxsO1xuICAgIGxvYWRpbmdCZ21LZXkgPSBudWxsO1xuICAgIGlmICghY3VycmVudEJnbSkgcmV0dXJuO1xuICAgIGNvbnN0IGFjdGl2ZSA9IGN1cnJlbnRCZ207XG4gICAgY3VycmVudEJnbSA9IG51bGw7XG4gICAgdHJ5IHtcbiAgICAgIGlmIChmYWRlTXMgPiAwICYmIGN0eCAmJiBhY3RpdmUuZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKSB7XG4gICAgICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4uY2FuY2VsU2NoZWR1bGVkVmFsdWVzPy4odCk7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4uc2V0VmFsdWVBdFRpbWU/LihhY3RpdmUuZ2Fpbi5nYWluLnZhbHVlLCB0KTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLCB0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICAgIGFjdGl2ZS5zb3VyY2Uuc3RvcCh0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBhY3RpdmUuc291cmNlLnN0b3AoKTtcbiAgICAgIH1cbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIFNvdXJjZSBtYXkgYWxyZWFkeSBoYXZlIGVuZGVkLlxuICAgIH1cbiAgfVxuXG4gIGZ1bmN0aW9uIHN0YXJ0QmdtTm93KGtleTogc3RyaW5nLCBvcHRzOiBCZ21QbGF5T3B0aW9ucywgZ2VuOiBudW1iZXIpOiB2b2lkIHtcbiAgICBsb2FkaW5nQmdtS2V5ID0ga2V5O1xuICAgIHZvaWQgcmVzb2x2ZUJ1ZmZlcihrZXkpLnRoZW4oKGJ1ZmZlcikgPT4ge1xuICAgICAgaWYgKGdlbiA9PT0gYmdtR2VuZXJhdGlvbiAmJiBsb2FkaW5nQmdtS2V5ID09PSBrZXkpIHtcbiAgICAgICAgbG9hZGluZ0JnbUtleSA9IG51bGw7XG4gICAgICB9XG4gICAgICBpZiAoZGlzcG9zZWQgfHwgZ2VuICE9PSBiZ21HZW5lcmF0aW9uIHx8ICFidWZmZXIgfHwgIWN0eCB8fCAhYmdtR2Fpbikge1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBpZiAoY3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgICBwZW5kaW5nQmdtID0ge2tleSwgb3B0c307XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGNvbnN0IHNvdXJjZSA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgY29uc3QgdGFyZ2V0Vm9sID0gY2xhbXAwMShvcHRzLnZvbHVtZSA/PyAxKTtcbiAgICAgIHNvdXJjZS5idWZmZXIgPSBidWZmZXI7XG4gICAgICBzb3VyY2UubG9vcCA9IG9wdHMubG9vcCA/PyB0cnVlO1xuICAgICAgc291cmNlLmNvbm5lY3QoZ2Fpbik7XG4gICAgICBnYWluLmNvbm5lY3QoYmdtR2Fpbik7XG4gICAgICBjb25zdCBmYWRlTXMgPSBNYXRoLm1heCgwLCBvcHRzLmZhZGVNcyA/PyAwKTtcbiAgICAgIGlmIChmYWRlTXMgPiAwICYmIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSkge1xuICAgICAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuICAgICAgICBnYWluLmdhaW4uc2V0VmFsdWVBdFRpbWU/LigwLCB0KTtcbiAgICAgICAgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKHRhcmdldFZvbCwgdCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgZ2Fpbi5nYWluLnZhbHVlID0gdGFyZ2V0Vm9sO1xuICAgICAgfVxuICAgICAgc291cmNlLm9uZW5kZWQgPSAoKSA9PiB7XG4gICAgICAgIGlmIChjdXJyZW50QmdtPy5zb3VyY2UgPT09IHNvdXJjZSkge1xuICAgICAgICAgIGN1cnJlbnRCZ20gPSBudWxsO1xuICAgICAgICB9XG4gICAgICB9O1xuICAgICAgc291cmNlLnN0YXJ0KCk7XG4gICAgICBjdXJyZW50QmdtID0ge2tleSwgc291cmNlLCBnYWlufTtcbiAgICB9KTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHBsYXlCZ20oa2V5T3JVcmw6IHN0cmluZywgb3B0czogQmdtUGxheU9wdGlvbnMgPSB7fSk6IHZvaWQge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuO1xuICAgIGlmIChjdXJyZW50QmdtPy5rZXkgPT09IGtleU9yVXJsIHx8IGxvYWRpbmdCZ21LZXkgPT09IGtleU9yVXJsKSByZXR1cm47XG4gICAgc3RvcEJnbShvcHRzLmZhZGVNcyA/PyAwKTtcbiAgICBjb25zdCBnZW4gPSArK2JnbUdlbmVyYXRpb247XG4gICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgaWYgKCFhdWRpb0N0eCB8fCBhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgIHBlbmRpbmdCZ20gPSB7a2V5OiBrZXlPclVybCwgb3B0c307XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIHN0YXJ0QmdtTm93KGtleU9yVXJsLCBvcHRzLCBnZW4pO1xuICB9XG5cbiAgYXN5bmMgZnVuY3Rpb24gdW5sb2NrKCk6IFByb21pc2U8dm9pZD4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuO1xuICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgIGlmICghYXVkaW9DdHgpIHJldHVybjtcbiAgICBpZiAoYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICB0cnkge1xuICAgICAgICBhd2FpdCBhdWRpb0N0eC5yZXN1bWUoKTtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChhdWRpb0N0eC5zdGF0ZSA9PT0gJ3J1bm5pbmcnKSB7XG4gICAgICBhYm9ydC5hYm9ydCgpO1xuICAgICAgaWYgKHBlbmRpbmdCZ20gJiYgIWRpc3Bvc2VkKSB7XG4gICAgICAgIGNvbnN0IHtrZXksIG9wdHN9ID0gcGVuZGluZ0JnbTtcbiAgICAgICAgcGVuZGluZ0JnbSA9IG51bGw7XG4gICAgICAgIHN0YXJ0QmdtTm93KGtleSwgb3B0cywgYmdtR2VuZXJhdGlvbik7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgY29uc3QgYWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gIGNvbnN0IHdpbiA9IChnbG9iYWxUaGlzIGFzIHt3aW5kb3c/OiBXaW5kb3d9KS53aW5kb3c7XG4gIGlmICh3aW4/LmFkZEV2ZW50TGlzdGVuZXIpIHtcbiAgICBjb25zdCBvbkdlc3R1cmUgPSAoKSA9PiB7XG4gICAgICB2b2lkIHVubG9jaygpO1xuICAgIH07XG4gICAgd2luLmFkZEV2ZW50TGlzdGVuZXIoJ3BvaW50ZXJkb3duJywgb25HZXN0dXJlLCB7c2lnbmFsOiBhYm9ydC5zaWduYWx9KTtcbiAgICB3aW4uYWRkRXZlbnRMaXN0ZW5lcigna2V5ZG93bicsIG9uR2VzdHVyZSwge3NpZ25hbDogYWJvcnQuc2lnbmFsfSk7XG4gIH1cblxuICByZXR1cm4ge1xuICAgIGdldCBjb250ZXh0KCkge1xuICAgICAgcmV0dXJuIGN0eDtcbiAgICB9LFxuICAgIGdldCBiZ21HYWluKCkge1xuICAgICAgcmV0dXJuIGJnbUdhaW47XG4gICAgfSxcbiAgICBnZXQgc2Z4R2FpbigpIHtcbiAgICAgIHJldHVybiBzZnhHYWluO1xuICAgIH0sXG4gICAgdW5sb2NrLFxuICAgIGFzeW5jIGxvYWQodHJhY2tzKSB7XG4gICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiB7bG9hZGVkOiBbXSwgZmFpbGVkOiBPYmplY3Qua2V5cyh0cmFja3MpfTtcbiAgICAgIGNvbnN0IGxvYWRlZDogc3RyaW5nW10gPSBbXTtcbiAgICAgIGNvbnN0IGZhaWxlZDogc3RyaW5nW10gPSBbXTtcbiAgICAgIGF3YWl0IFByb21pc2UuYWxsKFxuICAgICAgICBPYmplY3QuZW50cmllcyh0cmFja3MpLm1hcCgoW2tleSwgdXJsXSkgPT4ge1xuICAgICAgICAgIHJlZ2lzdGVyZWRLZXlzLmFkZChrZXkpO1xuICAgICAgICAgIGNvbnN0IHRhc2sgPSAoYXN5bmMgKCkgPT4ge1xuICAgICAgICAgICAgY29uc3QgYnl0ZXMgPSBhd2FpdCBmZXRjaEJ5dGVzKHVybCk7XG4gICAgICAgICAgICBpZiAoIWJ5dGVzIHx8IGRpc3Bvc2VkKSB7XG4gICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmIChjdHgpIHtcbiAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBjb25zdCBidWYgPSBhd2FpdCBjdHguZGVjb2RlQXVkaW9EYXRhKGJ5dGVzLnNsaWNlKDApKTtcbiAgICAgICAgICAgICAgICBpZiAoZGlzcG9zZWQpIHtcbiAgICAgICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGRlY29kZWQuc2V0KGtleSwgYnVmKTtcbiAgICAgICAgICAgICAgICBsb2FkZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJhd0J5dGVzLnNldChrZXksIGJ5dGVzKTtcbiAgICAgICAgICAgIGxvYWRlZC5wdXNoKGtleSk7XG4gICAgICAgICAgfSkoKTtcbiAgICAgICAgICBjb25zdCB0cmFja2VkID0gdGFzay5maW5hbGx5KCgpID0+IHtcbiAgICAgICAgICAgIGlmIChwZW5kaW5nTG9hZHMuZ2V0KGtleSkgPT09IHRyYWNrZWQpIHtcbiAgICAgICAgICAgICAgcGVuZGluZ0xvYWRzLmRlbGV0ZShrZXkpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH0pO1xuICAgICAgICAgIHBlbmRpbmdMb2Fkcy5zZXQoa2V5LCB0cmFja2VkKTtcbiAgICAgICAgICByZXR1cm4gdHJhY2tlZDtcbiAgICAgICAgfSksXG4gICAgICApO1xuICAgICAgcmV0dXJuIHtsb2FkZWQsIGZhaWxlZH07XG4gICAgfSxcbiAgICBwbGF5QmdtLFxuICAgIHN0b3BCZ20sXG4gICAgcGxheVNmeChrZXlPclVybCwgb3B0cyA9IHt9KSB7XG4gICAgICBpZiAoZGlzcG9zZWQgfHwgbXV0ZWQpIHJldHVybjtcbiAgICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgICAgaWYgKCFhdWRpb0N0eCB8fCBhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcgfHwgIXNmeEdhaW4pIHJldHVybjtcbiAgICAgIGNvbnN0IG1pbkdhcCA9IG9wdHMubWluR2FwTXMgPz8gZGVmYXVsdFNmeE1pbkdhcE1zO1xuICAgICAgY29uc3QgdCA9IG5vdygpO1xuICAgICAgY29uc3QgcHJldiA9IGxhc3RTZnhBdC5nZXQoa2V5T3JVcmwpO1xuICAgICAgaWYgKG1pbkdhcCA+IDAgJiYgcHJldiAhPT0gdW5kZWZpbmVkICYmIHQgLSBwcmV2IDwgbWluR2FwKSByZXR1cm47XG4gICAgICBsYXN0U2Z4QXQuc2V0KGtleU9yVXJsLCB0KTtcblxuICAgICAgdm9pZCByZXNvbHZlQnVmZmVyKGtleU9yVXJsKS50aGVuKChidWZmZXIpID0+IHtcbiAgICAgICAgaWYgKGRpc3Bvc2VkIHx8IG11dGVkIHx8ICFidWZmZXIgfHwgIWN0eCB8fCAhc2Z4R2FpbikgcmV0dXJuO1xuICAgICAgICBjb25zdCBzb3VyY2UgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgICBzb3VyY2UuYnVmZmVyID0gYnVmZmVyO1xuICAgICAgICBjb25zdCBiYXNlUmF0ZSA9IG9wdHMucmF0ZSA/PyAxO1xuICAgICAgICBjb25zdCBqaXR0ZXIgPSBvcHRzLmppdHRlciA/PyAwO1xuICAgICAgICBpZiAoc291cmNlLnBsYXliYWNrUmF0ZSkge1xuICAgICAgICAgIHNvdXJjZS5wbGF5YmFja1JhdGUudmFsdWUgPVxuICAgICAgICAgICAgaml0dGVyID4gMFxuICAgICAgICAgICAgICA/IE1hdGgubWF4KDAuMjUsIGJhc2VSYXRlICsgKE1hdGgucmFuZG9tKCkgKiAyIC0gMSkgKiBqaXR0ZXIpXG4gICAgICAgICAgICAgIDogYmFzZVJhdGU7XG4gICAgICAgIH1cbiAgICAgICAgZ2Fpbi5nYWluLnZhbHVlID0gY2xhbXAwMShvcHRzLnZvbHVtZSA/PyAxKTtcbiAgICAgICAgc291cmNlLmNvbm5lY3QoZ2Fpbik7XG4gICAgICAgIGdhaW4uY29ubmVjdChzZnhHYWluKTtcbiAgICAgICAgc291cmNlLnN0YXJ0KCk7XG4gICAgICB9KTtcbiAgICB9LFxuICAgIHNldE11dGVkKG5leHQpIHtcbiAgICAgIG11dGVFeHBsaWNpdGx5U2V0ID0gdHJ1ZTtcbiAgICAgIG11dGVkID0gQm9vbGVhbihuZXh0KTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgaWYgKG11dGVTdG9yYWdlS2V5KSB3cml0ZVNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSwgbXV0ZWQpO1xuICAgIH0sXG4gICAgdG9nZ2xlTXV0ZSgpIHtcbiAgICAgIG11dGVFeHBsaWNpdGx5U2V0ID0gdHJ1ZTtcbiAgICAgIG11dGVkID0gIW11dGVkO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHdyaXRlU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5LCBtdXRlZCk7XG4gICAgICByZXR1cm4gbXV0ZWQ7XG4gICAgfSxcbiAgICBpc011dGVkOiAoKSA9PiBtdXRlZCxcbiAgICBzZXRCZ21Wb2x1bWUodm9sdW1lKSB7XG4gICAgICBiZ21Wb2x1bWUgPSBjbGFtcDAxKHZvbHVtZSk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICB9LFxuICAgIHNldFNmeFZvbHVtZSh2b2x1bWUpIHtcbiAgICAgIHNmeFZvbHVtZSA9IGNsYW1wMDEodm9sdW1lKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgIH0sXG4gICAgZGlzcG9zZSgpIHtcbiAgICAgIGRpc3Bvc2VkID0gdHJ1ZTtcbiAgICAgIHN0b3BCZ20oKTtcbiAgICAgIGFib3J0LmFib3J0KCk7XG4gICAgICBjb25zdCB0b0Nsb3NlID0gY3R4O1xuICAgICAgY3R4ID0gbnVsbDtcbiAgICAgIG1hc3RlckdhaW4gPSBudWxsO1xuICAgICAgYmdtR2FpbiA9IG51bGw7XG4gICAgICBzZnhHYWluID0gbnVsbDtcbiAgICAgIHZvaWQgdG9DbG9zZT8uY2xvc2U/LigpLmNhdGNoKCgpID0+IHt9KTtcbiAgICB9LFxuICB9O1xufVxuIiwgImltcG9ydCB7IGNyZWF0ZUF1ZGlvLCB0eXBlIEF1ZGlvTWFuYWdlciB9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvYXVkaW8nO1xuaW1wb3J0IHR5cGUgeyBCaW9tZUlkIH0gZnJvbSAnLi90eXBlcyc7XG5cbmludGVyZmFjZSBCb29zdEF1ZGlvUmlnIHtcbiAgaGlzc1NyYzogQXVkaW9CdWZmZXJTb3VyY2VOb2RlO1xuICB3aG9vc2hTcmM6IEF1ZGlvQnVmZmVyU291cmNlTm9kZTtcbiAgcmF0dGxlU3JjOiBBdWRpb0J1ZmZlclNvdXJjZU5vZGU7XG4gIGxmbzogT3NjaWxsYXRvck5vZGU7XG4gIHJhdHRsZUxmbzogT3NjaWxsYXRvck5vZGU7XG4gIG1hc3RlckdhaW46IEdhaW5Ob2RlO1xuICByYXR0bGVHYWluOiBHYWluTm9kZTtcbiAgZmFkaW5nT3V0OiBib29sZWFuO1xuICBzdG9wVGltZXI6IG51bWJlciB8IG51bGw7XG59XG5cbmV4cG9ydCBjbGFzcyBTb3VuZFN5c3RlbSB7XG4gIHByaXZhdGUgYXVkaW86IEF1ZGlvTWFuYWdlcjtcbiAgcHJpdmF0ZSBub2lzZUJ1ZmZlcjogQXVkaW9CdWZmZXIgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSB3aGl0ZU5vaXNlQnVmZmVyOiBBdWRpb0J1ZmZlciB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGFtYmllbnRTb3VyY2U6IEF1ZGlvQnVmZmVyU291cmNlTm9kZSB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGFtYmllbnRGaWx0ZXI6IEJpcXVhZEZpbHRlck5vZGUgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBhbWJpZW50R2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBjdXJyZW50QmlvbWU6IEJpb21lSWQgPSAnZm9yZXN0JztcblxuICBwcml2YXRlIGJvb3N0UmlnOiBCb29zdEF1ZGlvUmlnIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgbGFzdEJvb3N0T25zZXRUaW1lID0gMDtcbiAgcHJpdmF0ZSBsYXN0RWF0VGltZSA9IDA7XG4gIHByaXZhdGUgZWF0U3RyZWFrID0gMDtcbiAgcHJpdmF0ZSBsYXN0VmVub21JbXBhY3RUaW1lID0gMDtcbiAgcHJpdmF0ZSBsYXN0TmVhck1pc3NUaW1lID0gMDtcbiAgcHJpdmF0ZSBsYXN0SGVhcnRiZWF0VGltZSA9IDA7XG5cbiAgY29uc3RydWN0b3IoaW5pdGlhbE11dGVkID0gZmFsc2UpIHtcbiAgICB0aGlzLmF1ZGlvID0gY3JlYXRlQXVkaW8oe1xuICAgICAgYmdtVm9sdW1lOiAwLjI4LFxuICAgICAgc2Z4Vm9sdW1lOiAwLjY1LFxuICAgICAgbXV0ZWQ6IGluaXRpYWxNdXRlZCxcbiAgICAgIG11dGVTdG9yYWdlS2V5OiAnaGlzc3NfbXV0ZWQnLFxuICAgICAgZGVmYXVsdFNmeE1pbkdhcE1zOiAzNSxcbiAgICB9KTtcbiAgfVxuXG4gIGFzeW5jIHByZWxvYWQoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgLy8gUHVyZWx5IHByb2NlZHVyYWwgbmF0dXJhbCB3aWxkbGlmZSBzb3VuZHNjYXBlICYgcmVhbGlzdGljIGZvbGV5IChubyBzeW50aCBjaGlwdHVuZSBCR00pXG4gIH1cblxuICB1bmxvY2tBbmRTdGFydEJnbSgpOiB2b2lkIHtcbiAgICB0aGlzLmF1ZGlvLnVubG9jaygpO1xuICAgIHRoaXMuZW5zdXJlTm9pc2VCdWZmZXJzKCk7XG4gICAgdGhpcy5zdGFydEJpb21lQW1iaWVuY2UodGhpcy5jdXJyZW50QmlvbWUpO1xuICB9XG5cbiAgc2V0QmlvbWUoYmlvbWU6IEJpb21lSWQpOiB2b2lkIHtcbiAgICB0aGlzLmN1cnJlbnRCaW9tZSA9IGJpb21lO1xuICAgIGlmICh0aGlzLmFtYmllbnRGaWx0ZXIgJiYgdGhpcy5hdWRpby5jb250ZXh0KSB7XG4gICAgICB0aGlzLnR1bmVCaW9tZUZpbHRlcih0aGlzLmFtYmllbnRGaWx0ZXIsIHRoaXMuYW1iaWVudEdhaW4sIGJpb21lLCB0aGlzLmF1ZGlvLmNvbnRleHQuY3VycmVudFRpbWUpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgZW5zdXJlTm9pc2VCdWZmZXJzKCk6IEF1ZGlvQnVmZmVyIHwgbnVsbCB7XG4gICAgY29uc3QgY3R4ID0gdGhpcy5hdWRpby5jb250ZXh0O1xuICAgIGlmICghY3R4KSByZXR1cm4gbnVsbDtcblxuICAgIGlmICghdGhpcy5ub2lzZUJ1ZmZlcikge1xuICAgICAgY29uc3QgbGVuZ3RoID0gY3R4LnNhbXBsZVJhdGUgKiAyO1xuICAgICAgY29uc3QgYnVmZmVyID0gY3R4LmNyZWF0ZUJ1ZmZlcigxLCBsZW5ndGgsIGN0eC5zYW1wbGVSYXRlKTtcbiAgICAgIGNvbnN0IGRhdGEgPSBidWZmZXIuZ2V0Q2hhbm5lbERhdGEoMCk7XG4gICAgICAvLyBQaW5rLWlzaCB3YXJtIG5hdHVyYWwgbm9pc2VcbiAgICAgIGxldCBiMCA9IDA7XG4gICAgICBsZXQgYjEgPSAwO1xuICAgICAgbGV0IGIyID0gMDtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgbGVuZ3RoOyBpKyspIHtcbiAgICAgICAgY29uc3Qgd2hpdGUgPSBNYXRoLnJhbmRvbSgpICogMiAtIDE7XG4gICAgICAgIGIwID0gMC45OTcgKiBiMCArIHdoaXRlICogMC4wMjk7XG4gICAgICAgIGIxID0gMC45ODUgKiBiMSArIHdoaXRlICogMC4wMzI7XG4gICAgICAgIGIyID0gMC45NSAqIGIyICsgd2hpdGUgKiAwLjA0ODtcbiAgICAgICAgZGF0YVtpXSA9IChiMCArIGIxICsgYjIgKyB3aGl0ZSAqIDAuMTgpICogMC41NTtcbiAgICAgIH1cbiAgICAgIHRoaXMubm9pc2VCdWZmZXIgPSBidWZmZXI7XG4gICAgfVxuXG4gICAgaWYgKCF0aGlzLndoaXRlTm9pc2VCdWZmZXIpIHtcbiAgICAgIGNvbnN0IGxlbmd0aCA9IGN0eC5zYW1wbGVSYXRlICogMjtcbiAgICAgIGNvbnN0IGJ1ZmZlciA9IGN0eC5jcmVhdGVCdWZmZXIoMSwgbGVuZ3RoLCBjdHguc2FtcGxlUmF0ZSk7XG4gICAgICBjb25zdCBkYXRhID0gYnVmZmVyLmdldENoYW5uZWxEYXRhKDApO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBsZW5ndGg7IGkrKykge1xuICAgICAgICBkYXRhW2ldID0gKE1hdGgucmFuZG9tKCkgKiAyIC0gMSkgKiAwLjg1O1xuICAgICAgfVxuICAgICAgdGhpcy53aGl0ZU5vaXNlQnVmZmVyID0gYnVmZmVyO1xuICAgIH1cblxuICAgIHJldHVybiB0aGlzLm5vaXNlQnVmZmVyO1xuICB9XG5cbiAgcHJpdmF0ZSBzdGFydEJpb21lQW1iaWVuY2UoYmlvbWU6IEJpb21lSWQpOiB2b2lkIHtcbiAgICBjb25zdCBjdHggPSB0aGlzLmF1ZGlvLmNvbnRleHQ7XG4gICAgY29uc3QgYmdtT3V0ID0gdGhpcy5hdWRpby5iZ21HYWluO1xuICAgIGlmICghY3R4IHx8ICFiZ21PdXQgfHwgdGhpcy5hbWJpZW50U291cmNlKSByZXR1cm47XG5cbiAgICBjb25zdCBidWYgPSB0aGlzLmVuc3VyZU5vaXNlQnVmZmVycygpO1xuICAgIGlmICghYnVmKSByZXR1cm47XG5cbiAgICBjb25zdCBzcmMgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgc3JjLmJ1ZmZlciA9IGJ1ZjtcbiAgICBzcmMubG9vcCA9IHRydWU7XG5cbiAgICBjb25zdCBmaWx0ZXIgPSBjdHguY3JlYXRlQmlxdWFkRmlsdGVyKCk7XG4gICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgdGhpcy50dW5lQmlvbWVGaWx0ZXIoZmlsdGVyLCBnYWluLCBiaW9tZSwgY3R4LmN1cnJlbnRUaW1lKTtcblxuICAgIHNyYy5jb25uZWN0KGZpbHRlcik7XG4gICAgZmlsdGVyLmNvbm5lY3QoZ2Fpbik7XG4gICAgZ2Fpbi5jb25uZWN0KGJnbU91dCk7XG4gICAgc3JjLnN0YXJ0KCk7XG5cbiAgICB0aGlzLmFtYmllbnRTb3VyY2UgPSBzcmM7XG4gICAgdGhpcy5hbWJpZW50RmlsdGVyID0gZmlsdGVyO1xuICAgIHRoaXMuYW1iaWVudEdhaW4gPSBnYWluO1xuICB9XG5cbiAgcHJpdmF0ZSB0dW5lQmlvbWVGaWx0ZXIoXG4gICAgZmlsdGVyOiBCaXF1YWRGaWx0ZXJOb2RlLFxuICAgIGdhaW46IEdhaW5Ob2RlIHwgbnVsbCxcbiAgICBiaW9tZTogQmlvbWVJZCxcbiAgICB0OiBudW1iZXJcbiAgKTogdm9pZCB7XG4gICAgaWYgKGJpb21lID09PSAnZm9yZXN0Jykge1xuICAgICAgZmlsdGVyLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgICAgZmlsdGVyLmZyZXF1ZW5jeS5zZXRUYXJnZXRBdFRpbWUoNjIwLCB0LCAwLjIpO1xuICAgICAgZmlsdGVyLlEuc2V0VGFyZ2V0QXRUaW1lKDAuOCwgdCwgMC4yKTtcbiAgICAgIGdhaW4/LmdhaW4uc2V0VGFyZ2V0QXRUaW1lKDAuMTgsIHQsIDAuMik7XG4gICAgfSBlbHNlIGlmIChiaW9tZSA9PT0gJ2Rlc2VydCcpIHtcbiAgICAgIGZpbHRlci50eXBlID0gJ2JhbmRwYXNzJztcbiAgICAgIGZpbHRlci5mcmVxdWVuY3kuc2V0VGFyZ2V0QXRUaW1lKDk1MCwgdCwgMC4yKTtcbiAgICAgIGZpbHRlci5RLnNldFRhcmdldEF0VGltZSgxLjYsIHQsIDAuMik7XG4gICAgICBnYWluPy5nYWluLnNldFRhcmdldEF0VGltZSgwLjE2LCB0LCAwLjIpO1xuICAgIH0gZWxzZSBpZiAoYmlvbWUgPT09ICdqdW5nbGUnKSB7XG4gICAgICBmaWx0ZXIudHlwZSA9ICdsb3dwYXNzJztcbiAgICAgIGZpbHRlci5mcmVxdWVuY3kuc2V0VGFyZ2V0QXRUaW1lKDExMDAsIHQsIDAuMik7XG4gICAgICBmaWx0ZXIuUS5zZXRUYXJnZXRBdFRpbWUoMC43LCB0LCAwLjIpO1xuICAgICAgZ2Fpbj8uZ2Fpbi5zZXRUYXJnZXRBdFRpbWUoMC4yLCB0LCAwLjIpO1xuICAgIH0gZWxzZSBpZiAoYmlvbWUgPT09ICdjYXZlJykge1xuICAgICAgZmlsdGVyLnR5cGUgPSAnbG93cGFzcyc7XG4gICAgICBmaWx0ZXIuZnJlcXVlbmN5LnNldFRhcmdldEF0VGltZSgyNDAsIHQsIDAuMik7XG4gICAgICBmaWx0ZXIuUS5zZXRUYXJnZXRBdFRpbWUoMi4yLCB0LCAwLjIpO1xuICAgICAgZ2Fpbj8uZ2Fpbi5zZXRUYXJnZXRBdFRpbWUoMC4yMiwgdCwgMC4yKTtcbiAgICB9IGVsc2Uge1xuICAgICAgLy8gc25vd1xuICAgICAgZmlsdGVyLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgICAgZmlsdGVyLmZyZXF1ZW5jeS5zZXRUYXJnZXRBdFRpbWUoMTM1MCwgdCwgMC4yKTtcbiAgICAgIGZpbHRlci5RLnNldFRhcmdldEF0VGltZSgxLjQsIHQsIDAuMik7XG4gICAgICBnYWluPy5nYWluLnNldFRhcmdldEF0VGltZSgwLjE0LCB0LCAwLjIpO1xuICAgIH1cbiAgfVxuXG4gIHNldE11dGVkKG11dGVkOiBib29sZWFuKTogdm9pZCB7XG4gICAgdGhpcy5hdWRpby5zZXRNdXRlZChtdXRlZCk7XG4gICAgaWYgKG11dGVkKSB7XG4gICAgICB0aGlzLnN0b3BCb29zdEltbWVkaWF0ZSgpO1xuICAgIH1cbiAgfVxuXG4gIGlzTXV0ZWQoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuYXVkaW8uaXNNdXRlZCgpO1xuICB9XG5cbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuIHtcbiAgICBjb25zdCBtdXRlZCA9IHRoaXMuYXVkaW8udG9nZ2xlTXV0ZSgpO1xuICAgIGlmIChtdXRlZCkge1xuICAgICAgdGhpcy5zdG9wQm9vc3RJbW1lZGlhdGUoKTtcbiAgICB9XG4gICAgcmV0dXJuIG11dGVkO1xuICB9XG5cbiAgc3VzcGVuZCgpOiB2b2lkIHtcbiAgICB0aGlzLnN0b3BCb29zdEltbWVkaWF0ZSgpO1xuICAgIGlmICh0aGlzLmF1ZGlvLmNvbnRleHQgJiYgdGhpcy5hdWRpby5jb250ZXh0LnN0YXRlID09PSAncnVubmluZycpIHtcbiAgICAgIHZvaWQgdGhpcy5hdWRpby5jb250ZXh0LnN1c3BlbmQoKTtcbiAgICB9XG4gIH1cblxuICByZXN1bWUoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuYXVkaW8uY29udGV4dCAmJiB0aGlzLmF1ZGlvLmNvbnRleHQuc3RhdGUgPT09ICdzdXNwZW5kZWQnICYmICF0aGlzLmF1ZGlvLmlzTXV0ZWQoKSkge1xuICAgICAgdm9pZCB0aGlzLmF1ZGlvLmNvbnRleHQucmVzdW1lKCk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBnZXRDdHgoKTogeyBjdHg6IEF1ZGlvQ29udGV4dDsgb3V0OiBHYWluTm9kZSB9IHwgbnVsbCB7XG4gICAgaWYgKHRoaXMuYXVkaW8uaXNNdXRlZCgpKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBjdHggPSB0aGlzLmF1ZGlvLmNvbnRleHQ7XG4gICAgY29uc3Qgb3V0ID0gdGhpcy5hdWRpby5zZnhHYWluO1xuICAgIGlmICghY3R4IHx8ICFvdXQgfHwgY3R4LnN0YXRlICE9PSAncnVubmluZycpIHJldHVybiBudWxsO1xuICAgIHRoaXMuZW5zdXJlTm9pc2VCdWZmZXJzKCk7XG4gICAgcmV0dXJuIHsgY3R4LCBvdXQgfTtcbiAgfVxuXG4gIHByaXZhdGUgc3RvcEJvb3N0SW1tZWRpYXRlKCk6IHZvaWQge1xuICAgIGNvbnN0IHJpZyA9IHRoaXMuYm9vc3RSaWc7XG4gICAgaWYgKCFyaWcpIHJldHVybjtcbiAgICB0aGlzLmJvb3N0UmlnID0gbnVsbDtcbiAgICBpZiAocmlnLnN0b3BUaW1lciAhPT0gbnVsbCkge1xuICAgICAgd2luZG93LmNsZWFyVGltZW91dChyaWcuc3RvcFRpbWVyKTtcbiAgICB9XG4gICAgZm9yIChjb25zdCBub2RlIG9mIFtyaWcuaGlzc1NyYywgcmlnLndob29zaFNyYywgcmlnLnJhdHRsZVNyYywgcmlnLmxmbywgcmlnLnJhdHRsZUxmb10pIHtcbiAgICAgIHRyeSB7XG4gICAgICAgIG5vZGUuc3RvcCgpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIC8vIGFscmVhZHkgc3RvcHBlZFxuICAgICAgfVxuICAgICAgdHJ5IHtcbiAgICAgICAgbm9kZS5kaXNjb25uZWN0KCk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgLy8gaWdub3JlXG4gICAgICB9XG4gICAgfVxuICAgIHRyeSB7XG4gICAgICByaWcubWFzdGVyR2Fpbi5kaXNjb25uZWN0KCk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBpZ25vcmVcbiAgICB9XG4gIH1cblxuICAvKipcbiAgICogQ29udGludW91cyB0YWN0aWxlIGJvb3N0aW5nIGhpc3Mvd2hvb3NoIHJ1c2ggd2l0aCBzdWJ0bGUgb3JnYW5pYyBMRk8gbW9kdWxhdGlvbixcbiAgICogcGx1cyBhIGRpc3RpbmN0IGRyeSBrZXJhdGluIHJhdHRsZSBsYXllciB3aGVuIHVzaW5nIHRoZSByYXR0bGVzbmFrZSBza2luLlxuICAgKi9cbiAgc2V0Qm9vc3RpbmcoYWN0aXZlOiBib29sZWFuLCBoYXNSYXR0bGUgPSBmYWxzZSk6IHZvaWQge1xuICAgIGlmICghYWN0aXZlKSB7XG4gICAgICBjb25zdCByaWcgPSB0aGlzLmJvb3N0UmlnO1xuICAgICAgaWYgKCFyaWcgfHwgcmlnLmZhZGluZ091dCkgcmV0dXJuO1xuICAgICAgcmlnLmZhZGluZ091dCA9IHRydWU7XG4gICAgICBjb25zdCBjdHggPSB0aGlzLmF1ZGlvLmNvbnRleHQ7XG4gICAgICBpZiAoY3R4ICYmIGN0eC5zdGF0ZSA9PT0gJ3J1bm5pbmcnKSB7XG4gICAgICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgICAgIHJpZy5tYXN0ZXJHYWluLmdhaW4uY2FuY2VsU2NoZWR1bGVkVmFsdWVzKHQpO1xuICAgICAgICByaWcubWFzdGVyR2Fpbi5nYWluLnNldFRhcmdldEF0VGltZSgwLjAwMDEsIHQsIDAuMDQ1KTtcbiAgICAgICAgcmlnLnN0b3BUaW1lciA9IHdpbmRvdy5zZXRUaW1lb3V0KCgpID0+IHtcbiAgICAgICAgICBpZiAodGhpcy5ib29zdFJpZyA9PT0gcmlnICYmIHJpZy5mYWRpbmdPdXQpIHtcbiAgICAgICAgICAgIHRoaXMuc3RvcEJvb3N0SW1tZWRpYXRlKCk7XG4gICAgICAgICAgfVxuICAgICAgICB9LCAyMzApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy5zdG9wQm9vc3RJbW1lZGlhdGUoKTtcbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCBlbnYgPSB0aGlzLmdldEN0eCgpO1xuICAgIGlmICghZW52IHx8ICF0aGlzLm5vaXNlQnVmZmVyIHx8ICF0aGlzLndoaXRlTm9pc2VCdWZmZXIpIHtcbiAgICAgIHRoaXMuc3RvcEJvb3N0SW1tZWRpYXRlKCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgaWYgKHRoaXMuYm9vc3RSaWcpIHtcbiAgICAgIGNvbnN0IHJpZyA9IHRoaXMuYm9vc3RSaWc7XG4gICAgICBpZiAocmlnLmZhZGluZ091dCkge1xuICAgICAgICByaWcuZmFkaW5nT3V0ID0gZmFsc2U7XG4gICAgICAgIGlmIChyaWcuc3RvcFRpbWVyICE9PSBudWxsKSB7XG4gICAgICAgICAgd2luZG93LmNsZWFyVGltZW91dChyaWcuc3RvcFRpbWVyKTtcbiAgICAgICAgICByaWcuc3RvcFRpbWVyID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgICByaWcubWFzdGVyR2Fpbi5nYWluLmNhbmNlbFNjaGVkdWxlZFZhbHVlcyh0KTtcbiAgICAgICAgcmlnLm1hc3RlckdhaW4uZ2Fpbi5zZXRUYXJnZXRBdFRpbWUoMS4wLCB0LCAwLjAzNSk7XG4gICAgICB9XG4gICAgICByaWcucmF0dGxlR2Fpbi5nYWluLnNldFRhcmdldEF0VGltZShoYXNSYXR0bGUgPyAwLjI0IDogMC4wMDAxLCB0LCAwLjA0KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBNYXN0ZXIgYm9vc3QgZW52ZWxvcGVcbiAgICBjb25zdCBtYXN0ZXJHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBtYXN0ZXJHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDAxLCB0KTtcbiAgICBtYXN0ZXJHYWluLmdhaW4uc2V0VGFyZ2V0QXRUaW1lKDEuMCwgdCwgMC4wMzUpO1xuICAgIG1hc3RlckdhaW4uY29ubmVjdChvdXQpO1xuXG4gICAgLy8gT3JnYW5pYyBicmVhdGhpbmcgTEZPIGZvciBzdWJ0bGUgcGl0Y2gvZmlsdGVyICYgdm9sdW1lIG1vZHVsYXRpb25cbiAgICBjb25zdCBsZm8gPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGxmby50eXBlID0gJ3NpbmUnO1xuICAgIGxmby5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMy42LCB0KTtcblxuICAgIC8vIExheWVyIDE6IEFpcnkgc2liaWxhbnQgc25ha2UgaGlzcyBydXNoXG4gICAgY29uc3QgaGlzc1NyYyA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICBoaXNzU3JjLmJ1ZmZlciA9IHRoaXMud2hpdGVOb2lzZUJ1ZmZlcjtcbiAgICBoaXNzU3JjLmxvb3AgPSB0cnVlO1xuXG4gICAgY29uc3QgaGlzc0ZpbHRlciA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICBoaXNzRmlsdGVyLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgIGhpc3NGaWx0ZXIuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDM2NTAsIHQpO1xuICAgIGhpc3NGaWx0ZXIuUS5zZXRWYWx1ZUF0VGltZSgyLjUsIHQpO1xuXG4gICAgY29uc3QgaGlzc0xmb0RlcHRoID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBoaXNzTGZvRGVwdGguZ2Fpbi5zZXRWYWx1ZUF0VGltZSg1MjAsIHQpO1xuICAgIGxmby5jb25uZWN0KGhpc3NMZm9EZXB0aCk7XG4gICAgaGlzc0xmb0RlcHRoLmNvbm5lY3QoaGlzc0ZpbHRlci5mcmVxdWVuY3kpO1xuXG4gICAgY29uc3QgaGlzc0dhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIGhpc3NHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4xMTUsIHQpO1xuXG4gICAgY29uc3QgaGlzc0FtcE1vZCA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgaGlzc0FtcE1vZC5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDIyLCB0KTtcbiAgICBsZm8uY29ubmVjdChoaXNzQW1wTW9kKTtcbiAgICBoaXNzQW1wTW9kLmNvbm5lY3QoaGlzc0dhaW4uZ2Fpbik7XG5cbiAgICBoaXNzU3JjLmNvbm5lY3QoaGlzc0ZpbHRlcik7XG4gICAgaGlzc0ZpbHRlci5jb25uZWN0KGhpc3NHYWluKTtcbiAgICBoaXNzR2Fpbi5jb25uZWN0KG1hc3RlckdhaW4pO1xuXG4gICAgLy8gTGF5ZXIgMjogR3JvdW5kZWQgdGFjdGlsZSBzY2FsZS1zbGlkZSAvIGFpciB3aG9vc2hcbiAgICBjb25zdCB3aG9vc2hTcmMgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgd2hvb3NoU3JjLmJ1ZmZlciA9IHRoaXMubm9pc2VCdWZmZXI7XG4gICAgd2hvb3NoU3JjLmxvb3AgPSB0cnVlO1xuXG4gICAgY29uc3Qgd2hvb3NoRmlsdGVyID0gY3R4LmNyZWF0ZUJpcXVhZEZpbHRlcigpO1xuICAgIHdob29zaEZpbHRlci50eXBlID0gJ2JhbmRwYXNzJztcbiAgICB3aG9vc2hGaWx0ZXIuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDU2MCwgdCk7XG4gICAgd2hvb3NoRmlsdGVyLlEuc2V0VmFsdWVBdFRpbWUoMS4xNSwgdCk7XG5cbiAgICBjb25zdCB3aG9vc2hMZm9EZXB0aCA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgd2hvb3NoTGZvRGVwdGguZ2Fpbi5zZXRWYWx1ZUF0VGltZSgxMTUsIHQpO1xuICAgIGxmby5jb25uZWN0KHdob29zaExmb0RlcHRoKTtcbiAgICB3aG9vc2hMZm9EZXB0aC5jb25uZWN0KHdob29zaEZpbHRlci5mcmVxdWVuY3kpO1xuXG4gICAgY29uc3Qgd2hvb3NoR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgd2hvb3NoR2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMjQsIHQpO1xuXG4gICAgd2hvb3NoU3JjLmNvbm5lY3Qod2hvb3NoRmlsdGVyKTtcbiAgICB3aG9vc2hGaWx0ZXIuY29ubmVjdCh3aG9vc2hHYWluKTtcbiAgICB3aG9vc2hHYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG5cbiAgICAvLyBMYXllciAzOiBEaXN0aW5jdCBkcnkga2VyYXRpbiByYXR0bGUgZm9yIFdlc3Rlcm4gRGlhbW9uZGJhY2sgUmF0dGxlc25ha2VcbiAgICBjb25zdCByYXR0bGVTcmMgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgcmF0dGxlU3JjLmJ1ZmZlciA9IHRoaXMud2hpdGVOb2lzZUJ1ZmZlcjtcbiAgICByYXR0bGVTcmMubG9vcCA9IHRydWU7XG5cbiAgICBjb25zdCByYXR0bGVIcCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICByYXR0bGVIcC50eXBlID0gJ2hpZ2hwYXNzJztcbiAgICByYXR0bGVIcC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoNDYwMCwgdCk7XG5cbiAgICBjb25zdCByYXR0bGVCcCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICByYXR0bGVCcC50eXBlID0gJ2JhbmRwYXNzJztcbiAgICByYXR0bGVCcC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoNjUwMCwgdCk7XG4gICAgcmF0dGxlQnAuUS5zZXRWYWx1ZUF0VGltZSgzLjAsIHQpO1xuXG4gICAgY29uc3QgcmF0dGxlQm9keUJwID0gY3R4LmNyZWF0ZUJpcXVhZEZpbHRlcigpO1xuICAgIHJhdHRsZUJvZHlCcC50eXBlID0gJ2JhbmRwYXNzJztcbiAgICByYXR0bGVCb2R5QnAuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDM4NTAsIHQpO1xuICAgIHJhdHRsZUJvZHlCcC5RLnNldFZhbHVlQXRUaW1lKDQuMiwgdCk7XG5cbiAgICBjb25zdCByYXR0bGVNb2RHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICByYXR0bGVNb2RHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC41NSwgdCk7XG5cbiAgICBjb25zdCByYXR0bGVMZm8gPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIHJhdHRsZUxmby50eXBlID0gJ3RyaWFuZ2xlJztcbiAgICByYXR0bGVMZm8uZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDM4LCB0KTtcbiAgICBjb25zdCByYXR0bGVMZm9EZXB0aCA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgcmF0dGxlTGZvRGVwdGguZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjQ4LCB0KTtcbiAgICByYXR0bGVMZm8uY29ubmVjdChyYXR0bGVMZm9EZXB0aCk7XG4gICAgcmF0dGxlTGZvRGVwdGguY29ubmVjdChyYXR0bGVNb2RHYWluLmdhaW4pO1xuXG4gICAgY29uc3QgcmF0dGxlR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgcmF0dGxlR2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKGhhc1JhdHRsZSA/IDAuMjQgOiAwLjAwMDEsIHQpO1xuXG4gICAgcmF0dGxlU3JjLmNvbm5lY3QocmF0dGxlSHApO1xuICAgIHJhdHRsZUhwLmNvbm5lY3QocmF0dGxlQnApO1xuICAgIHJhdHRsZUhwLmNvbm5lY3QocmF0dGxlQm9keUJwKTtcbiAgICByYXR0bGVCcC5jb25uZWN0KHJhdHRsZU1vZEdhaW4pO1xuICAgIHJhdHRsZUJvZHlCcC5jb25uZWN0KHJhdHRsZU1vZEdhaW4pO1xuICAgIHJhdHRsZU1vZEdhaW4uY29ubmVjdChyYXR0bGVHYWluKTtcbiAgICByYXR0bGVHYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG5cbiAgICBjb25zdCByYW5kT2Zmc2V0ID0gTWF0aC5yYW5kb20oKSAqIDEuMjtcbiAgICBoaXNzU3JjLnN0YXJ0KHQsIHJhbmRPZmZzZXQpO1xuICAgIHdob29zaFNyYy5zdGFydCh0LCAocmFuZE9mZnNldCArIDAuNSkgJSAxLjUpO1xuICAgIHJhdHRsZVNyYy5zdGFydCh0LCAocmFuZE9mZnNldCArIDAuOSkgJSAxLjUpO1xuICAgIGxmby5zdGFydCh0KTtcbiAgICByYXR0bGVMZm8uc3RhcnQodCk7XG5cbiAgICB0aGlzLmJvb3N0UmlnID0ge1xuICAgICAgaGlzc1NyYyxcbiAgICAgIHdob29zaFNyYyxcbiAgICAgIHJhdHRsZVNyYyxcbiAgICAgIGxmbyxcbiAgICAgIHJhdHRsZUxmbyxcbiAgICAgIG1hc3RlckdhaW4sXG4gICAgICByYXR0bGVHYWluLFxuICAgICAgZmFkaW5nT3V0OiBmYWxzZSxcbiAgICAgIHN0b3BUaW1lcjogbnVsbCxcbiAgICB9O1xuXG4gICAgLy8gUXVpY2sgb25zZXQgYnJlYXRoIHB1ZmYgc28gZW5nYWdpbmcgYm9vc3QgZmVlbHMgaW1tZWRpYXRlICYgc25hcHB5XG4gICAgY29uc3Qgbm93TXMgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICBpZiAobm93TXMgLSB0aGlzLmxhc3RCb29zdE9uc2V0VGltZSA+IDIyMCkge1xuICAgICAgdGhpcy5sYXN0Qm9vc3RPbnNldFRpbWUgPSBub3dNcztcbiAgICAgIGNvbnN0IHB1ZmYgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICBwdWZmLmJ1ZmZlciA9IHRoaXMud2hpdGVOb2lzZUJ1ZmZlcjtcbiAgICAgIGNvbnN0IHBCcCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICAgIHBCcC50eXBlID0gJ2JhbmRwYXNzJztcbiAgICAgIHBCcC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMjQwMCwgdCk7XG4gICAgICBwQnAuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoNDYwMCwgdCArIDAuMDkpO1xuICAgICAgcEJwLlEuc2V0VmFsdWVBdFRpbWUoMi4wLCB0KTtcbiAgICAgIGNvbnN0IHBHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIHBHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQpO1xuICAgICAgcEdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjE0LCB0ICsgMC4wMTgpO1xuICAgICAgcEdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgMC4xMSk7XG4gICAgICBwdWZmLmNvbm5lY3QocEJwKTtcbiAgICAgIHBCcC5jb25uZWN0KHBHYWluKTtcbiAgICAgIHBHYWluLmNvbm5lY3Qob3V0KTtcbiAgICAgIHB1ZmYuc3RhcnQodCwgTWF0aC5yYW5kb20oKSAqIDEuNCwgMC4xMik7XG4gICAgfVxuICB9XG5cbiAgLyoqIEJhY2t3YXJkcy1jb21wYXRpYmxlIGJvb3N0IHRpY2sgd3JhcHBlciAqL1xuICBwbGF5Qm9vc3RUaWNrKGhhc1JhdHRsZSA9IGZhbHNlKTogdm9pZCB7XG4gICAgdGhpcy5zZXRCb29zdGluZyh0cnVlLCBoYXNSYXR0bGUpO1xuICB9XG5cbiAgLyoqXG4gICAqIENyaXNwLCBzYXRpc2Z5aW5nIG9yZ2FuaWMgY3J1bmNoICYgd2V0IGd1bHAgd2hlbiBlYXRpbmcgcGVsbGV0cy9wcmV5LlxuICAgKiBJbmNsdWRlcyBjb21ibyBwaXRjaCB2YXJpYXRpb24gc28gY29uc2VjdXRpdmUgcGlja3VwcyBmZWVsIGxpdmVseSxcbiAgICogcGx1cyBhIHJpY2hlciBkb3VibGUtY3J1bmNoIGZvciBsYXJnZXIvc3BlY2lhbCBwcmV5LlxuICAgKi9cbiAgcGxheUVhdChpc1NwZWNpYWwgPSBmYWxzZSwgcHJleVZhbHVlID0gMS4wKTogdm9pZCB7XG4gICAgY29uc3Qgbm93TXMgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICBpZiAoIWlzU3BlY2lhbCAmJiBub3dNcyAtIHRoaXMubGFzdEVhdFRpbWUgPCA1NSkgcmV0dXJuO1xuXG4gICAgaWYgKG5vd01zIC0gdGhpcy5sYXN0RWF0VGltZSA8IDQ0MCkge1xuICAgICAgdGhpcy5lYXRTdHJlYWsgPSBNYXRoLm1pbig4LCB0aGlzLmVhdFN0cmVhayArIDEpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmVhdFN0cmVhayA9IDA7XG4gICAgfVxuICAgIHRoaXMubGFzdEVhdFRpbWUgPSBub3dNcztcblxuICAgIGNvbnN0IGVudiA9IHRoaXMuZ2V0Q3R4KCk7XG4gICAgaWYgKCFlbnYgfHwgIXRoaXMubm9pc2VCdWZmZXIgfHwgIXRoaXMud2hpdGVOb2lzZUJ1ZmZlcikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgY29uc3QgaXNMYXJnZSA9IGlzU3BlY2lhbCB8fCBwcmV5VmFsdWUgPj0gMi4yO1xuICAgIGNvbnN0IHN0cmVha011bHQgPSAxICsgdGhpcy5lYXRTdHJlYWsgKiAwLjAzMjtcbiAgICBjb25zdCBqaXR0ZXIgPSAwLjkyICsgTWF0aC5yYW5kb20oKSAqIDAuMTY7XG4gICAgY29uc3Qgc2l6ZVBpdGNoID0gaXNTcGVjaWFsID8gMC45MiA6IGlzTGFyZ2UgPyAwLjg4IDogMS4wO1xuICAgIGNvbnN0IHBpdGNoID0gc3RyZWFrTXVsdCAqIGppdHRlciAqIHNpemVQaXRjaDtcblxuICAgIC8vIExheWVyIDE6IFByaW1hcnkgY3Jpc3Agb3JnYW5pYyBiaXRlIGNydW5jaFxuICAgIGNvbnN0IGNydW5jaFNyYyA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICBjcnVuY2hTcmMuYnVmZmVyID0gdGhpcy53aGl0ZU5vaXNlQnVmZmVyO1xuICAgIGNvbnN0IGNydW5jaEJwID0gY3R4LmNyZWF0ZUJpcXVhZEZpbHRlcigpO1xuICAgIGNydW5jaEJwLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgIGNydW5jaEJwLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZShNYXRoLm1pbig0ODAwLCAxNDUwICogcGl0Y2gpLCB0KTtcbiAgICBjcnVuY2hCcC5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZShNYXRoLm1heCg0MjAsIDgyMCAqIHBpdGNoKSwgdCArIDAuMDc1KTtcbiAgICBjcnVuY2hCcC5RLnNldFZhbHVlQXRUaW1lKDIuMCwgdCk7XG5cbiAgICBjb25zdCBjcnVuY2hEdXIgPSBpc1NwZWNpYWwgPyAwLjExIDogaXNMYXJnZSA/IDAuMDkgOiAwLjA2ODtcbiAgICBjb25zdCBjcnVuY2hHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBjcnVuY2hHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQpO1xuICAgIGNydW5jaEdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZShpc1NwZWNpYWwgPyAwLjI4IDogaXNMYXJnZSA/IDAuMjMgOiAwLjE4LCB0ICsgMC4wMDYpO1xuICAgIGNydW5jaEdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgY3J1bmNoRHVyKTtcblxuICAgIGNydW5jaFNyYy5jb25uZWN0KGNydW5jaEJwKTtcbiAgICBjcnVuY2hCcC5jb25uZWN0KGNydW5jaEdhaW4pO1xuICAgIGNydW5jaEdhaW4uY29ubmVjdChvdXQpO1xuICAgIGNydW5jaFNyYy5zdGFydCh0LCBNYXRoLnJhbmRvbSgpICogMS40LCBjcnVuY2hEdXIgKyAwLjAyKTtcblxuICAgIC8vIFNlY29uZGFyeSBzdGFnZ2VyZWQgYml0ZSBjcnVuY2ggZm9yIGxhcmdlciAvIHNwZWNpYWwgcHJleVxuICAgIGlmIChpc0xhcmdlKSB7XG4gICAgICBjb25zdCB0MiA9IHQgKyAwLjAzMjtcbiAgICAgIGNvbnN0IGNydW5jaDIgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICBjcnVuY2gyLmJ1ZmZlciA9IHRoaXMud2hpdGVOb2lzZUJ1ZmZlcjtcbiAgICAgIGNvbnN0IGJwMiA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICAgIGJwMi50eXBlID0gJ2JhbmRwYXNzJztcbiAgICAgIGJwMi5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoTWF0aC5taW4oNTIwMCwgMTg1MCAqIHBpdGNoKSwgdDIpO1xuICAgICAgYnAyLmZyZXF1ZW5jeS5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKE1hdGgubWF4KDQ4MCwgOTYwICogcGl0Y2gpLCB0MiArIDAuMDcpO1xuICAgICAgYnAyLlEuc2V0VmFsdWVBdFRpbWUoMi4zLCB0Mik7XG5cbiAgICAgIGNvbnN0IGcyID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGcyLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQyKTtcbiAgICAgIGcyLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoaXNTcGVjaWFsID8gMC4yNCA6IDAuMTYsIHQyICsgMC4wMDcpO1xuICAgICAgZzIuZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0MiArIDAuMDg1KTtcblxuICAgICAgY3J1bmNoMi5jb25uZWN0KGJwMik7XG4gICAgICBicDIuY29ubmVjdChnMik7XG4gICAgICBnMi5jb25uZWN0KG91dCk7XG4gICAgICBjcnVuY2gyLnN0YXJ0KHQyLCBNYXRoLnJhbmRvbSgpICogMS40LCAwLjEpO1xuICAgIH1cblxuICAgIC8vIExheWVyIDI6IFNvZnQgb3JnYW5pYyBndWxwIC8gc3dhbGxvdyB0aHVtcFxuICAgIGNvbnN0IGd1bHAgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IGdHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBndWxwLnR5cGUgPSAnc2luZSc7XG4gICAgY29uc3QgZ3VscFN0YXJ0RnJlcSA9IChpc1NwZWNpYWwgPyAyMzAgOiBpc0xhcmdlID8gMTg1IDogMTc1KSAqIHBpdGNoO1xuICAgIGd1bHAuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKGd1bHBTdGFydEZyZXEsIHQpO1xuICAgIGd1bHAuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoTWF0aC5tYXgoNTUsIDcyICogc2l6ZVBpdGNoKSwgdCArIDAuMDY4KTtcbiAgICBnR2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAxLCB0KTtcbiAgICBnR2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKGlzU3BlY2lhbCA/IDAuMTkgOiBpc0xhcmdlID8gMC4xNCA6IDAuMSwgdCArIDAuMDA4KTtcbiAgICBnR2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjA3OCk7XG4gICAgZ3VscC5jb25uZWN0KGdHYWluKTtcbiAgICBnR2Fpbi5jb25uZWN0KG91dCk7XG4gICAgZ3VscC5zdGFydCh0KTtcbiAgICBndWxwLnN0b3AodCArIDAuMDg1KTtcblxuICAgIC8vIExheWVyIDM6IFN1YnRsZSB3YXJtIG9yZ2FuaWMgd29vZC1jaGltZSBzaGltbWVyIGZvciBnb2xkZW4vc3BlY2lhbCBwcmV5XG4gICAgaWYgKGlzU3BlY2lhbCkge1xuICAgICAgZm9yIChjb25zdCBbb2Zmc2V0LCBmcmVxXSBvZiBbXG4gICAgICAgIFswLjAxMiwgNTg3LjMzXSxcbiAgICAgICAgWzAuMDY4LCA3ODMuOTldLFxuICAgICAgXSBhcyBjb25zdCkge1xuICAgICAgICBjb25zdCBvc2MgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgICAgICBjb25zdCBvZyA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgICAgICBvc2MuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKGZyZXEgKiBqaXR0ZXIsIHQgKyBvZmZzZXQpO1xuICAgICAgICBvZy5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgb2Zmc2V0KTtcbiAgICAgICAgb2cuZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjExLCB0ICsgb2Zmc2V0ICsgMC4wMSk7XG4gICAgICAgIG9nLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIG9mZnNldCArIDAuMTUpO1xuICAgICAgICBvc2MuY29ubmVjdChvZyk7XG4gICAgICAgIG9nLmNvbm5lY3Qob3V0KTtcbiAgICAgICAgb3NjLnN0YXJ0KHQgKyBvZmZzZXQpO1xuICAgICAgICBvc2Muc3RvcCh0ICsgb2Zmc2V0ICsgMC4xNik7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgLyoqIExvdyBoZWFydGJlYXQgd2hlbiBhIGxhcmdlciBlbmVteSBpcyBjbG9zZSAocHJveGltaXR5IDAuLjEpICovXG4gIHBsYXlIZWFydGJlYXQocHJveGltaXR5OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBpbnRlcnZhbE1zID0gODgwIC0gcHJveGltaXR5ICogNDIwOyAvLyBzcGVlZHMgdXAgYXMgcHJlZGF0b3IgZ2V0cyBjbG9zZXJcbiAgICBjb25zdCBub3dNcyA9IHBlcmZvcm1hbmNlLm5vdygpO1xuICAgIGlmIChub3dNcyAtIHRoaXMubGFzdEhlYXJ0YmVhdFRpbWUgPCBpbnRlcnZhbE1zKSByZXR1cm47XG4gICAgdGhpcy5sYXN0SGVhcnRiZWF0VGltZSA9IG5vd01zO1xuXG4gICAgY29uc3QgZW52ID0gdGhpcy5nZXRDdHgoKTtcbiAgICBpZiAoIWVudikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuICAgIGNvbnN0IHZvbCA9IDAuMDggKyBwcm94aW1pdHkgKiAwLjI7XG5cbiAgICAvLyBMdWItZHViIGRvdWJsZSB0aHVtcFxuICAgIGZvciAoY29uc3QgW29mZnNldCwgZnJlcSwgYW1wXSBvZiBbXG4gICAgICBbMCwgNTgsIHZvbF0sXG4gICAgICBbMC4xNCwgNDYsIHZvbCAqIDAuNzJdLFxuICAgIF0gYXMgY29uc3QpIHtcbiAgICAgIGNvbnN0IG9zYyA9IGN0eC5jcmVhdGVPc2NpbGxhdG9yKCk7XG4gICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgICAgb3NjLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZShmcmVxLCB0ICsgb2Zmc2V0KTtcbiAgICAgIG9zYy5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgzMCwgdCArIG9mZnNldCArIDAuMTEpO1xuICAgICAgZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKGFtcCwgdCArIG9mZnNldCk7XG4gICAgICBnYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIG9mZnNldCArIDAuMTIpO1xuICAgICAgb3NjLmNvbm5lY3QoZ2Fpbik7XG4gICAgICBnYWluLmNvbm5lY3Qob3V0KTtcbiAgICAgIG9zYy5zdGFydCh0ICsgb2Zmc2V0KTtcbiAgICAgIG9zYy5zdG9wKHQgKyBvZmZzZXQgKyAwLjEzKTtcbiAgICB9XG4gIH1cblxuICAvKipcbiAgICogVGVuc2UsIG9yZ2FuaWMgY2xvc2UtY2FsbCBjdWUgd2hlbiBwbGF5ZXIncyBoZWFkIG5hcnJvd2x5IGdyYXplcyBhIHJpdmFsIHNuYWtlOlxuICAgKiBEb3BwbGVyIGFpci1zbGlwIHdob29zaCArIGRyeSBzY2FsZSBydXN0bGUvYnJlYXRoLWNhdGNoICsgbG93IHRlbnNlIGhlYXJ0LXRodW1wLlxuICAgKi9cbiAgcGxheU5lYXJNaXNzKGludGVuc2l0eSA9IDAuNywgaXNIZWFkR3JhemUgPSBmYWxzZSk6IHZvaWQge1xuICAgIGNvbnN0IG5vd01zID0gcGVyZm9ybWFuY2Uubm93KCk7XG4gICAgaWYgKG5vd01zIC0gdGhpcy5sYXN0TmVhck1pc3NUaW1lIDwgOTAwKSByZXR1cm47XG4gICAgdGhpcy5sYXN0TmVhck1pc3NUaW1lID0gbm93TXM7XG5cbiAgICBjb25zdCBlbnYgPSB0aGlzLmdldEN0eCgpO1xuICAgIGlmICghZW52IHx8ICF0aGlzLm5vaXNlQnVmZmVyIHx8ICF0aGlzLndoaXRlTm9pc2VCdWZmZXIpIHJldHVybjtcbiAgICBjb25zdCB7IGN0eCwgb3V0IH0gPSBlbnY7XG4gICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICBjb25zdCBjID0gTWF0aC5tYXgoMC4yNSwgTWF0aC5taW4oMS4wLCBpbnRlbnNpdHkpKTtcblxuICAgIC8vIExheWVyIDE6IFRhdXQgRG9wcGxlci1saWtlIGFpci1zbGlwIC8gZ3JhemUgd2hvb3NoXG4gICAgY29uc3Qgd2hvb3NoID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgIHdob29zaC5idWZmZXIgPSB0aGlzLm5vaXNlQnVmZmVyO1xuICAgIGNvbnN0IHdCcCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICB3QnAudHlwZSA9ICdiYW5kcGFzcyc7XG4gICAgd0JwLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZSg0ODAsIHQpO1xuICAgIHdCcC5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgxNzUwICsgYyAqIDY1MCwgdCArIDAuMDg1KTtcbiAgICB3QnAuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMzYwLCB0ICsgMC4yNik7XG4gICAgd0JwLlEuc2V0VmFsdWVBdFRpbWUoMi42LCB0KTtcblxuICAgIGNvbnN0IHdHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICB3R2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAxLCB0KTtcbiAgICB3R2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMiArIGMgKiAwLjE0LCB0ICsgMC4wNzUpO1xuICAgIHdHYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIDAuMjcpO1xuXG4gICAgd2hvb3NoLmNvbm5lY3Qod0JwKTtcbiAgICB3QnAuY29ubmVjdCh3R2Fpbik7XG4gICAgd0dhaW4uY29ubmVjdChvdXQpO1xuICAgIHdob29zaC5zdGFydCh0LCBNYXRoLnJhbmRvbSgpICogMS4yLCAwLjI5KTtcblxuICAgIC8vIExheWVyIDI6IFNoYXJwIG9yZ2FuaWMgYnJlYXRoLWNhdGNoIC8gc2NhbGUgcnVzdGxlIGF0IGFwZXhcbiAgICBjb25zdCBydXN0bGUgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgcnVzdGxlLmJ1ZmZlciA9IHRoaXMud2hpdGVOb2lzZUJ1ZmZlcjtcbiAgICBjb25zdCByQnAgPSBjdHguY3JlYXRlQmlxdWFkRmlsdGVyKCk7XG4gICAgckJwLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgIHJCcC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMzIwMCwgdCArIDAuMDMpO1xuICAgIHJCcC5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgxODUwLCB0ICsgMC4xNik7XG4gICAgckJwLlEuc2V0VmFsdWVBdFRpbWUoMi4yLCB0ICsgMC4wMyk7XG5cbiAgICBjb25zdCByR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgckdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMSwgdCArIDAuMDMpO1xuICAgIHJHYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMC4xICsgYyAqIDAuMDgsIHQgKyAwLjA3KTtcbiAgICByR2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjE3KTtcblxuICAgIHJ1c3RsZS5jb25uZWN0KHJCcCk7XG4gICAgckJwLmNvbm5lY3QockdhaW4pO1xuICAgIHJHYWluLmNvbm5lY3Qob3V0KTtcbiAgICBydXN0bGUuc3RhcnQodCArIDAuMDMsIE1hdGgucmFuZG9tKCkgKiAxLjQsIDAuMTYpO1xuXG4gICAgLy8gTGF5ZXIgMzogVmlzY2VyYWwgbG93IGhlYXJ0LXRodW1wXG4gICAgY29uc3QgdGh1bXAgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IHRHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICB0aHVtcC50eXBlID0gJ3NpbmUnO1xuICAgIHRodW1wLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZShpc0hlYWRHcmF6ZSA/IDc0IDogNjIsIHQpO1xuICAgIHRodW1wLmZyZXF1ZW5jeS5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDMyLCB0ICsgMC4xNCk7XG4gICAgdEdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMSwgdCk7XG4gICAgdEdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjE1ICsgYyAqIDAuMTYsIHQgKyAwLjAxMik7XG4gICAgdEdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgMC4xNSk7XG4gICAgdGh1bXAuY29ubmVjdCh0R2Fpbik7XG4gICAgdEdhaW4uY29ubmVjdChvdXQpO1xuICAgIHRodW1wLnN0YXJ0KHQpO1xuICAgIHRodW1wLnN0b3AodCArIDAuMTYpO1xuXG4gICAgaWYgKGlzSGVhZEdyYXplIHx8IGMgPiAwLjcyKSB7XG4gICAgICBjb25zdCBkdWIgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgICAgY29uc3QgZEdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgZHViLnR5cGUgPSAnc2luZSc7XG4gICAgICBkdWIuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDUyLCB0ICsgMC4xMSk7XG4gICAgICBkdWIuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMjgsIHQgKyAwLjIxKTtcbiAgICAgIGRHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjExKTtcbiAgICAgIGRHYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMC4xMiAqIGMsIHQgKyAwLjEyMik7XG4gICAgICBkR2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjIyKTtcbiAgICAgIGR1Yi5jb25uZWN0KGRHYWluKTtcbiAgICAgIGRHYWluLmNvbm5lY3Qob3V0KTtcbiAgICAgIGR1Yi5zdGFydCh0ICsgMC4xMSk7XG4gICAgICBkdWIuc3RvcCh0ICsgMC4yMyk7XG4gICAgfVxuICB9XG5cbiAgLyoqIFNoYXJwLCB3ZXQsIHByZXNzdXJpemVkIHZlbm9tIHNwaXQvaGlzcyBidXJzdCAqL1xuICBwbGF5VmVub21TcGl0KCk6IHZvaWQge1xuICAgIGNvbnN0IGVudiA9IHRoaXMuZ2V0Q3R4KCk7XG4gICAgaWYgKCFlbnYgfHwgIXRoaXMubm9pc2VCdWZmZXIgfHwgIXRoaXMud2hpdGVOb2lzZUJ1ZmZlcikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgLy8gTGF5ZXIgMTogUHJlc3N1cml6ZWQgaGlzcyBqZXRcbiAgICBjb25zdCBqZXQgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgamV0LmJ1ZmZlciA9IHRoaXMud2hpdGVOb2lzZUJ1ZmZlcjtcbiAgICBjb25zdCBicCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICBicC50eXBlID0gJ2JhbmRwYXNzJztcbiAgICBicC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoNDQwMCwgdCk7XG4gICAgYnAuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMTMwMCwgdCArIDAuMTcpO1xuICAgIGJwLlEuc2V0VmFsdWVBdFRpbWUoMi42LCB0KTtcblxuICAgIGNvbnN0IGpHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBqR2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAxLCB0KTtcbiAgICBqR2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMywgdCArIDAuMDA4KTtcbiAgICBqR2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjE4KTtcblxuICAgIGpldC5jb25uZWN0KGJwKTtcbiAgICBicC5jb25uZWN0KGpHYWluKTtcbiAgICBqR2Fpbi5jb25uZWN0KG91dCk7XG4gICAgamV0LnN0YXJ0KHQsIE1hdGgucmFuZG9tKCkgKiAxLjQsIDAuMik7XG5cbiAgICAvLyBMYXllciAyOiBXZXQgcHJlc3N1cml6ZWQgc3F1aXJ0IC8gZ2xvdHRhbCBwb3BcbiAgICBjb25zdCBzcXVpcnQgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IHNHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBzcXVpcnQudHlwZSA9ICdzaW5lJztcbiAgICBzcXVpcnQuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDc2MCwgdCk7XG4gICAgc3F1aXJ0LmZyZXF1ZW5jeS5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDIxMCwgdCArIDAuMDU1KTtcbiAgICBzR2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAxLCB0KTtcbiAgICBzR2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMjEsIHQgKyAwLjAwNik7XG4gICAgc0dhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgMC4wNjIpO1xuICAgIHNxdWlydC5jb25uZWN0KHNHYWluKTtcbiAgICBzR2Fpbi5jb25uZWN0KG91dCk7XG4gICAgc3F1aXJ0LnN0YXJ0KHQpO1xuICAgIHNxdWlydC5zdG9wKHQgKyAwLjA2OCk7XG5cbiAgICAvLyBUaW55IHdldCBkcm9wbGV0IGZvcm1hbnQgY2hpcnBcbiAgICBjb25zdCBkcm9wID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICBjb25zdCBkR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgZHJvcC50eXBlID0gJ3RyaWFuZ2xlJztcbiAgICBkcm9wLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZSgxNjIwLCB0ICsgMC4wMTgpO1xuICAgIGRyb3AuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoODYwLCB0ICsgMC4wNjIpO1xuICAgIGRHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjAxOCk7XG4gICAgZEdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjA5LCB0ICsgMC4wMjUpO1xuICAgIGRHYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIDAuMDY4KTtcbiAgICBkcm9wLmNvbm5lY3QoZEdhaW4pO1xuICAgIGRHYWluLmNvbm5lY3Qob3V0KTtcbiAgICBkcm9wLnN0YXJ0KHQgKyAwLjAxOCk7XG4gICAgZHJvcC5zdG9wKHQgKyAwLjA3NSk7XG5cbiAgICAvLyBMYXllciAzOiBGaW5lIGhpZ2gtZnJlcXVlbmN5IHNwcmF5IG1pc3QgdGFpbFxuICAgIGNvbnN0IG1pc3QgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgbWlzdC5idWZmZXIgPSB0aGlzLndoaXRlTm9pc2VCdWZmZXI7XG4gICAgY29uc3QgaHAgPSBjdHguY3JlYXRlQmlxdWFkRmlsdGVyKCk7XG4gICAgaHAudHlwZSA9ICdoaWdocGFzcyc7XG4gICAgaHAuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDM2MDAsIHQpO1xuICAgIGNvbnN0IG1HYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBtR2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAxLCB0KTtcbiAgICBtR2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMTEsIHQgKyAwLjAyMik7XG4gICAgbUdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgMC4xOSk7XG4gICAgbWlzdC5jb25uZWN0KGhwKTtcbiAgICBocC5jb25uZWN0KG1HYWluKTtcbiAgICBtR2Fpbi5jb25uZWN0KG91dCk7XG4gICAgbWlzdC5zdGFydCh0LCBNYXRoLnJhbmRvbSgpICogMS40LCAwLjIxKTtcbiAgfVxuXG4gIC8qKiBXZXQgc3BsYXQgJiBhY2lkaWMgc2l6emxlIHdoZW4gdmVub20gaW1wYWN0cyBhIHJpdmFsIHNuYWtlIG9yIHNwbGFzaGVzIG91dCAqL1xuICBwbGF5VmVub21JbXBhY3QoaXNIaXQgPSB0cnVlLCBkaXN0YW5jZVNjYWxlID0gMS4wKTogdm9pZCB7XG4gICAgY29uc3Qgbm93TXMgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICBpZiAobm93TXMgLSB0aGlzLmxhc3RWZW5vbUltcGFjdFRpbWUgPCA0MCkgcmV0dXJuO1xuICAgIHRoaXMubGFzdFZlbm9tSW1wYWN0VGltZSA9IG5vd01zO1xuXG4gICAgY29uc3QgZW52ID0gdGhpcy5nZXRDdHgoKTtcbiAgICBpZiAoIWVudiB8fCAhdGhpcy5ub2lzZUJ1ZmZlciB8fCAhdGhpcy53aGl0ZU5vaXNlQnVmZmVyKSByZXR1cm47XG4gICAgY29uc3QgeyBjdHgsIG91dCB9ID0gZW52O1xuICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgY29uc3Qgc2NhbGUgPSBNYXRoLm1heCgwLjE1LCBNYXRoLm1pbigxLjAsIGRpc3RhbmNlU2NhbGUpKTtcbiAgICBjb25zdCBoaXRNdWx0ID0gaXNIaXQgPyAxLjAgOiAwLjY7XG5cbiAgICAvLyBMYXllciAxOiBXZXQgbGlxdWlkIHNwbGF0IHRodW1wICsgc2xhcFxuICAgIGNvbnN0IHBvcCA9IGN0eC5jcmVhdGVPc2NpbGxhdG9yKCk7XG4gICAgY29uc3QgcEdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIHBvcC50eXBlID0gJ3NpbmUnO1xuICAgIHBvcC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoaXNIaXQgPyAyOTAgOiAyMzAsIHQpO1xuICAgIHBvcC5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSg4NCwgdCArIDAuMDYpO1xuICAgIHBHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQpO1xuICAgIHBHYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMC4yICogc2NhbGUgKiBoaXRNdWx0LCB0ICsgMC4wMDYpO1xuICAgIHBHYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIDAuMDY4KTtcbiAgICBwb3AuY29ubmVjdChwR2Fpbik7XG4gICAgcEdhaW4uY29ubmVjdChvdXQpO1xuICAgIHBvcC5zdGFydCh0KTtcbiAgICBwb3Auc3RvcCh0ICsgMC4wNzUpO1xuXG4gICAgY29uc3Qgc3BsYXQgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgc3BsYXQuYnVmZmVyID0gdGhpcy5ub2lzZUJ1ZmZlcjtcbiAgICBjb25zdCBzQnAgPSBjdHguY3JlYXRlQmlxdWFkRmlsdGVyKCk7XG4gICAgc0JwLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgIHNCcC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMTA4MCwgdCk7XG4gICAgc0JwLmZyZXF1ZW5jeS5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDM4MCwgdCArIDAuMDkpO1xuICAgIHNCcC5RLnNldFZhbHVlQXRUaW1lKDIuMCwgdCk7XG4gICAgY29uc3Qgc0dhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIHNHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQpO1xuICAgIHNHYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMC4yMiAqIHNjYWxlICogaGl0TXVsdCwgdCArIDAuMDA4KTtcbiAgICBzR2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjEpO1xuICAgIHNwbGF0LmNvbm5lY3Qoc0JwKTtcbiAgICBzQnAuY29ubmVjdChzR2Fpbik7XG4gICAgc0dhaW4uY29ubmVjdChvdXQpO1xuICAgIHNwbGF0LnN0YXJ0KHQsIE1hdGgucmFuZG9tKCkgKiAxLjQsIDAuMTEpO1xuXG4gICAgLy8gTGF5ZXIgMjogQWNpZGljIHNpenpsZSAocmljaGVyIGFuZCBsb25nZXIgb24gZGlyZWN0IGhpdClcbiAgICBjb25zdCBzaXp6bGVEdXIgPSBpc0hpdCA/IDAuMjggOiAwLjExO1xuICAgIGNvbnN0IHNpenpsZSA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICBzaXp6bGUuYnVmZmVyID0gdGhpcy53aGl0ZU5vaXNlQnVmZmVyO1xuICAgIGNvbnN0IHN6SHAgPSBjdHguY3JlYXRlQmlxdWFkRmlsdGVyKCk7XG4gICAgc3pIcC50eXBlID0gJ2hpZ2hwYXNzJztcbiAgICBzekhwLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZSgzODAwLCB0KTtcbiAgICBjb25zdCBzekJwID0gY3R4LmNyZWF0ZUJpcXVhZEZpbHRlcigpO1xuICAgIHN6QnAudHlwZSA9ICdiYW5kcGFzcyc7XG4gICAgc3pCcC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoNjEwMCwgdCk7XG4gICAgc3pCcC5RLnNldFZhbHVlQXRUaW1lKDEuNCwgdCk7XG4gICAgY29uc3Qgc3pHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBzekdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMSwgdCk7XG4gICAgc3pHYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoKGlzSGl0ID8gMC4xNyA6IDAuMDYpICogc2NhbGUsIHQgKyAwLjAxOCk7XG4gICAgc3pHYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIHNpenpsZUR1cik7XG4gICAgc2l6emxlLmNvbm5lY3Qoc3pIcCk7XG4gICAgc3pIcC5jb25uZWN0KHN6QnApO1xuICAgIHN6QnAuY29ubmVjdChzekdhaW4pO1xuICAgIHN6R2Fpbi5jb25uZWN0KG91dCk7XG4gICAgc2l6emxlLnN0YXJ0KHQsIE1hdGgucmFuZG9tKCkgKiAxLjQsIHNpenpsZUR1ciArIDAuMDIpO1xuXG4gICAgLy8gU3VidGxlIG9yZ2FuaWMgc2l6emxlIGNyYWNrbGUgcG9wcyBvbiBoaXRcbiAgICBpZiAoaXNIaXQpIHtcbiAgICAgIGZvciAoY29uc3QgW29mZnNldCwgZnJlcV0gb2YgW1xuICAgICAgICBbMC4wNTUsIDUyMDBdLFxuICAgICAgICBbMC4xMjUsIDY4MDBdLFxuICAgICAgXSBhcyBjb25zdCkge1xuICAgICAgICBjb25zdCBjcmsgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICAgIGNyay5idWZmZXIgPSB0aGlzLndoaXRlTm9pc2VCdWZmZXI7XG4gICAgICAgIGNvbnN0IGNCcCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICAgICAgY0JwLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgICAgICBjQnAuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKGZyZXEsIHQgKyBvZmZzZXQpO1xuICAgICAgICBjQnAuUS5zZXRWYWx1ZUF0VGltZSgzLjIsIHQgKyBvZmZzZXQpO1xuICAgICAgICBjb25zdCBjR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICAgIGNHYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQgKyBvZmZzZXQpO1xuICAgICAgICBjR2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMDg1ICogc2NhbGUsIHQgKyBvZmZzZXQgKyAwLjAwNSk7XG4gICAgICAgIGNHYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIG9mZnNldCArIDAuMDMyKTtcbiAgICAgICAgY3JrLmNvbm5lY3QoY0JwKTtcbiAgICAgICAgY0JwLmNvbm5lY3QoY0dhaW4pO1xuICAgICAgICBjR2Fpbi5jb25uZWN0KG91dCk7XG4gICAgICAgIGNyay5zdGFydCh0ICsgb2Zmc2V0LCBNYXRoLnJhbmRvbSgpICogMS40LCAwLjA0KTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwbGF5U2hlZCgpOiB2b2lkIHtcbiAgICBjb25zdCBlbnYgPSB0aGlzLmdldEN0eCgpO1xuICAgIGlmICghZW52IHx8ICF0aGlzLm5vaXNlQnVmZmVyKSByZXR1cm47XG4gICAgY29uc3QgeyBjdHgsIG91dCB9ID0gZW52O1xuICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG5cbiAgICAvLyBEcnkgcGFwZXJ5IHJ1c3RsZVxuICAgIGNvbnN0IHNyYyA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICBzcmMuYnVmZmVyID0gdGhpcy5ub2lzZUJ1ZmZlcjtcbiAgICBjb25zdCBicCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICBicC50eXBlID0gJ2JhbmRwYXNzJztcbiAgICBicC5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMjEwMCwgdCk7XG4gICAgYnAuZnJlcXVlbmN5LmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDM2MDAsIHQgKyAwLjM1KTtcbiAgICBicC5RLnNldFZhbHVlQXRUaW1lKDEuNSwgdCk7XG5cbiAgICBjb25zdCBnID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBnLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMSwgdCk7XG4gICAgZy5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAuMjIsIHQgKyAwLjEpO1xuICAgIGcuZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgMC40KTtcblxuICAgIHNyYy5jb25uZWN0KGJwKTtcbiAgICBicC5jb25uZWN0KGcpO1xuICAgIGcuY29ubmVjdChvdXQpO1xuICAgIHNyYy5zdGFydCh0LCBNYXRoLnJhbmRvbSgpLCAwLjQyKTtcbiAgfVxuXG4gIHBsYXlFYWdsZVNjcmVlY2goKTogdm9pZCB7XG4gICAgY29uc3QgZW52ID0gdGhpcy5nZXRDdHgoKTtcbiAgICBpZiAoIWVudikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgY29uc3Qgb3NjID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICBjb25zdCBnID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBvc2MudHlwZSA9ICd0cmlhbmdsZSc7XG4gICAgb3NjLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZSgxODUwLCB0KTtcbiAgICBvc2MuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMjM1MCwgdCArIDAuMTIpO1xuICAgIG9zYy5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgxMTUwLCB0ICsgMC41NSk7XG5cbiAgICBnLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQpO1xuICAgIGcuZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjE2LCB0ICsgMC4wNik7XG4gICAgZy5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjU4KTtcblxuICAgIG9zYy5jb25uZWN0KGcpO1xuICAgIGcuY29ubmVjdChvdXQpO1xuICAgIG9zYy5zdGFydCh0KTtcbiAgICBvc2Muc3RvcCh0ICsgMC42KTtcbiAgfVxuXG4gIHBsYXlQb3dlclVwKCk6IHZvaWQge1xuICAgIGNvbnN0IGVudiA9IHRoaXMuZ2V0Q3R4KCk7XG4gICAgaWYgKCFlbnYpIHJldHVybjtcbiAgICBjb25zdCB7IGN0eCwgb3V0IH0gPSBlbnY7XG4gICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAvLyBTb2Z0IG9yZ2FuaWMgbWFyaW1iYS93b29kLXRhcCBkb3VibGUgbm90ZSAobm8gcmV0cm8gc3ludGgpXG4gICAgZm9yIChjb25zdCBbb2Zmc2V0LCBmcmVxXSBvZiBbXG4gICAgICBbMCwgMzkyXSxcbiAgICAgIFswLjA4LCA1MjMuMjVdLFxuICAgIF0gYXMgY29uc3QpIHtcbiAgICAgIGNvbnN0IG9zYyA9IGN0eC5jcmVhdGVPc2NpbGxhdG9yKCk7XG4gICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgICAgb3NjLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZShmcmVxLCB0ICsgb2Zmc2V0KTtcbiAgICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjE4LCB0ICsgb2Zmc2V0KTtcbiAgICAgIGdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgb2Zmc2V0ICsgMC4xNik7XG4gICAgICBvc2MuY29ubmVjdChnYWluKTtcbiAgICAgIGdhaW4uY29ubmVjdChvdXQpO1xuICAgICAgb3NjLnN0YXJ0KHQgKyBvZmZzZXQpO1xuICAgICAgb3NjLnN0b3AodCArIG9mZnNldCArIDAuMTcpO1xuICAgIH1cbiAgfVxuXG4gIHBsYXlLaWxsKCk6IHZvaWQge1xuICAgIGNvbnN0IGVudiA9IHRoaXMuZ2V0Q3R4KCk7XG4gICAgaWYgKCFlbnYgfHwgIXRoaXMubm9pc2VCdWZmZXIpIHJldHVybjtcbiAgICBjb25zdCB7IGN0eCwgb3V0IH0gPSBlbnY7XG4gICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAvLyBEZWVwIG9yZ2FuaWMgc3RyaWtlIHRodWQgKyB3YXJtIHdvb2RlbiBjb25maXJtYXRpb25cbiAgICBjb25zdCBvc2MgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgIG9zYy5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMTgwLCB0KTtcbiAgICBvc2MuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoNTIsIHQgKyAwLjE4KTtcbiAgICBnYWluLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4yOCwgdCk7XG4gICAgZ2Fpbi5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjIpO1xuICAgIG9zYy5jb25uZWN0KGdhaW4pO1xuICAgIGdhaW4uY29ubmVjdChvdXQpO1xuICAgIG9zYy5zdGFydCh0KTtcbiAgICBvc2Muc3RvcCh0ICsgMC4yMik7XG5cbiAgICB0aGlzLnBsYXlFYXQodHJ1ZSk7XG4gIH1cblxuICBwbGF5U2hpZWxkQnJlYWsoKTogdm9pZCB7XG4gICAgY29uc3QgZW52ID0gdGhpcy5nZXRDdHgoKTtcbiAgICBpZiAoIWVudiB8fCAhdGhpcy5ub2lzZUJ1ZmZlcikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgY29uc3Qgc3JjID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgIHNyYy5idWZmZXIgPSB0aGlzLm5vaXNlQnVmZmVyO1xuICAgIGNvbnN0IGJwID0gY3R4LmNyZWF0ZUJpcXVhZEZpbHRlcigpO1xuICAgIGJwLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgIGJwLmZyZXF1ZW5jeS5zZXRWYWx1ZUF0VGltZSgxMjAwLCB0KTtcbiAgICBicC5mcmVxdWVuY3kuZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgzMjAsIHQgKyAwLjIpO1xuXG4gICAgY29uc3QgZyA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgZy5nYWluLnNldFZhbHVlQXRUaW1lKDAuMjgsIHQpO1xuICAgIGcuZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgMC4yMik7XG5cbiAgICBzcmMuY29ubmVjdChicCk7XG4gICAgYnAuY29ubmVjdChnKTtcbiAgICBnLmNvbm5lY3Qob3V0KTtcbiAgICBzcmMuc3RhcnQodCwgTWF0aC5yYW5kb20oKSwgMC4yNCk7XG4gIH1cblxuICBwbGF5RGVhdGgoKTogdm9pZCB7XG4gICAgY29uc3QgZW52ID0gdGhpcy5nZXRDdHgoKTtcbiAgICBpZiAoIWVudiB8fCAhdGhpcy5ub2lzZUJ1ZmZlcikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgLy8gTG93IGVhcnRoeSB0aHVkICsgZmFkaW5nIGJyZWF0aCBoaXNzXG4gICAgY29uc3Qgb3NjID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBvc2MudHlwZSA9ICdzaW5lJztcbiAgICBvc2MuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDE0MCwgdCk7XG4gICAgb3NjLmZyZXF1ZW5jeS5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDM4LCB0ICsgMC4zNik7XG4gICAgZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMzIsIHQpO1xuICAgIGdhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCB0ICsgMC4zOCk7XG4gICAgb3NjLmNvbm5lY3QoZ2Fpbik7XG4gICAgZ2Fpbi5jb25uZWN0KG91dCk7XG4gICAgb3NjLnN0YXJ0KHQpO1xuICAgIG9zYy5zdG9wKHQgKyAwLjQpO1xuXG4gICAgY29uc3Qgc3JjID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgIHNyYy5idWZmZXIgPSB0aGlzLm5vaXNlQnVmZmVyO1xuICAgIGNvbnN0IGxwID0gY3R4LmNyZWF0ZUJpcXVhZEZpbHRlcigpO1xuICAgIGxwLnR5cGUgPSAnbG93cGFzcyc7XG4gICAgbHAuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDEyMDAsIHQpO1xuICAgIGxwLmZyZXF1ZW5jeS5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDI0MCwgdCArIDAuMzUpO1xuICAgIGNvbnN0IG5nID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICBuZy5nYWluLnNldFZhbHVlQXRUaW1lKDAuMjIsIHQpO1xuICAgIG5nLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIDAuMzYpO1xuICAgIHNyYy5jb25uZWN0KGxwKTtcbiAgICBscC5jb25uZWN0KG5nKTtcbiAgICBuZy5jb25uZWN0KG91dCk7XG4gICAgc3JjLnN0YXJ0KHQsIE1hdGgucmFuZG9tKCksIDAuMzgpO1xuICB9XG5cbiAgLyoqIE5hdHVyYWwgY2VsZWJyYXRvcnkgd29vZGVuIGNoaW1lIGFycGVnZ2lvICsgZ2VudGxlIGxlYWYgcnVzdGxlIG9uIHZpY3RvcnkgKi9cbiAgcGxheVZpY3RvcnkoKTogdm9pZCB7XG4gICAgY29uc3QgZW52ID0gdGhpcy5nZXRDdHgoKTtcbiAgICBpZiAoIWVudikgcmV0dXJuO1xuICAgIGNvbnN0IHsgY3R4LCBvdXQgfSA9IGVudjtcbiAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuXG4gICAgLy8gV2FybSBtYXJpbWJhL3dvb2QtY2hpbWUgYXNjZW5kaW5nIG5hdHVyYWwgbWFqb3IgYXJwZWdnaW8gKEM1LCBFNSwgRzUsIEM2KVxuICAgIGNvbnN0IG5vdGVzOiByZWFkb25seSBbbnVtYmVyLCBudW1iZXIsIG51bWJlcl1bXSA9IFtcbiAgICAgIFswLjAsIDUyMy4yNSwgMC4yMl0sXG4gICAgICBbMC4xMSwgNjU5LjI1LCAwLjIyXSxcbiAgICAgIFswLjIyLCA3ODMuOTksIDAuMjRdLFxuICAgICAgWzAuMzQsIDEwNDYuNSwgMC4yOF0sXG4gICAgXTtcblxuICAgIGZvciAoY29uc3QgW29mZnNldCwgZnJlcSwgYW1wXSBvZiBub3Rlcykge1xuICAgICAgY29uc3Qgc3RhcnQgPSB0ICsgb2Zmc2V0O1xuICAgICAgY29uc3QgZGVjYXkgPSBvZmZzZXQgPj0gMC4zID8gMC41NSA6IDAuMjg7XG5cbiAgICAgIC8vIEZ1bmRhbWVudGFsIHdhcm0gd29vZHkgdG9uZVxuICAgICAgY29uc3Qgb3NjID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgb3NjLnR5cGUgPSAnc2luZSc7XG4gICAgICBvc2MuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKGZyZXEsIHN0YXJ0KTtcbiAgICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjAwMSwgc3RhcnQpO1xuICAgICAgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKGFtcCwgc3RhcnQgKyAwLjAxMik7XG4gICAgICBnYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgc3RhcnQgKyBkZWNheSk7XG4gICAgICBvc2MuY29ubmVjdChnYWluKTtcbiAgICAgIGdhaW4uY29ubmVjdChvdXQpO1xuICAgICAgb3NjLnN0YXJ0KHN0YXJ0KTtcbiAgICAgIG9zYy5zdG9wKHN0YXJ0ICsgZGVjYXkgKyAwLjAyKTtcblxuICAgICAgLy8gU29mdCB3b29kZW4gb3ZlcnRvbmUgaGFybW9uaWMgZm9yIG9yZ2FuaWMgbWFyaW1iYSByZXNvbmFuY2VcbiAgICAgIGNvbnN0IG92ZXJ0b25lID0gY3R4LmNyZWF0ZU9zY2lsbGF0b3IoKTtcbiAgICAgIGNvbnN0IG9HYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIG92ZXJ0b25lLnR5cGUgPSAndHJpYW5nbGUnO1xuICAgICAgb3ZlcnRvbmUuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKGZyZXEgKiAyLCBzdGFydCk7XG4gICAgICBvR2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lKDAuMDAxLCBzdGFydCk7XG4gICAgICBvR2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKGFtcCAqIDAuMjIsIHN0YXJ0ICsgMC4wMDgpO1xuICAgICAgb0dhaW4uZ2Fpbi5leHBvbmVudGlhbFJhbXBUb1ZhbHVlQXRUaW1lKDAuMDAxLCBzdGFydCArIGRlY2F5ICogMC40NSk7XG4gICAgICBvdmVydG9uZS5jb25uZWN0KG9HYWluKTtcbiAgICAgIG9HYWluLmNvbm5lY3Qob3V0KTtcbiAgICAgIG92ZXJ0b25lLnN0YXJ0KHN0YXJ0KTtcbiAgICAgIG92ZXJ0b25lLnN0b3Aoc3RhcnQgKyBkZWNheSAqIDAuNSk7XG4gICAgfVxuXG4gICAgLy8gR2VudGxlIGNlbGVicmF0b3J5IGxlYWYgcnVzdGxlIHVuZGVybmVhdGhcbiAgICBpZiAodGhpcy5ub2lzZUJ1ZmZlcikge1xuICAgICAgY29uc3Qgc3JjID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgc3JjLmJ1ZmZlciA9IHRoaXMubm9pc2VCdWZmZXI7XG4gICAgICBjb25zdCBicCA9IGN0eC5jcmVhdGVCaXF1YWRGaWx0ZXIoKTtcbiAgICAgIGJwLnR5cGUgPSAnYmFuZHBhc3MnO1xuICAgICAgYnAuZnJlcXVlbmN5LnNldFZhbHVlQXRUaW1lKDE2MDAsIHQpO1xuICAgICAgYnAuZnJlcXVlbmN5LmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDI2MDAsIHQgKyAwLjQ1KTtcbiAgICAgIGJwLlEuc2V0VmFsdWVBdFRpbWUoMS40LCB0KTtcbiAgICAgIGNvbnN0IG5nID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIG5nLmdhaW4uc2V0VmFsdWVBdFRpbWUoMC4wMDEsIHQpO1xuICAgICAgbmcuZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSgwLjA5LCB0ICsgMC4wOCk7XG4gICAgICBuZy5nYWluLmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMC4wMDEsIHQgKyAwLjUpO1xuICAgICAgc3JjLmNvbm5lY3QoYnApO1xuICAgICAgYnAuY29ubmVjdChuZyk7XG4gICAgICBuZy5jb25uZWN0KG91dCk7XG4gICAgICBzcmMuc3RhcnQodCwgTWF0aC5yYW5kb20oKSwgMC41Mik7XG4gICAgfVxuICB9XG5cbiAgLyoqIFNvZnQgdGFjdGlsZSB3b29kZW4gVUkgY2xpY2sgKG5vIHN5bnRoIGJlZXApICovXG4gIHBsYXlDbGljaygpOiB2b2lkIHtcbiAgICBjb25zdCBlbnYgPSB0aGlzLmdldEN0eCgpO1xuICAgIGlmICghZW52KSByZXR1cm47XG4gICAgY29uc3QgeyBjdHgsIG91dCB9ID0gZW52O1xuICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG5cbiAgICBjb25zdCBvc2MgPSBjdHguY3JlYXRlT3NjaWxsYXRvcigpO1xuICAgIGNvbnN0IGdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgIG9zYy50eXBlID0gJ3NpbmUnO1xuICAgIG9zYy5mcmVxdWVuY3kuc2V0VmFsdWVBdFRpbWUoMzIwLCB0KTtcbiAgICBvc2MuZnJlcXVlbmN5LmV4cG9uZW50aWFsUmFtcFRvVmFsdWVBdFRpbWUoMTQwLCB0ICsgMC4wMzIpO1xuICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZSgwLjE0LCB0KTtcbiAgICBnYWluLmdhaW4uZXhwb25lbnRpYWxSYW1wVG9WYWx1ZUF0VGltZSgwLjAwMSwgdCArIDAuMDM4KTtcbiAgICBvc2MuY29ubmVjdChnYWluKTtcbiAgICBnYWluLmNvbm5lY3Qob3V0KTtcbiAgICBvc2Muc3RhcnQodCk7XG4gICAgb3NjLnN0b3AodCArIDAuMDQyKTtcbiAgfVxuXG4gIGRpc3Bvc2UoKTogdm9pZCB7XG4gICAgdGhpcy5zdG9wQm9vc3RJbW1lZGlhdGUoKTtcbiAgICB0cnkge1xuICAgICAgdGhpcy5hbWJpZW50U291cmNlPy5zdG9wKCk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBpZ25vcmVcbiAgICB9XG4gICAgdGhpcy5hbWJpZW50U291cmNlID0gbnVsbDtcbiAgICB0aGlzLmF1ZGlvLmRpc3Bvc2UoKTtcbiAgfVxufVxuIiwgImltcG9ydCB0eXBlIHsgSWNvbk5hbWUgfSBmcm9tICcuL2ljb25zJztcbmltcG9ydCB0eXBlIHtcbiAgQWNoaWV2ZW1lbnREZWYsXG4gIEJpb21lRGVmLFxuICBCaW9tZUlkLFxuICBHbG9iYWxMZWFkZXJFbnRyeSxcbiAgTWlzc2lvbkRlZixcbiAgUG93ZXJVcFR5cGUsXG4gIFByZXlUeXBlLFxuICBTYXZlRGF0YSxcbiAgU2Vhc29uVGllckRlZixcbiAgU2tpbkRlZixcbiAgU2tpblJhcml0eSxcbn0gZnJvbSAnLi90eXBlcyc7XG5cbmV4cG9ydCBjb25zdCBBUkVOQV9SQURJVVMgPSAyNTAwO1xuZXhwb3J0IGNvbnN0IEJBU0VfRk9PRF9UQVJHRVQgPSA0NjA7XG5leHBvcnQgY29uc3QgU1BFQ0lBTF9GT09EX1RBUkdFVCA9IDE4O1xuZXhwb3J0IGNvbnN0IFBPV0VSVVBfVEFSR0VUID0gMTE7XG5leHBvcnQgY29uc3QgQk9UX0NPVU5UID0gMTg7XG5leHBvcnQgY29uc3QgVElNRURfTU9ERV9TRUNPTkRTID0gMTgwOyAvLyAzIG1pbnV0ZXNcbmV4cG9ydCBjb25zdCBURUFNX1RBUkdFVF9TQ09SRSA9IDMwMDA7XG5leHBvcnQgY29uc3QgSElHSF9TQ09SRV9NSUxFU1RPTkUgPSAzMDA7XG5leHBvcnQgY29uc3QgSElESU5HX1NQT1RfQ09VTlQgPSAyMDtcblxuZXhwb3J0IGNvbnN0IFdPUk1fQkFTRV9TUEVFRCA9IDIwNTtcbmV4cG9ydCBjb25zdCBXT1JNX0JPT1NUX01VTFRJUExJRVIgPSAxLjc2O1xuZXhwb3J0IGNvbnN0IFdPUk1fVFVSTl9SQVRFID0gNS4zOyAvLyByYWQvc1xuZXhwb3J0IGNvbnN0IFdPUk1fTUlOX01BU1MgPSAxNjtcbmV4cG9ydCBjb25zdCBXT1JNX1NUQVJUX01BU1MgPSAyODtcbmV4cG9ydCBjb25zdCBCT09TVF9NQVNTX0NPU1RfUEVSX1NFQyA9IDUuMjtcblxuZXhwb3J0IGNvbnN0IFZFTk9NX0NPT0xET1dOID0gNi41OyAvLyBzZWNvbmRzXG5leHBvcnQgY29uc3QgVkVOT01fU1BFRUQgPSA2NDA7XG5leHBvcnQgY29uc3QgVkVOT01fU0xPV19EVVJBVElPTiA9IDMuMDtcbmV4cG9ydCBjb25zdCBWRU5PTV9TTE9XX0ZBQ1RPUiA9IDAuNTU7XG5cbmV4cG9ydCBjb25zdCBTSEVEX01JTEVTVE9ORVMgPSBbNTUsIDk1LCAxNDUsIDIxMCwgMjkwLCAzOTAsIDUyMCwgNjgwLCA5MDBdO1xuXG4vLyBOYXR1cmFsIFdpbGRsaWZlIFBhbGV0dGUgT25seVxuZXhwb3J0IGNvbnN0IFBBTEVUVEUgPSB7XG4gIGZvcmVzdEdyZWVuOiAnIzJGNEYyRicsXG4gIG1vc3M6ICcjNUI3QjNBJyxcbiAgc2FuZDogJyNEOEM3OUEnLFxuICBjbGF5OiAnI0E4NjQzQycsXG4gIGJhcmtCcm93bjogJyM0QTM2MjYnLFxuICBib25lV2hpdGU6ICcjRjJFQkREJyxcbiAgd2FybmluZ1JlZDogJyNCMjNBMkUnLFxuICBhY2NlbnRBbWJlcjogJyNFMEEwMzAnLFxufTtcblxuZXhwb3J0IGNvbnN0IFJBUklUWV9DT0xPUlM6IFJlY29yZDxTa2luUmFyaXR5LCBzdHJpbmc+ID0ge1xuICBjb21tb246ICcjNUI3QjNBJyxcbiAgcmFyZTogJyMyRjRGMkYnLFxuICBlcGljOiAnI0E4NjQzQycsXG4gIGxlZ2VuZGFyeTogJyNFMEEwMzAnLFxufTtcblxuZXhwb3J0IGNvbnN0IFBSRVlfVFlQRVM6IFByZXlUeXBlW10gPSBbJ21vdXNlJywgJ2Zyb2cnLCAnZWdnJywgJ2JpcmQnLCAnZnJ1aXQnLCAnaW5zZWN0J107XG5cbmV4cG9ydCBjb25zdCBQUkVZX1NUQVRTOiBSZWNvcmQ8UHJleVR5cGUsIHsgdmFsdWU6IG51bWJlcjsgcmFkaXVzOiBudW1iZXI7IGh1bmdlcjogbnVtYmVyOyBjb2xvcjogc3RyaW5nIH0+ID0ge1xuICBpbnNlY3Q6IHsgdmFsdWU6IDEuMCwgcmFkaXVzOiA3LjUsIGh1bmdlcjogOCwgY29sb3I6ICcjNUI3QjNBJyB9LFxuICBmcnVpdDogeyB2YWx1ZTogMS4zLCByYWRpdXM6IDguNSwgaHVuZ2VyOiAxMSwgY29sb3I6ICcjQjIzQTJFJyB9LFxuICBlZ2c6IHsgdmFsdWU6IDEuOCwgcmFkaXVzOiA5LjUsIGh1bmdlcjogMTQsIGNvbG9yOiAnI0YyRUJERCcgfSxcbiAgZnJvZzogeyB2YWx1ZTogMi4yLCByYWRpdXM6IDEwLjUsIGh1bmdlcjogMTcsIGNvbG9yOiAnIzVCN0IzQScgfSxcbiAgbW91c2U6IHsgdmFsdWU6IDIuNiwgcmFkaXVzOiAxMS41LCBodW5nZXI6IDIwLCBjb2xvcjogJyM5QzhEN0InIH0sXG4gIGJpcmQ6IHsgdmFsdWU6IDMuMCwgcmFkaXVzOiAxMS41LCBodW5nZXI6IDIyLCBjb2xvcjogJyNBODY0M0MnIH0sXG4gIGdvbGRlbl9wcmV5OiB7IHZhbHVlOiA3LjUsIHJhZGl1czogMTQuNSwgaHVuZ2VyOiAzNiwgY29sb3I6ICcjRTBBMDMwJyB9LFxufTtcblxuZXhwb3J0IGNvbnN0IFBPV0VSVVBfSU5GTzogUmVjb3JkPFxuICBQb3dlclVwVHlwZSxcbiAgeyBuYW1lOiBzdHJpbmc7IGljb246IEljb25OYW1lOyBjb2xvcjogc3RyaW5nOyBkdXJhdGlvbjogbnVtYmVyOyBkZXNjOiBzdHJpbmcgfVxuPiA9IHtcbiAgbWFnbmV0OiB7XG4gICAgbmFtZTogJ1NjZW50IFB1bGwnLFxuICAgIGljb246ICdtYWduZXQnLFxuICAgIGNvbG9yOiAnI0E4NjQzQycsXG4gICAgZHVyYXRpb246IDEwLFxuICAgIGRlc2M6ICdEcmF3cyBuZWFyYnkgcHJleScsXG4gIH0sXG4gIHNoaWVsZDoge1xuICAgIG5hbWU6ICdUaGljayBTY2FsZXMnLFxuICAgIGljb246ICdzaGllbGQnLFxuICAgIGNvbG9yOiAnIzJGNEYyRicsXG4gICAgZHVyYXRpb246IDEwLFxuICAgIGRlc2M6ICdTdXJ2aXZlIG9uZSBoaXQnLFxuICB9LFxuICBzcGVlZDoge1xuICAgIG5hbWU6ICdBZHJlbmFsaW5lJyxcbiAgICBpY29uOiAnc3BlZWQnLFxuICAgIGNvbG9yOiAnI0UwQTAzMCcsXG4gICAgZHVyYXRpb246IDgsXG4gICAgZGVzYzogJ0ZyZWUgYm9vc3QsIG5vIHNocmluaycsXG4gIH0sXG4gIGRvdWJsZToge1xuICAgIG5hbWU6ICcyeCBGZWFzdCcsXG4gICAgaWNvbjogJ2RvdWJsZScsXG4gICAgY29sb3I6ICcjNUI3QjNBJyxcbiAgICBkdXJhdGlvbjogMTAsXG4gICAgZGVzYzogJ0RvdWJsZSBwb2ludHMnLFxuICB9LFxuICBnaG9zdDoge1xuICAgIG5hbWU6ICdNaXN0IFNsaXAnLFxuICAgIGljb246ICdnaG9zdCcsXG4gICAgY29sb3I6ICcjNEEzNjI2JyxcbiAgICBkdXJhdGlvbjogNyxcbiAgICBkZXNjOiAnUGhhc2UgdGhyb3VnaCBzbmFrZXMnLFxuICB9LFxuICBjYW1vdWZsYWdlOiB7XG4gICAgbmFtZTogJ0NhbW91ZmxhZ2UnLFxuICAgIGljb246ICdjYW1vJyxcbiAgICBjb2xvcjogJyM1QjdCM0EnLFxuICAgIGR1cmF0aW9uOiAxMCxcbiAgICBkZXNjOiAnQmxlbmQgaW50byBncm91bmQnLFxuICB9LFxufTtcblxuZXhwb3J0IGNvbnN0IFBPV0VSVVBfVFlQRVM6IFBvd2VyVXBUeXBlW10gPSBbJ21hZ25ldCcsICdzaGllbGQnLCAnc3BlZWQnLCAnZG91YmxlJywgJ2dob3N0JywgJ2NhbW91ZmxhZ2UnXTtcblxuZXhwb3J0IGNvbnN0IFNLSU5TOiBTa2luRGVmW10gPSBbXG4gIHtcbiAgICBpZDogJ3JldGljdWxhdGVkX3B5dGhvbicsXG4gICAgbmFtZTogJ1JldGljdWxhdGVkIFB5dGhvbicsXG4gICAgc3BlY2llczogJ01hbGF5b3B5dGhvbiByZXRpY3VsYXR1cycsXG4gICAgcmFyaXR5OiAnY29tbW9uJyxcbiAgICBiYXNlQ29sb3I6ICcjQjg5NTVFJyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyM2NjQ2MjgnLFxuICAgIGFjY2VudENvbG9yOiAnIzM2MjcxQScsXG4gICAgYmVsbHlDb2xvcjogJyNFNUQ1QjInLFxuICAgIGV5ZUNvbG9yOiAnI0Q2OUEzQScsXG4gICAgY29sb3JzOiBbJyNCODk1NUUnLCAnIzY2NDYyOCcsICcjMzYyNzFBJ10sXG4gICAgdW5sb2NrVHlwZTogJ2ZyZWUnLFxuICAgIHVubG9ja1ZhbHVlOiAwLFxuICAgIGRlc2NyaXB0aW9uOiAnRGlhbW9uZCBnZW9tZXRyaWMgdGFuLCBicm93biAmIGRhcmsgYmFyayBwYXR0ZXJuJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnY29ybl9zbmFrZScsXG4gICAgbmFtZTogJ0Nvcm4gU25ha2UnLFxuICAgIHNwZWNpZXM6ICdQYW50aGVyb3BoaXMgZ3V0dGF0dXMnLFxuICAgIHJhcml0eTogJ2NvbW1vbicsXG4gICAgYmFzZUNvbG9yOiAnI0NDNkUzMycsXG4gICAgc2Vjb25kYXJ5Q29sb3I6ICcjOUUzMTI0JyxcbiAgICBhY2NlbnRDb2xvcjogJyMzQTI4MUUnLFxuICAgIGJlbGx5Q29sb3I6ICcjRURFMEM4JyxcbiAgICBleWVDb2xvcjogJyNENjg2MzgnLFxuICAgIGNvbG9yczogWycjQ0M2RTMzJywgJyM5RTMxMjQnLCAnIzNBMjgxRSddLFxuICAgIHVubG9ja1R5cGU6ICdmcmVlJyxcbiAgICB1bmxvY2tWYWx1ZTogMCxcbiAgICBkZXNjcmlwdGlvbjogJ1dhcm0gcnVzc2V0IHdpdGggZGFyay1vdXRsaW5lZCBjcmltc29uIHNhZGRsZXMnLFxuICB9LFxuICB7XG4gICAgaWQ6ICdiYWxsX3B5dGhvbicsXG4gICAgbmFtZTogJ0JhbGwgUHl0aG9uJyxcbiAgICBzcGVjaWVzOiAnUHl0aG9uIHJlZ2l1cycsXG4gICAgcmFyaXR5OiAnY29tbW9uJyxcbiAgICBiYXNlQ29sb3I6ICcjNEEzNjI2JyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyNDNDk2NDUnLFxuICAgIGFjY2VudENvbG9yOiAnIzJFMjAxNicsXG4gICAgYmVsbHlDb2xvcjogJyNFNEQ4QkUnLFxuICAgIGV5ZUNvbG9yOiAnI0E4N0Q0MycsXG4gICAgY29sb3JzOiBbJyM0QTM2MjYnLCAnI0M0OTY0NScsICcjMkUyMDE2J10sXG4gICAgdW5sb2NrVHlwZTogJ2ZyZWUnLFxuICAgIHVubG9ja1ZhbHVlOiAwLFxuICAgIGRlc2NyaXB0aW9uOiAnUmljaCBiYXJrIGJyb3duIHdpdGggZ29sZGVuLW9jaHJlIGJsb3RjaGVzJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnZ3JlZW5fdHJlZV9weXRob24nLFxuICAgIG5hbWU6ICdHcmVlbiBUcmVlIFB5dGhvbicsXG4gICAgc3BlY2llczogJ01vcmVsaWEgdmlyaWRpcycsXG4gICAgcmFyaXR5OiAncmFyZScsXG4gICAgYmFzZUNvbG9yOiAnIzRFOEM0NCcsXG4gICAgc2Vjb25kYXJ5Q29sb3I6ICcjRENFOERGJyxcbiAgICBhY2NlbnRDb2xvcjogJyMyQjU0MjcnLFxuICAgIGJlbGx5Q29sb3I6ICcjQzlEOThBJyxcbiAgICBleWVDb2xvcjogJyNEOUM5NTInLFxuICAgIGNvbG9yczogWycjNEU4QzQ0JywgJyNEQ0U4REYnLCAnIzJCNTQyNyddLFxuICAgIHVubG9ja1R5cGU6ICdjb2lucycsXG4gICAgdW5sb2NrVmFsdWU6IDEyMCxcbiAgICBkZXNjcmlwdGlvbjogJ0Nhbm9weSBsZWFmIGdyZWVuIHdpdGggcGFsZSBkb3JzYWwgZGFzaGVzJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnY29yYWxfc25ha2UnLFxuICAgIG5hbWU6ICdDb3JhbCBTbmFrZScsXG4gICAgc3BlY2llczogJ01pY3J1cnVzIGZ1bHZpdXMnLFxuICAgIHJhcml0eTogJ3JhcmUnLFxuICAgIGJhc2VDb2xvcjogJyNCMjNBMkUnLFxuICAgIHNlY29uZGFyeUNvbG9yOiAnI0UwQjQ0NicsXG4gICAgYWNjZW50Q29sb3I6ICcjMkQyNTIwJyxcbiAgICBiZWxseUNvbG9yOiAnI0U4QzhBMicsXG4gICAgZXllQ29sb3I6ICcjM0EyQzI2JyxcbiAgICBjb2xvcnM6IFsnI0IyM0EyRScsICcjRTBCNDQ2JywgJyMyRDI1MjAnXSxcbiAgICB1bmxvY2tUeXBlOiAnY29pbnMnLFxuICAgIHVubG9ja1ZhbHVlOiAxNTAsXG4gICAgZGVzY3JpcHRpb246ICdWZW5vbW91cyByZWQsIG9jaHJlLXllbGxvdyAmIGNoYXJjb2FsIHJpbmdzJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnbWlsa19zbmFrZScsXG4gICAgbmFtZTogJ01pbGsgU25ha2UnLFxuICAgIHNwZWNpZXM6ICdMYW1wcm9wZWx0aXMgdHJpYW5ndWx1bScsXG4gICAgcmFyaXR5OiAncmFyZScsXG4gICAgYmFzZUNvbG9yOiAnI0I1M0IyQycsXG4gICAgc2Vjb25kYXJ5Q29sb3I6ICcjRUFFMENDJyxcbiAgICBhY2NlbnRDb2xvcjogJyMyQzI2MjInLFxuICAgIGJlbGx5Q29sb3I6ICcjRURFNEQyJyxcbiAgICBleWVDb2xvcjogJyM4RjNDMjgnLFxuICAgIGNvbG9yczogWycjQjUzQjJDJywgJyMyQzI2MjInLCAnI0VBRTBDQyddLFxuICAgIHVubG9ja1R5cGU6ICdsZXZlbCcsXG4gICAgdW5sb2NrVmFsdWU6IDIsXG4gICAgZGVzY3JpcHRpb246ICdSZWQsIGRhcmsgYmFyayAmIGNyZWFtIHRyaWNvbG9yZWQgYmFuZHMnLFxuICB9LFxuICB7XG4gICAgaWQ6ICd3ZXN0ZXJuX2RpYW1vbmRiYWNrJyxcbiAgICBuYW1lOiAnV2VzdGVybiBEaWFtb25kYmFjaycsXG4gICAgc3BlY2llczogJ0Nyb3RhbHVzIGF0cm94JyxcbiAgICByYXJpdHk6ICdlcGljJyxcbiAgICBiYXNlQ29sb3I6ICcjQTg5MTcyJyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyM1OTQyMkMnLFxuICAgIGFjY2VudENvbG9yOiAnI0U1RENDOCcsXG4gICAgYmVsbHlDb2xvcjogJyNEREQyQkMnLFxuICAgIGV5ZUNvbG9yOiAnI0M0QTE1NicsXG4gICAgY29sb3JzOiBbJyNBODkxNzInLCAnIzU5NDIyQycsICcjRTVEQ0M4J10sXG4gICAgdW5sb2NrVHlwZTogJ2NvaW5zJyxcbiAgICB1bmxvY2tWYWx1ZTogMjQwLFxuICAgIGhhc1JhdHRsZTogdHJ1ZSxcbiAgICBkZXNjcmlwdGlvbjogJ0RpYW1vbmQgYmxvdGNoZXMsIGJhbmRlZCB0YWlsICYgYm9vc3QgcmF0dGxlJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnYmxhY2tfbWFtYmEnLFxuICAgIG5hbWU6ICdCbGFjayBNYW1iYScsXG4gICAgc3BlY2llczogJ0RlbmRyb2FzcGlzIHBvbHlsZXBpcycsXG4gICAgcmFyaXR5OiAnZXBpYycsXG4gICAgYmFzZUNvbG9yOiAnIzQ2NEE0NycsXG4gICAgc2Vjb25kYXJ5Q29sb3I6ICcjNUU2NDVGJyxcbiAgICBhY2NlbnRDb2xvcjogJyMyRTMxMkUnLFxuICAgIGJlbGx5Q29sb3I6ICcjQjJCOEFCJyxcbiAgICBleWVDb2xvcjogJyM4QzdBNTYnLFxuICAgIGNvbG9yczogWycjNDY0QTQ3JywgJyM1RTY0NUYnLCAnI0IyQjhBQiddLFxuICAgIHVubG9ja1R5cGU6ICdsZXZlbCcsXG4gICAgdW5sb2NrVmFsdWU6IDQsXG4gICAgZGVzY3JpcHRpb246ICdTbGVlayBvbGl2ZS1jaGFyY29hbCBzY2FsZXMgd2l0aCBwYWxlIHNsYXRlIGJlbGx5JyxcbiAgfSxcbiAge1xuICAgIGlkOiAnZW1lcmFsZF90cmVlX2JvYScsXG4gICAgbmFtZTogJ0VtZXJhbGQgVHJlZSBCb2EnLFxuICAgIHNwZWNpZXM6ICdDb3JhbGx1cyBjYW5pbnVzJyxcbiAgICByYXJpdHk6ICdlcGljJyxcbiAgICBiYXNlQ29sb3I6ICcjMkY2RjQyJyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyNFREVCRTEnLFxuICAgIGFjY2VudENvbG9yOiAnIzFFNEEyQicsXG4gICAgYmVsbHlDb2xvcjogJyNERkQ2N0UnLFxuICAgIGV5ZUNvbG9yOiAnI0UwQjg0MycsXG4gICAgY29sb3JzOiBbJyMyRjZGNDInLCAnI0VERUJFMScsICcjREZENjdFJ10sXG4gICAgdW5sb2NrVHlwZTogJ2NvaW5zJyxcbiAgICB1bmxvY2tWYWx1ZTogMjgwLFxuICAgIGRlc2NyaXB0aW9uOiAnRGVlcCBmb3Jlc3QgZW1lcmFsZCB3aXRoIGNyaXNwIGl2b3J5IHppZ3phZ3MnLFxuICB9LFxuICB7XG4gICAgaWQ6ICdraW5nX2NvYnJhJyxcbiAgICBuYW1lOiAnS2luZyBDb2JyYScsXG4gICAgc3BlY2llczogJ09waGlvcGhhZ3VzIGhhbm5haCcsXG4gICAgcmFyaXR5OiAnbGVnZW5kYXJ5JyxcbiAgICBiYXNlQ29sb3I6ICcjNTY1QzNBJyxcbiAgICBzZWNvbmRhcnlDb2xvcjogJyMzNjNBMjQnLFxuICAgIGFjY2VudENvbG9yOiAnI0Q4Qzc5QScsXG4gICAgYmVsbHlDb2xvcjogJyNFMkQ0QTYnLFxuICAgIGV5ZUNvbG9yOiAnI0Q0OUQyQScsXG4gICAgY29sb3JzOiBbJyM1NjVDM0EnLCAnI0Q4Qzc5QScsICcjMzYzQTI0J10sXG4gICAgdW5sb2NrVHlwZTogJ2NvaW5zJyxcbiAgICB1bmxvY2tWYWx1ZTogNDIwLFxuICAgIGhhc0hvb2Q6IHRydWUsXG4gICAgaXJpZGVzY2VudDogdHJ1ZSxcbiAgICBkZXNjcmlwdGlvbjogJ09saXZlIGJhbmRzLCBwYWxlIGNoZXZyb25zICYgZmxhcmluZyBib29zdCBob29kJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnYWxiaW5vX2J1cm1lc2UnLFxuICAgIG5hbWU6ICdBbGJpbm8gQnVybWVzZScsXG4gICAgc3BlY2llczogJ1B5dGhvbiBiaXZpdHRhdHVzJyxcbiAgICByYXJpdHk6ICdsZWdlbmRhcnknLFxuICAgIGJhc2VDb2xvcjogJyNFMEI5NEUnLFxuICAgIHNlY29uZGFyeUNvbG9yOiAnI0Y1RUVEQicsXG4gICAgYWNjZW50Q29sb3I6ICcjQjg4NzJDJyxcbiAgICBiZWxseUNvbG9yOiAnI0Y3RjNFNicsXG4gICAgZXllQ29sb3I6ICcjQjg1NDQ4JyxcbiAgICBjb2xvcnM6IFsnI0UwQjk0RScsICcjRjVFRURCJywgJyNCODg3MkMnXSxcbiAgICB1bmxvY2tUeXBlOiAnbGV2ZWwnLFxuICAgIHVubG9ja1ZhbHVlOiA2LFxuICAgIGlyaWRlc2NlbnQ6IHRydWUsXG4gICAgZGVzY3JpcHRpb246ICdXYXJtIGdvbGQgJiBib25lLWl2b3J5IGJsb3RjaGVzIHdpdGggbmF0dXJhbCBzaGVlbicsXG4gIH0sXG4gIHtcbiAgICBpZDogJ2dhYm9vbl92aXBlcicsXG4gICAgbmFtZTogJ0dhYm9vbiBWaXBlcicsXG4gICAgc3BlY2llczogJ0JpdGlzIGdhYm9uaWNhJyxcbiAgICByYXJpdHk6ICdsZWdlbmRhcnknLFxuICAgIGJhc2VDb2xvcjogJyM4MjY0NTgnLFxuICAgIHNlY29uZGFyeUNvbG9yOiAnI0RGQ0ZBRicsXG4gICAgYWNjZW50Q29sb3I6ICcjNEEzNjI2JyxcbiAgICBiZWxseUNvbG9yOiAnI0Q0QzNBMycsXG4gICAgZXllQ29sb3I6ICcjQ0ZDMDk0JyxcbiAgICBjb2xvcnM6IFsnIzgyNjQ1OCcsICcjREZDRkFGJywgJyM0QTM2MjYnXSxcbiAgICB1bmxvY2tUeXBlOiAnbWlzc2lvbicsXG4gICAgdW5sb2NrVmFsdWU6IDMsXG4gICAgaXJpZGVzY2VudDogdHJ1ZSxcbiAgICBkZXNjcmlwdGlvbjogJ09ybmF0ZSBjcmVhbSwgdW1iZXIgJiBkdXN0eSBtYXV2ZSBraXRlIGdlb21ldHJ5JyxcbiAgfSxcbl07XG5cbi8vIERheWxpZ2h0LWxpdCwgZWFydGh5LCB3YXJtLCBzbGlnaHRseSBkZXNhdHVyYXRlZCBOYXR1cmFsIFdpbGRsaWZlIGJpb21lc1xuZXhwb3J0IGNvbnN0IEJJT01FUzogQmlvbWVEZWZbXSA9IFtcbiAge1xuICAgIGlkOiAnZm9yZXN0JyxcbiAgICBuYW1lOiAnRm9yZXN0IEZsb29yJyxcbiAgICBncm91bmRCYXNlOiAnIzczODU1MicsXG4gICAgZ3JvdW5kQWx0OiAnIzY0NzU0NicsXG4gICAgZ3JvdW5kRGV0YWlsOiAnIzg3OTY2MicsXG4gICAgYm9yZGVyT3V0ZXI6ICcjNEEzNjI2JyxcbiAgICBib3JkZXJJbm5lcjogJyM1QjdCM0EnLFxuICAgIGR1c3RDb2xvcjogJyNCNUEyN0UnLFxuICAgIGFtYmllbnRUb25lOiAnZm9yZXN0JyxcbiAgICB2aWduZXR0ZUNvbG9yOiAncmdiYSg3NCwgNTQsIDM4LCAwLjI0KScsXG4gIH0sXG4gIHtcbiAgICBpZDogJ2Rlc2VydCcsXG4gICAgbmFtZTogJ0Rlc2VydCBTYW5kJyxcbiAgICBncm91bmRCYXNlOiAnI0Q4Qzc5QScsXG4gICAgZ3JvdW5kQWx0OiAnI0M5QjQ4MicsXG4gICAgZ3JvdW5kRGV0YWlsOiAnI0UzRDVBRScsXG4gICAgYm9yZGVyT3V0ZXI6ICcjN0E1NDM0JyxcbiAgICBib3JkZXJJbm5lcjogJyNBODY0M0MnLFxuICAgIGR1c3RDb2xvcjogJyNFNUQ4QjUnLFxuICAgIGFtYmllbnRUb25lOiAnZGVzZXJ0JyxcbiAgICB2aWduZXR0ZUNvbG9yOiAncmdiYSg3NCwgNTQsIDM4LCAwLjIwKScsXG4gIH0sXG4gIHtcbiAgICBpZDogJ2p1bmdsZScsXG4gICAgbmFtZTogJ0p1bmdsZSBMZWF2ZXMnLFxuICAgIGdyb3VuZEJhc2U6ICcjNTc3MzQ0JyxcbiAgICBncm91bmRBbHQ6ICcjNEE2MzM5JyxcbiAgICBncm91bmREZXRhaWw6ICcjNkM4QTUyJyxcbiAgICBib3JkZXJPdXRlcjogJyMyRjRGMkYnLFxuICAgIGJvcmRlcklubmVyOiAnIzVCN0IzQScsXG4gICAgZHVzdENvbG9yOiAnIzhFODQ2MicsXG4gICAgYW1iaWVudFRvbmU6ICdqdW5nbGUnLFxuICAgIHZpZ25ldHRlQ29sb3I6ICdyZ2JhKDQ3LCA3OSwgNDcsIDAuMjgpJyxcbiAgfSxcbiAge1xuICAgIGlkOiAnY2F2ZScsXG4gICAgbmFtZTogJ1JvY2t5IENhdmUnLFxuICAgIGdyb3VuZEJhc2U6ICcjODc3RTcyJyxcbiAgICBncm91bmRBbHQ6ICcjNzU2QzYxJyxcbiAgICBncm91bmREZXRhaWw6ICcjOUM5Mjg0JyxcbiAgICBib3JkZXJPdXRlcjogJyM0QTM2MjYnLFxuICAgIGJvcmRlcklubmVyOiAnIzYzNTk0RScsXG4gICAgZHVzdENvbG9yOiAnI0IwQTY5NicsXG4gICAgYW1iaWVudFRvbmU6ICdjYXZlJyxcbiAgICB2aWduZXR0ZUNvbG9yOiAncmdiYSg3NCwgNTQsIDM4LCAwLjM0KScsXG4gIH0sXG4gIHtcbiAgICBpZDogJ3Nub3cnLFxuICAgIG5hbWU6ICdTbm93eSBHcm91bmQnLFxuICAgIGdyb3VuZEJhc2U6ICcjRENFM0UwJyxcbiAgICBncm91bmRBbHQ6ICcjQ0JENEQwJyxcbiAgICBncm91bmREZXRhaWw6ICcjRURGMkVGJyxcbiAgICBib3JkZXJPdXRlcjogJyM1RDY2NjEnLFxuICAgIGJvcmRlcklubmVyOiAnIzhGOUI5NCcsXG4gICAgZHVzdENvbG9yOiAnI0YyRUJERCcsXG4gICAgYW1iaWVudFRvbmU6ICdzbm93JyxcbiAgICB2aWduZXR0ZUNvbG9yOiAncmdiYSg3NCwgNTQsIDM4LCAwLjE4KScsXG4gIH0sXG5dO1xuXG5leHBvcnQgY29uc3QgUkVBQ1RJT05fSUNPTlM6IHsgaWQ6IEljb25OYW1lOyBsYWJlbDogc3RyaW5nIH1bXSA9IFtcbiAgeyBpZDogJ3NuYWtlJywgbGFiZWw6ICdIaXNzJyB9LFxuICB7IGlkOiAnY3Jvd24nLCBsYWJlbDogJ0tpbmcnIH0sXG4gIHsgaWQ6ICd0YXJnZXQnLCBsYWJlbDogJ0h1bnQnIH0sXG4gIHsgaWQ6ICdsZWFmJywgbGFiZWw6ICdIaWRlJyB9LFxuXTtcblxuZXhwb3J0IGNvbnN0IERBSUxZX1JFV0FSRFMgPSBbNDAsIDY1LCA5MCwgMTIwLCAxNjAsIDIyMCwgMzIwXTtcblxuZXhwb3J0IGNvbnN0IFNQSU5fV0hFRUxfU0xJQ0VTOiB7IGxhYmVsOiBzdHJpbmc7IHR5cGU6ICdjb2lucycgfCAneHAnOyBhbW91bnQ6IG51bWJlcjsgY29sb3I6IHN0cmluZyB9W10gPSBbXG4gIHsgbGFiZWw6ICcrNTAgQ29pbnMnLCB0eXBlOiAnY29pbnMnLCBhbW91bnQ6IDUwLCBjb2xvcjogJyM1QjdCM0EnIH0sXG4gIHsgbGFiZWw6ICcrMTAwIFhQJywgdHlwZTogJ3hwJywgYW1vdW50OiAxMDAsIGNvbG9yOiAnI0E4NjQzQycgfSxcbiAgeyBsYWJlbDogJysxMjAgQ29pbnMnLCB0eXBlOiAnY29pbnMnLCBhbW91bnQ6IDEyMCwgY29sb3I6ICcjRTBBMDMwJyB9LFxuICB7IGxhYmVsOiAnKzQwIENvaW5zJywgdHlwZTogJ2NvaW5zJywgYW1vdW50OiA0MCwgY29sb3I6ICcjNEEzNjI2JyB9LFxuICB7IGxhYmVsOiAnKzI1MCBDb2lucycsIHR5cGU6ICdjb2lucycsIGFtb3VudDogMjUwLCBjb2xvcjogJyMyRjRGMkYnIH0sXG4gIHsgbGFiZWw6ICcrMTgwIFhQJywgdHlwZTogJ3hwJywgYW1vdW50OiAxODAsIGNvbG9yOiAnI0E4NjQzQycgfSxcbiAgeyBsYWJlbDogJys4MCBDb2lucycsIHR5cGU6ICdjb2lucycsIGFtb3VudDogODAsIGNvbG9yOiAnIzVCN0IzQScgfSxcbiAgeyBsYWJlbDogJys1MDAgQ29pbnMnLCB0eXBlOiAnY29pbnMnLCBhbW91bnQ6IDUwMCwgY29sb3I6ICcjQjIzQTJFJyB9LFxuXTtcblxuZXhwb3J0IGNvbnN0IE1JU1NJT05TOiBNaXNzaW9uRGVmW10gPSBbXG4gIHsgaWQ6ICdlYXRfNjAnLCB0aXRsZTogJ0VhdCA2MCBwcmV5IGl0ZW1zJywgdHlwZTogJ2VhdCcsIHRhcmdldDogNjAsIHJld2FyZENvaW5zOiA2MCwgcmV3YXJkWHA6IDkwIH0sXG4gIHsgaWQ6ICdraWxsc18zJywgdGl0bGU6ICdFbGltaW5hdGUgMyByaXZhbCBzbmFrZXMnLCB0eXBlOiAna2lsbHMnLCB0YXJnZXQ6IDMsIHJld2FyZENvaW5zOiAxMDAsIHJld2FyZFhwOiAxNDAgfSxcbiAgeyBpZDogJ2xlbl8xMDAnLCB0aXRsZTogJ1JlYWNoIGxlbmd0aCAxMDAnLCB0eXBlOiAnbGVuZ3RoJywgdGFyZ2V0OiAxMDAsIHJld2FyZENvaW5zOiA4NSwgcmV3YXJkWHA6IDEyMCB9LFxuICB7IGlkOiAndmVub21fNCcsIHRpdGxlOiAnU2xvdyA0IHNuYWtlcyB3aXRoIFZlbm9tIFNwaXQnLCB0eXBlOiAndmVub20nLCB0YXJnZXQ6IDQsIHJld2FyZENvaW5zOiA5MCwgcmV3YXJkWHA6IDEzMCB9LFxuICB7IGlkOiAnc2hlZF8yJywgdGl0bGU6ICdTaGVkIHlvdXIgc2tpbiAyIHRpbWVzJywgdHlwZTogJ3NoZWQnLCB0YXJnZXQ6IDIsIHJld2FyZENvaW5zOiA4MCwgcmV3YXJkWHA6IDExMCB9LFxuICB7IGlkOiAnc3Vydl8xMjAnLCB0aXRsZTogJ1N1cnZpdmUgMTIwIHNlY29uZHMnLCB0eXBlOiAnc3Vydml2ZScsIHRhcmdldDogMTIwLCByZXdhcmRDb2luczogOTUsIHJld2FyZFhwOiAxMzAgfSxcbl07XG5cbmV4cG9ydCBjb25zdCBBQ0hJRVZFTUVOVFM6IEFjaGlldmVtZW50RGVmW10gPSBbXG4gIHsgaWQ6ICdmaXJzdF9raWxsJywgdGl0bGU6ICdGaXJzdCBTdHJpa2UnLCBkZXNjOiAnRWxpbWluYXRlIHlvdXIgZmlyc3Qgcml2YWwgc25ha2UnLCBpY29uOiAnc2t1bGwnLCByZXdhcmRDb2luczogNTAgfSxcbiAgeyBpZDogJ2FwZXhfMTAnLCB0aXRsZTogJ0FwZXggUHJlZGF0b3InLCBkZXNjOiAnUmVhY2ggMTAgdG90YWwgZWxpbWluYXRpb25zJywgaWNvbjogJ2Nyb3duJywgcmV3YXJkQ29pbnM6IDE1MCB9LFxuICB7IGlkOiAnZ2lhbnRfMTUwJywgdGl0bGU6ICdUaXRhbiBTZXJwZW50JywgZGVzYzogJ0dyb3cgdG8gbGVuZ3RoIDE1MCBpbiBvbmUgcnVuJywgaWNvbjogJ3NuYWtlJywgcmV3YXJkQ29pbnM6IDEyMCB9LFxuICB7IGlkOiAnc2hlZF9tYXN0ZXInLCB0aXRsZTogJ0ZyZXNoIFNjYWxlcycsIGRlc2M6ICdTaGVkIHlvdXIgc2tpbiAzIHRpbWVzIHRvdGFsJywgaWNvbjogJ3N0YXInLCByZXdhcmRDb2luczogODAgfSxcbiAgeyBpZDogJ3Zlbm9tX3NuaXBlcicsIHRpdGxlOiAnVmVub20gU25pcGVyJywgZGVzYzogJ0xhbmQgNSBWZW5vbSBTcGl0IGhpdHMnLCBpY29uOiAndmVub20nLCByZXdhcmRDb2luczogMTAwIH0sXG4gIHsgaWQ6ICdib3NzX3NsYXllcicsIHRpdGxlOiAnQW5hY29uZGEgU2xheWVyJywgZGVzYzogJ0RlZmVhdCBhIEdpYW50IEJvc3MgQW5hY29uZGEnLCBpY29uOiAndHJvcGh5JywgcmV3YXJkQ29pbnM6IDI1MCB9LFxuICB7IGlkOiAnZWFnbGVfZG9kZ2VyJywgdGl0bGU6ICdTaGFkb3cgTHVya2VyJywgZGVzYzogJ0hpZGUgaW4gYSBidXNoIG9yIGJ1cnJvdycsIGljb246ICdsZWFmJywgcmV3YXJkQ29pbnM6IDYwIH0sXG4gIHsgaWQ6ICdjb2xsZWN0b3JfNicsIHRpdGxlOiAnSGVycGV0b2xvZ2lzdCcsIGRlc2M6ICdVbmxvY2sgNiByZWFsIHNuYWtlIHNwZWNpZXMnLCBpY29uOiAnc2hpZWxkJywgcmV3YXJkQ29pbnM6IDE4MCB9LFxuXTtcblxuZXhwb3J0IGNvbnN0IFNFQVNPTl9QQVNTX1RJRVJTOiBTZWFzb25UaWVyRGVmW10gPSBbXG4gIHsgdGllcjogMSwgeHBSZXF1aXJlZDogMTAwLCByZXdhcmRUeXBlOiAnY29pbnMnLCByZXdhcmRWYWx1ZTogNjAsIGxhYmVsOiAnNjAgQ29pbnMnIH0sXG4gIHsgdGllcjogMiwgeHBSZXF1aXJlZDogMjUwLCByZXdhcmRUeXBlOiAnY29pbnMnLCByZXdhcmRWYWx1ZTogOTAsIGxhYmVsOiAnOTAgQ29pbnMnIH0sXG4gIHsgdGllcjogMywgeHBSZXF1aXJlZDogNDUwLCByZXdhcmRUeXBlOiAnY29pbnMnLCByZXdhcmRWYWx1ZTogMTMwLCBsYWJlbDogJzEzMCBDb2lucycgfSxcbiAgeyB0aWVyOiA0LCB4cFJlcXVpcmVkOiA3MDAsIHJld2FyZFR5cGU6ICdjb2lucycsIHJld2FyZFZhbHVlOiAxNzUsIGxhYmVsOiAnMTc1IENvaW5zJyB9LFxuICB7IHRpZXI6IDUsIHhwUmVxdWlyZWQ6IDEwMDAsIHJld2FyZFR5cGU6ICdza2luJywgcmV3YXJkVmFsdWU6ICdncmVlbl90cmVlX3B5dGhvbicsIGxhYmVsOiAnR3JlZW4gVHJlZSBQeXRob24nIH0sXG4gIHsgdGllcjogNiwgeHBSZXF1aXJlZDogMTM1MCwgcmV3YXJkVHlwZTogJ2NvaW5zJywgcmV3YXJkVmFsdWU6IDIyMCwgbGFiZWw6ICcyMjAgQ29pbnMnIH0sXG4gIHsgdGllcjogNywgeHBSZXF1aXJlZDogMTc1MCwgcmV3YXJkVHlwZTogJ2NvaW5zJywgcmV3YXJkVmFsdWU6IDI4MCwgbGFiZWw6ICcyODAgQ29pbnMnIH0sXG4gIHsgdGllcjogOCwgeHBSZXF1aXJlZDogMjIwMCwgcmV3YXJkVHlwZTogJ3NraW4nLCByZXdhcmRWYWx1ZTogJ2VtZXJhbGRfdHJlZV9ib2EnLCBsYWJlbDogJ0VtZXJhbGQgVHJlZSBCb2EnIH0sXG5dO1xuXG5leHBvcnQgY29uc3QgR0xPQkFMX0xFQURFUkJPQVJEX1BMQVlFUlM6IEdsb2JhbExlYWRlckVudHJ5W10gPSBbXG4gIHsgbmFtZTogJ1ZpcGVyS2luZ185OScsIHNjb3JlOiAxNDgyMCwga2lsbHM6IDY0LCBza2luSWQ6ICdraW5nX2NvYnJhJyB9LFxuICB7IG5hbWU6ICdTZXJwZW50UXVlZW4nLCBzY29yZTogMTI0NTAsIGtpbGxzOiA1MSwgc2tpbklkOiAnZ2Fib29uX3ZpcGVyJyB9LFxuICB7IG5hbWU6ICdSYXR0bGVTdHJpa2UnLCBzY29yZTogMTA5ODAsIGtpbGxzOiA0Nywgc2tpbklkOiAnd2VzdGVybl9kaWFtb25kYmFjaycgfSxcbiAgeyBuYW1lOiAnTWFtYmFTaGFkb3cnLCBzY29yZTogOTM0MCwga2lsbHM6IDM5LCBza2luSWQ6ICdibGFja19tYW1iYScgfSxcbiAgeyBuYW1lOiAnRW1lcmFsZEZhbmcnLCBzY29yZTogODEyMCwga2lsbHM6IDMzLCBza2luSWQ6ICdlbWVyYWxkX3RyZWVfYm9hJyB9LFxuICB7IG5hbWU6ICdHb2xkZW5Cb2EnLCBzY29yZTogNjg5MCwga2lsbHM6IDI4LCBza2luSWQ6ICdhbGJpbm9fYnVybWVzZScgfSxcbiAgeyBuYW1lOiAnRHVuZVNsaXRoZXInLCBzY29yZTogNTQxMCwga2lsbHM6IDIxLCBza2luSWQ6ICdyZXRpY3VsYXRlZF9weXRob24nIH0sXG4gIHsgbmFtZTogJ0NvcmFsQml0ZScsIHNjb3JlOiA0MjgwLCBraWxsczogMTcsIHNraW5JZDogJ2NvcmFsX3NuYWtlJyB9LFxuICB7IG5hbWU6ICdNb3NzU3RhbGtlcicsIHNjb3JlOiAzMTUwLCBraWxsczogMTIsIHNraW5JZDogJ2dyZWVuX3RyZWVfcHl0aG9uJyB9LFxuICB7IG5hbWU6ICdBbWJlclNjYWxlJywgc2NvcmU6IDIxOTAsIGtpbGxzOiA5LCBza2luSWQ6ICdjb3JuX3NuYWtlJyB9LFxuXTtcblxuZXhwb3J0IGNvbnN0IEJPVF9OQU1FUyA9IFtcbiAgJ0ZhbmdWaXBlcicsICdNb3NzQ29pbCcsICdEdW5lU2NhbGUnLCAnVGltYmVyUmF0dGxlJywgJ1NoYWRvd01hbWJhJyxcbiAgJ0p1bmdsZUJvYScsICdDYW55b25BZGRlcicsICdBbWJlclNlcnBlbnQnLCAnT2JzaWRpYW5GYW5nJywgJ0phZGVQeXRob24nLFxuICAnRnJvc3RWaXBlcicsICdDb3BwZXJoZWFkJywgJ1NhdmFubmFDb2lsJywgJ1N3YW1wS3JhaXQnLCAnUmlkZ2VUYWlwYW4nLFxuICAnQ2Fub3B5Qm9hJywgJ0JyYW1ibGVTbmVrJywgJ1BlYmJsZUFkZGVyJywgJ0dvbGRlbkFzcCcsICdDb2JyYU1pc3QnLFxuXTtcblxuZXhwb3J0IGZ1bmN0aW9uIHhwRm9yTGV2ZWwobGV2ZWw6IG51bWJlcik6IG51bWJlciB7XG4gIHJldHVybiBNYXRoLmZsb29yKDEyMCAqIE1hdGgucG93KGxldmVsLCAxLjMyKSk7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVEZWZhdWx0U2F2ZSgpOiBTYXZlRGF0YSB7XG4gIHJldHVybiB7XG4gICAgc2NoZW1hVmVyc2lvbjogMixcbiAgICBuaWNrbmFtZTogJ1dpbGRTZXJwZW50JyxcbiAgICBiZXN0U2NvcmU6IDAsXG4gICAgbG9uZ2VzdExlbmd0aDogV09STV9TVEFSVF9NQVNTLFxuICAgIHRvdGFsU2NvcmU6IDAsXG4gICAgdG90YWxLaWxsczogMCxcbiAgICB0b3RhbEZvb2Q6IDAsXG4gICAgYm9zc0tpbGxzOiAwLFxuICAgIHNoZWRDb3VudDogMCxcbiAgICB2ZW5vbUhpdHM6IDAsXG4gICAgZWFnbGVEb2RnZXM6IDAsXG4gICAgcm95YWxlV2luczogMCxcbiAgICBjb2luczogMTUwLFxuICAgIHhwOiAwLFxuICAgIGxldmVsOiAxLFxuICAgIHNlYXNvblhwOiAwLFxuICAgIGNsYWltZWRTZWFzb25UaWVyczogW10sXG4gICAgc2VsZWN0ZWRTa2luSWQ6ICdyZXRpY3VsYXRlZF9weXRob24nLFxuICAgIHNlbGVjdGVkQmlvbWU6ICdmb3Jlc3QnLFxuICAgIHVubG9ja2VkU2tpbnM6IFsncmV0aWN1bGF0ZWRfcHl0aG9uJywgJ2Nvcm5fc25ha2UnLCAnYmFsbF9weXRob24nXSxcbiAgICBza2luVXNhZ2U6IHt9LFxuICAgIGFjaGlldmVtZW50czogW10sXG4gICAgZGFpbHlTdHJlYWs6IDAsXG4gICAgbGFzdERhaWx5Q2xhaW1EYXRlOiAnJyxcbiAgICBsYXN0U3BpbkRhdGU6ICcnLFxuICAgIHNwaW5zVXNlZFRvZGF5OiAwLFxuICAgIG1pc3Npb25zOiBNSVNTSU9OUy5tYXAoKG0pID0+ICh7IGlkOiBtLmlkLCBwcm9ncmVzczogMCwgY2xhaW1lZDogZmFsc2UgfSkpLFxuICAgIGVtb2ppczogWydzbmFrZScsICdjcm93bicsICd0YXJnZXQnLCAnbGVhZiddLFxuICAgIHNldHRpbmdzOiB7XG4gICAgICBtdXRlZDogZmFsc2UsXG4gICAgICBxdWFsaXR5OiAnYXV0bycsXG4gICAgICBiYXR0ZXJ5U2F2ZXI6IGZhbHNlLFxuICAgICAgdG91Y2hDb250cm9sczogJ2F1dG8nLFxuICAgICAgaGFuZGVkbmVzczogJ3JpZ2h0JyxcbiAgICAgIGhhcHRpY3M6IHRydWUsXG4gICAgICBjb2xvcmJsaW5kOiBmYWxzZSxcbiAgICAgIGRheU5pZ2h0Q3ljbGU6IGZhbHNlLCAvLyBCcmlnaHQgZGF5bGlnaHQgYnkgZGVmYXVsdDsgdG9nZ2xlYWJsZSBpbiBzZXR0aW5ncyFcbiAgICAgIHdlYXRoZXI6ICdub25lJyxcbiAgICB9LFxuICB9O1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZ2V0U2tpbkJ5SWQoaWQ6IHN0cmluZyk6IFNraW5EZWYge1xuICByZXR1cm4gU0tJTlMuZmluZCgocykgPT4gcy5pZCA9PT0gaWQpID8/IFNLSU5TWzBdO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gZ2V0QmlvbWVCeUlkKGlkOiBzdHJpbmcpOiBCaW9tZURlZiB7XG4gIHJldHVybiBCSU9NRVMuZmluZCgoYikgPT4gYi5pZCA9PT0gaWQpID8/IEJJT01FU1swXTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGdldFdlZWtseVJlc2V0TGFiZWwoKTogc3RyaW5nIHtcbiAgY29uc3Qgbm93ID0gbmV3IERhdGUoKTtcbiAgY29uc3QgZGF5ID0gbm93LmdldFVUQ0RheSgpO1xuICBjb25zdCBkYXlzTGVmdCA9ICg3IC0gZGF5KSAlIDcgfHwgNztcbiAgY29uc3QgaHJzTGVmdCA9IDIzIC0gbm93LmdldFVUQ0hvdXJzKCk7XG4gIHJldHVybiBgUmVzZXRzIGluICR7ZGF5c0xlZnR9ZCAke2hyc0xlZnR9aGA7XG59XG4iLCAiaW1wb3J0IHsgQVJFTkFfUkFESVVTLCBXT1JNX01JTl9NQVNTIH0gZnJvbSAnLi9jb25maWcnO1xuaW1wb3J0IHR5cGUgeyBTZWdtZW50UmVmLCBTcGF0aWFsR3JpZCB9IGZyb20gJy4vc3BhdGlhbCc7XG5pbXBvcnQgdHlwZSB7IEVhZ2xlRXZlbnQsIEZvb2RQZWxsZXQsIEhpZGluZ1Nwb3QsIFBvd2VyVXBPcmIgfSBmcm9tICcuL3R5cGVzJztcbmltcG9ydCB0eXBlIHsgV29ybSB9IGZyb20gJy4vd29ybSc7XG5cbmNvbnN0IHNlZ1F1ZXJ5QnVmOiBTZWdtZW50UmVmW10gPSBbXTtcbmNvbnN0IGZvb2RRdWVyeUJ1ZjogRm9vZFBlbGxldFtdID0gW107XG5cbmV4cG9ydCBmdW5jdGlvbiB1cGRhdGVCb3RBSShcbiAgYm90OiBXb3JtLFxuICBkdDogbnVtYmVyLFxuICB3b3JtczogV29ybVtdLFxuICBmb29kR3JpZDogU3BhdGlhbEdyaWQ8Rm9vZFBlbGxldD4sXG4gIHNlZ0dyaWQ6IFNwYXRpYWxHcmlkPFNlZ21lbnRSZWY+LFxuICBwb3dlclVwczogUG93ZXJVcE9yYltdLFxuICBzYWZlWm9uZVJhZGl1czogbnVtYmVyLFxuICBoaWRpbmdTcG90czogSGlkaW5nU3BvdFtdLFxuICBlYWdsZTogRWFnbGVFdmVudCxcbiAgb25TcGl0VmVub20/OiAoYm90OiBXb3JtKSA9PiB2b2lkXG4pOiB2b2lkIHtcbiAgaWYgKCFib3QuYWxpdmUpIHJldHVybjtcbiAgYm90LmFpVGltZXIgLT0gZHQ7XG4gIGJvdC53YW50c0Jvb3N0ID0gZmFsc2U7XG5cbiAgLy8gMS4gU2FmZS16b25lIC8gYm9yZGVyIGF2b2lkYW5jZSAoaGlnaGVzdCBwcmlvcml0eSlcbiAgY29uc3QgZGlzdEZyb21DZW50ZXIgPSBNYXRoLmh5cG90KGJvdC54LCBib3QueSk7XG4gIGNvbnN0IGVmZmVjdGl2ZUJvcmRlciA9IE1hdGgubWluKEFSRU5BX1JBRElVUywgc2FmZVpvbmVSYWRpdXMpO1xuICBjb25zdCBzYWZlTWFyZ2luID0gZWZmZWN0aXZlQm9yZGVyIC0gMjYwO1xuICBpZiAoZGlzdEZyb21DZW50ZXIgPiBzYWZlTWFyZ2luKSB7XG4gICAgY29uc3QgdG9DZW50ZXIgPSBNYXRoLmF0YW4yKC1ib3QueSwgLWJvdC54KTtcbiAgICBib3QudGFyZ2V0QW5nbGUgPSB0b0NlbnRlcjtcbiAgICBib3Qud2FudHNCb29zdCA9IGRpc3RGcm9tQ2VudGVyID4gZWZmZWN0aXZlQm9yZGVyIC0gMTMwICYmIGJvdC5tYXNzID4gV09STV9NSU5fTUFTUyArIDEwO1xuICAgIHJldHVybjtcbiAgfVxuXG4gIC8vIDIuIElmIEVhZ2xlIHByZWRhdG9yIGlzIHRhcmdldGluZyB0aGlzIGJvdCwgc3ByaW50IHRvIG5lYXJlc3QgaGlkaW5nIHNwb3QhXG4gIGlmIChlYWdsZS5hY3RpdmUgJiYgZWFnbGUudGFyZ2V0V29ybUlkID09PSBib3QuaWQgJiYgIWJvdC5pc0hpZGRlbikge1xuICAgIGxldCBiZXN0U3BvdDogSGlkaW5nU3BvdCB8IG51bGwgPSBudWxsO1xuICAgIGxldCBiZXN0RDIgPSBJbmZpbml0eTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGhpZGluZ1Nwb3RzLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBoID0gaGlkaW5nU3BvdHNbaV07XG4gICAgICBjb25zdCBkMiA9IChoLnggLSBib3QueCkgKiogMiArIChoLnkgLSBib3QueSkgKiogMjtcbiAgICAgIGlmIChkMiA8IGJlc3REMikge1xuICAgICAgICBiZXN0RDIgPSBkMjtcbiAgICAgICAgYmVzdFNwb3QgPSBoO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoYmVzdFNwb3QpIHtcbiAgICAgIGJvdC50YXJnZXRBbmdsZSA9IE1hdGguYXRhbjIoYmVzdFNwb3QueSAtIGJvdC55LCBiZXN0U3BvdC54IC0gYm90LngpO1xuICAgICAgYm90LndhbnRzQm9vc3QgPSBib3QubWFzcyA+IFdPUk1fTUlOX01BU1MgKyAxMDtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gIH1cblxuICAvLyAzLiBJbW1lZGlhdGUgb2JzdGFjbGUgYXZvaWRhbmNlIChlbmVteSBib2RpZXMgYWhlYWQpXG4gIGNvbnN0IGxvb2tBaGVhZCA9IGJvdC5yYWRpdXMgKiA1LjIgKyAoYm90LmlzQm9vc3RpbmcgPyA3MCA6IDMwKTtcbiAgY29uc3QgcHJvYmVYID0gYm90LnggKyBNYXRoLmNvcyhib3QuYW5nbGUpICogbG9va0FoZWFkICogMC42NTtcbiAgY29uc3QgcHJvYmVZID0gYm90LnkgKyBNYXRoLnNpbihib3QuYW5nbGUpICogbG9va0FoZWFkICogMC42NTtcbiAgc2VnR3JpZC5xdWVyeShwcm9iZVgsIHByb2JlWSwgbG9va0FoZWFkLCBzZWdRdWVyeUJ1Zik7XG5cbiAgbGV0IGF2b2lkWCA9IDA7XG4gIGxldCBhdm9pZFkgPSAwO1xuICBsZXQgZGFuZ2VyQ291bnQgPSAwO1xuXG4gIGlmICghYm90Lmhhc1Bvd2VyVXAoJ2dob3N0JykpIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHNlZ1F1ZXJ5QnVmLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBzID0gc2VnUXVlcnlCdWZbaV07XG4gICAgICBpZiAocy53b3JtSWQgPT09IGJvdC5pZCkgY29udGludWU7XG4gICAgICBpZiAoYm90LnRlYW0gIT09IDAgJiYgcy50ZWFtID09PSBib3QudGVhbSkgY29udGludWU7IC8vIFRlYW1tYXRlcyBhcmUgc2FmZVxuICAgICAgY29uc3QgZHggPSBib3QueCAtIHMueDtcbiAgICAgIGNvbnN0IGR5ID0gYm90LnkgLSBzLnk7XG4gICAgICBjb25zdCBkMiA9IGR4ICogZHggKyBkeSAqIGR5O1xuICAgICAgY29uc3QgbWluU2FmZSA9IChib3QucmFkaXVzICsgcy5yYWRpdXMgKyA3NikgKiogMjtcbiAgICAgIGlmIChkMiA8IG1pblNhZmUgJiYgZDIgPiAwLjAxKSB7XG4gICAgICAgIGNvbnN0IGQgPSBNYXRoLnNxcnQoZDIpO1xuICAgICAgICBjb25zdCB3ZWlnaHQgPSAxIC0gZCAvIE1hdGguc3FydChtaW5TYWZlKTtcbiAgICAgICAgYXZvaWRYICs9IChkeCAvIGQpICogd2VpZ2h0O1xuICAgICAgICBhdm9pZFkgKz0gKGR5IC8gZCkgKiB3ZWlnaHQ7XG4gICAgICAgIGRhbmdlckNvdW50Kys7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgaWYgKGRhbmdlckNvdW50ID4gMCkge1xuICAgIGJvdC50YXJnZXRBbmdsZSA9IE1hdGguYXRhbjIoYXZvaWRZLCBhdm9pZFgpO1xuICAgIGlmIChkYW5nZXJDb3VudCA+PSAzICYmIGJvdC5tYXNzID4gV09STV9NSU5fTUFTUyArIDEyKSB7XG4gICAgICBib3Qud2FudHNCb29zdCA9IHRydWU7XG4gICAgfVxuICAgIHJldHVybjtcbiAgfVxuXG4gIC8vIDQuIFBlcnNvbmFsaXR5LWRyaXZlbiBkZWNpc2lvbnNcbiAgaWYgKGJvdC5haVRpbWVyIDw9IDApIHtcbiAgICBib3QuYWlUaW1lciA9IDAuMjIgKyBNYXRoLnJhbmRvbSgpICogMC4yNTtcblxuICAgIC8vIE9wcG9ydHVuaXN0aWMgbmVhcmJ5IHBvd2VyLXVwIGdyYWJcbiAgICBsZXQgYmVzdFBvd2VyOiBQb3dlclVwT3JiIHwgbnVsbCA9IG51bGw7XG4gICAgbGV0IGJlc3RQb3dlckQyID0gMzQwICogMzQwO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcG93ZXJVcHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSBwb3dlclVwc1tpXTtcbiAgICAgIGNvbnN0IGQyID0gKHAueCAtIGJvdC54KSAqKiAyICsgKHAueSAtIGJvdC55KSAqKiAyO1xuICAgICAgaWYgKGQyIDwgYmVzdFBvd2VyRDIpIHtcbiAgICAgICAgYmVzdFBvd2VyRDIgPSBkMjtcbiAgICAgICAgYmVzdFBvd2VyID0gcDtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGJlc3RQb3dlcikge1xuICAgICAgYm90LmFpVGFyZ2V0QW5nbGUgPSBNYXRoLmF0YW4yKGJlc3RQb3dlci55IC0gYm90LnksIGJlc3RQb3dlci54IC0gYm90LngpO1xuICAgICAgYm90LnRhcmdldEFuZ2xlID0gYm90LmFpVGFyZ2V0QW5nbGU7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gRmluZCBuZWFyZXN0IHZpc2libGUgZW5lbXkgc25ha2UgKGlnbm9yZSBoaWRkZW4gb3IgY2Ftb3VmbGFnZWQgdGFyZ2V0cyEpXG4gICAgbGV0IG5lYXJlc3RFbmVteTogV29ybSB8IG51bGwgPSBudWxsO1xuICAgIGxldCBuZWFyZXN0RDIgPSAoYm90LmlzQm9zcyA/IDY4MCA6IDQ2MCkgKiogMjtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHdvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBvdGhlciA9IHdvcm1zW2ldO1xuICAgICAgaWYgKCFvdGhlci5hbGl2ZSB8fCBvdGhlci5pZCA9PT0gYm90LmlkKSBjb250aW51ZTtcbiAgICAgIGlmIChib3QudGVhbSAhPT0gMCAmJiBvdGhlci50ZWFtID09PSBib3QudGVhbSkgY29udGludWU7XG4gICAgICBpZiAob3RoZXIuaXNIaWRkZW4gfHwgb3RoZXIuaGFzUG93ZXJVcCgnY2Ftb3VmbGFnZScpKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGQyID0gKG90aGVyLnggLSBib3QueCkgKiogMiArIChvdGhlci55IC0gYm90LnkpICoqIDI7XG4gICAgICBpZiAoZDIgPCBuZWFyZXN0RDIpIHtcbiAgICAgICAgbmVhcmVzdEQyID0gZDI7XG4gICAgICAgIG5lYXJlc3RFbmVteSA9IG90aGVyO1xuICAgICAgfVxuICAgIH1cblxuICAgIGlmICgoYm90LnBlcnNvbmFsaXR5ID09PSAnaHVudGVyJyB8fCBib3QucGVyc29uYWxpdHkgPT09ICdib3NzJykgJiYgbmVhcmVzdEVuZW15ICYmIGJvdC5tYXNzID4gV09STV9NSU5fTUFTUyArIDgpIHtcbiAgICAgIGNvbnN0IGxlYWRYID0gbmVhcmVzdEVuZW15LnggKyBNYXRoLmNvcyhuZWFyZXN0RW5lbXkuYW5nbGUpICogMTE1O1xuICAgICAgY29uc3QgbGVhZFkgPSBuZWFyZXN0RW5lbXkueSArIE1hdGguc2luKG5lYXJlc3RFbmVteS5hbmdsZSkgKiAxMTU7XG4gICAgICBib3QuYWlUYXJnZXRBbmdsZSA9IE1hdGguYXRhbjIobGVhZFkgLSBib3QueSwgbGVhZFggLSBib3QueCk7XG4gICAgICBib3Qud2FudHNCb29zdCA9IG5lYXJlc3REMiA8IDI3MCAqIDI3MCAmJiBib3QubWFzcyA+IFdPUk1fTUlOX01BU1MgKyAxNDtcbiAgICAgIGJvdC50YXJnZXRBbmdsZSA9IGJvdC5haVRhcmdldEFuZ2xlO1xuXG4gICAgICAvLyBPY2Nhc2lvbmFsIFZlbm9tIFNwaXQgd2hlbiBsaW5lZCB1cFxuICAgICAgaWYgKG9uU3BpdFZlbm9tICYmIGJvdC5jYW5TcGl0VmVub20oKSAmJiBuZWFyZXN0RDIgPCAzMjAgKiAzMjAgJiYgTWF0aC5yYW5kb20oKSA8IDAuMjUpIHtcbiAgICAgICAgbGV0IGFuZ0RpZmYgPSBib3QuYWlUYXJnZXRBbmdsZSAtIGJvdC5hbmdsZTtcbiAgICAgICAgd2hpbGUgKGFuZ0RpZmYgPiBNYXRoLlBJKSBhbmdEaWZmIC09IE1hdGguUEkgKiAyO1xuICAgICAgICB3aGlsZSAoYW5nRGlmZiA8IC1NYXRoLlBJKSBhbmdEaWZmICs9IE1hdGguUEkgKiAyO1xuICAgICAgICBpZiAoTWF0aC5hYnMoYW5nRGlmZikgPCAwLjM1KSB7XG4gICAgICAgICAgb25TcGl0VmVub20oYm90KTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGlmIChib3QucGVyc29uYWxpdHkgPT09ICd0cmlja3N0ZXInICYmIG5lYXJlc3RFbmVteSkge1xuICAgICAgYm90LmFpQ2lyY2xlVGltZXIgKz0gZHQgKiA0O1xuICAgICAgY29uc3QgdG9FbmVteSA9IE1hdGguYXRhbjIobmVhcmVzdEVuZW15LnkgLSBib3QueSwgbmVhcmVzdEVuZW15LnggLSBib3QueCk7XG4gICAgICBjb25zdCBkaXN0ID0gTWF0aC5zcXJ0KG5lYXJlc3REMik7XG4gICAgICBpZiAoZGlzdCA8IDI1MCAmJiBib3QubWFzcyA+IDQyKSB7XG4gICAgICAgIGJvdC5haVRhcmdldEFuZ2xlID0gdG9FbmVteSArIGJvdC5haVdhbmRlckRpciAqIDEuMTU7XG4gICAgICAgIGJvdC53YW50c0Jvb3N0ID0gZGlzdCA8IDE3MCAmJiBib3QubWFzcyA+IDQ4O1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgYm90LmFpVGFyZ2V0QW5nbGUgPSB0b0VuZW15ICsgTWF0aC5zaW4oYm90LmFpQ2lyY2xlVGltZXIpICogMC43O1xuICAgICAgfVxuICAgICAgYm90LnRhcmdldEFuZ2xlID0gYm90LmFpVGFyZ2V0QW5nbGU7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gQ29sbGVjdG9yIC8gZmFsbGJhY2s6IHNlZWsgYmVzdCBwcmV5XG4gICAgZm9vZEdyaWQucXVlcnkoYm90LngsIGJvdC55LCAzNTAsIGZvb2RRdWVyeUJ1Zik7XG4gICAgbGV0IGJlc3RGb29kOiBGb29kUGVsbGV0IHwgbnVsbCA9IG51bGw7XG4gICAgbGV0IGJlc3RTY29yZSA9IC0xO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZm9vZFF1ZXJ5QnVmLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBmID0gZm9vZFF1ZXJ5QnVmW2ldO1xuICAgICAgaWYgKCFmLmFjdGl2ZSkgY29udGludWU7XG4gICAgICBjb25zdCBkMiA9IChmLnggLSBib3QueCkgKiogMiArIChmLnkgLSBib3QueSkgKiogMiArIDQwMDtcbiAgICAgIGNvbnN0IHNjb3JlID0gKGYudmFsdWUgKiAoZi5pc1NwZWNpYWwgPyA0LjUgOiBmLmlzRHJvcCA/IDIuNSA6IDEpKSAvIGQyO1xuICAgICAgaWYgKHNjb3JlID4gYmVzdFNjb3JlKSB7XG4gICAgICAgIGJlc3RTY29yZSA9IHNjb3JlO1xuICAgICAgICBiZXN0Rm9vZCA9IGY7XG4gICAgICB9XG4gICAgfVxuXG4gICAgaWYgKGJlc3RGb29kKSB7XG4gICAgICBib3QuYWlUYXJnZXRBbmdsZSA9IE1hdGguYXRhbjIoYmVzdEZvb2QueSAtIGJvdC55LCBiZXN0Rm9vZC54IC0gYm90LngpO1xuICAgICAgaWYgKChiZXN0Rm9vZC5pc1NwZWNpYWwgfHwgYmVzdEZvb2QuaXNEcm9wKSAmJiBib3QubWFzcyA+IFdPUk1fTUlOX01BU1MgKyAxMikge1xuICAgICAgICBib3Qud2FudHNCb29zdCA9IHRydWU7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIGJvdC5haVRhcmdldEFuZ2xlID0gYm90LmFuZ2xlICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC45O1xuICAgIH1cbiAgfVxuXG4gIGJvdC50YXJnZXRBbmdsZSA9IGJvdC5haVRhcmdldEFuZ2xlO1xufVxuIiwgImltcG9ydCB7IGdldEJpb21lQnlJZCwgZ2V0U2tpbkJ5SWQgfSBmcm9tICcuL2NvbmZpZyc7XG5pbXBvcnQgdHlwZSB7IEJpb21lSWQsIFNraW5EZWYsIFNwZWNpZXNQYXR0ZXJuSWQgfSBmcm9tICcuL3R5cGVzJztcblxuZnVuY3Rpb24gc2VlZGVkUmFuZChzZWVkOiBudW1iZXIpOiAoKSA9PiBudW1iZXIge1xuICBsZXQgcyA9IHNlZWQgfCAwO1xuICByZXR1cm4gKCkgPT4ge1xuICAgIHMgPSAocyAqIDE2NjQ1MjUgKyAxMDEzOTA0MjIzKSB8IDA7XG4gICAgcmV0dXJuICgocyA+Pj4gMCkgLyA0Mjk0OTY3Mjk2KTtcbiAgfTtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBDYWNoZWRTa2luVGV4dHVyZSB7XG4gIGRvcnNhbDogSFRNTENhbnZhc0VsZW1lbnQ7IC8vIDI1NiB4IDEyOCByZXBlYXRpbmcgc2NhbGUgJiBzcGVjaWVzIHBhdHRlcm4gYWxvbmcgWCAobGVuZ3RoKSBhbmQgWSAoY3Jvc3Mtc2VjdGlvbilcbiAgcHJldmlld1VybDogc3RyaW5nO1xufVxuXG5leHBvcnQgY2xhc3MgUHJvY2VkdXJhbFRleHR1cmVDYWNoZSB7XG4gIHByaXZhdGUgc2tpbkNhY2hlID0gbmV3IE1hcDxzdHJpbmcsIENhY2hlZFNraW5UZXh0dXJlPigpO1xuICBwcml2YXRlIGJpb21lVGlsZUNhY2hlID0gbmV3IE1hcDxCaW9tZUlkLCBIVE1MQ2FudmFzRWxlbWVudD4oKTtcblxuICBnZXRTa2luVGV4dHVyZShza2luSWQ6IFNwZWNpZXNQYXR0ZXJuSWQpOiBDYWNoZWRTa2luVGV4dHVyZSB7XG4gICAgY29uc3QgZXhpc3RpbmcgPSB0aGlzLnNraW5DYWNoZS5nZXQoc2tpbklkKTtcbiAgICBpZiAoZXhpc3RpbmcpIHJldHVybiBleGlzdGluZztcblxuICAgIGNvbnN0IHNraW4gPSBnZXRTa2luQnlJZChza2luSWQpO1xuICAgIGNvbnN0IGRvcnNhbCA9IHRoaXMuYnVpbGRTa2luQ2FudmFzKHNraW4pO1xuICAgIGNvbnN0IHByZXZpZXdVcmwgPSB0aGlzLmJ1aWxkUHJldmlld1VybChza2luLCBkb3JzYWwpO1xuICAgIGNvbnN0IGVudHJ5OiBDYWNoZWRTa2luVGV4dHVyZSA9IHsgZG9yc2FsLCBwcmV2aWV3VXJsIH07XG4gICAgdGhpcy5za2luQ2FjaGUuc2V0KHNraW5JZCwgZW50cnkpO1xuICAgIHJldHVybiBlbnRyeTtcbiAgfVxuXG4gIGdldEJpb21lVGlsZShiaW9tZUlkOiBCaW9tZUlkKTogSFRNTENhbnZhc0VsZW1lbnQge1xuICAgIGNvbnN0IGV4aXN0aW5nID0gdGhpcy5iaW9tZVRpbGVDYWNoZS5nZXQoYmlvbWVJZCk7XG4gICAgaWYgKGV4aXN0aW5nKSByZXR1cm4gZXhpc3Rpbmc7XG5cbiAgICBjb25zdCBjYW52YXMgPSB0aGlzLmJ1aWxkQmlvbWVUaWxlKGJpb21lSWQpO1xuICAgIHRoaXMuYmlvbWVUaWxlQ2FjaGUuc2V0KGJpb21lSWQsIGNhbnZhcyk7XG4gICAgcmV0dXJuIGNhbnZhcztcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRTa2luQ2FudmFzKHNraW46IFNraW5EZWYpOiBIVE1MQ2FudmFzRWxlbWVudCB7XG4gICAgY29uc3QgVyA9IDI1NjtcbiAgICBjb25zdCBIID0gMTI4O1xuICAgIGNvbnN0IGMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgICBjLndpZHRoID0gVztcbiAgICBjLmhlaWdodCA9IEg7XG4gICAgY29uc3QgY3R4ID0gYy5nZXRDb250ZXh0KCcyZCcpITtcbiAgICBjb25zdCByYW5kID0gc2VlZGVkUmFuZChza2luLmlkLnNwbGl0KCcnKS5yZWR1Y2UoKGEsIGNoKSA9PiBhICogMzEgKyBjaC5jaGFyQ29kZUF0KDApLCA3KSk7XG5cbiAgICAvLyAxLiBCYXNlIGRvcnNhbC10by1mbGFuayBncmFkaWVudCAoc2xpZ2h0bHkgbGlnaHRlciBuZWFyIGJlbGx5IGVkZ2VzLCByaWNoIGRvcnNhbCBjZW50ZXIpXG4gICAgY29uc3QgYmFzZUdyYWQgPSBjdHguY3JlYXRlTGluZWFyR3JhZGllbnQoMCwgMCwgMCwgSCk7XG4gICAgYmFzZUdyYWQuYWRkQ29sb3JTdG9wKDAsIHNraW4uYmVsbHlDb2xvcik7XG4gICAgYmFzZUdyYWQuYWRkQ29sb3JTdG9wKDAuMTQsIHNraW4uYmFzZUNvbG9yKTtcbiAgICBiYXNlR3JhZC5hZGRDb2xvclN0b3AoMC41LCBza2luLmJhc2VDb2xvcik7XG4gICAgYmFzZUdyYWQuYWRkQ29sb3JTdG9wKDAuODYsIHNraW4uYmFzZUNvbG9yKTtcbiAgICBiYXNlR3JhZC5hZGRDb2xvclN0b3AoMSwgc2tpbi5iZWxseUNvbG9yKTtcbiAgICBjdHguZmlsbFN0eWxlID0gYmFzZUdyYWQ7XG4gICAgY3R4LmZpbGxSZWN0KDAsIDAsIFcsIEgpO1xuXG4gICAgLy8gMi4gU3BlY2llcy1hY2N1cmF0ZSBwcm9jZWR1cmFsIHBhdHRlcm5cbiAgICB0aGlzLmRyYXdTcGVjaWVzUGF0dGVybihjdHgsIHNraW4sIFcsIEgsIHJhbmQpO1xuXG4gICAgLy8gMy4gT3ZlcmxhcHBpbmcgcHJvY2VkdXJhbCByZXB0aWxlIHNjYWxlcyB3aXRoIHBlci1zY2FsZSBsaWdodCB2YXJpYXRpb25cbiAgICB0aGlzLm92ZXJsYXlSZXB0aWxlU2NhbGVzKGN0eCwgVywgSCwgc2tpbiwgcmFuZCk7XG5cbiAgICAvLyA0LiBWZW50cmFsIGJlbGx5IHNjYWxlIHBsYXRlcyBhbG9uZyB0aGUgdmVyeSB0b3AvYm90dG9tIGVkZ2VzXG4gICAgdGhpcy5kcmF3QmVsbHlQbGF0ZXMoY3R4LCBXLCBILCBza2luKTtcblxuICAgIHJldHVybiBjO1xuICB9XG5cbiAgcHJpdmF0ZSBkcmF3U3BlY2llc1BhdHRlcm4oXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgc2tpbjogU2tpbkRlZixcbiAgICBXOiBudW1iZXIsXG4gICAgSDogbnVtYmVyLFxuICAgIHJhbmQ6ICgpID0+IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjb25zdCBtaWRZID0gSCAqIDAuNTtcbiAgICBjdHguc2F2ZSgpO1xuXG4gICAgc3dpdGNoIChza2luLmlkKSB7XG4gICAgICBjYXNlICdyZXRpY3VsYXRlZF9weXRob24nOiB7XG4gICAgICAgIC8vIERpYW1vbmQgLyBpcnJlZ3VsYXIgZ2VvbWV0cmljIG5ldCBpbiB0YW4sIGJyb3duLCBibGFja1xuICAgICAgICBmb3IgKGxldCB4ID0gMDsgeCA8IFc7IHggKz0gNDIuNjY2KSB7XG4gICAgICAgICAgLy8gRGFyayBicm93biBpcnJlZ3VsYXIgZG9yc2FsIGRpYW1vbmRcbiAgICAgICAgICBjdHguZmlsbFN0eWxlID0gc2tpbi5zZWNvbmRhcnlDb2xvcjtcbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4Lm1vdmVUbyh4ICsgMjEsIG1pZFkgLSAzNCk7XG4gICAgICAgICAgY3R4LmxpbmVUbyh4ICsgNDIsIG1pZFkpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDIxLCBtaWRZICsgMzQpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCwgbWlkWSk7XG4gICAgICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgICAgICAvLyBCbGFjayBuZXQgb3V0bGluZVxuICAgICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IHNraW4uYWNjZW50Q29sb3I7XG4gICAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDQuNTtcbiAgICAgICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgICAgICAvLyBJbm5lciB3YXJtIHRhbiBkaWFtb25kIGV5ZVxuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSBza2luLmJhc2VDb2xvcjtcbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4Lm1vdmVUbyh4ICsgMjEsIG1pZFkgLSAxNCk7XG4gICAgICAgICAgY3R4LmxpbmVUbyh4ICsgMzEsIG1pZFkpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDIxLCBtaWRZICsgMTQpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDExLCBtaWRZKTtcbiAgICAgICAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcblxuICAgICAgICAgIC8vIFNpZGUgZmxhbmsgcGFsZSBvdmFsc1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSAnI2U1Y2ZhMCc7XG4gICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgIGN0eC5lbGxpcHNlKHggKyA0MiwgbWlkWSAtIDMyLCA4LCAxMiwgMC4yLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmVsbGlwc2UoeCArIDQyLCBtaWRZICsgMzIsIDgsIDEyLCAtMC4yLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgfVxuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnd2VzdGVybl9kaWFtb25kYmFjayc6IHtcbiAgICAgICAgLy8gQ2xhc3NpYyBkdXN0eSBkaWFtb25kIGJsb3RjaGVzIG91dGxpbmVkIGluIHBhbGUgY3JlYW1cbiAgICAgICAgZm9yIChsZXQgeCA9IDA7IHggPCBXOyB4ICs9IDY0KSB7XG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHNraW4uc2Vjb25kYXJ5Q29sb3I7XG4gICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgIGN0eC5tb3ZlVG8oeCArIDMyLCBtaWRZIC0gMzgpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDYyLCBtaWRZKTtcbiAgICAgICAgICBjdHgubGluZVRvKHggKyAzMiwgbWlkWSArIDM4KTtcbiAgICAgICAgICBjdHgubGluZVRvKHggKyAyLCBtaWRZKTtcbiAgICAgICAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcblxuICAgICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IHNraW4uYWNjZW50Q29sb3I7XG4gICAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDMuNTtcbiAgICAgICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgICAgICAvLyBEdXN0eSBzcGVja2xlcyBpbnNpZGVcbiAgICAgICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMzAsIDIyLCAxNCwgMC4zNSknO1xuICAgICAgICAgIGZvciAobGV0IHMgPSAwOyBzIDwgMTA7IHMrKykge1xuICAgICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgICAgY3R4LmFyYyh4ICsgMTggKyByYW5kKCkgKiAyOCwgbWlkWSAtIDE4ICsgcmFuZCgpICogMzYsIDIuMiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGNhc2UgJ2tpbmdfY29icmEnOiB7XG4gICAgICAgIC8vIE9saXZlL2RhcmsgYmFuZGVkIGJvZHkgd2l0aCBwYWxlIGNoZXZyb24gc3RyaXBlc1xuICAgICAgICBmb3IgKGxldCB4ID0gMDsgeCA8IFc7IHggKz0gMzIpIHtcbiAgICAgICAgICBjdHguZmlsbFN0eWxlID0gc2tpbi5zZWNvbmRhcnlDb2xvcjtcbiAgICAgICAgICBjdHguZmlsbFJlY3QoeCwgMTAsIDE4LCBIIC0gMjApO1xuXG4gICAgICAgICAgLy8gUGFsZSBjaGV2cm9uIFYgcG9pbnRpbmcgZm9yd2FyZFxuICAgICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IHNraW4uYWNjZW50Q29sb3I7XG4gICAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDQuNTtcbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4Lm1vdmVUbyh4ICsgMTIsIDE0KTtcbiAgICAgICAgICBjdHgubGluZVRvKHggKyAyNiwgbWlkWSk7XG4gICAgICAgICAgY3R4LmxpbmVUbyh4ICsgMTIsIEggLSAxNCk7XG4gICAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdncmVlbl90cmVlX3B5dGhvbic6IHtcbiAgICAgICAgLy8gQnJpZ2h0IGdyZWVuIHdpdGggY3Jpc3Agd2hpdGUvYmx1ZSBkb3JzYWwgZGFzaGVzXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSgyMCwgOTAsIDMwLCAwLjI4KSc7XG4gICAgICAgIGZvciAobGV0IHggPSAwOyB4IDwgVzsgeCArPSAxNikge1xuICAgICAgICAgIGN0eC5maWxsUmVjdCh4LCAwLCA4LCBIKTtcbiAgICAgICAgfVxuICAgICAgICBmb3IgKGxldCB4ID0gODsgeCA8IFc7IHggKz0gMjgpIHtcbiAgICAgICAgICBjdHguZmlsbFN0eWxlID0gc2tpbi5zZWNvbmRhcnlDb2xvcjtcbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4LmVsbGlwc2UoeCArIDYsIG1pZFkgKyAocmFuZCgpIC0gMC41KSAqIDE0LCA3LCAzLjIsIChyYW5kKCkgLSAwLjUpICogMC40LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgICAvLyBTdWJ0bGUgc2t5LWJsdWUgaGFsb1xuICAgICAgICAgIGN0eC5zdHJva2VTdHlsZSA9ICdyZ2JhKDEwMCwgMTk1LCAyNTUsIDAuNTUpJztcbiAgICAgICAgICBjdHgubGluZVdpZHRoID0gMS42O1xuICAgICAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgICAgfVxuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnY29yYWxfc25ha2UnOiB7XG4gICAgICAgIC8vIFJlZCwgeWVsbG93LCBibGFjayByaW5ncyAocmVkIHRvdWNoZXMgeWVsbG93ISlcbiAgICAgICAgY29uc3Qgc2VnVyA9IFcgLyA0OyAvLyA2NHB4IHBlciBjeWNsZVxuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IDQ7IGkrKykge1xuICAgICAgICAgIGNvbnN0IHggPSBpICogc2VnVztcbiAgICAgICAgICBjdHguZmlsbFN0eWxlID0gJyNjOTI2MWUnOyAvLyByZWRcbiAgICAgICAgICBjdHguZmlsbFJlY3QoeCwgMCwgMjYsIEgpO1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSAnI2YyY2YyYyc7IC8vIHllbGxvd1xuICAgICAgICAgIGN0eC5maWxsUmVjdCh4ICsgMjYsIDAsIDcsIEgpO1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzE0MTQxOCc7IC8vIGJsYWNrXG4gICAgICAgICAgY3R4LmZpbGxSZWN0KHggKyAzMywgMCwgMjQsIEgpO1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSAnI2YyY2YyYyc7IC8vIHllbGxvd1xuICAgICAgICAgIGN0eC5maWxsUmVjdCh4ICsgNTcsIDAsIDcsIEgpO1xuICAgICAgICB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdtaWxrX3NuYWtlJzoge1xuICAgICAgICAvLyBSZWQsIGJsYWNrLCBjcmVhbSBiYW5kcyAocmVkIHRvdWNoZXMgYmxhY2shKVxuICAgICAgICBjb25zdCBzZWdXID0gVyAvIDQ7XG4gICAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgNDsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgeCA9IGkgKiBzZWdXO1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSAnI2M0MmIxYyc7IC8vIHJlZFxuICAgICAgICAgIGN0eC5maWxsUmVjdCh4LCAwLCAyNiwgSCk7XG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjMTcxNzFjJzsgLy8gYmxhY2tcbiAgICAgICAgICBjdHguZmlsbFJlY3QoeCArIDI2LCAwLCAxMSwgSCk7XG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjZjJlOGQyJzsgLy8gY3JlYW1cbiAgICAgICAgICBjdHguZmlsbFJlY3QoeCArIDM3LCAwLCAxNiwgSCk7XG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjMTcxNzFjJzsgLy8gYmxhY2tcbiAgICAgICAgICBjdHguZmlsbFJlY3QoeCArIDUzLCAwLCAxMSwgSCk7XG4gICAgICAgIH1cbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGNhc2UgJ2Nvcm5fc25ha2UnOiB7XG4gICAgICAgIC8vIE9yYW5nZSBiYXNlIHdpdGggcmVkIHNhZGRsZSBibG90Y2hlcyBvdXRsaW5lZCBpbiBibGFja1xuICAgICAgICBmb3IgKGxldCB4ID0gMDsgeCA8IFc7IHggKz0gNTEuMikge1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSBza2luLnNlY29uZGFyeUNvbG9yO1xuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHgucm91bmRSZWN0KHggKyA4LCBtaWRZIC0gMzAsIDMyLCA2MCwgMTIpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gc2tpbi5hY2NlbnRDb2xvcjtcbiAgICAgICAgICBjdHgubGluZVdpZHRoID0gMy42O1xuICAgICAgICAgIGN0eC5zdHJva2UoKTtcblxuICAgICAgICAgIC8vIFNpZGUgbGF0ZXJhbCBzcG90c1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSBza2luLnNlY29uZGFyeUNvbG9yO1xuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHguZWxsaXBzZSh4ICsgNDgsIDIyLCA4LCA2LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmVsbGlwc2UoeCArIDQ4LCBIIC0gMjIsIDgsIDYsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IHNraW4uYWNjZW50Q29sb3I7XG4gICAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDI7XG4gICAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdiYWxsX3B5dGhvbic6IHtcbiAgICAgICAgLy8gRGFyayBicm93biB3aXRoIGdvbGRlbiBhbGllbi1oZWFkIGxhdGVyYWwgYmxvdGNoZXNcbiAgICAgICAgZm9yIChsZXQgeCA9IDA7IHggPCBXOyB4ICs9IDY0KSB7XG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHNraW4uc2Vjb25kYXJ5Q29sb3I7XG4gICAgICAgICAgLy8gVG9wIGZsYW5rIGJsb3RjaFxuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHguZWxsaXBzZSh4ICsgMjgsIDI4LCAyMiwgMTcsIDAuMSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgICAgLy8gQm90dG9tIGZsYW5rIGJsb3RjaFxuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHguZWxsaXBzZSh4ICsgNDQsIEggLSAyOCwgMjIsIDE3LCAtMC4xLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgICAvLyBEYXJrIFwiYWxpZW4gZXllXCIgc3BvdHMgaW5zaWRlIGdvbGRlbiBibG90Y2hlc1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSBza2luLmFjY2VudENvbG9yO1xuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHguYXJjKHggKyAyMiwgMjgsIDQuNSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICAgIGN0eC5hcmMoeCArIDM1LCAyOSwgNC4yLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmFyYyh4ICsgMzgsIEggLSAyOCwgNC41LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmFyYyh4ICsgNTEsIEggLSAyNywgNC4yLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgfVxuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnYmxhY2tfbWFtYmEnOiB7XG4gICAgICAgIC8vIFNsZWVrIGdsb3NzeSBkYXJrIGdyZXkgd2l0aCBzdWJ0bGUgbWV0YWxsaWMgc3RyaWF0aW9uc1xuICAgICAgICBjb25zdCBzaGVlbiA9IGN0eC5jcmVhdGVMaW5lYXJHcmFkaWVudCgwLCAwLCAwLCBIKTtcbiAgICAgICAgc2hlZW4uYWRkQ29sb3JTdG9wKDAsICcjOTZhMDk0Jyk7XG4gICAgICAgIHNoZWVuLmFkZENvbG9yU3RvcCgwLjE4LCAnIzM2M2I0MCcpO1xuICAgICAgICBzaGVlbi5hZGRDb2xvclN0b3AoMC41LCAnIzI1MjkyZScpO1xuICAgICAgICBzaGVlbi5hZGRDb2xvclN0b3AoMC44MiwgJyMzNjNiNDAnKTtcbiAgICAgICAgc2hlZW4uYWRkQ29sb3JTdG9wKDEsICcjOTZhMDk0Jyk7XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSBzaGVlbjtcbiAgICAgICAgY3R4LmZpbGxSZWN0KDAsIDAsIFcsIEgpO1xuICAgICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjU1LDI1NSwyNTUsMC4wNSknO1xuICAgICAgICBmb3IgKGxldCB4ID0gMDsgeCA8IFc7IHggKz0gMjQpIHtcbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4LmVsbGlwc2UoeCArIDEyLCBtaWRZLCAxMCwgMjYsIDAuMzUsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdlbWVyYWxkX3RyZWVfYm9hJzoge1xuICAgICAgICAvLyBFbWVyYWxkIGdyZWVuIHdpdGggY3Jpc3Agd2hpdGUgemlnemFnIGRvcnNhbCBiYXJzXG4gICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IHNraW4uc2Vjb25kYXJ5Q29sb3I7XG4gICAgICAgIGN0eC5saW5lV2lkdGggPSA2O1xuICAgICAgICBjdHgubGluZUNhcCA9ICdyb3VuZCc7XG4gICAgICAgIGN0eC5saW5lSm9pbiA9ICdyb3VuZCc7XG4gICAgICAgIGZvciAobGV0IHggPSAxNDsgeCA8IFc7IHggKz0gMzYpIHtcbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4Lm1vdmVUbyh4IC0gNiwgbWlkWSAtIDI2KTtcbiAgICAgICAgICBjdHgubGluZVRvKHggKyA2LCBtaWRZIC0gNik7XG4gICAgICAgICAgY3R4LmxpbmVUbyh4IC0gNCwgbWlkWSArIDgpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDcsIG1pZFkgKyAyNik7XG4gICAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICB9XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuXG4gICAgICBjYXNlICdhbGJpbm9fYnVybWVzZSc6IHtcbiAgICAgICAgLy8gTHVtaW5vdXMgeWVsbG93IHdpdGggaXZvcnktd2hpdGUgb3V0bGluZWQgYmxvdGNoZXNcbiAgICAgICAgZm9yIChsZXQgeCA9IDA7IHggPCBXOyB4ICs9IDY0KSB7XG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHNraW4uc2Vjb25kYXJ5Q29sb3I7XG4gICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgIGN0eC5yb3VuZFJlY3QoeCArIDgsIG1pZFkgLSAzMiwgNDIsIDY0LCAxNik7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgICBjdHguc3Ryb2tlU3R5bGUgPSBza2luLmFjY2VudENvbG9yO1xuICAgICAgICAgIGN0eC5saW5lV2lkdGggPSAzLjU7XG4gICAgICAgICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHNraW4uYmFzZUNvbG9yO1xuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHguZWxsaXBzZSh4ICsgMjksIG1pZFksIDEyLCAxOCwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIH1cbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGNhc2UgJ2dhYm9vbl92aXBlcic6IHtcbiAgICAgICAgLy8gR2VvbWV0cmljIGtpdGUtc2hhcGVkIHBhdHRlcm4gaW4gY3JlYW0sIGJyb3duICYgcHVycGxlXG4gICAgICAgIGZvciAobGV0IHggPSAwOyB4IDwgVzsgeCArPSA2NCkge1xuICAgICAgICAgIC8vIERlZXAgdmVsdmV0eSBicm93bi1wbHVtIHNpZGUgdHJpYW5nbGVzXG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHNraW4uYWNjZW50Q29sb3I7XG4gICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgIGN0eC5tb3ZlVG8oeCwgMTIpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDMyLCBtaWRZIC0gMTIpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDY0LCAxMik7XG4gICAgICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4Lm1vdmVUbyh4LCBIIC0gMTIpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDMyLCBtaWRZICsgMTIpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDY0LCBIIC0gMTIpO1xuICAgICAgICAgIGN0eC5jbG9zZVBhdGgoKTtcbiAgICAgICAgICBjdHguZmlsbCgpO1xuXG4gICAgICAgICAgLy8gQ3JlYW0gZG9yc2FsIGhvdXJnbGFzcy9raXRlXG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHNraW4uc2Vjb25kYXJ5Q29sb3I7XG4gICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgIGN0eC5tb3ZlVG8oeCArIDEyLCBtaWRZKTtcbiAgICAgICAgICBjdHgubGluZVRvKHggKyAzMiwgbWlkWSAtIDE2KTtcbiAgICAgICAgICBjdHgubGluZVRvKHggKyA1MiwgbWlkWSk7XG4gICAgICAgICAgY3R4LmxpbmVUbyh4ICsgMzIsIG1pZFkgKyAxNik7XG4gICAgICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgICAgICAvLyBJbm5lciB3YXJtIHRhbiBkaWFtb25kXG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjYjA4YjVjJztcbiAgICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgICAgY3R4Lm1vdmVUbyh4ICsgMjIsIG1pZFkpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDMyLCBtaWRZIC0gOCk7XG4gICAgICAgICAgY3R4LmxpbmVUbyh4ICsgNDIsIG1pZFkpO1xuICAgICAgICAgIGN0eC5saW5lVG8oeCArIDMyLCBtaWRZICsgOCk7XG4gICAgICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIH1cbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG4gICAgfVxuXG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgb3ZlcmxheVJlcHRpbGVTY2FsZXMoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgVzogbnVtYmVyLFxuICAgIEg6IG51bWJlcixcbiAgICBza2luOiBTa2luRGVmLFxuICAgIHJhbmQ6ICgpID0+IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjb25zdCBzY2FsZVcgPSAxMTtcbiAgICBjb25zdCBzY2FsZUggPSA5LjU7XG4gICAgY3R4LnNhdmUoKTtcblxuICAgIGZvciAobGV0IHJvdyA9IC0xOyByb3cgPD0gTWF0aC5jZWlsKEggLyBzY2FsZUgpICsgMTsgcm93KyspIHtcbiAgICAgIGNvbnN0IHkgPSByb3cgKiBzY2FsZUg7XG4gICAgICBjb25zdCBvZmZzZXRYID0gKHJvdyAmIDEpICogKHNjYWxlVyAqIDAuNSk7XG4gICAgICBmb3IgKGxldCBjb2wgPSAtMTsgY29sIDw9IE1hdGguY2VpbChXIC8gc2NhbGVXKSArIDE7IGNvbCsrKSB7XG4gICAgICAgIGNvbnN0IHggPSBjb2wgKiBzY2FsZVcgKyBvZmZzZXRYO1xuICAgICAgICAvLyBTdWJ0bGUgcGVyLXNjYWxlIGJyaWdodG5lc3Mgbm9pc2Ugc28gZWFjaCBzY2FsZSBjYXRjaGVzIGxpZ2h0IGRpZmZlcmVudGx5XG4gICAgICAgIGNvbnN0IG4gPSAocmFuZCgpIC0gMC41KSAqIDAuMTY7XG4gICAgICAgIGlmIChuID4gMCkge1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSBgcmdiYSgyNTUsIDI1NSwgMjQ1LCAke24udG9GaXhlZCgzKX0pYDtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBjdHguZmlsbFN0eWxlID0gYHJnYmEoMCwgMCwgMCwgJHsoLW4gKiAxLjE1KS50b0ZpeGVkKDMpfSlgO1xuICAgICAgICB9XG5cbiAgICAgICAgLy8gT3ZlcmxhcHBpbmcgZGlhbW9uZC90ZWFyZHJvcCBzY2FsZSBwb2ludGluZyB0b3dhcmQgdGFpbCAobGVmdC10by1yaWdodCBvciByaWdodC10by1sZWZ0KVxuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5tb3ZlVG8oeCwgeSk7XG4gICAgICAgIGN0eC5xdWFkcmF0aWNDdXJ2ZVRvKHggKyBzY2FsZVcgKiAwLjU1LCB5IC0gc2NhbGVIICogMC41MiwgeCArIHNjYWxlVywgeSk7XG4gICAgICAgIGN0eC5xdWFkcmF0aWNDdXJ2ZVRvKHggKyBzY2FsZVcgKiAwLjU1LCB5ICsgc2NhbGVIICogMC41MiwgeCwgeSk7XG4gICAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgICAgLy8gRGFyayBvdmVybGFwIGVkZ2VcbiAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMCwgMCwgMCwgMC4yNiknO1xuICAgICAgICBjdHgubGluZVdpZHRoID0gMC44NTtcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgICAgIC8vIFN1YnRsZSBrZWVsIGhpZ2hsaWdodCBhbG9uZyBzY2FsZSBjZW50ZXJcbiAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gc2tpbi5pcmlkZXNjZW50XG4gICAgICAgICAgPyBgcmdiYSgkezE4MCArIE1hdGguZmxvb3IocmFuZCgpICogNzUpfSwgJHsyMTAgKyBNYXRoLmZsb29yKHJhbmQoKSAqIDQ1KX0sIDI1NSwgMC4yMilgXG4gICAgICAgICAgOiAncmdiYSgyNTUsIDI1NSwgMjU1LCAwLjE0KSc7XG4gICAgICAgIGN0eC5saW5lV2lkdGggPSAwLjY1O1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5tb3ZlVG8oeCArIHNjYWxlVyAqIDAuMiwgeSk7XG4gICAgICAgIGN0eC5saW5lVG8oeCArIHNjYWxlVyAqIDAuNzgsIHkpO1xuICAgICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd0JlbGx5UGxhdGVzKFxuICAgIGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELFxuICAgIFc6IG51bWJlcixcbiAgICBIOiBudW1iZXIsXG4gICAgc2tpbjogU2tpbkRlZlxuICApOiB2b2lkIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIC8vIFRvcCAmIGJvdHRvbSBlZGdlIHZlbnRyYWwgcGxhdGVzICh2aXNpYmxlIHdoZW4gdGhlIHNuYWtlIGJlbmRzIHNoYXJwbHkpXG4gICAgY3R4LmZpbGxTdHlsZSA9IHNraW4uYmVsbHlDb2xvcjtcbiAgICBjdHguZ2xvYmFsQWxwaGEgPSAwLjcyO1xuICAgIGN0eC5maWxsUmVjdCgwLCAwLCBXLCAxMCk7XG4gICAgY3R4LmZpbGxSZWN0KDAsIEggLSAxMCwgVywgMTApO1xuXG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMCwwLDAsMC4yOCknO1xuICAgIGN0eC5saW5lV2lkdGggPSAxO1xuICAgIGZvciAobGV0IHggPSAwOyB4IDwgVzsgeCArPSA4KSB7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHgubW92ZVRvKHgsIDApO1xuICAgICAgY3R4LmxpbmVUbyh4LCAxMCk7XG4gICAgICBjdHgubW92ZVRvKHgsIEggLSAxMCk7XG4gICAgICBjdHgubGluZVRvKHgsIEgpO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgIH1cbiAgICBjdHgucmVzdG9yZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBidWlsZFByZXZpZXdVcmwoc2tpbjogU2tpbkRlZiwgZG9yc2FsOiBIVE1MQ2FudmFzRWxlbWVudCk6IHN0cmluZyB7XG4gICAgY29uc3QgcHcgPSAxMjg7XG4gICAgY29uc3QgcGggPSA0MDtcbiAgICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgYy53aWR0aCA9IHB3O1xuICAgIGMuaGVpZ2h0ID0gcGg7XG4gICAgY29uc3QgY3R4ID0gYy5nZXRDb250ZXh0KCcyZCcpITtcblxuICAgIC8vIERyYXcgYSBtaW5pIGN1cnZlZCBzbmFrZSBwcmV2aWV3IHdpdGggM0QgdHViZSBzaGFkaW5nXG4gICAgY3R4LnNhdmUoKTtcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LnJvdW5kUmVjdCg0LCA3LCBwdyAtIDgsIHBoIC0gMTQsIDEzKTtcbiAgICBjdHguY2xpcCgpO1xuICAgIGN0eC5kcmF3SW1hZ2UoZG9yc2FsLCAwLCAwLCAyNTYsIDEyOCwgMCwgNCwgcHcsIHBoIC0gOCk7XG5cbiAgICAvLyAzRCBjeWxpbmRyaWNhbCB0dWJlIHNoYWRpbmdcbiAgICBjb25zdCBzaGFkZSA9IGN0eC5jcmVhdGVMaW5lYXJHcmFkaWVudCgwLCA3LCAwLCBwaCAtIDcpO1xuICAgIHNoYWRlLmFkZENvbG9yU3RvcCgwLCAncmdiYSgwLDAsMCwwLjUyKScpO1xuICAgIHNoYWRlLmFkZENvbG9yU3RvcCgwLjI4LCAncmdiYSgyNTUsMjU1LDI1NSwwLjE4KScpO1xuICAgIHNoYWRlLmFkZENvbG9yU3RvcCgwLjQ1LCAncmdiYSgyNTUsMjU1LDI1NSwwLjA2KScpO1xuICAgIHNoYWRlLmFkZENvbG9yU3RvcCgwLjc1LCAncmdiYSgwLDAsMCwwLjIyKScpO1xuICAgIHNoYWRlLmFkZENvbG9yU3RvcCgxLCAncmdiYSgwLDAsMCwwLjYyKScpO1xuICAgIGN0eC5maWxsU3R5bGUgPSBzaGFkZTtcbiAgICBjdHguZmlsbFJlY3QoMCwgMCwgcHcsIHBoKTtcblxuICAgIGlmIChza2luLmlyaWRlc2NlbnQpIHtcbiAgICAgIGNvbnN0IGlyaSA9IGN0eC5jcmVhdGVMaW5lYXJHcmFkaWVudCgwLCAwLCBwdywgcGgpO1xuICAgICAgaXJpLmFkZENvbG9yU3RvcCgwLCAncmdiYSgxMTAsIDI1NSwgMjIwLCAwLjE2KScpO1xuICAgICAgaXJpLmFkZENvbG9yU3RvcCgwLjUsICdyZ2JhKDI1NSwgMjEwLCAxMDAsIDAuMTgpJyk7XG4gICAgICBpcmkuYWRkQ29sb3JTdG9wKDEsICdyZ2JhKDE4MCwgMTMwLCAyNTUsIDAuMTgpJyk7XG4gICAgICBjdHguZmlsbFN0eWxlID0gaXJpO1xuICAgICAgY3R4LmZpbGxSZWN0KDAsIDAsIHB3LCBwaCk7XG4gICAgfVxuICAgIGN0eC5yZXN0b3JlKCk7XG4gICAgcmV0dXJuIGMudG9EYXRhVVJMKCdpbWFnZS9wbmcnKTtcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRCaW9tZVRpbGUoYmlvbWVJZDogQmlvbWVJZCk6IEhUTUxDYW52YXNFbGVtZW50IHtcbiAgICBjb25zdCBTID0gNTEyO1xuICAgIGNvbnN0IGMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgICBjLndpZHRoID0gUztcbiAgICBjLmhlaWdodCA9IFM7XG4gICAgY29uc3QgY3R4ID0gYy5nZXRDb250ZXh0KCcyZCcpITtcbiAgICBjb25zdCBiaW9tZSA9IGdldEJpb21lQnlJZChiaW9tZUlkKTtcbiAgICBjb25zdCByYW5kID0gc2VlZGVkUmFuZChiaW9tZUlkLmNoYXJDb2RlQXQoMCkgKiA5NyArIGJpb21lSWQuY2hhckNvZGVBdCgxKSAqIDEzKTtcblxuICAgIC8vIEJhc2UgZmlsbFxuICAgIGN0eC5maWxsU3R5bGUgPSBiaW9tZS5ncm91bmRCYXNlO1xuICAgIGN0eC5maWxsUmVjdCgwLCAwLCBTLCBTKTtcblxuICAgIC8vIFNlYW1sZXNzIG9yZ2FuaWMgaXJyZWd1bGFyIHNvaWwvbW9zcyBwYXRjaGVzICh3cmFwcGVkIGFjcm9zcyB0aWxlIGVkZ2VzKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMzY7IGkrKykge1xuICAgICAgY29uc3QgeCA9IHJhbmQoKSAqIFM7XG4gICAgICBjb25zdCB5ID0gcmFuZCgpICogUztcbiAgICAgIGNvbnN0IHJ4ID0gMzQgKyByYW5kKCkgKiA4ODtcbiAgICAgIGNvbnN0IHJ5ID0gMjAgKyByYW5kKCkgKiA1NDtcbiAgICAgIGNvbnN0IHJvdCA9IHJhbmQoKSAqIE1hdGguUEk7XG4gICAgICBjb25zdCBjb2wgPSByYW5kKCkgPiAwLjUgPyBiaW9tZS5ncm91bmRBbHQgOiBiaW9tZS5ncm91bmREZXRhaWw7XG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4Lmdsb2JhbEFscGhhID0gMC4yMjtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBjb2w7XG4gICAgICBmb3IgKGNvbnN0IG94IG9mIFstUywgMCwgU10pIHtcbiAgICAgICAgZm9yIChjb25zdCBveSBvZiBbLVMsIDAsIFNdKSB7XG4gICAgICAgICAgaWYgKHggKyBveCArIHJ4IDwgMCB8fCB4ICsgb3ggLSByeCA+IFMgfHwgeSArIG95ICsgcnggPCAwIHx8IHkgKyBveSAtIHJ4ID4gUykgY29udGludWU7XG4gICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgIGN0eC5lbGxpcHNlKHggKyBveCwgeSArIG95LCByeCwgcnksIHJvdCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIGN0eC5yZXN0b3JlKCk7XG4gICAgfVxuICAgIGN0eC5nbG9iYWxBbHBoYSA9IDE7XG5cbiAgICAvLyBCaW9tZS1zcGVjaWZpYyBmaW5lIG1pY3JvLXRleHR1cmVcbiAgICBpZiAoYmlvbWVJZCA9PT0gJ2Rlc2VydCcpIHtcbiAgICAgIC8vIFdpbmQtcmlwcGxlZCBzYW5kIGxpbmVzXG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSAncmdiYSgyNTUsIDI0MCwgMjEwLCAwLjE1KSc7XG4gICAgICBjdHgubGluZVdpZHRoID0gMjtcbiAgICAgIGZvciAobGV0IHkgPSAxNjsgeSA8IFM7IHkgKz0gMzIpIHtcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBmb3IgKGxldCB4ID0gMDsgeCA8PSBTOyB4ICs9IDE2KSB7XG4gICAgICAgICAgY29uc3Qgd3kgPSB5ICsgTWF0aC5zaW4oKHggLyBTKSAqIE1hdGguUEkgKiA0ICsgeSAqIDAuMDUpICogNTtcbiAgICAgICAgICBpZiAoeCA9PT0gMCkgY3R4Lm1vdmVUbyh4LCB3eSk7XG4gICAgICAgICAgZWxzZSBjdHgubGluZVRvKHgsIHd5KTtcbiAgICAgICAgfVxuICAgICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICB9XG4gICAgfSBlbHNlIGlmIChiaW9tZUlkID09PSAnY2F2ZScpIHtcbiAgICAgIC8vIFN1YnRsZSBmcmFjdHVyZWQgc3RvbmUgY3JhY2tzXG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSAncmdiYSgxMCwgMTIsIDE4LCAwLjI1KSc7XG4gICAgICBjdHgubGluZVdpZHRoID0gMS40O1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCAyNDsgaSsrKSB7XG4gICAgICAgIGxldCBweCA9IHJhbmQoKSAqIFM7XG4gICAgICAgIGxldCBweSA9IHJhbmQoKSAqIFM7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4Lm1vdmVUbyhweCwgcHkpO1xuICAgICAgICBmb3IgKGxldCBzID0gMDsgcyA8IDQ7IHMrKykge1xuICAgICAgICAgIHB4ICs9IChyYW5kKCkgLSAwLjUpICogNDQ7XG4gICAgICAgICAgcHkgKz0gKHJhbmQoKSAtIDAuNSkgKiA0NDtcbiAgICAgICAgICBjdHgubGluZVRvKHB4LCBweSk7XG4gICAgICAgIH1cbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgfVxuICAgIH0gZWxzZSBpZiAoYmlvbWVJZCA9PT0gJ3Nub3cnKSB7XG4gICAgICAvLyBTb2Z0IHNub3dkcmlmdCBoaWdobGlnaHRzICYgdGlueSBpY2UgZ2xpbnRzXG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IDgwOyBpKyspIHtcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHJhbmQoKSA+IDAuNCA/ICdyZ2JhKDI1NSwyNTUsMjU1LDAuNDUpJyA6ICdyZ2JhKDEzMCwxNzAsMjA1LDAuMjIpJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguYXJjKHJhbmQoKSAqIFMsIHJhbmQoKSAqIFMsIDEgKyByYW5kKCkgKiAyLjIsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgLy8gRm9yZXN0IC8gSnVuZ2xlIHNvaWwgZ3JhaW4gJiB0aW55IG1vc3MgYmxhZGVzXG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IDE2MDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IGd4ID0gcmFuZCgpICogUztcbiAgICAgICAgY29uc3QgZ3kgPSByYW5kKCkgKiBTO1xuICAgICAgICBjdHguZmlsbFN0eWxlID0gcmFuZCgpID4gMC41ID8gJ3JnYmEoMCwwLDAsMC4xNCknIDogJ3JnYmEoMTMwLCAxNzUsIDk1LCAwLjEzKSc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmFyYyhneCwgZ3ksIDEuMiArIHJhbmQoKSAqIDIuNCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgfVxuICAgIH1cblxuICAgIHJldHVybiBjO1xuICB9XG59XG4iLCAiaW1wb3J0IHsgQVJFTkFfUkFESVVTLCBnZXRCaW9tZUJ5SWQsIFBBTEVUVEUsIFBPV0VSVVBfSU5GTyB9IGZyb20gJy4vY29uZmlnJztcbmltcG9ydCB0eXBlIHsgRm9vZFBvb2wsIFBhcnRpY2xlUG9vbCB9IGZyb20gJy4vc3BhdGlhbCc7XG5pbXBvcnQgeyBQcm9jZWR1cmFsVGV4dHVyZUNhY2hlIH0gZnJvbSAnLi90ZXh0dXJlcyc7XG5pbXBvcnQgdHlwZSB7XG4gIEJpb21lRGVjb3IsXG4gIEJpb21lRGVmLFxuICBCaW9tZUlkLFxuICBFYWdsZUV2ZW50LFxuICBGbG9hdGluZ0Vtb2ppLFxuICBGb29kUGVsbGV0LFxuICBHYW1lTW9kZSxcbiAgSGlkaW5nU3BvdCxcbiAgUG93ZXJVcE9yYixcbiAgUG93ZXJVcFR5cGUsXG4gIFF1YWxpdHlMZXZlbCxcbiAgU2FmZUluc2V0cyxcbiAgVmVub21Qcm9qZWN0aWxlLFxuICBXZWF0aGVyTW9kZSxcbn0gZnJvbSAnLi90eXBlcyc7XG5pbXBvcnQgdHlwZSB7IFdvcm0gfSBmcm9tICcuL3dvcm0nO1xuXG5leHBvcnQgaW50ZXJmYWNlIEpveXN0aWNrVmlzdWFsIHtcbiAgYWN0aXZlOiBib29sZWFuO1xuICBiYXNlWDogbnVtYmVyO1xuICBiYXNlWTogbnVtYmVyO1xuICBrbm9iWDogbnVtYmVyO1xuICBrbm9iWTogbnVtYmVyO1xuICByYWRpdXM6IG51bWJlcjtcbiAgZGVhZFpvbmU6IG51bWJlcjtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBSZW5kZXJDb250ZXh0U3RhdGUge1xuICBjYW1YOiBudW1iZXI7XG4gIGNhbVk6IG51bWJlcjtcbiAgem9vbTogbnVtYmVyO1xuICB0aW1lOiBudW1iZXI7XG4gIG1vZGU6IEdhbWVNb2RlO1xuICBiaW9tZUlkOiBCaW9tZUlkO1xuICBxdWFsaXR5OiBRdWFsaXR5TGV2ZWw7XG4gIGRheU5pZ2h0Q3ljbGU6IGJvb2xlYW47XG4gIHdlYXRoZXI6IFdlYXRoZXJNb2RlO1xuICBjb2xvcmJsaW5kOiBib29sZWFuO1xuICBzYWZlWm9uZVJhZGl1czogbnVtYmVyO1xuICBkZWF0aFNoYWtlOiBudW1iZXI7XG4gIHdvcm1zOiBXb3JtW107XG4gIHBsYXllcjogV29ybSB8IG51bGw7XG4gIGxlYWRlcklkOiBudW1iZXI7XG4gIGZvb2RQb29sOiBGb29kUG9vbDtcbiAgcG93ZXJVcHM6IFBvd2VyVXBPcmJbXTtcbiAgdmVub21Qcm9qZWN0aWxlczogVmVub21Qcm9qZWN0aWxlW107XG4gIGhpZGluZ1Nwb3RzOiBIaWRpbmdTcG90W107XG4gIGRlY29yOiBCaW9tZURlY29yW107XG4gIGVhZ2xlOiBFYWdsZUV2ZW50O1xuICBwYXJ0aWNsZXM6IFBhcnRpY2xlUG9vbDtcbiAgZW1vamlzOiBGbG9hdGluZ0Vtb2ppW107XG4gIHNob3dNaW5pTWFwOiBib29sZWFuO1xuICBoYXNNb2RlUGlsbDogYm9vbGVhbjtcbiAgc2FmZUluc2V0czogU2FmZUluc2V0cztcbiAgdG91Y2hBY3RpdmU6IGJvb2xlYW47XG4gIGhhbmRlZG5lc3M6ICdyaWdodCcgfCAnbGVmdCc7XG4gIGpveXN0aWNrOiBKb3lzdGlja1Zpc3VhbDtcbn1cblxuaW50ZXJmYWNlIFNwaW5lU2FtcGxlIHtcbiAgeDogbnVtYmVyO1xuICB5OiBudW1iZXI7XG4gIG54OiBudW1iZXI7XG4gIG55OiBudW1iZXI7XG4gIHR4OiBudW1iZXI7XG4gIHR5OiBudW1iZXI7XG4gIHI6IG51bWJlcjtcbiAgdDogbnVtYmVyO1xuICBjdXJ2OiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBSYWluRHJvcCB7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICBsZW46IG51bWJlcjtcbiAgc3BkOiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBCb3VuZGFyeVByb3Age1xuICBhbmdsZTogbnVtYmVyO1xuICBraW5kOiAncm9jaycgfCAnYnVzaCcgfCAnbG9nJztcbiAgc2l6ZTogbnVtYmVyO1xuICBvZmZzZXQ6IG51bWJlcjtcbiAgcm90OiBudW1iZXI7XG4gIHNoYWRlOiBudW1iZXI7XG59XG5cbmV4cG9ydCBjbGFzcyBBcmVuYVJlbmRlcmVyIHtcbiAgcHJpdmF0ZSBjYW52YXM6IEhUTUxDYW52YXNFbGVtZW50O1xuICBwcml2YXRlIGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJEO1xuICBwcml2YXRlIHdpZHRoID0gMTI4MDtcbiAgcHJpdmF0ZSBoZWlnaHQgPSA3MjA7XG4gIHByaXZhdGUgZHByID0gMTtcbiAgcHJpdmF0ZSBxdWFsaXR5RHByQ2FwID0gMjtcbiAgcHVibGljIHRleHR1cmVzID0gbmV3IFByb2NlZHVyYWxUZXh0dXJlQ2FjaGUoKTtcbiAgcHJpdmF0ZSBiaW9tZVBhdHRlcm5zID0gbmV3IE1hcDxCaW9tZUlkLCBDYW52YXNQYXR0ZXJuIHwgbnVsbD4oKTtcbiAgcHJpdmF0ZSByYWluRHJvcHM6IFJhaW5Ecm9wW10gPSBbXTtcbiAgcHJpdmF0ZSBib3VuZGFyeVByb3BzOiBCb3VuZGFyeVByb3BbXSA9IFtdO1xuICBwcml2YXRlIHNwaW5lQnVmOiBTcGluZVNhbXBsZVtdID0gW107XG4gIHByaXZhdGUgcmF3UHRzQnVmOiB7IHg6IG51bWJlcjsgeTogbnVtYmVyOyB0OiBudW1iZXIgfVtdID0gW107XG5cbiAgY29uc3RydWN0b3IoY2FudmFzOiBIVE1MQ2FudmFzRWxlbWVudCkge1xuICAgIHRoaXMuY2FudmFzID0gY2FudmFzO1xuICAgIGNvbnN0IGN0eCA9IGNhbnZhcy5nZXRDb250ZXh0KCcyZCcsIHsgYWxwaGE6IGZhbHNlIH0pO1xuICAgIGlmICghY3R4KSB0aHJvdyBuZXcgRXJyb3IoJ0NvdWxkIG5vdCBhY3F1aXJlIDJEIGNhbnZhcyBjb250ZXh0Jyk7XG4gICAgdGhpcy5jdHggPSBjdHg7XG4gICAgdGhpcy5pbml0UmFpbigpO1xuICAgIHRoaXMuaW5pdEJvdW5kYXJ5UHJvcHMoKTtcbiAgICB0aGlzLnJlc2l6ZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBpbml0UmFpbigpOiB2b2lkIHtcbiAgICB0aGlzLnJhaW5Ecm9wcyA9IFtdO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgODU7IGkrKykge1xuICAgICAgdGhpcy5yYWluRHJvcHMucHVzaCh7XG4gICAgICAgIHg6IE1hdGgucmFuZG9tKCksXG4gICAgICAgIHk6IE1hdGgucmFuZG9tKCksXG4gICAgICAgIGxlbjogMTIgKyBNYXRoLnJhbmRvbSgpICogMTQsXG4gICAgICAgIHNwZDogMC43NSArIE1hdGgucmFuZG9tKCkgKiAwLjQ1LFxuICAgICAgfSk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBpbml0Qm91bmRhcnlQcm9wcygpOiB2b2lkIHtcbiAgICAvLyBQaHlzaWNhbCBuYXR1cmFsIGJvdW5kYXJ5IHJpbmcgb2Ygcm9ja3MsIGxvZ3MsIGFuZCBkZW5zZSBidXNoZXMgYXJvdW5kIEFSRU5BX1JBRElVU1xuICAgIGNvbnN0IGNvdW50ID0gMTcwO1xuICAgIGxldCBzZWVkID0gMTMzNztcbiAgICBjb25zdCByYW5kID0gKCkgPT4ge1xuICAgICAgc2VlZCA9IChzZWVkICogMTY2NDUyNSArIDEwMTM5MDQyMjMpIHwgMDtcbiAgICAgIHJldHVybiAoc2VlZCA+Pj4gMCkgLyA0Mjk0OTY3Mjk2O1xuICAgIH07XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjb3VudDsgaSsrKSB7XG4gICAgICBjb25zdCBhbmdsZSA9IChpIC8gY291bnQpICogTWF0aC5QSSAqIDIgKyAocmFuZCgpIC0gMC41KSAqIDAuMDE1O1xuICAgICAgY29uc3QgclBpY2sgPSByYW5kKCk7XG4gICAgICBjb25zdCBraW5kOiAncm9jaycgfCAnYnVzaCcgfCAnbG9nJyA9IHJQaWNrIDwgMC40OCA/ICdyb2NrJyA6IHJQaWNrIDwgMC44MiA/ICdidXNoJyA6ICdsb2cnO1xuICAgICAgdGhpcy5ib3VuZGFyeVByb3BzLnB1c2goe1xuICAgICAgICBhbmdsZSxcbiAgICAgICAga2luZCxcbiAgICAgICAgc2l6ZTogNDYgKyByYW5kKCkgKiAzOCxcbiAgICAgICAgb2Zmc2V0OiAxOCArIHJhbmQoKSAqIDI2LFxuICAgICAgICByb3Q6IChyYW5kKCkgLSAwLjUpICogMS40LFxuICAgICAgICBzaGFkZTogMC44OCArIHJhbmQoKSAqIDAuMjQsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICBzZXRRdWFsaXR5RHByKHF1YWxpdHk6IFF1YWxpdHlMZXZlbCk6IHZvaWQge1xuICAgIGNvbnN0IG5leHRDYXAgPSBxdWFsaXR5ID09PSAnbG93JyA/IDEuMjUgOiBxdWFsaXR5ID09PSAnbWVkaXVtJyA/IDEuNSA6IDI7XG4gICAgaWYgKG5leHRDYXAgIT09IHRoaXMucXVhbGl0eURwckNhcCkge1xuICAgICAgdGhpcy5xdWFsaXR5RHByQ2FwID0gbmV4dENhcDtcbiAgICAgIHRoaXMucmVzaXplKCk7XG4gICAgfVxuICB9XG5cbiAgcmVzaXplKCk6IHZvaWQge1xuICAgIHRoaXMud2lkdGggPSB3aW5kb3cuaW5uZXJXaWR0aCB8fCAxMjgwO1xuICAgIHRoaXMuaGVpZ2h0ID0gd2luZG93LmlubmVySGVpZ2h0IHx8IDcyMDtcbiAgICB0aGlzLmRwciA9IE1hdGgubWluKHdpbmRvdy5kZXZpY2VQaXhlbFJhdGlvIHx8IDEsIHRoaXMucXVhbGl0eURwckNhcCwgMik7XG4gICAgdGhpcy5jYW52YXMud2lkdGggPSBNYXRoLmZsb29yKHRoaXMud2lkdGggKiB0aGlzLmRwcik7XG4gICAgdGhpcy5jYW52YXMuaGVpZ2h0ID0gTWF0aC5mbG9vcih0aGlzLmhlaWdodCAqIHRoaXMuZHByKTtcbiAgfVxuXG4gIGdldFNpemUoKTogeyB3aWR0aDogbnVtYmVyOyBoZWlnaHQ6IG51bWJlciB9IHtcbiAgICByZXR1cm4geyB3aWR0aDogdGhpcy53aWR0aCwgaGVpZ2h0OiB0aGlzLmhlaWdodCB9O1xuICB9XG5cbiAgcHJpdmF0ZSBnZXRCaW9tZVBhdHRlcm4oYmlvbWVJZDogQmlvbWVJZCk6IENhbnZhc1BhdHRlcm4gfCBudWxsIHtcbiAgICBpZiAodGhpcy5iaW9tZVBhdHRlcm5zLmhhcyhiaW9tZUlkKSkge1xuICAgICAgcmV0dXJuIHRoaXMuYmlvbWVQYXR0ZXJucy5nZXQoYmlvbWVJZCkgPz8gbnVsbDtcbiAgICB9XG4gICAgY29uc3QgdGlsZSA9IHRoaXMudGV4dHVyZXMuZ2V0QmlvbWVUaWxlKGJpb21lSWQpO1xuICAgIGNvbnN0IHBhdCA9IHRoaXMuY3R4LmNyZWF0ZVBhdHRlcm4odGlsZSwgJ3JlcGVhdCcpO1xuICAgIHRoaXMuYmlvbWVQYXR0ZXJucy5zZXQoYmlvbWVJZCwgcGF0KTtcbiAgICByZXR1cm4gcGF0O1xuICB9XG5cbiAgcmVuZGVyKHN0YXRlOiBSZW5kZXJDb250ZXh0U3RhdGUsIGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBjdHggPSB0aGlzLmN0eDtcbiAgICBjb25zdCB3ID0gdGhpcy53aWR0aDtcbiAgICBjb25zdCBoID0gdGhpcy5oZWlnaHQ7XG4gICAgY29uc3QgYmlvbWUgPSBnZXRCaW9tZUJ5SWQoc3RhdGUuYmlvbWVJZCk7XG5cbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC5zY2FsZSh0aGlzLmRwciwgdGhpcy5kcHIpO1xuXG4gICAgLy8gMS4gV2FybSBlYXJ0aHkgb3V0ZXIgYmFja2Ryb3AgKG5ldmVyIHB1cmUgYmxhY2sgb3IgcHVycGxlKVxuICAgIGN0eC5maWxsU3R5bGUgPSBiaW9tZS5ib3JkZXJPdXRlcjtcbiAgICBjdHguZmlsbFJlY3QoMCwgMCwgdywgaCk7XG5cbiAgICAvLyBXb3JsZCB0cmFuc2Zvcm0gKHdpdGggc2NyZWVuIHNoYWtlIE9OTFkgb24gZGVhdGgpXG4gICAgY3R4LnNhdmUoKTtcbiAgICBsZXQgc2hha2VYID0gMDtcbiAgICBsZXQgc2hha2VZID0gMDtcbiAgICBpZiAoc3RhdGUuZGVhdGhTaGFrZSA+IDApIHtcbiAgICAgIGNvbnN0IG1hZyA9IHN0YXRlLmRlYXRoU2hha2UgKiAxNDtcbiAgICAgIHNoYWtlWCA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIG1hZztcbiAgICAgIHNoYWtlWSA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIG1hZztcbiAgICB9XG4gICAgY3R4LnRyYW5zbGF0ZSh3ICogMC41ICsgc2hha2VYLCBoICogMC41ICsgc2hha2VZKTtcbiAgICBjdHguc2NhbGUoc3RhdGUuem9vbSwgc3RhdGUuem9vbSk7XG4gICAgY3R4LnRyYW5zbGF0ZSgtc3RhdGUuY2FtWCwgLXN0YXRlLmNhbVkpO1xuXG4gICAgY29uc3Qgdmlld0hhbGZXID0gKHcgKiAwLjUpIC8gc3RhdGUuem9vbSArIDE2MDtcbiAgICBjb25zdCB2aWV3SGFsZkggPSAoaCAqIDAuNSkgLyBzdGF0ZS56b29tICsgMTYwO1xuICAgIGNvbnN0IG1pblggPSBzdGF0ZS5jYW1YIC0gdmlld0hhbGZXO1xuICAgIGNvbnN0IG1heFggPSBzdGF0ZS5jYW1YICsgdmlld0hhbGZXO1xuICAgIGNvbnN0IG1pblkgPSBzdGF0ZS5jYW1ZIC0gdmlld0hhbGZIO1xuICAgIGNvbnN0IG1heFkgPSBzdGF0ZS5jYW1ZICsgdmlld0hhbGZIO1xuXG4gICAgLy8gMi4gRGF5bGlnaHQtbGl0IG5hdHVyYWwgdGlsZWQgYmlvbWUgZ3JvdW5kXG4gICAgdGhpcy5kcmF3QmlvbWVGbG9vcihjdHgsIGJpb21lLCBzdGF0ZS5jYW1YLCBzdGF0ZS5jYW1ZLCBtaW5YLCBtYXhYLCBtaW5ZLCBtYXhZKTtcblxuICAgIC8vIDMuIE5hdHVyYWwgZ3JvdW5kIGRlY29yYXRpb25zIChwZWJibGVzLCBmYWxsZW4gbGVhdmVzLCBncmFzcyB0dWZ0cywgcm9ja3Mgd2l0aCBjYXN0IHNoYWRvd3MpXG4gICAgdGhpcy5kcmF3RGVjb3IoY3R4LCBzdGF0ZS5kZWNvciwgYmlvbWUsIG1pblgsIG1heFgsIG1pblksIG1heFkpO1xuXG4gICAgLy8gNC4gQnVycm93IGhvbGVzIChkcmF3biB1bmRlciBzbmFrZXMpXG4gICAgdGhpcy5kcmF3SG9sZXMoY3R4LCBzdGF0ZS5oaWRpbmdTcG90cywgbWluWCwgbWF4WCwgbWluWSwgbWF4WSk7XG5cbiAgICAvLyA1LiBSZWFsaXN0aWMgcHJleSBpdGVtc1xuICAgIHRoaXMuZHJhd1ByZXkoY3R4LCBzdGF0ZSwgbWluWCwgbWF4WCwgbWluWSwgbWF4WSk7XG5cbiAgICAvLyA2LiBDYXJ2ZWQgbmF0dXJhbCBwb3dlci11cCB0b2tlbnNcbiAgICB0aGlzLmRyYXdQb3dlclVwcyhjdHgsIHN0YXRlLCBtaW5YLCBtYXhYLCBtaW5ZLCBtYXhZKTtcblxuICAgIC8vIDcuIFZlbm9tIFNwaXQgcHJvamVjdGlsZXNcbiAgICB0aGlzLmRyYXdWZW5vbVByb2plY3RpbGVzKGN0eCwgc3RhdGUudmVub21Qcm9qZWN0aWxlcywgc3RhdGUuY29sb3JibGluZCwgbWluWCwgbWF4WCwgbWluWSwgbWF4WSk7XG5cbiAgICAvLyA4LiBTbmFrZXMgKGR5aW5nICsgQUkgZmlyc3QsIHRoZW4gcGxheWVyIG9uIHRvcClcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHN0YXRlLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCB3b3JtID0gc3RhdGUud29ybXNbaV07XG4gICAgICBpZiAoKCF3b3JtLmFsaXZlICYmIHdvcm0uZHlpbmdUaW1lciA8PSAwKSB8fCB3b3JtLmlzUGxheWVyKSBjb250aW51ZTtcbiAgICAgIHRoaXMuZHJhd1JlYWxpc3RpY1NuYWtlKGN0eCwgd29ybSwgc3RhdGUsIHdvcm0uaWQgPT09IHN0YXRlLmxlYWRlcklkLCBtaW5YLCBtYXhYLCBtaW5ZLCBtYXhZKTtcbiAgICB9XG4gICAgaWYgKHN0YXRlLnBsYXllciAmJiAoc3RhdGUucGxheWVyLmFsaXZlIHx8IHN0YXRlLnBsYXllci5keWluZ1RpbWVyID4gMCkpIHtcbiAgICAgIHRoaXMuZHJhd1JlYWxpc3RpY1NuYWtlKFxuICAgICAgICBjdHgsXG4gICAgICAgIHN0YXRlLnBsYXllcixcbiAgICAgICAgc3RhdGUsXG4gICAgICAgIHN0YXRlLnBsYXllci5pZCA9PT0gc3RhdGUubGVhZGVySWQsXG4gICAgICAgIG1pblgsXG4gICAgICAgIG1heFgsXG4gICAgICAgIG1pblksXG4gICAgICAgIG1heFlcbiAgICAgICk7XG4gICAgfVxuXG4gICAgLy8gOS4gQnVzaGVzIChkcmF3biBPVkVSIHNuYWtlcyBzbyBzbmFrZXMgZ2VudWluZWx5IGhpZGUgdW5kZXJuZWF0aCBmb2xpYWdlISlcbiAgICB0aGlzLmRyYXdCdXNoZXMoY3R4LCBzdGF0ZS5oaWRpbmdTcG90cywgYmlvbWUsIHN0YXRlLnRpbWUsIG1pblgsIG1heFgsIG1pblksIG1heFkpO1xuXG4gICAgLy8gMTAuIFBoeXNpY2FsIGFyZW5hIGJvdW5kYXJ5IChyb2NrcywgbG9ncywgZGVuc2UgYnVzaGVzIFx1MjAxNCBOTyBnbG93aW5nIGxpbmUpXG4gICAgdGhpcy5kcmF3UGh5c2ljYWxCb3VuZGFyeShjdHgsIGJpb21lLCBtaW5YLCBtYXhYLCBtaW5ZLCBtYXhZKTtcblxuICAgIC8vIDExLiBCYXR0bGUgUm95YWxlIHNocmlua2luZyBzYWZlIHpvbmVcbiAgICBpZiAoc3RhdGUubW9kZSA9PT0gJ3JveWFsZScgJiYgc3RhdGUuc2FmZVpvbmVSYWRpdXMgPCBBUkVOQV9SQURJVVMgLSAyKSB7XG4gICAgICB0aGlzLmRyYXdTYWZlWm9uZShjdHgsIHN0YXRlLnNhZmVab25lUmFkaXVzLCBzdGF0ZS5jb2xvcmJsaW5kKTtcbiAgICB9XG5cbiAgICAvLyAxMi4gTmF0dXJhbCBkdXN0LCBsZWFmICYgc2hlZC1za2luIHBhcnRpY2xlc1xuICAgIHRoaXMuZHJhd1BhcnRpY2xlcyhjdHgsIHN0YXRlLnBhcnRpY2xlcywgbWluWCwgbWF4WCwgbWluWSwgbWF4WSk7XG5cbiAgICAvLyAxMy4gRmxvYXRpbmcgY2FsbG91dCBiYWRnZXMgKG5vIGVtb2ppKVxuICAgIHRoaXMuZHJhd0NhbGxvdXRzKGN0eCwgc3RhdGUuZW1vamlzKTtcblxuICAgIC8vIDE0LiBFYWdsZSBwcmVkYXRvciBzaGFkb3cgc3dvb3Bpbmcgb3ZlcmhlYWRcbiAgICBpZiAoc3RhdGUuZWFnbGUuYWN0aXZlKSB7XG4gICAgICB0aGlzLmRyYXdFYWdsZVNoYWRvdyhjdHgsIHN0YXRlLmVhZ2xlLCBzdGF0ZS53b3Jtcyk7XG4gICAgfVxuXG4gICAgY3R4LnJlc3RvcmUoKTtcblxuICAgIC8vIDE1LiBPcHRpb25hbCBEYXkvTmlnaHQgY3ljbGUgdGludFxuICAgIGlmIChzdGF0ZS5kYXlOaWdodEN5Y2xlKSB7XG4gICAgICB0aGlzLmRyYXdEYXlOaWdodE92ZXJsYXkoY3R4LCB3LCBoLCBzdGF0ZS50aW1lKTtcbiAgICB9XG5cbiAgICAvLyAxNi4gT3B0aW9uYWwgV2VhdGhlciAoUmFpbiAvIEZvZylcbiAgICBpZiAoc3RhdGUud2VhdGhlciA9PT0gJ3JhaW4nKSB7XG4gICAgICB0aGlzLmRyYXdSYWluT3ZlcmxheShjdHgsIHcsIGgsIGR0LCBzdGF0ZS5xdWFsaXR5KTtcbiAgICB9IGVsc2UgaWYgKHN0YXRlLndlYXRoZXIgPT09ICdmb2cnKSB7XG4gICAgICB0aGlzLmRyYXdGb2dPdmVybGF5KGN0eCwgdywgaCwgc3RhdGUudGltZSk7XG4gICAgfVxuXG4gICAgLy8gMTcuIExpZ2h0IG5hdHVyYWwgdmlnbmV0dGUgb25seVxuICAgIHRoaXMuZHJhd1ZpZ25ldHRlKGN0eCwgdywgaCwgYmlvbWUudmlnbmV0dGVDb2xvcik7XG5cbiAgICAvLyAxOC4gQ2xlYW4gc29saWQtY29sb3IgcGFyY2htZW50IG1pbmltYXBcbiAgICBpZiAoc3RhdGUuc2hvd01pbmlNYXApIHtcbiAgICAgIHRoaXMuZHJhd01pbmlNYXAoY3R4LCB3LCBoLCBzdGF0ZSk7XG4gICAgfVxuXG4gICAgLy8gMTkuIFRhY3RpbGUgdmlydHVhbCBqb3lzdGljayBvbiB0b3VjaFxuICAgIGlmIChzdGF0ZS50b3VjaEFjdGl2ZSAmJiBzdGF0ZS5qb3lzdGljay5hY3RpdmUpIHtcbiAgICAgIHRoaXMuZHJhd0pveXN0aWNrKGN0eCwgc3RhdGUuam95c3RpY2spO1xuICAgIH1cblxuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdCaW9tZUZsb29yKFxuICAgIGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELFxuICAgIGJpb21lOiBCaW9tZURlZixcbiAgICBjYW1YOiBudW1iZXIsXG4gICAgY2FtWTogbnVtYmVyLFxuICAgIG1pblg6IG51bWJlcixcbiAgICBtYXhYOiBudW1iZXIsXG4gICAgbWluWTogbnVtYmVyLFxuICAgIG1heFk6IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKDAsIDAsIEFSRU5BX1JBRElVUyArIDIwLCAwLCBNYXRoLlBJICogMik7XG4gICAgY3R4LmNsaXAoKTtcblxuICAgIGNvbnN0IHBhdCA9IHRoaXMuZ2V0QmlvbWVQYXR0ZXJuKGJpb21lLmlkKTtcbiAgICBjdHguZmlsbFN0eWxlID0gcGF0ID8/IGJpb21lLmdyb3VuZEJhc2U7XG4gICAgY3R4LmZpbGxSZWN0KG1pblggLSAyMCwgbWluWSAtIDIwLCBtYXhYIC0gbWluWCArIDQwLCBtYXhZIC0gbWluWSArIDQwKTtcblxuICAgIC8vIE9ubHkgZHJhdyBwZXJpbWV0ZXIgdHJlZWxpbmUgY2Fub3B5IHNoYWRvdyB3aGVuIG5lYXIgdGhlIGVkZ2VcbiAgICBpZiAoTWF0aC5oeXBvdChjYW1YLCBjYW1ZKSA+IEFSRU5BX1JBRElVUyAtIDEzNTApIHtcbiAgICAgIGNvbnN0IHJpbUdyYWQgPSBjdHguY3JlYXRlUmFkaWFsR3JhZGllbnQoMCwgMCwgQVJFTkFfUkFESVVTIC0gMjQwLCAwLCAwLCBBUkVOQV9SQURJVVMgKyAxOCk7XG4gICAgICByaW1HcmFkLmFkZENvbG9yU3RvcCgwLCAncmdiYSg3NCwgNTQsIDM4LCAwKScpO1xuICAgICAgcmltR3JhZC5hZGRDb2xvclN0b3AoMSwgJ3JnYmEoNzQsIDU0LCAzOCwgMC4zNiknKTtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSByaW1HcmFkO1xuICAgICAgY3R4LmZpbGxSZWN0KG1pblggLSAyMCwgbWluWSAtIDIwLCBtYXhYIC0gbWluWCArIDQwLCBtYXhZIC0gbWluWSArIDQwKTtcbiAgICB9XG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd0RlY29yKFxuICAgIGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELFxuICAgIGRlY29yOiBCaW9tZURlY29yW10sXG4gICAgYmlvbWU6IEJpb21lRGVmLFxuICAgIG1pblg6IG51bWJlcixcbiAgICBtYXhYOiBudW1iZXIsXG4gICAgbWluWTogbnVtYmVyLFxuICAgIG1heFk6IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZGVjb3IubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGQgPSBkZWNvcltpXTtcbiAgICAgIGlmIChkLnggPCBtaW5YIC0gNDAgfHwgZC54ID4gbWF4WCArIDQwIHx8IGQueSA8IG1pblkgLSA0MCB8fCBkLnkgPiBtYXhZICsgNDApIGNvbnRpbnVlO1xuXG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4LnRyYW5zbGF0ZShkLngsIGQueSk7XG4gICAgICBjdHgucm90YXRlKGQucm90YXRpb24pO1xuXG4gICAgICBpZiAoZC5raW5kID09PSAncm9jaycgfHwgZC5raW5kID09PSAncGViYmxlJykge1xuICAgICAgICAvLyBDb25zaXN0ZW50IGxvd2VyLXJpZ2h0IHN1bmxpZ2h0IGNhc3Qgc2hhZG93XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSg3NCwgNTQsIDM4LCAwLjI0KSc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoMywgNCwgZC5zaXplICogMS4wNSwgZC5zaXplICogMC43OCwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSBiaW9tZS5pZCA9PT0gJ2Rlc2VydCcgPyAnI0I4OUI3MicgOiBiaW9tZS5pZCA9PT0gJ3Nub3cnID8gJyM4RTk5OTQnIDogJyM3RDc1NjgnO1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5lbGxpcHNlKDAsIDAsIGQuc2l6ZSwgZC5zaXplICogMC43NiwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuXG4gICAgICAgIC8vIFN1bmxpdCB0b3AtbGVmdCBoaWdobGlnaHQgZmFjZXRcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICdyZ2JhKDI0MiwgMjM1LCAyMjEsIDAuMjIpJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZSgtZC5zaXplICogMC4yNSwgLWQuc2l6ZSAqIDAuMiwgZC5zaXplICogMC40NSwgZC5zaXplICogMC4zLCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICB9IGVsc2UgaWYgKGQua2luZCA9PT0gJ2xlYWYnKSB7XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSg3NCwgNTQsIDM4LCAwLjE2KSc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoMiwgMywgZC5zaXplLCBkLnNpemUgKiAwLjQ2LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9IGQuc2hhZGUgPiAwLjUgPyAnI0E4NjQzQycgOiAnIzVCN0IzQSc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoMCwgMCwgZC5zaXplLCBkLnNpemUgKiAwLjQ1LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIGN0eC5zdHJva2VTdHlsZSA9ICdyZ2JhKDc0LCA1NCwgMzgsIDAuMzUpJztcbiAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDE7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4Lm1vdmVUbygtZC5zaXplICogMC44LCAwKTtcbiAgICAgICAgY3R4LmxpbmVUbyhkLnNpemUgKiAwLjgsIDApO1xuICAgICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICB9IGVsc2UgaWYgKGQua2luZCA9PT0gJ2dyYXNzJykge1xuICAgICAgICBjdHguc3Ryb2tlU3R5bGUgPSBiaW9tZS5pZCA9PT0gJ2Rlc2VydCcgPyAnIzlDOEI1OCcgOiAnIzQzNjEyQic7XG4gICAgICAgIGN0eC5saW5lV2lkdGggPSAyO1xuICAgICAgICBjdHgubGluZUNhcCA9ICdyb3VuZCc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4Lm1vdmVUbygtNCwgMik7XG4gICAgICAgIGN0eC5saW5lVG8oLTgsIC1kLnNpemUpO1xuICAgICAgICBjdHgubW92ZVRvKDAsIDIpO1xuICAgICAgICBjdHgubGluZVRvKDAsIC1kLnNpemUgKiAxLjE1KTtcbiAgICAgICAgY3R4Lm1vdmVUbyg0LCAyKTtcbiAgICAgICAgY3R4LmxpbmVUbyg4LCAtZC5zaXplICogMC45KTtcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgLy8gSWNlL3F1YXJ0eiBwZWJibGVcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjRThFRkVBJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHgubW92ZVRvKC1kLnNpemUsIDApO1xuICAgICAgICBjdHgubGluZVRvKDAsIC1kLnNpemUgKiAwLjcpO1xuICAgICAgICBjdHgubGluZVRvKGQuc2l6ZSwgMCk7XG4gICAgICAgIGN0eC5saW5lVG8oMCwgZC5zaXplICogMC42KTtcbiAgICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgfVxuICAgICAgY3R4LnJlc3RvcmUoKTtcbiAgICB9XG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd1BoeXNpY2FsQm91bmRhcnkoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgYmlvbWU6IEJpb21lRGVmLFxuICAgIG1pblg6IG51bWJlcixcbiAgICBtYXhYOiBudW1iZXIsXG4gICAgbWluWTogbnVtYmVyLFxuICAgIG1heFk6IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIC8vIFNvbGlkIGVhcnRoeSByaW0gYmFuayBvdXRzaWRlIEFSRU5BX1JBRElVU1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKDAsIDAsIEFSRU5BX1JBRElVUyArIDQ2LCAwLCBNYXRoLlBJICogMik7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gYmlvbWUuYm9yZGVyT3V0ZXI7XG4gICAgY3R4LmxpbmVXaWR0aCA9IDkyO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIC8vIElubmVyIG5hdHVyYWwgYmFuayBlZGdlXG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5hcmMoMCwgMCwgQVJFTkFfUkFESVVTICsgNCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgIGN0eC5saW5lV2lkdGggPSA4O1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIC8vIFBoeXNpY2FsIHJvY2tzLCBmYWxsZW4gbG9ncyAmIGRlbnNlIGJ1c2hlcyByaW5naW5nIHRoZSBwZXJpbWV0ZXJcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuYm91bmRhcnlQcm9wcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgcCA9IHRoaXMuYm91bmRhcnlQcm9wc1tpXTtcbiAgICAgIGNvbnN0IGRpc3QgPSBBUkVOQV9SQURJVVMgKyBwLm9mZnNldDtcbiAgICAgIGNvbnN0IHggPSBNYXRoLmNvcyhwLmFuZ2xlKSAqIGRpc3Q7XG4gICAgICBjb25zdCB5ID0gTWF0aC5zaW4ocC5hbmdsZSkgKiBkaXN0O1xuICAgICAgaWYgKHggPCBtaW5YIC0gMTAwIHx8IHggPiBtYXhYICsgMTAwIHx8IHkgPCBtaW5ZIC0gMTAwIHx8IHkgPiBtYXhZICsgMTAwKSBjb250aW51ZTtcblxuICAgICAgY3R4LnNhdmUoKTtcbiAgICAgIGN0eC50cmFuc2xhdGUoeCwgeSk7XG4gICAgICBjdHgucm90YXRlKHAuYW5nbGUgKyBwLnJvdCk7XG5cbiAgICAgIC8vIENhc3Qgc2hhZG93IG9udG8gYXJlbmEgZmxvb3JcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSg3NCwgNTQsIDM4LCAwLjM0KSc7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguZWxsaXBzZSg4LCAxMCwgcC5zaXplICogMC45NSwgcC5zaXplICogMC43OCwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGwoKTtcblxuICAgICAgaWYgKHAua2luZCA9PT0gJ3JvY2snKSB7XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSBiaW9tZS5pZCA9PT0gJ2Rlc2VydCcgPyAnIzlDNzM0QicgOiBiaW9tZS5pZCA9PT0gJ3Nub3cnID8gJyM3RThBODQnIDogJyM2QjYyNTcnO1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5lbGxpcHNlKDAsIDAsIHAuc2l6ZSAqIDAuODgsIHAuc2l6ZSAqIDAuNjgsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5iYXJrQnJvd247XG4gICAgICAgIGN0eC5saW5lV2lkdGggPSAzO1xuICAgICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICdyZ2JhKDI0MiwgMjM1LCAyMjEsIDAuMTYpJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZSgtcC5zaXplICogMC4yLCAtcC5zaXplICogMC4xOCwgcC5zaXplICogMC40MiwgcC5zaXplICogMC4yNiwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgfSBlbHNlIGlmIChwLmtpbmQgPT09ICdsb2cnKSB7XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzVFNDQyRic7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LnJvdW5kUmVjdCgtcC5zaXplICogMC45LCAtcC5zaXplICogMC4zMiwgcC5zaXplICogMS44LCBwLnNpemUgKiAwLjY0LCAxMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgICAgICBjdHgubGluZVdpZHRoID0gMztcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgLy8gRGVuc2UgYm91bmRhcnkgYnVzaFxuICAgICAgICBjdHguZmlsbFN0eWxlID0gYmlvbWUuaWQgPT09ICdkZXNlcnQnID8gJyM3QTdBNDInIDogYmlvbWUuaWQgPT09ICdzbm93JyA/ICcjNTg3MDVDJyA6ICcjMkY0RjJGJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguYXJjKDAsIDAsIHAuc2l6ZSAqIDAuNzgsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmFyYygtcC5zaXplICogMC40LCBwLnNpemUgKiAwLjIsIHAuc2l6ZSAqIDAuNTUsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmFyYyhwLnNpemUgKiAwLjQsIC1wLnNpemUgKiAwLjIsIHAuc2l6ZSAqIDAuNTUsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9IGJpb21lLmlkID09PSAnZGVzZXJ0JyA/ICcjOTE5MDUwJyA6ICcjNUI3QjNBJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguYXJjKC1wLnNpemUgKiAwLjE1LCAtcC5zaXplICogMC4xNSwgcC5zaXplICogMC40NiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgfVxuICAgICAgY3R4LnJlc3RvcmUoKTtcbiAgICB9XG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd1NhZmVab25lKGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELCByYWRpdXM6IG51bWJlciwgY29sb3JibGluZDogYm9vbGVhbik6IHZvaWQge1xuICAgIGN0eC5zYXZlKCk7XG4gICAgLy8gU3VidGxlIHdhcm0gaGF6YXJkIHNoYWRlIG91dHNpZGUgc2FmZSB6b25lXG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5hcmMoMCwgMCwgQVJFTkFfUkFESVVTICsgNDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguYXJjKDAsIDAsIHJhZGl1cywgMCwgTWF0aC5QSSAqIDIsIHRydWUpO1xuICAgIGN0eC5maWxsU3R5bGUgPSBjb2xvcmJsaW5kID8gJ3JnYmEoMjI0LCAxNjAsIDQ4LCAwLjIyKScgOiAncmdiYSgxNzgsIDU4LCA0NiwgMC4yMiknO1xuICAgIGN0eC5maWxsKCk7XG5cbiAgICAvLyBDcmlzcCBlYXJ0aHkgZGFzaGVkIHJpbmcgKG5vIGdsb3cpXG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGN0eC5hcmMoMCwgMCwgcmFkaXVzLCAwLCBNYXRoLlBJICogMik7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gY29sb3JibGluZCA/IFBBTEVUVEUuYWNjZW50QW1iZXIgOiBQQUxFVFRFLndhcm5pbmdSZWQ7XG4gICAgY3R4LmxpbmVXaWR0aCA9IDY7XG4gICAgY3R4LnNldExpbmVEYXNoKFsyMiwgMTRdKTtcbiAgICBjdHguc3Ryb2tlKCk7XG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd0hvbGVzKFxuICAgIGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELFxuICAgIHNwb3RzOiBIaWRpbmdTcG90W10sXG4gICAgbWluWDogbnVtYmVyLFxuICAgIG1heFg6IG51bWJlcixcbiAgICBtaW5ZOiBudW1iZXIsXG4gICAgbWF4WTogbnVtYmVyXG4gICk6IHZvaWQge1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc3BvdHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGggPSBzcG90c1tpXTtcbiAgICAgIGlmIChoLnR5cGUgIT09ICdob2xlJykgY29udGludWU7XG4gICAgICBpZiAoaC54IDwgbWluWCAtIGgucmFkaXVzIHx8IGgueCA+IG1heFggKyBoLnJhZGl1cyB8fCBoLnkgPCBtaW5ZIC0gaC5yYWRpdXMgfHwgaC55ID4gbWF4WSArIGgucmFkaXVzKSBjb250aW51ZTtcblxuICAgICAgY3R4LnNhdmUoKTtcbiAgICAgIGN0eC50cmFuc2xhdGUoaC54LCBoLnkpO1xuICAgICAgY3R4LnJvdGF0ZShoLnJvdGF0aW9uKTtcblxuICAgICAgLy8gUmFpc2VkIGRpcnQgbW91bmQgcmltXG4gICAgICBjdHguZmlsbFN0eWxlID0gJyM4RjZBNDcnO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmVsbGlwc2UoMCwgMCwgaC5yYWRpdXMgKiAxLjE1LCBoLnJhZGl1cyAqIDAuOTIsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICAgIGN0eC5saW5lV2lkdGggPSAyLjU7XG4gICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgIC8vIERlZXAgd2FybSBiYXJrLWJyb3duIGJ1cnJvdyBvcGVuaW5nXG4gICAgICBjdHguZmlsbFN0eWxlID0gJyMzMzI0MTknO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmVsbGlwc2UoMCwgMiwgaC5yYWRpdXMgKiAwLjc4LCBoLnJhZGl1cyAqIDAuNjIsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzI0MTkxMSc7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguZWxsaXBzZSgyLCA0LCBoLnJhZGl1cyAqIDAuNTIsIGgucmFkaXVzICogMC40LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguZmlsbCgpO1xuICAgICAgY3R4LnJlc3RvcmUoKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGRyYXdCdXNoZXMoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgc3BvdHM6IEhpZGluZ1Nwb3RbXSxcbiAgICBiaW9tZTogQmlvbWVEZWYsXG4gICAgdGltZTogbnVtYmVyLFxuICAgIG1pblg6IG51bWJlcixcbiAgICBtYXhYOiBudW1iZXIsXG4gICAgbWluWTogbnVtYmVyLFxuICAgIG1heFk6IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjb25zdCBkYXJrTGVhZiA9IGJpb21lLmlkID09PSAnZGVzZXJ0JyA/ICcjNkQ3MDM5JyA6IGJpb21lLmlkID09PSAnc25vdycgPyAnIzRGNjk1NCcgOiAnIzJGNEYyRic7XG4gICAgY29uc3QgbWlkTGVhZiA9IGJpb21lLmlkID09PSAnZGVzZXJ0JyA/ICcjOEM4RTRCJyA6IGJpb21lLmlkID09PSAnc25vdycgPyAnIzZFOEE3MycgOiAnIzVCN0IzQSc7XG4gICAgY29uc3QgbGlnaHRMZWFmID0gYmlvbWUuaWQgPT09ICdkZXNlcnQnID8gJyNCMEFCNjgnIDogYmlvbWUuaWQgPT09ICdzbm93JyA/ICcjQTRCQUE4JyA6ICcjN0E5OTUyJztcblxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc3BvdHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGggPSBzcG90c1tpXTtcbiAgICAgIGlmIChoLnR5cGUgIT09ICdidXNoJykgY29udGludWU7XG4gICAgICBpZiAoaC54IDwgbWluWCAtIGgucmFkaXVzIC0gMjAgfHwgaC54ID4gbWF4WCArIGgucmFkaXVzICsgMjAgfHwgaC55IDwgbWluWSAtIGgucmFkaXVzIC0gMjAgfHwgaC55ID4gbWF4WSArIGgucmFkaXVzICsgMjApIGNvbnRpbnVlO1xuXG4gICAgICBjb25zdCBzd2F5ID0gTWF0aC5zaW4odGltZSAqIDEuNCArIGguc2VlZCkgKiAyLjI7XG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4LnRyYW5zbGF0ZShoLnggKyBzd2F5LCBoLnkpO1xuXG4gICAgICAvLyBHcm91bmQgY2FzdCBzaGFkb3dcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSg3NCwgNTQsIDM4LCAwLjMwKSc7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguYXJjKDgsIDEwLCBoLnJhZGl1cyAqIDAuOTgsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgIC8vIExheWVyZWQgbGVhZnkgY2Fub3B5XG4gICAgICBjdHguZmlsbFN0eWxlID0gZGFya0xlYWY7XG4gICAgICBmb3IgKGxldCBrID0gMDsgayA8IDY7IGsrKykge1xuICAgICAgICBjb25zdCBhID0gaC5yb3RhdGlvbiArIChrICogTWF0aC5QSSAqIDIpIC8gNjtcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguYXJjKE1hdGguY29zKGEpICogaC5yYWRpdXMgKiAwLjQyLCBNYXRoLnNpbihhKSAqIGgucmFkaXVzICogMC40MiwgaC5yYWRpdXMgKiAwLjU2LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICB9XG5cbiAgICAgIGN0eC5maWxsU3R5bGUgPSBtaWRMZWFmO1xuICAgICAgZm9yIChsZXQgayA9IDA7IGsgPCA1OyBrKyspIHtcbiAgICAgICAgY29uc3QgYSA9IGgucm90YXRpb24gKyAwLjQgKyAoayAqIE1hdGguUEkgKiAyKSAvIDU7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmFyYyhNYXRoLmNvcyhhKSAqIGgucmFkaXVzICogMC4yOCwgTWF0aC5zaW4oYSkgKiBoLnJhZGl1cyAqIDAuMjgsIGgucmFkaXVzICogMC40NCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgfVxuXG4gICAgICAvLyBTdW5saXQgdXBwZXItbGVmdCBjcm93blxuICAgICAgY3R4LmZpbGxTdHlsZSA9IGxpZ2h0TGVhZjtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5hcmMoLWgucmFkaXVzICogMC4yLCAtaC5yYWRpdXMgKiAwLjIsIGgucmFkaXVzICogMC4zNCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGwoKTtcblxuICAgICAgLy8gU3VidGxlIGJhcmsgb3V0bGluZVxuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoNzQsIDU0LCAzOCwgMC40KSc7XG4gICAgICBjdHgubGluZVdpZHRoID0gMjtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5hcmMoMCwgMCwgaC5yYWRpdXMgKiAwLjkyLCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgIGN0eC5yZXN0b3JlKCk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBkcmF3UHJleShcbiAgICBjdHg6IENhbnZhc1JlbmRlcmluZ0NvbnRleHQyRCxcbiAgICBzdGF0ZTogUmVuZGVyQ29udGV4dFN0YXRlLFxuICAgIG1pblg6IG51bWJlcixcbiAgICBtYXhYOiBudW1iZXIsXG4gICAgbWluWTogbnVtYmVyLFxuICAgIG1heFk6IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjb25zdCBpdGVtcyA9IHN0YXRlLmZvb2RQb29sLml0ZW1zO1xuICAgIGNvbnN0IHQgPSBzdGF0ZS50aW1lO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBpdGVtcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgZiA9IGl0ZW1zW2ldO1xuICAgICAgaWYgKCFmLmFjdGl2ZSkgY29udGludWU7XG4gICAgICBpZiAoZi54IDwgbWluWCB8fCBmLnggPiBtYXhYIHx8IGYueSA8IG1pblkgfHwgZi55ID4gbWF4WSkgY29udGludWU7XG4gICAgICB0aGlzLmRyYXdTaW5nbGVQcmV5KGN0eCwgZiwgdCk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBkcmF3U2luZ2xlUHJleShjdHg6IENhbnZhc1JlbmRlcmluZ0NvbnRleHQyRCwgZjogRm9vZFBlbGxldCwgdDogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgciA9IGYucmFkaXVzO1xuICAgIGNvbnN0IHdpZ2dsZSA9IE1hdGguc2luKHQgKiA0LjIgKyBmLnB1bHNlUGhhc2UpO1xuXG4gICAgY3R4LnNhdmUoKTtcbiAgICBjdHgudHJhbnNsYXRlKGYueCwgZi55KTtcblxuICAgIC8vIENvbnNpc3RlbnQgY2FzdCBzaGFkb3dcbiAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoNzQsIDU0LCAzOCwgMC4yOCknO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguZWxsaXBzZSgyLjUsIDMuNSwgciAqIDEuMDUsIHIgKiAwLjc4LCBmLmhlYWRpbmcsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguZmlsbCgpO1xuXG4gICAgY3R4LnJvdGF0ZShmLmhlYWRpbmcgKyB3aWdnbGUgKiAwLjEyKTtcblxuICAgIHN3aXRjaCAoZi5wcmV5VHlwZSkge1xuICAgICAgY2FzZSAnbW91c2UnOiB7XG4gICAgICAgIC8vIFRhaWxcbiAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gJyNCODlCOEMnO1xuICAgICAgICBjdHgubGluZVdpZHRoID0gMS44O1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5tb3ZlVG8oLXIgKiAwLjgsIDApO1xuICAgICAgICBjdHgucXVhZHJhdGljQ3VydmVUbygtciAqIDEuNCwgd2lnZ2xlICogNCwgLXIgKiAxLjksIC13aWdnbGUgKiAzKTtcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICAvLyBCb2R5XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzlDOEQ3Qic7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoMCwgMCwgciAqIDEuMCwgciAqIDAuNjgsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5iYXJrQnJvd247XG4gICAgICAgIGN0eC5saW5lV2lkdGggPSAxLjQ7XG4gICAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgICAgLy8gRWFyc1xuICAgICAgICBjdHguZmlsbFN0eWxlID0gJyNDOUE4OTYnO1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5hcmMociAqIDAuMzUsIC1yICogMC41NSwgciAqIDAuMzQsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmFyYyhyICogMC4zNSwgciAqIDAuNTUsIHIgKiAwLjM0LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIC8vIE5vc2VcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjNEEzNjI2JztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguYXJjKHIgKiAwLjk1LCAwLCAxLjgsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGNhc2UgJ2Zyb2cnOiB7XG4gICAgICAgIGNvbnN0IGhvcCA9IE1hdGgubWF4KDAsIHdpZ2dsZSkgKiAxLjY7XG4gICAgICAgIGN0eC5zY2FsZSgxICsgaG9wICogMC4wNiwgMSAtIGhvcCAqIDAuMDQpO1xuICAgICAgICAvLyBCYWNrIGxlZ3NcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjNDY2NjJEJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZSgtciAqIDAuNDUsIC1yICogMC43MiwgciAqIDAuNSwgciAqIDAuMjgsIC0wLjUsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoLXIgKiAwLjQ1LCByICogMC43MiwgciAqIDAuNSwgciAqIDAuMjgsIDAuNSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICAvLyBCb2R5XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzVCN0IzQSc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoMCwgMCwgciAqIDAuOTIsIHIgKiAwLjc0LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIGN0eC5zdHJva2VTdHlsZSA9ICcjMkY0RjJGJztcbiAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuNDtcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICAvLyBFeWVzXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAnI0UwQTAzMCc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmFyYyhyICogMC41NSwgLXIgKiAwLjQyLCByICogMC4yNCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguYXJjKHIgKiAwLjU1LCByICogMC40MiwgciAqIDAuMjQsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGNhc2UgJ2VnZyc6IHtcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9IFBBTEVUVEUuYm9uZVdoaXRlO1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5lbGxpcHNlKDAsIDAsIHIgKiAwLjk1LCByICogMC43MiwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICBjdHguc3Ryb2tlU3R5bGUgPSAnIzhDN0E1Qic7XG4gICAgICAgIGN0eC5saW5lV2lkdGggPSAxLjU7XG4gICAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgICAgLy8gTmF0dXJhbCBzcGVja2xlc1xuICAgICAgICBjdHguZmlsbFN0eWxlID0gJyNBODY0M0MnO1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5hcmMoLXIgKiAwLjI1LCAtciAqIDAuMTUsIDEuOCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguYXJjKHIgKiAwLjIsIHIgKiAwLjIsIDEuNSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguYXJjKHIgKiAwLjA1LCAtciAqIDAuMjgsIDEuMywgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnYmlyZCc6IHtcbiAgICAgICAgY29uc3QgZmxhcCA9IE1hdGguc2luKHQgKiA5ICsgZi5wdWxzZVBoYXNlKSAqIDAuMzU7XG4gICAgICAgIC8vIFdpbmdzXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzhDNTIzMCc7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoLXIgKiAwLjEsIC1yICogKDAuNzIgKyBmbGFwICogMC4yNSksIHIgKiAwLjU1LCByICogMC4zMiwgLTAuMzUsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoLXIgKiAwLjEsIHIgKiAoMC43MiArIGZsYXAgKiAwLjI1KSwgciAqIDAuNTUsIHIgKiAwLjMyLCAwLjM1LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIC8vIEJvZHlcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjQTg2NDNDJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZSgwLCAwLCByICogMC44OCwgciAqIDAuNTYsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5iYXJrQnJvd247XG4gICAgICAgIGN0eC5saW5lV2lkdGggPSAxLjM7XG4gICAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgICAgLy8gQmVha1xuICAgICAgICBjdHguZmlsbFN0eWxlID0gUEFMRVRURS5hY2NlbnRBbWJlcjtcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHgubW92ZVRvKHIgKiAwLjgyLCAtMi41KTtcbiAgICAgICAgY3R4LmxpbmVUbyhyICogMS4yOCwgMCk7XG4gICAgICAgIGN0eC5saW5lVG8ociAqIDAuODIsIDIuNSk7XG4gICAgICAgIGN0eC5jbG9zZVBhdGgoKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGNhc2UgJ2ZydWl0Jzoge1xuICAgICAgICAvLyBSaXBlIHdpbGQgYmVycnkvZmlnXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLndhcm5pbmdSZWQ7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmFyYygwLCAwLCByICogMC44NSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICBjdHguc3Ryb2tlU3R5bGUgPSBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuNDtcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICAvLyBTbWFsbCBsZWFmXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLm1vc3M7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UociAqIDAuNTUsIC1yICogMC41NSwgciAqIDAuNDIsIHIgKiAwLjIyLCAtMC42LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIC8vIFN1bmxpdCBoaWdobGlnaHRcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICdyZ2JhKDI0MiwgMjM1LCAyMjEsIDAuNDUpJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguYXJjKC1yICogMC4yOCwgLXIgKiAwLjI2LCByICogMC4yMiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cblxuICAgICAgY2FzZSAnZ29sZGVuX3ByZXknOiB7XG4gICAgICAgIC8vIFJhcmUgR29sZGVuIFNjYXJhYiAvIE1vbmFyY2ggYm9udXMgcHJleSAod2FybSBhbWJlciwgbm8gbmVvbiEpXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmFjY2VudEFtYmVyO1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5lbGxpcHNlKDAsIDAsIHIgKiAxLjA1LCByICogMC43OCwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICBjdHguc3Ryb2tlU3R5bGUgPSBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDI7XG4gICAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgICAgLy8gV2luZyBzZWFtICsgc3VubGl0IGJvbmUgaGlnaGxpZ2h0XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4Lm1vdmVUbygtciAqIDAuOCwgMCk7XG4gICAgICAgIGN0eC5saW5lVG8ociAqIDAuODUsIDApO1xuICAgICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmJvbmVXaGl0ZTtcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZSgtciAqIDAuMiwgLXIgKiAwLjI4LCByICogMC4zNiwgciAqIDAuMTYsIC0wLjIsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG5cbiAgICAgIGRlZmF1bHQ6IHtcbiAgICAgICAgLy8gSW5zZWN0IC8gYmVldGxlXG4gICAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzRFNkIzMic7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoMCwgMCwgciAqIDAuODYsIHIgKiAwLjU4LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgICAgICBjdHgubGluZVdpZHRoID0gMS4yO1xuICAgICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICAgIC8vIFdpbmcgYnV6elxuICAgICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoMjQyLCAyMzUsIDIyMSwgMC41NSknO1xuICAgICAgICBjb25zdCBidXp6ID0gTWF0aC5zaW4odCAqIDE4ICsgZi5wdWxzZVBoYXNlKSAqIDAuMjtcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZSgtMSwgLXIgKiAwLjU1LCByICogMC40NSwgciAqIDAuMiwgLTAuNCArIGJ1enosIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmVsbGlwc2UoLTEsIHIgKiAwLjU1LCByICogMC40NSwgciAqIDAuMiwgMC40IC0gYnV6eiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cbiAgICB9XG5cbiAgICBjdHgucmVzdG9yZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBkcmF3UG93ZXJVcHMoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgc3RhdGU6IFJlbmRlckNvbnRleHRTdGF0ZSxcbiAgICBtaW5YOiBudW1iZXIsXG4gICAgbWF4WDogbnVtYmVyLFxuICAgIG1pblk6IG51bWJlcixcbiAgICBtYXhZOiBudW1iZXJcbiAgKTogdm9pZCB7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzdGF0ZS5wb3dlclVwcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgcCA9IHN0YXRlLnBvd2VyVXBzW2ldO1xuICAgICAgaWYgKHAueCA8IG1pblggfHwgcC54ID4gbWF4WCB8fCBwLnkgPCBtaW5ZIHx8IHAueSA+IG1heFkpIGNvbnRpbnVlO1xuICAgICAgY29uc3QgaW5mbyA9IFBPV0VSVVBfSU5GT1twLnR5cGVdO1xuICAgICAgY29uc3QgciA9IHAucmFkaXVzO1xuXG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4LnRyYW5zbGF0ZShwLngsIHAueSk7XG5cbiAgICAgIC8vIENhc3Qgc2hhZG93XG4gICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoNzQsIDU0LCAzOCwgMC4zMCknO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmFyYyg0LCA1LCByICsgMSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGwoKTtcblxuICAgICAgLy8gQ2h1bmt5IGNhcnZlZCBwYXJjaG1lbnQvd29vZCBtZWRhbGxpb24gKG5vIG5lb24gZ2xvdyEpXG4gICAgICBjdHguZmlsbFN0eWxlID0gUEFMRVRURS5ib25lV2hpdGU7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguYXJjKDAsIDAsIHIsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgICBjdHgubGluZVdpZHRoID0gMy4yO1xuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5iYXJrQnJvd247XG4gICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgIC8vIENvbG9yZWQgaW5uZXIgcmluZ1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmFyYygwLCAwLCByIC0gNCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IGluZm8uY29sb3I7XG4gICAgICBjdHguZmlsbCgpO1xuXG4gICAgICAvLyBIYW5kLWRyYXduIHZlY3RvciBzeW1ib2wgaW5zaWRlIG1lZGFsbGlvblxuICAgICAgdGhpcy5kcmF3UG93ZXJVcEdseXBoKGN0eCwgcC50eXBlLCByICogMC40OCk7XG5cbiAgICAgIGN0eC5yZXN0b3JlKCk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBkcmF3UG93ZXJVcEdseXBoKGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELCB0eXBlOiBQb3dlclVwVHlwZSwgczogbnVtYmVyKTogdm9pZCB7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5ib25lV2hpdGU7XG4gICAgY3R4LmZpbGxTdHlsZSA9IFBBTEVUVEUuYm9uZVdoaXRlO1xuICAgIGN0eC5saW5lV2lkdGggPSAyLjI7XG4gICAgY3R4LmxpbmVDYXAgPSAncm91bmQnO1xuICAgIGN0eC5saW5lSm9pbiA9ICdyb3VuZCc7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuXG4gICAgaWYgKHR5cGUgPT09ICdzaGllbGQnKSB7XG4gICAgICBjdHgubW92ZVRvKDAsIC1zKTtcbiAgICAgIGN0eC5saW5lVG8ocyAqIDAuODUsIC1zICogMC41NSk7XG4gICAgICBjdHgubGluZVRvKHMgKiAwLjcyLCBzICogMC4zNSk7XG4gICAgICBjdHgubGluZVRvKDAsIHMpO1xuICAgICAgY3R4LmxpbmVUbygtcyAqIDAuNzIsIHMgKiAwLjM1KTtcbiAgICAgIGN0eC5saW5lVG8oLXMgKiAwLjg1LCAtcyAqIDAuNTUpO1xuICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgIH0gZWxzZSBpZiAodHlwZSA9PT0gJ3NwZWVkJykge1xuICAgICAgY3R4Lm1vdmVUbyhzICogMC4yLCAtcyk7XG4gICAgICBjdHgubGluZVRvKC1zICogMC42LCBzICogMC4xKTtcbiAgICAgIGN0eC5saW5lVG8oMCwgcyAqIDAuMSk7XG4gICAgICBjdHgubGluZVRvKC1zICogMC4yLCBzKTtcbiAgICAgIGN0eC5saW5lVG8ocyAqIDAuNjUsIC1zICogMC4xKTtcbiAgICAgIGN0eC5saW5lVG8oMCwgLXMgKiAwLjEpO1xuICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICB9IGVsc2UgaWYgKHR5cGUgPT09ICdtYWduZXQnKSB7XG4gICAgICBjdHguYXJjKDAsIHMgKiAwLjEsIHMgKiAwLjY1LCAwLCBNYXRoLlBJLCBmYWxzZSk7XG4gICAgICBjdHgubW92ZVRvKC1zICogMC42NSwgcyAqIDAuMSk7XG4gICAgICBjdHgubGluZVRvKC1zICogMC42NSwgLXMgKiAwLjc1KTtcbiAgICAgIGN0eC5tb3ZlVG8ocyAqIDAuNjUsIHMgKiAwLjEpO1xuICAgICAgY3R4LmxpbmVUbyhzICogMC42NSwgLXMgKiAwLjc1KTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICB9IGVsc2UgaWYgKHR5cGUgPT09ICdjYW1vdWZsYWdlJykge1xuICAgICAgY3R4Lm1vdmVUbygtcyAqIDAuNywgcyAqIDAuNyk7XG4gICAgICBjdHgucXVhZHJhdGljQ3VydmVUbygtcyAqIDAuNywgLXMgKiAwLjcsIHMgKiAwLjc1LCAtcyAqIDAuNzUpO1xuICAgICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8ocyAqIDAuNywgcyAqIDAuNywgLXMgKiAwLjcsIHMgKiAwLjcpO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgIH0gZWxzZSBpZiAodHlwZSA9PT0gJ2RvdWJsZScpIHtcbiAgICAgIGN0eC5mb250ID0gJzcwMCAxMnB4IFZhcmVsYVJvdW5kLCBzYW5zLXNlcmlmJztcbiAgICAgIGN0eC50ZXh0QWxpZ24gPSAnY2VudGVyJztcbiAgICAgIGN0eC50ZXh0QmFzZWxpbmUgPSAnbWlkZGxlJztcbiAgICAgIGN0eC5maWxsVGV4dCgnMlgnLCAwLCAxKTtcbiAgICB9IGVsc2Uge1xuICAgICAgLy8gZ2hvc3QgLyBtaXN0IHNsaXBcbiAgICAgIGN0eC5hcmMoMCwgLXMgKiAwLjE1LCBzICogMC42NSwgTWF0aC5QSSwgMCk7XG4gICAgICBjdHgubGluZVRvKHMgKiAwLjY1LCBzICogMC43NSk7XG4gICAgICBjdHgubGluZVRvKC1zICogMC42NSwgcyAqIDAuNzUpO1xuICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgZHJhd1Zlbm9tUHJvamVjdGlsZXMoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgcHJvamVjdGlsZXM6IFZlbm9tUHJvamVjdGlsZVtdLFxuICAgIGNvbG9yYmxpbmQ6IGJvb2xlYW4sXG4gICAgbWluWDogbnVtYmVyLFxuICAgIG1heFg6IG51bWJlcixcbiAgICBtaW5ZOiBudW1iZXIsXG4gICAgbWF4WTogbnVtYmVyXG4gICk6IHZvaWQge1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcHJvamVjdGlsZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHYgPSBwcm9qZWN0aWxlc1tpXTtcbiAgICAgIGlmICh2LnggPCBtaW5YIHx8IHYueCA+IG1heFggfHwgdi55IDwgbWluWSB8fCB2LnkgPiBtYXhZKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGFuZyA9IE1hdGguYXRhbjIodi52eSwgdi52eCk7XG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4LnRyYW5zbGF0ZSh2LngsIHYueSk7XG4gICAgICBjdHgucm90YXRlKGFuZyk7XG5cbiAgICAgIC8vIENhc3Qgc2hhZG93XG4gICAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoNzQsIDU0LCAzOCwgMC4yNSknO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmVsbGlwc2UoMiwgNCwgdi5yYWRpdXMgKiAxLjQsIHYucmFkaXVzICogMC43LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguZmlsbCgpO1xuXG4gICAgICAvLyBPcmdhbmljIHZlbm9tIGRyb3BsZXRcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBjb2xvcmJsaW5kID8gUEFMRVRURS5hY2NlbnRBbWJlciA6ICcjNkI4RTIzJztcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5tb3ZlVG8odi5yYWRpdXMgKiAxLjUsIDApO1xuICAgICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oMCwgLXYucmFkaXVzICogMS4xLCAtdi5yYWRpdXMgKiAxLjQsIDApO1xuICAgICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oMCwgdi5yYWRpdXMgKiAxLjEsIHYucmFkaXVzICogMS41LCAwKTtcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICAgIGN0eC5saW5lV2lkdGggPSAxLjY7XG4gICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmJvbmVXaGl0ZTtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5hcmModi5yYWRpdXMgKiAwLjM1LCAtdi5yYWRpdXMgKiAwLjI1LCB2LnJhZGl1cyAqIDAuMjYsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgICBjdHgucmVzdG9yZSgpO1xuICAgIH1cbiAgfVxuXG4gIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbiAgLy8gUkVBTElTVElDIENPTlRJTlVPVVMgQ0FUTVVMTC1ST00gU1BMSU5FIFNOQUtFIFJFTkRFUkVSXG4gIC8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cblxuICBwcml2YXRlIGJ1aWxkU3BsaW5lU2FtcGxlcyh3b3JtOiBXb3JtLCBxdWFsaXR5OiBRdWFsaXR5TGV2ZWwsIGlzTmVhcjogYm9vbGVhbik6IFNwaW5lU2FtcGxlW10ge1xuICAgIGNvbnN0IHNlZ3MgPSB3b3JtLnNlZ21lbnRzO1xuICAgIGNvbnN0IG4gPSBzZWdzLmxlbmd0aDtcbiAgICBjb25zdCBvdXQgPSB0aGlzLnNwaW5lQnVmO1xuICAgIG91dC5sZW5ndGggPSAwO1xuICAgIGlmIChuIDwgMikgcmV0dXJuIG91dDtcblxuICAgIC8vIExPRDogZmV3ZXIgc3ViZGl2aXNpb25zIGZvciBmYXItb2ZmIHNuYWtlcyBvciBsb3dlciBxdWFsaXR5XG4gICAgY29uc3Qgc3ViRGl2ID0gIWlzTmVhciB8fCBxdWFsaXR5ID09PSAnbG93JyA/IDEgOiBxdWFsaXR5ID09PSAnbWVkaXVtJyA/IDEgOiAyO1xuICAgIGNvbnN0IHN0ZXBTZWcgPSAhaXNOZWFyICYmIG4gPiAzNiA/IDIgOiAxO1xuICAgIGNvbnN0IGJhc2VSID0gd29ybS5yYWRpdXM7XG4gICAgY29uc3Qgc2xpdGhlckFtcCA9ICh3b3JtLmlzQm9vc3RpbmcgPyAwLjM0IDogMC4xOSkgKiBiYXNlUjtcblxuICAgIGNvbnN0IHJhd1B0cyA9IHRoaXMucmF3UHRzQnVmO1xuICAgIHJhd1B0cy5sZW5ndGggPSAwO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBuIC0gMTsgaSArPSBzdGVwU2VnKSB7XG4gICAgICBjb25zdCBwMCA9IHNlZ3NbTWF0aC5tYXgoMCwgaSAtIHN0ZXBTZWcpXTtcbiAgICAgIGNvbnN0IHAxID0gc2Vnc1tpXTtcbiAgICAgIGNvbnN0IHAyID0gc2Vnc1tNYXRoLm1pbihuIC0gMSwgaSArIHN0ZXBTZWcpXTtcbiAgICAgIGNvbnN0IHAzID0gc2Vnc1tNYXRoLm1pbihuIC0gMSwgaSArIHN0ZXBTZWcgKiAyKV07XG5cbiAgICAgIGZvciAobGV0IHMgPSAwOyBzIDwgc3ViRGl2OyBzKyspIHtcbiAgICAgICAgY29uc3QgdSA9IHMgLyBzdWJEaXY7XG4gICAgICAgIGNvbnN0IHUyID0gdSAqIHU7XG4gICAgICAgIGNvbnN0IHUzID0gdTIgKiB1O1xuXG4gICAgICAgIC8vIENhdG11bGwtUm9tIHNwbGluZSBpbnRlcnBvbGF0aW9uXG4gICAgICAgIGNvbnN0IHggPVxuICAgICAgICAgIDAuNSAqXG4gICAgICAgICAgKDIgKiBwMS54ICtcbiAgICAgICAgICAgICgtcDAueCArIHAyLngpICogdSArXG4gICAgICAgICAgICAoMiAqIHAwLnggLSA1ICogcDEueCArIDQgKiBwMi54IC0gcDMueCkgKiB1MiArXG4gICAgICAgICAgICAoLXAwLnggKyAzICogcDEueCAtIDMgKiBwMi54ICsgcDMueCkgKiB1Myk7XG4gICAgICAgIGNvbnN0IHkgPVxuICAgICAgICAgIDAuNSAqXG4gICAgICAgICAgKDIgKiBwMS55ICtcbiAgICAgICAgICAgICgtcDAueSArIHAyLnkpICogdSArXG4gICAgICAgICAgICAoMiAqIHAwLnkgLSA1ICogcDEueSArIDQgKiBwMi55IC0gcDMueSkgKiB1MiArXG4gICAgICAgICAgICAoLXAwLnkgKyAzICogcDEueSAtIDMgKiBwMi55ICsgcDMueSkgKiB1Myk7XG5cbiAgICAgICAgY29uc3QgdCA9IChpICsgdSAqIHN0ZXBTZWcpIC8gKG4gLSAxKTtcbiAgICAgICAgcmF3UHRzLnB1c2goeyB4LCB5LCB0IH0pO1xuICAgICAgfVxuICAgIH1cbiAgICByYXdQdHMucHVzaCh7IHg6IHNlZ3NbbiAtIDFdLngsIHk6IHNlZ3NbbiAtIDFdLnksIHQ6IDEgfSk7XG5cbiAgICAvLyBBcHBseSBzbW9vdGggUy1zaGFwZWQgc2xpdGhlciB3YXZlIHBlcnBlbmRpY3VsYXIgdG8gc3BpbmVcbiAgICBjb25zdCBtID0gcmF3UHRzLmxlbmd0aDtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IG07IGkrKykge1xuICAgICAgY29uc3QgcHJldiA9IHJhd1B0c1tNYXRoLm1heCgwLCBpIC0gMSldO1xuICAgICAgY29uc3QgbmV4dCA9IHJhd1B0c1tNYXRoLm1pbihtIC0gMSwgaSArIDEpXTtcbiAgICAgIGxldCB0eCA9IHByZXYueCAtIG5leHQueDsgLy8gcG9pbnRzIHRvd2FyZCBoZWFkXG4gICAgICBsZXQgdHkgPSBwcmV2LnkgLSBuZXh0Lnk7XG4gICAgICBjb25zdCBsZW4gPSBNYXRoLmh5cG90KHR4LCB0eSkgfHwgMTtcbiAgICAgIHR4IC89IGxlbjtcbiAgICAgIHR5IC89IGxlbjtcbiAgICAgIGNvbnN0IG54ID0gLXR5O1xuICAgICAgY29uc3QgbnkgPSB0eDtcblxuICAgICAgY29uc3QgdCA9IHJhd1B0c1tpXS50O1xuICAgICAgLy8gRmFkZSBsYXRlcmFsIHdhdmUgbmVhciBoZWFkICh0IDwgMC4wOCkgc28gaGVhZCBzdGVlcmluZyBzdGF5cyByYXpvci1hY2N1cmF0ZVxuICAgICAgY29uc3QgZW52ZWxvcGUgPSBNYXRoLm1pbigxLCB0ICogMTEpICogKDEgLSB0ICogMC4zKTtcbiAgICAgIGNvbnN0IHdhdmUgPSBNYXRoLnNpbih3b3JtLndpZ2dsZVBoYXNlIC0gdCAqIE1hdGgubWF4KDcsIG4gKiAwLjM0KSkgKiBzbGl0aGVyQW1wICogZW52ZWxvcGU7XG5cbiAgICAgIGNvbnN0IHN4ID0gcmF3UHRzW2ldLnggKyBueCAqIHdhdmU7XG4gICAgICBjb25zdCBzeSA9IHJhd1B0c1tpXS55ICsgbnkgKiB3YXZlO1xuICAgICAgY29uc3QgciA9IGJhc2VSICogd29ybS53aWR0aEF0KHQpO1xuXG4gICAgICBvdXQucHVzaCh7IHg6IHN4LCB5OiBzeSwgbngsIG55LCB0eCwgdHksIHIsIHQsIGN1cnY6IDAgfSk7XG4gICAgfVxuXG4gICAgLy8gUmVjb21wdXRlIG5vcm1hbHMgJiBsb2NhbCBjdXJ2YXR1cmUgYWZ0ZXIgc2xpdGhlciB3YXZlXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBtOyBpKyspIHtcbiAgICAgIGNvbnN0IHByZXYgPSBvdXRbTWF0aC5tYXgoMCwgaSAtIDEpXTtcbiAgICAgIGNvbnN0IG5leHQgPSBvdXRbTWF0aC5taW4obSAtIDEsIGkgKyAxKV07XG4gICAgICBsZXQgdHggPSBwcmV2LnggLSBuZXh0Lng7XG4gICAgICBsZXQgdHkgPSBwcmV2LnkgLSBuZXh0Lnk7XG4gICAgICBjb25zdCBsZW4gPSBNYXRoLmh5cG90KHR4LCB0eSkgfHwgMTtcbiAgICAgIHR4IC89IGxlbjtcbiAgICAgIHR5IC89IGxlbjtcbiAgICAgIG91dFtpXS50eCA9IHR4O1xuICAgICAgb3V0W2ldLnR5ID0gdHk7XG4gICAgICBvdXRbaV0ubnggPSAtdHk7XG4gICAgICBvdXRbaV0ubnkgPSB0eDtcblxuICAgICAgaWYgKGkgPiAwICYmIGkgPCBtIC0gMSkge1xuICAgICAgICBjb25zdCBheCA9IG91dFtpIC0gMV0ueCAtIG91dFtpXS54O1xuICAgICAgICBjb25zdCBheSA9IG91dFtpIC0gMV0ueSAtIG91dFtpXS55O1xuICAgICAgICBjb25zdCBieCA9IG91dFtpXS54IC0gb3V0W2kgKyAxXS54O1xuICAgICAgICBjb25zdCBieSA9IG91dFtpXS55IC0gb3V0W2kgKyAxXS55O1xuICAgICAgICBjb25zdCBjcm9zcyA9IGF4ICogYnkgLSBheSAqIGJ4O1xuICAgICAgICBjb25zdCBkZW5vbSA9IChNYXRoLmh5cG90KGF4LCBheSkgKiBNYXRoLmh5cG90KGJ4LCBieSkpIHx8IDE7XG4gICAgICAgIG91dFtpXS5jdXJ2ID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIChjcm9zcyAvIGRlbm9tKSAqIDMuNSkpO1xuICAgICAgfVxuICAgIH1cblxuICAgIHJldHVybiBvdXQ7XG4gIH1cblxuICBwcml2YXRlIGRyYXdSZWFsaXN0aWNTbmFrZShcbiAgICBjdHg6IENhbnZhc1JlbmRlcmluZ0NvbnRleHQyRCxcbiAgICB3b3JtOiBXb3JtLFxuICAgIHN0YXRlOiBSZW5kZXJDb250ZXh0U3RhdGUsXG4gICAgaXNMZWFkZXI6IGJvb2xlYW4sXG4gICAgbWluWDogbnVtYmVyLFxuICAgIG1heFg6IG51bWJlcixcbiAgICBtaW5ZOiBudW1iZXIsXG4gICAgbWF4WTogbnVtYmVyXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IHNlZ3MgPSB3b3JtLnNlZ21lbnRzO1xuICAgIGlmIChzZWdzLmxlbmd0aCA8IDIpIHJldHVybjtcblxuICAgIC8vIFF1aWNrIGJvdW5kaW5nIGNoZWNrXG4gICAgbGV0IGFueVZpc2libGUgPSBmYWxzZTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHNlZ3MubGVuZ3RoOyBpICs9IDMpIHtcbiAgICAgIGNvbnN0IHMgPSBzZWdzW2ldO1xuICAgICAgaWYgKHMueCA+PSBtaW5YIC0gODAgJiYgcy54IDw9IG1heFggKyA4MCAmJiBzLnkgPj0gbWluWSAtIDgwICYmIHMueSA8PSBtYXhZICsgODApIHtcbiAgICAgICAgYW55VmlzaWJsZSA9IHRydWU7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoIWFueVZpc2libGUpIHJldHVybjtcblxuICAgIGNvbnN0IGRpc3RUb0NhbSA9IE1hdGguaHlwb3Qod29ybS54IC0gc3RhdGUuY2FtWCwgd29ybS55IC0gc3RhdGUuY2FtWSk7XG4gICAgY29uc3QgaXNOZWFyID0gd29ybS5pc1BsYXllciB8fCBkaXN0VG9DYW0gPCA5MjA7XG4gICAgY29uc3QgcHRzID0gdGhpcy5idWlsZFNwbGluZVNhbXBsZXMod29ybSwgc3RhdGUucXVhbGl0eSwgaXNOZWFyKTtcbiAgICBpZiAocHRzLmxlbmd0aCA8IDIpIHJldHVybjtcblxuICAgIGNvbnN0IHNraW4gPSB3b3JtLnNraW47XG4gICAgY29uc3Qgc2tpblRleCA9IHRoaXMudGV4dHVyZXMuZ2V0U2tpblRleHR1cmUoc2tpbi5pZCk7XG4gICAgY29uc3QgaXNHaG9zdCA9IHdvcm0uaGFzUG93ZXJVcCgnZ2hvc3QnKTtcbiAgICBjb25zdCBpc0NhbW8gPSB3b3JtLmhhc1Bvd2VyVXAoJ2NhbW91ZmxhZ2UnKTtcbiAgICBjb25zdCBpc1NoaWVsZCA9IHdvcm0uaGFzUG93ZXJVcCgnc2hpZWxkJyk7XG5cbiAgICBjdHguc2F2ZSgpO1xuXG4gICAgLy8gVHJhbnNwYXJlbmN5IHN0YXRlc1xuICAgIGlmICghd29ybS5hbGl2ZSkge1xuICAgICAgY3R4Lmdsb2JhbEFscGhhID0gTWF0aC5tYXgoMCwgd29ybS5keWluZ1RpbWVyIC8gMC42NSk7XG4gICAgfSBlbHNlIGlmIChpc0NhbW8pIHtcbiAgICAgIGN0eC5nbG9iYWxBbHBoYSA9IHdvcm0uaXNQbGF5ZXIgPyAwLjM4IDogMC4yNDtcbiAgICB9IGVsc2UgaWYgKGlzR2hvc3QpIHtcbiAgICAgIGN0eC5nbG9iYWxBbHBoYSA9IDAuNDU7XG4gICAgfSBlbHNlIGlmICh3b3JtLmludnVsblRpbWVyID4gMCkge1xuICAgICAgY3R4Lmdsb2JhbEFscGhhID0gTWF0aC5mbG9vcihzdGF0ZS50aW1lICogMTIpICUgMiA9PT0gMCA/IDAuOTIgOiAwLjYyO1xuICAgIH1cblxuICAgIC8vIEhlbHBlciB0byBidWlsZCB0aGUgT05FIGNvbnRpbnVvdXMgY2xvc2VkIGJvZHkgb3V0bGluZSBwYXRoXG4gICAgY29uc3QgdHJhY2VCb2R5UGF0aCA9IChveDogbnVtYmVyLCBveTogbnVtYmVyKSA9PiB7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAvLyBMZWZ0IHJhaWwgZnJvbSBoZWFkIHRvIHRhaWxcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcHRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IHAgPSBwdHNbaV07XG4gICAgICAgIGNvbnN0IGx4ID0gcC54ICsgcC5ueCAqIHAuciArIG94O1xuICAgICAgICBjb25zdCBseSA9IHAueSArIHAubnkgKiBwLnIgKyBveTtcbiAgICAgICAgaWYgKGkgPT09IDApIGN0eC5tb3ZlVG8obHgsIGx5KTtcbiAgICAgICAgZWxzZSBjdHgubGluZVRvKGx4LCBseSk7XG4gICAgICB9XG4gICAgICAvLyBQb2ludGVkIHRhaWwgdGlwXG4gICAgICBjb25zdCB0YWlsID0gcHRzW3B0cy5sZW5ndGggLSAxXTtcbiAgICAgIGN0eC5saW5lVG8odGFpbC54IC0gdGFpbC50eCAqIHRhaWwuciAqIDEuNCArIG94LCB0YWlsLnkgLSB0YWlsLnR5ICogdGFpbC5yICogMS40ICsgb3kpO1xuICAgICAgLy8gUmlnaHQgcmFpbCBmcm9tIHRhaWwgYmFjayB0byBoZWFkXG4gICAgICBmb3IgKGxldCBpID0gcHRzLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICAgIGNvbnN0IHAgPSBwdHNbaV07XG4gICAgICAgIGNvbnN0IHJ4ID0gcC54IC0gcC5ueCAqIHAuciArIG94O1xuICAgICAgICBjb25zdCByeSA9IHAueSAtIHAubnkgKiBwLnIgKyBveTtcbiAgICAgICAgY3R4LmxpbmVUbyhyeCwgcnkpO1xuICAgICAgfVxuICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgIH07XG5cbiAgICAvLyAxLiBTb2Z0IGFtYmllbnQtb2NjbHVzaW9uIGNhc3Qgc2hhZG93IHVuZGVybmVhdGggYm9keSAoc3VubGlnaHQgZnJvbSB0b3AtbGVmdClcbiAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoNTgsIDQyLCAyOCwgMC4zMCknO1xuICAgIHRyYWNlQm9keVBhdGgoNSwgNyk7XG4gICAgY3R4LmZpbGwoKTtcblxuICAgIC8vIDIuIEtpbmcgQ29icmEgZmxhcmVkIGhvb2QgYmVoaW5kIHRoZSBoZWFkIHdoZW4gYm9vc3RpbmdcbiAgICBpZiAoc2tpbi5oYXNIb29kICYmIHdvcm0uaG9vZEZsYXJlID4gMC4wNCAmJiBwdHMubGVuZ3RoID4gNCkge1xuICAgICAgdGhpcy5kcmF3Q29icmFIb29kKGN0eCwgd29ybSwgcHRzLCBza2luVGV4LmRvcnNhbCk7XG4gICAgfVxuXG4gICAgLy8gMy4gQ29udGludW91cyBzbmFrZSBib2R5IHNpbGhvdWV0dGUgKyBjbGlwcGVkIHByb2NlZHVyYWwgc2NhbGUgdGV4dHVyZSArIDNEIHR1YmUgc2hhZGluZ1xuICAgIGN0eC5zYXZlKCk7XG4gICAgdHJhY2VCb2R5UGF0aCgwLCAwKTtcbiAgICBjdHguZmlsbFN0eWxlID0gc2tpbi5iYXNlQ29sb3I7XG4gICAgY3R4LmZpbGwoKTtcbiAgICBjdHguY2xpcCgpO1xuXG4gICAgLy8gVGlsZSBwcm9jZWR1cmFsIHNjYWxlIHRleHR1cmUgc21vb3RobHkgYWxvbmcgdGhlIHNwbGluZSBjdXJ2ZVxuICAgIGlmIChzdGF0ZS5xdWFsaXR5ICE9PSAnbG93JyAmJiBpc05lYXIpIHtcbiAgICAgIGNvbnN0IHRleCA9IHNraW5UZXguZG9yc2FsO1xuICAgICAgY29uc3QgdGV4VyA9IHRleC53aWR0aDtcbiAgICAgIGNvbnN0IHRleEggPSB0ZXguaGVpZ2h0O1xuICAgICAgY29uc3QgdGV4U3RlcCA9IHN0YXRlLnF1YWxpdHkgPT09ICdoaWdoJyA/IDIgOiAxO1xuICAgICAgbGV0IGRpc3RBY2N1bSA9IDA7XG5cbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcHRzLmxlbmd0aCAtIDE7IGkgKz0gdGV4U3RlcCkge1xuICAgICAgICBjb25zdCBhID0gcHRzW2ldO1xuICAgICAgICBjb25zdCBiID0gcHRzW01hdGgubWluKHB0cy5sZW5ndGggLSAxLCBpICsgdGV4U3RlcCldO1xuICAgICAgICBjb25zdCBzZWdMZW4gPSBNYXRoLmh5cG90KGIueCAtIGEueCwgYi55IC0gYS55KTtcbiAgICAgICAgaWYgKHNlZ0xlbiA8IDAuNSkgY29udGludWU7XG5cbiAgICAgICAgLy8gVmlld3BvcnQgY3VsbCBpbmRpdmlkdWFsIHNwYW5zXG4gICAgICAgIGlmIChcbiAgICAgICAgICBNYXRoLm1heChhLngsIGIueCkgPCBtaW5YIC0gNDAgfHxcbiAgICAgICAgICBNYXRoLm1pbihhLngsIGIueCkgPiBtYXhYICsgNDAgfHxcbiAgICAgICAgICBNYXRoLm1heChhLnksIGIueSkgPCBtaW5ZIC0gNDAgfHxcbiAgICAgICAgICBNYXRoLm1pbihhLnksIGIueSkgPiBtYXhZICsgNDBcbiAgICAgICAgKSB7XG4gICAgICAgICAgZGlzdEFjY3VtICs9IHNlZ0xlbjtcbiAgICAgICAgICBjb250aW51ZTtcbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IG1pZFggPSAoYS54ICsgYi54KSAqIDAuNTtcbiAgICAgICAgY29uc3QgbWlkWSA9IChhLnkgKyBiLnkpICogMC41O1xuICAgICAgICBjb25zdCBhbmcgPSBNYXRoLmF0YW4yKGIueSAtIGEueSwgYi54IC0gYS54KTtcbiAgICAgICAgY29uc3QgYXZnUiA9IChhLnIgKyBiLnIpICogMC41O1xuXG4gICAgICAgIC8vIFNjYWxlIGRvd24gdGV4dHVyZSByZXBlYXQgdG93YXJkIHRhaWwgc28gc2NhbGVzIHNocmluayBuYXR1cmFsbHkgdG93YXJkIHRhaWwhXG4gICAgICAgIGNvbnN0IHNjYWxlUmF0aW8gPSBNYXRoLm1heCgwLjQ1LCBhdmdSIC8gTWF0aC5tYXgoMTAsIHdvcm0ucmFkaXVzKSk7XG4gICAgICAgIGNvbnN0IHNyY1ggPSAoKGRpc3RBY2N1bSAvIHNjYWxlUmF0aW8pICogMS40KSAlICh0ZXhXIC0gMTYpO1xuICAgICAgICBjb25zdCBzcmNXID0gTWF0aC5tYXgoNCwgTWF0aC5taW4odGV4VyAtIHNyY1gsIChzZWdMZW4gLyBzY2FsZVJhdGlvKSAqIDEuNDUgKyAyKSk7XG5cbiAgICAgICAgY3R4LnNhdmUoKTtcbiAgICAgICAgY3R4LnRyYW5zbGF0ZShtaWRYLCBtaWRZKTtcbiAgICAgICAgY3R4LnJvdGF0ZShhbmcpO1xuICAgICAgICBjdHguZHJhd0ltYWdlKHRleCwgc3JjWCwgMCwgc3JjVywgdGV4SCwgLXNlZ0xlbiAqIDAuNSAtIDEuNSwgLWF2Z1IgKiAxLjEyLCBzZWdMZW4gKyAzLjAsIGF2Z1IgKiAyLjI0KTtcblxuICAgICAgICAvLyBXZXN0ZXJuIERpYW1vbmRiYWNrIGJsYWNrLWFuZC13aGl0ZSBiYW5kZWQgdGFpbCBzZWN0aW9uICh0ID4gMC44MilcbiAgICAgICAgaWYgKHNraW4uaGFzUmF0dGxlICYmIGEudCA+IDAuODIpIHtcbiAgICAgICAgICBjb25zdCBiYW5kID0gTWF0aC5mbG9vcihhLnQgKiA1OCkgJSAyID09PSAwO1xuICAgICAgICAgIGN0eC5maWxsU3R5bGUgPSBiYW5kID8gJyMyRDI1MjAnIDogJyNFRkU4RDgnO1xuICAgICAgICAgIGN0eC5nbG9iYWxBbHBoYSA9IDAuODU7XG4gICAgICAgICAgY3R4LmZpbGxSZWN0KC1zZWdMZW4gKiAwLjUgLSAxLCAtYXZnUiAqIDEuMTIsIHNlZ0xlbiArIDIsIGF2Z1IgKiAyLjI0KTtcbiAgICAgICAgICBjdHguZ2xvYmFsQWxwaGEgPSAxO1xuICAgICAgICB9XG4gICAgICAgIGN0eC5yZXN0b3JlKCk7XG5cbiAgICAgICAgZGlzdEFjY3VtICs9IHNlZ0xlbjtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgLy8gTE9EIGZhc3QgcGF0dGVybmVkIHR1YmUgZm9yIGZhci1vZmYgc25ha2VzIG9yIExvdyBxdWFsaXR5XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSBza2luLnNlY29uZGFyeUNvbG9yO1xuICAgICAgY3R4LmxpbmVDYXAgPSAncm91bmQnO1xuICAgICAgY3R4LmxpbmVXaWR0aCA9IHdvcm0ucmFkaXVzICogMC45O1xuICAgICAgY3R4LnNldExpbmVEYXNoKFt3b3JtLnJhZGl1cyAqIDEuMSwgd29ybS5yYWRpdXMgKiAxLjFdKTtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcHRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGlmIChpID09PSAwKSBjdHgubW92ZVRvKHB0c1tpXS54LCBwdHNbaV0ueSk7XG4gICAgICAgIGVsc2UgY3R4LmxpbmVUbyhwdHNbaV0ueCwgcHRzW2ldLnkpO1xuICAgICAgfVxuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgY3R4LnNldExpbmVEYXNoKFtdKTtcbiAgICB9XG5cbiAgICAvLyA0LiBMaWdodGVyIHBsYXRlZCBiZWxseSB2aXNpYmxlIGFsb25nIGZsYW5rcyB3aGVuIHR1cm5pbmcgc2hhcnBseVxuICAgIGlmIChzdGF0ZS5xdWFsaXR5ICE9PSAnbG93JyAmJiBpc05lYXIpIHtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBza2luLmJlbGx5Q29sb3I7XG4gICAgICBmb3IgKGxldCBpID0gMjsgaSA8IHB0cy5sZW5ndGggLSAzOyBpICs9IDIpIHtcbiAgICAgICAgY29uc3QgcCA9IHB0c1tpXTtcbiAgICAgICAgaWYgKE1hdGguYWJzKHAuY3VydikgPCAwLjIyKSBjb250aW51ZTtcbiAgICAgICAgY29uc3Qgc2lkZSA9IHAuY3VydiA+IDAgPyAxIDogLTE7XG4gICAgICAgIGNvbnN0IHJldmVhbCA9IE1hdGgubWluKDAuNDUsIChNYXRoLmFicyhwLmN1cnYpIC0gMC4yMikgKiAwLjU1KTtcbiAgICAgICAgY3R4Lmdsb2JhbEFscGhhID0gMC43MjtcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguYXJjKHAueCArIHAubnggKiBzaWRlICogcC5yICogMC44MiwgcC55ICsgcC5ueSAqIHNpZGUgKiBwLnIgKiAwLjgyLCBwLnIgKiByZXZlYWwsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIH1cbiAgICAgIGN0eC5nbG9iYWxBbHBoYSA9IDE7XG4gICAgfVxuXG4gICAgLy8gNS4gM0QgY3lsaW5kcmljYWwgdHViZSBzaGFkaW5nIChkYXJrZXIgZWRnZXMgKyBsaWdodGVyIGNlbnRlciBkb3JzYWwgcmlkZ2UgKyBzdWJ0bGUgc3VubGl0IHNwZWN1bGFyKVxuICAgIC8vIEVkZ2UgZGFya2VuaW5nIGluc2lkZSBjbGlwXG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoNDIsIDMwLCAxOCwgMC41NCknO1xuICAgIGN0eC5saW5lV2lkdGggPSBNYXRoLm1heCg0LCB3b3JtLnJhZGl1cyAqIDAuNDUpO1xuICAgIGN0eC5saW5lSm9pbiA9ICdyb3VuZCc7XG4gICAgdHJhY2VCb2R5UGF0aCgwLCAwKTtcbiAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAvLyBMaWdodGVyIGNlbnRlciBkb3JzYWwgcmlkZ2VcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBwdHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSBwdHNbaV07XG4gICAgICBpZiAoaSA9PT0gMCkgY3R4Lm1vdmVUbyhwLnggLSAxLjUsIHAueSAtIDIpO1xuICAgICAgZWxzZSBjdHgubGluZVRvKHAueCAtIDEuNSwgcC55IC0gMik7XG4gICAgfVxuICAgIGN0eC5zdHJva2VTdHlsZSA9ICdyZ2JhKDI1NSwgMjUwLCAyMzYsIDAuMjIpJztcbiAgICBjdHgubGluZVdpZHRoID0gTWF0aC5tYXgoMywgd29ybS5yYWRpdXMgKiAwLjYyKTtcbiAgICBjdHgubGluZUNhcCA9ICdyb3VuZCc7XG4gICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgLy8gU3VidGxlIHNwZWN1bGFyIGhpZ2hsaWdodCBhbG9uZyB0b3Agb2YgY3lsaW5kZXJcbiAgICBjdHguc3Ryb2tlU3R5bGUgPSBza2luLmlyaWRlc2NlbnRcbiAgICAgID8gYGhzbGEoJHsoc3RhdGUudGltZSAqIDQyICsgd29ybS5pZCAqIDQ1KSAlIDM2MH0sIDM0JSwgNzYlLCAwLjM0KWBcbiAgICAgIDogJ3JnYmEoMjU1LCAyNTIsIDI0MiwgMC4yNCknO1xuICAgIGN0eC5saW5lV2lkdGggPSBNYXRoLm1heCgxLjgsIHdvcm0ucmFkaXVzICogMC4yMik7XG4gICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgLy8gVmVub20tc2xvd2VkIHRpbnQgb3ZlcmxheVxuICAgIGlmICh3b3JtLnNsb3dUaW1lciA+IDApIHtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBzdGF0ZS5jb2xvcmJsaW5kID8gJ3JnYmEoMjI0LCAxNjAsIDQ4LCAwLjI4KScgOiAncmdiYSg5MSwgMTIzLCA1OCwgMC4zNiknO1xuICAgICAgdHJhY2VCb2R5UGF0aCgwLCAwKTtcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgfVxuXG4gICAgLy8gU2hlZGRpbmcgdHJhbnNsdWNlbnQgcGFwZXJ5IHNraW4gcGVlbFxuICAgIGlmICh3b3JtLnNoZWRUaW1lciA+IDApIHtcbiAgICAgIGN0eC5zdHJva2VTdHlsZSA9ICdyZ2JhKDI0MiwgMjM1LCAyMjEsIDAuNjUpJztcbiAgICAgIGN0eC5saW5lV2lkdGggPSB3b3JtLnJhZGl1cyAqIDAuNTU7XG4gICAgICBjdHguc2V0TGluZURhc2goWzEyLCAxMF0pO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgZm9yIChsZXQgaSA9IE1hdGguZmxvb3IocHRzLmxlbmd0aCAqIDAuMTUpOyBpIDwgcHRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IHAgPSBwdHNbaV07XG4gICAgICAgIGlmIChpID09PSBNYXRoLmZsb29yKHB0cy5sZW5ndGggKiAwLjE1KSkgY3R4Lm1vdmVUbyhwLngsIHAueSk7XG4gICAgICAgIGVsc2UgY3R4LmxpbmVUbyhwLngsIHAueSk7XG4gICAgICB9XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICBjdHguc2V0TGluZURhc2goW10pO1xuICAgIH1cblxuICAgIGN0eC5yZXN0b3JlKCk7IC8vIGVuZCBib2R5IGNsaXBcblxuICAgIC8vIENyaXNwIHN1YnRsZSBvcmdhbmljIG91dGxpbmUgYXJvdW5kIHRoZSB3aG9sZSBjb250aW51b3VzIGJvZHlcbiAgICBjdHguc3Ryb2tlU3R5bGUgPSAncmdiYSg1NCwgMzgsIDI0LCAwLjU4KSc7XG4gICAgY3R4LmxpbmVXaWR0aCA9IDEuNjtcbiAgICB0cmFjZUJvZHlQYXRoKDAsIDApO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIC8vIDYuIFdlc3Rlcm4gRGlhbW9uZGJhY2sga2VyYXRpbiByYXR0bGUgYXQgdGFpbCB0aXAgKHNoYWtlcyB3aGlsZSBib29zdGluZyEpXG4gICAgaWYgKHNraW4uaGFzUmF0dGxlICYmIHB0cy5sZW5ndGggPj0gMikge1xuICAgICAgdGhpcy5kcmF3UmF0dGxlKGN0eCwgd29ybSwgcHRzW3B0cy5sZW5ndGggLSAxXSk7XG4gICAgfVxuXG4gICAgLy8gNy4gUmVhbGlzdGljIFJlcHRpbGUgSGVhZCAod2VkZ2Uvb3ZhbCwgbm9zdHJpbHMsIGJyb3cgcmlkZ2UsIHNsaXQtcHVwaWwgZXllcywgbW91dGgsIGZvcmtlZCB0b25ndWUpXG4gICAgY29uc3QgaGVhZCA9IHB0c1swXTtcbiAgICBpZiAoaGVhZC54ID49IG1pblggLSA3MCAmJiBoZWFkLnggPD0gbWF4WCArIDcwICYmIGhlYWQueSA+PSBtaW5ZIC0gNzAgJiYgaGVhZC55IDw9IG1heFkgKyA3MCkge1xuICAgICAgdGhpcy5kcmF3UmVhbGlzdGljSGVhZChjdHgsIHdvcm0sIHNraW5UZXguZG9yc2FsLCBzdGF0ZS50aW1lLCBpc1NoaWVsZCwgaXNMZWFkZXIsIHN0YXRlLmNvbG9yYmxpbmQpO1xuICAgIH1cblxuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdDb2JyYUhvb2QoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgd29ybTogV29ybSxcbiAgICBwdHM6IFNwaW5lU2FtcGxlW10sXG4gICAgc2tpblRleDogSFRNTENhbnZhc0VsZW1lbnRcbiAgKTogdm9pZCB7XG4gICAgY29uc3QgbmVjayA9IHB0c1tNYXRoLm1pbigzLCBwdHMubGVuZ3RoIC0gMSldO1xuICAgIGNvbnN0IHIgPSB3b3JtLnJhZGl1cztcbiAgICBjb25zdCBmbGFyZSA9IHdvcm0uaG9vZEZsYXJlO1xuICAgIGNvbnN0IGhvb2RXID0gciAqICgxLjIgKyBmbGFyZSAqIDEuMTUpO1xuICAgIGNvbnN0IGhvb2RMID0gciAqICgxLjYgKyBmbGFyZSAqIDAuNik7XG5cbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC50cmFuc2xhdGUobmVjay54LCBuZWNrLnkpO1xuICAgIGN0eC5yb3RhdGUod29ybS5hbmdsZSk7XG5cbiAgICAvLyBTaGFkb3dcbiAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoNTgsIDQyLCAyOCwgMC4yOCknO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguZWxsaXBzZSgzLCA1LCBob29kTCwgaG9vZFcsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguZmlsbCgpO1xuXG4gICAgLy8gRmxhcmVkIGhvb2Qgc2hhcGVcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LmVsbGlwc2UoMCwgMCwgaG9vZEwsIGhvb2RXLCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgY3R4LnNhdmUoKTtcbiAgICBjdHguY2xpcCgpO1xuICAgIGN0eC5kcmF3SW1hZ2Uoc2tpblRleCwgMCwgMCwgMTI4LCAxMjgsIC1ob29kTCwgLWhvb2RXLCBob29kTCAqIDIsIGhvb2RXICogMik7XG4gICAgLy8gUGFsZSBzcGVjdGFjbGUgLyBjaGV2cm9uIG1hcmsgb24gaG9vZFxuICAgIGN0eC5zdHJva2VTdHlsZSA9IHdvcm0uc2tpbi5hY2NlbnRDb2xvcjtcbiAgICBjdHgubGluZVdpZHRoID0gTWF0aC5tYXgoMiwgciAqIDAuMTgpO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgubW92ZVRvKC1ob29kTCAqIDAuMzUsIC1ob29kVyAqIDAuNTUpO1xuICAgIGN0eC5xdWFkcmF0aWNDdXJ2ZVRvKGhvb2RMICogMC4yLCAwLCAtaG9vZEwgKiAwLjM1LCBob29kVyAqIDAuNTUpO1xuICAgIGN0eC5zdHJva2UoKTtcbiAgICBjdHgucmVzdG9yZSgpO1xuXG4gICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5iYXJrQnJvd247XG4gICAgY3R4LmxpbmVXaWR0aCA9IDI7XG4gICAgY3R4LnN0cm9rZSgpO1xuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdSYXR0bGUoY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsIHdvcm06IFdvcm0sIHRhaWw6IFNwaW5lU2FtcGxlKTogdm9pZCB7XG4gICAgY29uc3QgdGFpbEFuZyA9IE1hdGguYXRhbjIoLXRhaWwudHksIC10YWlsLnR4KTtcbiAgICBjb25zdCBzaGFrZSA9IHdvcm0uaXNCb29zdGluZyA/IE1hdGguc2luKHdvcm0ucmF0dGxlUGhhc2UpICogMC4yOCA6IDA7XG4gICAgY29uc3QgYmVhZFNpemUgPSBNYXRoLm1heCgzLjIsIHdvcm0ucmFkaXVzICogMC4yNCk7XG5cbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC50cmFuc2xhdGUodGFpbC54LCB0YWlsLnkpO1xuICAgIGN0eC5yb3RhdGUodGFpbEFuZyArIHNoYWtlKTtcblxuICAgIGZvciAobGV0IGsgPSAwOyBrIDwgNTsgaysrKSB7XG4gICAgICBjb25zdCBieCA9IGsgKiBiZWFkU2l6ZSAqIDEuMTggKyBiZWFkU2l6ZSAqIDAuNjtcbiAgICAgIGNvbnN0IGJyID0gYmVhZFNpemUgKiAoMSAtIGsgKiAwLjExKTtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBrICUgMiA9PT0gMCA/ICcjRDhDNzlBJyA6ICcjQkZBODc4JztcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5lbGxpcHNlKGJ4LCAwLCBiciAqIDAuODUsIGJyICogMC42OCwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuMjtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICB9XG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd1JlYWxpc3RpY0hlYWQoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgd29ybTogV29ybSxcbiAgICBza2luVGV4OiBIVE1MQ2FudmFzRWxlbWVudCxcbiAgICB0aW1lOiBudW1iZXIsXG4gICAgaXNTaGllbGQ6IGJvb2xlYW4sXG4gICAgaXNMZWFkZXI6IGJvb2xlYW4sXG4gICAgY29sb3JibGluZDogYm9vbGVhblxuICApOiB2b2lkIHtcbiAgICBjb25zdCByID0gd29ybS5yYWRpdXM7XG4gICAgY29uc3QgaGVhZExlbiA9IHIgKiAxLjQ4O1xuICAgIGNvbnN0IGphd1cgPSByICogMS4xNDtcbiAgICBjb25zdCBzbm91dFcgPSByICogMC41NjtcbiAgICBjb25zdCBoZWFkQW5nID0gd29ybS5hbmdsZSArIHdvcm0uaGVhZFRpbHQ7XG5cbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC50cmFuc2xhdGUod29ybS54LCB3b3JtLnkpO1xuICAgIGN0eC5yb3RhdGUoaGVhZEFuZyk7XG5cbiAgICAvLyAxLiBGb3JrZWQgdG9uZ3VlIGZsaWNraW5nIG91dCBmcm9tIHNub3V0XG4gICAgaWYgKHdvcm0uYWxpdmUgJiYgd29ybS50b25ndWVPdXQgPiAwKSB7XG4gICAgICBjb25zdCB0TGVuID0gciAqICgwLjk1ICsgTWF0aC5zaW4odGltZSAqIDM2KSAqIDAuMTYpO1xuICAgICAgY29uc3QgdFdhdmUgPSBNYXRoLnNpbih0aW1lICogNDIpICogciAqIDAuMTY7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSAnIzlFMkEyQic7XG4gICAgICBjdHgubGluZVdpZHRoID0gTWF0aC5tYXgoMS41LCByICogMC4xKTtcbiAgICAgIGN0eC5saW5lQ2FwID0gJ3JvdW5kJztcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5tb3ZlVG8oaGVhZExlbiAqIDAuODIsIDApO1xuICAgICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oaGVhZExlbiArIHRMZW4gKiAwLjQ1LCB0V2F2ZSwgaGVhZExlbiArIHRMZW4gKiAwLjc4LCB0V2F2ZSAqIDAuNSk7XG4gICAgICAvLyBGb3JrIHRpcHNcbiAgICAgIGN0eC5tb3ZlVG8oaGVhZExlbiArIHRMZW4gKiAwLjc4LCB0V2F2ZSAqIDAuNSk7XG4gICAgICBjdHgubGluZVRvKGhlYWRMZW4gKyB0TGVuLCB0V2F2ZSAqIDAuNSAtIHIgKiAwLjIyKTtcbiAgICAgIGN0eC5tb3ZlVG8oaGVhZExlbiArIHRMZW4gKiAwLjc4LCB0V2F2ZSAqIDAuNSk7XG4gICAgICBjdHgubGluZVRvKGhlYWRMZW4gKyB0TGVuLCB0V2F2ZSAqIDAuNSArIHIgKiAwLjIyKTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICB9XG5cbiAgICAvLyAyLiBPcGVuIG1vdXRoIHdoZW4gZWF0aW5nIG9yIHNwaXR0aW5nIHZlbm9tXG4gICAgaWYgKHdvcm0ubW91dGhPcGVuID4gMC4wOCkge1xuICAgICAgY29uc3QgbU9wZW4gPSB3b3JtLm1vdXRoT3BlbjtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAnIzhDM0IzQic7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguZWxsaXBzZShoZWFkTGVuICogMC42MiwgMCwgaGVhZExlbiAqIDAuNDIgKiBtT3BlbiwgamF3VyAqIDAuNTYgKiBtT3BlbiwgMCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuNDtcbiAgICAgIGN0eC5zdHJva2UoKTtcblxuICAgICAgLy8gVGlueSBpdm9yeSBmYW5nc1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IFBBTEVUVEUuYm9uZVdoaXRlO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4Lm1vdmVUbyhoZWFkTGVuICogMC43OCwgLWphd1cgKiAwLjIyICogbU9wZW4pO1xuICAgICAgY3R4LmxpbmVUbyhoZWFkTGVuICogMC45NiwgLWphd1cgKiAwLjE2ICogbU9wZW4pO1xuICAgICAgY3R4LmxpbmVUbyhoZWFkTGVuICogMC43NCwgLWphd1cgKiAwLjEwICogbU9wZW4pO1xuICAgICAgY3R4Lm1vdmVUbyhoZWFkTGVuICogMC43OCwgamF3VyAqIDAuMjIgKiBtT3Blbik7XG4gICAgICBjdHgubGluZVRvKGhlYWRMZW4gKiAwLjk2LCBqYXdXICogMC4xNiAqIG1PcGVuKTtcbiAgICAgIGN0eC5saW5lVG8oaGVhZExlbiAqIDAuNzQsIGphd1cgKiAwLjEwICogbU9wZW4pO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICB9XG5cbiAgICAvLyBIZWxwZXIgZm9yIGRpc3RpbmN0IHdlZGdlL292YWwgcmVwdGlsZSBoZWFkIHNpbGhvdWV0dGVcbiAgICBjb25zdCB0cmFjZUhlYWQgPSAob3g6IG51bWJlciwgb3k6IG51bWJlcikgPT4ge1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4Lm1vdmVUbyhoZWFkTGVuICsgb3gsIG95KTtcbiAgICAgIGN0eC5iZXppZXJDdXJ2ZVRvKGhlYWRMZW4gKiAwLjc4ICsgb3gsIC1zbm91dFcgKyBveSwgLXIgKiAwLjI1ICsgb3gsIC1qYXdXICsgb3ksIC1yICogMC44NSArIG94LCAtciAqIDAuNjggKyBveSk7XG4gICAgICBjdHgucXVhZHJhdGljQ3VydmVUbygtciAqIDEuMDUgKyBveCwgb3ksIC1yICogMC44NSArIG94LCByICogMC42OCArIG95KTtcbiAgICAgIGN0eC5iZXppZXJDdXJ2ZVRvKC1yICogMC4yNSArIG94LCBqYXdXICsgb3ksIGhlYWRMZW4gKiAwLjc4ICsgb3gsIHNub3V0VyArIG95LCBoZWFkTGVuICsgb3gsIG95KTtcbiAgICAgIGN0eC5jbG9zZVBhdGgoKTtcbiAgICB9O1xuXG4gICAgLy8gSGVhZCBjYXN0IHNoYWRvd1xuICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSg1OCwgNDIsIDI4LCAwLjMwKSc7XG4gICAgdHJhY2VIZWFkKDQsIDYpO1xuICAgIGN0eC5maWxsKCk7XG5cbiAgICAvLyBTY2FsZWQgaGVhZCB0ZXh0dXJlIGZpbGxcbiAgICBjdHguc2F2ZSgpO1xuICAgIHRyYWNlSGVhZCgwLCAwKTtcbiAgICBjdHguZmlsbFN0eWxlID0gd29ybS5za2luLmJhc2VDb2xvcjtcbiAgICBjdHguZmlsbCgpO1xuICAgIGN0eC5jbGlwKCk7XG4gICAgY3R4LmRyYXdJbWFnZShza2luVGV4LCAwLCAwLCAxMjgsIDEyOCwgLXIgKiAxLjEsIC1qYXdXICogMS4xLCBoZWFkTGVuICogMi4yLCBqYXdXICogMi4yKTtcblxuICAgIC8vIDNEIGhlYWQgY3Jvd24gc2hhZGluZ1xuICAgIGNvbnN0IGNyb3duR3JhZCA9IGN0eC5jcmVhdGVSYWRpYWxHcmFkaWVudChoZWFkTGVuICogMC4xLCAtamF3VyAqIDAuMjUsIDIsIDAsIDAsIGhlYWRMZW4gKiAxLjI1KTtcbiAgICBjcm93bkdyYWQuYWRkQ29sb3JTdG9wKDAsICdyZ2JhKDI1NSwgMjUwLCAyMzYsIDAuMjQpJyk7XG4gICAgY3Jvd25HcmFkLmFkZENvbG9yU3RvcCgwLjYsICdyZ2JhKDAsIDAsIDAsIDApJyk7XG4gICAgY3Jvd25HcmFkLmFkZENvbG9yU3RvcCgxLCAncmdiYSg0MiwgMzAsIDE4LCAwLjUyKScpO1xuICAgIGN0eC5maWxsU3R5bGUgPSBjcm93bkdyYWQ7XG4gICAgY3R4LmZpbGxSZWN0KC1yICogMS4yLCAtamF3VyAqIDEuMiwgaGVhZExlbiAqIDIuNSwgamF3VyAqIDIuNSk7XG4gICAgY3R4LnJlc3RvcmUoKTtcblxuICAgIC8vIENyaXNwIGhlYWQgb3V0bGluZVxuICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgIGN0eC5saW5lV2lkdGggPSAxLjg7XG4gICAgdHJhY2VIZWFkKDAsIDApO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIC8vIDMuIE5vc3RyaWxzIG5lYXIgc25vdXQgdGlwXG4gICAgY3R4LmZpbGxTdHlsZSA9ICcjMkIxRjE2JztcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LmVsbGlwc2UoaGVhZExlbiAqIDAuNzQsIC1zbm91dFcgKiAwLjM0LCByICogMC4wOCwgciAqIDAuMDUsIDAuMywgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5lbGxpcHNlKGhlYWRMZW4gKiAwLjc0LCBzbm91dFcgKiAwLjM0LCByICogMC4wOCwgciAqIDAuMDUsIC0wLjMsIDAsIE1hdGguUEkgKiAyKTtcbiAgICBjdHguZmlsbCgpO1xuXG4gICAgLy8gNC4gQnJvdyByaWRnZXMgJiB2ZXJ0aWNhbCBzbGl0LXB1cGlsIGV5ZXMgZ2xhbmNpbmcgdG93YXJkIG5lYXJieSBmb29kL2VuZW1pZXNcbiAgICBsZXQgbG9va0RlbHRhID0gd29ybS5leWVMb29rQW5nbGUgLSBoZWFkQW5nO1xuICAgIHdoaWxlIChsb29rRGVsdGEgPiBNYXRoLlBJKSBsb29rRGVsdGEgLT0gTWF0aC5QSSAqIDI7XG4gICAgd2hpbGUgKGxvb2tEZWx0YSA8IC1NYXRoLlBJKSBsb29rRGVsdGEgKz0gTWF0aC5QSSAqIDI7XG4gICAgY29uc3QgZ2xhbmNlWSA9IE1hdGgubWF4KC0wLjI4LCBNYXRoLm1pbigwLjI4LCBsb29rRGVsdGEgKiAwLjI1KSk7XG5cbiAgICBjb25zdCBleWVYID0gaGVhZExlbiAqIDAuMjY7XG4gICAgY29uc3QgZXllWSA9IGphd1cgKiAwLjU0O1xuICAgIGNvbnN0IGV5ZVJ4ID0gciAqIDAuMjc7XG4gICAgY29uc3QgZXllUnkgPSByICogMC4yMDtcblxuICAgIGZvciAoY29uc3Qgc2lkZSBvZiBbLTEsIDFdKSB7XG4gICAgICBjb25zdCBleSA9IHNpZGUgKiBleWVZO1xuXG4gICAgICAvLyBTdWJ0bGUgYnJvdyByaWRnZSBzaGFkb3dcbiAgICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSg0MiwgMzAsIDE4LCAwLjQ1KSc7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguZWxsaXBzZShleWVYIC0gciAqIDAuMDQsIGV5IC0gc2lkZSAqIHIgKiAwLjA0LCBleWVSeCAqIDEuMjIsIGV5ZVJ5ICogMS4xOCwgc2lkZSAqIDAuMTgsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgIC8vIFJlcHRpbGUgaXJpc1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IHdvcm0uYWxpdmUgPyB3b3JtLnNraW4uZXllQ29sb3IgOiAnIzhBN0U3MCc7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguZWxsaXBzZShleWVYLCBleSwgZXllUngsIGV5ZVJ5LCBzaWRlICogMC4xNiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5zdHJva2VTdHlsZSA9ICcjMkExRTE1JztcbiAgICAgIGN0eC5saW5lV2lkdGggPSAxLjI7XG4gICAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAgIGlmICh3b3JtLmFsaXZlKSB7XG4gICAgICAgIC8vIFZlcnRpY2FsIHNsaXQgcHVwaWxcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjMUQxNjEwJztcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZShcbiAgICAgICAgICBleWVYICsgZXllUnggKiAwLjE0LFxuICAgICAgICAgIGV5ICsgZ2xhbmNlWSAqIGV5ZVJ5ICogMS40LFxuICAgICAgICAgIGV5ZVJ4ICogMC4yMixcbiAgICAgICAgICBleWVSeSAqIDAuODYsXG4gICAgICAgICAgMCxcbiAgICAgICAgICAwLFxuICAgICAgICAgIE1hdGguUEkgKiAyXG4gICAgICAgICk7XG4gICAgICAgIGN0eC5maWxsKCk7XG5cbiAgICAgICAgLy8gQ3Jpc3AgZ2xvc3N5IHNwZWN1bGFyIGhpZ2hsaWdodFxuICAgICAgICBjdHguZmlsbFN0eWxlID0gJyNGRkZGRkYnO1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5hcmMoZXllWCAtIGV5ZVJ4ICogMC4yNiwgZXkgLSBleWVSeSAqIDAuMjgsIE1hdGgubWF4KDEuMiwgciAqIDAuMDc1KSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFRoaWNrIFNjYWxlcyBTaGllbGQgcmluZyAoZWFydGh5IHNvbGlkIHJpbmcsIG5vIG5lb24gZ2xvdylcbiAgICBpZiAoaXNTaGllbGQpIHtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5hcmMoMCwgMCwgciAqIDEuODUsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuZm9yZXN0R3JlZW47XG4gICAgICBjdHgubGluZVdpZHRoID0gMy41O1xuICAgICAgY3R4LnNldExpbmVEYXNoKFs4LCA2XSk7XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICBjdHguc2V0TGluZURhc2goW10pO1xuICAgIH1cblxuICAgIGN0eC5yZXN0b3JlKCk7XG5cbiAgICAvLyA1LiBOYW1lcGxhdGUsIFRlYW0gYmFkZ2UsIEJvc3MgdGFnICYgTGVhZGVyIGNyb3duIChjbGVhbiBzb2xpZCBwYXJjaG1lbnQgcGlsbClcbiAgICBpZiAod29ybS5hbGl2ZSAmJiAoIXdvcm0uaGFzUG93ZXJVcCgnY2Ftb3VmbGFnZScpIHx8IHdvcm0uaXNQbGF5ZXIpKSB7XG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4Lmdsb2JhbEFscGhhID0gMTtcbiAgICAgIGNvbnN0IGZvbnRTaXplID0gTWF0aC5tYXgoMTEsIE1hdGgucm91bmQociAqIDAuNzIpKTtcbiAgICAgIGN0eC5mb250ID0gYDcwMCAke2ZvbnRTaXplfXB4IFZhcmVsYVJvdW5kLCBzYW5zLXNlcmlmYDtcbiAgICAgIGNvbnN0IHRlYW1QcmVmaXggPVxuICAgICAgICB3b3JtLnRlYW0gPT09IDEgPyAoY29sb3JibGluZCA/ICdbQV0gJyA6ICdbRV0gJykgOiB3b3JtLnRlYW0gPT09IDIgPyAoY29sb3JibGluZCA/ICdbQl0gJyA6ICdbQ10gJykgOiAnJztcbiAgICAgIGNvbnN0IGJvc3NQcmVmaXggPSB3b3JtLmlzQm9zcyA/ICdCT1NTOiAnIDogJyc7XG4gICAgICBjb25zdCBsYWJlbCA9IGJvc3NQcmVmaXggKyB0ZWFtUHJlZml4ICsgd29ybS5uYW1lO1xuICAgICAgY29uc3QgdHcgPSBjdHgubWVhc3VyZVRleHQobGFiZWwpLndpZHRoO1xuICAgICAgY29uc3QgcHcgPSB0dyArIChpc0xlYWRlciA/IDI0IDogMTIpO1xuICAgICAgY29uc3QgcGggPSBmb250U2l6ZSArIDY7XG4gICAgICBjb25zdCBweCA9IHdvcm0ueCAtIHB3ICogMC41O1xuICAgICAgY29uc3QgcHkgPSB3b3JtLnkgLSByIC0gcGggLSAxMDtcblxuICAgICAgY3R4LmZpbGxTdHlsZSA9IHdvcm0uaXNCb3NzXG4gICAgICAgID8gUEFMRVRURS53YXJuaW5nUmVkXG4gICAgICAgIDogd29ybS50ZWFtID09PSAxXG4gICAgICAgICAgPyBQQUxFVFRFLmZvcmVzdEdyZWVuXG4gICAgICAgICAgOiB3b3JtLnRlYW0gPT09IDJcbiAgICAgICAgICAgID8gUEFMRVRURS5jbGF5XG4gICAgICAgICAgICA6IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LnJvdW5kUmVjdChweCwgcHksIHB3LCBwaCwgNik7XG4gICAgICBjdHguZmlsbCgpO1xuXG4gICAgICBjdHguZmlsbFN0eWxlID0gUEFMRVRURS5ib25lV2hpdGU7XG4gICAgICBjdHgudGV4dEFsaWduID0gJ2NlbnRlcic7XG4gICAgICBjdHgudGV4dEJhc2VsaW5lID0gJ21pZGRsZSc7XG4gICAgICBjdHguZmlsbFRleHQobGFiZWwsIHdvcm0ueCArIChpc0xlYWRlciA/IDUgOiAwKSwgcHkgKyBwaCAqIDAuNSArIDAuNSk7XG5cbiAgICAgIGlmIChpc0xlYWRlcikge1xuICAgICAgICAvLyBUaW55IGhhbmQtZHJhd24gYW1iZXIgY3Jvd24gb24gbGVmdCBvZiBuYW1lcGxhdGVcbiAgICAgICAgY29uc3QgY3ggPSBweCArIDk7XG4gICAgICAgIGNvbnN0IGN5ID0gcHkgKyBwaCAqIDAuNTtcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9IFBBTEVUVEUuYWNjZW50QW1iZXI7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4Lm1vdmVUbyhjeCAtIDUsIGN5ICsgMyk7XG4gICAgICAgIGN0eC5saW5lVG8oY3ggLSA1LCBjeSAtIDMpO1xuICAgICAgICBjdHgubGluZVRvKGN4IC0gMiwgY3kpO1xuICAgICAgICBjdHgubGluZVRvKGN4LCBjeSAtIDQpO1xuICAgICAgICBjdHgubGluZVRvKGN4ICsgMiwgY3kpO1xuICAgICAgICBjdHgubGluZVRvKGN4ICsgNSwgY3kgLSAzKTtcbiAgICAgICAgY3R4LmxpbmVUbyhjeCArIDUsIGN5ICsgMyk7XG4gICAgICAgIGN0eC5jbG9zZVBhdGgoKTtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIH1cbiAgICAgIGN0eC5yZXN0b3JlKCk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBkcmF3RWFnbGVTaGFkb3coY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsIGVhZ2xlOiBFYWdsZUV2ZW50LCB3b3JtczogV29ybVtdKTogdm9pZCB7XG4gICAgY3R4LnNhdmUoKTtcblxuICAgIC8vIFRhcmdldCB3YXJuaW5nIHJpbmcgb24gZXhwb3NlZCB0YXJnZXQgc25ha2VcbiAgICBpZiAoZWFnbGUudGFyZ2V0V29ybUlkICE9PSBudWxsICYmIGVhZ2xlLnBoYXNlICE9PSAnZXhpdCcpIHtcbiAgICAgIGNvbnN0IHRhcmdldCA9IHdvcm1zLmZpbmQoKHcpID0+IHcuaWQgPT09IGVhZ2xlLnRhcmdldFdvcm1JZCAmJiB3LmFsaXZlKTtcbiAgICAgIGlmICh0YXJnZXQgJiYgIXRhcmdldC5pc0hpZGRlbikge1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5hcmModGFyZ2V0LngsIHRhcmdldC55LCB0YXJnZXQucmFkaXVzICogMi42LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUud2FybmluZ1JlZDtcbiAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDQ7XG4gICAgICAgIGN0eC5zZXRMaW5lRGFzaChbMTAsIDhdKTtcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICBjdHguc2V0TGluZURhc2goW10pO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFN3ZWVwaW5nIGRhcmsgd2FybS1icm93biBlYWdsZSBzaWxob3VldHRlIHNoYWRvdyBvbiB0aGUgZ3JvdW5kXG4gICAgY29uc3Qgd2luZ1NwYW4gPSAxNjAgKyBNYXRoLnNpbihlYWdsZS53aW5nUGhhc2UpICogMjY7XG4gICAgY3R4LnRyYW5zbGF0ZShlYWdsZS54LCBlYWdsZS55KTtcbiAgICBjdHgucm90YXRlKGVhZ2xlLmFuZ2xlKTtcbiAgICBjdHguZmlsbFN0eWxlID0gJ3JnYmEoNTQsIDM4LCAyNCwgMC40NCknO1xuXG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIC8vIEhlYWQgLyBiZWFrXG4gICAgY3R4Lm1vdmVUbyg2NCwgMCk7XG4gICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oMzUsIC0xOCwgMTIsIC0yNCk7XG4gICAgLy8gTGVmdCB3aW5nXG4gICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oMjIsIC13aW5nU3BhbiAqIDAuNTUsIC0yNCwgLXdpbmdTcGFuKTtcbiAgICBjdHgucXVhZHJhdGljQ3VydmVUbygtNTYsIC13aW5nU3BhbiAqIDAuNjgsIC00MiwgLTI0KTtcbiAgICAvLyBUYWlsIGZhblxuICAgIGN0eC5saW5lVG8oLTk2LCAtMjgpO1xuICAgIGN0eC5saW5lVG8oLTEwNCwgMCk7XG4gICAgY3R4LmxpbmVUbygtOTYsIDI4KTtcbiAgICBjdHgubGluZVRvKC00MiwgMjQpO1xuICAgIC8vIFJpZ2h0IHdpbmdcbiAgICBjdHgucXVhZHJhdGljQ3VydmVUbygtNTYsIHdpbmdTcGFuICogMC42OCwgLTI0LCB3aW5nU3Bhbik7XG4gICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oMjIsIHdpbmdTcGFuICogMC41NSwgMTIsIDI0KTtcbiAgICBjdHgucXVhZHJhdGljQ3VydmVUbygzNSwgMTgsIDY0LCAwKTtcbiAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgY3R4LmZpbGwoKTtcblxuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdQYXJ0aWNsZXMoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgcG9vbDogUGFydGljbGVQb29sLFxuICAgIG1pblg6IG51bWJlcixcbiAgICBtYXhYOiBudW1iZXIsXG4gICAgbWluWTogbnVtYmVyLFxuICAgIG1heFk6IG51bWJlclxuICApOiB2b2lkIHtcbiAgICBjb25zdCBpdGVtcyA9IHBvb2wuaXRlbXM7XG4gICAgY3R4LnNhdmUoKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGl0ZW1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBwID0gaXRlbXNbaV07XG4gICAgICBpZiAoIXAuYWN0aXZlKSBjb250aW51ZTtcbiAgICAgIGlmIChwLnggPCBtaW5YIHx8IHAueCA+IG1heFggfHwgcC55IDwgbWluWSB8fCBwLnkgPiBtYXhZKSBjb250aW51ZTtcbiAgICAgIGN0eC5nbG9iYWxBbHBoYSA9IHAuYWxwaGE7XG4gICAgICBjdHguZmlsbFN0eWxlID0gcC5jb2xvcjtcbiAgICAgIGlmIChwLnNoYXBlID09PSAnZmxha2UnIHx8IHAuc2hhcGUgPT09ICdsZWFmJykge1xuICAgICAgICBjdHguc2F2ZSgpO1xuICAgICAgICBjdHgudHJhbnNsYXRlKHAueCwgcC55KTtcbiAgICAgICAgY3R4LnJvdGF0ZShwLnJvdGF0aW9uKTtcbiAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICBjdHguZWxsaXBzZSgwLCAwLCBwLnJhZGl1cyAqIDEuNCwgcC5yYWRpdXMgKiAwLjY1LCAwLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICAgIGN0eC5yZXN0b3JlKCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5hcmMocC54LCBwLnksIHAucmFkaXVzLCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5maWxsKCk7XG4gICAgICB9XG4gICAgfVxuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdDYWxsb3V0cyhjdHg6IENhbnZhc1JlbmRlcmluZ0NvbnRleHQyRCwgY2FsbG91dHM6IEZsb2F0aW5nRW1vamlbXSk6IHZvaWQge1xuICAgIGlmIChjYWxsb3V0cy5sZW5ndGggPT09IDApIHJldHVybjtcbiAgICBjdHguc2F2ZSgpO1xuICAgIGN0eC5mb250ID0gJzcwMCAxM3B4IFZhcmVsYVJvdW5kLCBzYW5zLXNlcmlmJztcbiAgICBjdHgudGV4dEFsaWduID0gJ2NlbnRlcic7XG4gICAgY3R4LnRleHRCYXNlbGluZSA9ICdtaWRkbGUnO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY2FsbG91dHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGUgPSBjYWxsb3V0c1tpXTtcbiAgICAgIGNvbnN0IHJhdGlvID0gZS5saWZlIC8gZS5tYXhMaWZlO1xuICAgICAgY3R4Lmdsb2JhbEFscGhhID0gTWF0aC5taW4oMSwgcmF0aW8gKiAyKTtcbiAgICAgIGNvbnN0IHRleHQgPSBlLmVtb2ppLnRvVXBwZXJDYXNlKCk7XG4gICAgICBjb25zdCB0dyA9IGN0eC5tZWFzdXJlVGV4dCh0ZXh0KS53aWR0aCArIDE2O1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IFBBTEVUVEUuYm9uZVdoaXRlO1xuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5iYXJrQnJvd247XG4gICAgICBjdHgubGluZVdpZHRoID0gMjtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5yb3VuZFJlY3QoZS54IC0gdHcgKiAwLjUsIGUueSAtIDEyLCB0dywgMjQsIDgpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICAgIGN0eC5maWxsVGV4dCh0ZXh0LCBlLngsIGUueSArIDAuNSk7XG4gICAgfVxuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdEYXlOaWdodE92ZXJsYXkoY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsIHc6IG51bWJlciwgaDogbnVtYmVyLCB0aW1lOiBudW1iZXIpOiB2b2lkIHtcbiAgICAvLyBHZW50bGUgMTIwLXNlY29uZCBkYXlsaWdodCAtPiBnb2xkZW4gZHVzayAtPiB0d2lsaWdodCAtPiBkYXduIGN5Y2xlICh3YXJtIGJyb3duIHR3aWxpZ2h0LCBuZXZlciBwdXJlIGJsYWNrL3B1cnBsZSlcbiAgICBjb25zdCBwaGFzZSA9ICh0aW1lICUgMTIwKSAvIDEyMDtcbiAgICBjb25zdCBuaWdodEFtdCA9IE1hdGgubWF4KDAsIE1hdGguc2luKChwaGFzZSAtIDAuMzUpICogTWF0aC5QSSAqIDIpKTtcbiAgICBpZiAobmlnaHRBbXQgPCAwLjAyKSByZXR1cm47XG4gICAgY3R4LnNhdmUoKTtcbiAgICBjdHguZmlsbFN0eWxlID0gYHJnYmEoNTQsIDQwLCAyOCwgJHsobmlnaHRBbXQgKiAwLjM0KS50b0ZpeGVkKDMpfSlgO1xuICAgIGN0eC5maWxsUmVjdCgwLCAwLCB3LCBoKTtcbiAgICBjdHgucmVzdG9yZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBkcmF3UmFpbk92ZXJsYXkoXG4gICAgY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsXG4gICAgdzogbnVtYmVyLFxuICAgIGg6IG51bWJlcixcbiAgICBkdDogbnVtYmVyLFxuICAgIHF1YWxpdHk6IFF1YWxpdHlMZXZlbFxuICApOiB2b2lkIHtcbiAgICBjb25zdCBjb3VudCA9IHF1YWxpdHkgPT09ICdsb3cnID8gMzUgOiBxdWFsaXR5ID09PSAnbWVkaXVtJyA/IDYwIDogdGhpcy5yYWluRHJvcHMubGVuZ3RoO1xuICAgIGN0eC5zYXZlKCk7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMjQyLCAyMzUsIDIyMSwgMC4zNiknO1xuICAgIGN0eC5saW5lV2lkdGggPSAxLjM7XG4gICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY291bnQ7IGkrKykge1xuICAgICAgY29uc3QgZCA9IHRoaXMucmFpbkRyb3BzW2ldO1xuICAgICAgZC55ID0gKGQueSArIGQuc3BkICogZHQpICUgMTtcbiAgICAgIGQueCA9IChkLnggLSBkLnNwZCAqIDAuMjIgKiBkdCArIDEpICUgMTtcbiAgICAgIGNvbnN0IHB4ID0gZC54ICogdztcbiAgICAgIGNvbnN0IHB5ID0gZC55ICogaDtcbiAgICAgIGN0eC5tb3ZlVG8ocHgsIHB5KTtcbiAgICAgIGN0eC5saW5lVG8ocHggLSBkLmxlbiAqIDAuMjIsIHB5ICsgZC5sZW4pO1xuICAgIH1cbiAgICBjdHguc3Ryb2tlKCk7XG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd0ZvZ092ZXJsYXkoY3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQsIHc6IG51bWJlciwgaDogbnVtYmVyLCB0aW1lOiBudW1iZXIpOiB2b2lkIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIGNvbnN0IGRyaWZ0ID0gTWF0aC5zaW4odGltZSAqIDAuMjUpICogNDA7XG4gICAgY29uc3QgZyA9IGN0eC5jcmVhdGVSYWRpYWxHcmFkaWVudCh3ICogMC41ICsgZHJpZnQsIGggKiAwLjUsIE1hdGgubWluKHcsIGgpICogMC4yLCB3ICogMC41LCBoICogMC41LCBNYXRoLm1heCh3LCBoKSAqIDAuNzIpO1xuICAgIGcuYWRkQ29sb3JTdG9wKDAsICdyZ2JhKDI0MiwgMjM1LCAyMjEsIDAuMDQpJyk7XG4gICAgZy5hZGRDb2xvclN0b3AoMSwgJ3JnYmEoMjE2LCAxOTksIDE1NCwgMC4zOCknKTtcbiAgICBjdHguZmlsbFN0eWxlID0gZztcbiAgICBjdHguZmlsbFJlY3QoMCwgMCwgdywgaCk7XG4gICAgY3R4LnJlc3RvcmUoKTtcbiAgfVxuXG4gIHByaXZhdGUgZHJhd1ZpZ25ldHRlKGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELCB3OiBudW1iZXIsIGg6IG51bWJlciwgY29sb3I6IHN0cmluZyk6IHZvaWQge1xuICAgIGN0eC5zYXZlKCk7XG4gICAgY29uc3QgZyA9IGN0eC5jcmVhdGVSYWRpYWxHcmFkaWVudCh3ICogMC41LCBoICogMC41LCBNYXRoLm1pbih3LCBoKSAqIDAuMzYsIHcgKiAwLjUsIGggKiAwLjUsIE1hdGgubWF4KHcsIGgpICogMC43NCk7XG4gICAgZy5hZGRDb2xvclN0b3AoMCwgJ3JnYmEoNzQsIDU0LCAzOCwgMCknKTtcbiAgICBnLmFkZENvbG9yU3RvcCgxLCBjb2xvcik7XG4gICAgY3R4LmZpbGxTdHlsZSA9IGc7XG4gICAgY3R4LmZpbGxSZWN0KDAsIDAsIHcsIGgpO1xuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdNaW5pTWFwKGN0eDogQ2FudmFzUmVuZGVyaW5nQ29udGV4dDJELCB3OiBudW1iZXIsIGg6IG51bWJlciwgc3RhdGU6IFJlbmRlckNvbnRleHRTdGF0ZSk6IHZvaWQge1xuICAgIGNvbnN0IHNhZmUgPSBzdGF0ZS5zYWZlSW5zZXRzO1xuICAgIGNvbnN0IGlzUG9ydHJhaXRNb2JpbGUgPSB3IDwgNjgwO1xuICAgIGNvbnN0IGlzTGFuZHNjYXBlTW9iaWxlID0gIWlzUG9ydHJhaXRNb2JpbGUgJiYgKGggPCA1MjAgfHwgc3RhdGUudG91Y2hBY3RpdmUpO1xuXG4gICAgbGV0IG1hcFI6IG51bWJlcjtcbiAgICBsZXQgY3g6IG51bWJlcjtcbiAgICBsZXQgY3k6IG51bWJlcjtcblxuICAgIGlmIChpc1BvcnRyYWl0TW9iaWxlKSB7XG4gICAgICAvLyBQb3J0cmFpdCBwaG9uZTogc21hbGwgbWluaW1hcCB0dWNrZWQgY2xlYW5seSB1bmRlciB0aGUgY29tcGFjdCB0b3AtbGVmdCBzdGF0IHBsYXRlLFxuICAgICAgLy8gd2VsbCBhYm92ZSB0aGUgYm90dG9tIHRodW1iLXJlYWNoIHpvbmUgc28gaXQgbmV2ZXIgb3ZlcmxhcHMgdGhlIGZsb2F0aW5nIGpveXN0aWNrIG9yIGJ1dHRvbnMuXG4gICAgICBtYXBSID0gMzY7XG4gICAgICBjb25zdCB0b3BPZmZzZXQgPSBzdGF0ZS5oYXNNb2RlUGlsbCA/IDEzMiA6IDk4O1xuICAgICAgY3ggPSBzYWZlLmxlZnQgKyAxMiArIG1hcFI7XG4gICAgICBjeSA9IHNhZmUudG9wICsgdG9wT2Zmc2V0ICsgbWFwUjtcbiAgICB9IGVsc2UgaWYgKGlzTGFuZHNjYXBlTW9iaWxlKSB7XG4gICAgICAvLyBMYW5kc2NhcGUgcGhvbmU6IHNtYWxsIG1pbmltYXAgdHVja2VkIGF0IHRoZSB0b3AgZWRnZSBiZXNpZGUgdGhlIGNvbXBhY3Qgc3RhdCBwbGF0ZSxcbiAgICAgIC8vIGNvbXBsZXRlbHkgY2xlYXIgb2YgYm90aCB0aGUgbGVmdC10aHVtYiBqb3lzdGljayBhcmVhIGFuZCByaWdodC9sZWZ0IGFjdGlvbiBidXR0b25zLlxuICAgICAgbWFwUiA9IDM0O1xuICAgICAgY3ggPSBzYWZlLmxlZnQgKyAxOTYgKyBtYXBSO1xuICAgICAgY3kgPSBzYWZlLnRvcCArIDEwICsgbWFwUjtcbiAgICB9IGVsc2Uge1xuICAgICAgLy8gRGVza3RvcDogY2xhc3NpYyBib3R0b20tbGVmdCBjb3JuZXJcbiAgICAgIG1hcFIgPSA1NDtcbiAgICAgIGN4ID0gc2FmZS5sZWZ0ICsgMjAgKyBtYXBSO1xuICAgICAgY3kgPSBoIC0gc2FmZS5ib3R0b20gLSAyMCAtIG1hcFI7XG4gICAgfVxuXG4gICAgY3R4LnNhdmUoKTtcbiAgICAvLyBTb2xpZCBwYXJjaG1lbnQgZGlzYyB3aXRoIGNyaXNwIGJhcmstYnJvd24gYm9yZGVyIChubyB0cmFuc3BhcmVuY3kgYmx1ciBvciBnbG93KVxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKGN4LCBjeSwgbWFwUiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLnNhbmQ7XG4gICAgY3R4LmZpbGwoKTtcbiAgICBjdHgubGluZVdpZHRoID0gMi44O1xuICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgIGN0eC5zdHJva2UoKTtcblxuICAgIGNvbnN0IHNjYWxlID0gKG1hcFIgLSA1KSAvIEFSRU5BX1JBRElVUztcblxuICAgIC8vIFNhZmUgem9uZSBjaXJjbGUgb24gbWluaW1hcCBpbiBCYXR0bGUgUm95YWxlXG4gICAgaWYgKHN0YXRlLm1vZGUgPT09ICdyb3lhbGUnICYmIHN0YXRlLnNhZmVab25lUmFkaXVzIDwgQVJFTkFfUkFESVVTKSB7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguYXJjKGN4LCBjeSwgc3RhdGUuc2FmZVpvbmVSYWRpdXMgKiBzY2FsZSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS53YXJuaW5nUmVkO1xuICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuNTtcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICB9XG5cbiAgICAvLyBQb3dlci11cCBibGlwc1xuICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmFjY2VudEFtYmVyO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc3RhdGUucG93ZXJVcHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSBzdGF0ZS5wb3dlclVwc1tpXTtcbiAgICAgIGN0eC5maWxsUmVjdChjeCArIHAueCAqIHNjYWxlIC0gMS40LCBjeSArIHAueSAqIHNjYWxlIC0gMS40LCAyLjgsIDIuOCk7XG4gICAgfVxuXG4gICAgLy8gUml2YWwgc25ha2VzICYgQm9zc1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc3RhdGUud29ybXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHdvcm0gPSBzdGF0ZS53b3Jtc1tpXTtcbiAgICAgIGlmICghd29ybS5hbGl2ZSB8fCB3b3JtLmlzUGxheWVyIHx8IHdvcm0uaGFzUG93ZXJVcCgnY2Ftb3VmbGFnZScpKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGlzTGVhZGVyID0gd29ybS5pZCA9PT0gc3RhdGUubGVhZGVySWQ7XG4gICAgICBjdHguZmlsbFN0eWxlID0gd29ybS5pc0Jvc3NcbiAgICAgICAgPyBQQUxFVFRFLndhcm5pbmdSZWRcbiAgICAgICAgOiBpc0xlYWRlclxuICAgICAgICAgID8gUEFMRVRURS5jbGF5XG4gICAgICAgICAgOiB3b3JtLnRlYW0gPT09IDFcbiAgICAgICAgICAgID8gUEFMRVRURS5mb3Jlc3RHcmVlblxuICAgICAgICAgICAgOiB3b3JtLnRlYW0gPT09IDJcbiAgICAgICAgICAgICAgPyBQQUxFVFRFLndhcm5pbmdSZWRcbiAgICAgICAgICAgICAgOiBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5hcmMoY3ggKyB3b3JtLnggKiBzY2FsZSwgY3kgKyB3b3JtLnkgKiBzY2FsZSwgd29ybS5pc0Jvc3MgPyAzLjggOiBpc0xlYWRlciA/IDIuOCA6IDEuOSwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICB9XG5cbiAgICAvLyBQbGF5ZXIgbWFya2VyXG4gICAgaWYgKHN0YXRlLnBsYXllciAmJiBzdGF0ZS5wbGF5ZXIuYWxpdmUpIHtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmZvcmVzdEdyZWVuO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmFyYyhjeCArIHN0YXRlLnBsYXllci54ICogc2NhbGUsIGN5ICsgc3RhdGUucGxheWVyLnkgKiBzY2FsZSwgMy44LCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguZmlsbCgpO1xuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5ib25lV2hpdGU7XG4gICAgICBjdHgubGluZVdpZHRoID0gMS42O1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgIH1cblxuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdKb3lzdGljayhjdHg6IENhbnZhc1JlbmRlcmluZ0NvbnRleHQyRCwgajogSm95c3RpY2tWaXN1YWwpOiB2b2lkIHtcbiAgICBjdHguc2F2ZSgpO1xuICAgIC8vIE91dGVyIHJpbmdcbiAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgY3R4LmFyYyhqLmJhc2VYLCBqLmJhc2VZLCBqLnJhZGl1cywgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5maWxsU3R5bGUgPSAncmdiYSgyMTYsIDE5OSwgMTU0LCAwLjM2KSc7XG4gICAgY3R4LmZpbGwoKTtcbiAgICBjdHgubGluZVdpZHRoID0gMi41O1xuICAgIGN0eC5zdHJva2VTdHlsZSA9ICdyZ2JhKDc0LCA1NCwgMzgsIDAuODUpJztcbiAgICBjdHguc3Ryb2tlKCk7XG5cbiAgICAvLyBDbGVhciBpbm5lciBkZWFkLXpvbmUgcmluZ1xuICAgIGlmIChqLmRlYWRab25lID4gMCkge1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmFyYyhqLmJhc2VYLCBqLmJhc2VZLCBqLmRlYWRab25lLCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguc2V0TGluZURhc2goWzQsIDRdKTtcbiAgICAgIGN0eC5saW5lV2lkdGggPSAxLjU7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSAncmdiYSg3NCwgNTQsIDM4LCAwLjQ1KSc7XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICBjdHguc2V0TGluZURhc2goW10pO1xuICAgIH1cblxuICAgIC8vIFRhY3RpbGUgdGh1bWIga25vYlxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKGoua25vYlgsIGoua25vYlksIGoucmFkaXVzICogMC40MiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmNsYXk7XG4gICAgY3R4LmZpbGwoKTtcbiAgICBjdHguc3Ryb2tlU3R5bGUgPSBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICBjdHgubGluZVdpZHRoID0gMi41O1xuICAgIGN0eC5zdHJva2UoKTtcbiAgICBjdHgucmVzdG9yZSgpO1xuICB9XG59XG4iLCAiaW1wb3J0IHR5cGUgeyBGb29kUGVsbGV0LCBQYXJ0aWNsZSwgUHJleVR5cGUgfSBmcm9tICcuL3R5cGVzJztcblxuZXhwb3J0IGNsYXNzIFNwYXRpYWxHcmlkPFQ+IHtcbiAgcHJpdmF0ZSBjZWxsU2l6ZTogbnVtYmVyO1xuICBwcml2YXRlIGludkNlbGxTaXplOiBudW1iZXI7XG4gIHByaXZhdGUgY2VsbHMgPSBuZXcgTWFwPG51bWJlciwgVFtdPigpO1xuICBwcml2YXRlIHBvb2xBcnJheXM6IFRbXVtdID0gW107XG5cbiAgY29uc3RydWN0b3IoY2VsbFNpemU6IG51bWJlcikge1xuICAgIHRoaXMuY2VsbFNpemUgPSBjZWxsU2l6ZTtcbiAgICB0aGlzLmludkNlbGxTaXplID0gMSAvIGNlbGxTaXplO1xuICB9XG5cbiAgcHJpdmF0ZSBoYXNoKGN4OiBudW1iZXIsIGN5OiBudW1iZXIpOiBudW1iZXIge1xuICAgIHJldHVybiAoKGN4ICsgNTEyKSA8PCAxMikgfCAoKGN5ICsgNTEyKSAmIDB4ZmZmKTtcbiAgfVxuXG4gIGNsZWFyKCk6IHZvaWQge1xuICAgIGZvciAoY29uc3QgYXJyIG9mIHRoaXMuY2VsbHMudmFsdWVzKCkpIHtcbiAgICAgIGFyci5sZW5ndGggPSAwO1xuICAgICAgdGhpcy5wb29sQXJyYXlzLnB1c2goYXJyKTtcbiAgICB9XG4gICAgdGhpcy5jZWxscy5jbGVhcigpO1xuICB9XG5cbiAgaW5zZXJ0KHg6IG51bWJlciwgeTogbnVtYmVyLCBpdGVtOiBUKTogdm9pZCB7XG4gICAgY29uc3QgY3ggPSBNYXRoLmZsb29yKHggKiB0aGlzLmludkNlbGxTaXplKTtcbiAgICBjb25zdCBjeSA9IE1hdGguZmxvb3IoeSAqIHRoaXMuaW52Q2VsbFNpemUpO1xuICAgIGNvbnN0IGtleSA9IHRoaXMuaGFzaChjeCwgY3kpO1xuICAgIGxldCBidWNrZXQgPSB0aGlzLmNlbGxzLmdldChrZXkpO1xuICAgIGlmICghYnVja2V0KSB7XG4gICAgICBidWNrZXQgPSB0aGlzLnBvb2xBcnJheXMucG9wKCkgPz8gW107XG4gICAgICB0aGlzLmNlbGxzLnNldChrZXksIGJ1Y2tldCk7XG4gICAgfVxuICAgIGJ1Y2tldC5wdXNoKGl0ZW0pO1xuICB9XG5cbiAgcXVlcnkoeDogbnVtYmVyLCB5OiBudW1iZXIsIHJhZGl1czogbnVtYmVyLCBvdXQ6IFRbXSk6IFRbXSB7XG4gICAgb3V0Lmxlbmd0aCA9IDA7XG4gICAgY29uc3QgbWluWCA9IE1hdGguZmxvb3IoKHggLSByYWRpdXMpICogdGhpcy5pbnZDZWxsU2l6ZSk7XG4gICAgY29uc3QgbWF4WCA9IE1hdGguZmxvb3IoKHggKyByYWRpdXMpICogdGhpcy5pbnZDZWxsU2l6ZSk7XG4gICAgY29uc3QgbWluWSA9IE1hdGguZmxvb3IoKHkgLSByYWRpdXMpICogdGhpcy5pbnZDZWxsU2l6ZSk7XG4gICAgY29uc3QgbWF4WSA9IE1hdGguZmxvb3IoKHkgKyByYWRpdXMpICogdGhpcy5pbnZDZWxsU2l6ZSk7XG4gICAgZm9yIChsZXQgY3ggPSBtaW5YOyBjeCA8PSBtYXhYOyBjeCsrKSB7XG4gICAgICBmb3IgKGxldCBjeSA9IG1pblk7IGN5IDw9IG1heFk7IGN5KyspIHtcbiAgICAgICAgY29uc3QgYnVja2V0ID0gdGhpcy5jZWxscy5nZXQodGhpcy5oYXNoKGN4LCBjeSkpO1xuICAgICAgICBpZiAoIWJ1Y2tldCkgY29udGludWU7XG4gICAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgYnVja2V0Lmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgb3V0LnB1c2goYnVja2V0W2ldKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gb3V0O1xuICB9XG59XG5cbmV4cG9ydCBpbnRlcmZhY2UgU2VnbWVudFJlZiB7XG4gIHdvcm1JZDogbnVtYmVyO1xuICB0ZWFtOiBudW1iZXI7XG4gIHNlZ0luZGV4OiBudW1iZXI7XG4gIHg6IG51bWJlcjtcbiAgeTogbnVtYmVyO1xuICByYWRpdXM6IG51bWJlcjtcbn1cblxuZXhwb3J0IGNsYXNzIEZvb2RQb29sIHtcbiAgcHVibGljIHJlYWRvbmx5IGl0ZW1zOiBGb29kUGVsbGV0W10gPSBbXTtcbiAgcHVibGljIGFjdGl2ZUNvdW50ID0gMDtcbiAgcHVibGljIHNwZWNpYWxDb3VudCA9IDA7XG4gIHByaXZhdGUgZnJlZUluZGljZXM6IG51bWJlcltdID0gW107XG5cbiAgY29uc3RydWN0b3IoY2FwYWNpdHkgPSAxNDAwKSB7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjYXBhY2l0eTsgaSsrKSB7XG4gICAgICB0aGlzLml0ZW1zLnB1c2goe1xuICAgICAgICBhY3RpdmU6IGZhbHNlLFxuICAgICAgICBpZDogaSxcbiAgICAgICAgeDogMCxcbiAgICAgICAgeTogMCxcbiAgICAgICAgdmFsdWU6IDEsXG4gICAgICAgIHJhZGl1czogOCxcbiAgICAgICAgY29sb3I6ICcjOEM3QTVCJyxcbiAgICAgICAgcHJleVR5cGU6ICdpbnNlY3QnLFxuICAgICAgICBpc1NwZWNpYWw6IGZhbHNlLFxuICAgICAgICBpc0Ryb3A6IGZhbHNlLFxuICAgICAgICBwdWxzZVBoYXNlOiBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDIsXG4gICAgICAgIGhlYWRpbmc6IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMixcbiAgICAgICAgdng6IDAsXG4gICAgICAgIHZ5OiAwLFxuICAgICAgfSk7XG4gICAgICB0aGlzLmZyZWVJbmRpY2VzLnB1c2goY2FwYWNpdHkgLSAxIC0gaSk7XG4gICAgfVxuICB9XG5cbiAgc3Bhd24oXG4gICAgeDogbnVtYmVyLFxuICAgIHk6IG51bWJlcixcbiAgICB2YWx1ZTogbnVtYmVyLFxuICAgIHJhZGl1czogbnVtYmVyLFxuICAgIGNvbG9yOiBzdHJpbmcsXG4gICAgcHJleVR5cGU6IFByZXlUeXBlID0gJ2luc2VjdCcsXG4gICAgaXNTcGVjaWFsID0gZmFsc2UsXG4gICAgaXNEcm9wID0gZmFsc2VcbiAgKTogRm9vZFBlbGxldCB8IG51bGwge1xuICAgIGNvbnN0IGlkeCA9IHRoaXMuZnJlZUluZGljZXMucG9wKCk7XG4gICAgaWYgKGlkeCA9PT0gdW5kZWZpbmVkKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBmID0gdGhpcy5pdGVtc1tpZHhdO1xuICAgIGYuYWN0aXZlID0gdHJ1ZTtcbiAgICBmLnggPSB4O1xuICAgIGYueSA9IHk7XG4gICAgZi52YWx1ZSA9IHZhbHVlO1xuICAgIGYucmFkaXVzID0gcmFkaXVzO1xuICAgIGYuY29sb3IgPSBjb2xvcjtcbiAgICBmLnByZXlUeXBlID0gcHJleVR5cGU7XG4gICAgZi5pc1NwZWNpYWwgPSBpc1NwZWNpYWw7XG4gICAgZi5pc0Ryb3AgPSBpc0Ryb3A7XG4gICAgZi5wdWxzZVBoYXNlID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgIGYuaGVhZGluZyA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICBmLnZ4ID0gMDtcbiAgICBmLnZ5ID0gMDtcbiAgICB0aGlzLmFjdGl2ZUNvdW50Kys7XG4gICAgaWYgKGlzU3BlY2lhbCkgdGhpcy5zcGVjaWFsQ291bnQrKztcbiAgICByZXR1cm4gZjtcbiAgfVxuXG4gIHJlbGVhc2UoZjogRm9vZFBlbGxldCk6IHZvaWQge1xuICAgIGlmICghZi5hY3RpdmUpIHJldHVybjtcbiAgICBmLmFjdGl2ZSA9IGZhbHNlO1xuICAgIHRoaXMuYWN0aXZlQ291bnQtLTtcbiAgICBpZiAoZi5pc1NwZWNpYWwpIHRoaXMuc3BlY2lhbENvdW50LS07XG4gICAgdGhpcy5mcmVlSW5kaWNlcy5wdXNoKGYuaWQpO1xuICB9XG5cbiAgY2xlYXIoKTogdm9pZCB7XG4gICAgdGhpcy5mcmVlSW5kaWNlcy5sZW5ndGggPSAwO1xuICAgIHRoaXMuYWN0aXZlQ291bnQgPSAwO1xuICAgIHRoaXMuc3BlY2lhbENvdW50ID0gMDtcbiAgICBmb3IgKGxldCBpID0gdGhpcy5pdGVtcy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgICAgdGhpcy5pdGVtc1tpXS5hY3RpdmUgPSBmYWxzZTtcbiAgICAgIHRoaXMuZnJlZUluZGljZXMucHVzaChpKTtcbiAgICB9XG4gIH1cbn1cblxuZXhwb3J0IGNsYXNzIFBhcnRpY2xlUG9vbCB7XG4gIHB1YmxpYyByZWFkb25seSBpdGVtczogUGFydGljbGVbXSA9IFtdO1xuICBwcml2YXRlIGN1cnNvciA9IDA7XG4gIHByaXZhdGUgbWF4UGFydGljbGVzOiBudW1iZXI7XG5cbiAgY29uc3RydWN0b3IoY2FwYWNpdHkgPSAyMjApIHtcbiAgICB0aGlzLm1heFBhcnRpY2xlcyA9IGNhcGFjaXR5O1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY2FwYWNpdHk7IGkrKykge1xuICAgICAgdGhpcy5pdGVtcy5wdXNoKHtcbiAgICAgICAgYWN0aXZlOiBmYWxzZSxcbiAgICAgICAgeDogMCxcbiAgICAgICAgeTogMCxcbiAgICAgICAgdng6IDAsXG4gICAgICAgIHZ5OiAwLFxuICAgICAgICByYWRpdXM6IDMsXG4gICAgICAgIGNvbG9yOiAnI0I1QTI3RScsXG4gICAgICAgIGFscGhhOiAxLFxuICAgICAgICBsaWZlOiAwLFxuICAgICAgICBtYXhMaWZlOiAwLjQ1LFxuICAgICAgICBzaGFwZTogJ2NpcmNsZScsXG4gICAgICAgIHJvdGF0aW9uOiAwLFxuICAgICAgICB2Um90OiAwLFxuICAgICAgfSk7XG4gICAgfVxuICB9XG5cbiAgc2V0TWF4UGFydGljbGVzKGxpbWl0OiBudW1iZXIpOiB2b2lkIHtcbiAgICB0aGlzLm1heFBhcnRpY2xlcyA9IE1hdGgubWF4KDIwLCBNYXRoLm1pbih0aGlzLml0ZW1zLmxlbmd0aCwgTWF0aC5mbG9vcihsaW1pdCkpKTtcbiAgICBmb3IgKGxldCBpID0gdGhpcy5tYXhQYXJ0aWNsZXM7IGkgPCB0aGlzLml0ZW1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICB0aGlzLml0ZW1zW2ldLmFjdGl2ZSA9IGZhbHNlO1xuICAgIH1cbiAgICBpZiAodGhpcy5jdXJzb3IgPj0gdGhpcy5tYXhQYXJ0aWNsZXMpIHtcbiAgICAgIHRoaXMuY3Vyc29yID0gMDtcbiAgICB9XG4gIH1cblxuICBidXJzdChcbiAgICB4OiBudW1iZXIsXG4gICAgeTogbnVtYmVyLFxuICAgIGNvbG9yOiBzdHJpbmcsXG4gICAgY291bnQ6IG51bWJlcixcbiAgICBzcGVlZCA9IDExMCxcbiAgICByYWRpdXMgPSA0LFxuICAgIHNoYXBlOiAnY2lyY2xlJyB8ICdmbGFrZScgfCAnbGVhZicgPSAnY2lyY2xlJ1xuICApOiB2b2lkIHtcbiAgICBjb25zdCBjYXAgPSB0aGlzLm1heFBhcnRpY2xlcztcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGNvdW50OyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLml0ZW1zW3RoaXMuY3Vyc29yXTtcbiAgICAgIHRoaXMuY3Vyc29yID0gKHRoaXMuY3Vyc29yICsgMSkgJSBjYXA7XG4gICAgICBjb25zdCBhbmcgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgICBjb25zdCBzcGQgPSBzcGVlZCAqICgwLjMgKyBNYXRoLnJhbmRvbSgpICogMC44KTtcbiAgICAgIHAuYWN0aXZlID0gdHJ1ZTtcbiAgICAgIHAueCA9IHggKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiA2O1xuICAgICAgcC55ID0geSArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDY7XG4gICAgICBwLnZ4ID0gTWF0aC5jb3MoYW5nKSAqIHNwZDtcbiAgICAgIHAudnkgPSBNYXRoLnNpbihhbmcpICogc3BkO1xuICAgICAgcC5yYWRpdXMgPSByYWRpdXMgKiAoMC42NSArIE1hdGgucmFuZG9tKCkgKiAwLjY1KTtcbiAgICAgIHAuY29sb3IgPSBjb2xvcjtcbiAgICAgIHAuYWxwaGEgPSAwLjk7XG4gICAgICBwLm1heExpZmUgPSAwLjM0ICsgTWF0aC5yYW5kb20oKSAqIDAuMzY7XG4gICAgICBwLmxpZmUgPSBwLm1heExpZmU7XG4gICAgICBwLnNoYXBlID0gc2hhcGU7XG4gICAgICBwLnJvdGF0aW9uID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgICAgcC52Um90ID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogNjtcbiAgICB9XG4gIH1cblxuICB1cGRhdGUoZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5pdGVtcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgcCA9IHRoaXMuaXRlbXNbaV07XG4gICAgICBpZiAoIXAuYWN0aXZlKSBjb250aW51ZTtcbiAgICAgIHAubGlmZSAtPSBkdDtcbiAgICAgIGlmIChwLmxpZmUgPD0gMCkge1xuICAgICAgICBwLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cbiAgICAgIHAueCArPSBwLnZ4ICogZHQ7XG4gICAgICBwLnkgKz0gcC52eSAqIGR0O1xuICAgICAgcC52eCAqPSAwLjkxO1xuICAgICAgcC52eSAqPSAwLjkxO1xuICAgICAgcC5yb3RhdGlvbiArPSBwLnZSb3QgKiBkdDtcbiAgICAgIHAuYWxwaGEgPSAocC5saWZlIC8gcC5tYXhMaWZlKSAqIDAuODg7XG4gICAgfVxuICB9XG5cbiAgY2xlYXIoKTogdm9pZCB7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLml0ZW1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICB0aGlzLml0ZW1zW2ldLmFjdGl2ZSA9IGZhbHNlO1xuICAgIH1cbiAgfVxufVxuIiwgImltcG9ydCB7XG4gIEJPT1NUX01BU1NfQ09TVF9QRVJfU0VDLFxuICBQT1dFUlVQX0lORk8sXG4gIFNIRURfTUlMRVNUT05FUyxcbiAgVkVOT01fQ09PTERPV04sXG4gIFZFTk9NX1NMT1dfRkFDVE9SLFxuICBXT1JNX0JBU0VfU1BFRUQsXG4gIFdPUk1fQk9PU1RfTVVMVElQTElFUixcbiAgV09STV9NSU5fTUFTUyxcbiAgV09STV9TVEFSVF9NQVNTLFxuICBXT1JNX1RVUk5fUkFURSxcbn0gZnJvbSAnLi9jb25maWcnO1xuaW1wb3J0IHR5cGUgeyBBY3RpdmVQb3dlclVwLCBCb3RQZXJzb25hbGl0eSwgUG93ZXJVcFR5cGUsIFNraW5EZWYsIFZlYzIgfSBmcm9tICcuL3R5cGVzJztcblxubGV0IG5leHRXb3JtSWQgPSAxO1xuXG5leHBvcnQgY2xhc3MgV29ybSB7XG4gIHB1YmxpYyByZWFkb25seSBpZDogbnVtYmVyO1xuICBwdWJsaWMgbmFtZTogc3RyaW5nO1xuICBwdWJsaWMgaXNQbGF5ZXI6IGJvb2xlYW47XG4gIHB1YmxpYyBwZXJzb25hbGl0eTogQm90UGVyc29uYWxpdHk7XG4gIHB1YmxpYyBza2luOiBTa2luRGVmO1xuXG4gIHB1YmxpYyB4OiBudW1iZXI7XG4gIHB1YmxpYyB5OiBudW1iZXI7XG4gIHB1YmxpYyBhbmdsZTogbnVtYmVyO1xuICBwdWJsaWMgdGFyZ2V0QW5nbGU6IG51bWJlcjtcbiAgcHVibGljIHNwZWVkID0gV09STV9CQVNFX1NQRUVEO1xuICBwdWJsaWMgbWFzczogbnVtYmVyO1xuICBwdWJsaWMgc2NvcmUgPSAwO1xuICBwdWJsaWMga2lsbHMgPSAwO1xuICBwdWJsaWMgYWxpdmUgPSB0cnVlO1xuICBwdWJsaWMgZHlpbmdUaW1lciA9IDA7IC8vID4gMCB3aGlsZSBzbHVtcGluZyAmIGZhZGluZyBpbnRvIHByZXlcbiAgcHVibGljIHRlYW0gPSAwOyAvLyAwID0gRkZBLCAxID0gRm9yZXN0L0VtZXJhbGQsIDIgPSBDbGF5L0NyaW1zb25cbiAgcHVibGljIGlzQm9zcyA9IGZhbHNlO1xuXG4gIHB1YmxpYyB3YW50c0Jvb3N0ID0gZmFsc2U7XG4gIHB1YmxpYyBpc0Jvb3N0aW5nID0gZmFsc2U7XG4gIHByaXZhdGUgYm9vc3REcm9wQWNjdW0gPSAwO1xuXG4gIC8vIFJlYWxpc3RpYyBzbmFrZSBwaHlzaW9sb2d5ICYgYWJpbGl0aWVzXG4gIHB1YmxpYyBodW5nZXIgPSAxMDA7IC8vIDAuLjEwMFxuICBwdWJsaWMgdmVub21Db29sZG93biA9IDA7XG4gIHB1YmxpYyBzbG93VGltZXIgPSAwO1xuICBwdWJsaWMgc2hlZFRpbWVyID0gMDsgLy8gYWN0aXZlIHNoZWRkaW5nIHZpc3VhbFxuICBwdWJsaWMgc2hlZEJvb3N0VGltZXIgPSAwOyAvLyB0ZW1wb3Jhcnkgc3BlZWQgYm9vc3QgYWZ0ZXIgc2hlZGRpbmdcbiAgcHVibGljIG5leHRTaGVkSW5kZXggPSAwO1xuICBwdWJsaWMgaXNIaWRkZW4gPSBmYWxzZTtcblxuICAvLyBIZWFkICYgYm9keSBhbmltYXRpb24gc3RhdGVzXG4gIHB1YmxpYyB3aWdnbGVQaGFzZSA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgcHVibGljIGhlYWRUaWx0ID0gMDsgLy8gbGVhbnMgaW50byB0dXJuc1xuICBwdWJsaWMgbW91dGhPcGVuID0gMDsgLy8gMC4uMSBvcGVucyB3aGVuIGVhdGluZ1xuICBwdWJsaWMgdG9uZ3VlVGltZXIgPSAxLjYgKyBNYXRoLnJhbmRvbSgpICogMi4yO1xuICBwdWJsaWMgdG9uZ3VlT3V0ID0gMDsgLy8gMC4uMVxuICBwdWJsaWMgbmVhckZvb2QgPSBmYWxzZTtcbiAgcHVibGljIGV5ZUxvb2tBbmdsZSA9IDA7XG4gIHB1YmxpYyBob29kRmxhcmUgPSAwOyAvLyAwLi4xIGZvciBLaW5nIENvYnJhXG4gIHB1YmxpYyByYXR0bGVQaGFzZSA9IDA7IC8vIGZvciBXZXN0ZXJuIERpYW1vbmRiYWNrXG5cbiAgcHVibGljIHNlZ21lbnRzOiBWZWMyW10gPSBbXTtcbiAgcHVibGljIHBhdGg6IFZlYzJbXSA9IFtdO1xuICBwdWJsaWMgcG93ZXJVcHM6IEFjdGl2ZVBvd2VyVXBbXSA9IFtdO1xuICBwdWJsaWMgaW52dWxuVGltZXIgPSAwO1xuXG4gIC8vIEFJIG1lbW9yeVxuICBwdWJsaWMgYWlUaW1lciA9IDA7XG4gIHB1YmxpYyBhaVRhcmdldEFuZ2xlID0gMDtcbiAgcHVibGljIGFpV2FuZGVyRGlyID0gMTtcbiAgcHVibGljIGFpQ2lyY2xlVGltZXIgPSAwO1xuXG4gIGNvbnN0cnVjdG9yKFxuICAgIG5hbWU6IHN0cmluZyxcbiAgICB4OiBudW1iZXIsXG4gICAgeTogbnVtYmVyLFxuICAgIHNraW46IFNraW5EZWYsXG4gICAgaXNQbGF5ZXI6IGJvb2xlYW4sXG4gICAgcGVyc29uYWxpdHk6IEJvdFBlcnNvbmFsaXR5ID0gJ2NvbGxlY3RvcicsXG4gICAgc3RhcnRNYXNzID0gV09STV9TVEFSVF9NQVNTLFxuICAgIHRlYW0gPSAwLFxuICAgIGlzQm9zcyA9IGZhbHNlXG4gICkge1xuICAgIHRoaXMuaWQgPSBuZXh0V29ybUlkKys7XG4gICAgdGhpcy5uYW1lID0gbmFtZTtcbiAgICB0aGlzLnggPSB4O1xuICAgIHRoaXMueSA9IHk7XG4gICAgdGhpcy5za2luID0gc2tpbjtcbiAgICB0aGlzLmlzUGxheWVyID0gaXNQbGF5ZXI7XG4gICAgdGhpcy5wZXJzb25hbGl0eSA9IHBlcnNvbmFsaXR5O1xuICAgIHRoaXMubWFzcyA9IHN0YXJ0TWFzcztcbiAgICB0aGlzLnRlYW0gPSB0ZWFtO1xuICAgIHRoaXMuaXNCb3NzID0gaXNCb3NzO1xuICAgIHRoaXMuc2NvcmUgPSBNYXRoLmZsb29yKChzdGFydE1hc3MgLSBXT1JNX01JTl9NQVNTKSAqIDUpO1xuICAgIHRoaXMuYW5nbGUgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgdGhpcy50YXJnZXRBbmdsZSA9IHRoaXMuYW5nbGU7XG4gICAgdGhpcy5haVRhcmdldEFuZ2xlID0gdGhpcy5hbmdsZTtcbiAgICB0aGlzLmV5ZUxvb2tBbmdsZSA9IHRoaXMuYW5nbGU7XG5cbiAgICAvLyBBZHZhbmNlIHNoZWQgbWlsZXN0b25lIGluZGV4IHBhc3Qgc3RhcnRpbmcgbWFzc1xuICAgIHdoaWxlIChcbiAgICAgIHRoaXMubmV4dFNoZWRJbmRleCA8IFNIRURfTUlMRVNUT05FUy5sZW5ndGggJiZcbiAgICAgIFNIRURfTUlMRVNUT05FU1t0aGlzLm5leHRTaGVkSW5kZXhdIDw9IHN0YXJ0TWFzc1xuICAgICkge1xuICAgICAgdGhpcy5uZXh0U2hlZEluZGV4Kys7XG4gICAgfVxuXG4gICAgY29uc3QgY291bnQgPSB0aGlzLnRhcmdldFNlZ21lbnRDb3VudCgpO1xuICAgIGNvbnN0IHNwYWNpbmcgPSB0aGlzLnNlZ21lbnRTcGFjaW5nKCk7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjb3VudDsgaSsrKSB7XG4gICAgICBjb25zdCBzeCA9IHggLSBNYXRoLmNvcyh0aGlzLmFuZ2xlKSAqIGkgKiBzcGFjaW5nO1xuICAgICAgY29uc3Qgc3kgPSB5IC0gTWF0aC5zaW4odGhpcy5hbmdsZSkgKiBpICogc3BhY2luZztcbiAgICAgIHRoaXMuc2VnbWVudHMucHVzaCh7IHg6IHN4LCB5OiBzeSB9KTtcbiAgICB9XG4gICAgY29uc3QgcGF0aExlbiA9IE1hdGgubWF4KDQ4LCBjb3VudCAqIDQpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcGF0aExlbjsgaSsrKSB7XG4gICAgICB0aGlzLnBhdGgucHVzaCh7XG4gICAgICAgIHg6IHggLSBNYXRoLmNvcyh0aGlzLmFuZ2xlKSAqIGkgKiAoc3BhY2luZyAqIDAuNDUpLFxuICAgICAgICB5OiB5IC0gTWF0aC5zaW4odGhpcy5hbmdsZSkgKiBpICogKHNwYWNpbmcgKiAwLjQ1KSxcbiAgICAgIH0pO1xuICAgIH1cbiAgfVxuXG4gIGdldCByYWRpdXMoKTogbnVtYmVyIHtcbiAgICAvLyBTbG93IHJlYWxpc3RpYyB0aGlja25lc3MgZ3Jvd3RoIGFzIHNuYWtlIGdldHMgbG9uZ2VyXG4gICAgY29uc3QgYmFzZSA9IHRoaXMuaXNCb3NzID8gMjIgOiAxMS4yO1xuICAgIGNvbnN0IGdyb3d0aCA9IE1hdGgucG93KE1hdGgubWF4KDAsIHRoaXMubWFzcyAtIDEwKSwgMC4zNCkgKiAodGhpcy5pc0Jvc3MgPyAyLjQgOiAxLjk1KTtcbiAgICByZXR1cm4gTWF0aC5taW4odGhpcy5pc0Jvc3MgPyAzNiA6IDI3LCBiYXNlICsgZ3Jvd3RoKTtcbiAgfVxuXG4gIC8qKlxuICAgKiBSZWFsaXN0aWMgYW5hdG9taWNhbCB3aWR0aCBtdWx0aXBsaWVyIGFsb25nIHRoZSBzbmFrZSdzIGxlbmd0aDpcbiAgICogdCA9IDAgYXQgbmVjay9oZWFkIGp1bmN0aW9uLCB0ID0gMSBhdCBwb2ludGVkIHRhaWwgdGlwLlxuICAgKiBOYXJyb3dlciBuZWNrICh+MC43NiksIHRoaWNrZXN0IGFyb3VuZCAzNS00NSUgZnJvbSBoZWFkICh+MS4xMiksIHRoaW4gcG9pbnRlZCB0YWlsICh+MC4xMCkuXG4gICAqL1xuICBwdWJsaWMgd2lkdGhBdCh0OiBudW1iZXIpOiBudW1iZXIge1xuICAgIGlmICh0IDwgMC4wOCkge1xuICAgICAgLy8gTmFycm93IG5lY2sgcmlnaHQgYmVoaW5kIHdlZGdlIGhlYWRcbiAgICAgIGNvbnN0IHUgPSB0IC8gMC4wODtcbiAgICAgIHJldHVybiAwLjc2ICsgdSAqIDAuMTQ7XG4gICAgfVxuICAgIGlmICh0IDwgMC40KSB7XG4gICAgICAvLyBTd2VsbCB0byB0aGlja2VzdCBtaWRzZWN0aW9uIGF0IDM1LTQ1JVxuICAgICAgY29uc3QgdSA9ICh0IC0gMC4wOCkgLyAwLjMyO1xuICAgICAgcmV0dXJuIDAuOTAgKyBNYXRoLnNpbih1ICogTWF0aC5QSSAqIDAuNSkgKiAwLjIyO1xuICAgIH1cbiAgICAvLyBTbW9vdGggdGFwZXIgZG93biB0byB0aGluIHBvaW50ZWQgdGFpbFxuICAgIGNvbnN0IHUgPSAodCAtIDAuNCkgLyAwLjY7XG4gICAgcmV0dXJuIE1hdGgubWF4KDAuMDksIDEuMTIgKiBNYXRoLnBvdygxIC0gdSwgMS4yOCkpO1xuICB9XG5cbiAgZ2V0IGxlbmd0aFN0YXQoKTogbnVtYmVyIHtcbiAgICByZXR1cm4gTWF0aC5mbG9vcih0aGlzLm1hc3MpO1xuICB9XG5cbiAgdGFyZ2V0U2VnbWVudENvdW50KCk6IG51bWJlciB7XG4gICAgY29uc3QgY2FwID0gdGhpcy5pc0Jvc3MgPyAxNDAgOiAxODU7XG4gICAgcmV0dXJuIE1hdGgubWF4KDEyLCBNYXRoLm1pbihjYXAsIE1hdGguZmxvb3IoMTIgKyBNYXRoLnBvdyh0aGlzLm1hc3MsIDAuNykgKiAyLjA1KSkpO1xuICB9XG5cbiAgc2VnbWVudFNwYWNpbmcoKTogbnVtYmVyIHtcbiAgICByZXR1cm4gdGhpcy5yYWRpdXMgKiAwLjcyO1xuICB9XG5cbiAgaGFzUG93ZXJVcCh0eXBlOiBQb3dlclVwVHlwZSk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLnBvd2VyVXBzLnNvbWUoKHApID0+IHAudHlwZSA9PT0gdHlwZSAmJiBwLnJlbWFpbmluZyA+IDApO1xuICB9XG5cbiAgYWRkUG93ZXJVcCh0eXBlOiBQb3dlclVwVHlwZSwgY3VzdG9tRHVyYXRpb24/OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBkdXIgPSBjdXN0b21EdXJhdGlvbiA/PyBQT1dFUlVQX0lORk9bdHlwZV0uZHVyYXRpb247XG4gICAgY29uc3QgZXhpc3RpbmcgPSB0aGlzLnBvd2VyVXBzLmZpbmQoKHApID0+IHAudHlwZSA9PT0gdHlwZSk7XG4gICAgaWYgKGV4aXN0aW5nKSB7XG4gICAgICBleGlzdGluZy5yZW1haW5pbmcgPSBNYXRoLm1heChleGlzdGluZy5yZW1haW5pbmcsIGR1cik7XG4gICAgICBleGlzdGluZy5kdXJhdGlvbiA9IE1hdGgubWF4KGV4aXN0aW5nLmR1cmF0aW9uLCBkdXIpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLnBvd2VyVXBzLnB1c2goeyB0eXBlLCByZW1haW5pbmc6IGR1ciwgZHVyYXRpb246IGR1ciB9KTtcbiAgICB9XG4gIH1cblxuICBjb25zdW1lU2hpZWxkKCk6IGJvb2xlYW4ge1xuICAgIGNvbnN0IGlkeCA9IHRoaXMucG93ZXJVcHMuZmluZEluZGV4KChwKSA9PiBwLnR5cGUgPT09ICdzaGllbGQnKTtcbiAgICBpZiAoaWR4ID09PSAtMSkgcmV0dXJuIGZhbHNlO1xuICAgIHRoaXMucG93ZXJVcHMuc3BsaWNlKGlkeCwgMSk7XG4gICAgdGhpcy5pbnZ1bG5UaW1lciA9IDEuMzU7XG4gICAgcmV0dXJuIHRydWU7XG4gIH1cblxuICBjYW5TcGl0VmVub20oKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMuYWxpdmUgJiYgdGhpcy52ZW5vbUNvb2xkb3duIDw9IDA7XG4gIH1cblxuICB0cmlnZ2VyVmVub21Db29sZG93bigpOiB2b2lkIHtcbiAgICB0aGlzLnZlbm9tQ29vbGRvd24gPSBWRU5PTV9DT09MRE9XTjtcbiAgICB0aGlzLm1vdXRoT3BlbiA9IDEuMDtcbiAgfVxuXG4gIGFkZEZvb2QodmFsdWU6IG51bWJlciwgaHVuZ2VyUmVzdG9yZSA9IDE0KTogeyBnYWluZWRTY29yZTogbnVtYmVyOyB0cmlnZ2VyZWRTaGVkOiBib29sZWFuIH0ge1xuICAgIGNvbnN0IG11bHQgPSB0aGlzLmhhc1Bvd2VyVXAoJ2RvdWJsZScpID8gMiA6IDE7XG4gICAgY29uc3QgZ2FpbmVkU2NvcmUgPSBNYXRoLnJvdW5kKHZhbHVlICogMTAgKiBtdWx0KTtcbiAgICB0aGlzLnNjb3JlICs9IGdhaW5lZFNjb3JlO1xuICAgIHRoaXMubWFzcyArPSB2YWx1ZSAqIDAuODU7XG4gICAgdGhpcy5odW5nZXIgPSBNYXRoLm1pbigxMDAsIHRoaXMuaHVuZ2VyICsgaHVuZ2VyUmVzdG9yZSk7XG4gICAgdGhpcy5tb3V0aE9wZW4gPSBNYXRoLm1pbigxLCB0aGlzLm1vdXRoT3BlbiArIDAuODUpO1xuXG4gICAgbGV0IHRyaWdnZXJlZFNoZWQgPSBmYWxzZTtcbiAgICBpZiAoXG4gICAgICAhdGhpcy5pc0Jvc3MgJiZcbiAgICAgIHRoaXMubmV4dFNoZWRJbmRleCA8IFNIRURfTUlMRVNUT05FUy5sZW5ndGggJiZcbiAgICAgIHRoaXMubWFzcyA+PSBTSEVEX01JTEVTVE9ORVNbdGhpcy5uZXh0U2hlZEluZGV4XVxuICAgICkge1xuICAgICAgdGhpcy5uZXh0U2hlZEluZGV4Kys7XG4gICAgICB0aGlzLnNoZWRUaW1lciA9IDEuMztcbiAgICAgIHRoaXMuc2hlZEJvb3N0VGltZXIgPSA0LjA7XG4gICAgICB0cmlnZ2VyZWRTaGVkID0gdHJ1ZTtcbiAgICB9XG5cbiAgICByZXR1cm4geyBnYWluZWRTY29yZSwgdHJpZ2dlcmVkU2hlZCB9O1xuICB9XG5cbiAgdXBkYXRlKGR0OiBudW1iZXIsIG9uRHJvcFBlbGxldDogKHg6IG51bWJlciwgeTogbnVtYmVyLCBjb2xvcjogc3RyaW5nKSA9PiB2b2lkKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmFsaXZlKSB7XG4gICAgICBpZiAodGhpcy5keWluZ1RpbWVyID4gMCkge1xuICAgICAgICB0aGlzLmR5aW5nVGltZXIgPSBNYXRoLm1heCgwLCB0aGlzLmR5aW5nVGltZXIgLSBkdCk7XG4gICAgICAgIHRoaXMuaGVhZFRpbHQgKz0gKDAuNTUgLSB0aGlzLmhlYWRUaWx0KSAqIE1hdGgubWluKDEsIGR0ICogNik7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gUG93ZXItdXAgY291bnRkb3duc1xuICAgIGZvciAobGV0IGkgPSB0aGlzLnBvd2VyVXBzLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICB0aGlzLnBvd2VyVXBzW2ldLnJlbWFpbmluZyAtPSBkdDtcbiAgICAgIGlmICh0aGlzLnBvd2VyVXBzW2ldLnJlbWFpbmluZyA8PSAwKSB7XG4gICAgICAgIHRoaXMucG93ZXJVcHMuc3BsaWNlKGksIDEpO1xuICAgICAgfVxuICAgIH1cblxuICAgIGlmICh0aGlzLmludnVsblRpbWVyID4gMCkgdGhpcy5pbnZ1bG5UaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuaW52dWxuVGltZXIgLSBkdCk7XG4gICAgaWYgKHRoaXMudmVub21Db29sZG93biA+IDApIHRoaXMudmVub21Db29sZG93biA9IE1hdGgubWF4KDAsIHRoaXMudmVub21Db29sZG93biAtIGR0KTtcbiAgICBpZiAodGhpcy5zbG93VGltZXIgPiAwKSB0aGlzLnNsb3dUaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuc2xvd1RpbWVyIC0gZHQpO1xuICAgIGlmICh0aGlzLnNoZWRUaW1lciA+IDApIHRoaXMuc2hlZFRpbWVyID0gTWF0aC5tYXgoMCwgdGhpcy5zaGVkVGltZXIgLSBkdCk7XG4gICAgaWYgKHRoaXMuc2hlZEJvb3N0VGltZXIgPiAwKSB0aGlzLnNoZWRCb29zdFRpbWVyID0gTWF0aC5tYXgoMCwgdGhpcy5zaGVkQm9vc3RUaW1lciAtIGR0KTtcblxuICAgIC8vIEh1bmdlciBkcmFpbiAoZ2VudGxlLCBrZWVwcyBzbmFrZSBmb3JhZ2luZylcbiAgICBpZiAodGhpcy5pc1BsYXllcikge1xuICAgICAgY29uc3QgZHJhaW5SYXRlID0gdGhpcy5pc0Jvb3N0aW5nID8gMi40IDogMS4zNTtcbiAgICAgIHRoaXMuaHVuZ2VyID0gTWF0aC5tYXgoMCwgdGhpcy5odW5nZXIgLSBkcmFpblJhdGUgKiBkdCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuaHVuZ2VyID0gTWF0aC5tYXgoNDAsIHRoaXMuaHVuZ2VyIC0gMC42ICogZHQpO1xuICAgIH1cblxuICAgIC8vIE1vdXRoICYgdG9uZ3VlIGFuaW1hdGlvbnNcbiAgICBpZiAodGhpcy5tb3V0aE9wZW4gPiAwKSB7XG4gICAgICB0aGlzLm1vdXRoT3BlbiA9IE1hdGgubWF4KDAsIHRoaXMubW91dGhPcGVuIC0gZHQgKiAzLjQpO1xuICAgIH1cbiAgICB0aGlzLnRvbmd1ZVRpbWVyIC09IGR0ICogKHRoaXMubmVhckZvb2QgPyAyLjQgOiAxLjApO1xuICAgIGlmICh0aGlzLnRvbmd1ZVRpbWVyIDw9IDApIHtcbiAgICAgIGlmICh0aGlzLnRvbmd1ZU91dCA+IDApIHtcbiAgICAgICAgdGhpcy50b25ndWVPdXQgPSAwO1xuICAgICAgICB0aGlzLnRvbmd1ZVRpbWVyID0gdGhpcy5uZWFyRm9vZCA/IDAuOCArIE1hdGgucmFuZG9tKCkgKiAwLjcgOiAyLjQgKyBNYXRoLnJhbmRvbSgpICogMi4yO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy50b25ndWVPdXQgPSAxO1xuICAgICAgICB0aGlzLnRvbmd1ZVRpbWVyID0gMC4zNDtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBTdGVlcmluZyBpbnRlcnBvbGF0aW9uICsgaGVhZCB0aWx0IGludG8gdHVybnNcbiAgICBsZXQgZGlmZiA9IHRoaXMudGFyZ2V0QW5nbGUgLSB0aGlzLmFuZ2xlO1xuICAgIHdoaWxlIChkaWZmID4gTWF0aC5QSSkgZGlmZiAtPSBNYXRoLlBJICogMjtcbiAgICB3aGlsZSAoZGlmZiA8IC1NYXRoLlBJKSBkaWZmICs9IE1hdGguUEkgKiAyO1xuICAgIGNvbnN0IHR1cm5TY2FsZSA9IE1hdGgubWF4KDAuNjIsICh0aGlzLmlzQm9zcyA/IDAuNzIgOiAxLjA0KSAtIHRoaXMucmFkaXVzICogMC4wMTEpO1xuICAgIGNvbnN0IG1heFR1cm4gPSBXT1JNX1RVUk5fUkFURSAqIHR1cm5TY2FsZSAqIGR0O1xuICAgIGxldCBhcHBsaWVkVHVybiA9IDA7XG4gICAgaWYgKE1hdGguYWJzKGRpZmYpIDw9IG1heFR1cm4pIHtcbiAgICAgIGFwcGxpZWRUdXJuID0gZGlmZjtcbiAgICAgIHRoaXMuYW5nbGUgPSB0aGlzLnRhcmdldEFuZ2xlO1xuICAgIH0gZWxzZSB7XG4gICAgICBhcHBsaWVkVHVybiA9IE1hdGguc2lnbihkaWZmKSAqIG1heFR1cm47XG4gICAgICB0aGlzLmFuZ2xlICs9IGFwcGxpZWRUdXJuO1xuICAgIH1cblxuICAgIGNvbnN0IGRlc2lyZWRUaWx0ID0gTWF0aC5tYXgoLTAuMjgsIE1hdGgubWluKDAuMjgsIChhcHBsaWVkVHVybiAvIE1hdGgubWF4KDAuMDAxLCBkdCkpICogMC4wNjUpKTtcbiAgICB0aGlzLmhlYWRUaWx0ICs9IChkZXNpcmVkVGlsdCAtIHRoaXMuaGVhZFRpbHQpICogTWF0aC5taW4oMSwgZHQgKiAxMCk7XG5cbiAgICAvLyBTcGVlZCwgQm9vc3QsIEh1bmdlciBwZW5hbHR5LCBWZW5vbSBzbG93LCBTaGVkIGJvb3N0XG4gICAgY29uc3QgZnJlZVNwZWVkID0gdGhpcy5oYXNQb3dlclVwKCdzcGVlZCcpIHx8IHRoaXMuc2hlZEJvb3N0VGltZXIgPiAwO1xuICAgIGNvbnN0IGNhblBhaWRCb29zdCA9IHRoaXMud2FudHNCb29zdCAmJiB0aGlzLm1hc3MgPiBXT1JNX01JTl9NQVNTICsgMS41O1xuICAgIHRoaXMuaXNCb29zdGluZyA9IGZyZWVTcGVlZCB8fCBjYW5QYWlkQm9vc3Q7XG5cbiAgICBsZXQgc3BlZWRNdWx0ID0gMS4wO1xuICAgIGlmICh0aGlzLmlzQm9zcykgc3BlZWRNdWx0ICo9IDAuODY7XG4gICAgaWYgKHRoaXMuaXNCb29zdGluZykgc3BlZWRNdWx0ICo9IFdPUk1fQk9PU1RfTVVMVElQTElFUjtcbiAgICBpZiAodGhpcy5zaGVkQm9vc3RUaW1lciA+IDApIHNwZWVkTXVsdCAqPSAxLjE1O1xuICAgIGlmICh0aGlzLnNsb3dUaW1lciA+IDApIHNwZWVkTXVsdCAqPSBWRU5PTV9TTE9XX0ZBQ1RPUjtcbiAgICBpZiAodGhpcy5odW5nZXIgPCAyNSkge1xuICAgICAgLy8gTG93IGh1bmdlciBzbG93cyBtb3ZlbWVudCBzbW9vdGhseSB1cCB0byAxOCVcbiAgICAgIHNwZWVkTXVsdCAqPSAwLjgyICsgKHRoaXMuaHVuZ2VyIC8gMjUpICogMC4xODtcbiAgICB9XG5cbiAgICBjb25zdCB0YXJnZXRTcGQgPSBXT1JNX0JBU0VfU1BFRUQgKiBzcGVlZE11bHQ7XG4gICAgdGhpcy5zcGVlZCArPSAodGFyZ2V0U3BkIC0gdGhpcy5zcGVlZCkgKiBNYXRoLm1pbigxLCBkdCAqIDExKTtcblxuICAgIC8vIFNwZWNpZXMgc3BlY2lhbHM6IEtpbmcgQ29icmEgaG9vZCBmbGFyZSAmIFJhdHRsZXNuYWtlIHJhdHRsZSBwaGFzZVxuICAgIGNvbnN0IHRhcmdldEhvb2QgPSB0aGlzLnNraW4uaGFzSG9vZCAmJiB0aGlzLmlzQm9vc3RpbmcgPyAxIDogMDtcbiAgICB0aGlzLmhvb2RGbGFyZSArPSAodGFyZ2V0SG9vZCAtIHRoaXMuaG9vZEZsYXJlKSAqIE1hdGgubWluKDEsIGR0ICogNyk7XG4gICAgaWYgKHRoaXMuc2tpbi5oYXNSYXR0bGUgJiYgdGhpcy5pc0Jvb3N0aW5nKSB7XG4gICAgICB0aGlzLnJhdHRsZVBoYXNlICs9IGR0ICogNDg7XG4gICAgfVxuXG4gICAgaWYgKHRoaXMuaXNCb29zdGluZyAmJiAhZnJlZVNwZWVkKSB7XG4gICAgICBjb25zdCBsb3NzID0gQk9PU1RfTUFTU19DT1NUX1BFUl9TRUMgKiBkdDtcbiAgICAgIHRoaXMubWFzcyA9IE1hdGgubWF4KFdPUk1fTUlOX01BU1MsIHRoaXMubWFzcyAtIGxvc3MpO1xuICAgICAgdGhpcy5ib29zdERyb3BBY2N1bSArPSBkdDtcbiAgICAgIGlmICh0aGlzLmJvb3N0RHJvcEFjY3VtID49IDAuMjgpIHtcbiAgICAgICAgdGhpcy5ib29zdERyb3BBY2N1bSA9IDA7XG4gICAgICAgIGNvbnN0IHRhaWwgPSB0aGlzLnNlZ21lbnRzW3RoaXMuc2VnbWVudHMubGVuZ3RoIC0gMV0gPz8geyB4OiB0aGlzLngsIHk6IHRoaXMueSB9O1xuICAgICAgICBvbkRyb3BQZWxsZXQoXG4gICAgICAgICAgdGFpbC54ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogOCxcbiAgICAgICAgICB0YWlsLnkgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiA4LFxuICAgICAgICAgIHRoaXMuc2tpbi5iYXNlQ29sb3JcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBNb3ZlIGhlYWQgZm9yd2FyZFxuICAgIHRoaXMueCArPSBNYXRoLmNvcyh0aGlzLmFuZ2xlKSAqIHRoaXMuc3BlZWQgKiBkdDtcbiAgICB0aGlzLnkgKz0gTWF0aC5zaW4odGhpcy5hbmdsZSkgKiB0aGlzLnNwZWVkICogZHQ7XG4gICAgLy8gU21vb3RoIFMtc2hhcGVkIHNsaXRoZXIgcGhhc2UgdHJhdmVscyBoZWFkLXRvLXRhaWxcbiAgICB0aGlzLndpZ2dsZVBoYXNlICs9IGR0ICogKHRoaXMuaXNCb29zdGluZyA/IDExLjUgOiA2LjQpO1xuXG4gICAgLy8gUmVjb3JkIGhlYWQgaW50byBwYXRoXG4gICAgY29uc3QgaGVhZFBhdGggPSB0aGlzLnBhdGhbMF07XG4gICAgY29uc3Qgc3RlcERpc3QgPSBNYXRoLm1heCgzLjUsIHRoaXMuc2VnbWVudFNwYWNpbmcoKSAqIDAuNDUpO1xuICAgIGNvbnN0IGR4ID0gdGhpcy54IC0gaGVhZFBhdGgueDtcbiAgICBjb25zdCBkeSA9IHRoaXMueSAtIGhlYWRQYXRoLnk7XG4gICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR5KTtcbiAgICBpZiAoZGlzdCA+PSBzdGVwRGlzdCkge1xuICAgICAgY29uc3Qgc3RlcHMgPSBNYXRoLm1pbig2LCBNYXRoLmZsb29yKGRpc3QgLyBzdGVwRGlzdCkpO1xuICAgICAgZm9yIChsZXQgcyA9IDE7IHMgPD0gc3RlcHM7IHMrKykge1xuICAgICAgICBjb25zdCB0ID0gcyAvIHN0ZXBzO1xuICAgICAgICB0aGlzLnBhdGgudW5zaGlmdCh7XG4gICAgICAgICAgeDogaGVhZFBhdGgueCArIGR4ICogdCxcbiAgICAgICAgICB5OiBoZWFkUGF0aC55ICsgZHkgKiB0LFxuICAgICAgICB9KTtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgaGVhZFBhdGgueCA9IHRoaXMueDtcbiAgICAgIGhlYWRQYXRoLnkgPSB0aGlzLnk7XG4gICAgfVxuXG4gICAgLy8gUmVidWlsZCBzbW9vdGggc2VnbWVudHMgYWxvbmcgcGF0aFxuICAgIGNvbnN0IGRlc2lyZWRDb3VudCA9IHRoaXMudGFyZ2V0U2VnbWVudENvdW50KCk7XG4gICAgY29uc3Qgc3BhY2luZyA9IHRoaXMuc2VnbWVudFNwYWNpbmcoKTtcbiAgICB0aGlzLnNlZ21lbnRzLmxlbmd0aCA9IDA7XG4gICAgdGhpcy5zZWdtZW50cy5wdXNoKHsgeDogdGhpcy54LCB5OiB0aGlzLnkgfSk7XG5cbiAgICBsZXQgYWNjdW0gPSAwO1xuICAgIGxldCBwcmV2ID0gdGhpcy5wYXRoWzBdO1xuICAgIGxldCBwSWR4ID0gMTtcbiAgICB3aGlsZSAodGhpcy5zZWdtZW50cy5sZW5ndGggPCBkZXNpcmVkQ291bnQgJiYgcElkeCA8IHRoaXMucGF0aC5sZW5ndGgpIHtcbiAgICAgIGNvbnN0IGN1cnIgPSB0aGlzLnBhdGhbcElkeF07XG4gICAgICBjb25zdCBzZWdEID0gTWF0aC5oeXBvdChjdXJyLnggLSBwcmV2LngsIGN1cnIueSAtIHByZXYueSk7XG4gICAgICBpZiAoYWNjdW0gKyBzZWdEID49IHNwYWNpbmcpIHtcbiAgICAgICAgY29uc3QgcmVtYWluID0gc3BhY2luZyAtIGFjY3VtO1xuICAgICAgICBjb25zdCByYXRpbyA9IHNlZ0QgPiAwLjAwMDEgPyByZW1haW4gLyBzZWdEIDogMDtcbiAgICAgICAgY29uc3QgbnggPSBwcmV2LnggKyAoY3Vyci54IC0gcHJldi54KSAqIHJhdGlvO1xuICAgICAgICBjb25zdCBueSA9IHByZXYueSArIChjdXJyLnkgLSBwcmV2LnkpICogcmF0aW87XG4gICAgICAgIHRoaXMuc2VnbWVudHMucHVzaCh7IHg6IG54LCB5OiBueSB9KTtcbiAgICAgICAgcHJldiA9IHsgeDogbngsIHk6IG55IH07XG4gICAgICAgIGFjY3VtID0gMDtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFjY3VtICs9IHNlZ0Q7XG4gICAgICAgIHByZXYgPSBjdXJyO1xuICAgICAgICBwSWR4Kys7XG4gICAgICB9XG4gICAgfVxuXG4gICAgY29uc3QgbWF4UGF0aCA9IE1hdGgubWF4KDY0LCBwSWR4ICsgMjQpO1xuICAgIGlmICh0aGlzLnBhdGgubGVuZ3RoID4gbWF4UGF0aCkge1xuICAgICAgdGhpcy5wYXRoLmxlbmd0aCA9IG1heFBhdGg7XG4gICAgfVxuICB9XG59XG4iLCAiaW1wb3J0IHsgdXBkYXRlQm90QUkgfSBmcm9tICcuL2FpJztcbmltcG9ydCB0eXBlIHsgU291bmRTeXN0ZW0gfSBmcm9tICcuL2F1ZGlvJztcbmltcG9ydCB7XG4gIEFSRU5BX1JBRElVUyxcbiAgQkFTRV9GT09EX1RBUkdFVCxcbiAgQk9UX0NPVU5ULFxuICBCT1RfTkFNRVMsXG4gIGdldEJpb21lQnlJZCxcbiAgZ2V0U2tpbkJ5SWQsXG4gIEhJRElOR19TUE9UX0NPVU5ULFxuICBISUdIX1NDT1JFX01JTEVTVE9ORSxcbiAgUEFMRVRURSxcbiAgUE9XRVJVUF9JTkZPLFxuICBQT1dFUlVQX1RBUkdFVCxcbiAgUE9XRVJVUF9UWVBFUyxcbiAgUFJFWV9TVEFUUyxcbiAgUFJFWV9UWVBFUyxcbiAgUkVBQ1RJT05fSUNPTlMsXG4gIFNLSU5TLFxuICBTUEVDSUFMX0ZPT0RfVEFSR0VULFxuICBURUFNX1RBUkdFVF9TQ09SRSxcbiAgVElNRURfTU9ERV9TRUNPTkRTLFxuICBWRU5PTV9DT09MRE9XTixcbiAgVkVOT01fU0xPV19EVVJBVElPTixcbiAgVkVOT01fU1BFRUQsXG4gIFdPUk1fU1RBUlRfTUFTUyxcbn0gZnJvbSAnLi9jb25maWcnO1xuaW1wb3J0IHsgQXJlbmFSZW5kZXJlciwgdHlwZSBKb3lzdGlja1Zpc3VhbCB9IGZyb20gJy4vcmVuZGVyZXInO1xuaW1wb3J0IHsgRm9vZFBvb2wsIFBhcnRpY2xlUG9vbCwgU3BhdGlhbEdyaWQsIHR5cGUgU2VnbWVudFJlZiB9IGZyb20gJy4vc3BhdGlhbCc7XG5pbXBvcnQgdHlwZSB7IFNhdmVNYW5hZ2VyIH0gZnJvbSAnLi9zdG9yYWdlJztcbmltcG9ydCB0eXBlIHtcbiAgQmlvbWVEZWNvcixcbiAgQm90UGVyc29uYWxpdHksXG4gIEVhZ2xlRXZlbnQsXG4gIEZsb2F0aW5nRW1vamksXG4gIEZvb2RQZWxsZXQsXG4gIEdhbWVNb2RlLFxuICBIaWRpbmdTcG90LFxuICBIdWRVcGRhdGVEYXRhLFxuICBMZWFkZXJib2FyZEVudHJ5LFxuICBQb3dlclVwT3JiLFxuICBQcmV5VHlwZSxcbiAgUXVhbGl0eUxldmVsLFxuICBSdW5TdW1tYXJ5LFxuICBTYWZlSW5zZXRzLFxuICBTY3JlZW5TdGF0ZSxcbiAgVmVub21Qcm9qZWN0aWxlLFxufSBmcm9tICcuL3R5cGVzJztcbmltcG9ydCB7IFdvcm0gfSBmcm9tICcuL3dvcm0nO1xuXG5leHBvcnQgaW50ZXJmYWNlIEdhbWVDYWxsYmFja3Mge1xuICBvbkh1ZFVwZGF0ZTogKGRhdGE6IEh1ZFVwZGF0ZURhdGEpID0+IHZvaWQ7XG4gIG9uVG9hc3Q6ICh0ZXh0OiBzdHJpbmcsIGNvbG9yPzogc3RyaW5nKSA9PiB2b2lkO1xuICBvbkdhbWVPdmVyOiAoc3VtbWFyeTogUnVuU3VtbWFyeSkgPT4gdm9pZDtcbiAgb25TY3JlZW5DaGFuZ2U6IChzY3JlZW46IFNjcmVlblN0YXRlKSA9PiB2b2lkO1xufVxuXG5leHBvcnQgY2xhc3MgSGlzc3NHYW1lIHtcbiAgcHVibGljIHNjcmVlbjogU2NyZWVuU3RhdGUgPSAndGl0bGUnO1xuICBwdWJsaWMgbW9kZTogR2FtZU1vZGUgPSAnY2xhc3NpYyc7XG4gIHB1YmxpYyByZW5kZXJlcjogQXJlbmFSZW5kZXJlcjtcbiAgcHJpdmF0ZSBzYXZlOiBTYXZlTWFuYWdlcjtcbiAgcHJpdmF0ZSBzb3VuZDogU291bmRTeXN0ZW07XG4gIHByaXZhdGUgY2FsbGJhY2tzOiBHYW1lQ2FsbGJhY2tzO1xuXG4gIHB1YmxpYyB3b3JtczogV29ybVtdID0gW107XG4gIHB1YmxpYyBwbGF5ZXI6IFdvcm0gfCBudWxsID0gbnVsbDtcbiAgcHVibGljIGZvb2RQb29sID0gbmV3IEZvb2RQb29sKDE0MDApO1xuICBwdWJsaWMgcGFydGljbGVzID0gbmV3IFBhcnRpY2xlUG9vbCgyMjApO1xuICBwdWJsaWMgcG93ZXJVcHM6IFBvd2VyVXBPcmJbXSA9IFtdO1xuICBwdWJsaWMgdmVub21Qcm9qZWN0aWxlczogVmVub21Qcm9qZWN0aWxlW10gPSBbXTtcbiAgcHVibGljIGhpZGluZ1Nwb3RzOiBIaWRpbmdTcG90W10gPSBbXTtcbiAgcHVibGljIGRlY29yOiBCaW9tZURlY29yW10gPSBbXTtcbiAgcHVibGljIGVtb2ppczogRmxvYXRpbmdFbW9qaVtdID0gW107XG5cbiAgcHVibGljIHNhZmVab25lUmFkaXVzID0gQVJFTkFfUkFESVVTO1xuICBwdWJsaWMgZWZmZWN0aXZlUXVhbGl0eTogUXVhbGl0eUxldmVsID0gJ2hpZ2gnO1xuICBwdWJsaWMgZWFnbGU6IEVhZ2xlRXZlbnQgPSB7XG4gICAgYWN0aXZlOiBmYWxzZSxcbiAgICBwaGFzZTogJ3dhcm5pbmcnLFxuICAgIHRpbWVyOiAwLFxuICAgIHg6IDAsXG4gICAgeTogMCxcbiAgICBzdGFydFg6IDAsXG4gICAgc3RhcnRZOiAwLFxuICAgIHRhcmdldFg6IDAsXG4gICAgdGFyZ2V0WTogMCxcbiAgICB0YXJnZXRXb3JtSWQ6IG51bGwsXG4gICAgYW5nbGU6IDAsXG4gICAgd2luZ1BoYXNlOiAwLFxuICAgIGdyYWJiZWQ6IGZhbHNlLFxuICB9O1xuXG4gIHByaXZhdGUgZm9vZEdyaWQgPSBuZXcgU3BhdGlhbEdyaWQ8Rm9vZFBlbGxldD4oMTQwKTtcbiAgcHJpdmF0ZSBzZWdHcmlkID0gbmV3IFNwYXRpYWxHcmlkPFNlZ21lbnRSZWY+KDkwKTtcbiAgcHJpdmF0ZSBmb29kUXVlcnlCdWY6IEZvb2RQZWxsZXRbXSA9IFtdO1xuICBwcml2YXRlIHNlZ1F1ZXJ5QnVmOiBTZWdtZW50UmVmW10gPSBbXTtcbiAgcHJpdmF0ZSB3b3JtQnlJZCA9IG5ldyBNYXA8bnVtYmVyLCBXb3JtPigpO1xuXG4gIHByaXZhdGUgbmV4dFBvd2VyVXBJZCA9IDE7XG4gIHByaXZhdGUgbmV4dFZlbm9tSWQgPSAxO1xuICBwcml2YXRlIGNhbVggPSAwO1xuICBwcml2YXRlIGNhbVkgPSAwO1xuICBwcml2YXRlIHpvb20gPSAxO1xuICBwcml2YXRlIGVsYXBzZWRUaW1lID0gMDtcbiAgcHJpdmF0ZSBydW5UaW1lID0gMDtcbiAgcHJpdmF0ZSBydW5NYXhMZW5ndGggPSBXT1JNX1NUQVJUX01BU1M7XG4gIHByaXZhdGUgZGVhdGhTaGFrZSA9IDA7XG4gIHByaXZhdGUgcmV2aXZlZFRoaXNSdW4gPSBmYWxzZTtcbiAgcHJpdmF0ZSBzYXZlZFJldml2ZU1hc3MgPSBXT1JNX1NUQVJUX01BU1M7XG4gIHByaXZhdGUgc2F2ZWRSZXZpdmVTY29yZSA9IDA7XG4gIHByaXZhdGUgc2F2ZWRSZXZpdmVLaWxscyA9IDA7XG4gIHByaXZhdGUgY2FjaGVkTGVhZGVySWQgPSAtMTtcblxuICBwcml2YXRlIGh1ZEFjY3VtID0gMDtcbiAgcHJpdmF0ZSBib3RSZXNwYXduQWNjdW0gPSAwO1xuICBwcml2YXRlIGJvb3N0RHVzdEFjY3VtID0gMDtcbiAgcHJpdmF0ZSBlYWdsZUNvb2xkb3duID0gNDY7XG4gIHByaXZhdGUgYm9zc0Nvb2xkb3duID0gMzg7XG4gIHByaXZhdGUgcmFmSWQgPSAwO1xuICBwcml2YXRlIGxhc3RGcmFtZVRpbWUgPSAwO1xuICBwcml2YXRlIGxhc3RSZW5kZXJUaW1lID0gMDtcblxuICAvLyBBdXRvLXF1YWxpdHkgRlBTIHRyYWNraW5nXG4gIHByaXZhdGUgZnBzRnJhbWVDb3VudCA9IDA7XG4gIHByaXZhdGUgZnBzQWNjdW1TZWMgPSAwO1xuICBwcml2YXRlIGxvd0Zwc1N0cmVhayA9IDA7XG4gIHByaXZhdGUgaGlnaEZwc1N0cmVhayA9IDA7XG5cbiAgLy8gSGFwdGljICYgYXVkaW8gcGFjaW5nXG4gIHByaXZhdGUgbGFzdEVhdFZpYmVNcyA9IDA7XG4gIHByaXZhdGUgd2FzUGxheWVyQm9vc3RpbmcgPSBmYWxzZTtcbiAgcHJpdmF0ZSBib29zdFZpYmVBY2N1bSA9IDA7XG4gIHByaXZhdGUgbmVhck1pc3NDb29sZG93biA9IDA7XG5cbiAgLy8gU2FmZSBhcmVhIGluc2V0cyBmb3IgY2FudmFzIEhVRCBlbGVtZW50cyAobWluaW1hcClcbiAgcHJpdmF0ZSBzYWZlSW5zZXRzOiBTYWZlSW5zZXRzID0geyB0b3A6IDAsIHJpZ2h0OiAwLCBib3R0b206IDAsIGxlZnQ6IDAgfTtcbiAgcHJpdmF0ZSBzYWZlUHJvYmVFbDogSFRNTERpdkVsZW1lbnQgfCBudWxsID0gbnVsbDtcblxuICAvLyBJbnB1dHNcbiAgcHJpdmF0ZSBtb3VzZVggPSAwO1xuICBwcml2YXRlIG1vdXNlWSA9IDA7XG4gIHByaXZhdGUgaGFzTW91c2UgPSBmYWxzZTtcbiAgcHJpdmF0ZSBrZXlzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIHByaXZhdGUgbW91c2VCb29zdCA9IGZhbHNlO1xuICBwcml2YXRlIHRvdWNoQm9vc3QgPSBmYWxzZTtcbiAgcHJpdmF0ZSBpc0NvYXJzZVBvaW50ZXIgPSBmYWxzZTtcbiAgcHJpdmF0ZSBqb3lzdGlja1RvdWNoSWQ6IG51bWJlciB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGpveXN0aWNrOiBKb3lzdGlja1Zpc3VhbCA9IHtcbiAgICBhY3RpdmU6IGZhbHNlLFxuICAgIGJhc2VYOiAwLFxuICAgIGJhc2VZOiAwLFxuICAgIGtub2JYOiAwLFxuICAgIGtub2JZOiAwLFxuICAgIHJhZGl1czogNTYsXG4gICAgZGVhZFpvbmU6IDEyLFxuICB9O1xuICBwcml2YXRlIGpveXN0aWNrQW5nbGU6IG51bWJlciB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGdhbWVwYWRWZW5vbVdhc0Rvd24gPSBmYWxzZTtcblxuICBjb25zdHJ1Y3RvcihcbiAgICBjYW52YXM6IEhUTUxDYW52YXNFbGVtZW50LFxuICAgIHNhdmU6IFNhdmVNYW5hZ2VyLFxuICAgIHNvdW5kOiBTb3VuZFN5c3RlbSxcbiAgICBjYWxsYmFja3M6IEdhbWVDYWxsYmFja3NcbiAgKSB7XG4gICAgdGhpcy5yZW5kZXJlciA9IG5ldyBBcmVuYVJlbmRlcmVyKGNhbnZhcyk7XG4gICAgdGhpcy5zYXZlID0gc2F2ZTtcbiAgICB0aGlzLnNvdW5kID0gc291bmQ7XG4gICAgdGhpcy5jYWxsYmFja3MgPSBjYWxsYmFja3M7XG4gICAgdGhpcy5pc0NvYXJzZVBvaW50ZXIgPVxuICAgICAgdHlwZW9mIHdpbmRvdy5tYXRjaE1lZGlhID09PSAnZnVuY3Rpb24nICYmIHdpbmRvdy5tYXRjaE1lZGlhKCcocG9pbnRlcjogY29hcnNlKScpLm1hdGNoZXM7XG5cbiAgICB0aGlzLmVmZmVjdGl2ZVF1YWxpdHkgPVxuICAgICAgdGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MucXVhbGl0eSA9PT0gJ2F1dG8nXG4gICAgICAgID8gdGhpcy5pc0NvYXJzZVBvaW50ZXJcbiAgICAgICAgICA/ICdtZWRpdW0nXG4gICAgICAgICAgOiAnaGlnaCdcbiAgICAgICAgOiB0aGlzLnNhdmUuZGF0YS5zZXR0aW5ncy5xdWFsaXR5O1xuXG4gICAgdGhpcy5pbml0U2FmZUFyZWFQcm9iZSgpO1xuICAgIHRoaXMuc3luY1F1YWxpdHlBbmRQZXJmb3JtYW5jZSgpO1xuICAgIHRoaXMuc291bmQuc2V0QmlvbWUodGhpcy5zYXZlLmRhdGEuc2VsZWN0ZWRCaW9tZSk7XG4gICAgdGhpcy5iaW5kSW5wdXRzKGNhbnZhcyk7XG4gICAgdGhpcy5pbml0QXR0cmFjdEFyZW5hKCk7XG4gIH1cblxuICBwcml2YXRlIGluaXRTYWZlQXJlYVByb2JlKCk6IHZvaWQge1xuICAgIGNvbnN0IGVsID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnZGl2Jyk7XG4gICAgZWwuc3R5bGUuY3NzVGV4dCA9XG4gICAgICAncG9zaXRpb246Zml4ZWQ7dG9wOjA7bGVmdDowO3dpZHRoOjA7aGVpZ2h0OjA7dmlzaWJpbGl0eTpoaWRkZW47cG9pbnRlci1ldmVudHM6bm9uZTsnICtcbiAgICAgICdwYWRkaW5nOmVudihzYWZlLWFyZWEtaW5zZXQtdG9wLDBweCkgZW52KHNhZmUtYXJlYS1pbnNldC1yaWdodCwwcHgpIGVudihzYWZlLWFyZWEtaW5zZXQtYm90dG9tLDBweCkgZW52KHNhZmUtYXJlYS1pbnNldC1sZWZ0LDBweCk7JztcbiAgICBkb2N1bWVudC5ib2R5LmFwcGVuZENoaWxkKGVsKTtcbiAgICB0aGlzLnNhZmVQcm9iZUVsID0gZWw7XG4gICAgdGhpcy5yZWZyZXNoU2FmZUluc2V0cygpO1xuICB9XG5cbiAgcHVibGljIHJlZnJlc2hTYWZlSW5zZXRzKCk6IHZvaWQge1xuICAgIGlmICghdGhpcy5zYWZlUHJvYmVFbCkgcmV0dXJuO1xuICAgIGNvbnN0IGNzID0gd2luZG93LmdldENvbXB1dGVkU3R5bGUodGhpcy5zYWZlUHJvYmVFbCk7XG4gICAgdGhpcy5zYWZlSW5zZXRzID0ge1xuICAgICAgdG9wOiBwYXJzZUZsb2F0KGNzLnBhZGRpbmdUb3ApIHx8IDAsXG4gICAgICByaWdodDogcGFyc2VGbG9hdChjcy5wYWRkaW5nUmlnaHQpIHx8IDAsXG4gICAgICBib3R0b206IHBhcnNlRmxvYXQoY3MucGFkZGluZ0JvdHRvbSkgfHwgMCxcbiAgICAgIGxlZnQ6IHBhcnNlRmxvYXQoY3MucGFkZGluZ0xlZnQpIHx8IDAsXG4gICAgfTtcbiAgfVxuXG4gIHB1YmxpYyBzeW5jUXVhbGl0eUFuZFBlcmZvcm1hbmNlKCk6IHZvaWQge1xuICAgIGNvbnN0IHByZWYgPSB0aGlzLnNhdmUuZGF0YS5zZXR0aW5ncy5xdWFsaXR5O1xuICAgIGlmIChwcmVmICE9PSAnYXV0bycpIHtcbiAgICAgIHRoaXMuZWZmZWN0aXZlUXVhbGl0eSA9IHByZWY7XG4gICAgfVxuICAgIHRoaXMucmVuZGVyZXIuc2V0UXVhbGl0eURwcih0aGlzLmVmZmVjdGl2ZVF1YWxpdHkpO1xuICAgIGNvbnN0IG1heFAgPSB0aGlzLmVmZmVjdGl2ZVF1YWxpdHkgPT09ICdsb3cnID8gNjAgOiB0aGlzLmVmZmVjdGl2ZVF1YWxpdHkgPT09ICdtZWRpdW0nID8gMTMwIDogMjIwO1xuICAgIHRoaXMucGFydGljbGVzLnNldE1heFBhcnRpY2xlcyhtYXhQKTtcbiAgfVxuXG4gIHB1YmxpYyBpc1RvdWNoQ29udHJvbHNWaXNpYmxlKCk6IGJvb2xlYW4ge1xuICAgIGNvbnN0IHByZWYgPSB0aGlzLnNhdmUuZGF0YS5zZXR0aW5ncy50b3VjaENvbnRyb2xzO1xuICAgIGlmIChwcmVmID09PSAnb24nKSByZXR1cm4gdHJ1ZTtcbiAgICBpZiAocHJlZiA9PT0gJ29mZicpIHJldHVybiBmYWxzZTtcbiAgICByZXR1cm4gdGhpcy5pc0NvYXJzZVBvaW50ZXIgfHwgJ29udG91Y2hzdGFydCcgaW4gd2luZG93O1xuICB9XG5cbiAgcHVibGljIHZpYnJhdGUocGF0dGVybjogbnVtYmVyIHwgbnVtYmVyW10pOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MuaGFwdGljcykge1xuICAgICAgdHJ5IHtcbiAgICAgICAgbmF2aWdhdG9yLnZpYnJhdGU/LihwYXR0ZXJuKTtcbiAgICAgIH0gY2F0Y2gge1xuICAgICAgICAvLyBpZ25vcmUgdW5zdXBwb3J0ZWQgdmlicmF0aW9uIGVycm9yc1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYmluZElucHV0cyhjYW52YXM6IEhUTUxDYW52YXNFbGVtZW50KTogdm9pZCB7XG4gICAgY29uc3Qgb25SZXNpemUgPSAoKSA9PiB7XG4gICAgICB0aGlzLnJlbmRlcmVyLnJlc2l6ZSgpO1xuICAgICAgdGhpcy5yZWZyZXNoU2FmZUluc2V0cygpO1xuICAgIH07XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3Jlc2l6ZScsIG9uUmVzaXplKTtcbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignb3JpZW50YXRpb25jaGFuZ2UnLCAoKSA9PiB7XG4gICAgICB3aW5kb3cuc2V0VGltZW91dChvblJlc2l6ZSwgMTIwKTtcbiAgICB9KTtcblxuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdtb3VzZW1vdmUnLCAoZSkgPT4ge1xuICAgICAgdGhpcy5tb3VzZVggPSBlLmNsaWVudFg7XG4gICAgICB0aGlzLm1vdXNlWSA9IGUuY2xpZW50WTtcbiAgICAgIHRoaXMuaGFzTW91c2UgPSB0cnVlO1xuICAgIH0pO1xuXG4gICAgY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ21vdXNlZG93bicsIChlKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgICAgaWYgKGUuYnV0dG9uID09PSAwKSB7XG4gICAgICAgIHRoaXMubW91c2VCb29zdCA9IHRydWU7XG4gICAgICB9IGVsc2UgaWYgKGUuYnV0dG9uID09PSAyKSB7XG4gICAgICAgIHRoaXMudHJpZ2dlclBsYXllclZlbm9tKCk7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcignY29udGV4dG1lbnUnLCAoZSkgPT4ge1xuICAgICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycpIGUucHJldmVudERlZmF1bHQoKTtcbiAgICB9KTtcblxuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdtb3VzZXVwJywgKCkgPT4ge1xuICAgICAgdGhpcy5tb3VzZUJvb3N0ID0gZmFsc2U7XG4gICAgfSk7XG5cbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigna2V5ZG93bicsIChlKSA9PiB7XG4gICAgICBpZiAoZG9jdW1lbnQuYWN0aXZlRWxlbWVudCAmJiBkb2N1bWVudC5hY3RpdmVFbGVtZW50LnRhZ05hbWUgPT09ICdJTlBVVCcpIHJldHVybjtcbiAgICAgIHRoaXMua2V5cy5hZGQoZS5jb2RlKTtcbiAgICAgIGlmIChlLmNvZGUgPT09ICdFc2NhcGUnIHx8IGUuY29kZSA9PT0gJ0tleVAnKSB7XG4gICAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB0aGlzLnBhdXNlKCk7XG4gICAgICAgIGVsc2UgaWYgKHRoaXMuc2NyZWVuID09PSAncGF1c2VkJykgdGhpcy5yZXN1bWUoKTtcbiAgICAgIH1cbiAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAgIHRoaXMuc291bmQudW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgICAgaWYgKGUuY29kZSA9PT0gJ0tleUUnIHx8IGUuY29kZSA9PT0gJ0tleUYnKSB7XG4gICAgICAgICAgdGhpcy50cmlnZ2VyUGxheWVyVmVub20oKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoZS5jb2RlID09PSAnRGlnaXQxJykgdGhpcy50cmlnZ2VyRW1vamkoMCk7XG4gICAgICAgIGlmIChlLmNvZGUgPT09ICdEaWdpdDInKSB0aGlzLnRyaWdnZXJFbW9qaSgxKTtcbiAgICAgICAgaWYgKGUuY29kZSA9PT0gJ0RpZ2l0MycpIHRoaXMudHJpZ2dlckVtb2ppKDIpO1xuICAgICAgICBpZiAoZS5jb2RlID09PSAnRGlnaXQ0JykgdGhpcy50cmlnZ2VyRW1vamkoMyk7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigna2V5dXAnLCAoZSkgPT4ge1xuICAgICAgdGhpcy5rZXlzLmRlbGV0ZShlLmNvZGUpO1xuICAgIH0pO1xuXG4gICAgLy8gRmxvYXRpbmcgdmlydHVhbCBqb3lzdGljayBvbiBjYW52YXMgKGFwcGVhcnMgd2hlcmV2ZXIgc3RlZXJpbmcgdGh1bWIgdG91Y2hlcylcbiAgICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcihcbiAgICAgICd0b3VjaHN0YXJ0JyxcbiAgICAgIChlKSA9PiB7XG4gICAgICAgIHRoaXMuc291bmQudW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgICAgdGhpcy5pc0NvYXJzZVBvaW50ZXIgPSB0cnVlO1xuICAgICAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICAgIGNvbnN0IHsgd2lkdGggfSA9IHRoaXMucmVuZGVyZXIuZ2V0U2l6ZSgpO1xuICAgICAgICBjb25zdCBsZWZ0SGFuZGVkID0gdGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MuaGFuZGVkbmVzcyA9PT0gJ2xlZnQnO1xuICAgICAgICBjb25zdCB0b3BIdWRHdWFyZCA9IHRoaXMuc2FmZUluc2V0cy50b3AgKyA4NDtcblxuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IGUuY2hhbmdlZFRvdWNoZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCB0ID0gZS5jaGFuZ2VkVG91Y2hlc1tpXTtcbiAgICAgICAgICBpZiAodGhpcy5qb3lzdGlja1RvdWNoSWQgIT09IG51bGwpIGJyZWFrO1xuICAgICAgICAgIC8vIElnbm9yZSB0b3VjaGVzIGluIHRvcCBIVUQgc3RyaXAgb3IgZmFyIGludG8gdGhlIG9wcG9zaXRlIGFjdGlvbiBidXR0b24gem9uZVxuICAgICAgICAgIGlmICh0LmNsaWVudFkgPCB0b3BIdWRHdWFyZCkgY29udGludWU7XG4gICAgICAgICAgY29uc3QgaW5TdGVlclpvbmUgPSBsZWZ0SGFuZGVkID8gdC5jbGllbnRYID49IHdpZHRoICogMC4zMiA6IHQuY2xpZW50WCA8PSB3aWR0aCAqIDAuNjg7XG4gICAgICAgICAgaWYgKCFpblN0ZWVyWm9uZSkgY29udGludWU7XG5cbiAgICAgICAgICB0aGlzLmpveXN0aWNrVG91Y2hJZCA9IHQuaWRlbnRpZmllcjtcbiAgICAgICAgICB0aGlzLmpveXN0aWNrLmFjdGl2ZSA9IHRydWU7XG4gICAgICAgICAgdGhpcy5qb3lzdGljay5iYXNlWCA9IHQuY2xpZW50WDtcbiAgICAgICAgICB0aGlzLmpveXN0aWNrLmJhc2VZID0gdC5jbGllbnRZO1xuICAgICAgICAgIHRoaXMuam95c3RpY2sua25vYlggPSB0LmNsaWVudFg7XG4gICAgICAgICAgdGhpcy5qb3lzdGljay5rbm9iWSA9IHQuY2xpZW50WTtcbiAgICAgICAgfVxuICAgICAgfSxcbiAgICAgIHsgcGFzc2l2ZTogZmFsc2UgfVxuICAgICk7XG5cbiAgICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcihcbiAgICAgICd0b3VjaG1vdmUnLFxuICAgICAgKGUpID0+IHtcbiAgICAgICAgaWYgKHRoaXMuc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybjtcbiAgICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgICBpZiAodGhpcy5qb3lzdGlja1RvdWNoSWQgPT09IG51bGwpIHJldHVybjtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBlLmNoYW5nZWRUb3VjaGVzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgdCA9IGUuY2hhbmdlZFRvdWNoZXNbaV07XG4gICAgICAgICAgaWYgKHQuaWRlbnRpZmllciA9PT0gdGhpcy5qb3lzdGlja1RvdWNoSWQpIHtcbiAgICAgICAgICAgIGNvbnN0IGR4ID0gdC5jbGllbnRYIC0gdGhpcy5qb3lzdGljay5iYXNlWDtcbiAgICAgICAgICAgIGNvbnN0IGR5ID0gdC5jbGllbnRZIC0gdGhpcy5qb3lzdGljay5iYXNlWTtcbiAgICAgICAgICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KGR4LCBkeSk7XG4gICAgICAgICAgICBjb25zdCBjbGFtcGVkID0gTWF0aC5taW4oZGlzdCwgdGhpcy5qb3lzdGljay5yYWRpdXMpO1xuICAgICAgICAgICAgaWYgKGRpc3QgPiAwLjUpIHtcbiAgICAgICAgICAgICAgY29uc3QgYW5nID0gTWF0aC5hdGFuMihkeSwgZHgpO1xuICAgICAgICAgICAgICB0aGlzLmpveXN0aWNrLmtub2JYID0gdGhpcy5qb3lzdGljay5iYXNlWCArIE1hdGguY29zKGFuZykgKiBjbGFtcGVkO1xuICAgICAgICAgICAgICB0aGlzLmpveXN0aWNrLmtub2JZID0gdGhpcy5qb3lzdGljay5iYXNlWSArIE1hdGguc2luKGFuZykgKiBjbGFtcGVkO1xuICAgICAgICAgICAgICAvLyBSZXNwZWN0IGNsZWFyIGRlYWQgem9uZSBiZWZvcmUgdXBkYXRpbmcgc3RlZXJpbmcgaGVhZGluZ1xuICAgICAgICAgICAgICBpZiAoZGlzdCA+PSB0aGlzLmpveXN0aWNrLmRlYWRab25lKSB7XG4gICAgICAgICAgICAgICAgaWYgKHRoaXMuam95c3RpY2tBbmdsZSA9PT0gbnVsbCkge1xuICAgICAgICAgICAgICAgICAgdGhpcy5qb3lzdGlja0FuZ2xlID0gYW5nO1xuICAgICAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgICBsZXQgZGlmZiA9IGFuZyAtIHRoaXMuam95c3RpY2tBbmdsZTtcbiAgICAgICAgICAgICAgICAgIHdoaWxlIChkaWZmID4gTWF0aC5QSSkgZGlmZiAtPSBNYXRoLlBJICogMjtcbiAgICAgICAgICAgICAgICAgIHdoaWxlIChkaWZmIDwgLU1hdGguUEkpIGRpZmYgKz0gTWF0aC5QSSAqIDI7XG4gICAgICAgICAgICAgICAgICAvLyBTbW9vdGggc3RlZXJpbmcgYmxlbmRcbiAgICAgICAgICAgICAgICAgIHRoaXMuam95c3RpY2tBbmdsZSArPSBkaWZmICogMC40NTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0sXG4gICAgICB7IHBhc3NpdmU6IGZhbHNlIH1cbiAgICApO1xuXG4gICAgY29uc3QgZW5kVG91Y2ggPSAoZTogVG91Y2hFdmVudCkgPT4ge1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBlLmNoYW5nZWRUb3VjaGVzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGlmIChlLmNoYW5nZWRUb3VjaGVzW2ldLmlkZW50aWZpZXIgPT09IHRoaXMuam95c3RpY2tUb3VjaElkKSB7XG4gICAgICAgICAgdGhpcy5qb3lzdGlja1RvdWNoSWQgPSBudWxsO1xuICAgICAgICAgIHRoaXMuam95c3RpY2suYWN0aXZlID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9O1xuICAgIGNhbnZhcy5hZGRFdmVudExpc3RlbmVyKCd0b3VjaGVuZCcsIGVuZFRvdWNoLCB7IHBhc3NpdmU6IHRydWUgfSk7XG4gICAgY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ3RvdWNoY2FuY2VsJywgZW5kVG91Y2gsIHsgcGFzc2l2ZTogdHJ1ZSB9KTtcbiAgfVxuXG4gIHB1YmxpYyBzZXRUb3VjaEJvb3N0KGFjdGl2ZTogYm9vbGVhbik6IHZvaWQge1xuICAgIHRoaXMudG91Y2hCb29zdCA9IGFjdGl2ZTtcbiAgfVxuXG4gIHB1YmxpYyB0cmlnZ2VyUGxheWVyVmVub20oKTogYm9vbGVhbiB7XG4gICAgaWYgKCF0aGlzLnBsYXllciB8fCAhdGhpcy5wbGF5ZXIuY2FuU3BpdFZlbm9tKCkpIHJldHVybiBmYWxzZTtcbiAgICB0aGlzLnNwaXRWZW5vbSh0aGlzLnBsYXllcik7XG4gICAgcmV0dXJuIHRydWU7XG4gIH1cblxuICBwcml2YXRlIHNwaXRWZW5vbSh3b3JtOiBXb3JtKTogdm9pZCB7XG4gICAgd29ybS50cmlnZ2VyVmVub21Db29sZG93bigpO1xuICAgIGNvbnN0IGNvcyA9IE1hdGguY29zKHdvcm0uYW5nbGUpO1xuICAgIGNvbnN0IHNpbiA9IE1hdGguc2luKHdvcm0uYW5nbGUpO1xuICAgIHRoaXMudmVub21Qcm9qZWN0aWxlcy5wdXNoKHtcbiAgICAgIGlkOiB0aGlzLm5leHRWZW5vbUlkKyssXG4gICAgICBvd25lcklkOiB3b3JtLmlkLFxuICAgICAgb3duZXJUZWFtOiB3b3JtLnRlYW0sXG4gICAgICB4OiB3b3JtLnggKyBjb3MgKiAod29ybS5yYWRpdXMgKiAxLjYpLFxuICAgICAgeTogd29ybS55ICsgc2luICogKHdvcm0ucmFkaXVzICogMS42KSxcbiAgICAgIHZ4OiBjb3MgKiBWRU5PTV9TUEVFRCxcbiAgICAgIHZ5OiBzaW4gKiBWRU5PTV9TUEVFRCxcbiAgICAgIGxpZmU6IDAuOTUsXG4gICAgICByYWRpdXM6IDgsXG4gICAgfSk7XG4gICAgaWYgKHdvcm0uaXNQbGF5ZXIpIHtcbiAgICAgIHRoaXMuc291bmQucGxheVZlbm9tU3BpdCgpO1xuICAgICAgdGhpcy52aWJyYXRlKDE0KTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgdHJpZ2dlclNraW5DaGFuZ2VFZmZlY3QoKTogdm9pZCB7XG4gICAgY29uc3QgY3ggPSB0aGlzLnBsYXllciA/IHRoaXMucGxheWVyLnggOiB0aGlzLmNhbVg7XG4gICAgY29uc3QgY3kgPSB0aGlzLnBsYXllciA/IHRoaXMucGxheWVyLnkgOiB0aGlzLmNhbVk7XG4gICAgdGhpcy5wYXJ0aWNsZXMuYnVyc3QoY3gsIGN5LCBQQUxFVFRFLmJvbmVXaGl0ZSwgMTQsIDkwLCA1LCAnZmxha2UnKTtcbiAgfVxuXG4gIHB1YmxpYyB0cmlnZ2VyRW1vamkoc2xvdEluZGV4OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMucGxheWVyIHx8ICF0aGlzLnBsYXllci5hbGl2ZSkgcmV0dXJuO1xuICAgIGNvbnN0IHJlYWN0ID0gUkVBQ1RJT05fSUNPTlNbc2xvdEluZGV4XSA/PyBSRUFDVElPTl9JQ09OU1swXTtcbiAgICB0aGlzLmVtb2ppcy5wdXNoKHtcbiAgICAgIHg6IHRoaXMucGxheWVyLngsXG4gICAgICB5OiB0aGlzLnBsYXllci55IC0gdGhpcy5wbGF5ZXIucmFkaXVzIC0gMzIsXG4gICAgICBlbW9qaTogcmVhY3QubGFiZWwsXG4gICAgICBsaWZlOiAxLjM1LFxuICAgICAgbWF4TGlmZTogMS4zNSxcbiAgICB9KTtcbiAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICB9XG5cbiAgcHVibGljIGluaXRBdHRyYWN0QXJlbmEoKTogdm9pZCB7XG4gICAgdGhpcy5zY3JlZW4gPSAndGl0bGUnO1xuICAgIHRoaXMuc291bmQuc2V0Qm9vc3RpbmcoZmFsc2UpO1xuICAgIHRoaXMubmVhck1pc3NDb29sZG93biA9IDA7XG4gICAgdGhpcy53b3JtcyA9IFtdO1xuICAgIHRoaXMucGxheWVyID0gbnVsbDtcbiAgICB0aGlzLmZvb2RQb29sLmNsZWFyKCk7XG4gICAgdGhpcy5wYXJ0aWNsZXMuY2xlYXIoKTtcbiAgICB0aGlzLnBvd2VyVXBzID0gW107XG4gICAgdGhpcy52ZW5vbVByb2plY3RpbGVzID0gW107XG4gICAgdGhpcy5lbW9qaXMgPSBbXTtcbiAgICB0aGlzLnNhZmVab25lUmFkaXVzID0gQVJFTkFfUkFESVVTO1xuICAgIHRoaXMuZWFnbGUuYWN0aXZlID0gZmFsc2U7XG4gICAgdGhpcy5zb3VuZC5zZXRCaW9tZSh0aGlzLnNhdmUuZGF0YS5zZWxlY3RlZEJpb21lKTtcbiAgICB0aGlzLnBvcHVsYXRlQXJlbmFXb3JsZCgpO1xuICAgIHRoaXMuY2FtWCA9IDA7XG4gICAgdGhpcy5jYW1ZID0gMDtcbiAgICB0aGlzLnpvb20gPSAwLjg4O1xuICAgIHRoaXMuY2FsbGJhY2tzLm9uU2NyZWVuQ2hhbmdlKCd0aXRsZScpO1xuICB9XG5cbiAgcHVibGljIHN0YXJ0UnVuKG1vZGU6IEdhbWVNb2RlKTogdm9pZCB7XG4gICAgdGhpcy5tb2RlID0gbW9kZTtcbiAgICB0aGlzLnNjcmVlbiA9ICdwbGF5aW5nJztcbiAgICB0aGlzLnNvdW5kLnNldEJvb3N0aW5nKGZhbHNlKTtcbiAgICB0aGlzLm5lYXJNaXNzQ29vbGRvd24gPSAwO1xuICAgIHRoaXMud29ybXMgPSBbXTtcbiAgICB0aGlzLmZvb2RQb29sLmNsZWFyKCk7XG4gICAgdGhpcy5wYXJ0aWNsZXMuY2xlYXIoKTtcbiAgICB0aGlzLnBvd2VyVXBzID0gW107XG4gICAgdGhpcy52ZW5vbVByb2plY3RpbGVzID0gW107XG4gICAgdGhpcy5lbW9qaXMgPSBbXTtcbiAgICB0aGlzLnJ1blRpbWUgPSAwO1xuICAgIHRoaXMucnVuTWF4TGVuZ3RoID0gV09STV9TVEFSVF9NQVNTO1xuICAgIHRoaXMuZGVhdGhTaGFrZSA9IDA7XG4gICAgdGhpcy5yZXZpdmVkVGhpc1J1biA9IGZhbHNlO1xuICAgIHRoaXMuc2FmZVpvbmVSYWRpdXMgPSBBUkVOQV9SQURJVVM7XG4gICAgdGhpcy5lYWdsZS5hY3RpdmUgPSBmYWxzZTtcbiAgICB0aGlzLmVhZ2xlQ29vbGRvd24gPSA0NCArIE1hdGgucmFuZG9tKCkgKiAxNDtcbiAgICB0aGlzLmJvc3NDb29sZG93biA9IDM2O1xuICAgIHRoaXMuam95c3RpY2tBbmdsZSA9IG51bGw7XG4gICAgdGhpcy5qb3lzdGljay5hY3RpdmUgPSBmYWxzZTtcbiAgICB0aGlzLm1vdXNlQm9vc3QgPSBmYWxzZTtcbiAgICB0aGlzLnRvdWNoQm9vc3QgPSBmYWxzZTtcblxuICAgIHRoaXMuc291bmQuc2V0QmlvbWUodGhpcy5zYXZlLmRhdGEuc2VsZWN0ZWRCaW9tZSk7XG4gICAgdGhpcy5wb3B1bGF0ZUFyZW5hV29ybGQoKTtcblxuICAgIGNvbnN0IHNraW4gPSBnZXRTa2luQnlJZCh0aGlzLnNhdmUuZGF0YS5zZWxlY3RlZFNraW5JZCk7XG4gICAgdGhpcy5zYXZlLnJlY29yZFNraW5Vc2FnZShza2luLmlkKTtcbiAgICBjb25zdCBzcGF3blBvcyA9IHRoaXMucmFuZG9tU2FmZVBvaW50KDY4MCk7XG4gICAgY29uc3QgcGxheWVyVGVhbSA9IG1vZGUgPT09ICd0ZWFtJyA/IDEgOiAwO1xuXG4gICAgdGhpcy5wbGF5ZXIgPSBuZXcgV29ybShcbiAgICAgIHRoaXMuc2F2ZS5kYXRhLm5pY2tuYW1lIHx8ICdXaWxkU2VycGVudCcsXG4gICAgICBzcGF3blBvcy54LFxuICAgICAgc3Bhd25Qb3MueSxcbiAgICAgIHNraW4sXG4gICAgICB0cnVlLFxuICAgICAgJ2NvbGxlY3RvcicsXG4gICAgICBXT1JNX1NUQVJUX01BU1MsXG4gICAgICBwbGF5ZXJUZWFtLFxuICAgICAgZmFsc2VcbiAgICApO1xuICAgIHRoaXMucGxheWVyLmludnVsblRpbWVyID0gMi41O1xuXG4gICAgaWYgKG1vZGUgPT09ICd0aW1lZCcpIHtcbiAgICAgIHRoaXMuY2FsbGJhY2tzLm9uVG9hc3QoJzMtTWludXRlIEh1bnQ6IFJlYWNoIFJhbmsgIzEhJywgUEFMRVRURS5hY2NlbnRBbWJlcik7XG4gICAgfSBlbHNlIGlmIChtb2RlID09PSAncm95YWxlJykge1xuICAgICAgdGhpcy5jYWxsYmFja3Mub25Ub2FzdCgnQmF0dGxlIFJveWFsZTogU3RheSBJbnNpZGUgdGhlIFNhZmUgWm9uZSEnLCBQQUxFVFRFLndhcm5pbmdSZWQpO1xuICAgIH0gZWxzZSBpZiAobW9kZSA9PT0gJ3RlYW0nKSB7XG4gICAgICB0aGlzLmNhbGxiYWNrcy5vblRvYXN0KCdUZWFtIE1vZGU6IEVtZXJhbGQgRmFuZyB2cyBDcmltc29uIFZpcGVyIScsIFBBTEVUVEUubW9zcyk7XG4gICAgfVxuXG4gICAgdGhpcy53b3Jtcy5wdXNoKHRoaXMucGxheWVyKTtcbiAgICB0aGlzLmNhbVggPSB0aGlzLnBsYXllci54O1xuICAgIHRoaXMuY2FtWSA9IHRoaXMucGxheWVyLnk7XG4gICAgdGhpcy56b29tID0gMTtcbiAgICB0aGlzLmNhbGxiYWNrcy5vblNjcmVlbkNoYW5nZSgncGxheWluZycpO1xuICAgIHRoaXMucHVzaEh1ZFVwZGF0ZSgpO1xuICB9XG5cbiAgcHVibGljIHJldml2ZVBsYXllcigpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5yZXZpdmVkVGhpc1J1bikgcmV0dXJuO1xuICAgIHRoaXMucmV2aXZlZFRoaXNSdW4gPSB0cnVlO1xuICAgIHRoaXMuc2NyZWVuID0gJ3BsYXlpbmcnO1xuICAgIHRoaXMuc291bmQuc2V0Qm9vc3RpbmcoZmFsc2UpO1xuICAgIHRoaXMubmVhck1pc3NDb29sZG93biA9IDA7XG5cbiAgICBjb25zdCBza2luID0gZ2V0U2tpbkJ5SWQodGhpcy5zYXZlLmRhdGEuc2VsZWN0ZWRTa2luSWQpO1xuICAgIGNvbnN0IHNwYXduUG9zID0gdGhpcy5yYW5kb21TYWZlUG9pbnQoTWF0aC5taW4oOTAwLCB0aGlzLnNhZmVab25lUmFkaXVzIC0gMjQwKSk7XG4gICAgY29uc3QgcGxheWVyVGVhbSA9IHRoaXMubW9kZSA9PT0gJ3RlYW0nID8gMSA6IDA7XG4gICAgdGhpcy5wbGF5ZXIgPSBuZXcgV29ybShcbiAgICAgIHRoaXMuc2F2ZS5kYXRhLm5pY2tuYW1lIHx8ICdXaWxkU2VycGVudCcsXG4gICAgICBzcGF3blBvcy54LFxuICAgICAgc3Bhd25Qb3MueSxcbiAgICAgIHNraW4sXG4gICAgICB0cnVlLFxuICAgICAgJ2NvbGxlY3RvcicsXG4gICAgICBNYXRoLm1heChXT1JNX1NUQVJUX01BU1MsIHRoaXMuc2F2ZWRSZXZpdmVNYXNzKSxcbiAgICAgIHBsYXllclRlYW0sXG4gICAgICBmYWxzZVxuICAgICk7XG4gICAgdGhpcy5wbGF5ZXIuc2NvcmUgPSB0aGlzLnNhdmVkUmV2aXZlU2NvcmU7XG4gICAgdGhpcy5wbGF5ZXIua2lsbHMgPSB0aGlzLnNhdmVkUmV2aXZlS2lsbHM7XG4gICAgdGhpcy5wbGF5ZXIuYWRkUG93ZXJVcCgnc2hpZWxkJywgOCk7XG4gICAgdGhpcy5wbGF5ZXIuaW52dWxuVGltZXIgPSAyLjU7XG4gICAgdGhpcy53b3Jtcy5wdXNoKHRoaXMucGxheWVyKTtcbiAgICB0aGlzLmNhbVggPSB0aGlzLnBsYXllci54O1xuICAgIHRoaXMuY2FtWSA9IHRoaXMucGxheWVyLnk7XG4gICAgdGhpcy5jYWxsYmFja3Mub25TY3JlZW5DaGFuZ2UoJ3BsYXlpbmcnKTtcbiAgICB0aGlzLmNhbGxiYWNrcy5vblRvYXN0KCdSZXZpdmVkIHdpdGggVGhpY2sgU2NhbGVzIFNoaWVsZCEnLCBQQUxFVFRFLmFjY2VudEFtYmVyKTtcbiAgICB0aGlzLnB1c2hIdWRVcGRhdGUoKTtcbiAgfVxuXG4gIHB1YmxpYyBwYXVzZSgpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIHRoaXMuc2NyZWVuID0gJ3BhdXNlZCc7XG4gICAgdGhpcy5tb3VzZUJvb3N0ID0gZmFsc2U7XG4gICAgdGhpcy50b3VjaEJvb3N0ID0gZmFsc2U7XG4gICAgdGhpcy5zb3VuZC5zZXRCb29zdGluZyhmYWxzZSk7XG4gICAgdGhpcy5jYWxsYmFja3Mub25TY3JlZW5DaGFuZ2UoJ3BhdXNlZCcpO1xuICB9XG5cbiAgcHVibGljIHJlc3VtZSgpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwYXVzZWQnKSByZXR1cm47XG4gICAgdGhpcy5zY3JlZW4gPSAncGxheWluZyc7XG4gICAgdGhpcy5sYXN0RnJhbWVUaW1lID0gcGVyZm9ybWFuY2Uubm93KCk7XG4gICAgdGhpcy5jYWxsYmFja3Mub25TY3JlZW5DaGFuZ2UoJ3BsYXlpbmcnKTtcbiAgfVxuXG4gIHB1YmxpYyByZXR1cm5Ib21lKCk6IHZvaWQge1xuICAgIHRoaXMuaW5pdEF0dHJhY3RBcmVuYSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBwb3B1bGF0ZUFyZW5hV29ybGQoKTogdm9pZCB7XG4gICAgdGhpcy5nZW5lcmF0ZUJpb21lRGVjb3JBbmRIaWRpbmdTcG90cygpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgQkFTRV9GT09EX1RBUkdFVDsgaSsrKSB7XG4gICAgICB0aGlzLnNwYXduUmFuZG9tRm9vZChmYWxzZSk7XG4gICAgfVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgU1BFQ0lBTF9GT09EX1RBUkdFVDsgaSsrKSB7XG4gICAgICB0aGlzLnNwYXduUmFuZG9tRm9vZCh0cnVlKTtcbiAgICB9XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBQT1dFUlVQX1RBUkdFVDsgaSsrKSB7XG4gICAgICB0aGlzLnNwYXduUmFuZG9tUG93ZXJVcCgpO1xuICAgIH1cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IEJPVF9DT1VOVDsgaSsrKSB7XG4gICAgICB0aGlzLnNwYXduQm90KHRydWUsIGkpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgZ2VuZXJhdGVCaW9tZURlY29yQW5kSGlkaW5nU3BvdHMoKTogdm9pZCB7XG4gICAgdGhpcy5kZWNvciA9IFtdO1xuICAgIHRoaXMuaGlkaW5nU3BvdHMgPSBbXTtcbiAgICBjb25zdCBiaW9tZUlkID0gdGhpcy5zYXZlLmRhdGEuc2VsZWN0ZWRCaW9tZTtcblxuICAgIC8vIDE0MCBzdWJ0bGUgbmF0dXJhbCBncm91bmQgZWxlbWVudHMgKHJvY2tzLCBwZWJibGVzLCBsZWF2ZXMsIGdyYXNzIHR1ZnRzKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMTQwOyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLnJhbmRvbVBvaW50SW5BcmVuYSgxNDApO1xuICAgICAgY29uc3QgciA9IE1hdGgucmFuZG9tKCk7XG4gICAgICBsZXQga2luZDogQmlvbWVEZWNvclsna2luZCddID0gJ3BlYmJsZSc7XG4gICAgICBpZiAoYmlvbWVJZCA9PT0gJ2ZvcmVzdCcgfHwgYmlvbWVJZCA9PT0gJ2p1bmdsZScpIHtcbiAgICAgICAga2luZCA9IHIgPCAwLjM4ID8gJ2xlYWYnIDogciA8IDAuNzIgPyAnZ3Jhc3MnIDogJ3JvY2snO1xuICAgICAgfSBlbHNlIGlmIChiaW9tZUlkID09PSAnZGVzZXJ0Jykge1xuICAgICAgICBraW5kID0gciA8IDAuNTUgPyAncGViYmxlJyA6IHIgPCAwLjggPyAncm9jaycgOiAnZ3Jhc3MnO1xuICAgICAgfSBlbHNlIGlmIChiaW9tZUlkID09PSAnY2F2ZScpIHtcbiAgICAgICAga2luZCA9IHIgPCAwLjYgPyAncm9jaycgOiAncGViYmxlJztcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGtpbmQgPSByIDwgMC41ID8gJ2NyeXN0YWwnIDogJ3JvY2snO1xuICAgICAgfVxuICAgICAgdGhpcy5kZWNvci5wdXNoKHtcbiAgICAgICAgeDogcC54LFxuICAgICAgICB5OiBwLnksXG4gICAgICAgIGtpbmQsXG4gICAgICAgIHNpemU6IDYgKyBNYXRoLnJhbmRvbSgpICogMTIsXG4gICAgICAgIHJvdGF0aW9uOiBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDIsXG4gICAgICAgIHNoYWRlOiBNYXRoLnJhbmRvbSgpLFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgLy8gMjAgSGlkaW5nIFNwb3RzIChidXNoZXMgYW5kIGJ1cnJvdyBob2xlcykgc3BhY2VkIGV2ZW5seSBhcm91bmQgYXJlbmFcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IEhJRElOR19TUE9UX0NPVU5UOyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLnJhbmRvbVBvaW50SW5BcmVuYSgzMDApO1xuICAgICAgY29uc3QgdHlwZTogJ2J1c2gnIHwgJ2hvbGUnID0gaSAlIDMgPT09IDAgPyAnaG9sZScgOiAnYnVzaCc7XG4gICAgICB0aGlzLmhpZGluZ1Nwb3RzLnB1c2goe1xuICAgICAgICBpZDogaSArIDEsXG4gICAgICAgIHR5cGUsXG4gICAgICAgIHg6IHAueCxcbiAgICAgICAgeTogcC55LFxuICAgICAgICByYWRpdXM6IHR5cGUgPT09ICdidXNoJyA/IDU4ICsgTWF0aC5yYW5kb20oKSAqIDE2IDogNDAgKyBNYXRoLnJhbmRvbSgpICogMTAsXG4gICAgICAgIHJvdGF0aW9uOiBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDIsXG4gICAgICAgIHNlZWQ6IE1hdGgucmFuZG9tKCkgKiAxMDAsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHJhbmRvbVBvaW50SW5BcmVuYShtYXJnaW4gPSAxNDApOiB7IHg6IG51bWJlcjsgeTogbnVtYmVyIH0ge1xuICAgIGNvbnN0IG1heFIgPSBNYXRoLm1heCgyMjAsIE1hdGgubWluKEFSRU5BX1JBRElVUywgdGhpcy5zYWZlWm9uZVJhZGl1cykgLSBtYXJnaW4pO1xuICAgIGNvbnN0IHIgPSBNYXRoLnNxcnQoTWF0aC5yYW5kb20oKSkgKiBtYXhSO1xuICAgIGNvbnN0IGEgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgcmV0dXJuIHsgeDogTWF0aC5jb3MoYSkgKiByLCB5OiBNYXRoLnNpbihhKSAqIHIgfTtcbiAgfVxuXG4gIHByaXZhdGUgcmFuZG9tU2FmZVBvaW50KG1heFIgPSBBUkVOQV9SQURJVVMgLSAzNTApOiB7IHg6IG51bWJlcjsgeTogbnVtYmVyIH0ge1xuICAgIGxldCBiZXN0ID0geyB4OiAwLCB5OiAwIH07XG4gICAgbGV0IGJlc3RNaW5EMiA9IC0xO1xuICAgIGNvbnN0IGNsYW1wZWRSID0gTWF0aC5tYXgoMTgwLCBNYXRoLm1pbihtYXhSLCB0aGlzLnNhZmVab25lUmFkaXVzIC0gMjIwKSk7XG4gICAgZm9yIChsZXQgYXR0ZW1wdCA9IDA7IGF0dGVtcHQgPCAxMjsgYXR0ZW1wdCsrKSB7XG4gICAgICBjb25zdCByID0gTWF0aC5zcXJ0KE1hdGgucmFuZG9tKCkpICogY2xhbXBlZFI7XG4gICAgICBjb25zdCBhID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgICAgY29uc3QgcHggPSBNYXRoLmNvcyhhKSAqIHI7XG4gICAgICBjb25zdCBweSA9IE1hdGguc2luKGEpICogcjtcbiAgICAgIGxldCBtaW5EMiA9IEluZmluaXR5O1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IHcgPSB0aGlzLndvcm1zW2ldO1xuICAgICAgICBpZiAoIXcuYWxpdmUpIGNvbnRpbnVlO1xuICAgICAgICBjb25zdCBkMiA9ICh3LnggLSBweCkgKiogMiArICh3LnkgLSBweSkgKiogMjtcbiAgICAgICAgaWYgKGQyIDwgbWluRDIpIG1pbkQyID0gZDI7XG4gICAgICB9XG4gICAgICBpZiAobWluRDIgPiBiZXN0TWluRDIpIHtcbiAgICAgICAgYmVzdE1pbkQyID0gbWluRDI7XG4gICAgICAgIGJlc3QgPSB7IHg6IHB4LCB5OiBweSB9O1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gYmVzdDtcbiAgfVxuXG4gIHByaXZhdGUgc3Bhd25SYW5kb21Gb29kKGlzU3BlY2lhbDogYm9vbGVhbik6IHZvaWQge1xuICAgIGNvbnN0IHAgPSB0aGlzLnJhbmRvbVBvaW50SW5BcmVuYSgxMjApO1xuICAgIGNvbnN0IHByZXlUeXBlOiBQcmV5VHlwZSA9IGlzU3BlY2lhbFxuICAgICAgPyAnZ29sZGVuX3ByZXknXG4gICAgICA6IFBSRVlfVFlQRVNbTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogUFJFWV9UWVBFUy5sZW5ndGgpXTtcbiAgICBjb25zdCBzdCA9IFBSRVlfU1RBVFNbcHJleVR5cGVdO1xuICAgIHRoaXMuZm9vZFBvb2wuc3Bhd24ocC54LCBwLnksIHN0LnZhbHVlLCBzdC5yYWRpdXMsIHN0LmNvbG9yLCBwcmV5VHlwZSwgaXNTcGVjaWFsLCBmYWxzZSk7XG4gIH1cblxuICBwcml2YXRlIHNwYXduUmFuZG9tUG93ZXJVcCgpOiB2b2lkIHtcbiAgICBjb25zdCBwID0gdGhpcy5yYW5kb21Qb2ludEluQXJlbmEoMjgwKTtcbiAgICBjb25zdCB0eXBlID0gUE9XRVJVUF9UWVBFU1tNYXRoLmZsb29yKE1hdGgucmFuZG9tKCkgKiBQT1dFUlVQX1RZUEVTLmxlbmd0aCldO1xuICAgIHRoaXMucG93ZXJVcHMucHVzaCh7XG4gICAgICBpZDogdGhpcy5uZXh0UG93ZXJVcElkKyssXG4gICAgICB0eXBlLFxuICAgICAgeDogcC54LFxuICAgICAgeTogcC55LFxuICAgICAgcmFkaXVzOiAyMCxcbiAgICAgIHB1bHNlUGhhc2U6IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMixcbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgc3Bhd25Cb3QoaW5pdGlhbCA9IGZhbHNlLCBpZHggPSAwKTogdm9pZCB7XG4gICAgY29uc3QgcG9zID0gdGhpcy5yYW5kb21TYWZlUG9pbnQoQVJFTkFfUkFESVVTIC0gMzIwKTtcbiAgICBjb25zdCBuYW1lID0gQk9UX05BTUVTW01hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIEJPVF9OQU1FUy5sZW5ndGgpXTtcbiAgICBjb25zdCBza2luID0gU0tJTlNbTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogU0tJTlMubGVuZ3RoKV07XG4gICAgY29uc3QgcGVyc29uYWxpdGllczogQm90UGVyc29uYWxpdHlbXSA9IFsnY29sbGVjdG9yJywgJ2h1bnRlcicsICd0cmlja3N0ZXInXTtcbiAgICBjb25zdCBwZXJzb25hbGl0eSA9IHBlcnNvbmFsaXRpZXNbTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogcGVyc29uYWxpdGllcy5sZW5ndGgpXTtcbiAgICBjb25zdCBzdGFydE1hc3MgPSBpbml0aWFsID8gV09STV9TVEFSVF9NQVNTICsgTWF0aC5yYW5kb20oKSAqIDgwIDogV09STV9TVEFSVF9NQVNTICsgTWF0aC5yYW5kb20oKSAqIDI2O1xuICAgIGNvbnN0IHRlYW0gPSB0aGlzLm1vZGUgPT09ICd0ZWFtJyA/IChpZHggJSAyID09PSAwID8gMiA6IDEpIDogMDtcbiAgICBjb25zdCBib3QgPSBuZXcgV29ybShuYW1lLCBwb3MueCwgcG9zLnksIHNraW4sIGZhbHNlLCBwZXJzb25hbGl0eSwgc3RhcnRNYXNzLCB0ZWFtLCBmYWxzZSk7XG4gICAgYm90LmludnVsblRpbWVyID0gMS4yO1xuICAgIHRoaXMud29ybXMucHVzaChib3QpO1xuICB9XG5cbiAgcHJpdmF0ZSBzcGF3bkJvc3NBbmFjb25kYSgpOiB2b2lkIHtcbiAgICBpZiAodGhpcy53b3Jtcy5zb21lKCh3KSA9PiB3LmFsaXZlICYmIHcuaXNCb3NzKSkgcmV0dXJuO1xuICAgIGNvbnN0IHBvcyA9IHRoaXMucmFuZG9tU2FmZVBvaW50KHRoaXMuc2FmZVpvbmVSYWRpdXMgLSA0MDApO1xuICAgIGNvbnN0IHNraW4gPSBnZXRTa2luQnlJZCgnZW1lcmFsZF90cmVlX2JvYScpO1xuICAgIGNvbnN0IGJvc3MgPSBuZXcgV29ybSgnR2lhbnQgQW5hY29uZGEnLCBwb3MueCwgcG9zLnksIHNraW4sIGZhbHNlLCAnYm9zcycsIDIxMCwgMCwgdHJ1ZSk7XG4gICAgYm9zcy5pbnZ1bG5UaW1lciA9IDIuMDtcbiAgICB0aGlzLndvcm1zLnB1c2goYm9zcyk7XG4gICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgIHRoaXMuY2FsbGJhY2tzLm9uVG9hc3QoJ0dpYW50IEJvc3MgQW5hY29uZGEgRW50ZXJlZCB0aGUgQXJlbmEhJywgUEFMRVRURS53YXJuaW5nUmVkKTtcbiAgICAgIHRoaXMudmlicmF0ZShbMjUsIDIwLCAyNV0pO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBzdGFydExvb3AoKTogdm9pZCB7XG4gICAgY29uc3Qgbm93SW5pdCA9IHBlcmZvcm1hbmNlLm5vdygpO1xuICAgIHRoaXMubGFzdEZyYW1lVGltZSA9IG5vd0luaXQ7XG4gICAgdGhpcy5sYXN0UmVuZGVyVGltZSA9IG5vd0luaXQ7XG4gICAgY29uc3QgdGljayA9IChub3c6IG51bWJlcikgPT4ge1xuICAgICAgdGhpcy5yYWZJZCA9IHJlcXVlc3RBbmltYXRpb25GcmFtZSh0aWNrKTtcblxuICAgICAgY29uc3QgYmF0dGVyeVNhdmVyID0gdGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MuYmF0dGVyeVNhdmVyO1xuICAgICAgaWYgKGJhdHRlcnlTYXZlciAmJiBub3cgLSB0aGlzLmxhc3RSZW5kZXJUaW1lIDwgMzIuNSkge1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICB0aGlzLmxhc3RSZW5kZXJUaW1lID0gbm93O1xuXG4gICAgICBjb25zdCBtYXhEdCA9IGJhdHRlcnlTYXZlciA/IDAuMDY4IDogMC4wNTtcbiAgICAgIGNvbnN0IHJhd0R0ID0gTWF0aC5taW4obWF4RHQsIE1hdGgubWF4KDAuMDAxLCAobm93IC0gdGhpcy5sYXN0RnJhbWVUaW1lKSAvIDEwMDApKTtcbiAgICAgIHRoaXMubGFzdEZyYW1lVGltZSA9IG5vdztcblxuICAgICAgLy8gQXV0by1kZXRlY3QgZ3JhcGhpY3MgcXVhbGl0eSBmcm9tIHJvbGxpbmcgRlBTIGR1cmluZyBhY3RpdmUgZ2FtZXBsYXlcbiAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnICYmIHRoaXMuc2F2ZS5kYXRhLnNldHRpbmdzLnF1YWxpdHkgPT09ICdhdXRvJykge1xuICAgICAgICB0aGlzLmZwc0ZyYW1lQ291bnQrKztcbiAgICAgICAgdGhpcy5mcHNBY2N1bVNlYyArPSByYXdEdDtcbiAgICAgICAgaWYgKHRoaXMuZnBzQWNjdW1TZWMgPj0gMS41KSB7XG4gICAgICAgICAgY29uc3QgYXZnRnBzID0gdGhpcy5mcHNGcmFtZUNvdW50IC8gdGhpcy5mcHNBY2N1bVNlYztcbiAgICAgICAgICB0aGlzLmZwc0ZyYW1lQ291bnQgPSAwO1xuICAgICAgICAgIHRoaXMuZnBzQWNjdW1TZWMgPSAwO1xuICAgICAgICAgIGNvbnN0IGxvd1RocmVzaCA9IGJhdHRlcnlTYXZlciA/IDIzIDogNDI7XG4gICAgICAgICAgY29uc3QgaGlnaFRocmVzaCA9IGJhdHRlcnlTYXZlciA/IDI5IDogNTY7XG4gICAgICAgICAgaWYgKGF2Z0ZwcyA8IGxvd1RocmVzaCkge1xuICAgICAgICAgICAgdGhpcy5sb3dGcHNTdHJlYWsrKztcbiAgICAgICAgICAgIHRoaXMuaGlnaEZwc1N0cmVhayA9IDA7XG4gICAgICAgICAgICBpZiAodGhpcy5sb3dGcHNTdHJlYWsgPj0gMikge1xuICAgICAgICAgICAgICB0aGlzLmxvd0Zwc1N0cmVhayA9IDA7XG4gICAgICAgICAgICAgIGNvbnN0IG5leHQ6IFF1YWxpdHlMZXZlbCA9XG4gICAgICAgICAgICAgICAgdGhpcy5lZmZlY3RpdmVRdWFsaXR5ID09PSAnaGlnaCcgPyAnbWVkaXVtJyA6ICdsb3cnO1xuICAgICAgICAgICAgICBpZiAobmV4dCAhPT0gdGhpcy5lZmZlY3RpdmVRdWFsaXR5KSB7XG4gICAgICAgICAgICAgICAgdGhpcy5lZmZlY3RpdmVRdWFsaXR5ID0gbmV4dDtcbiAgICAgICAgICAgICAgICB0aGlzLnN5bmNRdWFsaXR5QW5kUGVyZm9ybWFuY2UoKTtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgIH0gZWxzZSBpZiAoYXZnRnBzID49IGhpZ2hUaHJlc2gpIHtcbiAgICAgICAgICAgIHRoaXMuaGlnaEZwc1N0cmVhaysrO1xuICAgICAgICAgICAgdGhpcy5sb3dGcHNTdHJlYWsgPSAwO1xuICAgICAgICAgICAgaWYgKHRoaXMuaGlnaEZwc1N0cmVhayA+PSA0KSB7XG4gICAgICAgICAgICAgIHRoaXMuaGlnaEZwc1N0cmVhayA9IDA7XG4gICAgICAgICAgICAgIGNvbnN0IG5leHQ6IFF1YWxpdHlMZXZlbCA9XG4gICAgICAgICAgICAgICAgdGhpcy5lZmZlY3RpdmVRdWFsaXR5ID09PSAnbG93JyA/ICdtZWRpdW0nIDogJ2hpZ2gnO1xuICAgICAgICAgICAgICBpZiAobmV4dCAhPT0gdGhpcy5lZmZlY3RpdmVRdWFsaXR5KSB7XG4gICAgICAgICAgICAgICAgdGhpcy5lZmZlY3RpdmVRdWFsaXR5ID0gbmV4dDtcbiAgICAgICAgICAgICAgICB0aGlzLnN5bmNRdWFsaXR5QW5kUGVyZm9ybWFuY2UoKTtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICB0aGlzLmxvd0Zwc1N0cmVhayA9IDA7XG4gICAgICAgICAgICB0aGlzLmhpZ2hGcHNTdHJlYWsgPSAwO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBpZiAodGhpcy5zY3JlZW4gPT09ICdwbGF5aW5nJyB8fCB0aGlzLnNjcmVlbiA9PT0gJ3RpdGxlJyB8fCB0aGlzLnNjcmVlbiA9PT0gJ2dhbWVvdmVyJykge1xuICAgICAgICB0aGlzLnN0ZXAocmF3RHQpO1xuICAgICAgfVxuXG4gICAgICB0aGlzLnJlbmRlckZyYW1lKHJhd0R0KTtcbiAgICB9O1xuICAgIHRoaXMucmFmSWQgPSByZXF1ZXN0QW5pbWF0aW9uRnJhbWUodGljayk7XG4gIH1cblxuICBwdWJsaWMgc3RvcExvb3AoKTogdm9pZCB7XG4gICAgY2FuY2VsQW5pbWF0aW9uRnJhbWUodGhpcy5yYWZJZCk7XG4gIH1cblxuICBwdWJsaWMgc2ltKHNlY29uZHM6IG51bWJlcik6IHZvaWQge1xuICAgIGNvbnN0IHN0ZXBTaXplID0gMSAvIDYwO1xuICAgIGxldCByZW1haW5pbmcgPSBNYXRoLm1heCgwLCBzZWNvbmRzKTtcbiAgICB3aGlsZSAocmVtYWluaW5nID4gMC4wMDAxKSB7XG4gICAgICBjb25zdCBkdCA9IE1hdGgubWluKHN0ZXBTaXplLCByZW1haW5pbmcpO1xuICAgICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycgfHwgdGhpcy5zY3JlZW4gPT09ICd0aXRsZScpIHtcbiAgICAgICAgdGhpcy5zdGVwKGR0KTtcbiAgICAgIH1cbiAgICAgIHJlbWFpbmluZyAtPSBkdDtcbiAgICB9XG4gICAgdGhpcy5yZW5kZXJGcmFtZShzdGVwU2l6ZSk7XG4gIH1cblxuICBwcml2YXRlIHN0ZXAoZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIHRoaXMuZWxhcHNlZFRpbWUgKz0gZHQ7XG4gICAgaWYgKHRoaXMuZGVhdGhTaGFrZSA+IDApIHtcbiAgICAgIHRoaXMuZGVhdGhTaGFrZSA9IE1hdGgubWF4KDAsIHRoaXMuZGVhdGhTaGFrZSAtIGR0ICogMi44KTtcbiAgICB9XG4gICAgaWYgKHRoaXMubmVhck1pc3NDb29sZG93biA+IDApIHtcbiAgICAgIHRoaXMubmVhck1pc3NDb29sZG93biA9IE1hdGgubWF4KDAsIHRoaXMubmVhck1pc3NDb29sZG93biAtIGR0KTtcbiAgICB9XG4gICAgaWYgKHRoaXMuc2NyZWVuICE9PSAncGxheWluZycgfHwgIXRoaXMucGxheWVyIHx8ICF0aGlzLnBsYXllci5hbGl2ZSkge1xuICAgICAgdGhpcy5zb3VuZC5zZXRCb29zdGluZyhmYWxzZSk7XG4gICAgfVxuXG4gICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycgJiYgdGhpcy5wbGF5ZXIgJiYgdGhpcy5wbGF5ZXIuYWxpdmUpIHtcbiAgICAgIHRoaXMucnVuVGltZSArPSBkdDtcbiAgICAgIHRoaXMuYXBwbHlQbGF5ZXJJbnB1dCgpO1xuXG4gICAgICAvLyBUaW1lZCAzLW1pbnV0ZSBtb2RlIGNoZWNrXG4gICAgICBpZiAodGhpcy5tb2RlID09PSAndGltZWQnICYmIHRoaXMucnVuVGltZSA+PSBUSU1FRF9NT0RFX1NFQ09ORFMpIHtcbiAgICAgICAgY29uc3QgeyByYW5rIH0gPSB0aGlzLmNvbXB1dGVMZWFkZXJib2FyZEFuZFJhbmsoKTtcbiAgICAgICAgY29uc3QgaXNSZWNvcmQgPSB0aGlzLnBsYXllci5zY29yZSA+IHRoaXMuc2F2ZS5kYXRhLmJlc3RTY29yZSAmJiB0aGlzLnBsYXllci5zY29yZSA+IDA7XG4gICAgICAgIGNvbnN0IGlzV2luID0gcmFuayA8PSAzIHx8IGlzUmVjb3JkO1xuICAgICAgICBjb25zdCByZWFzb24gPVxuICAgICAgICAgIHJhbmsgPT09IDFcbiAgICAgICAgICAgID8gJzMtTWludXRlIEh1bnQgQ2hhbXBpb24hIFJhbmsgIzEnXG4gICAgICAgICAgICA6IHJhbmsgPD0gM1xuICAgICAgICAgICAgICA/IGAzLU1pbnV0ZSBIdW50IFBvZGl1bSEgUmFuayAjJHtyYW5rfWBcbiAgICAgICAgICAgICAgOiBpc1JlY29yZFxuICAgICAgICAgICAgICAgID8gJ05ldyBIaWdoIFNjb3JlIGluIDMtTWludXRlIEh1bnQhJ1xuICAgICAgICAgICAgICAgIDogYFRpbWUgVXAhIEZpbmlzaGVkIFJhbmsgIyR7cmFua31gO1xuICAgICAgICB0aGlzLmZpbmlzaFJ1bihyZWFzb24sIGZhbHNlLCBpc1dpbik7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cblxuICAgICAgLy8gQmF0dGxlIFJveWFsZSBzaHJpbmtpbmcgc2FmZSB6b25lXG4gICAgICBpZiAodGhpcy5tb2RlID09PSAncm95YWxlJykge1xuICAgICAgICB0aGlzLnNhZmVab25lUmFkaXVzID0gTWF0aC5tYXgoNDYwLCB0aGlzLnNhZmVab25lUmFkaXVzIC0gMTEuNSAqIGR0KTtcbiAgICAgICAgY29uc3QgYWxpdmVDb3VudCA9IHRoaXMud29ybXMuZmlsdGVyKCh3KSA9PiB3LmFsaXZlKS5sZW5ndGg7XG4gICAgICAgIGlmIChhbGl2ZUNvdW50IDw9IDEgJiYgdGhpcy5wbGF5ZXIuYWxpdmUpIHtcbiAgICAgICAgICB0aGlzLnNhdmUuZGF0YS5yb3lhbGVXaW5zICs9IDE7XG4gICAgICAgICAgdGhpcy5maW5pc2hSdW4oJ0xhc3QgU2VycGVudCBTdGFuZGluZyEnLCBmYWxzZSwgdHJ1ZSk7XG4gICAgICAgICAgcmV0dXJuO1xuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIC8vIFRlYW0gTW9kZSBzY29yZSB0YXJnZXQgY2hlY2sgKGZpcnN0IHRlYW0gdG8gcmVhY2ggVEVBTV9UQVJHRVRfU0NPUkUgd2lucylcbiAgICAgIGlmICh0aGlzLm1vZGUgPT09ICd0ZWFtJykge1xuICAgICAgICBsZXQgZW1lcmFsZCA9IDA7XG4gICAgICAgIGxldCBjcmltc29uID0gMDtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgdyA9IHRoaXMud29ybXNbaV07XG4gICAgICAgICAgaWYgKCF3LmFsaXZlKSBjb250aW51ZTtcbiAgICAgICAgICBpZiAody50ZWFtID09PSAxKSBlbWVyYWxkICs9IHcuc2NvcmU7XG4gICAgICAgICAgZWxzZSBpZiAody50ZWFtID09PSAyKSBjcmltc29uICs9IHcuc2NvcmU7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGVtZXJhbGQgPj0gVEVBTV9UQVJHRVRfU0NPUkUpIHtcbiAgICAgICAgICB0aGlzLmZpbmlzaFJ1bihgRW1lcmFsZCBGYW5nIFdpbnMhICgke2VtZXJhbGR9IC0gJHtjcmltc29ufSlgLCBmYWxzZSwgdHJ1ZSk7XG4gICAgICAgICAgcmV0dXJuO1xuICAgICAgICB9XG4gICAgICAgIGlmIChjcmltc29uID49IFRFQU1fVEFSR0VUX1NDT1JFKSB7XG4gICAgICAgICAgdGhpcy5maW5pc2hSdW4oYENyaW1zb24gVmlwZXIgUmVhY2hlZCAke1RFQU1fVEFSR0VUX1NDT1JFfSAoJHtjcmltc29ufSAtICR7ZW1lcmFsZH0pYCwgZmFsc2UsIGZhbHNlKTtcbiAgICAgICAgICByZXR1cm47XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgLy8gQm9zcyBBbmFjb25kYSB0aW1lclxuICAgICAgdGhpcy5ib3NzQ29vbGRvd24gLT0gZHQ7XG4gICAgICBpZiAodGhpcy5ib3NzQ29vbGRvd24gPD0gMCkge1xuICAgICAgICB0aGlzLmJvc3NDb29sZG93biA9IDEwNTtcbiAgICAgICAgdGhpcy5zcGF3bkJvc3NBbmFjb25kYSgpO1xuICAgICAgfVxuXG4gICAgICAvLyBFYWdsZSBQcmVkYXRvciBldmVudCB0aW1lclxuICAgICAgdGhpcy51cGRhdGVFYWdsZUV2ZW50KGR0KTtcbiAgICB9XG5cbiAgICAvLyBSZWJ1aWxkIHNwYXRpYWwgZ3JpZHMgJiBPKDEpIHdvcm0gbG9va3VwIG1hcFxuICAgIHRoaXMuZm9vZEdyaWQuY2xlYXIoKTtcbiAgICBjb25zdCBmb29kSXRlbXMgPSB0aGlzLmZvb2RQb29sLml0ZW1zO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZm9vZEl0ZW1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBmID0gZm9vZEl0ZW1zW2ldO1xuICAgICAgaWYgKGYuYWN0aXZlKSB7XG4gICAgICAgIHRoaXMuZm9vZEdyaWQuaW5zZXJ0KGYueCwgZi55LCBmKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICB0aGlzLnNlZ0dyaWQuY2xlYXIoKTtcbiAgICB0aGlzLndvcm1CeUlkLmNsZWFyKCk7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCB3ID0gdGhpcy53b3Jtc1tpXTtcbiAgICAgIHRoaXMud29ybUJ5SWQuc2V0KHcuaWQsIHcpO1xuICAgICAgaWYgKCF3LmFsaXZlKSBjb250aW51ZTtcbiAgICAgIGZvciAobGV0IHMgPSAwOyBzIDwgdy5zZWdtZW50cy5sZW5ndGg7IHMrKykge1xuICAgICAgICBjb25zdCBzZWcgPSB3LnNlZ21lbnRzW3NdO1xuICAgICAgICB0aGlzLnNlZ0dyaWQuaW5zZXJ0KHNlZy54LCBzZWcueSwge1xuICAgICAgICAgIHdvcm1JZDogdy5pZCxcbiAgICAgICAgICB0ZWFtOiB3LnRlYW0sXG4gICAgICAgICAgc2VnSW5kZXg6IHMsXG4gICAgICAgICAgeDogc2VnLngsXG4gICAgICAgICAgeTogc2VnLnksXG4gICAgICAgICAgcmFkaXVzOiB3LnJhZGl1cyxcbiAgICAgICAgfSk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIGhpZGluZyBzdGF0ZSwgZXllIGdsYW5jZSwgYW5kIHNuYWtlIG1vdmVtZW50XG4gICAgY29uc3QgYmlvbWUgPSBnZXRCaW9tZUJ5SWQodGhpcy5zYXZlLmRhdGEuc2VsZWN0ZWRCaW9tZSk7XG4gICAgdGhpcy5ib29zdER1c3RBY2N1bSArPSBkdDtcbiAgICBjb25zdCBlbWl0RHVzdCA9IHRoaXMuYm9vc3REdXN0QWNjdW0gPj0gMC4wODtcbiAgICBpZiAoZW1pdER1c3QpIHRoaXMuYm9vc3REdXN0QWNjdW0gPSAwO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCB3ID0gdGhpcy53b3Jtc1tpXTtcblxuICAgICAgaWYgKCF3LmFsaXZlKSB7XG4gICAgICAgIHcudXBkYXRlKGR0LCAoKSA9PiB7fSk7XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuXG4gICAgICAvLyBDaGVjayBpZiBoZWFkIGlzIGluc2lkZSBhIGhpZGluZyBzcG90IChidXNoIG9yIGhvbGUpXG4gICAgICBsZXQgaGlkZGVuID0gZmFsc2U7XG4gICAgICBmb3IgKGxldCBoID0gMDsgaCA8IHRoaXMuaGlkaW5nU3BvdHMubGVuZ3RoOyBoKyspIHtcbiAgICAgICAgY29uc3Qgc3BvdCA9IHRoaXMuaGlkaW5nU3BvdHNbaF07XG4gICAgICAgIGNvbnN0IGQyID0gKHcueCAtIHNwb3QueCkgKiogMiArICh3LnkgLSBzcG90LnkpICoqIDI7XG4gICAgICAgIGlmIChkMiA8IChzcG90LnJhZGl1cyAqIDAuODgpICoqIDIpIHtcbiAgICAgICAgICBoaWRkZW4gPSB0cnVlO1xuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBpZiAody5pc1BsYXllciAmJiBoaWRkZW4gJiYgIXcuaXNIaWRkZW4pIHtcbiAgICAgICAgdGhpcy5zYXZlLmRhdGEuZWFnbGVEb2RnZXMgKz0gMTtcbiAgICAgICAgdGhpcy5hbm5vdW5jZU5ld0FjaGlldmVtZW50cygpO1xuICAgICAgfVxuICAgICAgdy5pc0hpZGRlbiA9IGhpZGRlbjtcblxuICAgICAgaWYgKCF3LmlzUGxheWVyKSB7XG4gICAgICAgIHVwZGF0ZUJvdEFJKFxuICAgICAgICAgIHcsXG4gICAgICAgICAgZHQsXG4gICAgICAgICAgdGhpcy53b3JtcyxcbiAgICAgICAgICB0aGlzLmZvb2RHcmlkLFxuICAgICAgICAgIHRoaXMuc2VnR3JpZCxcbiAgICAgICAgICB0aGlzLnBvd2VyVXBzLFxuICAgICAgICAgIHRoaXMuc2FmZVpvbmVSYWRpdXMsXG4gICAgICAgICAgdGhpcy5oaWRpbmdTcG90cyxcbiAgICAgICAgICB0aGlzLmVhZ2xlLFxuICAgICAgICAgIChib3QpID0+IHRoaXMuc3BpdFZlbm9tKGJvdClcbiAgICAgICAgKTtcbiAgICAgIH1cblxuICAgICAgdy51cGRhdGUoZHQsIChkeCwgZHksIGNvbG9yKSA9PiB7XG4gICAgICAgIHRoaXMuZm9vZFBvb2wuc3Bhd24oZHgsIGR5LCAwLjksIDYuNSwgY29sb3IsICdpbnNlY3QnLCBmYWxzZSwgdHJ1ZSk7XG4gICAgICB9KTtcblxuICAgICAgLy8gQm9vc3QgZHVzdCAvIGxlYWYgcHVmZnMsIHJlYWxpc3RpYyBoaXNzL3JhdHRsZSwgYW5kIHRhY3RpbGUgYm9vc3QgaGFwdGljc1xuICAgICAgaWYgKHcuaXNCb29zdGluZyAmJiBlbWl0RHVzdCAmJiBNYXRoLmh5cG90KHcueCAtIHRoaXMuY2FtWCwgdy55IC0gdGhpcy5jYW1ZKSA8IDkwMCkge1xuICAgICAgICBjb25zdCB0YWlsID0gdy5zZWdtZW50c1tNYXRoLm1pbih3LnNlZ21lbnRzLmxlbmd0aCAtIDEsIDYpXSA/PyB7IHg6IHcueCwgeTogdy55IH07XG4gICAgICAgIGNvbnN0IHNoYXBlID0gYmlvbWUuaWQgPT09ICdmb3Jlc3QnIHx8IGJpb21lLmlkID09PSAnanVuZ2xlJyA/ICdsZWFmJyA6ICdjaXJjbGUnO1xuICAgICAgICB0aGlzLnBhcnRpY2xlcy5idXJzdCh0YWlsLngsIHRhaWwueSwgYmlvbWUuZHVzdENvbG9yLCAxLCA1NSwgNC4yLCBzaGFwZSk7XG4gICAgICB9XG4gICAgICBpZiAody5pc1BsYXllcikge1xuICAgICAgICB0aGlzLnNvdW5kLnNldEJvb3N0aW5nKHcuaXNCb29zdGluZywgQm9vbGVhbih3LnNraW4uaGFzUmF0dGxlKSk7XG4gICAgICAgIGlmICh3LmlzQm9vc3RpbmcpIHtcbiAgICAgICAgICBpZiAoIXRoaXMud2FzUGxheWVyQm9vc3RpbmcpIHtcbiAgICAgICAgICAgIHRoaXMudmlicmF0ZSgxMik7XG4gICAgICAgICAgICB0aGlzLmJvb3N0VmliZUFjY3VtID0gMDtcbiAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgdGhpcy5ib29zdFZpYmVBY2N1bSArPSBkdDtcbiAgICAgICAgICAgIGlmICh0aGlzLmJvb3N0VmliZUFjY3VtID49IDAuNDgpIHtcbiAgICAgICAgICAgICAgdGhpcy5ib29zdFZpYmVBY2N1bSA9IDA7XG4gICAgICAgICAgICAgIHRoaXMudmlicmF0ZSg2KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgdGhpcy53YXNQbGF5ZXJCb29zdGluZyA9IHcuaXNCb29zdGluZztcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBIZWFydGJlYXQgcHJveGltaXR5IGNoZWNrIHdoZW4gYSBsYXJnZXIgZW5lbXkgc25ha2UgaXMgY2xvc2UgdG8gcGxheWVyXG4gICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycgJiYgdGhpcy5wbGF5ZXIgJiYgdGhpcy5wbGF5ZXIuYWxpdmUpIHtcbiAgICAgIGxldCBtYXhEYW5nZXIgPSAwO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IG90aGVyID0gdGhpcy53b3Jtc1tpXTtcbiAgICAgICAgaWYgKCFvdGhlci5hbGl2ZSB8fCBvdGhlci5pc1BsYXllcikgY29udGludWU7XG4gICAgICAgIGlmICh0aGlzLnBsYXllci50ZWFtICE9PSAwICYmIG90aGVyLnRlYW0gPT09IHRoaXMucGxheWVyLnRlYW0pIGNvbnRpbnVlO1xuICAgICAgICBpZiAob3RoZXIubWFzcyA8PSB0aGlzLnBsYXllci5tYXNzICogMS4xNSAmJiAhb3RoZXIuaXNCb3NzKSBjb250aW51ZTtcbiAgICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3Qob3RoZXIueCAtIHRoaXMucGxheWVyLngsIG90aGVyLnkgLSB0aGlzLnBsYXllci55KTtcbiAgICAgICAgaWYgKGQgPCA0MjApIHtcbiAgICAgICAgICBjb25zdCBwcm94ID0gMSAtIGQgLyA0MjA7XG4gICAgICAgICAgaWYgKHByb3ggPiBtYXhEYW5nZXIpIG1heERhbmdlciA9IHByb3g7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIGlmIChtYXhEYW5nZXIgPiAwLjEpIHtcbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5SGVhcnRiZWF0KG1heERhbmdlcik7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIFZlbm9tIFNwaXQgcHJvamVjdGlsZXNcbiAgICB0aGlzLnVwZGF0ZVZlbm9tUHJvamVjdGlsZXMoZHQpO1xuXG4gICAgLy8gRm9vZCBlYXRpbmcsIE1hZ25ldCBwdWxsLCBFeWUgZ2xhbmNlICYgVG9uZ3VlIG5lYXItZm9vZCBkZXRlY3Rpb25cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMud29ybXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHcgPSB0aGlzLndvcm1zW2ldO1xuICAgICAgaWYgKCF3LmFsaXZlKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGhhc01hZ25ldCA9IHcuaGFzUG93ZXJVcCgnbWFnbmV0Jyk7XG4gICAgICBjb25zdCBxdWVyeVIgPSBoYXNNYWduZXQgPyAxODUgOiBNYXRoLm1heCgxMjAsIHcucmFkaXVzICsgOTUpO1xuICAgICAgdGhpcy5mb29kR3JpZC5xdWVyeSh3LngsIHcueSwgcXVlcnlSLCB0aGlzLmZvb2RRdWVyeUJ1Zik7XG5cbiAgICAgIGNvbnN0IGVhdERpc3QgPSB3LnJhZGl1cyArIDE0O1xuICAgICAgbGV0IGNsb3Nlc3RGb29kRDIgPSBJbmZpbml0eTtcbiAgICAgIGxldCBjbG9zZXN0Rm9vZEFuZyA9IHcuYW5nbGU7XG4gICAgICB3Lm5lYXJGb29kID0gZmFsc2U7XG5cbiAgICAgIGZvciAobGV0IGogPSAwOyBqIDwgdGhpcy5mb29kUXVlcnlCdWYubGVuZ3RoOyBqKyspIHtcbiAgICAgICAgY29uc3QgZiA9IHRoaXMuZm9vZFF1ZXJ5QnVmW2pdO1xuICAgICAgICBpZiAoIWYuYWN0aXZlKSBjb250aW51ZTtcbiAgICAgICAgY29uc3QgZHggPSBmLnggLSB3Lng7XG4gICAgICAgIGNvbnN0IGR5ID0gZi55IC0gdy55O1xuICAgICAgICBjb25zdCBkMiA9IGR4ICogZHggKyBkeSAqIGR5O1xuXG4gICAgICAgIGlmIChkMiA8IGNsb3Nlc3RGb29kRDIpIHtcbiAgICAgICAgICBjbG9zZXN0Rm9vZEQyID0gZDI7XG4gICAgICAgICAgY2xvc2VzdEZvb2RBbmcgPSBNYXRoLmF0YW4yKGR5LCBkeCk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGQyIDwgMTEwICogMTEwKSB7XG4gICAgICAgICAgdy5uZWFyRm9vZCA9IHRydWU7XG4gICAgICAgIH1cblxuICAgICAgICBpZiAoZDIgPCAoZWF0RGlzdCArIGYucmFkaXVzKSAqKiAyKSB7XG4gICAgICAgICAgY29uc3Qgc3QgPSBQUkVZX1NUQVRTW2YucHJleVR5cGVdID8/IFBSRVlfU1RBVFMuaW5zZWN0O1xuICAgICAgICAgIGNvbnN0IHJlcyA9IHcuYWRkRm9vZChmLnZhbHVlLCBzdC5odW5nZXIpO1xuICAgICAgICAgIGlmICh3LmlzUGxheWVyKSB7XG4gICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlFYXQoZi5pc1NwZWNpYWwsIGYudmFsdWUpO1xuICAgICAgICAgICAgY29uc3Qgbm93TXMgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICAgICAgICAgIGlmIChmLmlzU3BlY2lhbCkge1xuICAgICAgICAgICAgICB0aGlzLmxhc3RFYXRWaWJlTXMgPSBub3dNcztcbiAgICAgICAgICAgICAgdGhpcy52aWJyYXRlKDE0KTtcbiAgICAgICAgICAgIH0gZWxzZSBpZiAobm93TXMgLSB0aGlzLmxhc3RFYXRWaWJlTXMgPj0gMTgwKSB7XG4gICAgICAgICAgICAgIHRoaXMubGFzdEVhdFZpYmVNcyA9IG5vd01zO1xuICAgICAgICAgICAgICB0aGlzLnZpYnJhdGUoOCk7XG4gICAgICAgICAgICB9XG5cbiAgICAgICAgICAgIHRoaXMuc2F2ZS5kYXRhLnRvdGFsRm9vZCArPSAxO1xuICAgICAgICAgICAgdGhpcy5zYXZlLnVwZGF0ZU1pc3Npb24oJ2VhdCcsIDEsIGZhbHNlKTtcbiAgICAgICAgICAgIHRoaXMucnVuTWF4TGVuZ3RoID0gTWF0aC5tYXgodGhpcy5ydW5NYXhMZW5ndGgsIHcubGVuZ3RoU3RhdCk7XG4gICAgICAgICAgICB0aGlzLnNhdmUuZGF0YS5sb25nZXN0TGVuZ3RoID0gTWF0aC5tYXgodGhpcy5zYXZlLmRhdGEubG9uZ2VzdExlbmd0aCwgdGhpcy5ydW5NYXhMZW5ndGgpO1xuICAgICAgICAgICAgdGhpcy5zYXZlLnVwZGF0ZU1pc3Npb24oJ2xlbmd0aCcsIHRoaXMucnVuTWF4TGVuZ3RoLCB0cnVlKTtcblxuICAgICAgICAgICAgLy8gUmVhbGlzdGljIGRpcnQvY3J1bWIgYnVyc3QgKG5vIGZsb2F0aW5nIHNwYXJrbGVzKVxuICAgICAgICAgICAgY29uc3QgYnVyc3RDb3VudCA9IHRoaXMuZWZmZWN0aXZlUXVhbGl0eSA9PT0gJ2xvdycgPyAyIDogNTtcbiAgICAgICAgICAgIHRoaXMucGFydGljbGVzLmJ1cnN0KGYueCwgZi55LCBiaW9tZS5kdXN0Q29sb3IsIGJ1cnN0Q291bnQsIDgwLCAzLjIsICdjaXJjbGUnKTtcblxuICAgICAgICAgICAgaWYgKHJlcy50cmlnZ2VyZWRTaGVkKSB7XG4gICAgICAgICAgICAgIHRoaXMuc2F2ZS5kYXRhLnNoZWRDb3VudCArPSAxO1xuICAgICAgICAgICAgICB0aGlzLnNhdmUudXBkYXRlTWlzc2lvbignc2hlZCcsIDEsIGZhbHNlKTtcbiAgICAgICAgICAgICAgdGhpcy5zb3VuZC5wbGF5U2hlZCgpO1xuICAgICAgICAgICAgICB0aGlzLnBhcnRpY2xlcy5idXJzdCh3LngsIHcueSwgUEFMRVRURS5ib25lV2hpdGUsIDE2LCAxMTAsIDUuNSwgJ2ZsYWtlJyk7XG4gICAgICAgICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uVG9hc3QoJ1NraW4gU2hlZCEgVGVtcG9yYXJ5IFNwZWVkIEJvb3N0IScsIFBBTEVUVEUuYWNjZW50QW1iZXIpO1xuICAgICAgICAgICAgICB0aGlzLnZpYnJhdGUoWzE1LCAxNSwgMjBdKTtcbiAgICAgICAgICAgICAgdGhpcy5hbm5vdW5jZU5ld0FjaGlldmVtZW50cygpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgICB0aGlzLmZvb2RQb29sLnJlbGVhc2UoZik7XG4gICAgICAgIH0gZWxzZSBpZiAoaGFzTWFnbmV0ICYmIGQyIDwgMTg1ICogMTg1ICYmIGQyID4gMSkge1xuICAgICAgICAgIGNvbnN0IGQgPSBNYXRoLnNxcnQoZDIpO1xuICAgICAgICAgIGNvbnN0IHB1bGwgPSAzOTAgKiBkdDtcbiAgICAgICAgICBmLnggLT0gKGR4IC8gZCkgKiBwdWxsO1xuICAgICAgICAgIGYueSAtPSAoZHkgLyBkKSAqIHB1bGw7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgaWYgKGNsb3Nlc3RGb29kRDIgPCAxNzAgKiAxNzApIHtcbiAgICAgICAgdy5leWVMb29rQW5nbGUgPSBjbG9zZXN0Rm9vZEFuZztcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHcuZXllTG9va0FuZ2xlID0gdy50YXJnZXRBbmdsZTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBQb3dlci11cCBwaWNrdXBzXG4gICAgZm9yIChsZXQgaSA9IHRoaXMucG93ZXJVcHMubGVuZ3RoIC0gMTsgaSA+PSAwOyBpLS0pIHtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLnBvd2VyVXBzW2ldO1xuICAgICAgbGV0IHBpY2tlZCA9IGZhbHNlO1xuICAgICAgZm9yIChsZXQgaiA9IDA7IGogPCB0aGlzLndvcm1zLmxlbmd0aDsgaisrKSB7XG4gICAgICAgIGNvbnN0IHcgPSB0aGlzLndvcm1zW2pdO1xuICAgICAgICBpZiAoIXcuYWxpdmUpIGNvbnRpbnVlO1xuICAgICAgICBjb25zdCBkMiA9ICh3LnggLSBwLngpICoqIDIgKyAody55IC0gcC55KSAqKiAyO1xuICAgICAgICBpZiAoZDIgPCAody5yYWRpdXMgKyBwLnJhZGl1cyArIDYpICoqIDIpIHtcbiAgICAgICAgICB3LmFkZFBvd2VyVXAocC50eXBlKTtcbiAgICAgICAgICBpZiAody5pc1BsYXllcikge1xuICAgICAgICAgICAgY29uc3QgaW5mbyA9IFBPV0VSVVBfSU5GT1twLnR5cGVdO1xuICAgICAgICAgICAgdGhpcy5zb3VuZC5wbGF5UG93ZXJVcCgpO1xuICAgICAgICAgICAgdGhpcy5zYXZlLnVwZGF0ZU1pc3Npb24oJ3Bvd2VydXBzJywgMSwgZmFsc2UpO1xuICAgICAgICAgICAgdGhpcy5wYXJ0aWNsZXMuYnVyc3QocC54LCBwLnksIGJpb21lLmR1c3RDb2xvciwgMTAsIDEyMCwgNCwgJ2xlYWYnKTtcbiAgICAgICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uVG9hc3QoYCR7aW5mby5uYW1lfSBBY3RpdmUgKCR7aW5mby5kdXJhdGlvbn1zKWAsIGluZm8uY29sb3IpO1xuICAgICAgICAgICAgdGhpcy52aWJyYXRlKDE2KTtcbiAgICAgICAgICB9XG4gICAgICAgICAgdGhpcy5wb3dlclVwcy5zcGxpY2UoaSwgMSk7XG4gICAgICAgICAgcGlja2VkID0gdHJ1ZTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuICAgICAgfVxuICAgICAgaWYgKHBpY2tlZCkgY29udGludWU7XG4gICAgfVxuXG4gICAgLy8gQ29sbGlzaW9uczogQm9yZGVyICsgQmF0dGxlIFJveWFsZSBTYWZlIFpvbmUgKyBTbmFrZSB2cyBTbmFrZVxuICAgIGNvbnN0IHRvS2lsbDogeyB2aWN0aW06IFdvcm07IGtpbGxlcjogV29ybSB8IG51bGw7IHJlYXNvbjogc3RyaW5nIH1bXSA9IFtdO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCB3ID0gdGhpcy53b3Jtc1tpXTtcbiAgICAgIGlmICghdy5hbGl2ZSkgY29udGludWU7XG5cbiAgICAgIGNvbnN0IGRpc3RDZW50ZXIgPSBNYXRoLmh5cG90KHcueCwgdy55KTtcbiAgICAgIGlmIChkaXN0Q2VudGVyICsgdy5yYWRpdXMgKiAwLjcgPj0gQVJFTkFfUkFESVVTKSB7XG4gICAgICAgIHRvS2lsbC5wdXNoKHsgdmljdGltOiB3LCBraWxsZXI6IG51bGwsIHJlYXNvbjogJ1N0cnVjayB0aGUgcm9ja3kgYXJlbmEgYm91bmRhcnknIH0pO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cblxuICAgICAgLy8gQmF0dGxlIFJveWFsZSBvdXQtb2Ytem9uZSBkYW1hZ2VcbiAgICAgIGlmICh0aGlzLm1vZGUgPT09ICdyb3lhbGUnICYmIGRpc3RDZW50ZXIgPiB0aGlzLnNhZmVab25lUmFkaXVzKSB7XG4gICAgICAgIHcubWFzcyAtPSAxMCAqIGR0O1xuICAgICAgICB3Lmh1bmdlciA9IE1hdGgubWF4KDAsIHcuaHVuZ2VyIC0gMTggKiBkdCk7XG4gICAgICAgIGlmICh3Lm1hc3MgPD0gV09STV9TVEFSVF9NQVNTICogMC41NSkge1xuICAgICAgICAgIHRvS2lsbC5wdXNoKHsgdmljdGltOiB3LCBraWxsZXI6IG51bGwsIHJlYXNvbjogJ0VsaW1pbmF0ZWQgb3V0c2lkZSB0aGUgc2FmZSB6b25lJyB9KTtcbiAgICAgICAgICBjb250aW51ZTtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBpZiAody5pbnZ1bG5UaW1lciA+IDAgfHwgdy5oYXNQb3dlclVwKCdnaG9zdCcpKSBjb250aW51ZTtcblxuICAgICAgY29uc3QgY2hlY2tOZWFyTWlzcyA9IHcuaXNQbGF5ZXIgJiYgdGhpcy5zY3JlZW4gPT09ICdwbGF5aW5nJyAmJiB0aGlzLm5lYXJNaXNzQ29vbGRvd24gPD0gMDtcbiAgICAgIGNvbnN0IHF1ZXJ5UmFkaXVzID0gY2hlY2tOZWFyTWlzcyA/IHcucmFkaXVzICsgNzYgOiB3LnJhZGl1cyArIDM4O1xuICAgICAgdGhpcy5zZWdHcmlkLnF1ZXJ5KHcueCwgdy55LCBxdWVyeVJhZGl1cywgdGhpcy5zZWdRdWVyeUJ1Zik7XG5cbiAgICAgIGxldCBjb2xsaWRlZCA9IGZhbHNlO1xuICAgICAgbGV0IGJlc3ROZWFyTWlzc0ludGVuc2l0eSA9IDA7XG4gICAgICBsZXQgbmVhck1pc3NIZWFkR3JhemUgPSBmYWxzZTtcbiAgICAgIGNvbnN0IG5lYXJNaXNzTWFyZ2luID0gMjYgKyB3LnJhZGl1cyAqIDAuNjU7XG5cbiAgICAgIGZvciAobGV0IGogPSAwOyBqIDwgdGhpcy5zZWdRdWVyeUJ1Zi5sZW5ndGg7IGorKykge1xuICAgICAgICBjb25zdCByZWYgPSB0aGlzLnNlZ1F1ZXJ5QnVmW2pdO1xuICAgICAgICBpZiAocmVmLndvcm1JZCA9PT0gdy5pZCkgY29udGludWU7XG4gICAgICAgIGlmICh3LnRlYW0gIT09IDAgJiYgcmVmLnRlYW0gPT09IHcudGVhbSkgY29udGludWU7IC8vIFRlYW0gTW9kZTogbm8gZnJpZW5kbHkgZmlyZSFcbiAgICAgICAgY29uc3Qgb3RoZXIgPSB0aGlzLndvcm1CeUlkLmdldChyZWYud29ybUlkKTtcbiAgICAgICAgaWYgKCFvdGhlciB8fCAhb3RoZXIuYWxpdmUgfHwgb3RoZXIuaGFzUG93ZXJVcCgnZ2hvc3QnKSkgY29udGludWU7XG5cbiAgICAgICAgY29uc3QgaGl0RGlzdCA9ICh3LnJhZGl1cyArIHJlZi5yYWRpdXMpICogMC43ODtcbiAgICAgICAgY29uc3QgZHggPSB3LnggLSByZWYueDtcbiAgICAgICAgY29uc3QgZHkgPSB3LnkgLSByZWYueTtcbiAgICAgICAgY29uc3QgZDIgPSBkeCAqIGR4ICsgZHkgKiBkeTtcbiAgICAgICAgaWYgKGQyIDwgaGl0RGlzdCAqIGhpdERpc3QpIHtcbiAgICAgICAgICBjb2xsaWRlZCA9IHRydWU7XG4gICAgICAgICAgaWYgKHcuY29uc3VtZVNoaWVsZCgpKSB7XG4gICAgICAgICAgICBjb25zdCBwdXNoQW5nID0gTWF0aC5hdGFuMihkeSwgZHgpO1xuICAgICAgICAgICAgdy54ICs9IE1hdGguY29zKHB1c2hBbmcpICogMzI7XG4gICAgICAgICAgICB3LnkgKz0gTWF0aC5zaW4ocHVzaEFuZykgKiAzMjtcbiAgICAgICAgICAgIHcuYW5nbGUgPSBwdXNoQW5nO1xuICAgICAgICAgICAgdy50YXJnZXRBbmdsZSA9IHB1c2hBbmc7XG4gICAgICAgICAgICBpZiAody5pc1BsYXllcikge1xuICAgICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlTaGllbGRCcmVhaygpO1xuICAgICAgICAgICAgICB0aGlzLnBhcnRpY2xlcy5idXJzdCh3LngsIHcueSwgUEFMRVRURS5ib25lV2hpdGUsIDE0LCAxNTAsIDQuNSwgJ2ZsYWtlJyk7XG4gICAgICAgICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uVG9hc3QoJ1RoaWNrIFNjYWxlcyBTYXZlZCBZb3UhJywgUEFMRVRURS5mb3Jlc3RHcmVlbik7XG4gICAgICAgICAgICAgIHRoaXMudmlicmF0ZSgyNCk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBicmVhaztcbiAgICAgICAgICB9XG5cbiAgICAgICAgICBpZiAocmVmLnNlZ0luZGV4ID09PSAwKSB7XG4gICAgICAgICAgICB0b0tpbGwucHVzaCh7IHZpY3RpbTogdywga2lsbGVyOiBvdGhlciwgcmVhc29uOiBgSGVhZC1vbiBjbGFzaCB3aXRoICR7b3RoZXIubmFtZX1gIH0pO1xuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICB0b0tpbGwucHVzaCh7IHZpY3RpbTogdywga2lsbGVyOiBvdGhlciwgcmVhc29uOiBgRWxpbWluYXRlZCBieSAke290aGVyLm5hbWV9YCB9KTtcbiAgICAgICAgICB9XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH0gZWxzZSBpZiAoY2hlY2tOZWFyTWlzcykge1xuICAgICAgICAgIGNvbnN0IG91dGVyRGlzdCA9IGhpdERpc3QgKyBuZWFyTWlzc01hcmdpbjtcbiAgICAgICAgICBpZiAoZDIgPCBvdXRlckRpc3QgKiBvdXRlckRpc3QpIHtcbiAgICAgICAgICAgIGNvbnN0IGdhcCA9IE1hdGguc3FydChkMikgLSBoaXREaXN0O1xuICAgICAgICAgICAgY29uc3QgY2xvc2VuZXNzID0gMSAtIE1hdGgubWF4KDAsIGdhcCkgLyBuZWFyTWlzc01hcmdpbjtcbiAgICAgICAgICAgIGNvbnN0IGJvb3N0Qm9udXMgPSB3LmlzQm9vc3RpbmcgPyAwLjE2IDogMDtcbiAgICAgICAgICAgIGNvbnN0IGhlYWRCb251cyA9IHJlZi5zZWdJbmRleCA9PT0gMCA/IDAuMTQgOiAwO1xuICAgICAgICAgICAgY29uc3QgaW50ZW5zaXR5ID0gTWF0aC5taW4oMSwgMC4zICsgY2xvc2VuZXNzICogMC43ICsgYm9vc3RCb251cyArIGhlYWRCb251cyk7XG4gICAgICAgICAgICBpZiAoaW50ZW5zaXR5ID4gYmVzdE5lYXJNaXNzSW50ZW5zaXR5KSB7XG4gICAgICAgICAgICAgIGJlc3ROZWFyTWlzc0ludGVuc2l0eSA9IGludGVuc2l0eTtcbiAgICAgICAgICAgICAgbmVhck1pc3NIZWFkR3JhemUgPSByZWYuc2VnSW5kZXggPT09IDA7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIGlmIChjaGVja05lYXJNaXNzICYmICFjb2xsaWRlZCAmJiBiZXN0TmVhck1pc3NJbnRlbnNpdHkgPiAwKSB7XG4gICAgICAgIHRoaXMubmVhck1pc3NDb29sZG93biA9IDEuMTU7XG4gICAgICAgIHRoaXMuc291bmQucGxheU5lYXJNaXNzKGJlc3ROZWFyTWlzc0ludGVuc2l0eSwgbmVhck1pc3NIZWFkR3JhemUpO1xuICAgICAgICB0aGlzLnZpYnJhdGUoMTApO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIEFwcGx5IGRlYXRoc1xuICAgIGNvbnN0IGtpbGxlZElkcyA9IG5ldyBTZXQ8bnVtYmVyPigpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdG9LaWxsLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCB7IHZpY3RpbSwga2lsbGVyLCByZWFzb24gfSA9IHRvS2lsbFtpXTtcbiAgICAgIGlmICghdmljdGltLmFsaXZlIHx8IGtpbGxlZElkcy5oYXModmljdGltLmlkKSkgY29udGludWU7XG4gICAgICBraWxsZWRJZHMuYWRkKHZpY3RpbS5pZCk7XG4gICAgICB0aGlzLmtpbGxXb3JtKHZpY3RpbSwga2lsbGVyLCByZWFzb24pO1xuICAgIH1cblxuICAgIC8vIFJlbW92ZSBmaW5pc2hlZCBkZWFkIGJvdHMgJiBrZWVwIGFyZW5hIHBvcHVsYXRlZCAoZXhjZXB0IGluIEJhdHRsZSBSb3lhbGUhKVxuICAgIGZvciAobGV0IGkgPSB0aGlzLndvcm1zLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICBjb25zdCB3ID0gdGhpcy53b3Jtc1tpXTtcbiAgICAgIGlmICghdy5hbGl2ZSAmJiB3LmR5aW5nVGltZXIgPD0gMCAmJiAhdy5pc1BsYXllcikge1xuICAgICAgICB0aGlzLndvcm1zLnNwbGljZShpLCAxKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAodGhpcy5tb2RlICE9PSAncm95YWxlJykge1xuICAgICAgdGhpcy5ib3RSZXNwYXduQWNjdW0gKz0gZHQ7XG4gICAgICBpZiAodGhpcy5ib3RSZXNwYXduQWNjdW0gPj0gMC41KSB7XG4gICAgICAgIHRoaXMuYm90UmVzcGF3bkFjY3VtID0gMDtcbiAgICAgICAgY29uc3QgYWxpdmVCb3RzID0gdGhpcy53b3Jtcy5maWx0ZXIoKHcpID0+ICF3LmlzUGxheWVyICYmICF3LmlzQm9zcyAmJiB3LmFsaXZlKS5sZW5ndGg7XG4gICAgICAgIGlmIChhbGl2ZUJvdHMgPCBCT1RfQ09VTlQpIHtcbiAgICAgICAgICB0aGlzLnNwYXduQm90KGZhbHNlLCBhbGl2ZUJvdHMpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gUmVmaWxsIHByZXkgJiBwb3dlci11cHMgc21vb3RobHlcbiAgICBpZiAodGhpcy5mb29kUG9vbC5hY3RpdmVDb3VudCA8IEJBU0VfRk9PRF9UQVJHRVQpIHtcbiAgICAgIGZvciAobGV0IGsgPSAwOyBrIDwgNDsgaysrKSB7XG4gICAgICAgIGlmICh0aGlzLmZvb2RQb29sLmFjdGl2ZUNvdW50IDwgQkFTRV9GT09EX1RBUkdFVCkgdGhpcy5zcGF3blJhbmRvbUZvb2QoZmFsc2UpO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAodGhpcy5mb29kUG9vbC5zcGVjaWFsQ291bnQgPCBTUEVDSUFMX0ZPT0RfVEFSR0VUICYmIE1hdGgucmFuZG9tKCkgPCBkdCAqIDIpIHtcbiAgICAgIHRoaXMuc3Bhd25SYW5kb21Gb29kKHRydWUpO1xuICAgIH1cbiAgICBpZiAodGhpcy5wb3dlclVwcy5sZW5ndGggPCBQT1dFUlVQX1RBUkdFVCAmJiBNYXRoLnJhbmRvbSgpIDwgZHQgKiAwLjc1KSB7XG4gICAgICB0aGlzLnNwYXduUmFuZG9tUG93ZXJVcCgpO1xuICAgIH1cblxuICAgIC8vIFVwZGF0ZSBwYXJ0aWNsZXMgJiBmbG9hdGluZyBjYWxsb3V0c1xuICAgIHRoaXMucGFydGljbGVzLnVwZGF0ZShkdCk7XG4gICAgZm9yIChsZXQgaSA9IHRoaXMuZW1vamlzLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICBjb25zdCBlID0gdGhpcy5lbW9qaXNbaV07XG4gICAgICBlLmxpZmUgLT0gZHQ7XG4gICAgICBlLnkgLT0gMzAgKiBkdDtcbiAgICAgIGlmIChlLmxpZmUgPD0gMCkgdGhpcy5lbW9qaXMuc3BsaWNlKGksIDEpO1xuICAgIH1cblxuICAgIC8vIFVwZGF0ZSBjYW1lcmFcbiAgICB0aGlzLnVwZGF0ZUNhbWVyYShkdCk7XG5cbiAgICAvLyBUaHJvdHRsZWQgSFVEIHVwZGF0ZXMgKH4xMCBIeilcbiAgICBpZiAodGhpcy5zY3JlZW4gPT09ICdwbGF5aW5nJykge1xuICAgICAgdGhpcy5odWRBY2N1bSArPSBkdDtcbiAgICAgIGlmICh0aGlzLmh1ZEFjY3VtID49IDAuMSkge1xuICAgICAgICB0aGlzLmh1ZEFjY3VtID0gMDtcbiAgICAgICAgaWYgKHRoaXMucGxheWVyICYmIHRoaXMucGxheWVyLmFsaXZlKSB7XG4gICAgICAgICAgdGhpcy5zYXZlLnVwZGF0ZU1pc3Npb24oJ3N1cnZpdmUnLCBNYXRoLmZsb29yKHRoaXMucnVuVGltZSksIHRydWUpO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMucHVzaEh1ZFVwZGF0ZSgpO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlVmVub21Qcm9qZWN0aWxlcyhkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgZm9yIChsZXQgaSA9IHRoaXMudmVub21Qcm9qZWN0aWxlcy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgICAgY29uc3QgdiA9IHRoaXMudmVub21Qcm9qZWN0aWxlc1tpXTtcbiAgICAgIHYueCArPSB2LnZ4ICogZHQ7XG4gICAgICB2LnkgKz0gdi52eSAqIGR0O1xuICAgICAgdi5saWZlIC09IGR0O1xuICAgICAgaWYgKHYubGlmZSA8PSAwIHx8IE1hdGguaHlwb3Qodi54LCB2LnkpID4gQVJFTkFfUkFESVVTKSB7XG4gICAgICAgIGlmICh2Lm93bmVySWQgPT09IHRoaXMucGxheWVyPy5pZCkge1xuICAgICAgICAgIHRoaXMuc291bmQucGxheVZlbm9tSW1wYWN0KGZhbHNlLCAwLjUpO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMudmVub21Qcm9qZWN0aWxlcy5zcGxpY2UoaSwgMSk7XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuXG4gICAgICAvLyBIaXQgZGV0ZWN0aW9uIGFnYWluc3Qgcml2YWwgc25ha2VzXG4gICAgICBsZXQgaGl0ID0gZmFsc2U7XG4gICAgICBmb3IgKGxldCBqID0gMDsgaiA8IHRoaXMud29ybXMubGVuZ3RoOyBqKyspIHtcbiAgICAgICAgY29uc3QgdyA9IHRoaXMud29ybXNbal07XG4gICAgICAgIGlmICghdy5hbGl2ZSB8fCB3LmlkID09PSB2Lm93bmVySWQpIGNvbnRpbnVlO1xuICAgICAgICBpZiAodi5vd25lclRlYW0gIT09IDAgJiYgdy50ZWFtID09PSB2Lm93bmVyVGVhbSkgY29udGludWU7XG5cbiAgICAgICAgLy8gQ2hlY2sgaGVhZCBhbmQgZmlyc3QgZmV3IGJvZHkgc2VnbWVudHNcbiAgICAgICAgY29uc3QgbWF4U2VnID0gTWF0aC5taW4ody5zZWdtZW50cy5sZW5ndGgsIDE2KTtcbiAgICAgICAgZm9yIChsZXQgcyA9IDA7IHMgPCBtYXhTZWc7IHMrKykge1xuICAgICAgICAgIGNvbnN0IHNlZyA9IHcuc2VnbWVudHNbc107XG4gICAgICAgICAgY29uc3QgZDIgPSAodi54IC0gc2VnLngpICoqIDIgKyAodi55IC0gc2VnLnkpICoqIDI7XG4gICAgICAgICAgaWYgKGQyIDwgKHcucmFkaXVzICsgdi5yYWRpdXMgKyA0KSAqKiAyKSB7XG4gICAgICAgICAgICB3LnNsb3dUaW1lciA9IFZFTk9NX1NMT1dfRFVSQVRJT047XG4gICAgICAgICAgICB0aGlzLnBhcnRpY2xlcy5idXJzdCh2LngsIHYueSwgUEFMRVRURS5tb3NzLCA4LCA5NSwgMy41LCAnY2lyY2xlJyk7XG4gICAgICAgICAgICBpZiAodi5vd25lcklkID09PSB0aGlzLnBsYXllcj8uaWQgfHwgdy5pc1BsYXllcikge1xuICAgICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlWZW5vbUltcGFjdCh0cnVlLCAxLjApO1xuICAgICAgICAgICAgfSBlbHNlIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICAgICAgICAgIGNvbnN0IGNhbURpc3QgPSBNYXRoLmh5cG90KHYueCAtIHRoaXMuY2FtWCwgdi55IC0gdGhpcy5jYW1ZKTtcbiAgICAgICAgICAgICAgaWYgKGNhbURpc3QgPCA3NTApIHtcbiAgICAgICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlWZW5vbUltcGFjdCh0cnVlLCBNYXRoLm1heCgwLjIsIDEgLSBjYW1EaXN0IC8gNzUwKSAqIDAuNjUpO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAodi5vd25lcklkID09PSB0aGlzLnBsYXllcj8uaWQpIHtcbiAgICAgICAgICAgICAgdGhpcy5zYXZlLmRhdGEudmVub21IaXRzICs9IDE7XG4gICAgICAgICAgICAgIHRoaXMuc2F2ZS51cGRhdGVNaXNzaW9uKCd2ZW5vbScsIDEsIGZhbHNlKTtcbiAgICAgICAgICAgICAgdGhpcy5jYWxsYmFja3Mub25Ub2FzdChgVmVub20gSGl0ISAke3cubmFtZX0gU2xvd2VkIDNzYCwgUEFMRVRURS5tb3NzKTtcbiAgICAgICAgICAgICAgdGhpcy5hbm5vdW5jZU5ld0FjaGlldmVtZW50cygpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaGl0ID0gdHJ1ZTtcbiAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBpZiAoaGl0KSBicmVhaztcbiAgICAgIH1cbiAgICAgIGlmIChoaXQpIHtcbiAgICAgICAgdGhpcy52ZW5vbVByb2plY3RpbGVzLnNwbGljZShpLCAxKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZUVhZ2xlRXZlbnQoZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIGNvbnN0IGUgPSB0aGlzLmVhZ2xlO1xuICAgIGlmICghZS5hY3RpdmUpIHtcbiAgICAgIHRoaXMuZWFnbGVDb29sZG93biAtPSBkdDtcbiAgICAgIGlmICh0aGlzLmVhZ2xlQ29vbGRvd24gPD0gMCkge1xuICAgICAgICAvLyBGaW5kIGxvbmdlc3QgZXhwb3NlZCBzbmFrZVxuICAgICAgICBsZXQgbG9uZ2VzdDogV29ybSB8IG51bGwgPSBudWxsO1xuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMud29ybXMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCB3ID0gdGhpcy53b3Jtc1tpXTtcbiAgICAgICAgICBpZiAoIXcuYWxpdmUgfHwgdy5pc0Jvc3MgfHwgdy5pc0hpZGRlbikgY29udGludWU7XG4gICAgICAgICAgaWYgKCFsb25nZXN0IHx8IHcubWFzcyA+IGxvbmdlc3QubWFzcykgbG9uZ2VzdCA9IHc7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGxvbmdlc3QpIHtcbiAgICAgICAgICBjb25zdCBlbnRyeUFuZyA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICAgICAgICBlLmFjdGl2ZSA9IHRydWU7XG4gICAgICAgICAgZS5waGFzZSA9ICd3YXJuaW5nJztcbiAgICAgICAgICBlLnRpbWVyID0gMi42O1xuICAgICAgICAgIGUudGFyZ2V0V29ybUlkID0gbG9uZ2VzdC5pZDtcbiAgICAgICAgICBlLnN0YXJ0WCA9IGxvbmdlc3QueCAtIE1hdGguY29zKGVudHJ5QW5nKSAqIDE0MDA7XG4gICAgICAgICAgZS5zdGFydFkgPSBsb25nZXN0LnkgLSBNYXRoLnNpbihlbnRyeUFuZykgKiAxNDAwO1xuICAgICAgICAgIGUueCA9IGUuc3RhcnRYO1xuICAgICAgICAgIGUueSA9IGUuc3RhcnRZO1xuICAgICAgICAgIGUudGFyZ2V0WCA9IGxvbmdlc3QueDtcbiAgICAgICAgICBlLnRhcmdldFkgPSBsb25nZXN0Lnk7XG4gICAgICAgICAgZS5hbmdsZSA9IGVudHJ5QW5nO1xuICAgICAgICAgIGUud2luZ1BoYXNlID0gMDtcbiAgICAgICAgICBlLmdyYWJiZWQgPSBmYWxzZTtcbiAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlFYWdsZVNjcmVlY2goKTtcbiAgICAgICAgICBpZiAobG9uZ2VzdC5pc1BsYXllcikge1xuICAgICAgICAgICAgdGhpcy5jYWxsYmFja3Mub25Ub2FzdCgnRWFnbGUgU3dvb3BpbmchIEhpZGUgaW4gYSBCdXNoIG9yIEJ1cnJvdyEnLCBQQUxFVFRFLndhcm5pbmdSZWQpO1xuICAgICAgICAgICAgdGhpcy52aWJyYXRlKFszMCwgMjUsIDMwXSk7XG4gICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uVG9hc3QoYEVhZ2xlIEh1bnRpbmcgJHtsb25nZXN0Lm5hbWV9IWAsIFBBTEVUVEUuY2xheSk7XG4gICAgICAgICAgfVxuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHRoaXMuZWFnbGVDb29sZG93biA9IDI1O1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgZS53aW5nUGhhc2UgKz0gZHQgKiA3LjU7XG4gICAgZS50aW1lciAtPSBkdDtcblxuICAgIGNvbnN0IHRhcmdldCA9IHRoaXMud29ybXMuZmluZCgodykgPT4gdy5pZCA9PT0gZS50YXJnZXRXb3JtSWQgJiYgdy5hbGl2ZSkgPz8gbnVsbDtcblxuICAgIGlmIChlLnBoYXNlID09PSAnd2FybmluZycpIHtcbiAgICAgIGlmICh0YXJnZXQgJiYgIXRhcmdldC5pc0hpZGRlbikge1xuICAgICAgICBlLnRhcmdldFggPSB0YXJnZXQueDtcbiAgICAgICAgZS50YXJnZXRZID0gdGFyZ2V0Lnk7XG4gICAgICAgIGUuYW5nbGUgPSBNYXRoLmF0YW4yKGUudGFyZ2V0WSAtIGUueSwgZS50YXJnZXRYIC0gZS54KTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IHAgPSAxIC0gTWF0aC5tYXgoMCwgZS50aW1lciAvIDIuNik7XG4gICAgICBlLnggPSBlLnN0YXJ0WCArIChlLnRhcmdldFggLSBlLnN0YXJ0WCkgKiBwICogMC41NTtcbiAgICAgIGUueSA9IGUuc3RhcnRZICsgKGUudGFyZ2V0WSAtIGUuc3RhcnRZKSAqIHAgKiAwLjU1O1xuICAgICAgaWYgKGUudGltZXIgPD0gMCkge1xuICAgICAgICBlLnBoYXNlID0gJ3N3b29wJztcbiAgICAgICAgZS50aW1lciA9IDEuMTtcbiAgICAgICAgZS5zdGFydFggPSBlLng7XG4gICAgICAgIGUuc3RhcnRZID0gZS55O1xuICAgICAgfVxuICAgIH0gZWxzZSBpZiAoZS5waGFzZSA9PT0gJ3N3b29wJykge1xuICAgICAgaWYgKHRhcmdldCAmJiAhdGFyZ2V0LmlzSGlkZGVuKSB7XG4gICAgICAgIGUudGFyZ2V0WCA9IHRhcmdldC54O1xuICAgICAgICBlLnRhcmdldFkgPSB0YXJnZXQueTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IHAgPSAxIC0gTWF0aC5tYXgoMCwgZS50aW1lciAvIDEuMSk7XG4gICAgICBlLnggPSBlLnN0YXJ0WCArIChlLnRhcmdldFggLSBlLnN0YXJ0WCkgKiBwO1xuICAgICAgZS55ID0gZS5zdGFydFkgKyAoZS50YXJnZXRZIC0gZS5zdGFydFkpICogcDtcbiAgICAgIGUuYW5nbGUgPSBNYXRoLmF0YW4yKGUudGFyZ2V0WSAtIGUuc3RhcnRZLCBlLnRhcmdldFggLSBlLnN0YXJ0WCk7XG5cbiAgICAgIGlmIChlLnRpbWVyIDw9IDApIHtcbiAgICAgICAgLy8gQXR0ZW1wdCBncmFiIVxuICAgICAgICBpZiAodGFyZ2V0ICYmICF0YXJnZXQuaXNIaWRkZW4gJiYgIXRhcmdldC5oYXNQb3dlclVwKCdjYW1vdWZsYWdlJykpIHtcbiAgICAgICAgICBpZiAodGFyZ2V0LmNvbnN1bWVTaGllbGQoKSkge1xuICAgICAgICAgICAgaWYgKHRhcmdldC5pc1BsYXllcikge1xuICAgICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlTaGllbGRCcmVhaygpO1xuICAgICAgICAgICAgICB0aGlzLmNhbGxiYWNrcy5vblRvYXN0KCdUaGljayBTY2FsZXMgUmVwZWxsZWQgdGhlIEVhZ2xlIScsIFBBTEVUVEUuZm9yZXN0R3JlZW4pO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICB0aGlzLmtpbGxXb3JtKHRhcmdldCwgbnVsbCwgJ1NuYXRjaGVkIGJ5IHRoZSBodW50aW5nIEVhZ2xlJyk7XG4gICAgICAgICAgfVxuICAgICAgICB9IGVsc2UgaWYgKHRhcmdldCAmJiB0YXJnZXQuaXNQbGF5ZXIgJiYgdGFyZ2V0LmlzSGlkZGVuKSB7XG4gICAgICAgICAgdGhpcy5jYWxsYmFja3Mub25Ub2FzdCgnSGlkZGVuIFNhZmVseSBmcm9tIHRoZSBFYWdsZSEnLCBQQUxFVFRFLm1vc3MpO1xuICAgICAgICB9XG4gICAgICAgIGUucGhhc2UgPSAnZXhpdCc7XG4gICAgICAgIGUudGltZXIgPSAxLjY7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIC8vIEV4aXQgZmx5YXdheVxuICAgICAgZS54ICs9IE1hdGguY29zKGUuYW5nbGUpICogOTUwICogZHQ7XG4gICAgICBlLnkgKz0gTWF0aC5zaW4oZS5hbmdsZSkgKiA5NTAgKiBkdDtcbiAgICAgIGlmIChlLnRpbWVyIDw9IDApIHtcbiAgICAgICAgZS5hY3RpdmUgPSBmYWxzZTtcbiAgICAgICAgdGhpcy5lYWdsZUNvb2xkb3duID0gNTAgKyBNYXRoLnJhbmRvbSgpICogMTg7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBhcHBseVBsYXllcklucHV0KCk6IHZvaWQge1xuICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcjtcbiAgICBpZiAoIXAgfHwgIXAuYWxpdmUpIHJldHVybjtcblxuICAgIC8vIDEuIEhhcmR3YXJlIEdhbWVwYWRcbiAgICBsZXQgZ2FtZXBhZFVzZWQgPSBmYWxzZTtcbiAgICBsZXQgZ2FtZXBhZEJvb3N0ID0gZmFsc2U7XG4gICAgaWYgKG5hdmlnYXRvci5nZXRHYW1lcGFkcykge1xuICAgICAgY29uc3QgcGFkcyA9IG5hdmlnYXRvci5nZXRHYW1lcGFkcygpO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBwYWRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IGdwID0gcGFkc1tpXTtcbiAgICAgICAgaWYgKCFncCkgY29udGludWU7XG4gICAgICAgIGNvbnN0IGF4ID0gZ3AuYXhlc1swXSA/PyAwO1xuICAgICAgICBjb25zdCBheSA9IGdwLmF4ZXNbMV0gPz8gMDtcbiAgICAgICAgaWYgKE1hdGguaHlwb3QoYXgsIGF5KSA+IDAuMjIpIHtcbiAgICAgICAgICBwLnRhcmdldEFuZ2xlID0gTWF0aC5hdGFuMihheSwgYXgpO1xuICAgICAgICAgIGdhbWVwYWRVc2VkID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoZ3AuYnV0dG9uc1swXT8ucHJlc3NlZCB8fCBncC5idXR0b25zWzddPy5wcmVzc2VkKSB7XG4gICAgICAgICAgZ2FtZXBhZEJvb3N0ID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCB2ZW5vbURvd24gPSBCb29sZWFuKGdwLmJ1dHRvbnNbMV0/LnByZXNzZWQgfHwgZ3AuYnV0dG9uc1syXT8ucHJlc3NlZCk7XG4gICAgICAgIGlmICh2ZW5vbURvd24gJiYgIXRoaXMuZ2FtZXBhZFZlbm9tV2FzRG93bikge1xuICAgICAgICAgIHRoaXMudHJpZ2dlclBsYXllclZlbm9tKCk7XG4gICAgICAgIH1cbiAgICAgICAgdGhpcy5nYW1lcGFkVmVub21XYXNEb3duID0gdmVub21Eb3duO1xuICAgICAgICBicmVhaztcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyAyLiBUb3VjaCB2aXJ0dWFsIGpveXN0aWNrXG4gICAgaWYgKCFnYW1lcGFkVXNlZCAmJiB0aGlzLmpveXN0aWNrLmFjdGl2ZSAmJiB0aGlzLmpveXN0aWNrQW5nbGUgIT09IG51bGwpIHtcbiAgICAgIHAudGFyZ2V0QW5nbGUgPSB0aGlzLmpveXN0aWNrQW5nbGU7XG4gICAgfSBlbHNlIGlmICghZ2FtZXBhZFVzZWQpIHtcbiAgICAgIC8vIDMuIEtleWJvYXJkIFdBU0QgLyBBcnJvd3NcbiAgICAgIGxldCBreCA9IDA7XG4gICAgICBsZXQga3kgPSAwO1xuICAgICAgaWYgKHRoaXMua2V5cy5oYXMoJ0tleVcnKSB8fCB0aGlzLmtleXMuaGFzKCdBcnJvd1VwJykpIGt5IC09IDE7XG4gICAgICBpZiAodGhpcy5rZXlzLmhhcygnS2V5UycpIHx8IHRoaXMua2V5cy5oYXMoJ0Fycm93RG93bicpKSBreSArPSAxO1xuICAgICAgaWYgKHRoaXMua2V5cy5oYXMoJ0tleUEnKSB8fCB0aGlzLmtleXMuaGFzKCdBcnJvd0xlZnQnKSkga3ggLT0gMTtcbiAgICAgIGlmICh0aGlzLmtleXMuaGFzKCdLZXlEJykgfHwgdGhpcy5rZXlzLmhhcygnQXJyb3dSaWdodCcpKSBreCArPSAxO1xuXG4gICAgICBpZiAoa3ggIT09IDAgfHwga3kgIT09IDApIHtcbiAgICAgICAgcC50YXJnZXRBbmdsZSA9IE1hdGguYXRhbjIoa3ksIGt4KTtcbiAgICAgIH0gZWxzZSBpZiAodGhpcy5oYXNNb3VzZSkge1xuICAgICAgICAvLyA0LiBNb3VzZS1mb2xsb3cgc3RlZXJpbmdcbiAgICAgICAgY29uc3QgeyB3aWR0aCwgaGVpZ2h0IH0gPSB0aGlzLnJlbmRlcmVyLmdldFNpemUoKTtcbiAgICAgICAgY29uc3QgZHggPSB0aGlzLm1vdXNlWCAtIHdpZHRoICogMC41O1xuICAgICAgICBjb25zdCBkeSA9IHRoaXMubW91c2VZIC0gaGVpZ2h0ICogMC41O1xuICAgICAgICBpZiAoZHggKiBkeCArIGR5ICogZHkgPiAzNikge1xuICAgICAgICAgIHAudGFyZ2V0QW5nbGUgPSBNYXRoLmF0YW4yKGR5LCBkeCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICBwLndhbnRzQm9vc3QgPVxuICAgICAgdGhpcy5tb3VzZUJvb3N0IHx8XG4gICAgICB0aGlzLnRvdWNoQm9vc3QgfHxcbiAgICAgIGdhbWVwYWRCb29zdCB8fFxuICAgICAgdGhpcy5rZXlzLmhhcygnU3BhY2UnKSB8fFxuICAgICAgdGhpcy5rZXlzLmhhcygnU2hpZnRMZWZ0JykgfHxcbiAgICAgIHRoaXMua2V5cy5oYXMoJ1NoaWZ0UmlnaHQnKTtcbiAgfVxuXG4gIHByaXZhdGUga2lsbFdvcm0odmljdGltOiBXb3JtLCBraWxsZXI6IFdvcm0gfCBudWxsLCByZWFzb246IHN0cmluZyk6IHZvaWQge1xuICAgIHZpY3RpbS5hbGl2ZSA9IGZhbHNlO1xuICAgIHZpY3RpbS5keWluZ1RpbWVyID0gMC42NTtcblxuICAgIGNvbnN0IGJpb21lID0gZ2V0QmlvbWVCeUlkKHRoaXMuc2F2ZS5kYXRhLnNlbGVjdGVkQmlvbWUpO1xuICAgIGNvbnN0IGJ1cnN0QW10ID0gdGhpcy5lZmZlY3RpdmVRdWFsaXR5ID09PSAnbG93JyA/IDggOiAxNjtcbiAgICB0aGlzLnBhcnRpY2xlcy5idXJzdCh2aWN0aW0ueCwgdmljdGltLnksIGJpb21lLmR1c3RDb2xvciwgYnVyc3RBbXQsIDE2MCwgNSwgJ2NpcmNsZScpO1xuICAgIHRoaXMucGFydGljbGVzLmJ1cnN0KHZpY3RpbS54LCB2aWN0aW0ueSwgdmljdGltLnNraW4uYmFzZUNvbG9yLCBNYXRoLmZsb29yKGJ1cnN0QW10ICogMC41KSwgMTIwLCA0LjUsICdmbGFrZScpO1xuXG4gICAgLy8gQm9keSBmYWRlcyBpbnRvIHJlYWxpc3RpYyBwcmV5IGl0ZW1zIGFsb25nIHRoZSBzcGluZVxuICAgIGNvbnN0IGRyb3BDb3VudCA9IHZpY3RpbS5pc0Jvc3MgPyAzNiA6IDIyO1xuICAgIGNvbnN0IHN0ZXAgPSBNYXRoLm1heCgxLCBNYXRoLmZsb29yKHZpY3RpbS5zZWdtZW50cy5sZW5ndGggLyBkcm9wQ291bnQpKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHZpY3RpbS5zZWdtZW50cy5sZW5ndGg7IGkgKz0gc3RlcCkge1xuICAgICAgY29uc3Qgc2VnID0gdmljdGltLnNlZ21lbnRzW2ldO1xuICAgICAgY29uc3QgcHJleTogUHJleVR5cGUgPSB2aWN0aW0uaXNCb3NzID8gJ2dvbGRlbl9wcmV5JyA6IFBSRVlfVFlQRVNbaSAlIFBSRVlfVFlQRVMubGVuZ3RoXTtcbiAgICAgIGNvbnN0IHN0ID0gUFJFWV9TVEFUU1twcmV5XTtcbiAgICAgIHRoaXMuZm9vZFBvb2wuc3Bhd24oXG4gICAgICAgIHNlZy54ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMTgsXG4gICAgICAgIHNlZy55ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMTgsXG4gICAgICAgIHZpY3RpbS5pc0Jvc3MgPyA2LjUgOiAyLjYsXG4gICAgICAgIHN0LnJhZGl1cyxcbiAgICAgICAgc3QuY29sb3IsXG4gICAgICAgIHByZXksXG4gICAgICAgIHZpY3RpbS5pc0Jvc3MsXG4gICAgICAgIHRydWVcbiAgICAgICk7XG4gICAgfVxuXG4gICAgLy8gQ3JlZGl0IGtpbGxlclxuICAgIGlmIChraWxsZXIgJiYga2lsbGVyLmFsaXZlICYmIGtpbGxlci5pZCAhPT0gdmljdGltLmlkKSB7XG4gICAgICBraWxsZXIua2lsbHMgKz0gMTtcbiAgICAgIGNvbnN0IGJhc2VCb251cyA9IHZpY3RpbS5pc0Jvc3MgPyA0MDAgOiA2MDtcbiAgICAgIGNvbnN0IGJvbnVzID0ga2lsbGVyLmhhc1Bvd2VyVXAoJ2RvdWJsZScpID8gYmFzZUJvbnVzICogMiA6IGJhc2VCb251cztcbiAgICAgIGtpbGxlci5zY29yZSArPSBib251cztcbiAgICAgIGlmIChraWxsZXIuaXNQbGF5ZXIpIHtcbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5S2lsbCgpO1xuICAgICAgICB0aGlzLnNhdmUuZGF0YS50b3RhbEtpbGxzICs9IDE7XG4gICAgICAgIHRoaXMuc2F2ZS51cGRhdGVNaXNzaW9uKCdraWxscycsIDEsIGZhbHNlKTtcbiAgICAgICAgaWYgKHZpY3RpbS5pc0Jvc3MpIHtcbiAgICAgICAgICB0aGlzLnNhdmUuZGF0YS5ib3NzS2lsbHMgKz0gMTtcbiAgICAgICAgICB0aGlzLnNhdmUuZGF0YS5jb2lucyArPSAxNTA7XG4gICAgICAgICAgdGhpcy5jYWxsYmFja3Mub25Ub2FzdChgQm9zcyBBbmFjb25kYSBTbGFpbiEgKyR7Ym9udXN9IHB0cyAmICsxNTAgQ29pbnMhYCwgUEFMRVRURS5hY2NlbnRBbWJlcik7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgdGhpcy5jYWxsYmFja3Mub25Ub2FzdChgRWxpbWluYXRlZCAke3ZpY3RpbS5uYW1lfSEgKCske2JvbnVzfSlgLCBQQUxFVFRFLm1vc3MpO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMudmlicmF0ZShbMjQsIDE4LCAzNF0pO1xuICAgICAgICB0aGlzLmFubm91bmNlTmV3QWNoaWV2ZW1lbnRzKCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgaWYgKHZpY3RpbS5pc1BsYXllcikge1xuICAgICAgdGhpcy5kZWF0aFNoYWtlID0gMS4wOyAvLyBTY3JlZW4gc2hha2UgT05MWSBvbiBkZWF0aCFcbiAgICAgIHRoaXMuc2F2ZWRSZXZpdmVNYXNzID0gdmljdGltLm1hc3M7XG4gICAgICB0aGlzLnNhdmVkUmV2aXZlU2NvcmUgPSB2aWN0aW0uc2NvcmU7XG4gICAgICB0aGlzLnNhdmVkUmV2aXZlS2lsbHMgPSB2aWN0aW0ua2lsbHM7XG5cbiAgICAgIGNvbnN0IHByZXZCZXN0ID0gdGhpcy5zYXZlLmRhdGEuYmVzdFNjb3JlO1xuICAgICAgY29uc3QgYmVhdEhpZ2hTY29yZU1pbGVzdG9uZSA9XG4gICAgICAgIHZpY3RpbS5zY29yZSA+IHByZXZCZXN0ICYmIChwcmV2QmVzdCA+IDAgfHwgdmljdGltLnNjb3JlID49IEhJR0hfU0NPUkVfTUlMRVNUT05FKTtcblxuICAgICAgaWYgKGJlYXRIaWdoU2NvcmVNaWxlc3RvbmUpIHtcbiAgICAgICAgdGhpcy5maW5pc2hSdW4oJ05ldyBIaWdoIFNjb3JlIE1pbGVzdG9uZSEnLCBmYWxzZSwgdHJ1ZSk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlEZWF0aCgpO1xuICAgICAgICB0aGlzLnZpYnJhdGUoWzQ1LCAzMCwgNjVdKTtcbiAgICAgICAgdGhpcy5maW5pc2hSdW4ocmVhc29uLCAhdGhpcy5yZXZpdmVkVGhpc1J1biAmJiB0aGlzLm1vZGUgIT09ICdyb3lhbGUnLCBmYWxzZSk7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBhbm5vdW5jZU5ld0FjaGlldmVtZW50cygpOiB2b2lkIHtcbiAgICBjb25zdCB1bmxvY2tlZCA9IHRoaXMuc2F2ZS5jaGVja0FjaGlldmVtZW50cygpO1xuICAgIGlmICh1bmxvY2tlZC5sZW5ndGggPiAwKSB7XG4gICAgICB0aGlzLmNhbGxiYWNrcy5vblRvYXN0KGBBY2hpZXZlbWVudCBVbmxvY2tlZDogJHt1bmxvY2tlZFswXX0hYCwgUEFMRVRURS5hY2NlbnRBbWJlcik7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHRyaWdnZXJWaWN0b3J5VGVzdChvcHRzPzogeyBzY29yZT86IG51bWJlcjsgaXNOZXdSZWNvcmQ/OiBib29sZWFuOyByZWFzb24/OiBzdHJpbmcgfSk6IHZvaWQge1xuICAgIGlmICghdGhpcy5wbGF5ZXIpIHtcbiAgICAgIHRoaXMuc3RhcnRSdW4odGhpcy5tb2RlKTtcbiAgICB9XG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyO1xuICAgIGlmIChwKSB7XG4gICAgICBjb25zdCB0YXJnZXRTY29yZSA9IG9wdHM/LnNjb3JlID8/IE1hdGgubWF4KHRoaXMuc2F2ZS5kYXRhLmJlc3RTY29yZSArIDEyMCwgNDgwKTtcbiAgICAgIHAuc2NvcmUgPSB0YXJnZXRTY29yZTtcbiAgICAgIHAua2lsbHMgPSBNYXRoLm1heChwLmtpbGxzLCA1KTtcbiAgICAgIHAubWFzcyA9IE1hdGgubWF4KHAubWFzcywgOTYpO1xuICAgICAgdGhpcy5ydW5NYXhMZW5ndGggPSBNYXRoLm1heCh0aGlzLnJ1bk1heExlbmd0aCwgcC5sZW5ndGhTdGF0KTtcbiAgICAgIHRoaXMucnVuVGltZSA9IE1hdGgubWF4KHRoaXMucnVuVGltZSwgMTI4KTtcbiAgICAgIGlmIChvcHRzPy5pc05ld1JlY29yZCA9PT0gZmFsc2UgJiYgdGhpcy5zYXZlLmRhdGEuYmVzdFNjb3JlIDwgdGFyZ2V0U2NvcmUpIHtcbiAgICAgICAgdGhpcy5zYXZlLmRhdGEuYmVzdFNjb3JlID0gdGFyZ2V0U2NvcmUgKyAyMDA7XG4gICAgICB9IGVsc2UgaWYgKG9wdHM/LmlzTmV3UmVjb3JkID09PSB0cnVlICYmIHRoaXMuc2F2ZS5kYXRhLmJlc3RTY29yZSA+PSB0YXJnZXRTY29yZSkge1xuICAgICAgICB0aGlzLnNhdmUuZGF0YS5iZXN0U2NvcmUgPSBNYXRoLm1heCgwLCB0YXJnZXRTY29yZSAtIDgwKTtcbiAgICAgIH1cbiAgICB9XG4gICAgdGhpcy5maW5pc2hSdW4ob3B0cz8ucmVhc29uID8/ICczLU1pbnV0ZSBIdW50IENoYW1waW9uISBSYW5rICMxJywgZmFsc2UsIHRydWUpO1xuICB9XG5cbiAgcHJpdmF0ZSBmaW5pc2hSdW4ocmVhc29uOiBzdHJpbmcsIGNhblJldml2ZTogYm9vbGVhbiwgdmljdG9yeSA9IGZhbHNlKTogdm9pZCB7XG4gICAgdGhpcy5zY3JlZW4gPSAnZ2FtZW92ZXInO1xuICAgIHRoaXMubW91c2VCb29zdCA9IGZhbHNlO1xuICAgIHRoaXMudG91Y2hCb29zdCA9IGZhbHNlO1xuICAgIHRoaXMuc291bmQuc2V0Qm9vc3RpbmcoZmFsc2UpO1xuXG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyO1xuICAgIGNvbnN0IHNjb3JlID0gcCA/IHAuc2NvcmUgOiAwO1xuICAgIGNvbnN0IGtpbGxzID0gcCA/IHAua2lsbHMgOiAwO1xuICAgIGNvbnN0IGZpbmFsTGVuZ3RoID0gcCA/IHAubGVuZ3RoU3RhdCA6IFdPUk1fU1RBUlRfTUFTUztcbiAgICBjb25zdCBtYXhMZW4gPSBNYXRoLm1heCh0aGlzLnJ1bk1heExlbmd0aCwgZmluYWxMZW5ndGgpO1xuICAgIGNvbnN0IHsgcmFuaywgdG90YWwgfSA9IHRoaXMuY29tcHV0ZUxlYWRlcmJvYXJkQW5kUmFuaygpO1xuXG4gICAgY29uc3QgcHJldmlvdXNCZXN0U2NvcmUgPSB0aGlzLnNhdmUuZGF0YS5iZXN0U2NvcmU7XG4gICAgY29uc3QgaGlnaFNjb3JlID0gTWF0aC5tYXgocHJldmlvdXNCZXN0U2NvcmUsIHNjb3JlKTtcbiAgICBjb25zdCBpc05ld1JlY29yZCA9IHNjb3JlID4gcHJldmlvdXNCZXN0U2NvcmUgJiYgc2NvcmUgPiAwO1xuXG4gICAgY29uc3QgY29pbnNFYXJuZWQgPSBNYXRoLm1heChcbiAgICAgIDgsXG4gICAgICBNYXRoLmZsb29yKHNjb3JlIC8gNDApICsga2lsbHMgKiAxNCArIChyYW5rID09PSAxIHx8IHZpY3RvcnkgPyA0NSA6IDApXG4gICAgKTtcbiAgICBjb25zdCB4cEVhcm5lZCA9IE1hdGgubWF4KFxuICAgICAgMTgsXG4gICAgICBNYXRoLmZsb29yKHNjb3JlIC8gMTYpICsga2lsbHMgKiAyOCArIE1hdGguZmxvb3IodGhpcy5ydW5UaW1lICogMC41KVxuICAgICk7XG5cbiAgICB0aGlzLnNhdmUuZGF0YS5jb2lucyArPSBjb2luc0Vhcm5lZDtcbiAgICB0aGlzLnNhdmUuZGF0YS50b3RhbFNjb3JlICs9IHNjb3JlO1xuICAgIHRoaXMuc2F2ZS5kYXRhLmJlc3RTY29yZSA9IGhpZ2hTY29yZTtcbiAgICB0aGlzLnNhdmUuZGF0YS5sb25nZXN0TGVuZ3RoID0gTWF0aC5tYXgodGhpcy5zYXZlLmRhdGEubG9uZ2VzdExlbmd0aCwgbWF4TGVuKTtcbiAgICBjb25zdCB7IGxldmVsZWRVcCwgbmV3TGV2ZWwgfSA9IHRoaXMuc2F2ZS5hZGRYcCh4cEVhcm5lZCk7XG4gICAgdm9pZCB0aGlzLnNhdmUucGVyc2lzdCgpO1xuXG4gICAgaWYgKHZpY3RvcnkpIHtcbiAgICAgIHRoaXMuc291bmQucGxheVZpY3RvcnkoKTtcbiAgICAgIHRoaXMudmlicmF0ZShbMjIsIDQ1LCAyMiwgNDUsIDQyXSk7XG4gICAgICBjb25zdCBjeCA9IHAgPyBwLnggOiB0aGlzLmNhbVg7XG4gICAgICBjb25zdCBjeSA9IHAgPyBwLnkgOiB0aGlzLmNhbVk7XG4gICAgICB0aGlzLnBhcnRpY2xlcy5idXJzdChjeCwgY3ksIFBBTEVUVEUubW9zcywgMTQsIDE1MCwgNS41LCAnbGVhZicpO1xuICAgICAgdGhpcy5wYXJ0aWNsZXMuYnVyc3QoY3gsIGN5LCBQQUxFVFRFLmFjY2VudEFtYmVyLCAxMiwgMTMwLCA1LCAnbGVhZicpO1xuICAgICAgdGhpcy5wYXJ0aWNsZXMuYnVyc3QoY3gsIGN5LCBQQUxFVFRFLnNhbmQsIDEwLCAxMTAsIDQsICdmbGFrZScpO1xuICAgIH1cblxuICAgIHRoaXMuY2FsbGJhY2tzLm9uU2NyZWVuQ2hhbmdlKCdnYW1lb3ZlcicpO1xuICAgIHRoaXMuY2FsbGJhY2tzLm9uR2FtZU92ZXIoe1xuICAgICAgc2NvcmUsXG4gICAgICBoaWdoU2NvcmUsXG4gICAgICBwcmV2aW91c0Jlc3RTY29yZSxcbiAgICAgIGlzTmV3UmVjb3JkLFxuICAgICAgbWF4TGVuZ3RoOiBtYXhMZW4sXG4gICAgICBmaW5hbExlbmd0aCxcbiAgICAgIGtpbGxzLFxuICAgICAgdGltZVN1cnZpdmVkOiBNYXRoLmZsb29yKHRoaXMucnVuVGltZSksXG4gICAgICByYW5rLFxuICAgICAgdG90YWxQbGF5ZXJzOiB0b3RhbCxcbiAgICAgIGNvaW5zRWFybmVkLFxuICAgICAgeHBFYXJuZWQsXG4gICAgICBsZXZlbGVkVXAsXG4gICAgICBuZXdMZXZlbCxcbiAgICAgIGNhblJldml2ZTogdmljdG9yeSA/IGZhbHNlIDogY2FuUmV2aXZlLFxuICAgICAgcmVhc29uLFxuICAgICAgbW9kZTogdGhpcy5tb2RlLFxuICAgICAgdmljdG9yeSxcbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlQ2FtZXJhKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5wbGF5ZXIgJiYgdGhpcy5wbGF5ZXIuYWxpdmUpIHtcbiAgICAgIGNvbnN0IGZvbGxvdyA9IDEgLSBNYXRoLmV4cCgtZHQgKiA5KTtcbiAgICAgIHRoaXMuY2FtWCArPSAodGhpcy5wbGF5ZXIueCAtIHRoaXMuY2FtWCkgKiBmb2xsb3c7XG4gICAgICB0aGlzLmNhbVkgKz0gKHRoaXMucGxheWVyLnkgLSB0aGlzLmNhbVkpICogZm9sbG93O1xuXG4gICAgICBjb25zdCB7IHdpZHRoLCBoZWlnaHQgfSA9IHRoaXMucmVuZGVyZXIuZ2V0U2l6ZSgpO1xuICAgICAgY29uc3QgYmFzZVNjYWxlID0gTWF0aC5taW4od2lkdGgsIGhlaWdodCkgPCA1MjAgPyAwLjc4IDogMS4wO1xuICAgICAgY29uc3QgdGFyZ2V0Wm9vbSA9IGJhc2VTY2FsZSAqIE1hdGgubWF4KDAuNSwgMS4wNCAtIE1hdGgucG93KHRoaXMucGxheWVyLm1hc3MsIDAuMzQpICogMC4wOCk7XG4gICAgICB0aGlzLnpvb20gKz0gKHRhcmdldFpvb20gLSB0aGlzLnpvb20pICogKDEgLSBNYXRoLmV4cCgtZHQgKiAzLjUpKTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5jYW1YID0gTWF0aC5jb3ModGhpcy5lbGFwc2VkVGltZSAqIDAuMTQpICogNDgwO1xuICAgICAgdGhpcy5jYW1ZID0gTWF0aC5zaW4odGhpcy5lbGFwc2VkVGltZSAqIDAuMTEpICogMzgwO1xuICAgICAgdGhpcy56b29tICs9ICgwLjgyIC0gdGhpcy56b29tKSAqIE1hdGgubWluKDEsIGR0ICogMik7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBjb21wdXRlTGVhZGVyYm9hcmRBbmRSYW5rKCk6IHtcbiAgICBlbnRyaWVzOiBMZWFkZXJib2FyZEVudHJ5W107XG4gICAgcmFuazogbnVtYmVyO1xuICAgIHRvdGFsOiBudW1iZXI7XG4gICAgbGVhZGVySWQ6IG51bWJlcjtcbiAgfSB7XG4gICAgY29uc3QgbGlzdDogTGVhZGVyYm9hcmRFbnRyeVtdID0gW107XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCB3ID0gdGhpcy53b3Jtc1tpXTtcbiAgICAgIGlmICghdy5hbGl2ZSAmJiAhdy5pc1BsYXllcikgY29udGludWU7XG4gICAgICBsaXN0LnB1c2goe1xuICAgICAgICBpZDogdy5pZCxcbiAgICAgICAgbmFtZTogdy5uYW1lLFxuICAgICAgICBzY29yZTogdy5zY29yZSxcbiAgICAgICAgbGVuZ3RoOiB3Lmxlbmd0aFN0YXQsXG4gICAgICAgIGlzUGxheWVyOiB3LmlzUGxheWVyLFxuICAgICAgICB0ZWFtOiB3LnRlYW0sXG4gICAgICAgIGlzQm9zczogdy5pc0Jvc3MsXG4gICAgICB9KTtcbiAgICB9XG4gICAgbGlzdC5zb3J0KChhLCBiKSA9PiBiLnNjb3JlIC0gYS5zY29yZSk7XG4gICAgY29uc3QgcElkeCA9IGxpc3QuZmluZEluZGV4KChlKSA9PiBlLmlzUGxheWVyKTtcbiAgICByZXR1cm4ge1xuICAgICAgZW50cmllczogbGlzdC5zbGljZSgwLCAxMCksXG4gICAgICByYW5rOiBwSWR4ID49IDAgPyBwSWR4ICsgMSA6IGxpc3QubGVuZ3RoICsgMSxcbiAgICAgIHRvdGFsOiBNYXRoLm1heCgxLCBsaXN0Lmxlbmd0aCksXG4gICAgICBsZWFkZXJJZDogbGlzdFswXT8uaWQgPz8gLTEsXG4gICAgfTtcbiAgfVxuXG4gIHByaXZhdGUgcHVzaEh1ZFVwZGF0ZSgpOiB2b2lkIHtcbiAgICBjb25zdCBwID0gdGhpcy5wbGF5ZXI7XG4gICAgY29uc3QgeyBlbnRyaWVzLCByYW5rLCB0b3RhbCwgbGVhZGVySWQgfSA9IHRoaXMuY29tcHV0ZUxlYWRlcmJvYXJkQW5kUmFuaygpO1xuICAgIHRoaXMuY2FjaGVkTGVhZGVySWQgPSBsZWFkZXJJZDtcbiAgICBjb25zdCBib3NzID0gdGhpcy53b3Jtcy5maW5kKCh3KSA9PiB3LmFsaXZlICYmIHcuaXNCb3NzKSA/PyBudWxsO1xuXG4gICAgbGV0IHRlYW1TY29yZXM6IHsgZW1lcmFsZDogbnVtYmVyOyBjcmltc29uOiBudW1iZXIgfSB8IG51bGwgPSBudWxsO1xuICAgIGlmICh0aGlzLm1vZGUgPT09ICd0ZWFtJykge1xuICAgICAgbGV0IGVtZXJhbGQgPSAwO1xuICAgICAgbGV0IGNyaW1zb24gPSAwO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLndvcm1zLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IHcgPSB0aGlzLndvcm1zW2ldO1xuICAgICAgICBpZiAoIXcuYWxpdmUpIGNvbnRpbnVlO1xuICAgICAgICBpZiAody50ZWFtID09PSAxKSBlbWVyYWxkICs9IHcuc2NvcmU7XG4gICAgICAgIGVsc2UgaWYgKHcudGVhbSA9PT0gMikgY3JpbXNvbiArPSB3LnNjb3JlO1xuICAgICAgfVxuICAgICAgdGVhbVNjb3JlcyA9IHsgZW1lcmFsZCwgY3JpbXNvbiB9O1xuICAgIH1cblxuICAgIHRoaXMuY2FsbGJhY2tzLm9uSHVkVXBkYXRlKHtcbiAgICAgIHNjb3JlOiBwID8gcC5zY29yZSA6IDAsXG4gICAgICBsZW5ndGg6IHAgPyBwLmxlbmd0aFN0YXQgOiAwLFxuICAgICAga2lsbHM6IHAgPyBwLmtpbGxzIDogMCxcbiAgICAgIGh1bmdlcjogcCA/IHAuaHVuZ2VyIDogMTAwLFxuICAgICAgdmVub21Db29sZG93bjogcCA/IHAudmVub21Db29sZG93biA6IDAsXG4gICAgICB2ZW5vbU1heENvb2xkb3duOiBWRU5PTV9DT09MRE9XTixcbiAgICAgIGlzSGlkZGVuOiBCb29sZWFuKHAgJiYgcC5pc0hpZGRlbiksXG4gICAgICB0aW1lUmVtYWluaW5nOiB0aGlzLm1vZGUgPT09ICd0aW1lZCcgPyBNYXRoLm1heCgwLCBUSU1FRF9NT0RFX1NFQ09ORFMgLSB0aGlzLnJ1blRpbWUpIDogbnVsbCxcbiAgICAgIHNhZmVab25lUGN0OiB0aGlzLm1vZGUgPT09ICdyb3lhbGUnID8gTWF0aC5yb3VuZCgodGhpcy5zYWZlWm9uZVJhZGl1cyAvIEFSRU5BX1JBRElVUykgKiAxMDApIDogbnVsbCxcbiAgICAgIHRlYW1TY29yZXMsXG4gICAgICBib3NzQWN0aXZlOiBCb29sZWFuKGJvc3MpLFxuICAgICAgYm9zc0hwUGN0OiBib3NzID8gTWF0aC5taW4oMTAwLCBNYXRoLnJvdW5kKChib3NzLm1hc3MgLyAyMTApICogMTAwKSkgOiAwLFxuICAgICAgZWFnbGVXYXJuaW5nOiB0aGlzLmVhZ2xlLmFjdGl2ZSAmJiB0aGlzLmVhZ2xlLnBoYXNlICE9PSAnZXhpdCcgJiYgdGhpcy5lYWdsZS50YXJnZXRXb3JtSWQgPT09IHA/LmlkLFxuICAgICAgbGVhZGVyYm9hcmQ6IGVudHJpZXMsXG4gICAgICBwb3dlclVwczogcCA/IHAucG93ZXJVcHMubWFwKCh1KSA9PiAoeyAuLi51IH0pKSA6IFtdLFxuICAgICAgcmFuayxcbiAgICAgIHRvdGFsLFxuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJGcmFtZShkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgcyA9IHRoaXMuc2F2ZS5kYXRhLnNldHRpbmdzO1xuICAgIHRoaXMucmVuZGVyZXIucmVuZGVyKFxuICAgICAge1xuICAgICAgICBjYW1YOiB0aGlzLmNhbVgsXG4gICAgICAgIGNhbVk6IHRoaXMuY2FtWSxcbiAgICAgICAgem9vbTogdGhpcy56b29tLFxuICAgICAgICB0aW1lOiB0aGlzLmVsYXBzZWRUaW1lLFxuICAgICAgICBtb2RlOiB0aGlzLm1vZGUsXG4gICAgICAgIGJpb21lSWQ6IHRoaXMuc2F2ZS5kYXRhLnNlbGVjdGVkQmlvbWUsXG4gICAgICAgIHF1YWxpdHk6IHRoaXMuZWZmZWN0aXZlUXVhbGl0eSxcbiAgICAgICAgZGF5TmlnaHRDeWNsZTogcy5kYXlOaWdodEN5Y2xlLFxuICAgICAgICB3ZWF0aGVyOiBzLndlYXRoZXIsXG4gICAgICAgIGNvbG9yYmxpbmQ6IHMuY29sb3JibGluZCxcbiAgICAgICAgc2FmZVpvbmVSYWRpdXM6IHRoaXMuc2FmZVpvbmVSYWRpdXMsXG4gICAgICAgIGRlYXRoU2hha2U6IHRoaXMuZGVhdGhTaGFrZSxcbiAgICAgICAgd29ybXM6IHRoaXMud29ybXMsXG4gICAgICAgIHBsYXllcjogdGhpcy5wbGF5ZXIsXG4gICAgICAgIGxlYWRlcklkOiB0aGlzLmNhY2hlZExlYWRlcklkLFxuICAgICAgICBmb29kUG9vbDogdGhpcy5mb29kUG9vbCxcbiAgICAgICAgcG93ZXJVcHM6IHRoaXMucG93ZXJVcHMsXG4gICAgICAgIHZlbm9tUHJvamVjdGlsZXM6IHRoaXMudmVub21Qcm9qZWN0aWxlcyxcbiAgICAgICAgaGlkaW5nU3BvdHM6IHRoaXMuaGlkaW5nU3BvdHMsXG4gICAgICAgIGRlY29yOiB0aGlzLmRlY29yLFxuICAgICAgICBlYWdsZTogdGhpcy5lYWdsZSxcbiAgICAgICAgcGFydGljbGVzOiB0aGlzLnBhcnRpY2xlcyxcbiAgICAgICAgZW1vamlzOiB0aGlzLmVtb2ppcyxcbiAgICAgICAgc2hvd01pbmlNYXA6IHRoaXMuc2NyZWVuID09PSAncGxheWluZycgfHwgdGhpcy5zY3JlZW4gPT09ICdwYXVzZWQnLFxuICAgICAgICBoYXNNb2RlUGlsbDogdGhpcy5tb2RlICE9PSAnY2xhc3NpYycsXG4gICAgICAgIHNhZmVJbnNldHM6IHRoaXMuc2FmZUluc2V0cyxcbiAgICAgICAgdG91Y2hBY3RpdmU6IHRoaXMuaXNUb3VjaENvbnRyb2xzVmlzaWJsZSgpLFxuICAgICAgICBoYW5kZWRuZXNzOiBzLmhhbmRlZG5lc3MsXG4gICAgICAgIGpveXN0aWNrOiB0aGlzLmpveXN0aWNrLFxuICAgICAgfSxcbiAgICAgIGR0XG4gICAgKTtcbiAgfVxufVxuIiwgImltcG9ydCB7XG4gIEFDSElFVkVNRU5UUyxcbiAgQklPTUVTLFxuICBjcmVhdGVEZWZhdWx0U2F2ZSxcbiAgREFJTFlfUkVXQVJEUyxcbiAgTUlTU0lPTlMsXG4gIFNFQVNPTl9QQVNTX1RJRVJTLFxuICBTS0lOUyxcbiAgU1BJTl9XSEVFTF9TTElDRVMsXG4gIHhwRm9yTGV2ZWwsXG59IGZyb20gJy4vY29uZmlnJztcbmltcG9ydCB0eXBlIHsgQmlvbWVJZCwgU2F2ZURhdGEgfSBmcm9tICcuL3R5cGVzJztcblxuY29uc3QgU0FWRV9LRVkgPSAnaGlzc3Nfc2F2ZV92MSc7XG5cbmZ1bmN0aW9uIHJlYWRMb2NhbFNhdmUoKTogUGFydGlhbDxTYXZlRGF0YT4gfCBudWxsIHtcbiAgdHJ5IHtcbiAgICBjb25zdCByYXcgPSB3aW5kb3cubG9jYWxTdG9yYWdlLmdldEl0ZW0oU0FWRV9LRVkpO1xuICAgIGlmICghcmF3KSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBwYXJzZWQgPSBKU09OLnBhcnNlKHJhdyk7XG4gICAgcmV0dXJuIHBhcnNlZCAmJiB0eXBlb2YgcGFyc2VkID09PSAnb2JqZWN0JyA/IChwYXJzZWQgYXMgUGFydGlhbDxTYXZlRGF0YT4pIDogbnVsbDtcbiAgfSBjYXRjaCB7XG4gICAgcmV0dXJuIG51bGw7XG4gIH1cbn1cblxuZnVuY3Rpb24gd3JpdGVMb2NhbFNhdmUoZGF0YTogU2F2ZURhdGEpOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICB3aW5kb3cubG9jYWxTdG9yYWdlLnNldEl0ZW0oU0FWRV9LRVksIEpTT04uc3RyaW5naWZ5KGRhdGEpKTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIHN0b3JhZ2UgcXVvdGEgb3IgcHJpdmF0ZS1tb2RlIHJlc3RyaWN0aW9uc1xuICB9XG59XG5cbmV4cG9ydCBjbGFzcyBTYXZlTWFuYWdlciB7XG4gIHB1YmxpYyBkYXRhOiBTYXZlRGF0YSA9IGNyZWF0ZURlZmF1bHRTYXZlKCk7XG4gIHByaXZhdGUgdW5zdWJzY3JpYmVBdXRvU2F2ZTogKCgpID0+IHZvaWQpIHwgbnVsbCA9IG51bGw7XG5cbiAgYXN5bmMgaW5pdCgpOiBQcm9taXNlPFNhdmVEYXRhPiB7XG4gICAgY29uc3QgZGVmID0gY3JlYXRlRGVmYXVsdFNhdmUoKTtcbiAgICBjb25zdCByYXcgPSByZWFkTG9jYWxTYXZlKCk7XG4gICAgaWYgKHJhdyAmJiB0eXBlb2YgcmF3ID09PSAnb2JqZWN0Jykge1xuICAgICAgY29uc3QgdmFsaWRTa2luSWRzID0gbmV3IFNldChTS0lOUy5tYXAoKHMpID0+IHMuaWQpKTtcbiAgICAgIGNvbnN0IHZhbGlkQmlvbWVzID0gbmV3IFNldChCSU9NRVMubWFwKChiKSA9PiBiLmlkKSk7XG5cbiAgICAgIGNvbnN0IHJhd1VubG9ja2VkID0gQXJyYXkuaXNBcnJheShyYXcudW5sb2NrZWRTa2lucylcbiAgICAgICAgPyByYXcudW5sb2NrZWRTa2lucy5maWx0ZXIoKGlkKSA9PiB2YWxpZFNraW5JZHMuaGFzKGlkIGFzIG5ldmVyKSlcbiAgICAgICAgOiBbXTtcbiAgICAgIGNvbnN0IHVubG9ja2VkU2tpbnMgPSBBcnJheS5mcm9tKG5ldyBTZXQoWy4uLmRlZi51bmxvY2tlZFNraW5zLCAuLi5yYXdVbmxvY2tlZF0pKTtcblxuICAgICAgY29uc3Qgc2VsZWN0ZWRTa2luSWQgPVxuICAgICAgICB0eXBlb2YgcmF3LnNlbGVjdGVkU2tpbklkID09PSAnc3RyaW5nJyAmJiB2YWxpZFNraW5JZHMuaGFzKHJhdy5zZWxlY3RlZFNraW5JZCBhcyBuZXZlcilcbiAgICAgICAgICA/IHJhdy5zZWxlY3RlZFNraW5JZFxuICAgICAgICAgIDogZGVmLnNlbGVjdGVkU2tpbklkO1xuXG4gICAgICBjb25zdCBzZWxlY3RlZEJpb21lOiBCaW9tZUlkID1cbiAgICAgICAgdHlwZW9mIHJhdy5zZWxlY3RlZEJpb21lID09PSAnc3RyaW5nJyAmJiB2YWxpZEJpb21lcy5oYXMocmF3LnNlbGVjdGVkQmlvbWUgYXMgQmlvbWVJZClcbiAgICAgICAgICA/IChyYXcuc2VsZWN0ZWRCaW9tZSBhcyBCaW9tZUlkKVxuICAgICAgICAgIDogZGVmLnNlbGVjdGVkQmlvbWU7XG5cbiAgICAgIGNvbnN0IHJhd1NldHRpbmdzID0gcmF3LnNldHRpbmdzICYmIHR5cGVvZiByYXcuc2V0dGluZ3MgPT09ICdvYmplY3QnID8gcmF3LnNldHRpbmdzIDogKHt9IGFzIFNhdmVEYXRhWydzZXR0aW5ncyddKTtcblxuICAgICAgdGhpcy5kYXRhID0ge1xuICAgICAgICAuLi5kZWYsXG4gICAgICAgIC4uLnJhdyxcbiAgICAgICAgc2NoZW1hVmVyc2lvbjogMixcbiAgICAgICAgbmlja25hbWU6IHR5cGVvZiByYXcubmlja25hbWUgPT09ICdzdHJpbmcnICYmIHJhdy5uaWNrbmFtZS50cmltKCkgPyByYXcubmlja25hbWUuc2xpY2UoMCwgMTYpIDogZGVmLm5pY2tuYW1lLFxuICAgICAgICBiZXN0U2NvcmU6IE51bWJlci5pc0Zpbml0ZShyYXcuYmVzdFNjb3JlKSA/IE1hdGgubWF4KDAsIHJhdy5iZXN0U2NvcmUhKSA6IGRlZi5iZXN0U2NvcmUsXG4gICAgICAgIGxvbmdlc3RMZW5ndGg6IE51bWJlci5pc0Zpbml0ZShyYXcubG9uZ2VzdExlbmd0aCkgPyBNYXRoLm1heCgyOCwgcmF3Lmxvbmdlc3RMZW5ndGghKSA6IGRlZi5sb25nZXN0TGVuZ3RoLFxuICAgICAgICB0b3RhbFNjb3JlOiBOdW1iZXIuaXNGaW5pdGUocmF3LnRvdGFsU2NvcmUpID8gTWF0aC5tYXgoMCwgcmF3LnRvdGFsU2NvcmUhKSA6IGRlZi50b3RhbFNjb3JlLFxuICAgICAgICB0b3RhbEtpbGxzOiBOdW1iZXIuaXNGaW5pdGUocmF3LnRvdGFsS2lsbHMpID8gTWF0aC5tYXgoMCwgcmF3LnRvdGFsS2lsbHMhKSA6IGRlZi50b3RhbEtpbGxzLFxuICAgICAgICB0b3RhbEZvb2Q6IE51bWJlci5pc0Zpbml0ZShyYXcudG90YWxGb29kKSA/IE1hdGgubWF4KDAsIHJhdy50b3RhbEZvb2QhKSA6IGRlZi50b3RhbEZvb2QsXG4gICAgICAgIGJvc3NLaWxsczogTnVtYmVyLmlzRmluaXRlKHJhdy5ib3NzS2lsbHMpID8gTWF0aC5tYXgoMCwgcmF3LmJvc3NLaWxscyEpIDogMCxcbiAgICAgICAgc2hlZENvdW50OiBOdW1iZXIuaXNGaW5pdGUocmF3LnNoZWRDb3VudCkgPyBNYXRoLm1heCgwLCByYXcuc2hlZENvdW50ISkgOiAwLFxuICAgICAgICB2ZW5vbUhpdHM6IE51bWJlci5pc0Zpbml0ZShyYXcudmVub21IaXRzKSA/IE1hdGgubWF4KDAsIHJhdy52ZW5vbUhpdHMhKSA6IDAsXG4gICAgICAgIGVhZ2xlRG9kZ2VzOiBOdW1iZXIuaXNGaW5pdGUocmF3LmVhZ2xlRG9kZ2VzKSA/IE1hdGgubWF4KDAsIHJhdy5lYWdsZURvZGdlcyEpIDogMCxcbiAgICAgICAgcm95YWxlV2luczogTnVtYmVyLmlzRmluaXRlKHJhdy5yb3lhbGVXaW5zKSA/IE1hdGgubWF4KDAsIHJhdy5yb3lhbGVXaW5zISkgOiAwLFxuICAgICAgICBjb2luczogTnVtYmVyLmlzRmluaXRlKHJhdy5jb2lucykgPyBNYXRoLm1heCgwLCByYXcuY29pbnMhKSA6IGRlZi5jb2lucyxcbiAgICAgICAgeHA6IE51bWJlci5pc0Zpbml0ZShyYXcueHApID8gTWF0aC5tYXgoMCwgcmF3LnhwISkgOiBkZWYueHAsXG4gICAgICAgIGxldmVsOiBOdW1iZXIuaXNGaW5pdGUocmF3LmxldmVsKSA/IE1hdGgubWF4KDEsIHJhdy5sZXZlbCEpIDogZGVmLmxldmVsLFxuICAgICAgICBzZWFzb25YcDogTnVtYmVyLmlzRmluaXRlKHJhdy5zZWFzb25YcCkgPyBNYXRoLm1heCgwLCByYXcuc2Vhc29uWHAhKSA6IDAsXG4gICAgICAgIGNsYWltZWRTZWFzb25UaWVyczogQXJyYXkuaXNBcnJheShyYXcuY2xhaW1lZFNlYXNvblRpZXJzKSA/IHJhdy5jbGFpbWVkU2Vhc29uVGllcnMgOiBbXSxcbiAgICAgICAgc2VsZWN0ZWRTa2luSWQsXG4gICAgICAgIHNlbGVjdGVkQmlvbWUsXG4gICAgICAgIHVubG9ja2VkU2tpbnMsXG4gICAgICAgIHNraW5Vc2FnZTogcmF3LnNraW5Vc2FnZSAmJiB0eXBlb2YgcmF3LnNraW5Vc2FnZSA9PT0gJ29iamVjdCcgPyB7IC4uLnJhdy5za2luVXNhZ2UgfSA6IHt9LFxuICAgICAgICBhY2hpZXZlbWVudHM6IEFycmF5LmlzQXJyYXkocmF3LmFjaGlldmVtZW50cykgPyByYXcuYWNoaWV2ZW1lbnRzIDogW10sXG4gICAgICAgIGRhaWx5U3RyZWFrOiBOdW1iZXIuaXNGaW5pdGUocmF3LmRhaWx5U3RyZWFrKSA/IE1hdGgubWF4KDAsIHJhdy5kYWlseVN0cmVhayEpIDogMCxcbiAgICAgICAgbGFzdERhaWx5Q2xhaW1EYXRlOiB0eXBlb2YgcmF3Lmxhc3REYWlseUNsYWltRGF0ZSA9PT0gJ3N0cmluZycgPyByYXcubGFzdERhaWx5Q2xhaW1EYXRlIDogJycsXG4gICAgICAgIGxhc3RTcGluRGF0ZTogdHlwZW9mIHJhdy5sYXN0U3BpbkRhdGUgPT09ICdzdHJpbmcnID8gcmF3Lmxhc3RTcGluRGF0ZSA6ICcnLFxuICAgICAgICBzcGluc1VzZWRUb2RheTogTnVtYmVyLmlzRmluaXRlKHJhdy5zcGluc1VzZWRUb2RheSkgPyBNYXRoLm1heCgwLCByYXcuc3BpbnNVc2VkVG9kYXkhKSA6IDAsXG4gICAgICAgIGVtb2ppczogQXJyYXkuaXNBcnJheShyYXcuZW1vamlzKSAmJiByYXcuZW1vamlzLmxlbmd0aCA9PT0gNCA/IHJhdy5lbW9qaXMgOiBbLi4uZGVmLmVtb2ppc10sXG4gICAgICAgIHNldHRpbmdzOiB7XG4gICAgICAgICAgLi4uZGVmLnNldHRpbmdzLFxuICAgICAgICAgIC4uLnJhd1NldHRpbmdzLFxuICAgICAgICAgIHF1YWxpdHk6XG4gICAgICAgICAgICByYXdTZXR0aW5ncy5xdWFsaXR5ID09PSAnYXV0bycgfHxcbiAgICAgICAgICAgIHJhd1NldHRpbmdzLnF1YWxpdHkgPT09ICdsb3cnIHx8XG4gICAgICAgICAgICByYXdTZXR0aW5ncy5xdWFsaXR5ID09PSAnbWVkaXVtJyB8fFxuICAgICAgICAgICAgcmF3U2V0dGluZ3MucXVhbGl0eSA9PT0gJ2hpZ2gnXG4gICAgICAgICAgICAgID8gcmF3U2V0dGluZ3MucXVhbGl0eVxuICAgICAgICAgICAgICA6IGRlZi5zZXR0aW5ncy5xdWFsaXR5LFxuICAgICAgICAgIGJhdHRlcnlTYXZlcjogQm9vbGVhbihyYXdTZXR0aW5ncy5iYXR0ZXJ5U2F2ZXIpLFxuICAgICAgICB9LFxuICAgICAgICBtaXNzaW9uczogTUlTU0lPTlMubWFwKChtKSA9PiB7XG4gICAgICAgICAgY29uc3QgZXhpc3RpbmcgPSBBcnJheS5pc0FycmF5KHJhdy5taXNzaW9ucylcbiAgICAgICAgICAgID8gcmF3Lm1pc3Npb25zLmZpbmQoKHgpID0+IHggJiYgeC5pZCA9PT0gbS5pZClcbiAgICAgICAgICAgIDogdW5kZWZpbmVkO1xuICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBpZDogbS5pZCxcbiAgICAgICAgICAgIHByb2dyZXNzOiBOdW1iZXIuaXNGaW5pdGUoZXhpc3Rpbmc/LnByb2dyZXNzKSA/IE1hdGgubWF4KDAsIGV4aXN0aW5nIS5wcm9ncmVzcykgOiAwLFxuICAgICAgICAgICAgY2xhaW1lZDogQm9vbGVhbihleGlzdGluZz8uY2xhaW1lZCksXG4gICAgICAgICAgfTtcbiAgICAgICAgfSksXG4gICAgICB9O1xuICAgIH1cblxuICAgIHRoaXMuY2hlY2tBdXRvVW5sb2NrcygpO1xuICAgIHdyaXRlTG9jYWxTYXZlKHRoaXMuZGF0YSk7XG5cbiAgICBjb25zdCBmbHVzaFNhdmUgPSAoKSA9PiB3cml0ZUxvY2FsU2F2ZSh0aGlzLmRhdGEpO1xuICAgIGNvbnN0IG9uVmlzaWJpbGl0eSA9ICgpID0+IHtcbiAgICAgIGlmIChkb2N1bWVudC5oaWRkZW4pIGZsdXNoU2F2ZSgpO1xuICAgIH07XG4gICAgY29uc3QgaW50ZXJ2YWxJZCA9IHdpbmRvdy5zZXRJbnRlcnZhbChmbHVzaFNhdmUsIDE1MDAwKTtcbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignYmVmb3JldW5sb2FkJywgZmx1c2hTYXZlKTtcbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigncGFnZWhpZGUnLCBmbHVzaFNhdmUpO1xuICAgIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoJ3Zpc2liaWxpdHljaGFuZ2UnLCBvblZpc2liaWxpdHkpO1xuXG4gICAgdGhpcy51bnN1YnNjcmliZUF1dG9TYXZlID0gKCkgPT4ge1xuICAgICAgd2luZG93LmNsZWFySW50ZXJ2YWwoaW50ZXJ2YWxJZCk7XG4gICAgICB3aW5kb3cucmVtb3ZlRXZlbnRMaXN0ZW5lcignYmVmb3JldW5sb2FkJywgZmx1c2hTYXZlKTtcbiAgICAgIHdpbmRvdy5yZW1vdmVFdmVudExpc3RlbmVyKCdwYWdlaGlkZScsIGZsdXNoU2F2ZSk7XG4gICAgICBkb2N1bWVudC5yZW1vdmVFdmVudExpc3RlbmVyKCd2aXNpYmlsaXR5Y2hhbmdlJywgb25WaXNpYmlsaXR5KTtcbiAgICB9O1xuICAgIHJldHVybiB0aGlzLmRhdGE7XG4gIH1cblxuICBhc3luYyBwZXJzaXN0KCk6IFByb21pc2U8dm9pZD4ge1xuICAgIHRoaXMuY2hlY2tBdXRvVW5sb2NrcygpO1xuICAgIHdyaXRlTG9jYWxTYXZlKHRoaXMuZGF0YSk7XG4gIH1cblxuICBkaXNwb3NlKCk6IHZvaWQge1xuICAgIHRoaXMudW5zdWJzY3JpYmVBdXRvU2F2ZT8uKCk7XG4gICAgdGhpcy51bnN1YnNjcmliZUF1dG9TYXZlID0gbnVsbDtcbiAgfVxuXG4gIHRvZGF5S2V5KCk6IHN0cmluZyB7XG4gICAgY29uc3QgZCA9IG5ldyBEYXRlKCk7XG4gICAgY29uc3QgeSA9IGQuZ2V0RnVsbFllYXIoKTtcbiAgICBjb25zdCBtID0gU3RyaW5nKGQuZ2V0TW9udGgoKSArIDEpLnBhZFN0YXJ0KDIsICcwJyk7XG4gICAgY29uc3QgZGF5ID0gU3RyaW5nKGQuZ2V0RGF0ZSgpKS5wYWRTdGFydCgyLCAnMCcpO1xuICAgIHJldHVybiBgJHt5fS0ke219LSR7ZGF5fWA7XG4gIH1cblxuICBjYW5DbGFpbURhaWx5KCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLmRhdGEubGFzdERhaWx5Q2xhaW1EYXRlICE9PSB0aGlzLnRvZGF5S2V5KCk7XG4gIH1cblxuICBjbGFpbURhaWx5KCk6IHsgY29pbnM6IG51bWJlcjsgZGF5SW5kZXg6IG51bWJlciB9IHwgbnVsbCB7XG4gICAgaWYgKCF0aGlzLmNhbkNsYWltRGFpbHkoKSkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgZGF5SW5kZXggPSB0aGlzLmRhdGEuZGFpbHlTdHJlYWsgJSBEQUlMWV9SRVdBUkRTLmxlbmd0aDtcbiAgICBjb25zdCBjb2lucyA9IERBSUxZX1JFV0FSRFNbZGF5SW5kZXhdO1xuICAgIHRoaXMuZGF0YS5jb2lucyArPSBjb2lucztcbiAgICB0aGlzLmRhdGEuZGFpbHlTdHJlYWsgPSAodGhpcy5kYXRhLmRhaWx5U3RyZWFrICsgMSkgJSBEQUlMWV9SRVdBUkRTLmxlbmd0aDtcbiAgICB0aGlzLmRhdGEubGFzdERhaWx5Q2xhaW1EYXRlID0gdGhpcy50b2RheUtleSgpO1xuICAgIHZvaWQgdGhpcy5wZXJzaXN0KCk7XG4gICAgcmV0dXJuIHsgY29pbnMsIGRheUluZGV4IH07XG4gIH1cblxuICBzcGluc1JlbWFpbmluZ1RvZGF5KCk6IG51bWJlciB7XG4gICAgaWYgKHRoaXMuZGF0YS5sYXN0U3BpbkRhdGUgIT09IHRoaXMudG9kYXlLZXkoKSkge1xuICAgICAgcmV0dXJuIDI7XG4gICAgfVxuICAgIHJldHVybiBNYXRoLm1heCgwLCAyIC0gdGhpcy5kYXRhLnNwaW5zVXNlZFRvZGF5KTtcbiAgfVxuXG4gIHNwaW5XaGVlbCgpOiB7IHNsaWNlSW5kZXg6IG51bWJlcjsgbGFiZWw6IHN0cmluZzsgdHlwZTogJ2NvaW5zJyB8ICd4cCc7IGFtb3VudDogbnVtYmVyIH0gfCBudWxsIHtcbiAgICBjb25zdCB0b2RheSA9IHRoaXMudG9kYXlLZXkoKTtcbiAgICBpZiAodGhpcy5kYXRhLmxhc3RTcGluRGF0ZSAhPT0gdG9kYXkpIHtcbiAgICAgIHRoaXMuZGF0YS5sYXN0U3BpbkRhdGUgPSB0b2RheTtcbiAgICAgIHRoaXMuZGF0YS5zcGluc1VzZWRUb2RheSA9IDA7XG4gICAgfVxuICAgIGlmICh0aGlzLmRhdGEuc3BpbnNVc2VkVG9kYXkgPj0gMikgcmV0dXJuIG51bGw7XG4gICAgdGhpcy5kYXRhLnNwaW5zVXNlZFRvZGF5ICs9IDE7XG5cbiAgICBjb25zdCBzbGljZUluZGV4ID0gTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogU1BJTl9XSEVFTF9TTElDRVMubGVuZ3RoKTtcbiAgICBjb25zdCBzbGljZSA9IFNQSU5fV0hFRUxfU0xJQ0VTW3NsaWNlSW5kZXhdO1xuICAgIGlmIChzbGljZS50eXBlID09PSAnY29pbnMnKSB7XG4gICAgICB0aGlzLmRhdGEuY29pbnMgKz0gc2xpY2UuYW1vdW50O1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmFkZFhwKHNsaWNlLmFtb3VudCk7XG4gICAgfVxuICAgIHZvaWQgdGhpcy5wZXJzaXN0KCk7XG4gICAgcmV0dXJuIHsgc2xpY2VJbmRleCwgLi4uc2xpY2UgfTtcbiAgfVxuXG4gIGFkZFhwKGFtb3VudDogbnVtYmVyKTogeyBsZXZlbGVkVXA6IGJvb2xlYW47IG5ld0xldmVsOiBudW1iZXIgfSB7XG4gICAgbGV0IGxldmVsZWRVcCA9IGZhbHNlO1xuICAgIGNvbnN0IGdhaW4gPSBNYXRoLm1heCgwLCBNYXRoLmZsb29yKGFtb3VudCkpO1xuICAgIHRoaXMuZGF0YS54cCArPSBnYWluO1xuICAgIHRoaXMuZGF0YS5zZWFzb25YcCArPSBnYWluO1xuICAgIHdoaWxlICh0aGlzLmRhdGEueHAgPj0geHBGb3JMZXZlbCh0aGlzLmRhdGEubGV2ZWwpKSB7XG4gICAgICB0aGlzLmRhdGEueHAgLT0geHBGb3JMZXZlbCh0aGlzLmRhdGEubGV2ZWwpO1xuICAgICAgdGhpcy5kYXRhLmxldmVsICs9IDE7XG4gICAgICB0aGlzLmRhdGEuY29pbnMgKz0gNTA7XG4gICAgICBsZXZlbGVkVXAgPSB0cnVlO1xuICAgIH1cbiAgICB0aGlzLmNoZWNrQXV0b1VubG9ja3MoKTtcbiAgICByZXR1cm4geyBsZXZlbGVkVXAsIG5ld0xldmVsOiB0aGlzLmRhdGEubGV2ZWwgfTtcbiAgfVxuXG4gIGNsYWltU2Vhc29uVGllcih0aWVyTnVtOiBudW1iZXIpOiB7IGxhYmVsOiBzdHJpbmcgfSB8IG51bGwge1xuICAgIGNvbnN0IGRlZiA9IFNFQVNPTl9QQVNTX1RJRVJTLmZpbmQoKHQpID0+IHQudGllciA9PT0gdGllck51bSk7XG4gICAgaWYgKCFkZWYpIHJldHVybiBudWxsO1xuICAgIGlmICh0aGlzLmRhdGEuY2xhaW1lZFNlYXNvblRpZXJzLmluY2x1ZGVzKHRpZXJOdW0pKSByZXR1cm4gbnVsbDtcbiAgICBpZiAodGhpcy5kYXRhLnNlYXNvblhwIDwgZGVmLnhwUmVxdWlyZWQpIHJldHVybiBudWxsO1xuXG4gICAgdGhpcy5kYXRhLmNsYWltZWRTZWFzb25UaWVycy5wdXNoKHRpZXJOdW0pO1xuICAgIGlmIChkZWYucmV3YXJkVHlwZSA9PT0gJ2NvaW5zJykge1xuICAgICAgdGhpcy5kYXRhLmNvaW5zICs9IE51bWJlcihkZWYucmV3YXJkVmFsdWUpO1xuICAgIH0gZWxzZSBpZiAoZGVmLnJld2FyZFR5cGUgPT09ICdza2luJykge1xuICAgICAgY29uc3Qgc2lkID0gU3RyaW5nKGRlZi5yZXdhcmRWYWx1ZSk7XG4gICAgICBpZiAoIXRoaXMuZGF0YS51bmxvY2tlZFNraW5zLmluY2x1ZGVzKHNpZCkpIHtcbiAgICAgICAgdGhpcy5kYXRhLnVubG9ja2VkU2tpbnMucHVzaChzaWQpO1xuICAgICAgfVxuICAgIH1cbiAgICB2b2lkIHRoaXMucGVyc2lzdCgpO1xuICAgIHJldHVybiB7IGxhYmVsOiBkZWYubGFiZWwgfTtcbiAgfVxuXG4gIGdldENvbXBsZXRlZE1pc3Npb25Db3VudCgpOiBudW1iZXIge1xuICAgIHJldHVybiB0aGlzLmRhdGEubWlzc2lvbnMuZmlsdGVyKChtKSA9PiBtLmNsYWltZWQpLmxlbmd0aDtcbiAgfVxuXG4gIGNoZWNrQXV0b1VubG9ja3MoKTogdm9pZCB7XG4gICAgY29uc3QgY29tcGxldGVkTWlzc2lvbnMgPSB0aGlzLmdldENvbXBsZXRlZE1pc3Npb25Db3VudCgpO1xuICAgIGZvciAoY29uc3Qgc2tpbiBvZiBTS0lOUykge1xuICAgICAgaWYgKHRoaXMuZGF0YS51bmxvY2tlZFNraW5zLmluY2x1ZGVzKHNraW4uaWQpKSBjb250aW51ZTtcbiAgICAgIGlmIChza2luLnVubG9ja1R5cGUgPT09ICdmcmVlJykge1xuICAgICAgICB0aGlzLmRhdGEudW5sb2NrZWRTa2lucy5wdXNoKHNraW4uaWQpO1xuICAgICAgfSBlbHNlIGlmIChza2luLnVubG9ja1R5cGUgPT09ICdsZXZlbCcgJiYgdGhpcy5kYXRhLmxldmVsID49IHNraW4udW5sb2NrVmFsdWUpIHtcbiAgICAgICAgdGhpcy5kYXRhLnVubG9ja2VkU2tpbnMucHVzaChza2luLmlkKTtcbiAgICAgIH0gZWxzZSBpZiAoc2tpbi51bmxvY2tUeXBlID09PSAnbWlzc2lvbicgJiYgY29tcGxldGVkTWlzc2lvbnMgPj0gc2tpbi51bmxvY2tWYWx1ZSkge1xuICAgICAgICB0aGlzLmRhdGEudW5sb2NrZWRTa2lucy5wdXNoKHNraW4uaWQpO1xuICAgICAgfVxuICAgIH1cbiAgICB0aGlzLmNoZWNrQWNoaWV2ZW1lbnRzKCk7XG4gIH1cblxuICBjaGVja0FjaGlldmVtZW50cygpOiBzdHJpbmdbXSB7XG4gICAgY29uc3QgbmV3bHlVbmxvY2tlZDogc3RyaW5nW10gPSBbXTtcbiAgICBjb25zdCB1bmxvY2sgPSAoaWQ6IHN0cmluZywgY29uZDogYm9vbGVhbikgPT4ge1xuICAgICAgaWYgKCFjb25kIHx8IHRoaXMuZGF0YS5hY2hpZXZlbWVudHMuaW5jbHVkZXMoaWQpKSByZXR1cm47XG4gICAgICBjb25zdCBkZWYgPSBBQ0hJRVZFTUVOVFMuZmluZCgoYSkgPT4gYS5pZCA9PT0gaWQpO1xuICAgICAgaWYgKCFkZWYpIHJldHVybjtcbiAgICAgIHRoaXMuZGF0YS5hY2hpZXZlbWVudHMucHVzaChpZCk7XG4gICAgICB0aGlzLmRhdGEuY29pbnMgKz0gZGVmLnJld2FyZENvaW5zO1xuICAgICAgbmV3bHlVbmxvY2tlZC5wdXNoKGRlZi50aXRsZSk7XG4gICAgfTtcblxuICAgIHVubG9jaygnZmlyc3Rfa2lsbCcsIHRoaXMuZGF0YS50b3RhbEtpbGxzID49IDEpO1xuICAgIHVubG9jaygnYXBleF8xMCcsIHRoaXMuZGF0YS50b3RhbEtpbGxzID49IDEwKTtcbiAgICB1bmxvY2soJ2dpYW50XzE1MCcsIHRoaXMuZGF0YS5sb25nZXN0TGVuZ3RoID49IDE1MCk7XG4gICAgdW5sb2NrKCdzaGVkX21hc3RlcicsIHRoaXMuZGF0YS5zaGVkQ291bnQgPj0gMyk7XG4gICAgdW5sb2NrKCd2ZW5vbV9zbmlwZXInLCB0aGlzLmRhdGEudmVub21IaXRzID49IDUpO1xuICAgIHVubG9jaygnYm9zc19zbGF5ZXInLCB0aGlzLmRhdGEuYm9zc0tpbGxzID49IDEpO1xuICAgIHVubG9jaygnZWFnbGVfZG9kZ2VyJywgdGhpcy5kYXRhLmVhZ2xlRG9kZ2VzID49IDEpO1xuICAgIHVubG9jaygnY29sbGVjdG9yXzYnLCB0aGlzLmRhdGEudW5sb2NrZWRTa2lucy5sZW5ndGggPj0gNik7XG5cbiAgICByZXR1cm4gbmV3bHlVbmxvY2tlZDtcbiAgfVxuXG4gIHJlY29yZFNraW5Vc2FnZShza2luSWQ6IHN0cmluZyk6IHZvaWQge1xuICAgIHRoaXMuZGF0YS5za2luVXNhZ2Vbc2tpbklkXSA9ICh0aGlzLmRhdGEuc2tpblVzYWdlW3NraW5JZF0gPz8gMCkgKyAxO1xuICB9XG5cbiAgZ2V0RmF2b3JpdGVTa2luSWQoKTogc3RyaW5nIHtcbiAgICBsZXQgYmVzdElkID0gdGhpcy5kYXRhLnNlbGVjdGVkU2tpbklkO1xuICAgIGxldCBiZXN0Q291bnQgPSAtMTtcbiAgICBmb3IgKGNvbnN0IFtpZCwgY291bnRdIG9mIE9iamVjdC5lbnRyaWVzKHRoaXMuZGF0YS5za2luVXNhZ2UpKSB7XG4gICAgICBpZiAoY291bnQgPiBiZXN0Q291bnQpIHtcbiAgICAgICAgYmVzdENvdW50ID0gY291bnQ7XG4gICAgICAgIGJlc3RJZCA9IGlkO1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gYmVzdElkO1xuICB9XG5cbiAgYnV5U2tpbihza2luSWQ6IHN0cmluZyk6IGJvb2xlYW4ge1xuICAgIGNvbnN0IHNraW4gPSBTS0lOUy5maW5kKChzKSA9PiBzLmlkID09PSBza2luSWQpO1xuICAgIGlmICghc2tpbiB8fCB0aGlzLmRhdGEudW5sb2NrZWRTa2lucy5pbmNsdWRlcyhza2luSWQpKSByZXR1cm4gZmFsc2U7XG4gICAgaWYgKHNraW4udW5sb2NrVHlwZSAhPT0gJ2NvaW5zJyB8fCB0aGlzLmRhdGEuY29pbnMgPCBza2luLnVubG9ja1ZhbHVlKSByZXR1cm4gZmFsc2U7XG4gICAgdGhpcy5kYXRhLmNvaW5zIC09IHNraW4udW5sb2NrVmFsdWU7XG4gICAgdGhpcy5kYXRhLnVubG9ja2VkU2tpbnMucHVzaChza2luSWQpO1xuICAgIHRoaXMuZGF0YS5zZWxlY3RlZFNraW5JZCA9IHNraW5JZDtcbiAgICB2b2lkIHRoaXMucGVyc2lzdCgpO1xuICAgIHJldHVybiB0cnVlO1xuICB9XG5cbiAgdXBkYXRlTWlzc2lvbihcbiAgICB0eXBlOiAnZWF0JyB8ICdraWxscycgfCAnbGVuZ3RoJyB8ICdwb3dlcnVwcycgfCAnc3Vydml2ZScgfCAndmVub20nIHwgJ3NoZWQnLFxuICAgIGRlbHRhT3JNYXg6IG51bWJlcixcbiAgICBpc01heCA9IGZhbHNlXG4gICk6IHZvaWQge1xuICAgIGZvciAoY29uc3QgZGVmIG9mIE1JU1NJT05TKSB7XG4gICAgICBpZiAoZGVmLnR5cGUgIT09IHR5cGUpIGNvbnRpbnVlO1xuICAgICAgY29uc3QgcHJvZyA9IHRoaXMuZGF0YS5taXNzaW9ucy5maW5kKChtKSA9PiBtLmlkID09PSBkZWYuaWQpO1xuICAgICAgaWYgKCFwcm9nIHx8IHByb2cuY2xhaW1lZCkgY29udGludWU7XG4gICAgICBpZiAoaXNNYXgpIHtcbiAgICAgICAgcHJvZy5wcm9ncmVzcyA9IE1hdGgubWF4KHByb2cucHJvZ3Jlc3MsIE1hdGguZmxvb3IoZGVsdGFPck1heCkpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgcHJvZy5wcm9ncmVzcyA9IE1hdGgubWluKGRlZi50YXJnZXQsIHByb2cucHJvZ3Jlc3MgKyBkZWx0YU9yTWF4KTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBjbGFpbU1pc3Npb24obWlzc2lvbklkOiBzdHJpbmcpOiB7IGNvaW5zOiBudW1iZXI7IHhwOiBudW1iZXIgfSB8IG51bGwge1xuICAgIGNvbnN0IGRlZiA9IE1JU1NJT05TLmZpbmQoKG0pID0+IG0uaWQgPT09IG1pc3Npb25JZCk7XG4gICAgY29uc3QgcHJvZyA9IHRoaXMuZGF0YS5taXNzaW9ucy5maW5kKChtKSA9PiBtLmlkID09PSBtaXNzaW9uSWQpO1xuICAgIGlmICghZGVmIHx8ICFwcm9nIHx8IHByb2cuY2xhaW1lZCB8fCBwcm9nLnByb2dyZXNzIDwgZGVmLnRhcmdldCkgcmV0dXJuIG51bGw7XG4gICAgcHJvZy5jbGFpbWVkID0gdHJ1ZTtcbiAgICB0aGlzLmRhdGEuY29pbnMgKz0gZGVmLnJld2FyZENvaW5zO1xuICAgIHRoaXMuYWRkWHAoZGVmLnJld2FyZFhwKTtcbiAgICB2b2lkIHRoaXMucGVyc2lzdCgpO1xuICAgIHJldHVybiB7IGNvaW5zOiBkZWYucmV3YXJkQ29pbnMsIHhwOiBkZWYucmV3YXJkWHAgfTtcbiAgfVxuXG4gIGhhc1VuY2xhaW1lZFJld2FyZHMoKTogYm9vbGVhbiB7XG4gICAgaWYgKHRoaXMuY2FuQ2xhaW1EYWlseSgpKSByZXR1cm4gdHJ1ZTtcbiAgICBpZiAodGhpcy5zcGluc1JlbWFpbmluZ1RvZGF5KCkgPiAwKSByZXR1cm4gdHJ1ZTtcbiAgICBpZiAoXG4gICAgICBTRUFTT05fUEFTU19USUVSUy5zb21lKFxuICAgICAgICAodCkgPT4gdGhpcy5kYXRhLnNlYXNvblhwID49IHQueHBSZXF1aXJlZCAmJiAhdGhpcy5kYXRhLmNsYWltZWRTZWFzb25UaWVycy5pbmNsdWRlcyh0LnRpZXIpXG4gICAgICApXG4gICAgKSB7XG4gICAgICByZXR1cm4gdHJ1ZTtcbiAgICB9XG4gICAgcmV0dXJuIE1JU1NJT05TLnNvbWUoKGRlZikgPT4ge1xuICAgICAgY29uc3QgcCA9IHRoaXMuZGF0YS5taXNzaW9ucy5maW5kKChtKSA9PiBtLmlkID09PSBkZWYuaWQpO1xuICAgICAgcmV0dXJuIHAgJiYgIXAuY2xhaW1lZCAmJiBwLnByb2dyZXNzID49IGRlZi50YXJnZXQ7XG4gICAgfSk7XG4gIH1cbn1cbiIsICIvLyBDb25zaXN0ZW50IGhhbmQtZHJhd24gc3R5bGUgU1ZHIGljb25zIGluIE5hdHVyYWwgV2lsZGxpZmUgcGFsZXR0ZSAobm8gZW1vamlzISlcbmV4cG9ydCB0eXBlIEljb25OYW1lID1cbiAgfCAncGxheSdcbiAgfCAncGF1c2UnXG4gIHwgJ3NvdW5kT24nXG4gIHwgJ3NvdW5kT2ZmJ1xuICB8ICdzbmFrZSdcbiAgfCAnY29pbidcbiAgfCAndHJvcGh5J1xuICB8ICd0cm9waHlMYXVyZWwnXG4gIHwgJ2Nyb3duJ1xuICB8ICdzaGllbGQnXG4gIHwgJ21hZ25ldCdcbiAgfCAnc3BlZWQnXG4gIHwgJ2RvdWJsZSdcbiAgfCAnZ2hvc3QnXG4gIHwgJ2NhbW8nXG4gIHwgJ3Zlbm9tJ1xuICB8ICdib29zdCdcbiAgfCAnc2t1bGwnXG4gIHwgJ2dpZnQnXG4gIHwgJ3doZWVsJ1xuICB8ICdwcm9maWxlJ1xuICB8ICdzZXR0aW5ncydcbiAgfCAnbG9jaydcbiAgfCAnY2hlY2snXG4gIHwgJ2Nsb3NlJ1xuICB8ICdyZXN0YXJ0J1xuICB8ICdob21lJ1xuICB8ICdsZWFmJ1xuICB8ICdlYWdsZSdcbiAgfCAnaHVuZ2VyJ1xuICB8ICdjbG9jaydcbiAgfCAndGFyZ2V0J1xuICB8ICdzdGFyJ1xuICB8ICdoZWFydCdcbiAgfCAnZmxhZydcbiAgfCAnZnVsbHNjcmVlbidcbiAgfCAnZnVsbHNjcmVlbkV4aXQnXG4gIHwgJ3ZpYnJhdGUnXG4gIHwgJ3ZpYnJhdGVPZmYnXG4gIHwgJ2JhdHRlcnknXG4gIHwgJ2NoZXZyb25Eb3duJ1xuICB8ICdjaGV2cm9uVXAnO1xuXG5jb25zdCBQQVRIUzogUmVjb3JkPEljb25OYW1lLCBzdHJpbmc+ID0ge1xuICBwbGF5OiAnPHBvbHlnb24gcG9pbnRzPVwiNiw0IDIwLDEyIDYsMjBcIiBmaWxsPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMS44XCIgc3Ryb2tlLWxpbmVqb2luPVwicm91bmRcIi8+JyxcbiAgcGF1c2U6ICc8cmVjdCB4PVwiNVwiIHk9XCI0XCIgd2lkdGg9XCI1XCIgaGVpZ2h0PVwiMTZcIiByeD1cIjEuNVwiIGZpbGw9XCJjdXJyZW50Q29sb3JcIi8+PHJlY3QgeD1cIjE0XCIgeT1cIjRcIiB3aWR0aD1cIjVcIiBoZWlnaHQ9XCIxNlwiIHJ4PVwiMS41XCIgZmlsbD1cImN1cnJlbnRDb2xvclwiLz4nLFxuICBzb3VuZE9uOiAnPHBhdGggZD1cIk00IDloNGw1LTR2MTRsLTUtNEg0elwiIGZpbGw9XCJjdXJyZW50Q29sb3JcIi8+PHBhdGggZD1cIk0xNi41IDguNWE1IDUgMCAwIDEgMCA3TTE5IDZhOC41IDguNSAwIDAgMSAwIDEyXCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz4nLFxuICBzb3VuZE9mZjogJzxwYXRoIGQ9XCJNNCA5aDRsNS00djE0bC01LTRINHpcIiBmaWxsPVwiY3VycmVudENvbG9yXCIvPjxwYXRoIGQ9XCJNMTYgOWw1IDZNMjEgOWwtNSA2XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz4nLFxuICBzbmFrZTogJzxwYXRoIGQ9XCJNNCAxN2MwLTMgMy00IDYtNHM1LTEuNSA1LTQuNVMxMi41IDQgOS41IDRDNyA0IDYgNS41IDYgN1wiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMi40XCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz48cGF0aCBkPVwiTTQgMTdjMCAyIDIgMyA1IDNoOVwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMi40XCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz48Y2lyY2xlIGN4PVwiOC41XCIgY3k9XCI2LjJcIiByPVwiMS4xXCIgZmlsbD1cImN1cnJlbnRDb2xvclwiLz4nLFxuICBjb2luOiAnPGNpcmNsZSBjeD1cIjEyXCIgY3k9XCIxMlwiIHI9XCI4LjVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjIuMlwiLz48Y2lyY2xlIGN4PVwiMTJcIiBjeT1cIjEyXCIgcj1cIjQuOFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMS42XCIvPicsXG4gIHRyb3BoeTogJzxwYXRoIGQ9XCJNNyA0aDEwdjVhNSA1IDAgMCAxLTEwIDBWNHpcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz48cGF0aCBkPVwiTTcgNkg0djJhMyAzIDAgMCAwIDMgM00xNyA2aDN2MmEzIDMgMCAwIDEtMyAzTTEyIDE0djVNOCAxOWg4XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz4nLFxuICB0cm9waHlMYXVyZWw6ICc8cGF0aCBkPVwiTTguNSA1aDd2NC41YTMuNSAzLjUgMCAwIDEtNyAwVjV6XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVqb2luPVwicm91bmRcIi8+PHBhdGggZD1cIk04LjUgNi44SDYuM3YxLjVhMi4xIDIuMSAwIDAgMCAyLjIgMk0xNS41IDYuOGgyLjJ2MS41YTIuMSAyLjEgMCAwIDEtMi4yIDJNMTIgMTN2NC4yTTkuMiAxNy42aDUuNlwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMS45XCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz48cGF0aCBkPVwiTTYuOCAxOS41Yy0yLjYtMi00LjItNS4xLTQuMi04LjcgMC0yIC42LTMuOSAxLjctNS41XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIxLjdcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPjxwYXRoIGQ9XCJNMTcuMiAxOS41YzIuNi0yIDQuMi01LjEgNC4yLTguNyAwLTItLjYtMy45LTEuNy01LjVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjEuN1wiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIi8+PHBhdGggZD1cIk0zLjEgMTMuOGwtMS41LS44TTIuOCAxMC42bC0xLjYtLjRNMy42IDcuOGwtMS4zLS45TTQuNyAxNi41bC0xLjQuM00yMC45IDEzLjhsMS41LS44TTIxLjIgMTAuNmwxLjYtLjRNMjAuNCA3LjhsMS4zLS45TTE5LjMgMTYuNWwxLjQuM1wiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMS43XCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz4nLFxuICBjcm93bjogJzxwYXRoIGQ9XCJNMyAxN2wyLTkgNC41IDRMMTIgNmwyLjUgNkwxOSA4bDIgOUgzelwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPicsXG4gIHNoaWVsZDogJzxwYXRoIGQ9XCJNMTIgM2w3IDN2NWMwIDQuOC0zIDguMi03IDEwLTQtMS44LTctNS4yLTctMTBWNmw3LTN6XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVqb2luPVwicm91bmRcIi8+JyxcbiAgbWFnbmV0OiAnPHBhdGggZD1cIk02IDR2N2E2IDYgMCAwIDAgMTIgMFY0XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyLjRcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPjxwYXRoIGQ9XCJNNCA3aDRNMTYgN2g0XCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiLz4nLFxuICBzcGVlZDogJzxwYXRoIGQ9XCJNMTMgM0w1IDE0aDZsLTEgNyA5LTExaC02bDAtN3pcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz4nLFxuICBkb3VibGU6ICc8cGF0aCBkPVwiTTQgMTZsNC04IDQgOE01LjUgMTMuNWg1TTE0IDlsNiA2TTIwIDlsLTYgNlwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMi4xXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPicsXG4gIGdob3N0OiAnPHBhdGggZD1cIk02IDIwVjExYTYgNiAwIDAgMSAxMiAwdjlsLTIuNS0yLTIgMi0xLjUtMi0xLjUgMi0yLTJMNiAyMHpcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz48Y2lyY2xlIGN4PVwiMTBcIiBjeT1cIjExXCIgcj1cIjEuMlwiIGZpbGw9XCJjdXJyZW50Q29sb3JcIi8+PGNpcmNsZSBjeD1cIjE0XCIgY3k9XCIxMVwiIHI9XCIxLjJcIiBmaWxsPVwiY3VycmVudENvbG9yXCIvPicsXG4gIGNhbW86ICc8cGF0aCBkPVwiTTUgMTlDNiAxMSAxMSA2IDE5IDVjLTEgOC02IDEzLTE0IDE0elwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPjxwYXRoIGQ9XCJNNSAxOWw5LTlcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIxLjhcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPicsXG4gIHZlbm9tOiAnPHBhdGggZD1cIk0xMiAzYy0zIDUtNiA4LjItNiAxMS41YTYgNiAwIDAgMCAxMiAwQzE4IDExLjIgMTUgOCAxMiAzelwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPjxwYXRoIGQ9XCJNOS41IDE0LjVhMi41IDIuNSAwIDAgMCAyLjUgMi41XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIxLjhcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPicsXG4gIGJvb3N0OiAnPHBhdGggZD1cIk01IDE1bDctOSA3IDlNNyAxOWw1LTYgNSA2XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyLjJcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIgc3Ryb2tlLWxpbmVqb2luPVwicm91bmRcIi8+JyxcbiAgc2t1bGw6ICc8cGF0aCBkPVwiTTEyIDRhNyA3IDAgMCAwLTcgN2MwIDIuNyAxLjUgNC44IDMgNS44VjE5aDh2LTIuMmMxLjUtMSAzLTMuMSAzLTUuOGE3IDcgMCAwIDAtNy03elwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPjxjaXJjbGUgY3g9XCI5LjVcIiBjeT1cIjExLjVcIiByPVwiMS4zXCIgZmlsbD1cImN1cnJlbnRDb2xvclwiLz48Y2lyY2xlIGN4PVwiMTQuNVwiIGN5PVwiMTEuNVwiIHI9XCIxLjNcIiBmaWxsPVwiY3VycmVudENvbG9yXCIvPicsXG4gIGdpZnQ6ICc8cmVjdCB4PVwiNFwiIHk9XCIxMFwiIHdpZHRoPVwiMTZcIiBoZWlnaHQ9XCIxMFwiIHJ4PVwiMS41XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIvPjxwYXRoIGQ9XCJNMyA3aDE4djNIM3pNMTIgN3YxM00xMiA3YzAtMi0xLjUtMy41LTMtMy41UzYuNSA1IDggN00xMiA3YzAtMiAxLjUtMy41IDMtMy41UzE3LjUgNSAxNiA3XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIxLjlcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz4nLFxuICB3aGVlbDogJzxjaXJjbGUgY3g9XCIxMlwiIGN5PVwiMTJcIiByPVwiOC41XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIvPjxwYXRoIGQ9XCJNMTIgMy41djE3TTMuNSAxMmgxN002IDZsMTIgMTJNMTggNkw2IDE4XCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMS41XCIvPjxjaXJjbGUgY3g9XCIxMlwiIGN5PVwiMTJcIiByPVwiMi4yXCIgZmlsbD1cImN1cnJlbnRDb2xvclwiLz4nLFxuICBwcm9maWxlOiAnPGNpcmNsZSBjeD1cIjEyXCIgY3k9XCI4XCIgcj1cIjMuOFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiLz48cGF0aCBkPVwiTTUgMjBhNyA3IDAgMCAxIDE0IDBcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPicsXG4gIHNldHRpbmdzOiAnPGNpcmNsZSBjeD1cIjEyXCIgY3k9XCIxMlwiIHI9XCIzLjJcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIi8+PHBhdGggZD1cIk0xMiAzdjIuNU0xMiAxOC41VjIxTTMgMTJoMi41TTE4LjUgMTJIMjFNNS42IDUuNmwxLjggMS44TTE2LjYgMTYuNmwxLjggMS44TTE4LjQgNS42bC0xLjggMS44TTcuNCAxNi42bC0xLjggMS44XCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIi8+JyxcbiAgbG9jazogJzxyZWN0IHg9XCI2XCIgeT1cIjExXCIgd2lkdGg9XCIxMlwiIGhlaWdodD1cIjlcIiByeD1cIjJcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIi8+PHBhdGggZD1cIk04LjUgMTFWOGEzLjUgMy41IDAgMCAxIDcgMHYzXCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIvPicsXG4gIGNoZWNrOiAnPHBhdGggZD1cIk01IDEyLjVsNC41IDQuNUwxOSA3LjVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjIuNFwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz4nLFxuICBjbG9zZTogJzxwYXRoIGQ9XCJNNiA2bDEyIDEyTTE4IDZMNiAxOFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMi4yXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz4nLFxuICByZXN0YXJ0OiAnPHBhdGggZD1cIk01IDEyYTcgNyAwIDEgMSAyIDVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjIuMVwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIi8+PHBhdGggZD1cIk01IDE3di01aDVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjIuMVwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz4nLFxuICBob21lOiAnPHBhdGggZD1cIk00IDExLjVMMTIgNGw4IDcuNU02LjUgMTB2OS41aDExVjEwXCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPicsXG4gIGxlYWY6ICc8cGF0aCBkPVwiTTUgMTlDNiAxMSAxMSA2IDE5IDVjLTEgOC02IDEzLTE0IDE0elwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPjxwYXRoIGQ9XCJNNSAxOWw5LTlcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIxLjhcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPicsXG4gIGVhZ2xlOiAnPHBhdGggZD1cIk0yIDEwYzQtNCA4LTMgMTAgMSAyLTQgNi01IDEwLTEtMyAyLTUgMy03IDNsLTMgNS0zLTVjLTIgMC00LTEtNy0zelwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPicsXG4gIGh1bmdlcjogJzxwYXRoIGQ9XCJNMTIgNGMtNC41IDAtNy41IDMuNS03LjUgOCAwIDMuNSAyLjUgNyA3LjUgN3M3LjUtMy41IDcuNS03YzAtNC41LTMtOC03LjUtOHpcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIi8+PHBhdGggZD1cIk05IDEyaDZNMTIgOXY2XCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMS44XCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz4nLFxuICBjbG9jazogJzxjaXJjbGUgY3g9XCIxMlwiIGN5PVwiMTJcIiByPVwiOC41XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIvPjxwYXRoIGQ9XCJNMTIgN3Y1bDMuNSAyXCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIgc3Ryb2tlLWxpbmVjYXA9XCJyb3VuZFwiLz4nLFxuICB0YXJnZXQ6ICc8Y2lyY2xlIGN4PVwiMTJcIiBjeT1cIjEyXCIgcj1cIjhcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIi8+PGNpcmNsZSBjeD1cIjEyXCIgY3k9XCIxMlwiIHI9XCIzLjVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIi8+PGNpcmNsZSBjeD1cIjEyXCIgY3k9XCIxMlwiIHI9XCIxXCIgZmlsbD1cImN1cnJlbnRDb2xvclwiLz4nLFxuICBzdGFyOiAnPHBvbHlnb24gcG9pbnRzPVwiMTIsMyAxNC44LDguOCAyMSw5LjYgMTYuNSwxNCAxNy42LDIwLjIgMTIsMTcuMiA2LjQsMjAuMiA3LjUsMTQgMyw5LjYgOS4yLDguOFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPicsXG4gIGhlYXJ0OiAnPHBhdGggZD1cIk0xMiAxOS41UzQuNSAxNC41IDQuNSA5LjJBNC4yIDQuMiAwIDAgMSAxMiA2LjhhNC4yIDQuMiAwIDAgMSA3LjUgMi40YzAgNS4zLTcuNSAxMC4zLTcuNSAxMC4zelwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lam9pbj1cInJvdW5kXCIvPicsXG4gIGZsYWc6ICc8cGF0aCBkPVwiTTYgMjBWNGgxMWwtMi41IDRMMTcgMTJINlwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz4nLFxuICBmdWxsc2NyZWVuOiAnPHBhdGggZD1cIk00IDlWNGg1TTIwIDlWNGgtNU00IDE1djVoNU0yMCAxNXY1aC01XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyLjJcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIgc3Ryb2tlLWxpbmVqb2luPVwicm91bmRcIi8+JyxcbiAgZnVsbHNjcmVlbkV4aXQ6ICc8cGF0aCBkPVwiTTkgNHY1SDRNMTUgNHY1aDVNOSAyMHYtNUg0TTE1IDIwdi01aDVcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjIuMlwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz4nLFxuICB2aWJyYXRlOiAnPHJlY3QgeD1cIjhcIiB5PVwiNFwiIHdpZHRoPVwiOFwiIGhlaWdodD1cIjE2XCIgcng9XCIyXCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIvPjxwYXRoIGQ9XCJNNC41IDguNXY3TTE5LjUgOC41djdNMiAxMC41djNNMjIgMTAuNXYzXCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIxLjhcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPicsXG4gIHZpYnJhdGVPZmY6ICc8cmVjdCB4PVwiOFwiIHk9XCI0XCIgd2lkdGg9XCI4XCIgaGVpZ2h0PVwiMTZcIiByeD1cIjJcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIi8+PHBhdGggZD1cIk00IDRsMTYgMTZcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjJcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIvPicsXG4gIGJhdHRlcnk6ICc8cmVjdCB4PVwiM1wiIHk9XCI3XCIgd2lkdGg9XCIxNlwiIGhlaWdodD1cIjEwXCIgcng9XCIyXCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCIvPjxwYXRoIGQ9XCJNMjEgMTB2NE03IDEwdjRNMTEgMTB2NFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIi8+JyxcbiAgY2hldnJvbkRvd246ICc8cGF0aCBkPVwiTTYgOWw2IDYgNi02XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyLjRcIiBzdHJva2UtbGluZWNhcD1cInJvdW5kXCIgc3Ryb2tlLWxpbmVqb2luPVwicm91bmRcIi8+JyxcbiAgY2hldnJvblVwOiAnPHBhdGggZD1cIk02IDE1bDYtNiA2IDZcIiBmaWxsPVwibm9uZVwiIHN0cm9rZT1cImN1cnJlbnRDb2xvclwiIHN0cm9rZS13aWR0aD1cIjIuNFwiIHN0cm9rZS1saW5lY2FwPVwicm91bmRcIiBzdHJva2UtbGluZWpvaW49XCJyb3VuZFwiLz4nLFxufTtcblxuZXhwb3J0IGZ1bmN0aW9uIHN2Z0ljb24obmFtZTogSWNvbk5hbWUsIHNpemUgPSAxOCwgZXh0cmFDbGFzcyA9ICcnKTogc3RyaW5nIHtcbiAgcmV0dXJuIGA8c3ZnIGNsYXNzPVwiaWNvICR7ZXh0cmFDbGFzc31cIiB3aWR0aD1cIiR7c2l6ZX1cIiBoZWlnaHQ9XCIke3NpemV9XCIgdmlld0JveD1cIjAgMCAyNCAyNFwiIGFyaWEtaGlkZGVuPVwidHJ1ZVwiPiR7UEFUSFNbbmFtZV19PC9zdmc+YDtcbn1cbiIsICJpbXBvcnQgeyBBRF9DT05GSUcsIHR5cGUgQWRNYW5hZ2VyIH0gZnJvbSAnLi9hZHMnO1xuaW1wb3J0IHR5cGUgeyBTb3VuZFN5c3RlbSB9IGZyb20gJy4vYXVkaW8nO1xuaW1wb3J0IHtcbiAgQUNISUVWRU1FTlRTLFxuICBCSU9NRVMsXG4gIERBSUxZX1JFV0FSRFMsXG4gIGdldFNraW5CeUlkLFxuICBnZXRXZWVrbHlSZXNldExhYmVsLFxuICBHTE9CQUxfTEVBREVSQk9BUkRfUExBWUVSUyxcbiAgTUlTU0lPTlMsXG4gIFBBTEVUVEUsXG4gIFBPV0VSVVBfSU5GTyxcbiAgUkFSSVRZX0NPTE9SUyxcbiAgUkVBQ1RJT05fSUNPTlMsXG4gIFNFQVNPTl9QQVNTX1RJRVJTLFxuICBTS0lOUyxcbiAgU1BJTl9XSEVFTF9TTElDRVMsXG4gIHhwRm9yTGV2ZWwsXG59IGZyb20gJy4vY29uZmlnJztcbmltcG9ydCB0eXBlIHsgSGlzc3NHYW1lIH0gZnJvbSAnLi9nYW1lJztcbmltcG9ydCB7IHN2Z0ljb24sIHR5cGUgSWNvbk5hbWUgfSBmcm9tICcuL2ljb25zJztcbmltcG9ydCB0eXBlIHsgU2F2ZU1hbmFnZXIgfSBmcm9tICcuL3N0b3JhZ2UnO1xuaW1wb3J0IHR5cGUge1xuICBCaW9tZUlkLFxuICBHYW1lTW9kZSxcbiAgSHVkVXBkYXRlRGF0YSxcbiAgUXVhbGl0eVNldHRpbmcsXG4gIFJ1blN1bW1hcnksXG4gIFNjcmVlblN0YXRlLFxuICBXZWF0aGVyTW9kZSxcbn0gZnJvbSAnLi90eXBlcyc7XG5cbmZ1bmN0aW9uIGZvcm1hdFRpbWUoc2VjOiBudW1iZXIpOiBzdHJpbmcge1xuICBjb25zdCBzID0gTWF0aC5tYXgoMCwgTWF0aC5mbG9vcihzZWMpKTtcbiAgY29uc3QgbSA9IE1hdGguZmxvb3IocyAvIDYwKTtcbiAgY29uc3QgciA9IHMgJSA2MDtcbiAgcmV0dXJuIGAke219OiR7U3RyaW5nKHIpLnBhZFN0YXJ0KDIsICcwJyl9YDtcbn1cblxuZXhwb3J0IGNsYXNzIFVJTWFuYWdlciB7XG4gIHByaXZhdGUgcm9vdDogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgc2F2ZTogU2F2ZU1hbmFnZXI7XG4gIHByaXZhdGUgc291bmQ6IFNvdW5kU3lzdGVtO1xuICBwcml2YXRlIGFkczogQWRNYW5hZ2VyO1xuICBwcml2YXRlIGdhbWUhOiBIaXNzc0dhbWU7XG5cbiAgcHJpdmF0ZSBzZWxlY3RlZE1vZGU6IEdhbWVNb2RlID0gJ2NsYXNzaWMnO1xuICBwcml2YXRlIHJld2FyZHNUYWI6ICdkYWlseScgfCAnd2hlZWwnIHwgJ21pc3Npb25zJyB8ICdwYXNzJyA9ICdkYWlseSc7XG4gIHByaXZhdGUgcHJvZmlsZVRhYjogJ3N0YXRzJyB8ICdhY2hpZXZlbWVudHMnIHwgJ2dsb2JhbCcgPSAnc3RhdHMnO1xuICBwcml2YXRlIHdoZWVsQW5nbGUgPSAwO1xuICBwcml2YXRlIHdoZWVsU3Bpbm5pbmcgPSBmYWxzZTtcbiAgcHJpdmF0ZSB3aGVlbFJlc3VsdFRleHQgPSAnJztcbiAgcHJpdmF0ZSBsYkNvbGxhcHNlZCA9IHR5cGVvZiB3aW5kb3cgIT09ICd1bmRlZmluZWQnID8gd2luZG93LmlubmVySGVpZ2h0IDwgNTAwIDogZmFsc2U7XG5cbiAgcHJpdmF0ZSByZXZpdmVJbnRlcnZhbDogbnVtYmVyIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgdG9hc3RUaW1lb3V0OiBudW1iZXIgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBsYXN0U3VtbWFyeTogUnVuU3VtbWFyeSB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIHZpY3RvcnlDb25mZXR0aVJhZjogbnVtYmVyIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgdmljdG9yeUNvbmZldHRpUmVzaXplOiAoKCkgPT4gdm9pZCkgfCBudWxsID0gbnVsbDtcblxuICAvLyBQZXJzaXN0ZW50IERPTSByZWZzXG4gIHByaXZhdGUgbWVudUVsITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgaHVkRWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBwYXVzZUVsITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgZ2FtZU92ZXJFbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIG1vZGFsSG9zdEVsITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgdG9hc3RFbCE6IEhUTUxFbGVtZW50O1xuXG4gIC8vIEhVRCBsaXZlIG5vZGVzXG4gIHByaXZhdGUgaHVkU2NvcmVFbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGh1ZExlbkVsITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgaHVkS2lsbHNFbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGh1ZEh1bmdlckZpbGxFbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGh1ZE1vZGVQaWxsRWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBodWRQb3dlclVwc0VsITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgaHVkTGJQYW5lbEVsITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgaHVkTGJMaXN0RWwhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBodWRMYkNoZXZyb25FbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGh1ZFJhbmtFbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGh1ZEFjdGlvbkNsdXN0ZXIhOiBIVE1MRWxlbWVudDtcbiAgcHJpdmF0ZSBodWRCb29zdEJ0biE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGh1ZFZlbm9tQnRuITogSFRNTEVsZW1lbnQ7XG4gIHByaXZhdGUgaHVkVmVub21MYWJlbCE6IEhUTUxFbGVtZW50O1xuICBwcml2YXRlIGh1ZEVtb2ppQmFyITogSFRNTEVsZW1lbnQ7XG5cbiAgY29uc3RydWN0b3Iocm9vdDogSFRNTEVsZW1lbnQsIHNhdmU6IFNhdmVNYW5hZ2VyLCBzb3VuZDogU291bmRTeXN0ZW0sIGFkczogQWRNYW5hZ2VyKSB7XG4gICAgdGhpcy5yb290ID0gcm9vdDtcbiAgICB0aGlzLnNhdmUgPSBzYXZlO1xuICAgIHRoaXMuc291bmQgPSBzb3VuZDtcbiAgICB0aGlzLmFkcyA9IGFkcztcbiAgICB0aGlzLmJ1aWxkQmFzZURPTSgpO1xuICB9XG5cbiAgYXR0YWNoR2FtZShnYW1lOiBIaXNzc0dhbWUpOiB2b2lkIHtcbiAgICB0aGlzLmdhbWUgPSBnYW1lO1xuICAgIHRoaXMucmVmcmVzaE1lbnUoKTtcbiAgICB0aGlzLnJlZnJlc2hSZWFjdGlvbkJhcigpO1xuICAgIHRoaXMuc3luY1RvdWNoVmlzaWJpbGl0eSgpO1xuICAgIHRoaXMuc3luY011dGVJY29ucygpO1xuICAgIHRoaXMuc3luY1ZpYnJhdGVJY29ucygpO1xuICB9XG5cbiAgcHJpdmF0ZSBidWlsZEJhc2VET00oKTogdm9pZCB7XG4gICAgdGhpcy5yb290LmlubmVySFRNTCA9IGBcbiAgICAgIDxkaXYgaWQ9XCJtZW51LW92ZXJsYXlcIiBjbGFzcz1cImludGVyYWN0aXZlXCI+PC9kaXY+XG4gICAgICA8ZGl2IGlkPVwiaHVkLW92ZXJsYXlcIiBjbGFzcz1cImhpZGRlblwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwiaHVkLXRvcC1sZWZ0XCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInN0YXQtcGxhdGVcIj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJzdGF0LXJvd1wiPlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwic3RhdC1pdGVtXCI+PHNwYW4gY2xhc3M9XCJzdGF0LWxhYmVsXCI+U2NvcmU8L3NwYW4+PHNwYW4gaWQ9XCJodWQtc2NvcmVcIiBjbGFzcz1cInN0YXQtdmFsIHNjb3JlXCI+MDwvc3Bhbj48L2Rpdj5cbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cInN0YXQtaXRlbVwiPjxzcGFuIGNsYXNzPVwic3RhdC1sYWJlbFwiPkxlbjwvc3Bhbj48c3BhbiBpZD1cImh1ZC1sZW5cIiBjbGFzcz1cInN0YXQtdmFsIGxlblwiPjI4PC9zcGFuPjwvZGl2PlxuICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwic3RhdC1pdGVtXCI+PHNwYW4gY2xhc3M9XCJzdGF0LWxhYmVsXCI+S2lsbHM8L3NwYW4+PHNwYW4gaWQ9XCJodWQta2lsbHNcIiBjbGFzcz1cInN0YXQtdmFsIGtpbGxzXCI+MDwvc3Bhbj48L2Rpdj5cbiAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImh1bmdlci13cmFwXCI+XG4gICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwiaHVuZ2VyLWxhYmVsXCI+RmVlZDwvc3Bhbj5cbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cImh1bmdlci10cmFja1wiPjxkaXYgaWQ9XCJodWQtaHVuZ2VyLWZpbGxcIiBjbGFzcz1cImh1bmdlci1maWxsXCIgc3R5bGU9XCJ3aWR0aDoxMDAlXCI+PC9kaXY+PC9kaXY+XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGlkPVwiaHVkLW1vZGUtcGlsbFwiIGNsYXNzPVwibW9kZS1waWxsIGhpZGRlblwiPjwvZGl2PlxuICAgICAgICA8L2Rpdj5cblxuICAgICAgICA8ZGl2IGlkPVwiaHVkLXBvd2VydXBzXCIgY2xhc3M9XCJodWQtdG9wLWNlbnRlclwiPjwvZGl2PlxuICAgICAgICA8ZGl2IGlkPVwidG9hc3QtYmFubmVyXCI+PC9kaXY+XG5cbiAgICAgICAgPGRpdiBjbGFzcz1cImh1ZC10b3AtcmlnaHRcIj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiaHVkLWNvbnRyb2xzLXJvdyBpbnRlcmFjdGl2ZVwiPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImh1ZC1tdXRlLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1pY29uXCIgYXJpYS1sYWJlbD1cIlRvZ2dsZSBTb3VuZFwiIHRpdGxlPVwiVG9nZ2xlIFNvdW5kXCI+JHtzdmdJY29uKCdzb3VuZE9uJywgMjApfTwvYnV0dG9uPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImh1ZC12aWJyYXRlLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1pY29uIGh1ZC12aWJyYXRlLWJ0blwiIGFyaWEtbGFiZWw9XCJUb2dnbGUgVmlicmF0aW9uXCIgdGl0bGU9XCJUb2dnbGUgVmlicmF0aW9uXCI+JHtzdmdJY29uKCd2aWJyYXRlJywgMjApfTwvYnV0dG9uPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImh1ZC1wYXVzZS1idG5cIiBjbGFzcz1cImJ0biBidG4tYmFyayBidG4taWNvblwiIGFyaWEtbGFiZWw9XCJQYXVzZVwiIHRpdGxlPVwiUGF1c2VcIj4ke3N2Z0ljb24oJ3BhdXNlJywgMjApfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgaWQ9XCJodWQtbGItcGFuZWxcIiBjbGFzcz1cImxlYWRlcmJvYXJkLXBhbmVsIGludGVyYWN0aXZlICR7dGhpcy5sYkNvbGxhcHNlZCA/ICdjb2xsYXBzZWQnIDogJyd9XCI+XG4gICAgICAgICAgICA8YnV0dG9uIGlkPVwiaHVkLWxiLXRvZ2dsZVwiIGNsYXNzPVwibGItdGl0bGVcIiB0eXBlPVwiYnV0dG9uXCIgYXJpYS1sYWJlbD1cIlRvZ2dsZSBUb3AgNSBMZWFkZXJib2FyZFwiPlxuICAgICAgICAgICAgICA8c3Bhbj5Ub3AgNTwvc3Bhbj5cbiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJsYi1tZXRhLXJpZ2h0XCI+XG4gICAgICAgICAgICAgICAgPHNwYW4gaWQ9XCJodWQtcmFua1wiPiMxPC9zcGFuPlxuICAgICAgICAgICAgICAgIDxzcGFuIGlkPVwiaHVkLWxiLWNoZXZyb25cIj4ke3N2Z0ljb24odGhpcy5sYkNvbGxhcHNlZCA/ICdjaGV2cm9uRG93bicgOiAnY2hldnJvblVwJywgMTYpfTwvc3Bhbj5cbiAgICAgICAgICAgICAgPC9zcGFuPlxuICAgICAgICAgICAgPC9idXR0b24+XG4gICAgICAgICAgICA8dWwgaWQ9XCJodWQtbGItbGlzdFwiIGNsYXNzPVwibGItbGlzdCAke3RoaXMubGJDb2xsYXBzZWQgPyAnaGlkZGVuJyA6ICcnfVwiPjwvdWw+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIDwvZGl2PlxuXG4gICAgICAgIDxkaXYgaWQ9XCJodWQtZW1vamktYmFyXCIgY2xhc3M9XCJlbW9qaS1iYXIgaW50ZXJhY3RpdmVcIj48L2Rpdj5cblxuICAgICAgICA8ZGl2IGlkPVwiaHVkLWFjdGlvbi1jbHVzdGVyXCIgY2xhc3M9XCJhY3Rpb24tY2x1c3RlciBpbnRlcmFjdGl2ZVwiPlxuICAgICAgICAgIDxidXR0b24gaWQ9XCJ0b3VjaC12ZW5vbS1idG5cIiBjbGFzcz1cImFjdGlvbi1yb3VuZC1idG4gdmVub21cIiBhcmlhLWxhYmVsPVwiVmVub20gU3BpdFwiIHRpdGxlPVwiVmVub20gU3BpdCAoRSAvIFJpZ2h0LUNsaWNrKVwiPlxuICAgICAgICAgICAgJHtzdmdJY29uKCd2ZW5vbScsIDIwKX1cbiAgICAgICAgICAgIDxzcGFuIGlkPVwiaHVkLXZlbm9tLWxhYmVsXCI+VkVOT008L3NwYW4+XG4gICAgICAgICAgPC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBpZD1cInRvdWNoLWJvb3N0LWJ0blwiIGNsYXNzPVwiYWN0aW9uLXJvdW5kLWJ0biBib29zdCBoaWRkZW5cIiBhcmlhLWxhYmVsPVwiQm9vc3RcIiB0aXRsZT1cIkJvb3N0IChTcGFjZSAvIENsaWNrKVwiPlxuICAgICAgICAgICAgJHtzdmdJY29uKCdib29zdCcsIDI0KX1cbiAgICAgICAgICAgIDxzcGFuPkJPT1NUPC9zcGFuPlxuICAgICAgICAgIDwvYnV0dG9uPlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgICAgPGRpdiBpZD1cInBhdXNlLW92ZXJsYXlcIiBjbGFzcz1cIm1vZGFsLWJhY2tkcm9wIGludGVyYWN0aXZlIGhpZGRlblwiPjwvZGl2PlxuICAgICAgPGRpdiBpZD1cImdhbWVvdmVyLW92ZXJsYXlcIiBjbGFzcz1cIm1vZGFsLWJhY2tkcm9wIGludGVyYWN0aXZlIGhpZGRlblwiPjwvZGl2PlxuICAgICAgPGRpdiBpZD1cIm1vZGFsLWhvc3RcIiBjbGFzcz1cIm1vZGFsLWJhY2tkcm9wIGludGVyYWN0aXZlIGhpZGRlblwiPjwvZGl2PlxuICAgIGA7XG5cbiAgICB0aGlzLm1lbnVFbCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjbWVudS1vdmVybGF5JykhO1xuICAgIHRoaXMuaHVkRWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2h1ZC1vdmVybGF5JykhO1xuICAgIHRoaXMucGF1c2VFbCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjcGF1c2Utb3ZlcmxheScpITtcbiAgICB0aGlzLmdhbWVPdmVyRWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2dhbWVvdmVyLW92ZXJsYXknKSE7XG4gICAgdGhpcy5tb2RhbEhvc3RFbCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjbW9kYWwtaG9zdCcpITtcbiAgICB0aGlzLnRvYXN0RWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI3RvYXN0LWJhbm5lcicpITtcblxuICAgIHRoaXMuaHVkU2NvcmVFbCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjaHVkLXNjb3JlJykhO1xuICAgIHRoaXMuaHVkTGVuRWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2h1ZC1sZW4nKSE7XG4gICAgdGhpcy5odWRLaWxsc0VsID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQta2lsbHMnKSE7XG4gICAgdGhpcy5odWRIdW5nZXJGaWxsRWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2h1ZC1odW5nZXItZmlsbCcpITtcbiAgICB0aGlzLmh1ZE1vZGVQaWxsRWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2h1ZC1tb2RlLXBpbGwnKSE7XG4gICAgdGhpcy5odWRQb3dlclVwc0VsID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtcG93ZXJ1cHMnKSE7XG4gICAgdGhpcy5odWRMYlBhbmVsRWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2h1ZC1sYi1wYW5lbCcpITtcbiAgICB0aGlzLmh1ZExiTGlzdEVsID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtbGItbGlzdCcpITtcbiAgICB0aGlzLmh1ZExiQ2hldnJvbkVsID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtbGItY2hldnJvbicpITtcbiAgICB0aGlzLmh1ZFJhbmtFbCA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjaHVkLXJhbmsnKSE7XG4gICAgdGhpcy5odWRBY3Rpb25DbHVzdGVyID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtYWN0aW9uLWNsdXN0ZXInKSE7XG4gICAgdGhpcy5odWRCb29zdEJ0biA9IHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yKCcjdG91Y2gtYm9vc3QtYnRuJykhO1xuICAgIHRoaXMuaHVkVmVub21CdG4gPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI3RvdWNoLXZlbm9tLWJ0bicpITtcbiAgICB0aGlzLmh1ZFZlbm9tTGFiZWwgPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2h1ZC12ZW5vbS1sYWJlbCcpITtcbiAgICB0aGlzLmh1ZEVtb2ppQmFyID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtZW1vamktYmFyJykhO1xuXG4gICAgdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtcGF1c2UtYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHRoaXMuZ2FtZS5wYXVzZSgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtbXV0ZS1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICBjb25zdCBtdXRlZCA9IHRoaXMuc291bmQudG9nZ2xlTXV0ZSgpO1xuICAgICAgdGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MubXV0ZWQgPSBtdXRlZDtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMuc3luY011dGVJY29ucygpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtdmlicmF0ZS1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgdGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MuaGFwdGljcyA9ICF0aGlzLnNhdmUuZGF0YS5zZXR0aW5ncy5oYXB0aWNzO1xuICAgICAgaWYgKHRoaXMuc2F2ZS5kYXRhLnNldHRpbmdzLmhhcHRpY3MpIHRoaXMuZ2FtZS52aWJyYXRlKDE0KTtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMuc3luY1ZpYnJhdGVJY29ucygpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtbGItdG9nZ2xlJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHRoaXMubGJDb2xsYXBzZWQgPSAhdGhpcy5sYkNvbGxhcHNlZDtcbiAgICAgIHRoaXMuaHVkTGJQYW5lbEVsLmNsYXNzTGlzdC50b2dnbGUoJ2NvbGxhcHNlZCcsIHRoaXMubGJDb2xsYXBzZWQpO1xuICAgICAgdGhpcy5odWRMYkxpc3RFbC5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCB0aGlzLmxiQ29sbGFwc2VkKTtcbiAgICAgIHRoaXMuaHVkTGJDaGV2cm9uRWwuaW5uZXJIVE1MID0gc3ZnSWNvbih0aGlzLmxiQ29sbGFwc2VkID8gJ2NoZXZyb25Eb3duJyA6ICdjaGV2cm9uVXAnLCAxNik7XG4gICAgfSk7XG5cbiAgICAvLyBWZW5vbSBTcGl0IGJ1dHRvbiAod29ya3Mgb24gYm90aCBkZXNrdG9wICYgdG91Y2ghKVxuICAgIGNvbnN0IGZpcmVWZW5vbSA9IChlOiBFdmVudCkgPT4ge1xuICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgdGhpcy5zb3VuZC51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgICAgdGhpcy5nYW1lLnRyaWdnZXJQbGF5ZXJWZW5vbSgpO1xuICAgIH07XG4gICAgdGhpcy5odWRWZW5vbUJ0bi5hZGRFdmVudExpc3RlbmVyKCd0b3VjaHN0YXJ0JywgZmlyZVZlbm9tLCB7IHBhc3NpdmU6IGZhbHNlIH0pO1xuICAgIHRoaXMuaHVkVmVub21CdG4uYWRkRXZlbnRMaXN0ZW5lcignbW91c2Vkb3duJywgZmlyZVZlbm9tKTtcblxuICAgIC8vIFRvdWNoIEJvb3N0IGJ1dHRvblxuICAgIGNvbnN0IHN0YXJ0Qm9vc3QgPSAoZTogRXZlbnQpID0+IHtcbiAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgIHRoaXMuc291bmQudW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgIHRoaXMuaHVkQm9vc3RCdG4uY2xhc3NMaXN0LmFkZCgnYWN0aXZlJyk7XG4gICAgICB0aGlzLmdhbWUuc2V0VG91Y2hCb29zdCh0cnVlKTtcbiAgICB9O1xuICAgIGNvbnN0IGVuZEJvb3N0ID0gKGU6IEV2ZW50KSA9PiB7XG4gICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICB0aGlzLmh1ZEJvb3N0QnRuLmNsYXNzTGlzdC5yZW1vdmUoJ2FjdGl2ZScpO1xuICAgICAgdGhpcy5nYW1lLnNldFRvdWNoQm9vc3QoZmFsc2UpO1xuICAgIH07XG4gICAgdGhpcy5odWRCb29zdEJ0bi5hZGRFdmVudExpc3RlbmVyKCd0b3VjaHN0YXJ0Jywgc3RhcnRCb29zdCwgeyBwYXNzaXZlOiBmYWxzZSB9KTtcbiAgICB0aGlzLmh1ZEJvb3N0QnRuLmFkZEV2ZW50TGlzdGVuZXIoJ3RvdWNoZW5kJywgZW5kQm9vc3QsIHsgcGFzc2l2ZTogZmFsc2UgfSk7XG4gICAgdGhpcy5odWRCb29zdEJ0bi5hZGRFdmVudExpc3RlbmVyKCd0b3VjaGNhbmNlbCcsIGVuZEJvb3N0LCB7IHBhc3NpdmU6IGZhbHNlIH0pO1xuICAgIHRoaXMuaHVkQm9vc3RCdG4uYWRkRXZlbnRMaXN0ZW5lcignbW91c2Vkb3duJywgc3RhcnRCb29zdCk7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ21vdXNldXAnLCAoKSA9PiB7XG4gICAgICB0aGlzLmh1ZEJvb3N0QnRuLmNsYXNzTGlzdC5yZW1vdmUoJ2FjdGl2ZScpO1xuICAgICAgdGhpcy5nYW1lPy5zZXRUb3VjaEJvb3N0KGZhbHNlKTtcbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgc3luY011dGVJY29ucygpOiB2b2lkIHtcbiAgICBjb25zdCBodG1sID0gc3ZnSWNvbih0aGlzLnNvdW5kLmlzTXV0ZWQoKSA/ICdzb3VuZE9mZicgOiAnc291bmRPbicsIDIwKTtcbiAgICBjb25zdCBodWRCdG4gPSB0aGlzLnJvb3QucXVlcnlTZWxlY3RvcignI2h1ZC1tdXRlLWJ0bicpO1xuICAgIGlmIChodWRCdG4pIGh1ZEJ0bi5pbm5lckhUTUwgPSBodG1sO1xuICAgIGNvbnN0IG1lbnVCdG4gPSB0aGlzLm1lbnVFbC5xdWVyeVNlbGVjdG9yKCcjbWVudS1tdXRlLWJ0bicpO1xuICAgIGlmIChtZW51QnRuKSBtZW51QnRuLmlubmVySFRNTCA9IGh0bWw7XG4gIH1cblxuICBwcml2YXRlIHN5bmNWaWJyYXRlSWNvbnMoKTogdm9pZCB7XG4gICAgY29uc3Qgb24gPSB0aGlzLnNhdmUuZGF0YS5zZXR0aW5ncy5oYXB0aWNzO1xuICAgIGNvbnN0IGh0bWwgPSBzdmdJY29uKG9uID8gJ3ZpYnJhdGUnIDogJ3ZpYnJhdGVPZmYnLCAyMCk7XG4gICAgY29uc3QgaHVkQnRuID0gdGhpcy5yb290LnF1ZXJ5U2VsZWN0b3IoJyNodWQtdmlicmF0ZS1idG4nKTtcbiAgICBpZiAoaHVkQnRuKSBodWRCdG4uaW5uZXJIVE1MID0gaHRtbDtcbiAgfVxuXG4gIHB1YmxpYyBzeW5jVG91Y2hWaXNpYmlsaXR5KCk6IHZvaWQge1xuICAgIGlmICghdGhpcy5nYW1lKSByZXR1cm47XG4gICAgY29uc3Qgc2hvdyA9IHRoaXMuZ2FtZS5pc1RvdWNoQ29udHJvbHNWaXNpYmxlKCk7XG4gICAgdGhpcy5odWRCb29zdEJ0bi5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCAhc2hvdyk7XG4gICAgdGhpcy5odWRBY3Rpb25DbHVzdGVyLmNsYXNzTGlzdC50b2dnbGUoJ2xlZnQtaGFuZGVkJywgdGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MuaGFuZGVkbmVzcyA9PT0gJ2xlZnQnKTtcbiAgfVxuXG4gIHB1YmxpYyBvblNjcmVlbkNoYW5nZShzY3JlZW46IFNjcmVlblN0YXRlKTogdm9pZCB7XG4gICAgdGhpcy5jbG9zZU1vZGFsKCk7XG4gICAgaWYgKHNjcmVlbiAhPT0gJ2dhbWVvdmVyJykge1xuICAgICAgdGhpcy5zdG9wVmljdG9yeUNvbmZldHRpKCk7XG4gICAgfVxuICAgIHRoaXMubWVudUVsLmNsYXNzTGlzdC50b2dnbGUoJ2hpZGRlbicsIHNjcmVlbiAhPT0gJ3RpdGxlJyk7XG4gICAgdGhpcy5odWRFbC5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCBzY3JlZW4gIT09ICdwbGF5aW5nJyAmJiBzY3JlZW4gIT09ICdwYXVzZWQnKTtcbiAgICB0aGlzLnBhdXNlRWwuY2xhc3NMaXN0LnRvZ2dsZSgnaGlkZGVuJywgc2NyZWVuICE9PSAncGF1c2VkJyk7XG4gICAgdGhpcy5nYW1lT3ZlckVsLmNsYXNzTGlzdC50b2dnbGUoJ2hpZGRlbicsIHNjcmVlbiAhPT0gJ2dhbWVvdmVyJyk7XG5cbiAgICBpZiAoc2NyZWVuID09PSAndGl0bGUnKSB7XG4gICAgICB0aGlzLnJlZnJlc2hNZW51KCk7XG4gICAgfSBlbHNlIGlmIChzY3JlZW4gPT09ICdwbGF5aW5nJykge1xuICAgICAgdGhpcy5yZWZyZXNoUmVhY3Rpb25CYXIoKTtcbiAgICAgIHRoaXMuc3luY1RvdWNoVmlzaWJpbGl0eSgpO1xuICAgICAgdGhpcy5zeW5jTXV0ZUljb25zKCk7XG4gICAgICB0aGlzLnN5bmNWaWJyYXRlSWNvbnMoKTtcbiAgICB9IGVsc2UgaWYgKHNjcmVlbiA9PT0gJ3BhdXNlZCcpIHtcbiAgICAgIHRoaXMucmVuZGVyUGF1c2VNZW51KCk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHNob3dUb2FzdCh0ZXh0OiBzdHJpbmcsIGJvcmRlckNvbG9yID0gUEFMRVRURS5mb3Jlc3RHcmVlbik6IHZvaWQge1xuICAgIHRoaXMudG9hc3RFbC50ZXh0Q29udGVudCA9IHRleHQ7XG4gICAgdGhpcy50b2FzdEVsLnN0eWxlLmJvcmRlckNvbG9yID0gYm9yZGVyQ29sb3I7XG4gICAgdGhpcy50b2FzdEVsLmNsYXNzTGlzdC5hZGQoJ3Nob3cnKTtcbiAgICBpZiAodGhpcy50b2FzdFRpbWVvdXQpIHdpbmRvdy5jbGVhclRpbWVvdXQodGhpcy50b2FzdFRpbWVvdXQpO1xuICAgIHRoaXMudG9hc3RUaW1lb3V0ID0gd2luZG93LnNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgdGhpcy50b2FzdEVsLmNsYXNzTGlzdC5yZW1vdmUoJ3Nob3cnKTtcbiAgICB9LCAyMjAwKTtcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVIdWQoZGF0YTogSHVkVXBkYXRlRGF0YSk6IHZvaWQge1xuICAgIHRoaXMuaHVkU2NvcmVFbC50ZXh0Q29udGVudCA9IFN0cmluZyhkYXRhLnNjb3JlKTtcbiAgICB0aGlzLmh1ZExlbkVsLnRleHRDb250ZW50ID0gU3RyaW5nKGRhdGEubGVuZ3RoKTtcbiAgICB0aGlzLmh1ZEtpbGxzRWwudGV4dENvbnRlbnQgPSBTdHJpbmcoZGF0YS5raWxscyk7XG4gICAgdGhpcy5odWRSYW5rRWwudGV4dENvbnRlbnQgPSBgIyR7ZGF0YS5yYW5rfWA7XG5cbiAgICAvLyBIdW5nZXIgYmFyXG4gICAgY29uc3QgaHVuZ2VyUGN0ID0gTWF0aC5tYXgoMCwgTWF0aC5taW4oMTAwLCBNYXRoLnJvdW5kKGRhdGEuaHVuZ2VyKSkpO1xuICAgIHRoaXMuaHVkSHVuZ2VyRmlsbEVsLnN0eWxlLndpZHRoID0gYCR7aHVuZ2VyUGN0fSVgO1xuICAgIHRoaXMuaHVkSHVuZ2VyRmlsbEVsLmNsYXNzTGlzdC50b2dnbGUoJ2xvdycsIGh1bmdlclBjdCA8IDI1KTtcblxuICAgIC8vIFZlbm9tIGNvb2xkb3duIGJ1dHRvbiBzdGF0ZVxuICAgIGlmIChkYXRhLnZlbm9tQ29vbGRvd24gPiAwLjA1KSB7XG4gICAgICB0aGlzLmh1ZFZlbm9tQnRuLmNsYXNzTGlzdC5hZGQoJ2Nvb2xkb3duJyk7XG4gICAgICB0aGlzLmh1ZFZlbm9tTGFiZWwudGV4dENvbnRlbnQgPSBgJHtkYXRhLnZlbm9tQ29vbGRvd24udG9GaXhlZCgxKX1zYDtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5odWRWZW5vbUJ0bi5jbGFzc0xpc3QucmVtb3ZlKCdjb29sZG93bicpO1xuICAgICAgdGhpcy5odWRWZW5vbUxhYmVsLnRleHRDb250ZW50ID0gJ1ZFTk9NJztcbiAgICB9XG5cbiAgICAvLyBNb2RlIHBpbGwgKFRpbWVyIC8gQmF0dGxlIFJveWFsZSBTYWZlIFpvbmUgLyBUZWFtIFNjb3JlcylcbiAgICBpZiAoZGF0YS50aW1lUmVtYWluaW5nICE9PSBudWxsKSB7XG4gICAgICB0aGlzLmh1ZE1vZGVQaWxsRWwuY2xhc3NMaXN0LnJlbW92ZSgnaGlkZGVuJyk7XG4gICAgICB0aGlzLmh1ZE1vZGVQaWxsRWwuaW5uZXJIVE1MID0gYCR7c3ZnSWNvbignY2xvY2snLCAxNCl9ICR7Zm9ybWF0VGltZShkYXRhLnRpbWVSZW1haW5pbmcpfWA7XG4gICAgfSBlbHNlIGlmIChkYXRhLnNhZmVab25lUGN0ICE9PSBudWxsKSB7XG4gICAgICB0aGlzLmh1ZE1vZGVQaWxsRWwuY2xhc3NMaXN0LnJlbW92ZSgnaGlkZGVuJyk7XG4gICAgICB0aGlzLmh1ZE1vZGVQaWxsRWwuaW5uZXJIVE1MID0gYCR7c3ZnSWNvbigndGFyZ2V0JywgMTQpfSBab25lICR7ZGF0YS5zYWZlWm9uZVBjdH0lYDtcbiAgICB9IGVsc2UgaWYgKGRhdGEudGVhbVNjb3Jlcykge1xuICAgICAgdGhpcy5odWRNb2RlUGlsbEVsLmNsYXNzTGlzdC5yZW1vdmUoJ2hpZGRlbicpO1xuICAgICAgdGhpcy5odWRNb2RlUGlsbEVsLmlubmVySFRNTCA9IGAke3N2Z0ljb24oJ2ZsYWcnLCAxNCl9IEVtZXJhbGQgJHtkYXRhLnRlYW1TY29yZXMuZW1lcmFsZH0gOiAke2RhdGEudGVhbVNjb3Jlcy5jcmltc29ufSBDcmltc29uYDtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5odWRNb2RlUGlsbEVsLmNsYXNzTGlzdC5hZGQoJ2hpZGRlbicpO1xuICAgIH1cblxuICAgIC8vIFRvcC1jZW50ZXIgc3RhdHVzIGNoaXBzIChFYWdsZSB3YXJuaW5nLCBCb3NzLCBIaWRkZW4sIFBvd2VyLXVwcylcbiAgICBjb25zdCBjaGlwczogc3RyaW5nW10gPSBbXTtcbiAgICBpZiAoZGF0YS5lYWdsZVdhcm5pbmcpIHtcbiAgICAgIGNoaXBzLnB1c2goYDxkaXYgY2xhc3M9XCJwb3dlcnVwLWNoaXAgZGFuZ2VyXCI+JHtzdmdJY29uKCdlYWdsZScsIDE1KX0gRUFHTEUhIEhJREUhPC9kaXY+YCk7XG4gICAgfVxuICAgIGlmIChkYXRhLmJvc3NBY3RpdmUpIHtcbiAgICAgIGNoaXBzLnB1c2goYDxkaXYgY2xhc3M9XCJwb3dlcnVwLWNoaXAgZGFuZ2VyXCI+JHtzdmdJY29uKCdzbmFrZScsIDE1KX0gQk9TUyBBTkFDT05EQTwvZGl2PmApO1xuICAgIH1cbiAgICBpZiAoZGF0YS5pc0hpZGRlbikge1xuICAgICAgY2hpcHMucHVzaChgPGRpdiBjbGFzcz1cInBvd2VydXAtY2hpcCBzYWZlXCI+JHtzdmdJY29uKCdsZWFmJywgMTQpfSBISURERU48L2Rpdj5gKTtcbiAgICB9XG4gICAgZm9yIChjb25zdCBwIG9mIGRhdGEucG93ZXJVcHMpIHtcbiAgICAgIGNvbnN0IGluZm8gPSBQT1dFUlVQX0lORk9bcC50eXBlXTtcbiAgICAgIGNoaXBzLnB1c2goXG4gICAgICAgIGA8ZGl2IGNsYXNzPVwicG93ZXJ1cC1jaGlwXCIgc3R5bGU9XCJib3JkZXItY29sb3I6JHtpbmZvLmNvbG9yfVwiPiR7c3ZnSWNvbihpbmZvLmljb24sIDE0KX0gPHNwYW4+JHtpbmZvLm5hbWV9PC9zcGFuPiA8c3Bhbj4ke3AucmVtYWluaW5nLnRvRml4ZWQoMSl9czwvc3Bhbj48L2Rpdj5gXG4gICAgICApO1xuICAgIH1cbiAgICB0aGlzLmh1ZFBvd2VyVXBzRWwuaW5uZXJIVE1MID0gY2hpcHMuam9pbignJyk7XG5cbiAgICAvLyBDb2xsYXBzaWJsZSBUb3AgNSBMZWFkZXJib2FyZFxuICAgIGlmICghdGhpcy5sYkNvbGxhcHNlZCkge1xuICAgICAgdGhpcy5odWRMYkxpc3RFbC5pbm5lckhUTUwgPSBkYXRhLmxlYWRlcmJvYXJkXG4gICAgICAgIC5zbGljZSgwLCA1KVxuICAgICAgICAubWFwKFxuICAgICAgICAgIChlbnRyeSwgaWR4KSA9PiBgXG4gICAgICAgICAgPGxpIGNsYXNzPVwibGItcm93ICR7ZW50cnkuaXNQbGF5ZXIgPyAnbWUnIDogJyd9XCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cImxiLW5hbWVcIj4ke2lkeCArIDF9LiAke3RoaXMuZXNjYXBlSHRtbChlbnRyeS5uYW1lKX08L3NwYW4+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cImxiLXNjb3JlXCI+JHtlbnRyeS5zY29yZX08L3NwYW4+XG4gICAgICAgICAgPC9saT5gXG4gICAgICAgIClcbiAgICAgICAgLmpvaW4oJycpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgcmVmcmVzaFJlYWN0aW9uQmFyKCk6IHZvaWQge1xuICAgIHRoaXMuaHVkRW1vamlCYXIuaW5uZXJIVE1MID0gUkVBQ1RJT05fSUNPTlMubWFwKFxuICAgICAgKHIsIGlkeCkgPT5cbiAgICAgICAgYDxidXR0b24gY2xhc3M9XCJlbW9qaS1idG5cIiBkYXRhLXNsb3Q9XCIke2lkeH1cIiB0aXRsZT1cIiR7ci5sYWJlbH0gKCR7aWR4ICsgMX0pXCI+JHtzdmdJY29uKHIuaWQsIDE4KX08L2J1dHRvbj5gXG4gICAgKS5qb2luKCcnKTtcbiAgICB0aGlzLmh1ZEVtb2ppQmFyLnF1ZXJ5U2VsZWN0b3JBbGwoJy5lbW9qaS1idG4nKS5mb3JFYWNoKChidG4pID0+IHtcbiAgICAgIGJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgY29uc3Qgc2xvdCA9IE51bWJlcigoYnRuIGFzIEhUTUxFbGVtZW50KS5kYXRhc2V0LnNsb3QpO1xuICAgICAgICB0aGlzLmdhbWUudHJpZ2dlckVtb2ppKHNsb3QpO1xuICAgICAgfSk7XG4gICAgfSk7XG4gIH1cblxuICBwdWJsaWMgcmVmcmVzaE1lbnUoKTogdm9pZCB7XG4gICAgY29uc3QgZCA9IHRoaXMuc2F2ZS5kYXRhO1xuICAgIGNvbnN0IGhhc0JhZGdlID0gdGhpcy5zYXZlLmhhc1VuY2xhaW1lZFJld2FyZHMoKTtcblxuICAgIHRoaXMubWVudUVsLmlubmVySFRNTCA9IGBcbiAgICAgIDxkaXYgY2xhc3M9XCJwYW5lbCBtZW51LWNhcmRcIj5cbiAgICAgICAgPGRpdiBjbGFzcz1cIm1lbnUtdG9wLWJhclwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJwcm9maWxlLXBpbGxcIj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwibHZsLXRhZ1wiPkxWTCAke2QubGV2ZWx9PC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4+fDwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwiY29pbi10YWdcIj4ke3N2Z0ljb24oJ2NvaW4nLCAxNSl9ICR7ZC5jb2luc308L3NwYW4+XG4gICAgICAgICAgICA8c3Bhbj58PC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4+QmVzdCAke2QuYmVzdFNjb3JlfTwvc3Bhbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8YnV0dG9uIGlkPVwibWVudS1tdXRlLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1pY29uXCIgYXJpYS1sYWJlbD1cIlRvZ2dsZSBTb3VuZFwiIHRpdGxlPVwiVG9nZ2xlIFNvdW5kXCI+JHtzdmdJY29uKHRoaXMuc291bmQuaXNNdXRlZCgpID8gJ3NvdW5kT2ZmJyA6ICdzb3VuZE9uJywgMjApfTwvYnV0dG9uPlxuICAgICAgICA8L2Rpdj5cblxuICAgICAgICA8ZGl2IGNsYXNzPVwidGl0bGUtYmxvY2tcIj5cbiAgICAgICAgICA8aDEgY2xhc3M9XCJnYW1lLXRpdGxlXCI+SElTU1M8L2gxPlxuICAgICAgICAgIDxwIGNsYXNzPVwiZ2FtZS1zdWJ0aXRsZVwiPlNsaXRoZXIuIFN0cmlrZS4gU3Vydml2ZS48L3A+XG4gICAgICAgIDwvZGl2PlxuXG4gICAgICAgIDxkaXYgY2xhc3M9XCJuaWNrLXJvd1wiPlxuICAgICAgICAgIDxpbnB1dCBpZD1cIm5pY2staW5wdXRcIiBjbGFzcz1cIm5pY2staW5wdXRcIiB0eXBlPVwidGV4dFwiIG1heGxlbmd0aD1cIjE2XCIgcGxhY2Vob2xkZXI9XCJTZXJwZW50IE5hbWVcIiB2YWx1ZT1cIiR7dGhpcy5lc2NhcGVBdHRyKGQubmlja25hbWUpfVwiIC8+XG4gICAgICAgIDwvZGl2PlxuXG4gICAgICAgIDxkaXYgY2xhc3M9XCJzZWN0aW9uLWxhYmVsXCI+R2FtZSBNb2RlPC9kaXY+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJtb2RlLWdyaWRcIj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwibW9kZS1idG4gJHt0aGlzLnNlbGVjdGVkTW9kZSA9PT0gJ2NsYXNzaWMnID8gJ2FjdGl2ZScgOiAnJ31cIiBkYXRhLW1vZGU9XCJjbGFzc2ljXCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm1vZGUtbmFtZVwiPkNMQVNTSUM8L3NwYW4+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm1vZGUtc3ViXCI+RW5kbGVzcyBXaWxkczwvc3Bhbj5cbiAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwibW9kZS1idG4gJHt0aGlzLnNlbGVjdGVkTW9kZSA9PT0gJ3RpbWVkJyA/ICdhY3RpdmUnIDogJyd9XCIgZGF0YS1tb2RlPVwidGltZWRcIj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwibW9kZS1uYW1lXCI+My1NSU4gSFVOVDwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwibW9kZS1zdWJcIj5UaW1lZCBSYW5rPC9zcGFuPlxuICAgICAgICAgIDwvYnV0dG9uPlxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJtb2RlLWJ0biAke3RoaXMuc2VsZWN0ZWRNb2RlID09PSAncm95YWxlJyA/ICdhY3RpdmUnIDogJyd9XCIgZGF0YS1tb2RlPVwicm95YWxlXCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm1vZGUtbmFtZVwiPlJPWUFMRTwvc3Bhbj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwibW9kZS1zdWJcIj5TaHJpbmtpbmcgWm9uZTwvc3Bhbj5cbiAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwibW9kZS1idG4gJHt0aGlzLnNlbGVjdGVkTW9kZSA9PT0gJ3RlYW0nID8gJ2FjdGl2ZScgOiAnJ31cIiBkYXRhLW1vZGU9XCJ0ZWFtXCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm1vZGUtbmFtZVwiPlRFQU0gMlYyPC9zcGFuPlxuICAgICAgICAgICAgPHNwYW4gY2xhc3M9XCJtb2RlLXN1YlwiPlNoYXJlZCBTY29yZTwvc3Bhbj5cbiAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgPC9kaXY+XG5cbiAgICAgICAgPGJ1dHRvbiBpZD1cInBsYXktYnRuXCIgY2xhc3M9XCJidG4gYnRuLXByaW1hcnlcIj4ke3N2Z0ljb24oJ3BsYXknLCAyMCl9IFBMQVkgTk9XPC9idXR0b24+XG5cbiAgICAgICAgPGRpdiBjbGFzcz1cIm1lbnUtYWN0aW9uc1wiPlxuICAgICAgICAgIDxidXR0b24gaWQ9XCJvcGVuLXNraW5zLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrXCI+XG4gICAgICAgICAgICAke3N2Z0ljb24oJ3NuYWtlJywgMTYpfSBTa2lucyAoJHtkLnVubG9ja2VkU2tpbnMubGVuZ3RofS8ke1NLSU5TLmxlbmd0aH0pXG4gICAgICAgICAgPC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBpZD1cIm9wZW4tcmV3YXJkcy1idG5cIiBjbGFzcz1cImJ0biBidG4tYW1iZXJcIj5cbiAgICAgICAgICAgICR7c3ZnSWNvbignZ2lmdCcsIDE2KX0gUmV3YXJkc1xuICAgICAgICAgICAgJHtoYXNCYWRnZSA/ICc8c3BhbiBjbGFzcz1cImJhZGdlLWRvdFwiPjwvc3Bhbj4nIDogJyd9XG4gICAgICAgICAgPC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBpZD1cIm9wZW4tcHJvZmlsZS1idG5cIiBjbGFzcz1cImJ0biBidG4tc2FuZFwiPlxuICAgICAgICAgICAgJHtzdmdJY29uKCd0cm9waHknLCAxNil9IFByb2ZpbGVcbiAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8YnV0dG9uIGlkPVwib3Blbi1zZXR0aW5ncy1idG4yXCIgY2xhc3M9XCJidG4gYnRuLWNsYXlcIj5cbiAgICAgICAgICAgICR7c3ZnSWNvbignc2V0dGluZ3MnLCAxNil9IFNldHRpbmdzXG4gICAgICAgICAgPC9idXR0b24+XG4gICAgICAgIDwvZGl2PlxuICAgICAgPC9kaXY+XG4gICAgYDtcblxuICAgIGNvbnN0IG5pY2tJbnB1dCA9IHRoaXMubWVudUVsLnF1ZXJ5U2VsZWN0b3IoJyNuaWNrLWlucHV0JykgYXMgSFRNTElucHV0RWxlbWVudDtcbiAgICBuaWNrSW5wdXQuYWRkRXZlbnRMaXN0ZW5lcignaW5wdXQnLCAoKSA9PiB7XG4gICAgICBjb25zdCB2YWwgPSBuaWNrSW5wdXQudmFsdWUudHJpbSgpLnNsaWNlKDAsIDE2KTtcbiAgICAgIHRoaXMuc2F2ZS5kYXRhLm5pY2tuYW1lID0gdmFsIHx8ICdXaWxkU2VycGVudCc7XG4gICAgfSk7XG4gICAgbmlja0lucHV0LmFkZEV2ZW50TGlzdGVuZXIoJ2JsdXInLCAoKSA9PiB2b2lkIHRoaXMuc2F2ZS5wZXJzaXN0KCkpO1xuXG4gICAgdGhpcy5tZW51RWwucXVlcnlTZWxlY3RvcignI21lbnUtbXV0ZS1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgICBjb25zdCBtdXRlZCA9IHRoaXMuc291bmQudG9nZ2xlTXV0ZSgpO1xuICAgICAgdGhpcy5zYXZlLmRhdGEuc2V0dGluZ3MubXV0ZWQgPSBtdXRlZDtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMuc3luY011dGVJY29ucygpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tZW51RWwucXVlcnlTZWxlY3RvcignI29wZW4tc2V0dGluZ3MtYnRuMicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQudW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB0aGlzLm9wZW5TZXR0aW5nc01vZGFsKCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1lbnVFbC5xdWVyeVNlbGVjdG9yQWxsKCcubW9kZS1idG4nKS5mb3JFYWNoKChidG4pID0+IHtcbiAgICAgIGJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5zb3VuZC51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgICB0aGlzLnNlbGVjdGVkTW9kZSA9IChidG4gYXMgSFRNTEVsZW1lbnQpLmRhdGFzZXQubW9kZSBhcyBHYW1lTW9kZTtcbiAgICAgICAgdGhpcy5yZWZyZXNoTWVudSgpO1xuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1lbnVFbC5xdWVyeVNlbGVjdG9yKCcjcGxheS1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgY29uc3QgdmFsID0gbmlja0lucHV0LnZhbHVlLnRyaW0oKS5zbGljZSgwLCAxNik7XG4gICAgICBpZiAodmFsKSB0aGlzLnNhdmUuZGF0YS5uaWNrbmFtZSA9IHZhbDtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMuZ2FtZS5zdGFydFJ1bih0aGlzLnNlbGVjdGVkTW9kZSk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1lbnVFbC5xdWVyeVNlbGVjdG9yKCcjb3Blbi1za2lucy1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgdGhpcy5vcGVuU2tpbnNNb2RhbCgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tZW51RWwucXVlcnlTZWxlY3RvcignI29wZW4tcmV3YXJkcy1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgdGhpcy5vcGVuUmV3YXJkc01vZGFsKCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1lbnVFbC5xdWVyeVNlbGVjdG9yKCcjb3Blbi1wcm9maWxlLWJ0bicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQudW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB0aGlzLm9wZW5Qcm9maWxlTW9kYWwoKTtcbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgb3BlblNraW5zTW9kYWwoKTogdm9pZCB7XG4gICAgY29uc3QgZCA9IHRoaXMuc2F2ZS5kYXRhO1xuICAgIHRoaXMubW9kYWxIb3N0RWwuY2xhc3NMaXN0LnJlbW92ZSgnaGlkZGVuJyk7XG4gICAgdGhpcy5tb2RhbEhvc3RFbC5pbm5lckhUTUwgPSBgXG4gICAgICA8ZGl2IGNsYXNzPVwicGFuZWwgbW9kYWwtY2FyZFwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtaGVhZGVyXCI+XG4gICAgICAgICAgPGgyIGNsYXNzPVwibW9kYWwtdGl0bGVcIj4ke3N2Z0ljb24oJ3NuYWtlJywgMjIpfSBSZWFsIFNuYWtlIFNwZWNpZXM8L2gyPlxuICAgICAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2dhcDoxMHB4XCI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cImNvaW4tdGFnXCI+JHtzdmdJY29uKCdjb2luJywgMTYpfSAke2QuY29pbnN9PC9zcGFuPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImNsb3NlLW1vZGFsLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7c3ZnSWNvbignY2xvc2UnLCAxNCl9IENsb3NlPC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIDwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtYm9keVwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJza2lucy1ncmlkXCI+XG4gICAgICAgICAgICAke1NLSU5TLm1hcCgocykgPT4ge1xuICAgICAgICAgICAgICBjb25zdCBpc1VubG9ja2VkID0gZC51bmxvY2tlZFNraW5zLmluY2x1ZGVzKHMuaWQpO1xuICAgICAgICAgICAgICBjb25zdCBpc1NlbGVjdGVkID0gZC5zZWxlY3RlZFNraW5JZCA9PT0gcy5pZDtcbiAgICAgICAgICAgICAgY29uc3QgcHJldmlld1VybCA9IHRoaXMuZ2FtZS5yZW5kZXJlci50ZXh0dXJlcy5nZXRTa2luVGV4dHVyZShzLmlkKS5wcmV2aWV3VXJsO1xuICAgICAgICAgICAgICBsZXQgc3RhdHVzVGV4dCA9IGlzU2VsZWN0ZWQgPyAnRXF1aXBwZWQnIDogJ1VubG9ja2VkJztcbiAgICAgICAgICAgICAgaWYgKCFpc1VubG9ja2VkKSB7XG4gICAgICAgICAgICAgICAgaWYgKHMudW5sb2NrVHlwZSA9PT0gJ2NvaW5zJykgc3RhdHVzVGV4dCA9IGAke3MudW5sb2NrVmFsdWV9IENvaW5zYDtcbiAgICAgICAgICAgICAgICBlbHNlIGlmIChzLnVubG9ja1R5cGUgPT09ICdsZXZlbCcpIHN0YXR1c1RleHQgPSBgUmVhY2ggTFZMICR7cy51bmxvY2tWYWx1ZX1gO1xuICAgICAgICAgICAgICAgIGVsc2UgaWYgKHMudW5sb2NrVHlwZSA9PT0gJ21pc3Npb24nKSBzdGF0dXNUZXh0ID0gYENvbXBsZXRlICR7cy51bmxvY2tWYWx1ZX0gTWlzc2lvbnNgO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgIHJldHVybiBgXG4gICAgICAgICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cInNraW4tY2FyZCAke2lzU2VsZWN0ZWQgPyAnc2VsZWN0ZWQnIDogJyd9ICR7IWlzVW5sb2NrZWQgPyAnbG9ja2VkJyA6ICcnfVwiIGRhdGEtc2tpbj1cIiR7cy5pZH1cIj5cbiAgICAgICAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwicmFyaXR5LXRhZ1wiIHN0eWxlPVwiYmFja2dyb3VuZDoke1JBUklUWV9DT0xPUlNbcy5yYXJpdHldfVwiPiR7cy5yYXJpdHl9PC9zcGFuPlxuICAgICAgICAgICAgICAgICAgPGltZyBjbGFzcz1cInNraW4tcHJldmlldy1pbWdcIiBzcmM9XCIke3ByZXZpZXdVcmx9XCIgYWx0PVwiJHtzLm5hbWV9XCIgLz5cbiAgICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJza2luLW5hbWVcIj4ke3MubmFtZX08L2Rpdj5cbiAgICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJza2luLWRlc2NcIj4ke3MuZGVzY3JpcHRpb259PC9kaXY+XG4gICAgICAgICAgICAgICAgICA8ZGl2IGNsYXNzPVwic2tpbi1tZXRhXCI+JHshaXNVbmxvY2tlZCA/IHN2Z0ljb24oJ2xvY2snLCAxMikgKyAnICcgOiBpc1NlbGVjdGVkID8gc3ZnSWNvbignY2hlY2snLCAxMikgKyAnICcgOiAnJ30ke3N0YXR1c1RleHR9PC9kaXY+XG4gICAgICAgICAgICAgICAgPC9idXR0b24+XG4gICAgICAgICAgICAgIGA7XG4gICAgICAgICAgICB9KS5qb2luKCcnKX1cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG4gICAgICA8L2Rpdj5cbiAgICBgO1xuXG4gICAgdGhpcy5tb2RhbEhvc3RFbC5xdWVyeVNlbGVjdG9yKCcjY2xvc2UtbW9kYWwtYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHRoaXMuY2xvc2VNb2RhbCgpO1xuICAgICAgdGhpcy5yZWZyZXNoTWVudSgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tb2RhbEhvc3RFbC5xdWVyeVNlbGVjdG9yQWxsKCcuc2tpbi1jYXJkJykuZm9yRWFjaCgoY2FyZCkgPT4ge1xuICAgICAgY2FyZC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgY29uc3QgaWQgPSAoY2FyZCBhcyBIVE1MRWxlbWVudCkuZGF0YXNldC5za2luITtcbiAgICAgICAgY29uc3QgdW5sb2NrZWQgPSB0aGlzLnNhdmUuZGF0YS51bmxvY2tlZFNraW5zLmluY2x1ZGVzKGlkKTtcbiAgICAgICAgaWYgKHVubG9ja2VkKSB7XG4gICAgICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgICAgICB0aGlzLnNhdmUuZGF0YS5zZWxlY3RlZFNraW5JZCA9IGlkO1xuICAgICAgICAgIHRoaXMuZ2FtZS50cmlnZ2VyU2tpbkNoYW5nZUVmZmVjdCgpO1xuICAgICAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgICAgICB0aGlzLm9wZW5Ta2luc01vZGFsKCk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgY29uc3QgYm91Z2h0ID0gdGhpcy5zYXZlLmJ1eVNraW4oaWQpO1xuICAgICAgICAgIGlmIChib3VnaHQpIHtcbiAgICAgICAgICAgIHRoaXMuc291bmQucGxheVBvd2VyVXAoKTtcbiAgICAgICAgICAgIHRoaXMuZ2FtZS50cmlnZ2VyU2tpbkNoYW5nZUVmZmVjdCgpO1xuICAgICAgICAgICAgdGhpcy5vcGVuU2tpbnNNb2RhbCgpO1xuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfSk7XG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIG9wZW5SZXdhcmRzTW9kYWwoKTogdm9pZCB7XG4gICAgY29uc3QgZCA9IHRoaXMuc2F2ZS5kYXRhO1xuICAgIGNvbnN0IGNhbkNsYWltRGFpbHkgPSB0aGlzLnNhdmUuY2FuQ2xhaW1EYWlseSgpO1xuICAgIGNvbnN0IHRvZGF5SWR4ID0gZC5kYWlseVN0cmVhayAlIERBSUxZX1JFV0FSRFMubGVuZ3RoO1xuICAgIGNvbnN0IHNwaW5zTGVmdCA9IHRoaXMuc2F2ZS5zcGluc1JlbWFpbmluZ1RvZGF5KCk7XG5cbiAgICBsZXQgdGFiQm9keSA9ICcnO1xuICAgIGlmICh0aGlzLnJld2FyZHNUYWIgPT09ICdkYWlseScpIHtcbiAgICAgIHRhYkJvZHkgPSBgXG4gICAgICAgIDxkaXYgY2xhc3M9XCJ3b29kLXNlY3Rpb25cIj5cbiAgICAgICAgICA8ZGl2IHN0eWxlPVwiZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtqdXN0aWZ5LWNvbnRlbnQ6c3BhY2UtYmV0d2VlbjtnYXA6MTBweDtmbGV4LXdyYXA6d3JhcFwiPlxuICAgICAgICAgICAgPGg0PkRhaWx5IExvZ2luIFJld2FyZHM8L2g0PlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImNsYWltLWRhaWx5LWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1zbSAke2NhbkNsYWltRGFpbHkgPyAnYnRuLWFtYmVyJyA6ICdidG4tc2FuZCd9XCIgJHtjYW5DbGFpbURhaWx5ID8gJycgOiAnZGlzYWJsZWQnfT5cbiAgICAgICAgICAgICAgJHtjYW5DbGFpbURhaWx5ID8gYENsYWltICske0RBSUxZX1JFV0FSRFNbdG9kYXlJZHhdfSBDb2luc2AgOiAnQ2xhaW1lZCBUb2RheSd9XG4gICAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiZGFpbHktc3RyaXBcIj5cbiAgICAgICAgICAgICR7REFJTFlfUkVXQVJEUy5tYXAoKGFtdCwgaWR4KSA9PiB7XG4gICAgICAgICAgICAgIGNvbnN0IGlzUGFzdCA9IGlkeCA8IHRvZGF5SWR4O1xuICAgICAgICAgICAgICBjb25zdCBpc1RvZGF5ID0gaWR4ID09PSB0b2RheUlkeCAmJiBjYW5DbGFpbURhaWx5O1xuICAgICAgICAgICAgICByZXR1cm4gYDxkaXYgY2xhc3M9XCJkYXktYm94ICR7aXNQYXN0ID8gJ2NsYWltZWQnIDogJyd9ICR7aXNUb2RheSA/ICd0b2RheScgOiAnJ31cIj5cbiAgICAgICAgICAgICAgICA8ZGl2PkRheSAke2lkeCArIDF9PC9kaXY+XG4gICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cIm1hcmdpbi10b3A6M3B4O2NvbG9yOnZhcigtLWZvcmVzdClcIj4rJHthbXR9PC9kaXY+XG4gICAgICAgICAgICAgIDwvZGl2PmA7XG4gICAgICAgICAgICB9KS5qb2luKCcnKX1cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG4gICAgICBgO1xuICAgIH0gZWxzZSBpZiAodGhpcy5yZXdhcmRzVGFiID09PSAnd2hlZWwnKSB7XG4gICAgICB0YWJCb2R5ID0gYFxuICAgICAgICA8ZGl2IGNsYXNzPVwid29vZC1zZWN0aW9uXCI+XG4gICAgICAgICAgPGg0PkRhaWx5IFNwaW4gV2hlZWwgKCR7c3BpbnNMZWZ0fSBmcmVlIHNwaW5zIGxlZnQgdG9kYXkpPC9oND5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwid2hlZWwtd3JhcFwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cIndoZWVsLXBvaW50ZXJcIj48L2Rpdj5cbiAgICAgICAgICAgIDxjYW52YXMgaWQ9XCJzcGluLXdoZWVsLWNhbnZhc1wiIHdpZHRoPVwiMjIwXCIgaGVpZ2h0PVwiMjIwXCIgc3R5bGU9XCJib3JkZXItcmFkaXVzOjUwJTtib3JkZXI6M3B4IHNvbGlkIHZhcigtLWJhcmspXCI+PC9jYW52YXM+XG4gICAgICAgICAgICA8ZGl2IGlkPVwid2hlZWwtcmVzdWx0XCIgc3R5bGU9XCJmb250LWZhbWlseTp2YXIoLS1mb250LWRpc3BsYXkpO2ZvbnQtc2l6ZToxNXB4O21pbi1oZWlnaHQ6MjBweDtjb2xvcjp2YXIoLS1mb3Jlc3QpXCI+JHt0aGlzLndoZWVsUmVzdWx0VGV4dH08L2Rpdj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJzcGluLXdoZWVsLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1hbWJlclwiICR7c3BpbnNMZWZ0ID4gMCAmJiAhdGhpcy53aGVlbFNwaW5uaW5nID8gJycgOiAnZGlzYWJsZWQnfT5cbiAgICAgICAgICAgICAgJHtzdmdJY29uKCd3aGVlbCcsIDE2KX0gJHtzcGluc0xlZnQgPiAwID8gJ1NQSU4gV0hFRUwnIDogJ0NvbWUgQmFjayBUb21vcnJvdyd9XG4gICAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG4gICAgICBgO1xuICAgIH0gZWxzZSBpZiAodGhpcy5yZXdhcmRzVGFiID09PSAnbWlzc2lvbnMnKSB7XG4gICAgICB0YWJCb2R5ID0gYFxuICAgICAgICA8ZGl2IGNsYXNzPVwid29vZC1zZWN0aW9uXCI+XG4gICAgICAgICAgPGg0PldpbGRlcm5lc3MgTWlzc2lvbnM8L2g0PlxuICAgICAgICAgICR7TUlTU0lPTlMubWFwKChkZWYpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IHAgPSBkLm1pc3Npb25zLmZpbmQoKG0pID0+IG0uaWQgPT09IGRlZi5pZCkgPz8geyBpZDogZGVmLmlkLCBwcm9ncmVzczogMCwgY2xhaW1lZDogZmFsc2UgfTtcbiAgICAgICAgICAgIGNvbnN0IHBjdCA9IE1hdGgubWluKDEwMCwgTWF0aC5yb3VuZCgocC5wcm9ncmVzcyAvIGRlZi50YXJnZXQpICogMTAwKSk7XG4gICAgICAgICAgICBjb25zdCByZWFkeSA9ICFwLmNsYWltZWQgJiYgcC5wcm9ncmVzcyA+PSBkZWYudGFyZ2V0O1xuICAgICAgICAgICAgcmV0dXJuIGBcbiAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cIm1pc3Npb24tcm93XCI+XG4gICAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cIm1pc3Npb24taW5mb1wiPlxuICAgICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cImZvbnQtc2l6ZToxM3B4O2ZvbnQtd2VpZ2h0OjcwMFwiPiR7ZGVmLnRpdGxlfTwvZGl2PlxuICAgICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cImZvbnQtc2l6ZToxMXB4O2NvbG9yOnZhcigtLWNsYXkpXCI+JHtNYXRoLm1pbihwLnByb2dyZXNzLCBkZWYudGFyZ2V0KX0gLyAke2RlZi50YXJnZXR9IHwgKyR7ZGVmLnJld2FyZENvaW5zfSBDb2lucyAmICske2RlZi5yZXdhcmRYcH0gWFA8L2Rpdj5cbiAgICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJtaXNzaW9uLWJhclwiPjxkaXYgY2xhc3M9XCJtaXNzaW9uLWZpbGxcIiBzdHlsZT1cIndpZHRoOiR7cGN0fSVcIj48L2Rpdj48L2Rpdj5cbiAgICAgICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwiYnRuIGJ0bi1zbSBtaXNzaW9uLWNsYWltLWJ0biAke3JlYWR5ID8gJ2J0bi1hbWJlcicgOiAnYnRuLXNhbmQnfVwiIGRhdGEtbWlkPVwiJHtkZWYuaWR9XCIgJHtyZWFkeSA/ICcnIDogJ2Rpc2FibGVkJ30+XG4gICAgICAgICAgICAgICAgICAke3AuY2xhaW1lZCA/ICdEb25lJyA6IHJlYWR5ID8gJ0NsYWltJyA6IGAke3BjdH0lYH1cbiAgICAgICAgICAgICAgICA8L2J1dHRvbj5cbiAgICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICBgO1xuICAgICAgICAgIH0pLmpvaW4oJycpfVxuICAgICAgICA8L2Rpdj5cbiAgICAgIGA7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRhYkJvZHkgPSBgXG4gICAgICAgIDxkaXYgY2xhc3M9XCJ3b29kLXNlY3Rpb25cIj5cbiAgICAgICAgICA8ZGl2IHN0eWxlPVwiZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlclwiPlxuICAgICAgICAgICAgPGg0PlNlYXNvbiBQYXNzIChXaWxkbGFuZHMgU2Vhc29uKTwvaDQ+XG4gICAgICAgICAgICA8c3BhbiBzdHlsZT1cImZvbnQtZmFtaWx5OnZhcigtLWZvbnQtZGlzcGxheSk7Zm9udC1zaXplOjEzcHg7Y29sb3I6dmFyKC0tY2xheSlcIj5TZWFzb24gWFA6ICR7ZC5zZWFzb25YcH08L3NwYW4+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgJHtTRUFTT05fUEFTU19USUVSUy5tYXAoKHQpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IHVubG9ja2VkID0gZC5zZWFzb25YcCA+PSB0LnhwUmVxdWlyZWQ7XG4gICAgICAgICAgICBjb25zdCBjbGFpbWVkID0gZC5jbGFpbWVkU2Vhc29uVGllcnMuaW5jbHVkZXModC50aWVyKTtcbiAgICAgICAgICAgIGNvbnN0IHBjdCA9IE1hdGgubWluKDEwMCwgTWF0aC5yb3VuZCgoZC5zZWFzb25YcCAvIHQueHBSZXF1aXJlZCkgKiAxMDApKTtcbiAgICAgICAgICAgIHJldHVybiBgXG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJtaXNzaW9uLXJvd1wiPlxuICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJtaXNzaW9uLWluZm9cIj5cbiAgICAgICAgICAgICAgICAgIDxkaXYgc3R5bGU9XCJmb250LXNpemU6MTNweDtmb250LXdlaWdodDo3MDBcIj5UaWVyICR7dC50aWVyfTogJHt0LmxhYmVsfTwvZGl2PlxuICAgICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cImZvbnQtc2l6ZToxMXB4O2NvbG9yOnZhcigtLWNsYXkpXCI+UmVxdWlyZXMgJHt0LnhwUmVxdWlyZWR9IFNlYXNvbiBYUDwvZGl2PlxuICAgICAgICAgICAgICAgICAgPGRpdiBjbGFzcz1cIm1pc3Npb24tYmFyXCI+PGRpdiBjbGFzcz1cIm1pc3Npb24tZmlsbFwiIHN0eWxlPVwid2lkdGg6JHtwY3R9JVwiPjwvZGl2PjwvZGl2PlxuICAgICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJidG4gYnRuLXNtIHBhc3MtY2xhaW0tYnRuICR7dW5sb2NrZWQgJiYgIWNsYWltZWQgPyAnYnRuLWFtYmVyJyA6ICdidG4tc2FuZCd9XCIgZGF0YS10aWVyPVwiJHt0LnRpZXJ9XCIgJHt1bmxvY2tlZCAmJiAhY2xhaW1lZCA/ICcnIDogJ2Rpc2FibGVkJ30+XG4gICAgICAgICAgICAgICAgICAke2NsYWltZWQgPyAnQ2xhaW1lZCcgOiB1bmxvY2tlZCA/ICdDbGFpbScgOiBgJHtwY3R9JWB9XG4gICAgICAgICAgICAgICAgPC9idXR0b24+XG4gICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgYDtcbiAgICAgICAgICB9KS5qb2luKCcnKX1cbiAgICAgICAgPC9kaXY+XG4gICAgICBgO1xuICAgIH1cblxuICAgIHRoaXMubW9kYWxIb3N0RWwuY2xhc3NMaXN0LnJlbW92ZSgnaGlkZGVuJyk7XG4gICAgdGhpcy5tb2RhbEhvc3RFbC5pbm5lckhUTUwgPSBgXG4gICAgICA8ZGl2IGNsYXNzPVwicGFuZWwgbW9kYWwtY2FyZFwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtaGVhZGVyXCI+XG4gICAgICAgICAgPGgyIGNsYXNzPVwibW9kYWwtdGl0bGVcIj4ke3N2Z0ljb24oJ2dpZnQnLCAyMil9IFJld2FyZHMgJiBTZWFzb24gUGFzczwvaDI+XG4gICAgICAgICAgPGRpdiBzdHlsZT1cImRpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7Z2FwOjEwcHhcIj5cbiAgICAgICAgICAgIDxzcGFuIGNsYXNzPVwiY29pbi10YWdcIj4ke3N2Z0ljb24oJ2NvaW4nLCAxNil9ICR7ZC5jb2luc308L3NwYW4+XG4gICAgICAgICAgICA8YnV0dG9uIGlkPVwiY2xvc2UtbW9kYWwtYnRuXCIgY2xhc3M9XCJidG4gYnRuLWJhcmsgYnRuLXNtXCI+JHtzdmdJY29uKCdjbG9zZScsIDE0KX0gQ2xvc2U8L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJ0YWItcm93XCI+XG4gICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cInRhYi1idG4gJHt0aGlzLnJld2FyZHNUYWIgPT09ICdkYWlseScgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtcnRhYj1cImRhaWx5XCI+RGFpbHkgTG9naW48L2J1dHRvbj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwidGFiLWJ0biAke3RoaXMucmV3YXJkc1RhYiA9PT0gJ3doZWVsJyA/ICdhY3RpdmUnIDogJyd9XCIgZGF0YS1ydGFiPVwid2hlZWxcIj5TcGluIFdoZWVsPC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBjbGFzcz1cInRhYi1idG4gJHt0aGlzLnJld2FyZHNUYWIgPT09ICdtaXNzaW9ucycgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtcnRhYj1cIm1pc3Npb25zXCI+TWlzc2lvbnM8L2J1dHRvbj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwidGFiLWJ0biAke3RoaXMucmV3YXJkc1RhYiA9PT0gJ3Bhc3MnID8gJ2FjdGl2ZScgOiAnJ31cIiBkYXRhLXJ0YWI9XCJwYXNzXCI+U2Vhc29uIFBhc3M8L2J1dHRvbj5cbiAgICAgICAgPC9kaXY+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1ib2R5XCI+JHt0YWJCb2R5fTwvZGl2PlxuICAgICAgPC9kaXY+XG4gICAgYDtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI2Nsb3NlLW1vZGFsLWJ0bicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB0aGlzLmNsb3NlTW9kYWwoKTtcbiAgICAgIHRoaXMucmVmcmVzaE1lbnUoKTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvckFsbCgnW2RhdGEtcnRhYl0nKS5mb3JFYWNoKChidG4pID0+IHtcbiAgICAgIGJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgICAgdGhpcy5yZXdhcmRzVGFiID0gKGJ0biBhcyBIVE1MRWxlbWVudCkuZGF0YXNldC5ydGFiIGFzIHR5cGVvZiB0aGlzLnJld2FyZHNUYWI7XG4gICAgICAgIHRoaXMub3BlblJld2FyZHNNb2RhbCgpO1xuICAgICAgfSk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1vZGFsSG9zdEVsLnF1ZXJ5U2VsZWN0b3IoJyNjbGFpbS1kYWlseS1idG4nKT8uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICBpZiAodGhpcy5zYXZlLmNsYWltRGFpbHkoKSkge1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlQb3dlclVwKCk7XG4gICAgICAgIHRoaXMub3BlblJld2FyZHNNb2RhbCgpO1xuICAgICAgfVxuICAgIH0pO1xuXG4gICAgdGhpcy5tb2RhbEhvc3RFbC5xdWVyeVNlbGVjdG9yQWxsKCcubWlzc2lvbi1jbGFpbS1idG4nKS5mb3JFYWNoKChidG4pID0+IHtcbiAgICAgIGJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgY29uc3QgbWlkID0gKGJ0biBhcyBIVE1MRWxlbWVudCkuZGF0YXNldC5taWQhO1xuICAgICAgICBpZiAodGhpcy5zYXZlLmNsYWltTWlzc2lvbihtaWQpKSB7XG4gICAgICAgICAgdGhpcy5zb3VuZC5wbGF5UG93ZXJVcCgpO1xuICAgICAgICAgIHRoaXMub3BlblJld2FyZHNNb2RhbCgpO1xuICAgICAgICB9XG4gICAgICB9KTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvckFsbCgnLnBhc3MtY2xhaW0tYnRuJykuZm9yRWFjaCgoYnRuKSA9PiB7XG4gICAgICBidG4uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgIGNvbnN0IHRpZXIgPSBOdW1iZXIoKGJ0biBhcyBIVE1MRWxlbWVudCkuZGF0YXNldC50aWVyKTtcbiAgICAgICAgaWYgKHRoaXMuc2F2ZS5jbGFpbVNlYXNvblRpZXIodGllcikpIHtcbiAgICAgICAgICB0aGlzLnNvdW5kLnBsYXlQb3dlclVwKCk7XG4gICAgICAgICAgdGhpcy5vcGVuUmV3YXJkc01vZGFsKCk7XG4gICAgICAgIH1cbiAgICAgIH0pO1xuICAgIH0pO1xuXG4gICAgaWYgKHRoaXMucmV3YXJkc1RhYiA9PT0gJ3doZWVsJykge1xuICAgICAgdGhpcy5kcmF3V2hlZWxDYW52YXModGhpcy53aGVlbEFuZ2xlKTtcbiAgICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3NwaW4td2hlZWwtYnRuJyk/LmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICBpZiAodGhpcy53aGVlbFNwaW5uaW5nKSByZXR1cm47XG4gICAgICAgIGNvbnN0IHJlcyA9IHRoaXMuc2F2ZS5zcGluV2hlZWwoKTtcbiAgICAgICAgaWYgKCFyZXMpIHJldHVybjtcbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgICAgdGhpcy53aGVlbFNwaW5uaW5nID0gdHJ1ZTtcbiAgICAgICAgdGhpcy53aGVlbFJlc3VsdFRleHQgPSAnU3Bpbm5pbmcuLi4nO1xuICAgICAgICBjb25zdCByZXNFbCA9IHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3doZWVsLXJlc3VsdCcpO1xuICAgICAgICBpZiAocmVzRWwpIHJlc0VsLnRleHRDb250ZW50ID0gJ1NwaW5uaW5nLi4uJztcblxuICAgICAgICBjb25zdCBzbGljZUFyYyA9IChNYXRoLlBJICogMikgLyBTUElOX1dIRUVMX1NMSUNFUy5sZW5ndGg7XG4gICAgICAgIC8vIFBvaW50ZXIgaXMgYXQgdG9wICgtUEkvMilcbiAgICAgICAgY29uc3QgdGFyZ2V0QW5nbGUgPVxuICAgICAgICAgIHRoaXMud2hlZWxBbmdsZSArIE1hdGguUEkgKiA4IC0gKCh0aGlzLndoZWVsQW5nbGUgKyByZXMuc2xpY2VJbmRleCAqIHNsaWNlQXJjICsgc2xpY2VBcmMgKiAwLjUgKyBNYXRoLlBJICogMC41KSAlIChNYXRoLlBJICogMikpO1xuICAgICAgICBjb25zdCBzdGFydEFuZ2xlID0gdGhpcy53aGVlbEFuZ2xlO1xuICAgICAgICBjb25zdCBzdGFydFRpbWUgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICAgICAgY29uc3QgZHVyYXRpb24gPSAyMjAwO1xuXG4gICAgICAgIGNvbnN0IGFuaW1hdGVTcGluID0gKG5vdzogbnVtYmVyKSA9PiB7XG4gICAgICAgICAgY29uc3QgdCA9IE1hdGgubWluKDEsIChub3cgLSBzdGFydFRpbWUpIC8gZHVyYXRpb24pO1xuICAgICAgICAgIGNvbnN0IGVhc2UgPSAxIC0gTWF0aC5wb3coMSAtIHQsIDMpO1xuICAgICAgICAgIHRoaXMud2hlZWxBbmdsZSA9IHN0YXJ0QW5nbGUgKyAodGFyZ2V0QW5nbGUgLSBzdGFydEFuZ2xlKSAqIGVhc2U7XG4gICAgICAgICAgdGhpcy5kcmF3V2hlZWxDYW52YXModGhpcy53aGVlbEFuZ2xlKTtcbiAgICAgICAgICBpZiAodCA8IDEpIHtcbiAgICAgICAgICAgIHJlcXVlc3RBbmltYXRpb25GcmFtZShhbmltYXRlU3Bpbik7XG4gICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIHRoaXMud2hlZWxTcGlubmluZyA9IGZhbHNlO1xuICAgICAgICAgICAgdGhpcy53aGVlbFJlc3VsdFRleHQgPSBgV29uICR7cmVzLmxhYmVsfSFgO1xuICAgICAgICAgICAgdGhpcy5zb3VuZC5wbGF5UG93ZXJVcCgpO1xuICAgICAgICAgICAgdGhpcy5vcGVuUmV3YXJkc01vZGFsKCk7XG4gICAgICAgICAgfVxuICAgICAgICB9O1xuICAgICAgICByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoYW5pbWF0ZVNwaW4pO1xuICAgICAgfSk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBkcmF3V2hlZWxDYW52YXMoYW5nbGU6IG51bWJlcik6IHZvaWQge1xuICAgIGNvbnN0IGNhbnZhcyA9IHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3NwaW4td2hlZWwtY2FudmFzJykgYXMgSFRNTENhbnZhc0VsZW1lbnQgfCBudWxsO1xuICAgIGlmICghY2FudmFzKSByZXR1cm47XG4gICAgY29uc3QgY3R4ID0gY2FudmFzLmdldENvbnRleHQoJzJkJykhO1xuICAgIGNvbnN0IGN4ID0gY2FudmFzLndpZHRoICogMC41O1xuICAgIGNvbnN0IGN5ID0gY2FudmFzLmhlaWdodCAqIDAuNTtcbiAgICBjb25zdCByID0gY3ggLSA0O1xuICAgIGNvbnN0IG4gPSBTUElOX1dIRUVMX1NMSUNFUy5sZW5ndGg7XG4gICAgY29uc3QgYXJjID0gKE1hdGguUEkgKiAyKSAvIG47XG5cbiAgICBjdHguY2xlYXJSZWN0KDAsIDAsIGNhbnZhcy53aWR0aCwgY2FudmFzLmhlaWdodCk7XG4gICAgY3R4LnNhdmUoKTtcbiAgICBjdHgudHJhbnNsYXRlKGN4LCBjeSk7XG4gICAgY3R4LnJvdGF0ZShhbmdsZSk7XG5cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IG47IGkrKykge1xuICAgICAgY29uc3QgcyA9IFNQSU5fV0hFRUxfU0xJQ0VTW2ldO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4Lm1vdmVUbygwLCAwKTtcbiAgICAgIGN0eC5hcmMoMCwgMCwgciwgaSAqIGFyYywgKGkgKyAxKSAqIGFyYyk7XG4gICAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgICBjdHguZmlsbFN0eWxlID0gcy5jb2xvcjtcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSBQQUxFVFRFLmJhcmtCcm93bjtcbiAgICAgIGN0eC5saW5lV2lkdGggPSAyO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuXG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4LnJvdGF0ZShpICogYXJjICsgYXJjICogMC41KTtcbiAgICAgIGN0eC5maWxsU3R5bGUgPSBQQUxFVFRFLmJvbmVXaGl0ZTtcbiAgICAgIGN0eC5mb250ID0gJzcwMCAxMXB4IFZhcmVsYVJvdW5kLCBzYW5zLXNlcmlmJztcbiAgICAgIGN0eC50ZXh0QWxpZ24gPSAncmlnaHQnO1xuICAgICAgY3R4LnRleHRCYXNlbGluZSA9ICdtaWRkbGUnO1xuICAgICAgY3R4LmZpbGxUZXh0KHMubGFiZWwsIHIgLSAxMiwgMCk7XG4gICAgICBjdHgucmVzdG9yZSgpO1xuICAgIH1cblxuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKDAsIDAsIDE4LCAwLCBNYXRoLlBJICogMik7XG4gICAgY3R4LmZpbGxTdHlsZSA9IFBBTEVUVEUuYm9uZVdoaXRlO1xuICAgIGN0eC5maWxsKCk7XG4gICAgY3R4LnN0cm9rZVN0eWxlID0gUEFMRVRURS5iYXJrQnJvd247XG4gICAgY3R4LmxpbmVXaWR0aCA9IDM7XG4gICAgY3R4LnN0cm9rZSgpO1xuICAgIGN0eC5yZXN0b3JlKCk7XG4gIH1cblxuICBwcml2YXRlIG9wZW5Qcm9maWxlTW9kYWwoKTogdm9pZCB7XG4gICAgY29uc3QgZCA9IHRoaXMuc2F2ZS5kYXRhO1xuICAgIGNvbnN0IGZhdlNraW4gPSBnZXRTa2luQnlJZCh0aGlzLnNhdmUuZ2V0RmF2b3JpdGVTa2luSWQoKSk7XG5cbiAgICBsZXQgYm9keUh0bWwgPSAnJztcbiAgICBpZiAodGhpcy5wcm9maWxlVGFiID09PSAnc3RhdHMnKSB7XG4gICAgICBib2R5SHRtbCA9IGBcbiAgICAgICAgPGRpdiBjbGFzcz1cIndvb2Qtc2VjdGlvblwiPlxuICAgICAgICAgIDxoND5IdW50ZXIgUHJvZmlsZTogJHt0aGlzLmVzY2FwZUh0bWwoZC5uaWNrbmFtZSl9PC9oND5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiZ28tc3RhdHMtZ3JpZFwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImdvLXN0YXRcIj48ZGl2IGNsYXNzPVwibGFiZWxcIj5Ub3RhbCBLaWxsczwvZGl2PjxkaXYgY2xhc3M9XCJ2YWxcIj4ke2QudG90YWxLaWxsc308L2Rpdj48L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJnby1zdGF0XCI+PGRpdiBjbGFzcz1cImxhYmVsXCI+TG9uZ2VzdCBMZW5ndGg8L2Rpdj48ZGl2IGNsYXNzPVwidmFsXCI+JHtkLmxvbmdlc3RMZW5ndGh9PC9kaXY+PC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiZ28tc3RhdFwiPjxkaXYgY2xhc3M9XCJsYWJlbFwiPkJlc3QgU2NvcmU8L2Rpdj48ZGl2IGNsYXNzPVwidmFsXCI+JHtkLmJlc3RTY29yZX08L2Rpdj48L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJnby1zdGF0XCI+PGRpdiBjbGFzcz1cImxhYmVsXCI+RmF2b3JpdGUgU3BlY2llczwvZGl2PjxkaXYgY2xhc3M9XCJ2YWxcIiBzdHlsZT1cImZvbnQtc2l6ZToxNXB4XCI+JHtmYXZTa2luLm5hbWV9PC9kaXY+PC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiZ28tc3RhdFwiPjxkaXYgY2xhc3M9XCJsYWJlbFwiPkJvc3NlcyBTbGFpbjwvZGl2PjxkaXYgY2xhc3M9XCJ2YWxcIj4ke2QuYm9zc0tpbGxzfTwvZGl2PjwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImdvLXN0YXRcIj48ZGl2IGNsYXNzPVwibGFiZWxcIj5Ta2lucyBTaGVkPC9kaXY+PGRpdiBjbGFzcz1cInZhbFwiPiR7ZC5zaGVkQ291bnR9PC9kaXY+PC9kaXY+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIDwvZGl2PlxuICAgICAgYDtcbiAgICB9IGVsc2UgaWYgKHRoaXMucHJvZmlsZVRhYiA9PT0gJ2FjaGlldmVtZW50cycpIHtcbiAgICAgIGJvZHlIdG1sID0gYFxuICAgICAgICA8ZGl2IGNsYXNzPVwid29vZC1zZWN0aW9uXCI+XG4gICAgICAgICAgPGg0PkFjaGlldmVtZW50cyAoJHtkLmFjaGlldmVtZW50cy5sZW5ndGh9LyR7QUNISUVWRU1FTlRTLmxlbmd0aH0pPC9oND5cbiAgICAgICAgICAke0FDSElFVkVNRU5UUy5tYXAoKGEpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGRvbmUgPSBkLmFjaGlldmVtZW50cy5pbmNsdWRlcyhhLmlkKTtcbiAgICAgICAgICAgIHJldHVybiBgXG4gICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJtaXNzaW9uLXJvd1wiIHN0eWxlPVwiJHtkb25lID8gJ2JhY2tncm91bmQ6I0VGRTZDRScgOiAnb3BhY2l0eTowLjc1J31cIj5cbiAgICAgICAgICAgICAgICA8ZGl2IHN0eWxlPVwiZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6MTBweFwiPlxuICAgICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cIndpZHRoOjM0cHg7aGVpZ2h0OjM0cHg7Ym9yZGVyLXJhZGl1czo5cHg7YmFja2dyb3VuZDoke2RvbmUgPyAndmFyKC0tbW9zcyknIDogJ3ZhcigtLXNhbmQpJ307Y29sb3I6JHtkb25lID8gJ3ZhcigtLWJvbmUpJyA6ICd2YXIoLS1iYXJrKSd9O2JvcmRlcjoycHggc29saWQgdmFyKC0tYmFyayk7ZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyXCI+XG4gICAgICAgICAgICAgICAgICAgICR7c3ZnSWNvbihhLmljb24gYXMgSWNvbk5hbWUsIDE4KX1cbiAgICAgICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgICAgICAgPGRpdj5cbiAgICAgICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cImZvbnQtd2VpZ2h0OjcwMDtmb250LXNpemU6MTNweFwiPiR7YS50aXRsZX08L2Rpdj5cbiAgICAgICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cImZvbnQtc2l6ZToxMXB4O2NvbG9yOnZhcigtLWNsYXkpXCI+JHthLmRlc2N9PC9kaXY+XG4gICAgICAgICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgICAgICA8c3BhbiBzdHlsZT1cImZvbnQtZmFtaWx5OnZhcigtLWZvbnQtZGlzcGxheSk7Zm9udC1zaXplOjEycHg7Y29sb3I6JHtkb25lID8gJ3ZhcigtLWZvcmVzdCknIDogJ3ZhcigtLWNsYXkpJ31cIj5cbiAgICAgICAgICAgICAgICAgICR7ZG9uZSA/ICdVbmxvY2tlZCcgOiBgKyR7YS5yZXdhcmRDb2luc30gQ29pbnNgfVxuICAgICAgICAgICAgICAgIDwvc3Bhbj5cbiAgICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgICBgO1xuICAgICAgICAgIH0pLmpvaW4oJycpfVxuICAgICAgICA8L2Rpdj5cbiAgICAgIGA7XG4gICAgfSBlbHNlIHtcbiAgICAgIC8vIFNpbXVsYXRlZCBCb3QgTGVhZGVyYm9hcmQgd2l0aCBsb2NhbCBwbGF5ZXIgbWVyZ2VkIGluICgxMDAlIG9mZmxpbmUpXG4gICAgICBjb25zdCBtZXJnZWQgPSBbXG4gICAgICAgIC4uLkdMT0JBTF9MRUFERVJCT0FSRF9QTEFZRVJTLFxuICAgICAgICB7XG4gICAgICAgICAgbmFtZTogZC5uaWNrbmFtZSxcbiAgICAgICAgICBzY29yZTogZC5iZXN0U2NvcmUsXG4gICAgICAgICAga2lsbHM6IGQudG90YWxLaWxscyxcbiAgICAgICAgICBza2luSWQ6IGZhdlNraW4uaWQsXG4gICAgICAgICAgaXNQbGF5ZXI6IHRydWUsXG4gICAgICAgIH0sXG4gICAgICBdLnNvcnQoKGEsIGIpID0+IGIuc2NvcmUgLSBhLnNjb3JlKTtcblxuICAgICAgYm9keUh0bWwgPSBgXG4gICAgICAgIDxkaXYgY2xhc3M9XCJ3b29kLXNlY3Rpb25cIj5cbiAgICAgICAgICA8ZGl2IHN0eWxlPVwiZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6OHB4O2ZsZXgtd3JhcDp3cmFwXCI+XG4gICAgICAgICAgICA8aDQ+U2ltdWxhdGVkIEJvdCBMZWFkZXJib2FyZDwvaDQ+XG4gICAgICAgICAgICA8c3BhbiBzdHlsZT1cImZvbnQtc2l6ZToxMnB4O2ZvbnQtd2VpZ2h0OjcwMDtjb2xvcjp2YXIoLS1jbGF5KVwiPk9mZmxpbmUgQm90cyAmbWlkZG90OyAke2dldFdlZWtseVJlc2V0TGFiZWwoKX08L3NwYW4+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgJHttZXJnZWRcbiAgICAgICAgICAgIC5zbGljZSgwLCAxMilcbiAgICAgICAgICAgIC5tYXAoKGVudHJ5LCBpZHgpID0+IHtcbiAgICAgICAgICAgICAgY29uc3Qgc2sgPSBnZXRTa2luQnlJZChlbnRyeS5za2luSWQpO1xuICAgICAgICAgICAgICByZXR1cm4gYFxuICAgICAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJtaXNzaW9uLXJvd1wiIHN0eWxlPVwiJHtlbnRyeS5pc1BsYXllciA/ICdiYWNrZ3JvdW5kOnZhcigtLWFtYmVyKScgOiAnJ31cIj5cbiAgICAgICAgICAgICAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2dhcDo4cHhcIj5cbiAgICAgICAgICAgICAgICAgICAgPHNwYW4gc3R5bGU9XCJmb250LWZhbWlseTp2YXIoLS1mb250LWRpc3BsYXkpO21pbi13aWR0aDoyNHB4XCI+IyR7aWR4ICsgMX08L3NwYW4+XG4gICAgICAgICAgICAgICAgICAgIDxkaXY+XG4gICAgICAgICAgICAgICAgICAgICAgPGRpdiBzdHlsZT1cImZvbnQtd2VpZ2h0OjcwMDtmb250LXNpemU6MTNweFwiPiR7dGhpcy5lc2NhcGVIdG1sKGVudHJ5Lm5hbWUpfSAke2VudHJ5LmlzUGxheWVyID8gJyhZb3UpJyA6ICcnfTwvZGl2PlxuICAgICAgICAgICAgICAgICAgICAgIDxkaXYgc3R5bGU9XCJmb250LXNpemU6MTFweDtjb2xvcjp2YXIoLS1jbGF5KVwiPiR7c2submFtZX0gfCAke2VudHJ5LmtpbGxzfSBraWxsczwvZGl2PlxuICAgICAgICAgICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgICAgICAgICAgPHNwYW4gc3R5bGU9XCJmb250LWZhbWlseTp2YXIoLS1mb250LWRpc3BsYXkpO2ZvbnQtc2l6ZToxNHB4O2NvbG9yOnZhcigtLWZvcmVzdClcIj4ke2VudHJ5LnNjb3JlfTwvc3Bhbj5cbiAgICAgICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICAgICAgYDtcbiAgICAgICAgICAgIH0pXG4gICAgICAgICAgICAuam9pbignJyl9XG4gICAgICAgIDwvZGl2PlxuICAgICAgYDtcbiAgICB9XG5cbiAgICB0aGlzLm1vZGFsSG9zdEVsLmNsYXNzTGlzdC5yZW1vdmUoJ2hpZGRlbicpO1xuICAgIHRoaXMubW9kYWxIb3N0RWwuaW5uZXJIVE1MID0gYFxuICAgICAgPGRpdiBjbGFzcz1cInBhbmVsIG1vZGFsLWNhcmRcIj5cbiAgICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWhlYWRlclwiPlxuICAgICAgICAgIDxoMiBjbGFzcz1cIm1vZGFsLXRpdGxlXCI+JHtzdmdJY29uKCd0cm9waHknLCAyMil9IFByb2ZpbGUgJiBSYW5raW5nczwvaDI+XG4gICAgICAgICAgPGJ1dHRvbiBpZD1cImNsb3NlLW1vZGFsLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7c3ZnSWNvbignY2xvc2UnLCAxNCl9IENsb3NlPC9idXR0b24+XG4gICAgICAgIDwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwidGFiLXJvd1wiPlxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJ0YWItYnRuICR7dGhpcy5wcm9maWxlVGFiID09PSAnc3RhdHMnID8gJ2FjdGl2ZScgOiAnJ31cIiBkYXRhLXB0YWI9XCJzdGF0c1wiPlByb2ZpbGU8L2J1dHRvbj5cbiAgICAgICAgICA8YnV0dG9uIGNsYXNzPVwidGFiLWJ0biAke3RoaXMucHJvZmlsZVRhYiA9PT0gJ2FjaGlldmVtZW50cycgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtcHRhYj1cImFjaGlldmVtZW50c1wiPkFjaGlldmVtZW50czwvYnV0dG9uPlxuICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJ0YWItYnRuICR7dGhpcy5wcm9maWxlVGFiID09PSAnZ2xvYmFsJyA/ICdhY3RpdmUnIDogJyd9XCIgZGF0YS1wdGFiPVwiZ2xvYmFsXCI+Qm90IFJhbmtpbmdzPC9idXR0b24+XG4gICAgICAgIDwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtYm9keVwiPiR7Ym9keUh0bWx9PC9kaXY+XG4gICAgICA8L2Rpdj5cbiAgICBgO1xuXG4gICAgdGhpcy5tb2RhbEhvc3RFbC5xdWVyeVNlbGVjdG9yKCcjY2xvc2UtbW9kYWwtYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHRoaXMuY2xvc2VNb2RhbCgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tb2RhbEhvc3RFbC5xdWVyeVNlbGVjdG9yQWxsKCdbZGF0YS1wdGFiXScpLmZvckVhY2goKGJ0bikgPT4ge1xuICAgICAgYnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgICB0aGlzLnByb2ZpbGVUYWIgPSAoYnRuIGFzIEhUTUxFbGVtZW50KS5kYXRhc2V0LnB0YWIgYXMgdHlwZW9mIHRoaXMucHJvZmlsZVRhYjtcbiAgICAgICAgdGhpcy5vcGVuUHJvZmlsZU1vZGFsKCk7XG4gICAgICB9KTtcbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgZm9ybWF0UXVhbGl0eUxhYmVsKCk6IHN0cmluZyB7XG4gICAgY29uc3QgcSA9IHRoaXMuc2F2ZS5kYXRhLnNldHRpbmdzLnF1YWxpdHk7XG4gICAgaWYgKHEgPT09ICdhdXRvJykge1xuICAgICAgcmV0dXJuIGBBVVRPICgke3RoaXMuZ2FtZS5lZmZlY3RpdmVRdWFsaXR5LnRvVXBwZXJDYXNlKCl9KWA7XG4gICAgfVxuICAgIHJldHVybiBxLnRvVXBwZXJDYXNlKCk7XG4gIH1cblxuICBwcml2YXRlIG9wZW5TZXR0aW5nc01vZGFsKCk6IHZvaWQge1xuICAgIGNvbnN0IGQgPSB0aGlzLnNhdmUuZGF0YTtcbiAgICBjb25zdCBzID0gZC5zZXR0aW5ncztcbiAgICB0aGlzLm1vZGFsSG9zdEVsLmNsYXNzTGlzdC5yZW1vdmUoJ2hpZGRlbicpO1xuICAgIHRoaXMubW9kYWxIb3N0RWwuaW5uZXJIVE1MID0gYFxuICAgICAgPGRpdiBjbGFzcz1cInBhbmVsIG1vZGFsLWNhcmQgY29tcGFjdFwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtaGVhZGVyXCI+XG4gICAgICAgICAgPGRpdiBzdHlsZT1cImRpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7Z2FwOjhweDtmbGV4LXdyYXA6d3JhcFwiPlxuICAgICAgICAgICAgPGgyIGNsYXNzPVwibW9kYWwtdGl0bGVcIj4ke3N2Z0ljb24oJ3NldHRpbmdzJywgMjIpfSBTZXR0aW5nczwvaDI+XG4gICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm9mZmxpbmUtbW9kZS1ub3RlXCIgYXJpYS1sYWJlbD1cIk9mZmxpbmUgbW9kZVwiPlxuICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cIm9mZmxpbmUtZG90XCIgYXJpYS1oaWRkZW49XCJ0cnVlXCI+PC9zcGFuPlxuICAgICAgICAgICAgICA8c3Bhbj5PZmZsaW5lIG1vZGU8L3NwYW4+XG4gICAgICAgICAgICA8L3NwYW4+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGJ1dHRvbiBpZD1cImNsb3NlLW1vZGFsLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7c3ZnSWNvbignY2xvc2UnLCAxNil9IERvbmU8L2J1dHRvbj5cbiAgICAgICAgPC9kaXY+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1ib2R5XCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cIndvb2Qtc2VjdGlvblwiPlxuICAgICAgICAgICAgPGg0PkJpb21lIEhhYml0YXQ8L2g0PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImJpb21lLXN0cmlwXCI+XG4gICAgICAgICAgICAgICR7QklPTUVTLm1hcChcbiAgICAgICAgICAgICAgICAoYikgPT4gYFxuICAgICAgICAgICAgICAgIDxidXR0b24gY2xhc3M9XCJiaW9tZS1idG4gJHtkLnNlbGVjdGVkQmlvbWUgPT09IGIuaWQgPyAnYWN0aXZlJyA6ICcnfVwiIGRhdGEtYmlvbWU9XCIke2IuaWR9XCI+XG4gICAgICAgICAgICAgICAgICA8c3BhbiBjbGFzcz1cImJpb21lLWRvdFwiIHN0eWxlPVwiYmFja2dyb3VuZDoke2IuZ3JvdW5kQmFzZX1cIj48L3NwYW4+XG4gICAgICAgICAgICAgICAgICA8c3Bhbj4ke2IubmFtZS5zcGxpdCgnICcpWzBdfTwvc3Bhbj5cbiAgICAgICAgICAgICAgICA8L2J1dHRvbj5gXG4gICAgICAgICAgICAgICkuam9pbignJyl9XG4gICAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic2V0dGluZy1yb3dcIj5cbiAgICAgICAgICAgIDxzcGFuPkdyYXBoaWNzIFF1YWxpdHk8L3NwYW4+XG4gICAgICAgICAgICA8YnV0dG9uIGlkPVwic2V0LXF1YWxpdHlcIiBjbGFzcz1cImJ0biBidG4tYmFyayBidG4tc21cIj4ke3RoaXMuZm9ybWF0UXVhbGl0eUxhYmVsKCl9PC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNldHRpbmctcm93XCI+XG4gICAgICAgICAgICA8c3Bhbj5CYXR0ZXJ5IFNhdmVyICgzMCBGUFMpPC9zcGFuPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cInNldC1iYXR0ZXJ5XCIgY2xhc3M9XCJidG4gJHtzLmJhdHRlcnlTYXZlciA/ICdidG4tYW1iZXInIDogJ2J0bi1iYXJrJ30gYnRuLXNtXCI+JHtzLmJhdHRlcnlTYXZlciA/ICdPTiAoMzAgRlBTKScgOiAnT0ZGICg2MCBGUFMpJ308L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic2V0dGluZy1yb3dcIj5cbiAgICAgICAgICAgIDxzcGFuPkNvbnRyb2wgSGFuZGVkbmVzczwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJzZXQtaGFuZFwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7cy5oYW5kZWRuZXNzID09PSAncmlnaHQnID8gJ1JJR0hULUhBTkRFRCcgOiAnTEVGVC1IQU5ERUQnfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICAgICAgPHNwYW4+VmlicmF0aW9uIC8gSGFwdGljczwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJzZXQtaGFwdGljc1wiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7cy5oYXB0aWNzID8gJ09OJyA6ICdPRkYnfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICAgICAgPHNwYW4+Q29sb3JibGluZCBNYXJrZXJzPC9zcGFuPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cInNldC1jb2xvcmJsaW5kXCIgY2xhc3M9XCJidG4gYnRuLWJhcmsgYnRuLXNtXCI+JHtzLmNvbG9yYmxpbmQgPyAnT04nIDogJ09GRid9PC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNldHRpbmctcm93XCI+XG4gICAgICAgICAgICA8c3Bhbj5EYXkgLyBOaWdodCBDeWNsZTwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJzZXQtZGF5bmlnaHRcIiBjbGFzcz1cImJ0biBidG4tYmFyayBidG4tc21cIj4ke3MuZGF5TmlnaHRDeWNsZSA/ICdPTicgOiAnT0ZGIChEQVkpJ308L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic2V0dGluZy1yb3dcIj5cbiAgICAgICAgICAgIDxzcGFuPldlYXRoZXIgRWZmZWN0czwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJzZXQtd2VhdGhlclwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7cy53ZWF0aGVyLnRvVXBwZXJDYXNlKCl9PC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInNldHRpbmctcm93XCI+XG4gICAgICAgICAgICA8c3Bhbj5Ub3VjaCBDb250cm9sczwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJzZXQtdG91Y2hcIiBjbGFzcz1cImJ0biBidG4tYmFyayBidG4tc21cIj4ke3MudG91Y2hDb250cm9scy50b1VwcGVyQ2FzZSgpfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgIGA7XG5cbiAgICB0aGlzLm1vZGFsSG9zdEVsLnF1ZXJ5U2VsZWN0b3IoJyNjbG9zZS1tb2RhbC1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgdm9pZCB0aGlzLnNhdmUucGVyc2lzdCgpO1xuICAgICAgdGhpcy5jbG9zZU1vZGFsKCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1vZGFsSG9zdEVsLnF1ZXJ5U2VsZWN0b3JBbGwoJy5iaW9tZS1idG4nKS5mb3JFYWNoKChidG4pID0+IHtcbiAgICAgIGJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgICAgdGhpcy5zYXZlLmRhdGEuc2VsZWN0ZWRCaW9tZSA9IChidG4gYXMgSFRNTEVsZW1lbnQpLmRhdGFzZXQuYmlvbWUgYXMgQmlvbWVJZDtcbiAgICAgICAgdGhpcy5zb3VuZC5zZXRCaW9tZSh0aGlzLnNhdmUuZGF0YS5zZWxlY3RlZEJpb21lKTtcbiAgICAgICAgdm9pZCB0aGlzLnNhdmUucGVyc2lzdCgpO1xuICAgICAgICB0aGlzLmdhbWUuaW5pdEF0dHJhY3RBcmVuYSgpO1xuICAgICAgICB0aGlzLm9wZW5TZXR0aW5nc01vZGFsKCk7XG4gICAgICB9KTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3NldC1xdWFsaXR5JykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIGNvbnN0IG9yZGVyOiBRdWFsaXR5U2V0dGluZ1tdID0gWydhdXRvJywgJ2xvdycsICdtZWRpdW0nLCAnaGlnaCddO1xuICAgICAgcy5xdWFsaXR5ID0gb3JkZXJbKG9yZGVyLmluZGV4T2Yocy5xdWFsaXR5KSArIDEpICUgb3JkZXIubGVuZ3RoXTtcbiAgICAgIHRoaXMuZ2FtZS5zeW5jUXVhbGl0eUFuZFBlcmZvcm1hbmNlKCk7XG4gICAgICB2b2lkIHRoaXMuc2F2ZS5wZXJzaXN0KCk7XG4gICAgICB0aGlzLm9wZW5TZXR0aW5nc01vZGFsKCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1vZGFsSG9zdEVsLnF1ZXJ5U2VsZWN0b3IoJyNzZXQtYmF0dGVyeScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICBzLmJhdHRlcnlTYXZlciA9ICFzLmJhdHRlcnlTYXZlcjtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMub3BlblNldHRpbmdzTW9kYWwoKTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3NldC1oYW5kJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHMuaGFuZGVkbmVzcyA9IHMuaGFuZGVkbmVzcyA9PT0gJ3JpZ2h0JyA/ICdsZWZ0JyA6ICdyaWdodCc7XG4gICAgICB0aGlzLnN5bmNUb3VjaFZpc2liaWxpdHkoKTtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMub3BlblNldHRpbmdzTW9kYWwoKTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3NldC1oYXB0aWNzJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHMuaGFwdGljcyA9ICFzLmhhcHRpY3M7XG4gICAgICBpZiAocy5oYXB0aWNzKSB0aGlzLmdhbWUudmlicmF0ZSgxNCk7XG4gICAgICB0aGlzLnN5bmNWaWJyYXRlSWNvbnMoKTtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMub3BlblNldHRpbmdzTW9kYWwoKTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3NldC1jb2xvcmJsaW5kJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHMuY29sb3JibGluZCA9ICFzLmNvbG9yYmxpbmQ7XG4gICAgICB2b2lkIHRoaXMuc2F2ZS5wZXJzaXN0KCk7XG4gICAgICB0aGlzLm9wZW5TZXR0aW5nc01vZGFsKCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLm1vZGFsSG9zdEVsLnF1ZXJ5U2VsZWN0b3IoJyNzZXQtZGF5bmlnaHQnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgcy5kYXlOaWdodEN5Y2xlID0gIXMuZGF5TmlnaHRDeWNsZTtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMub3BlblNldHRpbmdzTW9kYWwoKTtcbiAgICB9KTtcblxuICAgIHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3NldC13ZWF0aGVyJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIGNvbnN0IG9yZGVyOiBXZWF0aGVyTW9kZVtdID0gWydub25lJywgJ3JhaW4nLCAnZm9nJ107XG4gICAgICBzLndlYXRoZXIgPSBvcmRlclsob3JkZXIuaW5kZXhPZihzLndlYXRoZXIpICsgMSkgJSBvcmRlci5sZW5ndGhdO1xuICAgICAgdm9pZCB0aGlzLnNhdmUucGVyc2lzdCgpO1xuICAgICAgdGhpcy5vcGVuU2V0dGluZ3NNb2RhbCgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5tb2RhbEhvc3RFbC5xdWVyeVNlbGVjdG9yKCcjc2V0LXRvdWNoJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIGNvbnN0IG9yZGVyOiAoJ2F1dG8nIHwgJ29uJyB8ICdvZmYnKVtdID0gWydhdXRvJywgJ29uJywgJ29mZiddO1xuICAgICAgcy50b3VjaENvbnRyb2xzID0gb3JkZXJbKG9yZGVyLmluZGV4T2Yocy50b3VjaENvbnRyb2xzKSArIDEpICUgb3JkZXIubGVuZ3RoXTtcbiAgICAgIHRoaXMuc3luY1RvdWNoVmlzaWJpbGl0eSgpO1xuICAgICAgdm9pZCB0aGlzLnNhdmUucGVyc2lzdCgpO1xuICAgICAgdGhpcy5vcGVuU2V0dGluZ3NNb2RhbCgpO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJQYXVzZU1lbnUoKTogdm9pZCB7XG4gICAgY29uc3QgcyA9IHRoaXMuc2F2ZS5kYXRhLnNldHRpbmdzO1xuICAgIHRoaXMucGF1c2VFbC5pbm5lckhUTUwgPSBgXG4gICAgICA8ZGl2IGNsYXNzPVwicGFuZWwgbW9kYWwtY2FyZCBjb21wYWN0XCI+XG4gICAgICAgIDxkaXYgY2xhc3M9XCJtb2RhbC1oZWFkZXJcIj5cbiAgICAgICAgICA8aDIgY2xhc3M9XCJtb2RhbC10aXRsZVwiPiR7c3ZnSWNvbigncGF1c2UnLCAyMCl9IFBhdXNlZDwvaDI+XG4gICAgICAgIDwvZGl2PlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtYm9keVwiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICAgICAgPHNwYW4+U291bmQgJiBBbWJpZW5jZTwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJwYXVzZS1zb3VuZC1idG5cIiBjbGFzcz1cImJ0biBidG4tYmFyayBidG4tc21cIj4ke3RoaXMuc291bmQuaXNNdXRlZCgpID8gJ09GRicgOiAnT04nfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICAgICAgPHNwYW4+VmlicmF0aW9uIC8gSGFwdGljczwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJwYXVzZS12aWJyYXRlLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7cy5oYXB0aWNzID8gJ09OJyA6ICdPRkYnfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICAgICAgPHNwYW4+R3JhcGhpY3MgUXVhbGl0eTwvc3Bhbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJwYXVzZS1xdWFsaXR5LWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrIGJ0bi1zbVwiPiR7dGhpcy5mb3JtYXRRdWFsaXR5TGFiZWwoKX08L2J1dHRvbj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwic2V0dGluZy1yb3dcIj5cbiAgICAgICAgICAgIDxzcGFuPkJhdHRlcnkgU2F2ZXIgKDMwIEZQUyk8L3NwYW4+XG4gICAgICAgICAgICA8YnV0dG9uIGlkPVwicGF1c2UtYmF0dGVyeS1idG5cIiBjbGFzcz1cImJ0biAke3MuYmF0dGVyeVNhdmVyID8gJ2J0bi1hbWJlcicgOiAnYnRuLWJhcmsnfSBidG4tc21cIj4ke3MuYmF0dGVyeVNhdmVyID8gJ09OICgzMCBGUFMpJyA6ICdPRkYgKDYwIEZQUyknfTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJzZXR0aW5nLXJvd1wiPlxuICAgICAgICAgICAgPHNwYW4+Q29udHJvbCBTaWRlPC9zcGFuPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cInBhdXNlLWhhbmQtYnRuXCIgY2xhc3M9XCJidG4gYnRuLWJhcmsgYnRuLXNtXCI+JHtzLmhhbmRlZG5lc3MgPT09ICdyaWdodCcgPyAnUklHSFQtSEFOREVEJyA6ICdMRUZULUhBTkRFRCd9PC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgPGJ1dHRvbiBpZD1cInBhdXNlLXJlc3VtZS1idG5cIiBjbGFzcz1cImJ0biBidG4tcHJpbWFyeVwiIHN0eWxlPVwiZm9udC1zaXplOjE4cHhcIj4ke3N2Z0ljb24oJ3BsYXknLCAxOCl9IFJlc3VtZTwvYnV0dG9uPlxuICAgICAgICAgIDxkaXYgc3R5bGU9XCJkaXNwbGF5OmdyaWQ7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOjFmciAxZnI7Z2FwOjhweFwiPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cInBhdXNlLXJlc3RhcnQtYnRuXCIgY2xhc3M9XCJidG4gYnRuLXNhbmRcIj4ke3N2Z0ljb24oJ3Jlc3RhcnQnLCAxNil9IFJlc3RhcnQ8L2J1dHRvbj5cbiAgICAgICAgICAgIDxidXR0b24gaWQ9XCJwYXVzZS1ob21lLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1iYXJrXCI+JHtzdmdJY29uKCdob21lJywgMTYpfSBIb21lPC9idXR0b24+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIDwvZGl2PlxuICAgICAgPC9kaXY+XG4gICAgYDtcblxuICAgIHRoaXMucGF1c2VFbC5xdWVyeVNlbGVjdG9yKCcjcGF1c2Utc291bmQtYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgY29uc3QgbXV0ZWQgPSB0aGlzLnNvdW5kLnRvZ2dsZU11dGUoKTtcbiAgICAgIHRoaXMuc2F2ZS5kYXRhLnNldHRpbmdzLm11dGVkID0gbXV0ZWQ7XG4gICAgICB2b2lkIHRoaXMuc2F2ZS5wZXJzaXN0KCk7XG4gICAgICB0aGlzLnN5bmNNdXRlSWNvbnMoKTtcbiAgICAgIHRoaXMucmVuZGVyUGF1c2VNZW51KCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLnBhdXNlRWwucXVlcnlTZWxlY3RvcignI3BhdXNlLXZpYnJhdGUtYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHMuaGFwdGljcyA9ICFzLmhhcHRpY3M7XG4gICAgICBpZiAocy5oYXB0aWNzKSB0aGlzLmdhbWUudmlicmF0ZSgxNCk7XG4gICAgICB0aGlzLnN5bmNWaWJyYXRlSWNvbnMoKTtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMucmVuZGVyUGF1c2VNZW51KCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLnBhdXNlRWwucXVlcnlTZWxlY3RvcignI3BhdXNlLXF1YWxpdHktYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIGNvbnN0IG9yZGVyOiBRdWFsaXR5U2V0dGluZ1tdID0gWydhdXRvJywgJ2xvdycsICdtZWRpdW0nLCAnaGlnaCddO1xuICAgICAgcy5xdWFsaXR5ID0gb3JkZXJbKG9yZGVyLmluZGV4T2Yocy5xdWFsaXR5KSArIDEpICUgb3JkZXIubGVuZ3RoXTtcbiAgICAgIHRoaXMuZ2FtZS5zeW5jUXVhbGl0eUFuZFBlcmZvcm1hbmNlKCk7XG4gICAgICB2b2lkIHRoaXMuc2F2ZS5wZXJzaXN0KCk7XG4gICAgICB0aGlzLnJlbmRlclBhdXNlTWVudSgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5wYXVzZUVsLnF1ZXJ5U2VsZWN0b3IoJyNwYXVzZS1iYXR0ZXJ5LWJ0bicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICBzLmJhdHRlcnlTYXZlciA9ICFzLmJhdHRlcnlTYXZlcjtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMucmVuZGVyUGF1c2VNZW51KCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLnBhdXNlRWwucXVlcnlTZWxlY3RvcignI3BhdXNlLWhhbmQtYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHMuaGFuZGVkbmVzcyA9IHMuaGFuZGVkbmVzcyA9PT0gJ3JpZ2h0JyA/ICdsZWZ0JyA6ICdyaWdodCc7XG4gICAgICB0aGlzLnN5bmNUb3VjaFZpc2liaWxpdHkoKTtcbiAgICAgIHZvaWQgdGhpcy5zYXZlLnBlcnNpc3QoKTtcbiAgICAgIHRoaXMucmVuZGVyUGF1c2VNZW51KCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLnBhdXNlRWwucXVlcnlTZWxlY3RvcignI3BhdXNlLXJlc3VtZS1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgdGhpcy5nYW1lLnJlc3VtZSgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5wYXVzZUVsLnF1ZXJ5U2VsZWN0b3IoJyNwYXVzZS1yZXN0YXJ0LWJ0bicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB0aGlzLmdhbWUuc3RhcnRSdW4odGhpcy5nYW1lLm1vZGUpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5wYXVzZUVsLnF1ZXJ5U2VsZWN0b3IoJyNwYXVzZS1ob21lLWJ0bicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB0aGlzLmdhbWUucmV0dXJuSG9tZSgpO1xuICAgIH0pO1xuICB9XG5cbiAgcHVibGljIHNob3dHYW1lT3ZlcihzdW1tYXJ5OiBSdW5TdW1tYXJ5KTogdm9pZCB7XG4gICAgdGhpcy5sYXN0U3VtbWFyeSA9IHN1bW1hcnk7XG4gICAgdGhpcy5zdG9wVmljdG9yeUNvbmZldHRpKCk7XG5cbiAgICBpZiAoc3VtbWFyeS52aWN0b3J5KSB7XG4gICAgICB0aGlzLnJlbmRlclZpY3RvcnlDZWxlYnJhdGlvbihzdW1tYXJ5KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICB0aGlzLmdhbWVPdmVyRWwuaW5uZXJIVE1MID0gYFxuICAgICAgPGRpdiBjbGFzcz1cInBhbmVsIG1vZGFsLWNhcmQgY29tcGFjdFwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtaGVhZGVyXCIgc3R5bGU9XCJqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyO2ZsZXgtZGlyZWN0aW9uOmNvbHVtbjtnYXA6NHB4XCI+XG4gICAgICAgICAgPGgyIGNsYXNzPVwibW9kYWwtdGl0bGVcIiBzdHlsZT1cImZvbnQtc2l6ZToyNHB4O2NvbG9yOnZhcigtLXJlZClcIj5IVU5UIEVOREVEPC9oMj5cbiAgICAgICAgICA8ZGl2IHN0eWxlPVwiZm9udC1zaXplOjEzcHg7Y29sb3I6dmFyKC0tY2xheSk7Zm9udC13ZWlnaHQ6NzAwXCI+JHt0aGlzLmVzY2FwZUh0bWwoc3VtbWFyeS5yZWFzb24pfTwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWJvZHlcIj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwiZ28tc3RhdHMtZ3JpZFwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImdvLXN0YXRcIj48ZGl2IGNsYXNzPVwibGFiZWxcIj5GaW5hbCBTY29yZTwvZGl2PjxkaXYgY2xhc3M9XCJ2YWxcIj4ke3N1bW1hcnkuc2NvcmV9PC9kaXY+PC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwiZ28tc3RhdFwiPjxkaXYgY2xhc3M9XCJsYWJlbFwiPk1heCBMZW5ndGg8L2Rpdj48ZGl2IGNsYXNzPVwidmFsXCI+JHtzdW1tYXJ5Lm1heExlbmd0aH08L2Rpdj48L2Rpdj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJnby1zdGF0XCI+PGRpdiBjbGFzcz1cImxhYmVsXCI+S2lsbHM8L2Rpdj48ZGl2IGNsYXNzPVwidmFsXCI+JHtzdW1tYXJ5LmtpbGxzfTwvZGl2PjwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImdvLXN0YXRcIj48ZGl2IGNsYXNzPVwibGFiZWxcIj5TdXJ2aXZlZDwvZGl2PjxkaXYgY2xhc3M9XCJ2YWxcIj4ke2Zvcm1hdFRpbWUoc3VtbWFyeS50aW1lU3Vydml2ZWQpfTwvZGl2PjwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuXG4gICAgICAgICAgPGRpdiBjbGFzcz1cInJld2FyZC1zdHJpcFwiPlxuICAgICAgICAgICAgPHNwYW4+KyR7c3VtbWFyeS5jb2luc0Vhcm5lZH0gQ29pbnM8L3NwYW4+XG4gICAgICAgICAgICA8c3Bhbj4rJHtzdW1tYXJ5LnhwRWFybmVkfSBYUDwvc3Bhbj5cbiAgICAgICAgICAgICR7c3VtbWFyeS5sZXZlbGVkVXAgPyBgPHNwYW4+TFZMICR7c3VtbWFyeS5uZXdMZXZlbH0hPC9zcGFuPmAgOiAnJ31cbiAgICAgICAgICA8L2Rpdj5cblxuICAgICAgICAgICR7XG4gICAgICAgICAgICBzdW1tYXJ5LmNhblJldml2ZSAmJiB0aGlzLmFkcy5jYW5TaG93QWQodGhpcy5nYW1lLnNjcmVlbilcbiAgICAgICAgICAgICAgPyBgPGJ1dHRvbiBpZD1cImdvLXJldml2ZS1idG5cIiBjbGFzcz1cImJ0biBidG4tYW1iZXJcIj4ke3N2Z0ljb24oJ3NoaWVsZCcsIDE2KX0gV2F0Y2ggQWQgdG8gUmV2aXZlICgrU2hpZWxkKTwvYnV0dG9uPmBcbiAgICAgICAgICAgICAgOiAnJ1xuICAgICAgICAgIH1cblxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJnby1hY3Rpb25zLXJvd1wiPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImdvLXJldHJ5LWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1wcmltYXJ5XCIgc3R5bGU9XCJmb250LXNpemU6MTdweFwiPiR7c3ZnSWNvbigncmVzdGFydCcsIDE4KX0gUGxheSBBZ2FpbjwvYnV0dG9uPlxuICAgICAgICAgICAgPGJ1dHRvbiBpZD1cImdvLWhvbWUtYnRuXCIgY2xhc3M9XCJidG4gYnRuLWJhcmtcIj4ke3N2Z0ljb24oJ2hvbWUnLCAxNil9IE1haW4gTWVudTwvYnV0dG9uPlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICA8L2Rpdj5cbiAgICAgIDwvZGl2PlxuICAgIGA7XG5cbiAgICB0aGlzLmdhbWVPdmVyRWwucXVlcnlTZWxlY3RvcignI2dvLXJldHJ5LWJ0bicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB0aGlzLmdhbWUuc3RhcnRSdW4odGhpcy5nYW1lLm1vZGUpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5nYW1lT3ZlckVsLnF1ZXJ5U2VsZWN0b3IoJyNnby1ob21lLWJ0bicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB0aGlzLmdhbWUucmV0dXJuSG9tZSgpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5nYW1lT3ZlckVsLnF1ZXJ5U2VsZWN0b3IoJyNnby1yZXZpdmUtYnRuJyk/LmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgaWYgKCF0aGlzLmFkcy5jYW5TaG93QWQodGhpcy5nYW1lLnNjcmVlbikpIHJldHVybjtcbiAgICAgIHRoaXMuc291bmQucGxheUNsaWNrKCk7XG4gICAgICB2b2lkIHRoaXMuaGFuZGxlUG9zdEdhbWVSZXZpdmVBZCgpO1xuICAgIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJWaWN0b3J5Q2VsZWJyYXRpb24oc3VtbWFyeTogUnVuU3VtbWFyeSk6IHZvaWQge1xuICAgIHRoaXMuZ2FtZU92ZXJFbC5pbm5lckhUTUwgPSBgXG4gICAgICA8Y2FudmFzIGlkPVwidmljdG9yeS1jb25mZXR0aS1jYW52YXNcIiBjbGFzcz1cInZpY3RvcnktY29uZmV0dGktY2FudmFzXCIgYXJpYS1oaWRkZW49XCJ0cnVlXCI+PC9jYW52YXM+XG4gICAgICA8ZGl2IGNsYXNzPVwidmljdG9yeS1jYXJkXCIgcm9sZT1cImRpYWxvZ1wiIGFyaWEtbGFiZWxsZWRieT1cInZpY3RvcnktaGVhZGluZ1wiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwidmljdG9yeS1iYW5uZXJcIj5cbiAgICAgICAgICA8ZGl2IGNsYXNzPVwidmljdG9yeS10cm9waHktYmFkZ2VcIiBhcmlhLWhpZGRlbj1cInRydWVcIj5cbiAgICAgICAgICAgICR7c3ZnSWNvbigndHJvcGh5TGF1cmVsJywgMzYpfVxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJ2aWN0b3J5LXRpdGxlLXdyYXBcIj5cbiAgICAgICAgICAgIDxoMiBpZD1cInZpY3RvcnktaGVhZGluZ1wiIGNsYXNzPVwidmljdG9yeS10aXRsZVwiPlZJQ1RPUlkhPC9oMj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJ2aWN0b3J5LXJlYXNvblwiPiR7dGhpcy5lc2NhcGVIdG1sKHN1bW1hcnkucmVhc29uKX08L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG5cbiAgICAgICAgPGRpdiBjbGFzcz1cInZpY3Rvcnktc2NvcmUtaGVyb1wiPlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJ2aWN0b3J5LXNjb3JlLWJveFwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInZpY3Rvcnktc2NvcmUtbGFiZWxcIj5GaW5hbCBTY29yZTwvZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInZpY3Rvcnktc2NvcmUtdmFsXCI+JHtzdW1tYXJ5LnNjb3JlfTwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJ2aWN0b3J5LXNjb3JlLWJveCAke3N1bW1hcnkuaXNOZXdSZWNvcmQgPyAncmVjb3JkJyA6ICcnfVwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cInZpY3Rvcnktc2NvcmUtbGFiZWxcIj5IaWdoIFNjb3JlPC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwidmljdG9yeS1zY29yZS12YWwgYmVzdFwiPiR7c3VtbWFyeS5oaWdoU2NvcmV9PC9kaXY+XG4gICAgICAgICAgICAke1xuICAgICAgICAgICAgICBzdW1tYXJ5LmlzTmV3UmVjb3JkXG4gICAgICAgICAgICAgICAgPyBgPGRpdiBjbGFzcz1cInZpY3RvcnktcmVjb3JkLWJhZGdlXCI+JHtzdmdJY29uKCdjcm93bicsIDEzKX0gTkVXIFJFQ09SRCE8L2Rpdj5gXG4gICAgICAgICAgICAgICAgOiAnJ1xuICAgICAgICAgICAgfVxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICA8L2Rpdj5cblxuICAgICAgICA8ZGl2IGNsYXNzPVwidmljdG9yeS1zdGF0cy1ncmlkXCI+XG4gICAgICAgICAgPGRpdiBjbGFzcz1cInZpY3Rvcnktc3RhdFwiPlxuICAgICAgICAgICAgPGRpdiBjbGFzcz1cImxhYmVsXCI+RmluYWwgTGVuZ3RoPC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwidmFsXCI+JHtzdW1tYXJ5LmZpbmFsTGVuZ3RofTwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJ2aWN0b3J5LXN0YXRcIj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJsYWJlbFwiPktpbGxzPC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwidmFsXCI+JHtzdW1tYXJ5LmtpbGxzfTwvZGl2PlxuICAgICAgICAgIDwvZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJ2aWN0b3J5LXN0YXRcIj5cbiAgICAgICAgICAgIDxkaXYgY2xhc3M9XCJsYWJlbFwiPlN1cnZpdmVkPC9kaXY+XG4gICAgICAgICAgICA8ZGl2IGNsYXNzPVwidmFsXCI+JHtmb3JtYXRUaW1lKHN1bW1hcnkudGltZVN1cnZpdmVkKX08L2Rpdj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgPC9kaXY+XG5cbiAgICAgICAgPGRpdiBjbGFzcz1cInZpY3RvcnktcmV3YXJkLXN0cmlwXCI+XG4gICAgICAgICAgPHNwYW4gY2xhc3M9XCJ2aWN0b3J5LXJld2FyZC1pdGVtXCI+JHtzdmdJY29uKCdjb2luJywgMTYpfSArJHtzdW1tYXJ5LmNvaW5zRWFybmVkfSBDb2luczwvc3Bhbj5cbiAgICAgICAgICA8c3BhbiBjbGFzcz1cInZpY3RvcnktcmV3YXJkLWl0ZW1cIj4ke3N2Z0ljb24oJ3N0YXInLCAxNil9ICske3N1bW1hcnkueHBFYXJuZWR9IFhQPC9zcGFuPlxuICAgICAgICAgICR7c3VtbWFyeS5sZXZlbGVkVXAgPyBgPHNwYW4gY2xhc3M9XCJ2aWN0b3J5LWx2bC1iYWRnZVwiPkxWTCAke3N1bW1hcnkubmV3TGV2ZWx9ITwvc3Bhbj5gIDogJyd9XG4gICAgICAgIDwvZGl2PlxuXG4gICAgICAgIDxkaXYgY2xhc3M9XCJnby1hY3Rpb25zLXJvd1wiPlxuICAgICAgICAgIDxidXR0b24gaWQ9XCJnby1yZXRyeS1idG5cIiBjbGFzcz1cImJ0biBidG4tcHJpbWFyeVwiIHN0eWxlPVwiZm9udC1zaXplOjE4cHg7bWluLWhlaWdodDo1MnB4XCI+JHtzdmdJY29uKCdyZXN0YXJ0JywgMTgpfSBQbGF5IEFnYWluPC9idXR0b24+XG4gICAgICAgICAgPGJ1dHRvbiBpZD1cImdvLWhvbWUtYnRuXCIgY2xhc3M9XCJidG4gYnRuLWJhcmtcIiBzdHlsZT1cImZvbnQtc2l6ZToxNnB4O21pbi1oZWlnaHQ6NTJweFwiPiR7c3ZnSWNvbignaG9tZScsIDE2KX0gTWFpbiBNZW51PC9idXR0b24+XG4gICAgICAgIDwvZGl2PlxuICAgICAgPC9kaXY+XG4gICAgYDtcblxuICAgIHRoaXMuZ2FtZU92ZXJFbC5xdWVyeVNlbGVjdG9yKCcjZ28tcmV0cnktYnRuJykhLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5zb3VuZC5wbGF5Q2xpY2soKTtcbiAgICAgIHRoaXMuc3RvcFZpY3RvcnlDb25mZXR0aSgpO1xuICAgICAgdGhpcy5nYW1lLnN0YXJ0UnVuKHRoaXMuZ2FtZS5tb2RlKTtcbiAgICB9KTtcblxuICAgIHRoaXMuZ2FtZU92ZXJFbC5xdWVyeVNlbGVjdG9yKCcjZ28taG9tZS1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICB0aGlzLnNvdW5kLnBsYXlDbGljaygpO1xuICAgICAgdGhpcy5zdG9wVmljdG9yeUNvbmZldHRpKCk7XG4gICAgICB0aGlzLmdhbWUucmV0dXJuSG9tZSgpO1xuICAgIH0pO1xuXG4gICAgY29uc3QgY2FudmFzID0gdGhpcy5nYW1lT3ZlckVsLnF1ZXJ5U2VsZWN0b3IoJyN2aWN0b3J5LWNvbmZldHRpLWNhbnZhcycpIGFzIEhUTUxDYW52YXNFbGVtZW50IHwgbnVsbDtcbiAgICBpZiAoY2FudmFzKSB7XG4gICAgICB0aGlzLnN0YXJ0VmljdG9yeUNvbmZldHRpKGNhbnZhcyk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBzdGFydFZpY3RvcnlDb25mZXR0aShjYW52YXM6IEhUTUxDYW52YXNFbGVtZW50KTogdm9pZCB7XG4gICAgdGhpcy5zdG9wVmljdG9yeUNvbmZldHRpKCk7XG4gICAgY29uc3QgY3R4ID0gY2FudmFzLmdldENvbnRleHQoJzJkJyk7XG4gICAgaWYgKCFjdHgpIHJldHVybjtcblxuICAgIGNvbnN0IGRwciA9IE1hdGgubWluKHdpbmRvdy5kZXZpY2VQaXhlbFJhdGlvIHx8IDEsIDIpO1xuICAgIGxldCB3aWR0aCA9IHdpbmRvdy5pbm5lcldpZHRoO1xuICAgIGxldCBoZWlnaHQgPSB3aW5kb3cuaW5uZXJIZWlnaHQ7XG5cbiAgICBjb25zdCByZXNpemUgPSAoKSA9PiB7XG4gICAgICB3aWR0aCA9IHdpbmRvdy5pbm5lcldpZHRoO1xuICAgICAgaGVpZ2h0ID0gd2luZG93LmlubmVySGVpZ2h0O1xuICAgICAgY2FudmFzLndpZHRoID0gTWF0aC5tYXgoMSwgTWF0aC5mbG9vcih3aWR0aCAqIGRwcikpO1xuICAgICAgY2FudmFzLmhlaWdodCA9IE1hdGgubWF4KDEsIE1hdGguZmxvb3IoaGVpZ2h0ICogZHByKSk7XG4gICAgICBjdHguc2V0VHJhbnNmb3JtKGRwciwgMCwgMCwgZHByLCAwLCAwKTtcbiAgICB9O1xuICAgIHJlc2l6ZSgpO1xuICAgIHRoaXMudmljdG9yeUNvbmZldHRpUmVzaXplID0gcmVzaXplO1xuICAgIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdyZXNpemUnLCByZXNpemUpO1xuXG4gICAgLy8gUmVhbGlzdGljIGVhcnRoeSBsZWFmICYgZHVzdCBjb25mZXR0aSBwYWxldHRlIChOYXR1cmFsIFdpbGRsaWZlIGNvbG9ycyBvbmx5KVxuICAgIGNvbnN0IGxlYWZDb2xvcnMgPSBbXG4gICAgICBQQUxFVFRFLm1vc3MsXG4gICAgICBQQUxFVFRFLmZvcmVzdEdyZWVuLFxuICAgICAgUEFMRVRURS5hY2NlbnRBbWJlcixcbiAgICAgIFBBTEVUVEUuY2xheSxcbiAgICAgIFBBTEVUVEUuc2FuZCxcbiAgICBdO1xuICAgIGNvbnN0IGR1c3RDb2xvcnMgPSBbUEFMRVRURS5zYW5kLCBQQUxFVFRFLmJvbmVXaGl0ZSwgUEFMRVRURS5jbGF5XTtcblxuICAgIGludGVyZmFjZSBDb25mZXR0aVBpZWNlIHtcbiAgICAgIHg6IG51bWJlcjtcbiAgICAgIHk6IG51bWJlcjtcbiAgICAgIHZ4OiBudW1iZXI7XG4gICAgICB2eTogbnVtYmVyO1xuICAgICAgc2l6ZTogbnVtYmVyO1xuICAgICAgcm90OiBudW1iZXI7XG4gICAgICB2Um90OiBudW1iZXI7XG4gICAgICBzd2F5QW1wOiBudW1iZXI7XG4gICAgICBzd2F5RnJlcTogbnVtYmVyO1xuICAgICAgc3dheVBoYXNlOiBudW1iZXI7XG4gICAgICBraW5kOiAnbGVhZicgfCAnZHVzdCc7XG4gICAgICBjb2xvcjogc3RyaW5nO1xuICAgICAgYWxwaGE6IG51bWJlcjtcbiAgICB9XG5cbiAgICBjb25zdCB0b3RhbENvdW50ID0gdGhpcy5nYW1lPy5lZmZlY3RpdmVRdWFsaXR5ID09PSAnbG93JyA/IDI4IDogNTQ7XG4gICAgY29uc3QgcGllY2VzOiBDb25mZXR0aVBpZWNlW10gPSBbXTtcblxuICAgIGNvbnN0IHNwYXduUGllY2UgPSAoaW5pdGlhbEJ1cnN0OiBib29sZWFuKTogQ29uZmV0dGlQaWVjZSA9PiB7XG4gICAgICBjb25zdCBpc0xlYWYgPSBNYXRoLnJhbmRvbSgpIDwgMC42ODtcbiAgICAgIHJldHVybiB7XG4gICAgICAgIHg6IE1hdGgucmFuZG9tKCkgKiB3aWR0aCxcbiAgICAgICAgeTogaW5pdGlhbEJ1cnN0ID8gTWF0aC5yYW5kb20oKSAqIGhlaWdodCAqIDAuNzIgLSBoZWlnaHQgKiAwLjEgOiAtMjAgLSBNYXRoLnJhbmRvbSgpICogNjAsXG4gICAgICAgIHZ4OiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAyNixcbiAgICAgICAgdnk6IGlzTGVhZiA/IDQyICsgTWF0aC5yYW5kb20oKSAqIDU0IDogMjggKyBNYXRoLnJhbmRvbSgpICogNDQsXG4gICAgICAgIHNpemU6IGlzTGVhZiA/IDcgKyBNYXRoLnJhbmRvbSgpICogNyA6IDIuNSArIE1hdGgucmFuZG9tKCkgKiAzLFxuICAgICAgICByb3Q6IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMixcbiAgICAgICAgdlJvdDogKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMi44LFxuICAgICAgICBzd2F5QW1wOiBpc0xlYWYgPyAxNiArIE1hdGgucmFuZG9tKCkgKiAyNCA6IDYgKyBNYXRoLnJhbmRvbSgpICogMTAsXG4gICAgICAgIHN3YXlGcmVxOiAxLjIgKyBNYXRoLnJhbmRvbSgpICogMS42LFxuICAgICAgICBzd2F5UGhhc2U6IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMixcbiAgICAgICAga2luZDogaXNMZWFmID8gJ2xlYWYnIDogJ2R1c3QnLFxuICAgICAgICBjb2xvcjogaXNMZWFmXG4gICAgICAgICAgPyBsZWFmQ29sb3JzW01hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIGxlYWZDb2xvcnMubGVuZ3RoKV1cbiAgICAgICAgICA6IGR1c3RDb2xvcnNbTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogZHVzdENvbG9ycy5sZW5ndGgpXSxcbiAgICAgICAgYWxwaGE6IGlzTGVhZiA/IDAuODggOiAwLjY1LFxuICAgICAgfTtcbiAgICB9O1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0b3RhbENvdW50OyBpKyspIHtcbiAgICAgIHBpZWNlcy5wdXNoKHNwYXduUGllY2UodHJ1ZSkpO1xuICAgIH1cblxuICAgIGxldCBsYXN0VHMgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICBsZXQgZWxhcHNlZCA9IDA7XG5cbiAgICBjb25zdCBmcmFtZSA9IChub3c6IG51bWJlcikgPT4ge1xuICAgICAgdGhpcy52aWN0b3J5Q29uZmV0dGlSYWYgPSByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoZnJhbWUpO1xuICAgICAgY29uc3QgZHQgPSBNYXRoLm1pbigwLjA1LCBNYXRoLm1heCgwLjAwMSwgKG5vdyAtIGxhc3RUcykgLyAxMDAwKSk7XG4gICAgICBsYXN0VHMgPSBub3c7XG4gICAgICBlbGFwc2VkICs9IGR0O1xuXG4gICAgICBjdHguY2xlYXJSZWN0KDAsIDAsIHdpZHRoLCBoZWlnaHQpO1xuXG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHBpZWNlcy5sZW5ndGg7IGkrKykge1xuICAgICAgICBjb25zdCBwID0gcGllY2VzW2ldO1xuICAgICAgICBwLnkgKz0gcC52eSAqIGR0O1xuICAgICAgICBwLnggKz0gKHAudnggKyBNYXRoLnNpbihlbGFwc2VkICogcC5zd2F5RnJlcSArIHAuc3dheVBoYXNlKSAqIHAuc3dheUFtcCkgKiBkdDtcbiAgICAgICAgcC5yb3QgKz0gcC52Um90ICogZHQ7XG5cbiAgICAgICAgaWYgKHAueSA+IGhlaWdodCArIDI0KSB7XG4gICAgICAgICAgcGllY2VzW2ldID0gc3Bhd25QaWVjZShmYWxzZSk7XG4gICAgICAgICAgY29udGludWU7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKHAueCA8IC0zMCkgcC54ID0gd2lkdGggKyAyNDtcbiAgICAgICAgaWYgKHAueCA+IHdpZHRoICsgMzApIHAueCA9IC0yNDtcblxuICAgICAgICBjdHguc2F2ZSgpO1xuICAgICAgICBjdHgudHJhbnNsYXRlKHAueCwgcC55KTtcbiAgICAgICAgY3R4LnJvdGF0ZShwLnJvdCk7XG4gICAgICAgIGN0eC5nbG9iYWxBbHBoYSA9IHAuYWxwaGE7XG5cbiAgICAgICAgaWYgKHAua2luZCA9PT0gJ2xlYWYnKSB7XG4gICAgICAgICAgLy8gT3JnYW5pYyBwb2ludGVkIGZvcmVzdCBsZWFmIHdpdGggZGFyayBiYXJrIG91dGxpbmUgYW5kIGNlbnRyYWwgdmVpblxuICAgICAgICAgIGNvbnN0IHMgPSBwLnNpemU7XG4gICAgICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgICAgIGN0eC5tb3ZlVG8oLXMsIDApO1xuICAgICAgICAgIGN0eC5xdWFkcmF0aWNDdXJ2ZVRvKDAsIC1zICogMC43MiwgcywgMCk7XG4gICAgICAgICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oMCwgcyAqIDAuNzIsIC1zLCAwKTtcbiAgICAgICAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgICAgICAgY3R4LmZpbGxTdHlsZSA9IHAuY29sb3I7XG4gICAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgICAgICBjdHgubGluZVdpZHRoID0gMS4yO1xuICAgICAgICAgIGN0eC5zdHJva2VTdHlsZSA9IFBBTEVUVEUuYmFya0Jyb3duO1xuICAgICAgICAgIGN0eC5zdHJva2UoKTtcblxuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHgubW92ZVRvKC1zICogMC44LCAwKTtcbiAgICAgICAgICBjdHgubGluZVRvKHMgKiAwLjgsIDApO1xuICAgICAgICAgIGN0eC5saW5lV2lkdGggPSAwLjk7XG4gICAgICAgICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoNTQsIDM4LCAyNiwgMC41NSknO1xuICAgICAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAvLyBXYXJtIGVhcnRoeSBkdXN0IC8gc2VlZCBmbGFrZVxuICAgICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgICBjdHguZWxsaXBzZSgwLCAwLCBwLnNpemUsIHAuc2l6ZSAqIDAuNjUsIDAsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgICBjdHguZmlsbFN0eWxlID0gcC5jb2xvcjtcbiAgICAgICAgICBjdHguZmlsbCgpO1xuICAgICAgICB9XG5cbiAgICAgICAgY3R4LnJlc3RvcmUoKTtcbiAgICAgIH1cbiAgICB9O1xuXG4gICAgdGhpcy52aWN0b3J5Q29uZmV0dGlSYWYgPSByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoZnJhbWUpO1xuICB9XG5cbiAgcHJpdmF0ZSBzdG9wVmljdG9yeUNvbmZldHRpKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLnZpY3RvcnlDb25mZXR0aVJhZiAhPT0gbnVsbCkge1xuICAgICAgY2FuY2VsQW5pbWF0aW9uRnJhbWUodGhpcy52aWN0b3J5Q29uZmV0dGlSYWYpO1xuICAgICAgdGhpcy52aWN0b3J5Q29uZmV0dGlSYWYgPSBudWxsO1xuICAgIH1cbiAgICBpZiAodGhpcy52aWN0b3J5Q29uZmV0dGlSZXNpemUpIHtcbiAgICAgIHdpbmRvdy5yZW1vdmVFdmVudExpc3RlbmVyKCdyZXNpemUnLCB0aGlzLnZpY3RvcnlDb25mZXR0aVJlc2l6ZSk7XG4gICAgICB0aGlzLnZpY3RvcnlDb25mZXR0aVJlc2l6ZSA9IG51bGw7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBhc3luYyBoYW5kbGVQb3N0R2FtZVJldml2ZUFkKCk6IFByb21pc2U8dm9pZD4ge1xuICAgIGNvbnN0IHJlc3VsdCA9IGF3YWl0IHRoaXMuYWRzLnNob3dSZXdhcmRlZFJldml2ZUFkKHRoaXMuZ2FtZS5zY3JlZW4pO1xuICAgIGlmIChyZXN1bHQgPT09ICdyZXdhcmRlZCcpIHtcbiAgICAgIHRoaXMuY2xvc2VNb2RhbCgpO1xuICAgICAgdGhpcy5nYW1lLnJldml2ZVBsYXllcigpO1xuICAgIH0gZWxzZSBpZiAocmVzdWx0ID09PSAnZmFsbGJhY2snKSB7XG4gICAgICB0aGlzLm9wZW5SZXZpdmVDb3VudGRvd24oKTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5zaG93VG9hc3QoJ0FkIGNsb3NlZCBiZWZvcmUgcmV3YXJkLiBUcnkgYWdhaW4gb3IgUGxheSBBZ2Fpbi4nLCBQQUxFVFRFLmNsYXkpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgb3BlblJldml2ZUNvdW50ZG93bigpOiB2b2lkIHtcbiAgICBpZiAoIXRoaXMuYWRzLmNhblNob3dBZCh0aGlzLmdhbWUuc2NyZWVuKSkgcmV0dXJuO1xuICAgIGxldCByZW1haW5pbmc6IG51bWJlciA9IEFEX0NPTkZJRy5icm93c2VyRmFsbGJhY2tTZWNvbmRzO1xuICAgIHRoaXMubW9kYWxIb3N0RWwuY2xhc3NMaXN0LnJlbW92ZSgnaGlkZGVuJyk7XG4gICAgdGhpcy5tb2RhbEhvc3RFbC5pbm5lckhUTUwgPSBgXG4gICAgICA8ZGl2IGNsYXNzPVwicGFuZWwgbW9kYWwtY2FyZCBjb21wYWN0XCIgc3R5bGU9XCJ0ZXh0LWFsaWduOmNlbnRlclwiPlxuICAgICAgICA8ZGl2IGNsYXNzPVwibW9kYWwtaGVhZGVyXCIgc3R5bGU9XCJqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyXCI+XG4gICAgICAgICAgPGgyIGNsYXNzPVwibW9kYWwtdGl0bGVcIj4ke3N2Z0ljb24oJ3NoaWVsZCcsIDIwKX0gUmV3YXJkZWQgQWQ8L2gyPlxuICAgICAgICA8L2Rpdj5cbiAgICAgICAgPGRpdiBjbGFzcz1cIm1vZGFsLWJvZHlcIj5cbiAgICAgICAgICA8ZGl2IHN0eWxlPVwiZm9udC1zaXplOjE0cHg7Y29sb3I6dmFyKC0tY2xheSk7Zm9udC13ZWlnaHQ6NzAwXCI+UmV2aXZpbmcgaW4gSGlzc3Mgd2l0aCBUaGljayBTY2FsZXMgU2hpZWxkLi4uPC9kaXY+XG4gICAgICAgICAgPGRpdiBpZD1cInJldml2ZS1jb3VudFwiIGNsYXNzPVwicmV2aXZlLWNpcmNsZVwiPiR7cmVtYWluaW5nfTwvZGl2PlxuICAgICAgICAgIDxidXR0b24gaWQ9XCJyZXZpdmUtY2FuY2VsLWJ0blwiIGNsYXNzPVwiYnRuIGJ0bi1zYW5kIGJ0bi1zbVwiIHN0eWxlPVwiYWxpZ24tc2VsZjpjZW50ZXJcIj5DYW5jZWw8L2J1dHRvbj5cbiAgICAgICAgPC9kaXY+XG4gICAgICA8L2Rpdj5cbiAgICBgO1xuXG4gICAgY29uc3QgY2xlYXJUaW1lciA9ICgpID0+IHtcbiAgICAgIGlmICh0aGlzLnJldml2ZUludGVydmFsICE9PSBudWxsKSB7XG4gICAgICAgIHdpbmRvdy5jbGVhckludGVydmFsKHRoaXMucmV2aXZlSW50ZXJ2YWwpO1xuICAgICAgICB0aGlzLnJldml2ZUludGVydmFsID0gbnVsbDtcbiAgICAgIH1cbiAgICB9O1xuXG4gICAgdGhpcy5tb2RhbEhvc3RFbC5xdWVyeVNlbGVjdG9yKCcjcmV2aXZlLWNhbmNlbC1idG4nKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICBjbGVhclRpbWVyKCk7XG4gICAgICB0aGlzLmNsb3NlTW9kYWwoKTtcbiAgICAgIGlmICh0aGlzLmxhc3RTdW1tYXJ5KSB0aGlzLnNob3dHYW1lT3Zlcih0aGlzLmxhc3RTdW1tYXJ5KTtcbiAgICB9KTtcblxuICAgIHRoaXMucmV2aXZlSW50ZXJ2YWwgPSB3aW5kb3cuc2V0SW50ZXJ2YWwoKCkgPT4ge1xuICAgICAgcmVtYWluaW5nIC09IDE7XG4gICAgICBjb25zdCBlbCA9IHRoaXMubW9kYWxIb3N0RWwucXVlcnlTZWxlY3RvcignI3Jldml2ZS1jb3VudCcpO1xuICAgICAgaWYgKGVsKSBlbC50ZXh0Q29udGVudCA9IFN0cmluZyhNYXRoLm1heCgwLCByZW1haW5pbmcpKTtcbiAgICAgIGlmIChyZW1haW5pbmcgPD0gMCkge1xuICAgICAgICBjbGVhclRpbWVyKCk7XG4gICAgICAgIHRoaXMuY2xvc2VNb2RhbCgpO1xuICAgICAgICB0aGlzLmdhbWUucmV2aXZlUGxheWVyKCk7XG4gICAgICB9XG4gICAgfSwgMTAwMCk7XG4gIH1cblxuICBwcml2YXRlIGNsb3NlTW9kYWwoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMucmV2aXZlSW50ZXJ2YWwgIT09IG51bGwpIHtcbiAgICAgIHdpbmRvdy5jbGVhckludGVydmFsKHRoaXMucmV2aXZlSW50ZXJ2YWwpO1xuICAgICAgdGhpcy5yZXZpdmVJbnRlcnZhbCA9IG51bGw7XG4gICAgfVxuICAgIHRoaXMubW9kYWxIb3N0RWwuY2xhc3NMaXN0LmFkZCgnaGlkZGVuJyk7XG4gICAgdGhpcy5tb2RhbEhvc3RFbC5pbm5lckhUTUwgPSAnJztcbiAgfVxuXG4gIHByaXZhdGUgZXNjYXBlSHRtbChzdHI6IHN0cmluZyk6IHN0cmluZyB7XG4gICAgcmV0dXJuIHN0ci5yZXBsYWNlKC9bJjw+XCInXS9nLCAoY2gpID0+IHtcbiAgICAgIHN3aXRjaCAoY2gpIHtcbiAgICAgICAgY2FzZSAnJic6IHJldHVybiAnJmFtcDsnO1xuICAgICAgICBjYXNlICc8JzogcmV0dXJuICcmbHQ7JztcbiAgICAgICAgY2FzZSAnPic6IHJldHVybiAnJmd0Oyc7XG4gICAgICAgIGNhc2UgJ1wiJzogcmV0dXJuICcmcXVvdDsnO1xuICAgICAgICBkZWZhdWx0OiByZXR1cm4gJyYjMzk7JztcbiAgICAgIH1cbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgZXNjYXBlQXR0cihzdHI6IHN0cmluZyk6IHN0cmluZyB7XG4gICAgcmV0dXJuIHRoaXMuZXNjYXBlSHRtbChzdHIpO1xuICB9XG59XG4iLCAiaW1wb3J0IHsgQWRNYW5hZ2VyIH0gZnJvbSAnLi9hZHMnO1xuaW1wb3J0IHsgU291bmRTeXN0ZW0gfSBmcm9tICcuL2F1ZGlvJztcbmltcG9ydCB7IEhpc3NzR2FtZSB9IGZyb20gJy4vZ2FtZSc7XG5pbXBvcnQgeyBTYXZlTWFuYWdlciB9IGZyb20gJy4vc3RvcmFnZSc7XG5pbXBvcnQgdHlwZSB7IEdhbWVNb2RlIH0gZnJvbSAnLi90eXBlcyc7XG5pbXBvcnQgeyBVSU1hbmFnZXIgfSBmcm9tICcuL3VpJztcblxuZnVuY3Rpb24gc2V0TG9hZFByb2dyZXNzKHBjdDogbnVtYmVyLCBzdGF0dXM6IHN0cmluZyk6IHZvaWQge1xuICBjb25zdCBmaWxsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2xvYWRpbmctYmFyLWZpbGwnKTtcbiAgY29uc3QgbGFiZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbG9hZGluZy1zdGF0dXMnKTtcbiAgaWYgKGZpbGwpIGZpbGwuc3R5bGUud2lkdGggPSBgJHtNYXRoLm1heCgwLCBNYXRoLm1pbigxMDAsIHBjdCkpfSVgO1xuICBpZiAobGFiZWwpIGxhYmVsLnRleHRDb250ZW50ID0gc3RhdHVzO1xufVxuXG5mdW5jdGlvbiBoaWRlTG9hZGluZ092ZXJsYXkoKTogdm9pZCB7XG4gIGNvbnN0IG92ZXJsYXkgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbG9hZGluZy1vdmVybGF5Jyk7XG4gIGlmICghb3ZlcmxheSkgcmV0dXJuO1xuICBvdmVybGF5LmNsYXNzTGlzdC5hZGQoJ2ZhZGUtb3V0Jyk7XG4gIHdpbmRvdy5zZXRUaW1lb3V0KCgpID0+IHtcbiAgICBvdmVybGF5LnJlbW92ZSgpO1xuICB9LCAyNjApO1xufVxuXG5mdW5jdGlvbiBpbnN0YWxsTW9iaWxlR2VzdHVyZUd1YXJkcygpOiB2b2lkIHtcbiAgLy8gUHJldmVudCBpT1MgU2FmYXJpIHBpbmNoLXpvb20gZ2VzdHVyZXNcbiAgY29uc3QgcHJldmVudCA9IChlOiBFdmVudCkgPT4gZS5wcmV2ZW50RGVmYXVsdCgpO1xuICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKCdnZXN0dXJlc3RhcnQnLCBwcmV2ZW50LCB7IHBhc3NpdmU6IGZhbHNlIH0pO1xuICBkb2N1bWVudC5hZGRFdmVudExpc3RlbmVyKCdnZXN0dXJlY2hhbmdlJywgcHJldmVudCwgeyBwYXNzaXZlOiBmYWxzZSB9KTtcbiAgZG9jdW1lbnQuYWRkRXZlbnRMaXN0ZW5lcignZ2VzdHVyZWVuZCcsIHByZXZlbnQsIHsgcGFzc2l2ZTogZmFsc2UgfSk7XG5cbiAgLy8gUHJldmVudCBtdWx0aS10b3VjaCBwaW5jaCB6b29tIG9uIGRvY3VtZW50XG4gIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgJ3RvdWNobW92ZScsXG4gICAgKGU6IFRvdWNoRXZlbnQpID0+IHtcbiAgICAgIGlmIChlLnRvdWNoZXMubGVuZ3RoID4gMSkge1xuICAgICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICB9XG4gICAgfSxcbiAgICB7IHBhc3NpdmU6IGZhbHNlIH1cbiAgKTtcblxuICAvLyBQcmV2ZW50IGRvdWJsZS10YXAgem9vbSBvbiBub24taW5wdXQgZWxlbWVudHNcbiAgbGV0IGxhc3RUb3VjaEVuZCA9IDA7XG4gIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgJ3RvdWNoZW5kJyxcbiAgICAoZTogVG91Y2hFdmVudCkgPT4ge1xuICAgICAgY29uc3QgdGFyZ2V0ID0gZS50YXJnZXQgYXMgSFRNTEVsZW1lbnQgfCBudWxsO1xuICAgICAgaWYgKHRhcmdldCAmJiAodGFyZ2V0LnRhZ05hbWUgPT09ICdJTlBVVCcgfHwgdGFyZ2V0LnRhZ05hbWUgPT09ICdURVhUQVJFQScpKSByZXR1cm47XG4gICAgICBjb25zdCBub3cgPSBEYXRlLm5vdygpO1xuICAgICAgaWYgKG5vdyAtIGxhc3RUb3VjaEVuZCA8PSAzMDApIHtcbiAgICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgfVxuICAgICAgbGFzdFRvdWNoRW5kID0gbm93O1xuICAgIH0sXG4gICAgeyBwYXNzaXZlOiBmYWxzZSB9XG4gICk7XG59XG5cbmZ1bmN0aW9uIHJlZ2lzdGVyT2ZmbGluZVNlcnZpY2VXb3JrZXIoKTogdm9pZCB7XG4gIGlmICghKCdzZXJ2aWNlV29ya2VyJyBpbiBuYXZpZ2F0b3IpKSByZXR1cm47XG4gIGlmIChsb2NhdGlvbi5wcm90b2NvbCAhPT0gJ2h0dHBzOicgJiYgbG9jYXRpb24uaG9zdG5hbWUgIT09ICdsb2NhbGhvc3QnICYmIGxvY2F0aW9uLmhvc3RuYW1lICE9PSAnMTI3LjAuMC4xJykge1xuICAgIHJldHVybjtcbiAgfVxuICBuYXZpZ2F0b3Iuc2VydmljZVdvcmtlci5yZWdpc3RlcignLi9zdy5qcycpLmNhdGNoKCgpID0+IHtcbiAgICAvLyBHcmFjZWZ1bGx5IGlnbm9yZSBpbiBzYW5kYm94ZWQgaWZyYW1lcyBvciByZXN0cmljdGVkIHByZXZpZXcgb3JpZ2luc1xuICB9KTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gYm9vdHN0cmFwKCk6IFByb21pc2U8dm9pZD4ge1xuICBjb25zdCBjYW52YXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ2FtZS1jYW52YXMnKSBhcyBIVE1MQ2FudmFzRWxlbWVudCB8IG51bGw7XG4gIGNvbnN0IHVpUm9vdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd1aS1yb290Jyk7XG4gIGlmICghY2FudmFzIHx8ICF1aVJvb3QpIHtcbiAgICB0aHJvdyBuZXcgRXJyb3IoJ01pc3NpbmcgI2dhbWUtY2FudmFzIG9yICN1aS1yb290Jyk7XG4gIH1cblxuICBpbnN0YWxsTW9iaWxlR2VzdHVyZUd1YXJkcygpO1xuICByZWdpc3Rlck9mZmxpbmVTZXJ2aWNlV29ya2VyKCk7XG5cbiAgc2V0TG9hZFByb2dyZXNzKDM1LCAnTG9hZGluZyBzYXZlZCBwcm9ncmVzcy4uLicpO1xuICBjb25zdCBzYXZlID0gbmV3IFNhdmVNYW5hZ2VyKCk7XG4gIGF3YWl0IHNhdmUuaW5pdCgpO1xuXG4gIGNvbnN0IHNvdW5kID0gbmV3IFNvdW5kU3lzdGVtKHNhdmUuZGF0YS5zZXR0aW5ncy5tdXRlZCk7XG4gIHZvaWQgc291bmQucHJlbG9hZCgpO1xuXG4gIGNvbnN0IGFkcyA9IG5ldyBBZE1hbmFnZXIoKTtcbiAgdm9pZCBhZHMuaW5pdCgpO1xuXG4gIHNldExvYWRQcm9ncmVzcyg3MiwgJ1ByZXBhcmluZyBhcmVuYS4uLicpO1xuICBjb25zdCB1aSA9IG5ldyBVSU1hbmFnZXIodWlSb290LCBzYXZlLCBzb3VuZCwgYWRzKTtcblxuICBjb25zdCBnYW1lID0gbmV3IEhpc3NzR2FtZShjYW52YXMsIHNhdmUsIHNvdW5kLCB7XG4gICAgb25IdWRVcGRhdGU6IChkYXRhKSA9PiB1aS51cGRhdGVIdWQoZGF0YSksXG4gICAgb25Ub2FzdDogKHRleHQsIGNvbG9yKSA9PiB1aS5zaG93VG9hc3QodGV4dCwgY29sb3IpLFxuICAgIG9uR2FtZU92ZXI6IChzdW1tYXJ5KSA9PiB1aS5zaG93R2FtZU92ZXIoc3VtbWFyeSksXG4gICAgb25TY3JlZW5DaGFuZ2U6IChzY3JlZW4pID0+IHVpLm9uU2NyZWVuQ2hhbmdlKHNjcmVlbiksXG4gIH0pO1xuXG4gIC8vIFByZS13YXJtIG9ubHkgdGhlIGFjdGl2ZSBiaW9tZSB0aWxlICYgcGxheWVyIHNraW4gc28gc3RhcnR1cCBzdGF5cyBsaWdodCBvbiBsb3ctZW5kIHBob25lc1xuICBnYW1lLnJlbmRlcmVyLnRleHR1cmVzLmdldEJpb21lVGlsZShzYXZlLmRhdGEuc2VsZWN0ZWRCaW9tZSk7XG4gIGdhbWUucmVuZGVyZXIudGV4dHVyZXMuZ2V0U2tpblRleHR1cmUoc2F2ZS5kYXRhLnNlbGVjdGVkU2tpbklkIGFzIG5ldmVyKTtcblxuICB1aS5hdHRhY2hHYW1lKGdhbWUpO1xuICBnYW1lLnN0YXJ0TG9vcCgpO1xuXG4gIHNldExvYWRQcm9ncmVzcygxMDAsICdSZWFkeSEnKTtcbiAgaGlkZUxvYWRpbmdPdmVybGF5KCk7XG5cbiAgLy8gQXV0by1wYXVzZSB3aGVuIGJhY2tncm91bmRlZCwgc3dpdGNoaW5nIGFwcHMsIG9yIHJlY2VpdmluZyBhIHBob25lIGNhbGxcbiAgY29uc3QgaGFuZGxlQXBwQmFja2dyb3VuZCA9ICgpID0+IHtcbiAgICBzb3VuZC5zdXNwZW5kKCk7XG4gICAgaWYgKGdhbWUuc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgIGdhbWUucGF1c2UoKTtcbiAgICB9XG4gIH07XG5cbiAgZG9jdW1lbnQuYWRkRXZlbnRMaXN0ZW5lcigndmlzaWJpbGl0eWNoYW5nZScsICgpID0+IHtcbiAgICBpZiAoZG9jdW1lbnQuaGlkZGVuKSB7XG4gICAgICBoYW5kbGVBcHBCYWNrZ3JvdW5kKCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHNvdW5kLnJlc3VtZSgpO1xuICAgIH1cbiAgfSk7XG4gIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdibHVyJywgaGFuZGxlQXBwQmFja2dyb3VuZCk7XG4gIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdwYWdlaGlkZScsIGhhbmRsZUFwcEJhY2tncm91bmQpO1xuICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignZm9jdXMnLCAoKSA9PiB7XG4gICAgaWYgKCFkb2N1bWVudC5oaWRkZW4pIHNvdW5kLnJlc3VtZSgpO1xuICB9KTtcblxuICAvLyBFeHBvc2UgdHlwZWQgd2luZG93LmdhbWUgaGFuZGxlIGZvciBkZXRlcm1pbmlzdGljIHRlc3RpbmcgJiBpbnNwZWN0aW9uXG4gIHdpbmRvdy5nYW1lID0ge1xuICAgIGdldCBzdGF0ZSgpIHtcbiAgICAgIGNvbnN0IHAgPSBnYW1lLnBsYXllcjtcbiAgICAgIHJldHVybiB7XG4gICAgICAgIHNjcmVlbjogZ2FtZS5zY3JlZW4sXG4gICAgICAgIHNjb3JlOiBwID8gcC5zY29yZSA6IDAsXG4gICAgICAgIGxpdmVzOiBwICYmIHAuYWxpdmUgPyAxIDogMCxcbiAgICAgICAga2lsbHM6IHAgPyBwLmtpbGxzIDogMCxcbiAgICAgICAgbGVuZ3RoOiBwID8gcC5sZW5ndGhTdGF0IDogMCxcbiAgICAgICAgaHVuZ2VyOiBwID8gTWF0aC5yb3VuZChwLmh1bmdlcikgOiAxMDAsXG4gICAgICAgIG1vZGU6IGdhbWUubW9kZSxcbiAgICAgICAgYmlvbWU6IHNhdmUuZGF0YS5zZWxlY3RlZEJpb21lLFxuICAgICAgICBwbGF5ZXI6IHBcbiAgICAgICAgICA/IHtcbiAgICAgICAgICAgICAgeDogTWF0aC5yb3VuZChwLngpLFxuICAgICAgICAgICAgICB5OiBNYXRoLnJvdW5kKHAueSksXG4gICAgICAgICAgICAgIGFsaXZlOiBwLmFsaXZlLFxuICAgICAgICAgICAgICBhbmdsZTogTnVtYmVyKHAuYW5nbGUudG9GaXhlZCgyKSksXG4gICAgICAgICAgICAgIGJvb3N0aW5nOiBwLmlzQm9vc3RpbmcsXG4gICAgICAgICAgICAgIGhpZGRlbjogcC5pc0hpZGRlbixcbiAgICAgICAgICAgIH1cbiAgICAgICAgICA6IG51bGwsXG4gICAgICAgIGJvdENvdW50OiBnYW1lLndvcm1zLmZpbHRlcigodykgPT4gIXcuaXNQbGF5ZXIgJiYgdy5hbGl2ZSkubGVuZ3RoLFxuICAgICAgICBmb29kQ291bnQ6IGdhbWUuZm9vZFBvb2wuYWN0aXZlQ291bnQsXG4gICAgICAgIGJvc3NBY3RpdmU6IGdhbWUud29ybXMuc29tZSgodykgPT4gdy5hbGl2ZSAmJiB3LmlzQm9zcyksXG4gICAgICAgIHNhZmVab25lUmFkaXVzOiBNYXRoLnJvdW5kKGdhbWUuc2FmZVpvbmVSYWRpdXMpLFxuICAgICAgICBlZmZlY3RpdmVRdWFsaXR5OiBnYW1lLmVmZmVjdGl2ZVF1YWxpdHksXG4gICAgICAgIGJhdHRlcnlTYXZlcjogc2F2ZS5kYXRhLnNldHRpbmdzLmJhdHRlcnlTYXZlcixcbiAgICAgIH07XG4gICAgfSxcbiAgICBzaW0oc2Vjb25kczogbnVtYmVyKSB7XG4gICAgICBnYW1lLnNpbShzZWNvbmRzKTtcbiAgICB9LFxuICAgIHBhdXNlKCkge1xuICAgICAgZ2FtZS5wYXVzZSgpO1xuICAgIH0sXG4gICAgcmVzdW1lKCkge1xuICAgICAgZ2FtZS5yZXN1bWUoKTtcbiAgICB9LFxuICAgIHN0YXJ0UGxheShtb2RlPzogR2FtZU1vZGUpIHtcbiAgICAgIGdhbWUuc3RhcnRSdW4obW9kZSA/PyAnY2xhc3NpYycpO1xuICAgIH0sXG4gICAgc3BpdFZlbm9tKCkge1xuICAgICAgcmV0dXJuIGdhbWUudHJpZ2dlclBsYXllclZlbm9tKCk7XG4gICAgfSxcbiAgICB0cmlnZ2VyVmljdG9yeShvcHRzPzogeyBzY29yZT86IG51bWJlcjsgaXNOZXdSZWNvcmQ/OiBib29sZWFuOyByZWFzb24/OiBzdHJpbmcgfSkge1xuICAgICAgZ2FtZS50cmlnZ2VyVmljdG9yeVRlc3Qob3B0cyk7XG4gICAgfSxcbiAgfTtcbn1cblxudm9pZCBib290c3RyYXAoKTtcbiJdLAogICJtYXBwaW5ncyI6ICI7O0FBRU8sTUFBTSxZQUFZO0FBQUE7QUFBQSxJQUV2QixhQUFhO0FBQUEsSUFDYixnQkFBZ0I7QUFBQSxJQUNoQix3QkFBd0I7QUFBQSxFQUMxQjtBQUlPLE1BQU0sWUFBTixNQUFnQjtBQUFBLElBQ0wsU0FBUztBQUFBO0FBQUEsSUFHekIsTUFBTSxPQUFzQjtBQUMxQjtBQUFBLElBQ0Y7QUFBQTtBQUFBLElBR08sVUFBVSxTQUErQjtBQUM5QyxhQUFPO0FBQUEsSUFDVDtBQUFBO0FBQUEsSUFHQSxNQUFNLHFCQUFxQixTQUFpRDtBQUMxRSxhQUFPO0FBQUEsSUFDVDtBQUFBLEVBQ0Y7OztBQ2dDQSxNQUFNLDBCQUEwQjtBQUdoQyxNQUFNLG1CQUFtQixvQkFBSSxRQUEyQjtBQUV4RCxXQUFTLGdCQUE4QztBQUNyRCxXQUFRLFdBQStDO0FBQUEsRUFDekQ7QUFFQSxXQUFTLGdCQUNQLFNBQ0EsSUFDWTtBQUNaLFFBQUksaUJBQWlCLElBQUksT0FBTyxHQUFHO0FBQ2pDLGFBQU8sUUFBUSxPQUFPLElBQUksTUFBTSx3QkFBd0IsQ0FBQztBQUFBLElBQzNEO0FBQ0Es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
