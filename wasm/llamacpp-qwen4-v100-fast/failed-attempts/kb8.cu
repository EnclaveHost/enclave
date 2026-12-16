#include <cuda_runtime.h>
#include <cstdio>
#include <chrono>
#include <thread>
#include <atomic>
static double now(){return std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now().time_since_epoch()).count();}
__global__ void mark(volatile int * flag, int v) { if (threadIdx.x == 0 && blockIdx.x == 0) *flag = v; }
__global__ void tiny(const float * a, float * b, int n) { int i = blockIdx.x*blockDim.x+threadIdx.x; if (i < n) b[i] = a[i]*1.0001f + 1.0f; }
int main(){ setvbuf(stdout,NULL,_IONBF,0);
  cudaSetDeviceFlags(cudaDeviceMapHost);
  const int n=8192; float *a,*b; cudaMalloc(&a,n*4);cudaMalloc(&b,n*4); cudaMemset(a,0,n*4);
  volatile int * hflag; cudaHostAlloc((void**)&hflag, 4096, cudaHostAllocMapped); int * dflag; cudaHostGetDevicePointer((void**)&dflag, (void*)hflag, 0);
  cudaStream_t s0; cudaStreamCreateWithFlags(&s0,cudaStreamNonBlocking);
  for (int N : {200, 1300, 4000}) {
    cudaGraph_t g; cudaGraphExec_t ge;
    cudaStreamBeginCapture(s0,cudaStreamCaptureModeRelaxed);
    mark<<<1,32,0,s0>>>(dflag, 1);                       // first kernel
    for(int i=0;i<N;i++){ if(i&1) tiny<<<n/256,256,0,s0>>>(b,a,n); else tiny<<<n/256,256,0,s0>>>(a,b,n); if (i == N/2) mark<<<1,32,0,s0>>>(dflag, 2); }
    mark<<<1,32,0,s0>>>(dflag, 3);                       // last kernel
    cudaStreamEndCapture(s0,&g); cudaGraphInstantiate(&ge,g,0);
    for(int r=0;r<5;r++){ cudaGraphLaunch(ge,s0); cudaStreamSynchronize(s0); }
    double s_first=0,s_mid=0,s_last=0,s_ret=0,s_done=0; const int R=30;
    for(int r=0;r<R;r++){
      *hflag = 0; std::atomic<bool> go{false}; double t0=0, tf=0, tm=0, tl=0;
      std::thread poll([&]{ while(!go.load()) {} while(*hflag < 1) {} tf = now(); while(*hflag < 2) {} tm = now(); while(*hflag < 3) {} tl = now(); });
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
      t0 = now(); go.store(true); cudaGraphLaunch(ge,s0); double tr = now(); cudaStreamSynchronize(s0); double td = now(); poll.join();
      s_first+=tf-t0; s_mid+=tm-t0; s_last+=tl-t0; s_ret+=tr-t0; s_done+=td-t0; }
    printf("N=%4d kernels: launch call returns at %.0f us | first kernel ran at %.0f us, middle at %.0f, last at %.0f | sync done %.0f\n", N, s_ret/R, s_first/R, s_mid/R, s_last/R, s_done/R);
    cudaGraphExecDestroy(ge); cudaGraphDestroy(g);
  }
  return 0; }
