#include <cuda_runtime.h>
#include <cuda_fp16.h>
#include <cstdio>
#include <chrono>
static double now(){return std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now().time_since_epoch()).count();}
// block (32, W): each warp reads `len` ints (strided by lane) from its region and sums. shared=1: all warps of a block read the same region.
__global__ void rd(const int * w, float * out, const int len, const int shared, const long region_ints) {
    const long reg = shared ? blockIdx.x : (long) blockIdx.x*blockDim.y + threadIdx.y;
    const int * p = w + (reg % region_ints)*len*32;      // distinct 32*len ints per region
    int s = 0;
    for (int k = 0; k < len; k++) s += p[k*32 + threadIdx.x];
    for (int o = 16; o > 0; o >>= 1) s += __shfl_xor_sync(0xffffffff, s, o, 32);
    if (threadIdx.x == 0) out[blockIdx.x*blockDim.y + threadIdx.y] = s;
}
// compute test: int8 dot emulation vs half2 fma, data hot
__global__ void dot_i8(const int * a, const int * b, float * out, int n) {
    int s = 0; const int base = (blockIdx.x*blockDim.x + threadIdx.x) & 1023;
    for (int k = 0; k < n; k++) { const int va = a[(base + k) & 1023], vb = b[(base + k) & 1023];
        const char * pa = (const char *) &va; const char * pb = (const char *) &vb; s += pa[0]*pb[0] + pa[1]*pb[1] + pa[2]*pb[2] + pa[3]*pb[3]; }
    out[blockIdx.x*blockDim.x + threadIdx.x] = s; }
__global__ void dot_h2(const __half2 * a, const __half2 * b, float * out, int n) {
    float s = 0; const int base = (blockIdx.x*blockDim.x + threadIdx.x) & 1023;
    for (int k = 0; k < n; k++) { __half2 acc = __hmul2(a[(base + 2*k) & 2047], b[(base + 2*k) & 2047]); acc = __hfma2(a[(base + 2*k + 1) & 2047], b[(base + 2*k + 1) & 2047], acc);
        s += __low2float(acc) + __high2float(acc); }
    out[blockIdx.x*blockDim.x + threadIdx.x] = s; }
int main(){ setvbuf(stdout,NULL,_IONBF,0);
  const long N = (long) 400 << 20; int * w; cudaMalloc(&w, N); cudaMemset(w, 1, N); float * o; cudaMalloc(&o, 1 << 24);
  auto run = [&](const char * nm, int W, int len, int shared, int nblocks) {
     const long region_ints = N/4/(len*32);
     for (int i = 0; i < 3; i++) rd<<<nblocks, dim3(32, W)>>>(w, o, len, shared, region_ints); cudaDeviceSynchronize();
     double t0 = now(); const int R = 20; for (int i = 0; i < R; i++) rd<<<nblocks, dim3(32, W)>>>(w, o, len, shared, region_ints); cudaDeviceSynchronize(); double t = (now()-t0)/R;
     const double mb_distinct = (double) nblocks*(shared ? 1 : W)*len*32*4/1e6;
     printf("%-44s %7.1f us   distinct %.1f MB (%.0f GB/s of distinct, %.0f GB/s of requested)\n", nm, t, mb_distinct, mb_distinct/1e3/(t*1e-6), (double) nblocks*W*len*32*4/1e9/(t*1e-6)); };
  run("4 warps/block, each its own region", 4, 68, 0, 4096);
  run("4 warps/block, all the same region", 4, 68, 1, 4096);
  run("1 warp/block (same distinct bytes as above)", 1, 68, 0, 4096);
  run("8 warps/block, each its own region", 8, 68, 0, 4096);
  run("8 warps/block, all the same region", 8, 68, 1, 4096);
  int * a, * b; cudaMalloc(&a, 8192); cudaMalloc(&b, 8192); cudaMemset(a, 3, 8192); cudaMemset(b, 2, 8192);
  for (int i = 0; i < 3; i++) dot_i8<<<4096, 256>>>(a, b, o, 64); cudaDeviceSynchronize();
  double t0 = now(); for (int i = 0; i < 20; i++) dot_i8<<<4096, 256>>>(a, b, o, 64); cudaDeviceSynchronize(); double ti = (now()-t0)/20;
  for (int i = 0; i < 3; i++) dot_h2<<<4096, 256>>>((__half2*) a, (__half2*) b, o, 64); cudaDeviceSynchronize();
  t0 = now(); for (int i = 0; i < 20; i++) dot_h2<<<4096, 256>>>((__half2*) a, (__half2*) b, o, 64); cudaDeviceSynchronize(); double th = (now()-t0)/20;
  printf("hot dot, 256 MACs per thread, 1M threads: int8 emulated %.1f us, half2 fma %.1f us\n", ti, th);
  return 0; }
