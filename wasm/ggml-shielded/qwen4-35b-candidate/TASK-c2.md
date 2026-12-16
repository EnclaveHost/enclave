File: /vm/nn2code/spill/eyesoff35/shielded35/shielded-tee.c

Problem (measured with stack samples): with MoE experts offloaded the link has about 16,000 pad groups. pick_refill_group() scans ALL groups while holding l->pool_mu, on every refill thread, for every pad. The request thread then blocks in take_pads()/release_pads() on that mutex: 23% of decode time is pthread_mutex_lock.

Fix: a queue of groups that just lost pads. take_pads() pushes the group; pick_refill_group() serves the queue first in O(1) and only falls back to the full scan when the queue is empty. All of it under pool_mu, which both functions already hold.

1. cp -p shielded-tee.c shielded-tee.c.bak-c2

2. Four edits with a python heredoc. Assert every anchor occurs exactly once before editing.

(a) In `sh_group`: directly AFTER the line that starts with
    int32_t   sp_last_m;        /* rows the request path last took here
insert:
    bool      rq_queued;        /* on the link's refill queue (pool_mu) */

(b) In `struct sh_link`: directly AFTER the line
    pthread_mutex_t pool_mu;
(keep whatever follows it on that line untouched; insert new lines after that whole line) insert:
    /* Refill queue (pool_mu): groups that lost pads since they were last full,
     * so a refill thread finds its work without scanning every group. */
#define SH_RQ_CAP 65536
    uint32_t  rq[SH_RQ_CAP];
    uint32_t  rq_head, rq_len;

(c) In take_pads(): directly AFTER the line
    g->held += take;
insert:
    if (take > 0 && !g->rq_queued && l->rq_len < SH_RQ_CAP) {
        l->rq[(l->rq_head + l->rq_len) % SH_RQ_CAP] = (uint32_t)(g - l->groups);
        l->rq_len++;
        g->rq_queued = true;
    }

(d) In pick_refill_group(): directly AFTER the line
    const int unit = B < l->refill_unit ? B : l->refill_unit;
insert:
    /* Queue first: a queued group is served while it still qualifies under the
     * same rule as the scan below, and dropped from the queue once it does not. */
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

3. Rebuild: make libggml-shielded.so GGML_SRC=/vm/nn2code/llama-src-new GGML_LIB=/vm/nn2code/llama-build-shared/bin > build-c2.log 2>&1; echo rc=$?
   If the compiler rejects something (for example `bool` or a field name), adapt only that line. Do not change anything else.

Do not run any model. Reply in two sentences only after the tool results show rc=0.
