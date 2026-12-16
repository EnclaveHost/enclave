#include <cuda_runtime.h>
#include <cstdio>
#include <chrono>
static double now(){return std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now().time_since_epoch()).count();}
// "big": reads `mb` MB with many blocks (bandwidth bound, ~40 us for 26 MB). "small": one tiny dependent step.
__global__ void big(const int * w, float * out, const int len) {
    const int * p = w + ((long) blockIdx.x*blockDim.y + threadIdx.y)*len*32; int s = 0;
    for (int k = 0; k < len; k++) s += p[k*32 + threadIdx.x];
    for (int o = 16; o > 0; o >>= 1) s += __shfl_xor_sync(0xffffffff, s, o, 32);
    if (threadIdx.x == 0) out[blockIdx.x*blockDim.y + threadIdx.y] = s; }
__global__ void small(const float * a, float * b, int n) { int i = blockIdx.x*blockDim.x+threadIdx.x; if (i < n) b[i] = a[i]*1.0001f + 1.0f; }
__global__ void medium(const int * w, float * out, const int len) {   // ~2 MB read
    const int * p = w + ((long) blockIdx.x*blockDim.y + threadIdx.y)*len*32; int s = 0;
    for (int k = 0; k < len; k++) s += p[k*32 + threadIdx.x];
    for (int o = 16; o > 0; o >>= 1) s += __shfl_xor_sync(0xffffffff, s, o, 32);
    if (threadIdx.x == 0) out[blockIdx.x*blockDim.y + threadIdx.y] = s; }
int main(){ setvbuf(stdout,NULL,_IONBF,0);
  const long N = (long) 200 << 20; int * w; cudaMalloc(&w, N); cudaMemset(w, 1, N); int * w2; cudaMalloc(&w2, 16 << 20); cudaMemset(w2, 1, 16 << 20);
  float * o, * o2, * a, * b; cudaMalloc(&o, 1 << 22); cudaMalloc(&o2, 1 << 22); cudaMalloc(&a, 1 << 16); cudaMalloc(&b, 1 << 16); cudaMemset(a, 0, 1 << 16);
  cudaStream_t s0, s1; cudaStreamCreateWithFlags(&s0, cudaStreamNonBlocking); cudaStreamCreateWithFlags(&s1, cudaStreamNonBlocking);
  const int L = 30;   // layers
  auto BIG  = [&](cudaStream_t s){ big<<<1536, dim3(32, 4), 0, s>>>(w, o, 34); };            // 26 MB
  auto MED  = [&](cudaStream_t s){ medium<<<128, dim3(32, 4), 0, s>>>(w2, o2, 34); };        // 2.2 MB
  auto SM   = [&](cudaStream_t s, bool f){ if (f) small<<<16, 256, 0, s>>>(a, b, 4096); else small<<<16, 256, 0, s>>>(b, a, 4096); };
  for (int mode = 0; mode < 4; mode++) {
    cudaGraph_t g; cudaGraphExec_t ge; cudaEvent_t ev[2*L]; for (auto & e : ev) cudaEventCreateWithFlags(&e, cudaEventDisableTiming);
    cudaStreamBeginCapture(s0, cudaStreamCaptureModeRelaxed);
    for (int l = 0; l < L; l++) {
      if (mode == 0) { BIG(s0); MED(s0); SM(s0, true); SM(s0, false); SM(s0, true); }                  // all in sequence
      if (mode == 1) { BIG(s0); }                                                                    // the big kernels alone
      if (mode == 2) { MED(s0); SM(s0, true); SM(s0, false); SM(s0, true); }                           // the side work alone
      if (mode == 3) {                                                                               // side work on a forked stream, joined
        cudaEventRecord(ev[2*l], s0); cudaStreamWaitEvent(s1, ev[2*l], 0);
        MED(s1); SM(s1, true); SM(s1, false); SM(s1, true);
        BIG(s0);
        cudaEventRecord(ev[2*l+1], s1); cudaStreamWaitEvent(s0, ev[2*l+1], 0);
      }
    }
    cudaStreamEndCapture(s0, &g); cudaGraphInstantiate(&ge, g, 0);
    for (int r = 0; r < 5; r++) cudaGraphLaunch(ge, s0); cudaStreamSynchronize(s0);
    double t0 = now(); const int R = 40; for (int r = 0; r < R; r++) { cudaGraphLaunch(ge, s0); cudaStreamSynchronize(s0); } double t = (now()-t0)/R;
    const char * nm[] = {"sequence: big, medium, 3 small", "big only", "medium + 3 small only", "big || (medium, 3 small) forked and joined"};
    printf("%-44s %7.1f us per layer\n", nm[mode], t/L); cudaGraphExecDestroy(ge); cudaGraphDestroy(g);
  }
  return 0; }
