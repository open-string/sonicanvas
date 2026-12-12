#pragma once

#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <vector>

namespace srf {

// Power-of-two complex FFT: radix 2, decimation in frequency, in place, natural order in and out.
template <class T>
class FFT {
public:
    FFT() = default;
    explicit FFT(int n) { init(n); }

    void init(int n) {
        if (n < 2 || (n & (n - 1)) != 0) throw std::invalid_argument("srf::dsp: FFT size must be a power of two >= 2");
        n_ = n;
        constexpr double pi = 3.14159265358979323846;
        int lg = 0;
        while ((1 << lg) < n) ++lg;
        rev_.resize(n);
        for (int i = 0; i < n; ++i) {
            int r = 0;
            for (int b = 0; b < lg; ++b) r |= ((i >> b) & 1) << (lg - 1 - b);
            rev_[i] = r;
        }
        // the twiddles of the stage with block length `len` (len = n, n/2, ..., 2) are contiguous: e^{-2 pi i j / len}
        twr_.assign(n - 1, T(0));
        twi_.assign(n - 1, T(0));
        for (int len = n; len >= 2; len >>= 1) {
            for (int j = 0; j < len / 2; ++j) {
                const double a = -2.0 * pi * (double)j / (double)len;
                twr_[n - len + j] = (T)std::cos(a);
                twi_[n - len + j] = (T)std::sin(a);
            }
        }
    }

    // forward: X[k] = sum_n x[n] e^{-2 pi i k n / N};   inverse: x[n] = (1/N) sum_k X[k] e^{+2 pi i k n / N}  (np.fft.ifft)
    void run(T* re, T* im, bool inverse) const {
        const int n = n_;
        const T sgn = inverse ? T(-1) : T(1);
        for (int len = n; len >= 2; len >>= 1) {
            const int half = len >> 1;
            const T* tr = twr_.data() + (n - len);
            const T* ti = twi_.data() + (n - len);
            if (half <= 16) {
                for (int base = 0; base < n; base += len) {
                    T xr[16], xi[16], yr[16], yi[16];
                    for (int j = 0; j < half; ++j) {
                        xr[j] = re[base + j];
                        xi[j] = im[base + j];
                        yr[j] = re[base + half + j];
                        yi[j] = im[base + half + j];
                    }
                    for (int j = 0; j < half; ++j) {
                        const T wr = tr[j];
                        const T wi = sgn * ti[j];
                        const T dr = xr[j] - yr[j], di = xi[j] - yi[j];
                        re[base + j] = xr[j] + yr[j];
                        im[base + j] = xi[j] + yi[j];
                        re[base + half + j] = dr * wr - di * wi;
                        im[base + half + j] = dr * wi + di * wr;
                    }
                }
            } else {
                for (int base = 0; base < n; base += len) {
                    T* ur = re + base;
                    T* ui = im + base;
                    T* vr = ur + half;
                    T* vi = ui + half;
                    for (int j = 0; j < half; ++j) {
                        const T wr = tr[j];
                        const T wi = sgn * ti[j];
                        const T dr = ur[j] - vr[j], di = ui[j] - vi[j];
                        ur[j] += vr[j];
                        ui[j] += vi[j];
                        vr[j] = dr * wr - di * wi;
                        vi[j] = dr * wi + di * wr;
                    }
                }
            }
        }
        if (inverse) {
            const T inv = T(1) / T(n);
            for (int i = 0; i < n; ++i) {
                re[i] *= inv;
                im[i] *= inv;
            }
        }
        for (int i = 0; i < n; ++i) {
            const int j = rev_[i];
            if (j > i) {
                std::swap(re[i], re[j]);
                std::swap(im[i], im[j]);
            }
        }
    }

private:
    std::vector<int> rev_;
    std::vector<T> twr_, twi_;
    int n_ = 0;
};

} // namespace srf
