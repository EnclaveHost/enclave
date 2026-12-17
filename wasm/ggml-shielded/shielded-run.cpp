/*
 * shielded-run -- drive a whole GGUF through the shielded ggml backend.
 *
 * Exists because engine builds link their backends statically, so
 * ggml_backend_load_all() short-circuits on `if (!ggml_backend_reg_count())` and
 * GGML_BACKEND_PATH is silently ignored. This loads the module explicitly, then
 * runs an ordinary llama.cpp generation on top of it.
 *
 * What it is for is the measurement, not the tokens: run it once with a worker
 * and once without (SHIELDED_PORT pointing nowhere, AND SHIELDED_LOCAL_EXACT=1:
 * without that switch a dead link computes on the CPU backend in fp32, which is
 * the model's arithmetic but not the field's, and the two runs differ from the
 * first token). The completions must then be
 * CHARACTER-IDENTICAL, because the offloaded path is exact -- so any difference
 * between them is an offload bug, and any difference from a plain CPU run is the
 * fixed-point encoding, which is a separate and much larger effect. Keeping those
 * two apart is the whole point; conflating them is how "the GPU is wrong" and
 * "the encoding is lossy" get mistaken for each other.
 */
#include "llama.h"
#include "ggml-cpu.h"
#include "ggml-backend.h"
#include "ggml.h"
#include "prefix-kv.h"
#include "prefix-kv-llama.h"
#include "prefix-mtp.h"
#include "shielded-sha256.h"
#include "shielded-pads.h"
extern "C" {
#include "tweetnacl.h"
}
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>
#include <cerrno>
#include <fcntl.h>
#include <unistd.h>

#include <dlfcn.h>
#include <thread>
#include <chrono>
typedef void (*stats_fn)(uint64_t*, uint64_t*, uint64_t*, uint64_t*);
static stats_fn shielded_stats = nullptr;

int main(int argc, char **argv) {
    const char *backend = getenv("SHIELDED_SO");
    const char *model_path = argc > 1 ? argv[1] : nullptr;
    const char *prompt = argc > 2 ? argv[2] : "The capital of France is";
    int n_predict = argc > 3 ? atoi(argv[3]) : 8;
    if (!model_path) { fprintf(stderr, "usage: shielded-run <model.gguf> [prompt] [n]\n"); return 2; }

    /* The CPU backend is a separate module in a shared-library build of ggml, and
     * once any module is registered ggml_backend_load_all() stops looking. Load
     * it explicitly, first, so the in-enclave half of the graph has somewhere
     * to run. */
    if (const char *cpu_so = getenv("GGML_CPU_SO")) {
        fprintf(stderr, "[run] cpu backend: %s\n", ggml_backend_load(cpu_so) ? "loaded" : "FAILED TO LOAD");
    }
    if (backend) {
        ggml_backend_reg_t r = ggml_backend_load(backend);
        fprintf(stderr, "[run] shielded backend: %s\n", r ? "loaded" : "FAILED TO LOAD");
        if (!r) return 2;
        /* The counters live in the module ggml dlopened, so reach them the
         * same way rather than linking against it. */
        void *h = dlopen(backend, RTLD_NOW | RTLD_NOLOAD);
        if (!h) h = dlopen(backend, RTLD_NOW);
        shielded_stats = h ? (stats_fn)dlsym(h, "ggml_backend_shielded_stats") : nullptr;
        fprintf(stderr, "[run] stats symbol: %s\n", shielded_stats ? "resolved" : "NOT RESOLVED");
    }
    llama_backend_init();
    for (size_t i = 0; i < ggml_backend_dev_count(); i++)
        fprintf(stderr, "[run] device %zu: %s\n", i, ggml_backend_dev_name(ggml_backend_dev_get(i)));

    llama_model_params mp = llama_model_default_params();
    mp.n_gpu_layers = 0;                       /* no in-enclave card; ACCEL is separate */
    /* SHIELDED_RUN_NO_REPACK=1: keep k-quant weights in their GGUF layout (a repacked
     * expert tensor cannot be offloaded; the app's ENCLAVE_GGML_EXTRA_BUFTS=0). */
    if (const char *nr = getenv("SHIELDED_RUN_NO_REPACK")) if (nr[0] == '1') mp.use_extra_bufts = false;
    llama_model *model = llama_model_load_from_file(model_path, mp);
    if (!model) { fprintf(stderr, "model load failed\n"); return 2; }
    const llama_vocab *vocab = llama_model_get_vocab(model);

    llama_context_params cp = llama_context_default_params();
    cp.n_ctx = 512; cp.n_batch = 512; cp.n_threads = 8; cp.n_threads_batch = 8;
    /* SHIELDED_RUN_THREADS: the CPU backend's thread count. On a phone every
     * scheduler split spins the CPU threadpool up and down (no persistent
     * pool here), so this is the knob that exposes that cost. */
    if (const char *t = getenv("SHIELDED_RUN_THREADS")) { cp.n_threads = cp.n_threads_batch = atoi(t) > 0 ? atoi(t) : 8; }
    llama_context *ctx = llama_init_from_model(model, cp);
    if (!ctx) { fprintf(stderr, "context failed\n"); return 2; }
    /* SHIELDED_RUN_THREADPOOL=1: one persistent CPU threadpool for the whole
     * run. Without it every scheduler split (~150 per token once the matmuls
     * are offloaded) spins the CPU backend's threads up and down; on a phone
     * that is seconds per token (REPORT.md section 12). */
    ggml_threadpool *tp = nullptr;
    if (const char *e = getenv("SHIELDED_RUN_THREADPOOL"); e && *e && strcmp(e, "0")) {
        /* ggml_threadpool_new lives in the CPU backend MODULE (loaded above via
         * GGML_CPU_SO), not in a linked library: resolve it from the process. */
        typedef ggml_threadpool *(*tp_new_fn)(ggml_threadpool_params *);
        /* bionic's RTLD_DEFAULT does not see a library another library dlopened
         * RTLD_LOCAL; open the same module ourselves (same handle) and ask it. */
        void *cpu_h = getenv("GGML_CPU_SO") ? dlopen(getenv("GGML_CPU_SO"), RTLD_NOW) : nullptr;
        tp_new_fn tp_new = (tp_new_fn)dlsym(cpu_h ? cpu_h : RTLD_DEFAULT, "ggml_threadpool_new");
        if (!tp_new) fprintf(stderr, "[run] persistent threadpool: ggml_threadpool_new not found (CPU backend module not loaded?)\n");
        else {
            ggml_threadpool_params tpp = ggml_threadpool_params_default(cp.n_threads);
            tp = tp_new(&tpp);
            llama_attach_threadpool(ctx, tp, tp);
            fprintf(stderr, "[run] persistent threadpool: %d threads\n", cp.n_threads);
        }
    }
    if (!ctx) { fprintf(stderr, "ctx failed\n"); return 2; }

    /* SHIELDED_PREFIX_KV: a signed shared-prefix KV (prefix-kv.h) with
     * SHIELDED_PREFIX_KV_PK (the platform's prefix key) and
     * SHIELDED_PREFIX_FILE (the prefix text the prompt must start with).
     * Verified before anything is loaded. Tokenize the complete prompt once
     * with the uncached policy, and require the cache's exact token prefix. */
    std::vector<llama_token> toks(strlen(prompt) + 16);
    int n = llama_tokenize(vocab, prompt, (int)strlen(prompt), toks.data(), (int)toks.size(), true, false);
    if (n < 0) { fprintf(stderr, "tokenize failed\n"); return 2; }
    toks.resize(n);
    int n_loaded = 0;
    if (const char *kv = getenv("SHIELDED_PREFIX_KV"); kv && *kv) {
        const char *pkh = getenv("SHIELDED_PREFIX_KV_PK"), *pf = getenv("SHIELDED_PREFIX_FILE"), *calib = getenv("SHIELDED_CALIB");
        uint8_t pk[32], digest[32];
        std::string prefix;
        if (!pkh || !sh_pads_hex2bin(pkh, pk, 32) || !pf || !calib) { fprintf(stderr, "[run] SHIELDED_PREFIX_KV needs SHIELDED_PREFIX_KV_PK (64 hex), SHIELDED_PREFIX_FILE and SHIELDED_CALIB\n"); return 2; }
        { FILE *f = fopen(pf, "rb"); if (!f) { fprintf(stderr, "[run] cannot read %s\n", pf); return 2; } char b[65536]; size_t k; while ((k = fread(b, 1, sizeof b, f)) > 0) prefix.append(b, k); fclose(f); }
        { FILE *f = fopen(calib, "rb"); if (!f) { fprintf(stderr, "[run] cannot read %s\n", calib); return 2; } std::string c; char b[65536]; size_t k; while ((k = fread(b, 1, sizeof b, f)) > 0) c.append(b, k); fclose(f);
          uint8_t h[64]; crypto_hash(h, (const uint8_t *)c.data(), c.size()); memcpy(digest, h, 32); }
        if (strncmp(prompt, prefix.c_str(), prefix.size())) { fprintf(stderr, "[run] the prompt does not start with the prefix in %s\n", pf); return 2; }
        char err[256]; sh_prefix_kv_snapshot snapshot{};
        uint8_t model_digest[32]; uint64_t model_bytes = 0;
        if (sh_sha256_file(model_path, model_digest, &model_bytes) || !model_bytes) { fprintf(stderr, "[run] cannot hash model for prefix identity\n"); return 2; }
        int fd; do { fd = open(kv, O_RDONLY | O_CLOEXEC); } while (fd < 0 && errno == EINTR);
        if (fd < 0) { fprintf(stderr, "[run] cannot open prefix KV: %s\n", strerror(errno)); return 2; }
        /* This diagnostic runner has a 512-token context. Bound its one-time
         * private snapshot to 1 GiB before reading host-controlled storage. */
        const int verified = sh_prefix_kv_snapshot_read_v2(kv, fd, pk, model_digest, digest, prefix.data(), prefix.size(),
            size_t(1) << 30, llama_n_ctx(ctx), &snapshot, err, sizeof err);
        close(fd);
        if (verified) { fprintf(stderr, "[run] prefix KV REFUSED: %s\n", err); return 2; }
        sh_prefix_mtp_view compound;
        sh_prefix_kv_snapshot *target_snapshot = &snapshot;
        if (snapshot.size >= 8 && !memcmp(snapshot.bytes, "ENPMTP01", 8)) {
            if (sh_prefix_mtp_open(&snapshot, llama_model_n_embd(model), LLAMA_STATE_SEQ_MAGIC, LLAMA_STATE_SEQ_VERSION,
                                   llama_vocab_n_tokens(vocab), &compound, err, sizeof err)) {
                sh_prefix_kv_snapshot_free(&snapshot);
                fprintf(stderr, "[run] compound prefix REFUSED: %s\n", err); return 2;
            }
            target_snapshot = &compound.target;
            fprintf(stderr, "[run] compound prefix validated; this runner restores target state and has no MTP draft head\n");
        }
        if (sh_prefix_kv_match_tokens(target_snapshot, toks.data(), toks.size(), llama_vocab_n_tokens(vocab), err, sizeof err)) {
            sh_prefix_kv_snapshot_free(&snapshot);
            fprintf(stderr, "[run] prefix KV REFUSED: %s\n", err); return 2;
        }
        const int loaded = sh_prefix_kv_load_snapshot(ctx, target_snapshot, 0, llama_vocab_n_tokens(vocab), err, sizeof err);
        n_loaded = (int)snapshot.n_tokens;
        sh_prefix_kv_snapshot_free(&snapshot);
        if (loaded) { fprintf(stderr, "[run] prefix KV load failed: %s\n", err); return 2; }
        toks.erase(toks.begin(), toks.begin() + n_loaded);
        fprintf(stderr, "[run] prefix KV: %d tokens loaded and verified from %s\n", n_loaded, kv);
    }
    n = (int)toks.size();
    fprintf(stderr, "[run] %d prompt tokens%s\n", n, n_loaded ? " after the prefix" : "");

    llama_batch batch = llama_batch_get_one(toks.data(), n);
    const int64_t t_pp0 = ggml_time_us();
    if (n > 0 && llama_decode(ctx, batch)) { fprintf(stderr, "decode(prompt) failed\n"); return 2; }
    const int64_t t_pp1 = ggml_time_us();

    // Test-only: sit idle between prefill and decode so the pad spill
    // (SHIELDED_PAD_SPILL) can fill, as it does between requests on a server.
    if (const char *idle = getenv("SHIELDED_RUN_IDLE_MS")) {
        const int ms = atoi(idle);
        if (ms > 0 && ms <= 3600000) std::this_thread::sleep_for(std::chrono::milliseconds(ms));
    }

    // Test-only opt-in: compare every logit, not just the selected text, across
    // single-card, pooled and exact CPU runs of the same public prompt.
    FILE *logits_out = nullptr;
    if (const char *path = getenv("SHIELDED_RUN_LOGITS")) {
        logits_out = fopen(path, "wb");
        if (!logits_out) { perror("logits output"); return 2; }
    }
    std::string out;
    llama_token cur = 0;
    int n_gen = 0;
    const char *status = "budget";
    const int64_t t_tg0 = ggml_time_us();
    for (int i = 0; i < n_predict; i++) {
        const float *logits = llama_get_logits_ith(ctx, -1);
        const int n_vocab = llama_vocab_n_tokens(vocab);
        if (logits_out && fwrite(logits, sizeof(float), (size_t)n_vocab, logits_out) != (size_t)n_vocab) {
            perror("logits write"); return 2;
        }
        int best = 0; float bv = logits[0];
        for (int t = 1; t < n_vocab; t++) if (logits[t] > bv) { bv = logits[t]; best = t; }
        cur = best;
        if (llama_vocab_is_eog(vocab, cur)) { status = "eos"; break; }
        char buf[256];
        int L = llama_token_to_piece(vocab, cur, buf, sizeof buf, 0, false);
        llama_batch b1 = llama_batch_get_one(&cur, 1);
        if (llama_decode(ctx, b1)) { status = "decode_failed"; fprintf(stderr, "decode failed at %d\n", i); break; }
        if (L > 0) out.append(buf, L);
        n_gen++;
        if (const char *delay = getenv("SHIELDED_RUN_STEP_MS")) {
            const int ms = atoi(delay);
            if (ms > 0 && ms <= 1000) std::this_thread::sleep_for(std::chrono::milliseconds(ms));
        }
    }
    const int64_t t_tg1 = ggml_time_us();

    uint64_t off = 0, loc = 0, macs = 0, vf = 0;
    if (shielded_stats) shielded_stats(&off, &loc, &macs, &vf);
    const bool failed = vf != 0 || !strcmp(status, "decode_failed");
    if (vf && strcmp(status, "decode_failed")) status = "verification_failed";
    printf("\n=== shielded ===\n");
    printf("status      : %s\n", status);
    printf("prompt      : %s\n", prompt);
    printf("completion  : %s\n", out.c_str());
    printf("offloaded   : %llu nodes\n", (unsigned long long)off);
    printf("local       : %llu nodes\n", (unsigned long long)loc);
    printf("GMAC        : %.2f\n", (double)macs / 1e9);
    printf("verify fail : %llu\n", (unsigned long long)vf);
    printf("prefill     : %d tokens in %.1f ms (%.1f tok/s)\n", n,
           (t_pp1 - t_pp0) / 1e3, n * 1e6 / (double)(t_pp1 - t_pp0));
    if (n_gen && !failed)
        printf("decode      : %d tokens in %.1f ms = %.1f ms/tok (%.2f tok/s)\n", n_gen,
               (t_tg1 - t_tg0) / 1e3, (t_tg1 - t_tg0) / 1e3 / n_gen, n_gen * 1e6 / (double)(t_tg1 - t_tg0));
    if (logits_out) fclose(logits_out);
    llama_free(ctx); llama_model_free(model);
    return failed ? 1 : 0;
}
