/* بصوتك — voice cloning over the free public VoxCPM demo.
   Flow mirrors vox.py: upload reference wav -> call/generate -> SSE -> download bytes. */
(function () {
  "use strict";

  var BASE = "https://openbmb-voxcpm-demo.hf.space";
  var CHUNK_LIMIT = 120;
  var GAP_SEC = 0.25;
  var MIN_REC = 3, MAX_REC = 10;
  var RETRY_WAIT = 20000;

  var $ = function (id) { return document.getElementById(id); };
  var el = {
    topbar: $("topbar"), statusChip: $("statusChip"), statusTxt: $("statusTxt"),
    step1: $("step1Pill"), step2: $("step2Pill"), stepBar: $("stepBar"),
    recBtn: $("recBtn"), recLabel: $("recLabel"), recTimer: $("recTimer"), recTime: $("recTime"), wave: $("wave"),
    uploadBtn: $("uploadBtn"), fileInput: $("fileInput"),
    clipBox: $("clipBox"), clipName: $("clipName"), clipDur: $("clipDur"), clipAudio: $("clipAudio"),
    redoBtn: $("redoBtn"), clearBtn: $("clearBtn"),
    refText: $("refText"), sayText: $("sayText"), sayCount: $("sayCount"), chunkInfo: $("chunkInfo"),
    genBtn: $("genBtn"), genBtnTxt: $("genBtnTxt"),
    genPanel: $("genPanel"), genTitle: $("genTitle"), genElapsed: $("genElapsed"),
    genTrack: $("genTrack"), genBar: $("genBar"), genMsg: $("genMsg"), genQueue: $("genQueue"),
    errBox: $("errBox"), errTitle: $("errTitle"), errMsg: $("errMsg"), errRetry: $("errRetry"),
    resultBox: $("resultBox"), resultAudio: $("resultAudio"), resultMeta: $("resultMeta"),
    downloadBtn: $("downloadBtn"), againBtn: $("againBtn"),
    histList: $("histList"), histEmpty: $("histEmpty"), clearHistBtn: $("clearHistBtn"),
    installBar: $("installBar"), installBtn: $("installBtn"), installX: $("installX"),
    toast: $("toast")
  };

  var state = {
    refBlob: null, refName: "", refDur: 0,
    recording: false, recStart: 0, recTimer: null, mediaRec: null, stream: null,
    audioCtx: null, analyser: null, waveRAF: null,
    generating: false, abort: null, elapsedTimer: null, queueTimer: null, genStart: 0,
    resultBlob: null, resultUrl: null, resultName: "",
    history: [], playingId: null, playAudio: null,
    installEvent: null
  };

  /* ---------------- tiny helpers ---------------- */
  function toast(msg, ms) {
    el.toast.textContent = msg;
    el.toast.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.toast.classList.remove("show"); }, ms || 2600);
  }
  function fmtTime(s) {
    s = Math.max(0, Math.round(s));
    return Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
  }
  function fmtSize(b) {
    if (b < 1024) return b + " بايت";
    if (b < 1048576) return Math.round(b / 1024) + " ك.ب";
    return (b / 1048576).toFixed(1) + " م.ب";
  }
  function setStatus(txt, busy) {
    el.statusTxt.textContent = txt;
    el.statusChip.classList.toggle("busy", !!busy);
  }
  function audioCtx() {
    if (!state.audioCtx) {
      try { state.audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 }); }
      catch (e) { state.audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
    }
    if (state.audioCtx.state === "suspended") { state.audioCtx.resume().catch(function () {}); }
    return state.audioCtx;
  }

  /* ---------------- IndexedDB ---------------- */
  var DB = null;
  function openDB() {
    return new Promise(function (resolve) {
      if (DB) return resolve(DB);
      var req;
      try { req = indexedDB.open("bawsotak", 1); } catch (e) { return resolve(null); }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("history")) db.createObjectStore("history", { keyPath: "id" });
      };
      req.onsuccess = function () { DB = req.result; resolve(DB); };
      req.onerror = function () { resolve(null); };
    });
  }
  function idbPut(store, val, key) {
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (res) {
        var tx = db.transaction(store, "readwrite");
        var r = key === undefined ? tx.objectStore(store).put(val) : tx.objectStore(store).put(val, key);
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { res(null); };
      });
    });
  }
  function idbGet(store, key) {
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (res) {
        var r = db.transaction(store, "readonly").objectStore(store).get(key);
        r.onsuccess = function () { res(r.result || null); };
        r.onerror = function () { res(null); };
      });
    });
  }
  function idbAll(store) {
    return openDB().then(function (db) {
      if (!db) return [];
      return new Promise(function (res) {
        var r = db.transaction(store, "readonly").objectStore(store).getAll();
        r.onsuccess = function () { res(r.result || []); };
        r.onerror = function () { res([]); };
      });
    });
  }
  function idbDel(store, key) {
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (res) {
        var r = db.transaction(store, "readwrite").objectStore(store).delete(key);
        r.onsuccess = function () { res(true); };
        r.onerror = function () { res(null); };
      });
    });
  }

  /* ---------------- wav encoding ---------------- */
  function encodeWav(channels, sampleRate) {
    var numCh = channels.length;
    var len = channels[0].length;
    var bytes = 44 + len * numCh * 2;
    var buf = new ArrayBuffer(bytes);
    var view = new DataView(buf);
    function str(off, s) { for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); }
    str(0, "RIFF"); view.setUint32(4, bytes - 8, true); str(8, "WAVE");
    str(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, numCh, true); view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numCh * 2, true); view.setUint16(32, numCh * 2, true);
    view.setUint16(34, 16, true); str(36, "data"); view.setUint32(40, len * numCh * 2, true);
    var off = 44;
    for (var i = 0; i < len; i++) {
      for (var c = 0; c < numCh; c++) {
        var s = Math.max(-1, Math.min(1, channels[c][i]));
        view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        off += 2;
      }
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  function mixToMono(buffer) {
    var n = buffer.length, out = new Float32Array(n), ch = buffer.numberOfChannels;
    for (var c = 0; c < ch; c++) {
      var d = buffer.getChannelData(c);
      for (var i = 0; i < n; i++) out[i] += d[i] / ch;
    }
    return out;
  }

  // Decode anything the browser can read, downmix to mono at 16 kHz, re-encode as 16-bit PCM wav.
  function toRefWav(blob) {
    return blob.arrayBuffer().then(function (ab) {
      return new Promise(function (resolve, reject) {
        var ctx;
        try { ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 }); }
        catch (e) { ctx = new (window.AudioContext || window.webkitAudioContext)(); }
        // decodeAudioData resamples to the context rate, which is what we want.
        var p = ctx.decodeAudioData(ab, function (buf) {
          var mono = mixToMono(buf);
          var wav = encodeWav([mono], buf.sampleRate || ctx.sampleRate || 16000);
          if (ctx.close) { try { ctx.close(); } catch (e) {} }
          resolve(wav);
        }, function (err) {
          if (ctx.close) { try { ctx.close(); } catch (e) {} }
          reject(err || new Error("decode failed"));
        });
        if (p && p.catch) p.catch(function (err) {
          if (ctx.close) { try { ctx.close(); } catch (e) {} }
          reject(err);
        });
      });
    });
  }

  function sniff(bytes) {
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return { ext: "wav", mime: "audio/wav" };
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return { ext: "mp3", mime: "audio/mpeg" };
    if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return { ext: "mp3", mime: "audio/mpeg" };
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return { ext: "ogg", mime: "audio/ogg" };
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return { ext: "flac", mime: "audio/flac" };
    return { ext: "bin", mime: "application/octet-stream" };
  }

  function durationOf(blob) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob);
      var a = new Audio();
      var done = false;
      function fin(d) { if (done) return; done = true; URL.revokeObjectURL(url); resolve(d || 0); }
      a.addEventListener("loadedmetadata", function () { fin(isFinite(a.duration) ? a.duration : 0); });
      a.addEventListener("error", function () { fin(0); });
      setTimeout(function () { fin(0); }, 4000);
      a.src = url;
    });
  }

  /* ---------------- text chunking (same rule as vox.py) ---------------- */
  function splitText(text, limit) {
    limit = limit || CHUNK_LIMIT;
    var raw = String(text).replace(/\r/g, "");
    var parts = raw.split(/(?<=[.!?؟…;؛\n۔])/);
    var chunks = [], cur = "";
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (!p) continue;
      while (p.length > limit) {
        var cut = -1, marks = ["،", ",", "、", " "];
        for (var m = 0; m < marks.length; m++) {
          var idx = p.lastIndexOf(marks[m], limit - 1);
          if (idx > cut) cut = idx;
        }
        cut = cut > Math.floor(limit / 2) ? cut + 1 : limit;
        if (cur) { chunks.push(cur); cur = ""; }
        chunks.push(p.slice(0, cut).trim());
        p = p.slice(cut).trim();
      }
      if (!p) continue;
      if ((cur + p).length <= limit) cur += p;
      else { if (cur) chunks.push(cur); cur = p; }
    }
    if (cur) chunks.push(cur);
    chunks = chunks.filter(function (c) { return c.length; });
    return chunks.length ? chunks : [String(text).trim()];
  }

  /* ---------------- engine calls ---------------- */
  function uploadRef(wavBlob, signal) {
    var fd = new FormData();
    fd.append("files", wavBlob, "ref.wav");
    return fetch(BASE + "/gradio_api/upload", { method: "POST", body: fd, signal: signal })
      .then(function (r) {
        if (!r.ok) throw new Error("upload " + r.status);
        return r.json();
      })
      .then(function (j) {
        if (!j || !j[0]) throw new Error("upload returned nothing");
        return j[0];
      });
  }

  function queueSize() {
    return fetch(BASE + "/gradio_api/queue/status", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { return j && typeof j.queue_size === "number" ? j.queue_size : null; })
      .catch(function () { return null; });
  }

  function startGeneration(text, refPath, promptText, signal) {
    var payload = {
      data: [
        text,
        "",
        { path: refPath, meta: { _type: "gradio.FileData" } },
        true,
        promptText,
        2.0,
        false,
        true
      ]
    };
    return fetch(BASE + "/gradio_api/call/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: signal
    }).then(function (r) {
      if (!r.ok) throw new Error("call " + r.status);
      return r.json();
    }).then(function (j) {
      if (!j || !j.event_id) throw new Error("no event_id");
      return j.event_id;
    });
  }

  // Read the SSE stream; resolve with the first result object on "complete".
  function awaitResult(eventId, signal, onTick) {
    return fetch(BASE + "/gradio_api/call/generate/" + eventId, { signal: signal, cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error("stream " + r.status);
        if (!r.body || !r.body.getReader) {
          return r.text().then(function (t) { return parseSSE(t, onTick); });
        }
        var reader = r.body.getReader();
        var dec = new TextDecoder();
        var buf = "", event = "", result = null, error = null;
        function feed(line) {
          line = line.replace(/\r$/, "");
          if (line.indexOf("event:") === 0) event = line.slice(6).trim();
          else if (line.indexOf("data:") === 0) {
            var raw = line.slice(5).trim();
            var d = null;
            try { d = JSON.parse(raw); } catch (e) { return; }
            if (event === "error") error = d;
            else if (Object.prototype.toString.call(d) === "[object Array]" && d.length) result = d;
            else if (d && typeof d === "object" && !result) {
              if (d.url || d.path) result = [d];
              else if (d.error) error = d;
            }
            if (onTick) onTick(event);
          }
        }
        function pump() {
          return reader.read().then(function (step) {
            if (step.done) {
              buf.split("\n").forEach(feed);
              if (error) throw new Error("demo error: " + JSON.stringify(error).slice(0, 160));
              if (!result) throw new Error("no audio returned");
              return result[0];
            }
            buf += dec.decode(step.value, { stream: true });
            var lines = buf.split("\n");
            buf = lines.pop();
            lines.forEach(feed);
            if (error) { try { reader.cancel(); } catch (e) {} throw new Error("demo error: " + JSON.stringify(error).slice(0, 160)); }
            if (result) { try { reader.cancel(); } catch (e) {} return result[0]; }
            return pump();
          });
        }
        return pump();
      });
  }

  function parseSSE(text, onTick) {
    var event = "", result = null, error = null;
    text.split("\n").forEach(function (line) {
      line = line.replace(/\r$/, "");
      if (line.indexOf("event:") === 0) event = line.slice(6).trim();
      else if (line.indexOf("data:") === 0) {
        var d = null;
        try { d = JSON.parse(line.slice(5).trim()); } catch (e) { return; }
        if (event === "error") error = d;
        else if (Object.prototype.toString.call(d) === "[object Array]" && d.length) result = d;
        if (onTick) onTick(event);
      }
    });
    if (error) throw new Error("demo error");
    if (!result) throw new Error("no audio returned");
    return result[0];
  }

  function fetchAudioBytes(item, signal) {
    var url = item.url && /^https?:/.test(item.url) ? item.url : (BASE + "/gradio_api/file=" + (item.path || ""));
    return fetch(url, { signal: signal }).then(function (r) {
      if (!r.ok) throw new Error("file " + r.status);
      return r.arrayBuffer();
    }).then(function (ab) { return new Uint8Array(ab); });
  }

  function genOnce(text, refPath, promptText, signal, onTick) {
    return startGeneration(text, refPath, promptText, signal)
      .then(function (eventId) { return awaitResult(eventId, signal, onTick); })
      .then(function (item) { return fetchAudioBytes(item, signal); });
  }

  function genWithRetry(text, refPath, promptText, signal, onTick) {
    return genOnce(text, refPath, promptText, signal, onTick).catch(function (err) {
      if (signal && signal.aborted) throw err;
      onTick && onTick("retry");
      return sleep(RETRY_WAIT, signal).then(function () {
        return genOnce(text, refPath, promptText, signal, onTick);
      });
    });
  }

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener("abort", function () { clearTimeout(t); reject(new DOMException("aborted", "AbortError")); });
    });
  }

  /* ---------------- UI: reference clip ---------------- */
  function showClip(blob, name, dur, persist) {
    state.refBlob = blob; state.refName = name; state.refDur = dur;
    var url = URL.createObjectURL(blob);
    el.clipAudio.src = url;
    el.clipName.textContent = name || "مقطع جاهز";
    el.clipDur.textContent = (dur ? dur.toFixed(1) + " ثانية · " : "") + fmtSize(blob.size);
    el.clipBox.classList.add("show");
    el.recLabel.textContent = "المقطع محفوظ، تقدر تولّد على طول";
    el.recBtn.classList.remove("recording");
    el.recIcon.innerHTML = '<path d="M20 6 9 17l-5-5"/>';
    el.recBtn.style.background = "linear-gradient(160deg,#2E9E76,#12775E)";
    el.recBtn.setAttribute("aria-label", "سجّل مقطع جديد");
    updateStep();
    updateReady();
    if (persist) {
      idbPut("kv", { blob: blob, name: name, dur: dur }, "ref").catch(function () {});
    }
  }

  function clearClip() {
    state.refBlob = null; state.refName = ""; state.refDur = 0;
    el.clipAudio.removeAttribute("src");
    el.clipBox.classList.remove("show");
    el.recLabel.textContent = "اضغط وسجّل ٣ لـ ١٠ ثواني";
    el.recBtn.style.background = "";
    el.recIcon.innerHTML = '<rect x="9" y="2" width="6" height="11" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0"></path><path d="M12 18v3"></path>';
    idbDel("kv", "ref").catch(function () {});
    updateStep();
    updateReady();
  }

  /* ---------------- recording ---------------- */
  function pickMime() {
    var list = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/wav"];
    if (!window.MediaRecorder) return "";
    for (var i = 0; i < list.length; i++) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(list[i])) return list[i];
    }
    return "";
  }

  function buildWave() {
    el.wave.innerHTML = "";
    for (var i = 0; i < 28; i++) {
      var b = document.createElement("i");
      el.wave.appendChild(b);
    }
  }

  function startRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("المتصفح ده مش بيدعم التسجيل. ارفع ملف صوت بدل التسجيل.");
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      .then(function (stream) {
        state.stream = stream;
        var mime = pickMime();
        var opts = mime ? { mimeType: mime } : {};
        var rec;
        try { rec = new MediaRecorder(stream, opts); }
        catch (e) { rec = new MediaRecorder(stream); }
        state.mediaRec = rec;
        var chunks = [];
        rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
        rec.onstop = function () {
          var type = (chunks[0] && chunks[0].type) || mime || "audio/webm";
          var blob = new Blob(chunks, { type: type });
          stopStream();
          var dur = (Date.now() - state.recStart) / 1000;
          if (dur < MIN_REC) {
            toast("المقطع قصير. سجّل ٣ ثواني على الأقل.");
            el.recLabel.textContent = "اضغط وسجّل ٣ لـ ١٠ ثواني";
            resetRecUI();
            return;
          }
          state.recording = false;
          resetRecUI();
          saveRecording(blob, dur);
        };
        rec.start(120);
        state.recording = true;
        state.recStart = Date.now();
        el.recBtn.classList.add("recording");
        el.recBtn.style.background = "";
        el.recIcon.innerHTML = '<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>';
        el.recLabel.textContent = "بنسجّل… اضغط تاني عشان توقف";
        el.recTimer.classList.add("show");
        el.recTimer.classList.remove("warn");
        el.wave.classList.add("show");
        buildWave();
        tickRec();
        meter(stream);
      })
      .catch(function (err) {
        var name = (err && err.name) || "";
        if (name === "NotAllowedError" || name === "SecurityError") {
          toast("المايك مرفوض. اسمح للبرنامج بالمايك من إعدادات المتصفح.");
        } else if (name === "NotFoundError") {
          toast("مفيش مايك متاح. ارفع ملف صوت بدل التسجيل.");
        } else {
          toast("مش قادر أفتح المايك. جرّب ترفع ملف صوت.");
        }
      });
  }

  function stopStream() {
    if (state.stream) {
      state.stream.getTracks().forEach(function (t) { t.stop(); });
      state.stream = null;
    }
  }

  function resetRecUI() {
    clearInterval(state.recTimer);
    cancelAnimationFrame(state.waveRAF);
    el.recTimer.classList.remove("show");
    el.wave.classList.remove("show");
    el.recBtn.classList.remove("recording");
    el.recIcon.innerHTML = '<rect x="9" y="2" width="6" height="11" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0"></path><path d="M12 18v3"></path>';
    if (!state.refBlob) el.recBtn.style.background = "";
  }

  function tickRec() {
    var s = (Date.now() - state.recStart) / 1000;
    el.recTime.textContent = fmtTime(s);
    if (s >= MAX_REC - 2) el.recTimer.classList.add("warn");
    if (s >= MAX_REC) {
      if (state.mediaRec && state.mediaRec.state === "recording") state.mediaRec.stop();
      return;
    }
    state.recTimer = setTimeout(tickRec, 200);
  }

  function meter(stream) {
    try {
      var ctx = audioCtx();
      var src = ctx.createMediaStreamSource(stream);
      var an = ctx.createAnalyser();
      an.fftSize = 256;
      src.connect(an);
      var data = new Uint8Array(an.frequencyBinCount);
      var bars = el.wave.children;
      function loop() {
        an.getByteFrequencyData(data);
        for (var i = 0; i < bars.length; i++) {
          var v = data[Math.floor(i * data.length / bars.length)] / 255;
          bars[i].style.height = (5 + v * 17).toFixed(0) + "px";
          bars[i].className = v > 0.45 ? "hot" : "";
        }
        state.waveRAF = requestAnimationFrame(loop);
      }
      loop();
    } catch (e) { /* waveform is decoration */ }
  }

  function saveRecording(blob, dur) {
    el.recLabel.textContent = "بنجهّز المقطع…";
    toRefWav(blob).then(function (wav) {
      return durationOf(wav).then(function (d) {
        showClip(wav, "تسجيل من المايك", d || dur, true);
        toast("المقطع اتسجّل. اكتب اللي اتقال فيه تحت.");
      });
    }).catch(function () {
      // fall back to the raw recording if the browser can't re-encode it
      showClip(blob, "تسجيل من المايك", dur, true);
      toast("المقطع اتسجّل، بس ممكن يحتاج تحويل. لو التوليد فشل جرّب ترفع ملف wav.");
    });
  }

  function handleFile(file) {
    if (!file) return;
    var name = file.name || "ملف صوت";
    el.recLabel.textContent = "بنجهّز الملف…";
    durationOf(file).then(function (d) {
      if (d && (d < 2 || d > 15)) {
        toast("المقطع " + d.toFixed(0) + " ثانية. الأفضل بين ٣ و١٠ ثواني.");
      }
      return toRefWav(file).then(function (wav) {
        return durationOf(wav).then(function (dd) {
          showClip(wav, name, dd || d, true);
          toast("الملف اتظبط وحفظناه على جهازك.");
        });
      }).catch(function () {
        showClip(file, name, d, true);
        toast("الملف اتحفظ زي ما هو. لو التوليد فشل، حوّله لـ wav وجرّب.");
      });
    });
  }

  /* ---------------- steps / readiness ---------------- */
  function updateStep() {
    var hasClip = !!state.refBlob;
    var hasText = el.refText.value.trim().length > 1;
    el.step1.classList.toggle("on", !hasClip || !hasText);
    el.step1.classList.toggle("done", hasClip && hasText);
    el.step2.classList.toggle("on", hasClip && hasText);
    el.step2.classList.toggle("done", el.sayText.value.trim().length > 0);
    el.stepBar.style.width = (hasClip && hasText) ? (el.sayText.value.trim() ? "100%" : "55%") : "0%";
  }

  function updateReady() {
    var ok = !!state.refBlob && el.refText.value.trim().length > 1 && el.sayText.value.trim().length > 0;
    if (state.generating) return;
    el.genBtn.disabled = !ok;
    var need = [];
    if (!state.refBlob) need.push("سجّل مقطع الصوت");
    else if (el.refText.value.trim().length < 2) need.push("اكتب الكلام اللي في المقطع");
    if (!el.sayText.value.trim()) need.push("اكتب الكلام اللي عايز تقوله");
    if (needHint) {
      needHint.textContent = ok ? "" : need.join(" · ");
      needHint.style.display = ok ? "none" : "block";
    }
  }

  function updateCounter() {
    var t = el.sayText.value.trim();
    el.sayCount.textContent = el.sayText.value.length + " حرف";
    var chunks = t ? splitText(t).length : 0;
    el.chunkInfo.textContent = chunks > 1 ? chunks + " أجزاء" : "";
    el.chunkInfo.classList.toggle("over", chunks > 3);
    updateStep();
    updateReady();
  }

  /* ---------------- generation ---------------- */
  function showGen(on) {
    el.genPanel.classList.toggle("show", !!on);
    if (!on) {
      clearInterval(state.elapsedTimer);
      clearInterval(state.queueTimer);
      el.genQueue.style.display = "none";
    }
  }

  function setProgress(done, total, label) {
    el.genTrack.classList.toggle("indet", !(total > 1));
    var pct = total > 1 ? Math.round((done / total) * 100) : 0;
    el.genBar.style.width = pct + "%";
    if (label) el.genTitle.textContent = label;
  }

  function startElapsed() {
    state.genStart = Date.now();
    clearInterval(state.elapsedTimer);
    el.genElapsed.textContent = "0:00";
    state.elapsedTimer = setInterval(function () {
      el.genElapsed.textContent = fmtTime((Date.now() - state.genStart) / 1000);
    }, 1000);
  }

  function startQueueWatch() {
    clearInterval(state.queueTimer);
    function poll() {
      queueSize().then(function (n) {
        if (n === null || !state.generating) { el.genQueue.style.display = "none"; return; }
        el.genQueue.style.display = "";
        el.genQueue.textContent = "الطابور: " + n;
      });
    }
    poll();
    state.queueTimer = setInterval(poll, 4000);
  }

  function showError(title, msg, retryLabel) {
    el.errTitle.textContent = title;
    el.errMsg.textContent = msg;
    el.errRetry.textContent = retryLabel || "جرّب تاني";
    el.errBox.classList.add("show");
  }
  function hideError() { el.errBox.classList.remove("show"); }

  function generate() {
    if (state.generating) { cancelGen(); return; }
    var text = el.sayText.value.trim();
    var promptText = el.refText.value.trim();
    if (!state.refBlob || !promptText || !text) { updateReady(); return; }
    if (text.length > 1200) {
      toast("الكلام طويل جدًا (" + text.length + " حرف). قسّمه على مرتين.");
      return;
    }

    hideError();
    el.resultBox.classList.remove("show");
    state.generating = true;
    state.abort = new AbortController();
    var signal = state.abort.signal;
    el.genBtn.disabled = false;
    el.genBtn.classList.add("btn-ghost");
    el.genBtn.classList.remove("btn-primary");
    el.genBtnTxt.textContent = "إلغاء";
    setStatus("بيولّد…", true);
    showGen(true);
    startElapsed();
    el.genMsg.textContent = "بنرفع المقطع المرجعي…";
    setProgress(0, 1, "بنجهّز المقطع…");

    var chunks = splitText(text);
    var total = chunks.length;
    var audios = [];
    var bytes = [];
    var allBytes = true;

    var refWav = toRefWav(state.refBlob).catch(function () { return state.refBlob; });

    refWav.then(function (wavBlob) {
      return uploadRef(wavBlob, signal);
    }).then(function (refPath) {
      startQueueWatch();
      el.genMsg.textContent = total > 1
        ? "الكلام اتقسم لـ " + total + " أجزاء. كل جزء بياخد دقيقة أو دقيقتين."
        : "الديمو المجاني بياخد دقيقة أو دقيقتين.";
      var chain = Promise.resolve();
      chunks.forEach(function (chunk, i) {
        chain = chain.then(function () {
          if (signal.aborted) throw new DOMException("aborted", "AbortError");
          setProgress(i, total, total > 1 ? "بنعمل الجزء " + (i + 1) + " من " + total : "بنعمل الصوت…");
          el.genMsg.textContent = total > 1
            ? "الجزء " + (i + 1) + " من " + total + " — الديمو المجاني بطيء شوية."
            : "الديمو المجاني بياخد دقيقة أو دقيقتين.";
          return genWithRetry(chunk, refPath, promptText, signal, function (ev) {
            if (ev === "retry") el.genMsg.textContent = "الجزء " + (i + 1) + " ماجاش، بنعيد المحاولة…";
          }).then(function (u8) {
            bytes.push(u8);
            return decodeChunk(u8).then(function (buf) {
              audios.push(buf);
            }).catch(function () { allBytes = false; });
          });
        });
      });
      return chain;
    }).then(function () {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      setProgress(total, total, "بنجمع الصوت…");
      el.genMsg.textContent = "بنجمع الأجزاء في ملف واحد…";
      if (audios.length === total && total > 0) {
        return mergeWav(audios).then(function (blob) { return { blob: blob, ext: "wav", mime: "audio/wav" }; });
      }
      // fallback: raw bytes, joined, format sniffed from the first chunk
      if (bytes.length) {
        var first = sniff(bytes[0]);
        var same = bytes.every(function (b) { var s = sniff(b); return s.ext === first.ext; });
        if (!same) throw new Error("mixed-formats");
        var totalLen = bytes.reduce(function (a, b) { return a + b.length; }, 0);
        var joined = new Uint8Array(totalLen), off = 0;
        bytes.forEach(function (b) { joined.set(b, off); off += b.length; });
        return { blob: new Blob([joined], { type: first.mime }), ext: first.ext, mime: first.mime };
      }
      throw new Error("no-audio");
    }).then(function (out) {
      finishOk(out.blob, out.ext, text);
    }).catch(function (err) {
      if ((err && err.name === "AbortError") || (signal && signal.aborted)) {
        finishCancel();
        return;
      }
      finishErr(err);
    });
  }

  function decodeChunk(u8) {
    return new Promise(function (resolve, reject) {
      var ctx = audioCtx();
      var ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      var p = ctx.decodeAudioData(ab, resolve, reject);
      if (p && p.then) p.then(resolve, reject);
    });
  }

  function mergeWav(buffers) {
    var rate = buffers[0].sampleRate;
    var total = 0;
    buffers.forEach(function (b) { total += b.length; });
    total += Math.round(rate * GAP_SEC) * Math.max(0, buffers.length - 1);
    var out = new Float32Array(total);
    var off = 0, gap = Math.round(rate * GAP_SEC);
    buffers.forEach(function (b, i) {
      var mono = b.numberOfChannels > 1 ? mixToMono(b) : b.getChannelData(0);
      // resample if a chunk came back at another rate
      if (b.sampleRate !== rate) mono = resample(mono, b.sampleRate, rate);
      out.set(mono, off);
      off += mono.length + (i < buffers.length - 1 ? gap : 0);
    });
    return Promise.resolve(encodeWav([out], rate));
  }

  function resample(data, from, to) {
    var ratio = to / from;
    var len = Math.round(data.length * ratio);
    var out = new Float32Array(len);
    for (var i = 0; i < len; i++) {
      var pos = i / ratio, i0 = Math.floor(pos), i1 = Math.min(data.length - 1, i0 + 1), f = pos - i0;
      out[i] = data[i0] * (1 - f) + data[i1] * f;
    }
    return out;
  }

  function finishOk(blob, ext, text) {
    state.generating = false;
    clearInterval(state.elapsedTimer);
    clearInterval(state.queueTimer);
    setStatus("جاهز", false);
    el.genBtn.classList.remove("btn-ghost");
    el.genBtn.classList.add("btn-primary");
    el.genBtnTxt.textContent = "ولّد الصوت";
    el.genBtn.disabled = false;
    showGen(false);

    var stamp = new Date();
    var name = "bawsotak-" + stamp.getFullYear() + ("0" + (stamp.getMonth() + 1)).slice(-2) + ("0" + stamp.getDate()).slice(-2) + "-" + ("0" + stamp.getHours()).slice(-2) + ("0" + stamp.getMinutes()).slice(-2) + "." + ext;
    if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
    state.resultBlob = blob;
    state.resultName = name;
    state.resultUrl = URL.createObjectURL(blob);
    el.resultAudio.src = state.resultUrl;
    el.resultBox.classList.add("show");
    durationOf(blob).then(function (d) {
      el.resultMeta.textContent = (d ? fmtTime(d) + " · " : "") + fmtSize(blob.size);
      addHistory(blob, ext, text, d, name);
    });
    el.resultBox.scrollIntoView({ behavior: "smooth", block: "center" });
    el.resultAudio.play().catch(function () {});
  }

  function finishCancel() {
    state.generating = false;
    clearInterval(state.elapsedTimer);
    clearInterval(state.queueTimer);
    setStatus("جاهز", false);
    el.genBtn.classList.remove("btn-ghost");
    el.genBtn.classList.add("btn-primary");
    el.genBtnTxt.textContent = "ولّد الصوت";
    el.genBtn.disabled = false;
    showGen(false);
    toast("اتلغى التوليد.");
  }

  function finishErr(err) {
    state.generating = false;
    clearInterval(state.elapsedTimer);
    clearInterval(state.queueTimer);
    setStatus("الموقع مشغول", true);
    el.genBtn.classList.remove("btn-ghost");
    el.genBtn.classList.add("btn-primary");
    el.genBtnTxt.textContent = "ولّد الصوت";
    el.genBtn.disabled = false;
    showGen(false);
    var m = (err && err.message) || "";
    if (m === "mixed-formats") {
      showError("مش قادر أجمّع الأجزاء", "الأجزاء رجعت بصيغ مختلفة. جرّب تقصّر النص لسطر واحد أو اتنين.", "جرّب تاني");
    } else if (m === "no-audio") {
      showError("مفيش صوت رجع", "الديمو المجاني مرجّعش صوت. استنى دقيقتين وجرّب تاني.", "جرّب تاني");
    } else {
      showError("الديمو المجاني مشغول", "الموقع المجاني اللي بيعمل الصوت مشغول دلوقتي. استنى دقيقتين وجرّب تاني.", "جرّب تاني");
    }
    setTimeout(function () { setStatus("جاهز", false); }, 4000);
  }

  function cancelGen() {
    if (state.abort) { try { state.abort.abort(); } catch (e) {} }
  }

  /* ---------------- history ---------------- */
  function addHistory(blob, ext, text, dur, name) {
    var item = {
      id: "h" + Date.now(),
      ts: Date.now(),
      text: text.slice(0, 140),
      blob: blob,
      ext: ext,
      dur: dur || 0,
      name: name
    };
    state.history.unshift(item);
    idbPut("history", item).catch(function () {});
    var extra = state.history.slice(6);
    state.history = state.history.slice(0, 6);
    extra.forEach(function (x) { idbDel("history", x.id).catch(function () {}); });
    renderHistory();
  }

  function renderHistory() {
    el.histList.innerHTML = "";
    el.histEmpty.style.display = state.history.length ? "none" : "block";
    el.clearHistBtn.style.display = state.history.length ? "" : "none";
    state.history.forEach(function (item, i) {
      var row = document.createElement("div");
      row.className = "hist-item";
      row.style.animationDelay = (i * 40) + "ms";
      var txt = document.createElement("div");
      txt.className = "txt";
      var b = document.createElement("b");
      b.textContent = item.text || "بدون نص";
      var s = document.createElement("span");
      var d = new Date(item.ts);
      s.textContent = d.toLocaleDateString("ar-EG", { day: "numeric", month: "short" }) + " · " + fmtTime(item.ts ? (item.dur || 0) : 0);
      txt.appendChild(b); txt.appendChild(s);
      var acts = document.createElement("div");
      acts.className = "acts";
      var play = document.createElement("button");
      play.className = "icon-btn play" + (state.playingId === item.id ? " on" : "");
      play.setAttribute("aria-label", "اسمع");
      play.innerHTML = state.playingId === item.id
        ? '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
      play.onclick = function () { togglePlay(item); };
      var dl = document.createElement("button");
      dl.className = "icon-btn";
      dl.setAttribute("aria-label", "نزّل");
      dl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10"></path><path d="m7 11 5 5 5-5"></path><path d="M5 20h14"/></svg>';
      dl.onclick = function () { download(item.blob, item.name || ("bawsotak." + item.ext)); };
      acts.appendChild(play); acts.appendChild(dl);
      row.appendChild(txt); row.appendChild(acts);
      el.histList.appendChild(row);
    });
  }

  function togglePlay(item) {
    if (state.playAudio) { state.playAudio.pause(); state.playAudio = null; }
    if (state.playingId === item.id) { state.playingId = null; renderHistory(); return; }
    var a = new Audio(URL.createObjectURL(item.blob));
    state.playAudio = a;
    state.playingId = item.id;
    renderHistory();
    a.onended = function () { state.playingId = null; renderHistory(); };
    a.play().catch(function () { toast("مش قادر أشغّل الملف ده."); state.playingId = null; renderHistory(); });
  }

  function download(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1500);
    toast("بيتحمّل… " + name);
  }

  /* ---------------- boot ---------------- */
  var needHint = null;
  function injectHint() {
    needHint = document.createElement("p");
    needHint.className = "hint";
    needHint.id = "needHint";
    needHint.style.textAlign = "center";
    needHint.style.marginTop = "8px";
    el.genBtn.parentNode.insertBefore(needHint, el.genBtn.nextSibling);
  }

  function boot() {
    injectHint();
    updateCounter();
    updateReady();

    openDB().then(function () {
      return idbGet("kv", "ref");
    }).then(function (rec) {
      if (rec && rec.blob) showClip(rec.blob, rec.name, rec.dur, false);
      return idbGet("kv", "draft");
    }).then(function (d) {
      if (d && d.say) el.sayText.value = d.say;
      updateCounter();
      return idbAll("history");
    }).then(function (items) {
      items.sort(function (a, b) { return b.ts - a.ts; });
      state.history = items.slice(0, 6);
      renderHistory();
    }).catch(function () {});

    el.recBtn.addEventListener("click", function () {
      if (state.recording) {
        if (state.mediaRec && state.mediaRec.state === "recording") state.mediaRec.stop();
        state.recording = false;
        return;
      }
      if (state.refBlob) {
        // he already has a clip: a tap re-records, so confirm cheaply by just starting
        clearClip();
      }
      startRecording();
    });
    el.uploadBtn.addEventListener("click", function () { el.fileInput.click(); });
    el.fileInput.addEventListener("change", function (e) {
      var f = e.target.files && e.target.files[0];
      handleFile(f);
      e.target.value = "";
    });
    el.redoBtn.addEventListener("click", function () {
      clearClip();
      startRecording();
    });
    el.clearBtn.addEventListener("click", function () {
      clearClip();
      toast("اتمسح المقطع.");
    });
    el.refText.addEventListener("input", function () {
      updateStep(); updateReady();
      idbPut("kv", { refText: el.refText.value }, "reftext").catch(function () {});
    });
    idbGet("kv", "reftext").then(function (r) { if (r && r.refText) { el.refText.value = r.refText; updateStep(); updateReady(); } });
    var draftT = null;
    el.sayText.addEventListener("input", function () {
      updateCounter();
      clearTimeout(draftT);
      draftT = setTimeout(function () {
        idbPut("kv", { say: el.sayText.value }, "draft").catch(function () {});
      }, 600);
    });
    el.genBtn.addEventListener("click", generate);
    el.errRetry.addEventListener("click", function () { hideError(); generate(); });
    el.downloadBtn.addEventListener("click", function () {
      if (state.resultBlob) download(state.resultBlob, state.resultName);
    });
    el.againBtn.addEventListener("click", function () {
      el.sayText.focus();
      el.sayText.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    el.clearHistBtn.addEventListener("click", function () {
      state.history.forEach(function (x) { idbDel("history", x.id).catch(function () {}); });
      state.history = [];
      renderHistory();
      toast("اتمسح السجل.");
    });

    window.addEventListener("scroll", function () {
      el.topbar.classList.toggle("stuck", window.scrollY > 4);
    }, { passive: true });

    if ("serviceWorker" in navigator) {
      window.addEventListener("load", function () {
        navigator.serviceWorker.register("sw.js").catch(function () {});
      });
    }
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();
      state.installEvent = e;
      if (!window.matchMedia("(display-mode: standalone)").matches) el.installBar.classList.add("show");
    });
    el.installBtn.addEventListener("click", function () {
      if (state.installEvent) {
        state.installEvent.prompt();
        state.installEvent = null;
      }
      el.installBar.classList.remove("show");
    });
    el.installX.addEventListener("click", function () { el.installBar.classList.remove("show"); });
    window.addEventListener("appinstalled", function () { el.installBar.classList.remove("show"); });

    // warm the queue indicator once so the header is honest from the start
    queueSize().then(function (n) {
      if (n !== null && n > 0) setStatus("الديمو مشغول (" + n + ")", true);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
