# Engine paths and the overflow tier (candidate, 2026-12-18)

**Status: candidate.** Measured on one host (2× V100-class, 1× RTX 3070 Ti, EPYC 9115) against a standalone engine;
not yet run behind a guest, not a default, no release gate passed.

## What it adds

1. **Engine paths** (`cli/engine-paths.mjs`). A path is a runtime directory built for one class of hardware, labelled
   by `path.json` (`{"id":"nvidia-ampere","vendor":"nvidia","backend":"cuda","sm":[86]}`). Each detected device gets
   the path with code for it: for CUDA, a cubin for sm_XY runs on compute capability X.Z for Z >= Y, and an exact
   match wins. A card with no matching build gets none, and the launcher says why. That avoids a binary that cannot
   launch a kernel on the card. Runtimes built before `path.json` existed are recognised by name (`nnrt-gpu-volta` = sm_70).
   AMD (ROCm), Intel (SYCL / Level Zero) and Vulkan become new `vendor` / `backend` values, each with its own detector
   and match rule. Per-path defaults live in each runtime's `engine.env`, and every copy is its own process, so the
   defaults apply per device (Volta switches never reach an Ampere card).
2. **Tiers.** A card that holds the model with room for its KV cache is *primary*. A card that does not is *overflow*:
   it holds attention, the shared layers and the KV cache, while the MoE experts stay in the mapped model file on the
   CPU side. The guest opens a session on an overflow copy only when every primary copy is at its cap, and never
   beyond the overflow copy's own cap. Once everything is full, sessions pack onto the primary copies as before
   (`placement_order` in `wasm/wasmtime-nn-remote.patch`, unit-tested).
3. **Expert streaming.** `ENCLAVE_GGML_N_CPU_MOE` (shim, branch `engine/cpu-moe-overflow`) keeps experts in host memory.
   `ENCLAVE_GGML_MOE_CACHE_MIB` turns on llama's MoE cache (upstream, EXPERIMENTAL): hot experts sit in a device
   buffer, and misses are read from the model file with O_DIRECT into pinned slots and uploaded, rather than paged in.
4. **Launcher** (`cli/run-local.mjs`, `enclave run --shield-plain-overflow UUID|auto`). It starts each overflow copy
   with a soft RAM cap (MemoryHigh, no MemoryLow), low CPU weight and memory-mapped weights. An overflow copy that
   fails to start is dropped without stopping the run. `cli/tools/plain-probe.mjs` load-tests any plain engine over
   its wire protocol.

## Measurements (Qwen4-35B-A3B UD-Q4_K_M, RTX 3070 Ti, 8 CPU threads, RAM cap 12/16 GB)

| Setup | TTFT | Decode |
|---|---|---|
| Experts paged in through mmap, model on the USB RAID5 | 66 s | 0.23 tok/s |
| + MoE cache 3000 MiB, O_DIRECT, model on the USB RAID5 | 76 s | 0.38 tok/s |
| + MoE cache 3500 MiB, O_DIRECT, model on NVMe (`/`) | 1.1–2.1 s | **17–21 tok/s** (1 session) |
| same, 2 sessions | 1.4 / 2.8 s | 21.5 tok/s total (9.5 + 12) |

The difference between the last rows and the others is storage. The volume store's model directory
(`/vm/enclave-volumes/.src/qwen4-35b-a3b-gguf`) is a symlink to the USB RAID5 array
(`/mnt/usb/nn2code/models/enclave-src/…`, NTFS). Direct 2 MiB reads from it run at 0.12–0.27 GB/s, against 4–5 GB/s
from either NVMe (the raw `nvme0n1p1` read 5.0 GB/s, and through dm-crypt on `/` it read 4.0 GB/s). A copy on the USB
array is fine for the primary copies, which load once into anonymous memory, but not for an overflow copy that
streams experts on every token. Point `--shield-plain-overflow-dir` at a copy of the model on NVMe. On this host that
copy is `/vm/nn2code/models/qwen4-35b-a3b-gguf`: the two text shards plus their checksums, without the vision
projector, which also leaves the card more room for the expert cache. Both shards were checked against
`expected-sha256.txt` after copying.

## Behind the guest (2026-12-18)

With 20 concurrent chats, each V100 copy filled to its 8 sessions, 2 chats went to the 3070 Ti at 17–19 tok/s, and
the rest packed back onto the V100s. One run returned an error on the overflow copy. Each session's MTP draft context
needs about 520 MB of compute buffers on the card, and the second one did not fit beside the 3.4 GB expert cache
(`mtp_unavailable`). Overflow copies therefore load without the MTP head (`ENCLAVE_GGML_LOAD_MTP=0`): a drafting turn
decodes plainly there, and the card's memory goes to the experts.

## Not done yet

- The guest's wasmtime has to be rebuilt with the new `wasmtime-nn-remote.patch` before a guest sends sessions to
  the overflow tier. The host side (serving) is unchanged.
- An end-to-end run behind a guest, which means restarting the live engine.
- The release toolchain (`.github/workflows/llamacpp-toolchain.yml`) already builds sm_86 + sm_90 for the tarball.
  The local Ampere runtime used here (`/vm/nn2code/nnrt-gpu-ampere`) was built by hand from `llama-pin-volta`
  `318c890` (shared libraries, `GGML_BACKEND_DL`, `GGML_CPU_ALL_VARIANTS`) with the shim from `engine/cpu-moe-overflow`.
- From strata (github.com/Niko1221/Strata, MIT), worth adding later: a startup probe that refuses a binary with no
  kernels for the card, a hot-expert RAM budget ranked by profile, and cross-layer expert prefetch.
