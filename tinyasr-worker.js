/* TinyASR Offline WebAssembly Worker (dkaraush/tinyasr single-thread SIMD ABI) */
'use strict';

let wasmExports = null;
let wasmMemory = null;
let modelsPtr = 0;
let sessionPtr = 0;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

function memU8() {
  return new Uint8Array(wasmMemory.buffer);
}

function putBytes(bytes) {
  const ptr = wasmExports.tinyasr_alloc(bytes.length);
  memU8().set(bytes, ptr);
  return [ptr, bytes.length];
}

function putCstr(text) {
  return putBytes(enc.encode(String(text || '') + '\0'));
}

function freeBuf(pair) {
  if (!pair || !pair[0]) return;
  if (typeof wasmExports.tinyasr_dealloc === 'function') {
    wasmExports.tinyasr_dealloc(pair[0], pair[1]);
  }
}

function readCstr(ptr) {
  if (!ptr) return '';
  const m = memU8();
  let end = ptr;
  while (end < m.length && m[end] !== 0) end++;
  return dec.decode(m.subarray(ptr, end));
}

function withErr(fn) {
  const errLen = 512;
  const errPtr = wasmExports.tinyasr_alloc(errLen);
  memU8().fill(0, errPtr, errPtr + errLen);
  try {
    return { value: fn(errPtr, errLen), err: readCstr(errPtr) };
  } finally {
    if (typeof wasmExports.tinyasr_dealloc === 'function') {
      wasmExports.tinyasr_dealloc(errPtr, errLen);
    }
  }
}

function withPcm(f32, fn) {
  const byteLen = f32.length * 4;
  const ptr = wasmExports.tinyasr_alloc(byteLen);
  new Float32Array(wasmMemory.buffer, ptr, f32.length).set(f32);
  try {
    return fn(ptr, f32.length);
  } finally {
    if (typeof wasmExports.tinyasr_dealloc === 'function') {
      wasmExports.tinyasr_dealloc(ptr, byteLen);
    }
  }
}

function parseEventsJson(ptr) {
  const raw = readCstr(ptr);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function applySessionContext(sPtr, ctx) {
  if (!sPtr || !ctx || typeof wasmExports.tinyasr_session_set_context !== 'function') return;
  const title = (ctx.title || '').trim();
  const desc = (ctx.desc || '').trim();
  const cap = (ctx.caption || '').trim();
  if (!title && !desc && !cap) return;
  const tBuf = title ? putCstr(title) : [0, 0];
  const dBuf = desc ? putCstr(desc) : [0, 0];
  const cBuf = cap ? putCstr(cap) : [0, 0];
  try {
    wasmExports.tinyasr_session_set_context(sPtr, tBuf[0], dBuf[0], cBuf[0], Number(ctx.score) || 2.0);
  } catch (e) {
    // Context biasing is optional; ignore if build omits it
  } finally {
    freeBuf(tBuf);
    freeBuf(dBuf);
    freeBuf(cBuf);
  }
}

function applyFileContext(fPtr, ctx) {
  if (!fPtr || !ctx || typeof wasmExports.tinyasr_file_set_context !== 'function') return;
  const title = (ctx.title || '').trim();
  const desc = (ctx.desc || '').trim();
  const cap = (ctx.caption || '').trim();
  if (!title && !desc && !cap) return;
  const tBuf = title ? putCstr(title) : [0, 0];
  const dBuf = desc ? putCstr(desc) : [0, 0];
  const cBuf = cap ? putCstr(cap) : [0, 0];
  try {
    wasmExports.tinyasr_file_set_context(fPtr, tBuf[0], dBuf[0], cBuf[0], Number(ctx.score) || 2.0);
  } catch (e) {
  } finally {
    freeBuf(tBuf);
    freeBuf(dBuf);
    freeBuf(cBuf);
  }
}

async function handleInit(msg) {
  try {
    if (sessionPtr && wasmExports) {
      wasmExports.tinyasr_session_free(sessionPtr);
      sessionPtr = 0;
    }
    if (modelsPtr && wasmExports && typeof wasmExports.tinyasr_free === 'function') {
      wasmExports.tinyasr_free(modelsPtr);
      modelsPtr = 0;
    }

    const wasmBytes = new Uint8Array(msg.wasm);
    const asrBytes = new Uint8Array(msg.asr);
    const vadBytes = new Uint8Array(msg.vad);

    const env = { now: () => performance.now() / 1000 };
    const { instance } = await WebAssembly.instantiate(wasmBytes, { env });
    wasmExports = instance.exports;
    wasmMemory = wasmExports.memory;

    const asrBuf = putBytes(asrBytes);
    const vadBuf = putBytes(vadBytes);
    let res;
    try {
      res = withErr((errPtr, errLen) =>
        wasmExports.tinyasr_load(asrBuf[0], asrBuf[1], vadBuf[0], vadBuf[1], errPtr, errLen)
      );
    } finally {
      freeBuf(asrBuf);
      freeBuf(vadBuf);
    }

    if (!res.value) {
      throw new Error(res.err || 'خطا در بارگذاری مدل TinyASR در WebAssembly');
    }
    modelsPtr = res.value;

    const langs = [];
    if (typeof wasmExports.tinyasr_lang_count === 'function' && typeof wasmExports.tinyasr_lang === 'function') {
      const cnt = wasmExports.tinyasr_lang_count(modelsPtr);
      for (let i = 0; i < cnt; i++) {
        langs.push(readCstr(wasmExports.tinyasr_lang(modelsPtr, i)));
      }
    }
    const ver = typeof wasmExports.tinyasr_version === 'function' ? wasmExports.tinyasr_version() : 10;
    self.postMessage({ type: 'ready', version: ver, langs });
  } catch (err) {
    self.postMessage({ type: 'error', stage: 'init', message: String(err && err.message ? err.message : err) });
  }
}

function handleStart(msg) {
  try {
    if (!modelsPtr || !wasmExports) throw new Error('مدل TinyASR هنوز آماده نشده است');
    if (sessionPtr) {
      wasmExports.tinyasr_session_free(sessionPtr);
      sessionPtr = 0;
    }
    const langCode = msg.lang || 'fa';
    const beam = typeof msg.beam === 'number' ? msg.beam : 4;
    const clockPtr = typeof wasmExports.tinyasr_clock === 'function' ? wasmExports.tinyasr_clock() : 0;
    const langBuf = putCstr(langCode);
    let res;
    try {
      res = withErr((errPtr, errLen) =>
        wasmExports.tinyasr_session_new(modelsPtr, langBuf[0], clockPtr, beam, 0, errPtr, errLen)
      );
    } finally {
      freeBuf(langBuf);
    }
    if (!res.value) {
      throw new Error(res.err || 'شروع نشست صوتی TinyASR ناموفق بود');
    }
    sessionPtr = res.value;
    applySessionContext(sessionPtr, msg.context);
    self.postMessage({ type: 'started', lang: langCode });
  } catch (err) {
    self.postMessage({ type: 'error', stage: 'start', message: String(err && err.message ? err.message : err) });
  }
}

function handlePush(msg) {
  if (!sessionPtr || !wasmExports) return;
  try {
    const pcm = msg.pcm instanceof Float32Array ? msg.pcm : new Float32Array(msg.pcm);
    if (!pcm.length) return;
    const ev = withPcm(pcm, (ptr, len) => parseEventsJson(wasmExports.tinyasr_session_push(sessionPtr, ptr, len)));
    if (ev.length) {
      self.postMessage({ type: 'events', events: ev });
    }
  } catch (err) {
    self.postMessage({ type: 'error', stage: 'push', message: String(err && err.message ? err.message : err) });
  }
}

function handleStop() {
  if (!sessionPtr || !wasmExports) {
    self.postMessage({ type: 'stopped', events: [] });
    return;
  }
  try {
    const ev = parseEventsJson(wasmExports.tinyasr_session_finish(sessionPtr));
    wasmExports.tinyasr_session_free(sessionPtr);
    sessionPtr = 0;
    self.postMessage({ type: 'stopped', events: ev });
  } catch (err) {
    sessionPtr = 0;
    self.postMessage({ type: 'error', stage: 'stop', message: String(err && err.message ? err.message : err) });
  }
}

function handleTranscribeFile(msg) {
  try {
    if (!modelsPtr || !wasmExports) throw new Error('مدل TinyASR هنوز آماده نشده است');
    const pcm = msg.pcm instanceof Float32Array ? msg.pcm : new Float32Array(msg.pcm);
    const langCode = msg.lang || 'fa';
    const beam = typeof msg.beam === 'number' ? msg.beam : 4;
    const langBuf = putCstr(langCode);
    let res;
    try {
      res = withErr((errPtr, errLen) =>
        wasmExports.tinyasr_file_new(modelsPtr, langBuf[0], beam, errPtr, errLen)
      );
    } finally {
      freeBuf(langBuf);
    }
    if (!res.value) {
      throw new Error(res.err || 'شروع پردازش فایل صوتی ناموفق بود');
    }
    const fPtr = res.value;
    applyFileContext(fPtr, msg.context);

    const words = [];
    const CHUNK = 16000; // 1 second at 16 kHz
    const total = pcm.length || 1;
    try {
      for (let off = 0; off < pcm.length; off += CHUNK) {
        const slice = pcm.subarray(off, Math.min(off + CHUNK, pcm.length));
        withPcm(slice, (ptr, len) => wasmExports.tinyasr_file_push(fPtr, ptr, len));
        let p;
        while ((p = wasmExports.tinyasr_file_next(fPtr)) !== 0) {
          const arr = parseEventsJson(p);
          for (let i = 0; i < arr.length; i++) words.push(arr[i]);
        }
        const pct = Math.min(96, Math.round(((off + slice.length) / total) * 95));
        self.postMessage({ type: 'file_progress', pct });
      }
      wasmExports.tinyasr_file_finish(fPtr);
      let p;
      while ((p = wasmExports.tinyasr_file_next(fPtr)) !== 0) {
        const arr = parseEventsJson(p);
        for (let i = 0; i < arr.length; i++) words.push(arr[i]);
      }
    } finally {
      wasmExports.tinyasr_file_free(fPtr);
    }
    self.postMessage({ type: 'file_done', words });
  } catch (err) {
    self.postMessage({ type: 'error', stage: 'file', message: String(err && err.message ? err.message : err) });
  }
}

self.onmessage = e => {
  const msg = e.data;
  if (!msg || !msg.type) return;
  if (msg.type === 'init') handleInit(msg);
  else if (msg.type === 'start') handleStart(msg);
  else if (msg.type === 'push') handlePush(msg);
  else if (msg.type === 'stop') handleStop();
  else if (msg.type === 'file') handleTranscribeFile(msg);
};
