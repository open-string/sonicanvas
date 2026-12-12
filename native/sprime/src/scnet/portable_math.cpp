#include "portable_math.h"
#include <Eigen/Core>

void vvtanhf(float* y, const float* x, const int* n) {
    Eigen::Map<Eigen::ArrayXf>(y, *n) = Eigen::Map<const Eigen::ArrayXf>(x, *n).tanh();
}
void vvexpf(float* y, const float* x, const int* n) {
    Eigen::Map<Eigen::ArrayXf>(y, *n) = Eigen::Map<const Eigen::ArrayXf>(x, *n).exp();
}

#ifdef SCNET_OPENBLAS
void scnet_lstm_rows(const float* z, int ldz, const float* recurrent, const float* bias,
                     const float* prev, float* state, float* hidden, int ldh, int rows, int h) {
    using In = Eigen::Map<const Eigen::ArrayXf>;
    using Out = Eigen::Map<Eigen::ArrayXf>;
    for (int m = 0; m < rows; ++m) {
        const float* p = z + size_t(m) * ldz;
        const float* r = recurrent + size_t(m) * 4 * h;
        auto gate = [&](int g) {
            return In(p + g*h, h) + In(r + g*h, h) + In(bias + g*h, h);
        };
        auto sigmoid = [](const auto& x) { return (x * 0.5f).tanh() * 0.5f + 0.5f; };
        Out c(state + size_t(m) * h, h);
        c = sigmoid(gate(1)) * In(prev + size_t(m) * h, h) + sigmoid(gate(0)) * gate(2).tanh();
        Out(hidden + size_t(m) * ldh, h) = sigmoid(gate(3)) * c.tanh();
    }
}
#else
void cblas_sgemm(ScnetBlasOrder, ScnetTranspose ta, ScnetTranspose tb, int m, int n, int k,
                 float alpha, const float* a, int lda, const float* b, int ldb, float beta, float* c, int ldc) {
    using Matrix = Eigen::Matrix<float, Eigen::Dynamic, Eigen::Dynamic, Eigen::RowMajor>;
    using Stride = Eigen::OuterStride<>;
    using Input = Eigen::Map<const Matrix, Eigen::Unaligned, Stride>;
    const Input lhs(a, ta == CblasTrans ? k : m, ta == CblasTrans ? m : k, Stride(lda));
    const Input rhs(b, tb == CblasTrans ? n : k, tb == CblasTrans ? k : n, Stride(ldb));
    Eigen::Map<Matrix, Eigen::Unaligned, Stride> dst(c, m, n, Stride(ldc));
    auto multiply = [&](const auto& left, const auto& right) {
        if (beta == 0) dst.noalias() = alpha * left * right;
        else {
            if (beta != 1) dst *= beta;
            dst.noalias() += alpha * left * right;
        }
    };
    if (ta == CblasTrans) {
        if (tb == CblasTrans) multiply(lhs.transpose(), rhs.transpose());
        else multiply(lhs.transpose(), rhs);
    } else if (tb == CblasTrans) multiply(lhs, rhs.transpose());
    else multiply(lhs, rhs);
}
#endif
