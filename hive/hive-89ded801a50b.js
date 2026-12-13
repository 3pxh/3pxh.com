// What the game needs from the browser (crates/plat/src/web.rs): the clock, files, WebSockets,
// sound, the on-screen keyboard and the clipboard. Loaded after miniquad's gl.js, whose
// globals it uses (canvas, importObject, wasm_memory, wasm_exports, ...); starts the game.
"use strict";

(() => {
    const enc = new TextEncoder(), dec = new TextDecoder();
    const bytes = (p, n) => new Uint8Array(wasm_memory.buffer, p, n);
    const text = (p, n) => dec.decode(bytes(p, n));
    // Bytes on their way to the game (`hive_take` collects them).
    let parcel = null;
    const give = b => { parcel = b; return b.length; };
    const env = importObject.env;

    env.hive_take = to => { bytes(to, parcel.length).set(parcel); parcel = null; };
    env.hive_clock_ms = () => performance.now();
    env.hive_date_ms = () => Date.now();
    env.hive_random = (p, n) => { crypto.getRandomValues(bytes(p, n)); };
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
    const settings = new URLSearchParams(local ? location.search : "");
    env.hive_setting = (p, n) => {
        const v = settings.get(text(p, n));
        return v === null ? -1 : give(enc.encode(v));
    };

    // ---- Messages over the canvas ----

    const cover = document.getElementById("cover");
    let dead = false;
    function say(title, detail) {
        cover.replaceChildren();
        const h = document.createElement("h1"), p = document.createElement("p");
        h.textContent = title;
        p.textContent = detail;
        cover.append(h, p);
        cover.hidden = false;
        return cover;
    }
    function failed(why) {
        if (dead) return;
        dead = true;
        console.error(why);
        audio && audio.suspend();
        const b = document.createElement("button");
        b.textContent = "Reload";
        b.onclick = () => location.reload();
        playing = false;
        say("Hive stopped", why).append(b);
    }
    env.hive_failed = (p, n) => failed(text(p, n));
    window.addEventListener("error", e => { if (e.error instanceof WebAssembly.RuntimeError) failed(String(e.error)); });

    let playing = false;
    env.hive_in_match = on => { playing = !!on; };
    window.addEventListener("beforeunload", e => { if (playing) e.preventDefault(); });

    // ---- Files: in memory, written through to IndexedDB ----

    const files = new Map(); // path -> { data: Uint8Array, date: ms }
    let db = null;
    function openFiles() {
        return new Promise(done => {
            const without = why => { console.warn("nothing will be kept after this page closes:", why); done(); };
            try {
                const open = indexedDB.open("hive", 1);
                open.onupgradeneeded = () => open.result.createObjectStore("files");
                open.onerror = () => without(open.error);
                open.onblocked = () => without("blocked");
                open.onsuccess = () => {
                    const all = open.result.transaction("files").objectStore("files").openCursor();
                    all.onerror = () => without(all.error);
                    all.onsuccess = () => {
                        const c = all.result;
                        if (c) {
                            files.set(c.key, c.value);
                            c.continue();
                        } else {
                            db = open.result;
                            done();
                        }
                    };
                };
            } catch (e) {
                without(e);
            }
        });
    }
    function store(act) {
        if (!db) return;
        try {
            const t = db.transaction("files", "readwrite");
            t.onabort = () => console.error("a file wasn't kept:", t.error);
            act(t.objectStore("files"));
        } catch (e) {
            console.error("a file wasn't kept:", e);
        }
    }
    env.hive_file_read = (p, n) => { const f = files.get(text(p, n)); return f ? give(f.data) : -1; };
    env.hive_file_size = (p, n) => files.get(text(p, n))?.data.length ?? -1;
    env.hive_file_date = (p, n) => files.get(text(p, n))?.date ?? 0;
    env.hive_file_write = (p, n, d, dn) => {
        const path = text(p, n), f = { data: bytes(d, dn).slice(), date: Date.now() };
        files.set(path, f);
        store(s => s.put(f, path));
    };
    env.hive_file_remove = (p, n) => {
        const path = text(p, n);
        store(s => s.delete(path));
        return files.delete(path) ? 1 : 0;
    };
    env.hive_file_list = (p, n) => {
        const dir = text(p, n) + "/";
        return give(enc.encode([...files.keys()].filter(k => k.startsWith(dir) && !k.includes("/", dir.length)).join("\n")));
    };

    // ---- WebSockets ----

    const CONNECT_MS = 10000;
    const sockets = new Map();
    let nextSocket = 0;
    env.hive_ws_open = (p, n) => {
        let ws;
        try {
            ws = new WebSocket(text(p, n));
        } catch (e) {
            console.error(e);
            return -1;
        }
        const s = { ws, early: [], got: [], opened: false, closed: false };
        ws.onopen = () => {
            s.opened = true;
            s.early.forEach(m => ws.send(m));
            s.early = [];
        };
        ws.onmessage = e => { if (typeof e.data === "string") s.got.push(enc.encode(e.data)); };
        ws.onclose = () => { s.closed = true; };
        setTimeout(() => { if (!s.opened) { s.closed = true; ws.close(); } }, CONNECT_MS);
        sockets.set(nextSocket, s);
        return nextSocket++;
    };
    env.hive_ws_send = (id, p, n) => {
        const s = sockets.get(id);
        if (s.closed || s.ws.readyState > WebSocket.OPEN) return 0;
        if (s.opened) s.ws.send(text(p, n));
        else s.early.push(text(p, n));
        return 1;
    };
    env.hive_ws_next = id => {
        const s = sockets.get(id);
        if (s.got.length) return give(s.got.shift());
        return !s.closed ? -1 : s.opened ? -2 : -3;
    };
    env.hive_ws_close = id => {
        sockets.get(id).ws.close();
        sockets.delete(id);
        hush();
    };

    // A page in the background gets no animation frames. While connected to the server the
    // game has to keep up with the match (and say it is still here), so a worker's timer,
    // which browsers don't slow down, runs its frames instead.
    const beat = new Worker(URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 250)"], { type: "text/javascript" })));
    beat.onmessage = () => { if (document.hidden && sockets.size && wasm_exports && started && !dead) wasm_exports.frame(); };

    // ---- Sound ----

    const sounds = new Map(); // id -> { buffer, playing: Set of { source, gain }, waiting }
    let nextSound = 0;
    let audio = null;
    try {
        audio = new (window.AudioContext || window.webkitAudioContext)();
    } catch (e) {
        console.warn("no sound:", e);
    }
    // Silent in the background, unless a match is going on there.
    function hush() {
        if (!audio || dead) return;
        if (document.hidden && !sockets.size) audio.suspend();
        else if (audio.state !== "running" && navigator.userActivation?.hasBeenActive !== false) audio.resume().catch(() => {});
    }
    document.addEventListener("visibilitychange", hush);
    // Browsers keep a page silent until the player does something.
    for (const e of ["mousedown", "touchend", "keydown"]) window.addEventListener(e, hush, true);

    // 16-bit PCM WAV, the only kind the game makes itself, is read here, at once.
    function wav(b) {
        const v = new DataView(b.buffer, b.byteOffset, b.length);
        if (b.length < 44 || v.getUint32(0) !== 0x52494646 || v.getUint32(12) !== 0x666d7420 || v.getUint16(20, true) !== 1 || v.getUint16(34, true) !== 16 || v.getUint32(36) !== 0x64617461) return null;
        const channels = v.getUint16(22, true), n = Math.floor(Math.min(v.getUint32(40, true), b.length - 44) / 2 / channels);
        const buffer = audio.createBuffer(channels, Math.max(n, 1), v.getUint32(24, true));
        for (let c = 0; c < channels; c++) {
            const to = buffer.getChannelData(c);
            for (let i = 0; i < n; i++) to[i] = v.getInt16(44 + 2 * (i * channels + c), true) / 32768;
        }
        return buffer;
    }
    function play(s, volume, looped) {
        const source = audio.createBufferSource(), gain = audio.createGain(), one = { source, gain };
        source.buffer = s.buffer;
        source.loop = looped;
        gain.gain.value = volume;
        source.connect(gain).connect(audio.destination);
        source.onended = () => { gain.disconnect(); s.playing.delete(one); };
        s.playing.add(one);
        source.start();
    }
    env.hive_sound_new = (p, n) => {
        if (!audio) return -1;
        const b = bytes(p, n).slice(), s = { buffer: wav(b), playing: new Set(), waiting: null };
        if (!s.buffer) {
            audio.decodeAudioData(b.buffer, d => {
                s.buffer = d;
                if (s.waiting) play(s, ...s.waiting);
                s.waiting = null;
            }, e => console.error("a sound didn't load:", e));
        }
        sounds.set(nextSound, s);
        return nextSound++;
    };
    env.hive_sound_play = (id, volume, looped) => {
        const s = sounds.get(id);
        if (!s.buffer) s.waiting = [volume, !!looped];
        // Not allowed to play yet: loops start when it is, short sounds are skipped.
        else if (looped || audio.state === "running") play(s, volume, !!looped);
    };
    env.hive_sound_volume = (id, volume) => {
        const s = sounds.get(id);
        if (s.waiting) s.waiting[0] = volume;
        s.playing.forEach(o => { o.gain.gain.value = volume; });
    };
    const stop = s => {
        s.waiting = null;
        s.playing.forEach(o => { o.source.onended = null; o.source.stop(); o.gain.disconnect(); });
        s.playing.clear();
    };
    env.hive_sound_stop = id => stop(sounds.get(id));
    env.hive_sound_free = id => { stop(sounds.get(id)); sounds.delete(id); };

    // ---- Typing on a touch screen, and the clipboard ----

    // The canvas can't raise the on-screen keyboard; an invisible input can, if focused in
    // the tap itself. While it has the focus, its text is the field's.
    const input = document.getElementById("typing");
    let boxes = [], drawn = false, edited = false;
    const up = () => document.activeElement === input;
    function lower() {
        if (up()) { input.blur(); canvas.focus(); }
    }
    env.hive_fields_begin = () => {
        if (!drawn && up()) lower();
        drawn = false;
        boxes = [];
    };
    env.hive_field_idle = (x, y, w, h) => { boxes.push([x, y, w, h]); };
    env.hive_field = (x, y, w, h, p, n) => {
        boxes.push([x, y, w, h]);
        drawn = true;
        if (edited) {
            edited = false;
            return give(enc.encode(input.value));
        }
        const v = text(p, n);
        if (input.value !== v) input.value = v;
        return -1;
    };
    env.hive_keyboard = () => up() ? 1 : 0;
    env.hive_keyboard_hide = lower;
    input.addEventListener("input", () => { edited = true; });
    input.addEventListener("keydown", e => {
        const key = { Enter: 257, Escape: 256 }[e.key];
        if (key) {
            wasm_exports.key_down(key, 0, false);
            wasm_exports.key_up(key, 0);
        }
    });
    canvas.addEventListener("touchend", e => {
        const t = e.changedTouches[0];
        if (boxes.some(([x, y, w, h]) => t.clientX >= x && t.clientX <= x + w && t.clientY >= y && t.clientY <= y + h)) {
            input.focus({ preventScroll: true });
            input.setSelectionRange(input.value.length, input.value.length);
        } else {
            lower();
        }
        // The browser may slide the page to show the input.
        window.scrollTo(0, 0);
    });

    const type = s => { for (const c of s) wasm_exports.key_press(c.codePointAt(0)); };
    env.hive_copy = (p, n) => {
        const s = text(p, n);
        clipboard = s; // gl.js hands this over on Ctrl+C, if the browser refuses the line below
        navigator.clipboard?.writeText(s).catch(e => console.warn("not copied:", e));
    };
    env.hive_paste = () => { navigator.clipboard?.readText?.().then(type, e => console.warn("not pasted:", e)); };
    // Ctrl+V types the text into the field on screen.
    window.addEventListener("paste", e => {
        if (up()) return e.stopImmediatePropagation();
        e.preventDefault();
        e.stopImmediatePropagation();
        type(e.clipboardData.getData("text"));
    }, true);
    canvas.addEventListener("contextmenu", e => e.preventDefault());
    canvas.addEventListener("mousedown", e => { if (e.button === 1) e.preventDefault(); });

    // ---- Start ----

    let started = false;
    async function start() {
        if (!canvas.getContext || !document.createElement("canvas").getContext("webgl")) {
            return say("Hive can't run here", "This browser has no WebGL, or it is turned off.");
        }
        const kept = openFiles();
        // Ask the browser not to clear the player's identity and replays when short of space.
        navigator.storage?.persist?.().catch(() => {});
        const got = await fetch(canvas.dataset.wasm);
        if (!got.ok) throw new Error(`the game didn't download (${got.status})`);
        const game = await WebAssembly.compileStreaming(got);
        await kept;
        register_plugins(plugins);
        add_missing_functions_stabs(game);
        const run = await WebAssembly.instantiate(game, importObject);
        wasm_memory = run.exports.memory;
        wasm_exports = run.exports;
        if (version !== wasm_exports.crate_version()) console.error("gl.js is from another miniquad");
        init_plugins(plugins);
        // Let the page say "Starting" before the game takes the thread to render its sounds.
        document.getElementById("doing").textContent = "Starting...";
        await new Promise(r => setTimeout(r, 30));
        run.exports.main();
        started = true;
        cover.hidden = true;
    }
    start().catch(e => failed(`It couldn't start: ${e.message || e}`));
})();
