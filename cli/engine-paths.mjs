// Engine paths: which build of the plain engine each device of this host runs, and in which tier.
//
// A PATH is a runtime directory (wasmtime + libenclave_llama + the ggml backends, as `enclave run --shield-plain-gpu`
// expects) built for one class of hardware, e.g. the CUDA backend compiled for sm_70 (Volta) or sm_86 (Ampere). It
// says what it is in `path.json` beside its `engine.env` (the switches that build is meant to run with):
//
//   { "id": "nvidia-ampere", "vendor": "nvidia", "backend": "cuda", "sm": [86] }      a CUDA build, its real archs
//   { "id": "cpu",           "vendor": "cpu",    "backend": "cpu" }                    no card at all
//
// A device gets the path whose code runs on it best: for CUDA, a cubin for sm_XY runs on compute capability X.Z for
// Z >= Y (same major), so an exact match wins, then the highest compatible minor. A card no path has code for gets
// none, said once, instead of a binary that cannot launch a kernel there (a sm_86 build on a V100 fails at the
// first launch, or worse, silently). Other vendors (AMD/ROCm, Intel/SYCL or Level Zero, Vulkan) are new `vendor` /
// `backend` values with their own detector and matching rule below; nothing else here changes for them.
//
// TIERS: a card that holds the whole model with room for its KV cache is PRIMARY (sessions spread over these first).
// A card that does not is OVERFLOW: it keeps attention, the shared layers and the KV cache, with the experts of a
// mixture-of-experts model in host memory on the CPU (ENCLAVE_GGML_N_CPU_MOE) and paged from the model file under a
// memory cap. Sessions reach the overflow tier only once every primary card is full (wasmtime-nn-remote.patch).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// ------------------------------------------------------------------------------------------------ devices

/** NVIDIA cards from `nvidia-smi`: { vendor, uuid, index, name, cc: [major, minor], memMiB }. Missing tool: []. */
export function detectNvidia({ run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }) } = {}) {
  const r = run('nvidia-smi', ['--query-gpu=index,uuid,name,compute_cap,memory.total', '--format=csv,noheader,nounits']);
  if (!r || r.status !== 0 || !r.stdout) return [];
  return parseNvidiaSmi(r.stdout);
}

export function parseNvidiaSmi(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const f = line.split(',').map((s) => s.trim());
    if (f.length < 5 || !/^GPU-/.test(f[1])) continue;
    const m = /^(\d+)\.(\d+)$/.exec(f[3]);
    if (!m) continue;
    out.push({ vendor: 'nvidia', index: Number(f[0]), uuid: f[1], name: f[2], cc: [Number(m[1]), Number(m[2])], memMiB: Number(f[4]) });
  }
  return out;
}

/** Every accelerator this host has. AMD (rocm-smi / amd-smi) and Intel (xpu-smi / sycl-ls) detectors go here. */
export function detectDevices(opts = {}) {
  return [...detectNvidia(opts)];
}

// ------------------------------------------------------------------------------------------------ paths

// Runtimes built before path.json existed: what they are, by directory name (kept so an older install still works).
const LEGACY = {
  'nnrt-gpu-volta': { id: 'nvidia-volta', vendor: 'nvidia', backend: 'cuda', sm: [70] },
};

/** The paths under `root` (directories with a wasmtime binary): [{ dir, id, vendor, backend, sm? }]. */
export function readPaths(root, { exists = fs.existsSync, readFile = (p) => fs.readFileSync(p, 'utf8'), list = (d) => fs.readdirSync(d) } = {}) {
  if (!exists(root)) return [];
  const out = [];
  for (const name of list(root).sort()) {
    const dir = path.join(root, name);
    if (!exists(path.join(dir, 'wasmtime'))) continue;
    let meta = null;
    if (exists(path.join(dir, 'path.json'))) {
      try { meta = JSON.parse(readFile(path.join(dir, 'path.json'))); } catch { meta = null; }
    }
    meta = meta || LEGACY[name];
    if (!meta || !meta.vendor || !meta.backend) continue;   // a runtime that does not say what it runs on is not chosen
    out.push({ dir, id: meta.id || name, vendor: meta.vendor, backend: meta.backend, ...(meta.sm ? { sm: meta.sm.map(Number) } : {}) });
  }
  return out;
}

/** How well `p` runs on `dev`: higher is better, null = it cannot. */
export function pathScore(dev, p) {
  if (dev.vendor !== p.vendor) return null;
  if (p.vendor === 'nvidia' && p.backend === 'cuda') {
    const [maj, min] = dev.cc;
    let best = null;
    for (const sm of p.sm || []) {
      const smMaj = Math.floor(sm / 10), smMin = sm % 10;
      if (smMaj !== maj || smMin > min) continue;          // cubin compatibility: same major, minor not above the card's
      const s = smMin === min ? 1000 : 100 + smMin;        // exact arch first, then the closest lower minor
      if (best === null || s > best) best = s;
    }
    return best;
  }
  return null;
}

/** The best path for one device, or null with the reason. */
export function choosePath(dev, paths) {
  let best = null;
  for (const p of paths) {
    const s = pathScore(dev, p);
    if (s !== null && (!best || s > best.score)) best = { path: p, score: s };
  }
  if (best) return { path: best.path };
  const have = paths.filter((p) => p.vendor === dev.vendor).map((p) => `${p.id}${p.sm ? ` (sm_${p.sm.join(',sm_')})` : ''}`);
  const what = dev.cc ? `compute capability ${dev.cc.join('.')}` : dev.vendor;
  return { path: null, why: `${dev.name} (${dev.uuid}, ${what}): no engine build has code for it${have.length ? `; installed: ${have.join(', ')}` : ''}` };
}

// ------------------------------------------------------------------------------------------------ plan

/**
 * Split the host's devices into tiers for a model of `modelBytes` (its GGUF files) with `kvBytes` of KV cache and
 * compute buffers for the primary session count. `exclude`: device uuids reserved for something else (the Shield
 * worker's card). Returns { primary: [{ dev, path }], overflow: [{ dev, path }], skipped: [why] }.
 */
export function planTiers({ devices, paths, modelBytes, kvBytes = 0, headroom = 0.92, exclude = [] }) {
  const primary = [], overflow = [], skipped = [];
  for (const dev of devices) {
    if (exclude.includes(dev.uuid)) continue;
    const c = choosePath(dev, paths);
    if (!c.path) { skipped.push(c.why); continue; }
    const usable = dev.memMiB * 1024 * 1024 * headroom;
    (usable >= modelBytes + kvBytes ? primary : overflow).push({ dev, path: c.path });
  }
  return { primary, overflow, skipped };
}

/** Bytes of the model's .gguf files in `dir` (projectors for vision, mmproj*, are not part of the text model). */
export function modelBytes(dir, { list = (d) => fs.readdirSync(d), size = (p) => fs.statSync(p).size } = {}) {
  return list(dir).filter((n) => n.endsWith('.gguf') && !/^mmproj/i.test(n)).reduce((a, n) => a + size(path.join(dir, n)), 0);
}
