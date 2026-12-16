#include <cuda_runtime.h>
#include <cstdio>
#include <cstdlib>
#include <chrono>
#include <vector>
#include <cmath>
#define NW 64
#define NCOLS 2048
#define CMAX 8192
static double now(){return std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now().time_since_epoch()).count();}

// variant flags: FX (do stage 2), MAG (use magnitude plane), ROWS per warp, WARPS per block
template <int T, int ROWS, bool MAG, bool FX, int RED>
__global__ void scan(const uint32_t * bits, const float * alpha, const float * x, const uint32_t * planes, const int * ci, int * cnt, int * cand,
                     const float * tau, const long nrows) {
    const int lane = threadIdx.x;
    uint32_t sx[T][2], mx[T][2]; int c[T]; float tau1[T], tau2[T];
    for (int t = 0; t < T; t++) { sx[t][0] = planes[(2*t)*NW + lane]; sx[t][1] = planes[(2*t)*NW + lane + 32]; mx[t][0] = planes[(2*t+1)*NW + lane]; mx[t][1] = planes[(2*t+1)*NW + lane + 32]; c[t] = ci[t]; tau1[t] = tau[2*t]; tau2[t] = tau[2*t+1]; }
    const long row0 = (long) (blockIdx.x*blockDim.y + threadIdx.y)*ROWS;
    for (int rr = 0; rr < ROWS; rr++) {
        const long r = row0 + rr; if (r >= nrows) break;
        const uint32_t w0 = bits[r*NW + lane], w1 = bits[r*NW + lane + 32];
        uint32_t u[(T+1)/2];
#pragma unroll
        for (int t = 0; t < T; t++) {
            const uint32_t d0 = w0 ^ sx[t][0], d1 = w1 ^ sx[t][1];
            uint32_t v = __popc(d0) + __popc(d1);
            if (MAG) v += 2*(__popc(d0 & mx[t][0]) + __popc(d1 & mx[t][1]));
            if (t % 2 == 0) u[t/2] = v; else u[t/2] |= v << 16;
        }
        if (RED == 0) {
#pragma unroll
            for (int p = 0; p < (T+1)/2; p++) for (int o = 16; o > 0; o >>= 1) u[p] += __shfl_xor_sync(0xffffffff, u[p], o, 32);
        } else {
            // reduce through shared memory: atomics-free, one slot per lane
            __shared__ uint32_t sh[8][(T+1)/2][32];
#pragma unroll
            for (int p = 0; p < (T+1)/2; p++) sh[threadIdx.y][p][lane] = u[p];
            __syncwarp();
#pragma unroll
            for (int p = 0; p < (T+1)/2; p++) { uint32_t a = 0; for (int q = 0; q < 32; q++) a += sh[threadIdx.y][p][q]; u[p] = a; }
        }
        const float a = alpha[r];
        uint32_t pass = 0;
#pragma unroll
        for (int t = 0; t < T; t++) { const int ut = (u[t/2] >> (16*(t%2))) & 0xffff; pass |= (uint32_t) (a*(c[t] - ut) > tau1[t]) << t; }
        if (pass == 0 || !FX) { if (!FX && pass && lane == 0) atomicAdd(cnt, 1); continue; }
#pragma unroll
        for (int t = 0; t < T; t++) if ((pass >> t) & 1) {
            float f = 0; const float * x0 = x + t*NCOLS + 32*lane; const float * x1 = x0 + 32*32;
#pragma unroll 8
            for (int b = 0; b < 32; b++) { f += ((w0 >> b) & 1) ? x0[b] : -x0[b]; f += ((w1 >> b) & 1) ? x1[b] : -x1[b]; }
            for (int o = 16; o > 0; o >>= 1) f += __shfl_xor_sync(0xffffffff, f, o, 32);
            if (lane == 0 && a*f > tau2[t]) { const int slot = atomicAdd(&cnt[1 + t], 1); if (slot < CMAX) cand[t*CMAX + slot] = (int) r; }
        }
    }
}

int main() { setvbuf(stdout, NULL, _IONBF, 0);
    const long V = 248320; const int T = 4;
    std::vector<uint32_t> hb(V*NW); std::vector<float> ha(V), hx(8*NCOLS); srand(1);
    for (auto & v : hb) v = ((uint32_t) rand() << 16) ^ rand(); for (auto & v : ha) v = 0.02f + 0.01f*(rand()%100)/100.f;
    for (auto & v : hx) { float s = 0; for (int k = 0; k < 6; k++) s += (rand()%2001 - 1000)/1000.f; v = s; }
    std::vector<uint32_t> hp(2*8*NW, 0); std::vector<int> hci(8);
    for (int t = 0; t < 8; t++) { double sq = 0; for (int k = 0; k < NCOLS; k++) sq += hx[t*NCOLS+k]*hx[t*NCOLS+k]; float rms = sqrt(sq/NCOLS); int pm = 0;
        for (int k = 0; k < NCOLS; k++) { if (hx[t*NCOLS+k] >= 0) hp[(2*t)*NW + k/32] |= 1u << (k%32); if (fabsf(hx[t*NCOLS+k]) >= rms) { hp[(2*t+1)*NW + k/32] |= 1u << (k%32); pm++; } } hci[t] = NCOLS/2 + pm; }
    // thresholds: score1 = a*(c - u); random bits: mean a*(c-u) where u ~ (NCOLS/2 + pm) -> mean 0, sd ~ a*sqrt(NCOLS*1.x). use 2 sd with a~0.025
    std::vector<float> htau(16); for (int t = 0; t < 8; t++) { htau[2*t] = 0.025f*2.0f*sqrtf(0.25f*NCOLS + 2.0f*(hci[t]-NCOLS/2)); htau[2*t+1] = 1e30f; }
    uint32_t * bits, * planes; float * alpha, * x, * tau; int * ci, * cnt, * cand;
    cudaMalloc(&bits, V*NW*4); cudaMalloc(&alpha, V*4); cudaMalloc(&x, 8*NCOLS*4); cudaMalloc(&planes, 2*8*NW*4); cudaMalloc(&ci, 32); cudaMalloc(&cnt, 64); cudaMalloc(&cand, 8*CMAX*4); cudaMalloc(&tau, 64);
    cudaMemcpy(bits, hb.data(), V*NW*4, cudaMemcpyHostToDevice); cudaMemcpy(alpha, ha.data(), V*4, cudaMemcpyHostToDevice); cudaMemcpy(x, hx.data(), 8*NCOLS*4, cudaMemcpyHostToDevice);
    cudaMemcpy(planes, hp.data(), 2*8*NW*4, cudaMemcpyHostToDevice); cudaMemcpy(ci, hci.data(), 32, cudaMemcpyHostToDevice); cudaMemcpy(tau, htau.data(), 64, cudaMemcpyHostToDevice);
    auto run = [&](const char * name, auto launch) { int h[9];
        for (int i = 0; i < 5; i++) launch(); cudaDeviceSynchronize(); cudaMemset(cnt, 0, 36); double t0 = now(); const int R = 50; for (int i = 0; i < R; i++) launch(); cudaDeviceSynchronize(); double t1 = now();
        cudaMemcpy(h, cnt, 36, cudaMemcpyDeviceToHost); printf("%-52s %7.1f us   pass/call %d\n", name, (t1-t0)/R, h[0]/R); };
#define L(T_,ROWS_,MAG_,FX_,RED_,WARPS_) [&]{ scan<T_,ROWS_,MAG_,FX_,RED_><<<(V + ROWS_*WARPS_ - 1)/(ROWS_*WARPS_), dim3(32,WARPS_), 0, 0>>>(bits, alpha, x, planes, ci, cnt, cand, tau, V); }
    run("T4 rows16 warps8 mag  nofx shfl", L(4,16,true,false,0,8));
    run("T4 rows16 warps8 sign nofx shfl", L(4,16,false,false,0,8));
    run("T4 rows16 warps8 mag  nofx shmem", L(4,16,true,false,1,8));
    run("T4 rows64 warps8 mag  nofx shfl", L(4,64,true,false,0,8));
    run("T4 rows4  warps8 mag  nofx shfl", L(4,4,true,false,0,8));
    run("T4 rows16 warps2 mag  nofx shfl", L(4,16,true,false,0,2));
    run("T1 rows16 warps8 mag  nofx shfl", L(1,16,true,false,0,8));
    run("T2 rows16 warps8 mag  nofx shfl", L(2,16,true,false,0,8));
    run("T8 rows16 warps8 mag  nofx shfl", L(8,16,true,false,0,8));
    return 0; }
