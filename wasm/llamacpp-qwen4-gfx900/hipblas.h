// The hipBLAS calls ggml's CUDA/HIP backend makes, forwarded to rocBLAS (hipBLAS on AMD is this forwarding).
#pragma once
#include <rocblas/rocblas.h>
#include <hip/hip_runtime.h>
typedef rocblas_handle hipblasHandle_t;
typedef enum { HIPBLAS_STATUS_SUCCESS = 0, HIPBLAS_STATUS_NOT_INITIALIZED, HIPBLAS_STATUS_ALLOC_FAILED, HIPBLAS_STATUS_INVALID_VALUE,
               HIPBLAS_STATUS_MAPPING_ERROR, HIPBLAS_STATUS_EXECUTION_FAILED, HIPBLAS_STATUS_INTERNAL_ERROR, HIPBLAS_STATUS_NOT_SUPPORTED,
               HIPBLAS_STATUS_ARCH_MISMATCH } hipblasStatus_t;
typedef rocblas_operation hipblasOperation_t;
#define HIPBLAS_OP_N rocblas_operation_none
#define HIPBLAS_OP_T rocblas_operation_transpose
typedef rocblas_side hipblasSideMode_t;
#define HIPBLAS_SIDE_RIGHT rocblas_side_right
typedef rocblas_fill hipblasFillMode_t;
#define HIPBLAS_FILL_MODE_UPPER rocblas_fill_upper
typedef rocblas_diagonal hipblasDiagType_t;
#define HIPBLAS_DIAG_NON_UNIT rocblas_diagonal_non_unit
typedef rocblas_datatype hipblasDatatype_t;
#define HIPBLAS_R_16F rocblas_datatype_f16_r
#define HIPBLAS_R_16B rocblas_datatype_bf16_r
#define HIPBLAS_R_32F rocblas_datatype_f32_r
typedef int hipblasGemmAlgo_t;
#define HIPBLAS_GEMM_DEFAULT 0
static inline hipblasStatus_t hipblas_of(rocblas_status s) {
    switch (s) {
        case rocblas_status_success: return HIPBLAS_STATUS_SUCCESS;
        case rocblas_status_memory_error: return HIPBLAS_STATUS_ALLOC_FAILED;
        case rocblas_status_invalid_handle: return HIPBLAS_STATUS_NOT_INITIALIZED;
        case rocblas_status_not_implemented: return HIPBLAS_STATUS_NOT_SUPPORTED;
        case rocblas_status_invalid_pointer: case rocblas_status_invalid_size: case rocblas_status_invalid_value: return HIPBLAS_STATUS_INVALID_VALUE;
        default: return HIPBLAS_STATUS_INTERNAL_ERROR;
    }
}
static inline hipblasStatus_t hipblasCreate(hipblasHandle_t * h) { return hipblas_of(rocblas_create_handle(h)); }
typedef enum { HIPBLAS_ATOMICS_NOT_ALLOWED = 0, HIPBLAS_ATOMICS_ALLOWED = 1 } hipblasAtomicsMode_t;
static inline hipblasStatus_t hipblasSetAtomicsMode(hipblasHandle_t h, hipblasAtomicsMode_t m) {
    return hipblas_of(rocblas_set_atomics_mode(h, m == HIPBLAS_ATOMICS_ALLOWED ? rocblas_atomics_allowed : rocblas_atomics_not_allowed));
}
static inline hipblasStatus_t hipblasDestroy(hipblasHandle_t h) { return hipblas_of(rocblas_destroy_handle(h)); }
static inline hipblasStatus_t hipblasSetStream(hipblasHandle_t h, hipStream_t s) { return hipblas_of(rocblas_set_stream(h, s)); }
static inline hipblasStatus_t hipblasSgemm(hipblasHandle_t h, hipblasOperation_t ta, hipblasOperation_t tb, int m, int n, int k, const float * al,
        const float * A, int lda, const float * B, int ldb, const float * be, float * C, int ldc) {
    return hipblas_of(rocblas_sgemm(h, ta, tb, m, n, k, al, A, lda, B, ldb, be, C, ldc));
}
static inline hipblasStatus_t hipblasSgemmBatched(hipblasHandle_t h, hipblasOperation_t ta, hipblasOperation_t tb, int m, int n, int k, const float * al,
        const float * const * A, int lda, const float * const * B, int ldb, const float * be, float * const * C, int ldc, int bc) {
    return hipblas_of(rocblas_sgemm_batched(h, ta, tb, m, n, k, al, A, lda, B, ldb, be, C, ldc, bc));
}
static inline hipblasStatus_t hipblasSgemmStridedBatched(hipblasHandle_t h, hipblasOperation_t ta, hipblasOperation_t tb, int m, int n, int k, const float * al,
        const float * A, int lda, long long sa, const float * B, int ldb, long long sb, const float * be, float * C, int ldc, long long sc, int bc) {
    return hipblas_of(rocblas_sgemm_strided_batched(h, ta, tb, m, n, k, al, A, lda, sa, B, ldb, sb, be, C, ldc, sc, bc));
}
static inline hipblasStatus_t hipblasGemmEx(hipblasHandle_t h, hipblasOperation_t ta, hipblasOperation_t tb, int m, int n, int k, const void * al,
        const void * A, hipblasDatatype_t at, int lda, const void * B, hipblasDatatype_t bt, int ldb, const void * be, void * C, hipblasDatatype_t ct,
        int ldc, hipblasDatatype_t comp, hipblasGemmAlgo_t) {
    return hipblas_of(rocblas_gemm_ex(h, ta, tb, m, n, k, al, A, at, lda, B, bt, ldb, be, C, ct, ldc, C, ct, ldc, comp, rocblas_gemm_algo_standard, 0, 0));
}
static inline hipblasStatus_t hipblasGemmBatchedEx(hipblasHandle_t h, hipblasOperation_t ta, hipblasOperation_t tb, int m, int n, int k, const void * al,
        const void ** A, hipblasDatatype_t at, int lda, const void ** B, hipblasDatatype_t bt, int ldb, const void * be, void ** C, hipblasDatatype_t ct,
        int ldc, int bc, hipblasDatatype_t comp, hipblasGemmAlgo_t) {
    return hipblas_of(rocblas_gemm_batched_ex(h, ta, tb, m, n, k, al, (const void *) A, at, lda, (const void *) B, bt, ldb, be, (const void *) C, ct, ldc,
                                              (void *) C, ct, ldc, bc, comp, rocblas_gemm_algo_standard, 0, 0));
}
static inline hipblasStatus_t hipblasGemmStridedBatchedEx(hipblasHandle_t h, hipblasOperation_t ta, hipblasOperation_t tb, int m, int n, int k,
        const void * al, const void * A, hipblasDatatype_t at, int lda, long long sa, const void * B, hipblasDatatype_t bt, int ldb, long long sb,
        const void * be, void * C, hipblasDatatype_t ct, int ldc, long long sc, int bc, hipblasDatatype_t comp, hipblasGemmAlgo_t) {
    return hipblas_of(rocblas_gemm_strided_batched_ex(h, ta, tb, m, n, k, al, A, at, lda, sa, B, bt, ldb, sb, be, C, ct, ldc, sc, C, ct, ldc, sc, bc, comp,
                                                      rocblas_gemm_algo_standard, 0, 0));
}
static inline hipblasStatus_t hipblasStrsmBatched(hipblasHandle_t h, hipblasSideMode_t s, hipblasFillMode_t u, hipblasOperation_t t, hipblasDiagType_t d,
        int m, int n, const float * al, const float * const * A, int lda, float * const * B, int ldb, int bc) {
    return hipblas_of(rocblas_strsm_batched(h, s, u, t, d, m, n, al, A, lda, B, ldb, bc));
}
