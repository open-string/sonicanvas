// Operations used by the SCNet kernels on Windows. Strides at their call sites
// are unit strides (2 for interleaved complex floats).
#pragma once
#include "../fft.hpp"
#include <cstddef>

using vDSP_Length = size_t;
enum { kFFTRadix2, kFFTDirection_Forward, kFFTDirection_Inverse };
using FFTSetup = srf::FFT<float>*;
struct DSPSplitComplex { float* realp; float* imagp; };
struct DSPComplex { float real, imag; };

inline FFTSetup vDSP_create_fftsetup(size_t log2n, int) { return new srf::FFT<float>(1 << log2n); }
inline void vDSP_destroy_fftsetup(FFTSetup plan) { delete plan; }
inline void vDSP_fft_zop(FFTSetup plan, const DSPSplitComplex* in, int, DSPSplitComplex* out,
                         int, size_t log2n, int direction) {
    const int n = 1 << log2n;
    std::copy_n(in->realp, n, out->realp);
    std::copy_n(in->imagp, n, out->imagp);
    const bool inverse = direction == kFFTDirection_Inverse;
    plan->run(out->realp, out->imagp, inverse);
    if (inverse) { // vDSP's inverse is unnormalized.
        for (int i = 0; i < n; ++i) { out->realp[i] *= n; out->imagp[i] *= n; }
    }
}
inline void vDSP_ctoz(const DSPComplex* src, int, DSPSplitComplex* out, int, size_t n) {
    const float* x = reinterpret_cast<const float*>(src);
    for (size_t i = 0; i < n; ++i) { out->realp[i] = x[2*i]; out->imagp[i] = x[2*i+1]; }
}
inline void vDSP_ztoc(const DSPSplitComplex* x, int, DSPComplex* dst, int, size_t n) {
    float* out = reinterpret_cast<float*>(dst);
    for (size_t i = 0; i < n; ++i) { out[2*i] = x->realp[i]; out[2*i+1] = x->imagp[i]; }
}
inline void vDSP_vmul(const float* a, int, const float* b, int, float* y, int, size_t n) {
    for (size_t i = 0; i < n; ++i) y[i] = a[i] * b[i];
}
inline void vDSP_vma(const float* a, int, const float* b, int, const float* c, int, float* y, int, size_t n) {
    for (size_t i = 0; i < n; ++i) y[i] = a[i] * b[i] + c[i];
}
inline void vDSP_vsmul(const float* a, int, const float* b, float* y, int, size_t n) {
    const float scale = *b;
    for (size_t i = 0; i < n; ++i) y[i] = a[i] * scale;
}
inline void vDSP_vsmsa(const float* a, int, const float* b, const float* c, float* y, int, size_t n) {
    const float scale = *b, bias = *c;
    for (size_t i = 0; i < n; ++i) y[i] = a[i] * scale + bias;
}
inline void vDSP_conv(const float* x, int, const float* w, int, float* y, int, size_t n, size_t k) {
    for (size_t i = 0; i < n; ++i) {
        float sum = 0;
        for (size_t j = 0; j < k; ++j) sum += x[i+j] * w[j];
        y[i] = sum;
    }
}
inline void vDSP_mtrans(const float* x, int, float* y, int, size_t cols, size_t rows) {
    for (size_t r = 0; r < rows; ++r)
        for (size_t c = 0; c < cols; ++c) y[c*rows+r] = x[r*cols+c];
}
void vvtanhf(float* y, const float* x, const int* n);
void vvexpf(float* y, const float* x, const int* n);
#ifdef SCNET_OPENBLAS
#include <cblas.h>
void scnet_lstm_rows(const float*, int, const float*, const float*, const float*, float*, float*, int, int, int);
#else
enum ScnetBlasOrder { CblasRowMajor };
enum ScnetTranspose { CblasNoTrans, CblasTrans };
void cblas_sgemm(ScnetBlasOrder, ScnetTranspose ta, ScnetTranspose tb, int m, int n, int k,
                 float alpha, const float* a, int lda, const float* b, int ldb, float beta, float* c, int ldc);
#endif
