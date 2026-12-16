File: /vm/nn2code/spill/eyesoff35/shielded35/shielded-tee.c

The refill queue from the last task did not remove the lock contention: when the queue is empty, pick_refill_group() still falls through to the full scan of ~16,000 groups under pool_mu, and that happens several times per exchange (every release_pads() signals a refill thread). Change it so that a link with many groups NEVER uses the per-pick full scan: it serves the queue, and when the queue is empty it may run one scan at most every 5 ms whose only job is to queue every group that has a deficit. Links with few groups (<= 1024) keep the original behaviour untouched.

1. cp -p shielded-tee.c shielded-tee.c.bak-c3

2. Two edits with a python heredoc; assert each anchor occurs exactly once.

(a) In `struct sh_link`, replace the line
    uint32_t  rq_head, rq_len;
with
    uint32_t  rq_head, rq_len;
    double    rq_scan_ms;       /* when the last queue-filling scan ran (pool_mu) */

(b) In pick_refill_group(), replace this exact block (added by the last task):

    while (l->rq_len > 0) {
        const uint32_t gi = l->rq[l->rq_head];
        if ((size_t)gi < l->n_groups) {
            sh_group *c = &l->groups[gi];
            const int d = group_deficit(c);
            if (d > 0 && (c->count + c->generating < unit || d >= unit)) { *deficit = d; return c; }
            c->rq_queued = false;
        }
        l->rq_head = (l->rq_head + 1) % SH_RQ_CAP;
        l->rq_len--;
    }

with:

    if (l->n_groups > 1024) {
        for (int pass = 0; pass < 2; pass++) {
            while (l->rq_len > 0) {
                const uint32_t gi = l->rq[l->rq_head];
                if ((size_t)gi < l->n_groups) {
                    sh_group *c = &l->groups[gi];
                    const int d = group_deficit(c);
                    if (d > 0 && (c->count + c->generating < unit || d >= unit)) { *deficit = d; return c; }
                    c->rq_queued = false;
                }
                l->rq_head = (l->rq_head + 1) % SH_RQ_CAP;
                l->rq_len--;
            }
            if (pass == 1) break;
            const double now = now_ms();
            if (now - l->rq_scan_ms < 5.0) break;
            l->rq_scan_ms = now;
            for (size_t i = 0; i < l->n_groups && l->rq_len < SH_RQ_CAP; i++) {
                sh_group *c = &l->groups[i];
                if (c->rq_queued || group_deficit(c) <= 0) continue;
                l->rq[(l->rq_head + l->rq_len) % SH_RQ_CAP] = (uint32_t)i;
                l->rq_len++;
                c->rq_queued = true;
            }
        }
        return NULL;
    }

(now_ms() must be visible at that point; if the compiler says it is not declared yet, add the forward declaration `static double now_ms(void);` just above pick_refill_group, matching the real definition's signature.)

3. Rebuild: make libggml-shielded.so GGML_SRC=/vm/nn2code/llama-src-new GGML_LIB=/vm/nn2code/llama-build-shared/bin > build-c3.log 2>&1; echo rc=$?

Do not run any model. Reply in two sentences only after the tool results show rc=0.
