// switch-evidence: every NVSwitch's attestation evidence over a caller's nonce, through NVIDIA's NSCQ library, as JSON.
//   switch-evidence <nonce: 64 hex>
// {"switches":[{"uuid":…,"tnvl":n,"report":"<hex>","certChain":"<base64 PEM>"}…]} or {"switches":[],"error":"…"}.
// Nothing here judges anything: cli/nvidia-gpu.mjs (verifySwitch, verifyTopology) verifies what this prints.
// libnvidia-nscq is loaded at run time; the types and paths below are NSCQ's (nvtrust nv_switch_verifier/nscq/
// nscq_attestation.h and nscq_attestation_path.h, API 2.0.0). pcie_mode: bit 0 = TNVL (trusted NVLink), bit 1 = locked.
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef int8_t nscq_rc_t;
typedef struct nscq_session_st *nscq_session_t;
typedef struct { uint8_t bytes[16]; } nscq_uuid_t;
typedef struct { char data[64]; } nscq_label_t;
typedef struct { uint32_t report_size; uint8_t report[0x2000]; } nscq_attestation_report_t;
typedef struct { uint8_t cert_chain[0x1400]; uint32_t cert_chain_size; } nscq_attestation_certificate_t;
typedef struct { nscq_rc_t rc; nscq_session_t session; } nscq_session_result_t;
typedef void (*nscq_fn_t)(void);

#define MAXSW 64
static struct { char label[64]; int tnvl; uint32_t rsize, csize; uint8_t report[0x2000]; uint8_t cert[0x1400]; int have_r, have_c; } sw[MAXSW];
static int nsw;
static nscq_rc_t (*to_label)(const nscq_uuid_t *, nscq_label_t *, uint32_t);

static int find(const nscq_uuid_t *dev) {
  nscq_label_t l; memset(&l, 0, sizeof l);
  if (!dev || to_label(dev, &l, 0) < 0) return -1;
  for (int i = 0; i < nsw; i++) if (!strncmp(sw[i].label, l.data, 63)) return i;
  return -1;
}
static void on_uuid(const nscq_uuid_t *dev, nscq_rc_t rc, const nscq_uuid_t *uuid, void *ud) {
  (void)dev; (void)ud;
  if (rc < 0 || !uuid || nsw >= MAXSW) return;
  nscq_label_t l; memset(&l, 0, sizeof l);
  if (to_label(uuid, &l, 0) < 0) return;
  memset(&sw[nsw], 0, sizeof sw[nsw]); sw[nsw].tnvl = -1;
  memcpy(sw[nsw].label, l.data, 63); sw[nsw].label[63] = 0; nsw++;
}
static void on_mode(const nscq_uuid_t *dev, nscq_rc_t rc, int8_t mode, void *ud) { (void)ud; int i = find(dev); if (i >= 0 && rc >= 0) sw[i].tnvl = mode; }
static void on_cert(const nscq_uuid_t *dev, nscq_rc_t rc, nscq_attestation_certificate_t c, void *ud) {
  (void)ud; int i = find(dev);
  if (i < 0 || rc < 0 || c.cert_chain_size > sizeof c.cert_chain) return;
  memcpy(sw[i].cert, c.cert_chain, c.cert_chain_size); sw[i].csize = c.cert_chain_size; sw[i].have_c = 1;
}
static void on_report(const nscq_uuid_t *dev, nscq_rc_t rc, nscq_attestation_report_t r, void *ud) {
  (void)ud; int i = find(dev);
  if (i < 0 || rc < 0 || r.report_size > sizeof r.report) return;
  memcpy(sw[i].report, r.report, r.report_size); sw[i].rsize = r.report_size; sw[i].have_r = 1;
}
static void b64(const unsigned char *p, unsigned n) {
  static const char *t = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (unsigned i = 0; i < n; i += 3) {
    unsigned v = p[i] << 16 | (i + 1 < n ? p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
    putchar(t[v >> 18 & 63]); putchar(t[v >> 12 & 63]); putchar(i + 1 < n ? t[v >> 6 & 63] : '='); putchar(i + 2 < n ? t[v & 63] : '=');
  }
}

int main(int argc, char **argv) {
  if (argc != 2 || strlen(argv[1]) != 64) { fprintf(stderr, "usage: switch-evidence <nonce: 64 hex>\n"); return 2; }
  uint8_t nonce[32];
  for (int i = 0; i < 32; i++) { unsigned x; if (sscanf(argv[1] + 2 * i, "%2x", &x) != 1) { fprintf(stderr, "bad nonce\n"); return 2; } nonce[i] = (uint8_t)x; }
  void *h = dlopen("libnvidia-nscq.so.2", RTLD_NOW);
  if (!h) h = dlopen("libnvidia-nscq.so", RTLD_NOW);
  if (!h) { printf("{\"switches\":[],\"error\":\"libnvidia-nscq is not installed (no NVSwitch driver stack on this host)\"}\n"); return 0; }
  nscq_session_result_t (*create)(uint32_t) = (nscq_session_result_t (*)(uint32_t))dlsym(h, "nscq_session_create");
  void (*destroy)(nscq_session_t) = (void (*)(nscq_session_t))dlsym(h, "nscq_session_destroy");
  nscq_rc_t (*observe)(nscq_session_t, const char *, nscq_fn_t, void *, uint32_t) = (nscq_rc_t (*)(nscq_session_t, const char *, nscq_fn_t, void *, uint32_t))dlsym(h, "nscq_session_path_observe");
  nscq_rc_t (*set_input)(nscq_session_t, uint32_t, void *, uint32_t) = (nscq_rc_t (*)(nscq_session_t, uint32_t, void *, uint32_t))dlsym(h, "nscq_session_set_input");
  to_label = (nscq_rc_t (*)(const nscq_uuid_t *, nscq_label_t *, uint32_t))dlsym(h, "nscq_uuid_to_label");
  if (!create || !observe || !set_input || !to_label) { printf("{\"switches\":[],\"error\":\"this NSCQ has no attestation interface\"}\n"); return 0; }
  nscq_session_result_t s = create(1);   // NSCQ_SESSION_CREATE_MOUNT_DEVICES
  if (s.rc < 0) { printf("{\"switches\":[],\"error\":\"NSCQ session: rc %d\"}\n", s.rc); return 0; }
  observe(s.session, "/drv/nvswitch/{device}/uuid", (nscq_fn_t)on_uuid, NULL, 0);
  char path[160];
  for (int i = 0; i < nsw; i++) {
    snprintf(path, sizeof path, "/%.63s/config/pcie_mode", sw[i].label); observe(s.session, path, (nscq_fn_t)on_mode, NULL, 0);
    snprintf(path, sizeof path, "/%.63s/config/certificate", sw[i].label); observe(s.session, path, (nscq_fn_t)on_cert, NULL, 0);
    set_input(s.session, 0, nonce, sizeof nonce);
    snprintf(path, sizeof path, "/%.63s/config/attestation_report", sw[i].label); observe(s.session, path, (nscq_fn_t)on_report, NULL, 0);
  }
  if (destroy) destroy(s.session);
  printf("{\"switches\":[");
  for (int i = 0; i < nsw; i++) {
    printf("%s{\"uuid\":\"%s\",\"tnvl\":%d", i ? "," : "", sw[i].label, sw[i].tnvl);
    if (sw[i].have_r) { printf(",\"report\":\""); for (uint32_t k = 0; k < sw[i].rsize; k++) printf("%02x", sw[i].report[k]); printf("\""); }
    if (sw[i].have_c) { printf(",\"certChain\":\""); b64(sw[i].cert, sw[i].csize); printf("\""); }
    printf("}");
  }
  printf("]}\n");
  return 0;
}
