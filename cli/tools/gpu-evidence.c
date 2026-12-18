// gpu-evidence: a card's confidential-computing evidence over a caller's nonce, through NVML, as one line of JSON.
//   gpu-evidence <GPU-uuid> <nonce: 64 hex>
// {"uuid":…,"cc":{"feature":n,"environment":n,"devtools":n},"report":"<hex>","certChain":"<base64 PEM>"} on a card in CC mode;
// {"uuid":…,"cc":…,"error":"…"} otherwise. Nothing here judges anything: cli/nvidia-gpu.mjs verifies what this prints.
// libnvidia-ml is loaded at run time (no NVML headers or link-time dependency); the structs below are NVML's
// (nvml.h: nvmlConfComputeSystemState_t, nvmlConfComputeGpuAttestationReport_t, nvmlConfComputeGpuCertificate_t).
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef int nvmlReturn_t;
typedef void *nvmlDevice_t;
typedef struct { unsigned int environment, ccFeature, devToolsMode; } cc_state_t;
typedef struct {
  unsigned int isCecAttestationReportPresent, attestationReportSize, cecAttestationReportSize;
  unsigned char nonce[0x20];
  unsigned char attestationReport[0x2000];
  unsigned char cecAttestationReport[0x1000];
} cc_report_t;
typedef struct {
  unsigned int certChainSize, attestationCertChainSize;
  unsigned char certChain[0x1000];
  unsigned char attestationCertChain[0x1400];
} cc_cert_t;

static void json_str(const char *s) {
  putchar('"');
  for (; *s; s++) { if (*s == '"' || *s == '\\') putchar('\\'); if ((unsigned char)*s >= 0x20) putchar(*s); }
  putchar('"');
}
static void b64(const unsigned char *p, unsigned n) {
  static const char *t = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (unsigned i = 0; i < n; i += 3) {
    unsigned v = p[i] << 16 | (i + 1 < n ? p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
    putchar(t[v >> 18 & 63]); putchar(t[v >> 12 & 63]);
    putchar(i + 1 < n ? t[v >> 6 & 63] : '='); putchar(i + 2 < n ? t[v & 63] : '=');
  }
}

int main(int argc, char **argv) {
  if (argc != 3 || strlen(argv[2]) != 64) { fprintf(stderr, "usage: gpu-evidence <GPU-uuid> <nonce: 64 hex>\n"); return 2; }
  unsigned char nonce[32];
  for (int i = 0; i < 32; i++) { unsigned x; if (sscanf(argv[2] + 2 * i, "%2x", &x) != 1) { fprintf(stderr, "bad nonce\n"); return 2; } nonce[i] = (unsigned char)x; }
  printf("{\"uuid\":"); json_str(argv[1]);
  void *h = dlopen("libnvidia-ml.so.1", RTLD_NOW);
  if (!h) { printf(",\"error\":\"libnvidia-ml.so.1 is not available\"}\n"); return 0; }
  nvmlReturn_t (*init)(void) = (nvmlReturn_t (*)(void))dlsym(h, "nvmlInit_v2");
  const char *(*errstr)(nvmlReturn_t) = (const char *(*)(nvmlReturn_t))dlsym(h, "nvmlErrorString");
  nvmlReturn_t (*by_uuid)(const char *, nvmlDevice_t *) = (nvmlReturn_t (*)(const char *, nvmlDevice_t *))dlsym(h, "nvmlDeviceGetHandleByUUID");
  nvmlReturn_t (*sys_state)(cc_state_t *) = (nvmlReturn_t (*)(cc_state_t *))dlsym(h, "nvmlSystemGetConfComputeState");
  nvmlReturn_t (*get_report)(nvmlDevice_t, cc_report_t *) = (nvmlReturn_t (*)(nvmlDevice_t, cc_report_t *))dlsym(h, "nvmlDeviceGetConfComputeGpuAttestationReport");
  nvmlReturn_t (*get_cert)(nvmlDevice_t, cc_cert_t *) = (nvmlReturn_t (*)(nvmlDevice_t, cc_cert_t *))dlsym(h, "nvmlDeviceGetConfComputeGpuCertificate");
#define FAIL(what, rc) do { printf(",\"error\":"); char b[256]; snprintf(b, sizeof b, "%s: %s", what, errstr ? errstr(rc) : "error"); json_str(b); printf("}\n"); return 0; } while (0)
  nvmlReturn_t rc;
  if (!init || !by_uuid) { printf(",\"error\":\"this NVML has no device lookup\"}\n"); return 0; }
  if ((rc = init())) FAIL("nvmlInit", rc);
  nvmlDevice_t dev;
  if ((rc = by_uuid(argv[1], &dev))) FAIL("no such GPU", rc);
  cc_state_t st = {0};
  if (!sys_state) { printf(",\"error\":\"this NVML predates confidential computing\"}\n"); return 0; }
  if ((rc = sys_state(&st))) FAIL("confidential-computing state", rc);
  printf(",\"cc\":{\"feature\":%u,\"environment\":%u,\"devtools\":%u}", st.ccFeature, st.environment, st.devToolsMode);
  if (!st.ccFeature) { printf(",\"error\":\"confidential computing is off on this system\"}\n"); return 0; }
  if (!get_report || !get_cert) { printf(",\"error\":\"this NVML cannot read GPU attestation reports\"}\n"); return 0; }
  static cc_report_t rep; static cc_cert_t cert;
  memset(&rep, 0, sizeof rep); memcpy(rep.nonce, nonce, 32);
  if ((rc = get_report(dev, &rep))) FAIL("attestation report", rc);
  if ((rc = get_cert(dev, &cert))) FAIL("attestation certificate", rc);
  if (rep.attestationReportSize > sizeof rep.attestationReport || cert.attestationCertChainSize > sizeof cert.attestationCertChain)
    { printf(",\"error\":\"NVML returned an oversized report\"}\n"); return 0; }
  printf(",\"report\":\"");
  for (unsigned i = 0; i < rep.attestationReportSize; i++) printf("%02x", rep.attestationReport[i]);
  printf("\",\"certChain\":\""); b64(cert.attestationCertChain, cert.attestationCertChainSize); printf("\"}\n");
  return 0;
}
