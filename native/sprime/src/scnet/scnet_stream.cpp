// scnet_stream.cpp — plain SCNet Sechet engine adapter for the srf_stream C ABI.
//
// Resampler: streaming polyphase Kaiser-windowed sinc, exact 160:147 ratio
// (per-phase DC normalization).  Sechet schedule: the model timeline starts with
// `prefill' virtual silence frames (the cold-start roll); pass p runs once the
// real stream reaches p*step samples, its window reads zeros below prefill,
// and the emitted block [p*step+blk0, +step) is clipped to the real region —
// so every real sample leaves at the steady-state age nfft+(emit-1+look)*hop.
// Plane order in the model domain is SCNet's (drums, bass, other, vocals);
// the host-facing buffers apply kPlaneMap into srf order (vocals, bass,
// drums, other).
#include "scnet_stream.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <cstdlib>
#include <memory>
#include <string>
#include <vector>

namespace srf {
namespace scnet {
namespace {

constexpr int kResamplerHalf = 16;    // taps per phase = 32, Kaiser beta 9 (~-80 dB stopband)
constexpr double kKaiserBeta = 9.0;

// SCNet plane (drums,bass,other,vocals; L,R) -> srf plane (vocals,bass,drums,other)
constexpr int kPlaneMap[8] = {4, 5, 2, 3, 6, 7, 0, 1};

// Streaming rational-ratio polyphase resampler (band_stream.cpp copy).
class PolyResampler {
public:
    PolyResampler(int up, int down)
        : up_(up), down_(down), half_(kResamplerHalf) {
        const double cutoff = std::min(1.0, double(up_) / double(down_)) * 0.45;  // cycles/input sample
        auto bessel_i0 = [](double x) {
            double sum = 1.0, term = 1.0;
            for (int k = 1; k < 80; ++k) {
                const double y = x / (2.0 * k);
                term *= y * y;
                sum += term;
                if (term < 1e-18 * sum) break;
            }
            return sum;
        };
        const double i0b = bessel_i0(kKaiserBeta);
        phase_.resize((size_t)up_ * 2 * half_);
        for (int ph = 0; ph < up_; ++ph) {
            double s = 0.0;
            for (int k = 0; k < 2 * half_; ++k) {
                const double off = k - half_ + 1.0 - double(ph) / up_;   // distance from t_n
                double w;
                if (std::fabs(off) < 1e-12) w = 2.0 * cutoff;
                else w = std::sin(2 * M_PI * cutoff * off) / (M_PI * off);
                const double r = off / half_;
                if (std::fabs(r) < 1.0) w *= bessel_i0(kKaiserBeta * std::sqrt(1.0 - r * r)) / i0b;
                else w = 0.0;
                s += w;
                phase_[(size_t)ph * 2 * half_ + k] = (float)w;
            }
            if (s != 0.0) {                                    // exact DC gain per phase
                const float inv = (float)(1.0 / s);
                for (int k = 0; k < 2 * half_; ++k) phase_[(size_t)ph * 2 * half_ + k] *= inv;
            }
        }
        hist_.assign(2 * half_, 0.f);
        pos_ = 2 * half_ - 1;
    }

    void reset() {
        std::fill(hist_.begin(), hist_.end(), 0.f);
        in_count_ = 0;
        out_count_ = 0;
        pos_ = W0() - 1;
    }

    void process(const float* in, int n, std::vector<float>& out) {
        const int W = 2 * half_;
        for (int i = 0; i < n; ++i) {
            pos_ = (pos_ + 1) % W;
            hist_[pos_] = in[i];
            ++in_count_;
            while ((out_count_ * (long long)down_) / up_ + half_ <= in_count_ - 1) {
                const int ph = int((out_count_ * (long long)down_) % up_);
                const float* w = phase_.data() + (size_t)ph * W;
                const int start = (pos_ + 1) % W;
                const int n0 = std::min(W, W - start);
                const float* h0 = hist_.data() + start;
                const float* h1 = hist_.data();
                float a0 = 0.f, a1 = 0.f, a2 = 0.f, a3 = 0.f, tail = 0.f;
                int k = 0;
                for (; k + 4 <= n0; k += 4) {
                    a0 += w[k] * h0[k];
                    a1 += w[k + 1] * h0[k + 1];
                    a2 += w[k + 2] * h0[k + 2];
                    a3 += w[k + 3] * h0[k + 3];
                }
                for (; k < n0; ++k) tail += w[k] * h0[k];
                for (; k + 4 <= W; k += 4) {
                    a0 += w[k] * h1[k - n0];
                    a1 += w[k + 1] * h1[k + 1 - n0];
                    a2 += w[k + 2] * h1[k + 2 - n0];
                    a3 += w[k + 3] * h1[k + 3 - n0];
                }
                for (; k < W; ++k) tail += w[k] * h1[k - n0];
                out.push_back(((a0 + a1) + (a2 + a3)) + tail);
                ++out_count_;
            }
        }
    }

private:
    int up_, down_, half_;
    std::vector<float> phase_, hist_;
    long long in_count_ = 0, out_count_ = 0;
    int pos_ = 0;

    int W0() const { return 2 * half_; }
};

struct ScnetResamplers {
    PolyResampler down[2];        // 48 kHz -> 44.1 kHz (stereo)
    PolyResampler up[8];          // 44.1 kHz -> 48 kHz (4 stems * 2)
    ScnetResamplers()
        : down{PolyResampler(147, 160), PolyResampler(147, 160)},
          up{PolyResampler(160, 147), PolyResampler(160, 147), PolyResampler(160, 147), PolyResampler(160, 147),
             PolyResampler(160, 147), PolyResampler(160, 147), PolyResampler(160, 147), PolyResampler(160, 147)} {}
    void reset() {
        for (auto& r : down) r.reset();
        for (auto& r : up) r.reset();
    }
};

}  // namespace

struct ScnetEngine::Impl {
    std::unique_ptr<ScnetNet> net;
    ScnetResamplers res;
    std::vector<float> in_[2];            // pending 48 kHz host input
    std::vector<float> mid_[2];           // downsampled 44.1 kHz
    std::vector<float> real_[2];          // real model-rate stream (virtual = prefill ++ real)
    int64_t real_len = 0;                 // real samples held (from real_base)
    int64_t real_base = 0;                // virtual position of real_[c][0]
    int64_t npass = 0;                    // next pass index
    int64_t C = 0, step = 0, prefill = 0, la = 0, head_end = 0, blk0 = 0;
    std::vector<float> win;               // 2*C window scratch
    std::vector<float> out441[kChannels]; // model-domain pending, SCNet plane order
    std::vector<float> out_[kChannels];   // host pending, srf plane order
    std::vector<float> up_scratch_;
    std::vector<double> window_ms_;
    long long steps = 0;
    double p95 = 0.0, total_ms = 0.0;

    void note_step(double ms) {
        total_ms += ms;
        window_ms_.push_back(ms);
        if (window_ms_.size() >= 512) window_ms_.erase(window_ms_.begin(), window_ms_.begin() + 256);
        std::vector<double> s = window_ms_;
        std::nth_element(s.begin(), s.begin() + (ptrdiff_t)(0.95 * (s.size() - 1)), s.end());
        p95 = s[(size_t)(0.95 * (s.size() - 1))];
    }

    // Assemble the window for pass p (channel-major 2*C; zeros across the
    // prefill region and any not-yet-fed tail) and run it.
    void run_pass_() {
        const int64_t s0 = npass * step;
        win.assign((size_t)2 * C, 0.f);
        for (int c = 0; c < 2; c++) {
            float* dst = win.data() + (size_t)c * C;
            for (int64_t i = 0; i < C; i++) {
                const int64_t v = s0 + i;
                if (v < prefill) continue;                 // virtual silence stays zero
                const int64_t r = v - real_base;
                if (r >= 0 && r < (int64_t)real_[c].size()) dst[i] = real_[c][(size_t)r];
            }
        }
        if (std::getenv("SCNET_DEBUG_NORM")) {
            double a = 0, b = 0;
            for (size_t i = 0; i < win.size(); i++) { a += win[i]; b += (double)win[i] * win[i]; }
            fprintf(stderr, "eng pass npass=%lld s0=%lld real_base=%lld real_len=%lld held=%zu winsum=%.9g winsumsq=%.9g\n",
                    (long long)npass, (long long)s0, (long long)real_base, (long long)real_len,
                    real_[0].size(), a, b);
        }
        const auto t0 = std::chrono::steady_clock::now();
        const std::vector<float>& stems = net->run_pass(s0, win.data());
        note_step(std::chrono::duration<double, std::milli>(
                      std::chrono::steady_clock::now() - t0)
                      .count());
        ++steps;

        // Sechet readout: pass 0 emits the stream head, later passes the
        // rolling block.  The stems buffer is the WINDOW (offsets 0..C), so
        // convert the virtual block [e0, e1) to window offsets first, then
        // clip to the real region (virtual < prefill maps to no audio) and
        // append in SCNet plane order.
        const int64_t e0 = (npass == 0) ? 0 : s0 + blk0;
        const int64_t e1 = (npass == 0) ? head_end : e0 + step;
        const int64_t o0 = e0 - s0, o1 = e1 - s0;
        const int64_t r0 = std::max(o0, prefill - s0);
        const int64_t r1 = o1;
        if (r1 > r0) {
            for (int k = 0; k < kChannels; k++)
                out441[k].insert(out441[k].end(),
                                 stems.begin() + (size_t)k * C + r0,
                                 stems.begin() + (size_t)k * C + r1);
        }

        // compact: the next pass only reads virtual >= max(prefill, (p+1)*step)
        ++npass;
        const int64_t next_base = std::max(prefill, npass * step);
        if (real_base < next_base) {
            const int64_t drop = next_base - real_base;
            for (int c = 0; c < 2; c++)
                real_[c].erase(real_[c].begin(), real_[c].begin() + (size_t)drop);
            real_base = next_base;
        }
    }

    void run_ready_() {
        for (int c = 0; c < 2; c++) {
            if (!in_[c].empty()) {
                res.down[c].process(in_[c].data(), (int)in_[c].size(), mid_[c]);
                in_[c].clear();
            }
        }
        const int64_t n = (int64_t)mid_[0].size();
        if (n > 0) {
            for (int c = 0; c < 2; c++) {
                real_[c].insert(real_[c].end(), mid_[c].begin(), mid_[c].end());
                mid_[c].clear();
            }
            real_len += n;
        }
        while (real_len >= npass * step) run_pass_();
    }

    void pump_out_() {
        for (int c = 0; c < kChannels; c++) {
            if (out441[c].empty()) continue;
            up_scratch_.clear();
            res.up[c].process(out441[c].data(), (int)out441[c].size(), up_scratch_);
            out_[kPlaneMap[c]].insert(out_[kPlaneMap[c]].end(), up_scratch_.begin(), up_scratch_.end());
            out441[c].clear();
        }
    }
};

ScnetEngine::ScnetEngine() = default;
ScnetEngine::~ScnetEngine() = default;

std::unique_ptr<ScnetEngine> ScnetEngine::open(const char* gguf_path, std::string& err) {
    std::unique_ptr<ScnetNet> net = ScnetNet::open(gguf_path, err);
    if (!net) return nullptr;
    std::unique_ptr<ScnetEngine> e(new ScnetEngine());
    e->impl_.reset(new Impl());
    e->impl_->net = std::move(net);
    const Impl& im = *e->impl_;
    e->impl_->C = im.net->context_samples();
    e->impl_->step = im.net->step_samples();
    e->impl_->prefill = im.net->prefill_samples();
    e->impl_->la = (int64_t)im.net->look() * ScnetNet::kHop;
    e->impl_->head_end = im.C - ScnetNet::kNfft + ScnetNet::kHop - im.la;
    e->impl_->blk0 = im.C - ScnetNet::kNfft - (int64_t)(im.net->emit() - 1) * ScnetNet::kHop - im.la;
    e->impl_->real_base = im.prefill;
    if (im.head_end <= 0 || im.blk0 < 0) {
        err = "scnet: bad geometry (emit too large for T?)";
        return nullptr;
    }
    return e;
}

void ScnetEngine::push(const float* L, const float* R, int n) {
    Impl& im = *impl_;
    im.in_[0].insert(im.in_[0].end(), L, L + n);
    im.in_[1].insert(im.in_[1].end(), R, R + n);
    im.run_ready_();
}

void ScnetEngine::push_model(const float* L, const float* R, int n) {
    Impl& im = *impl_;
    for (int c = 0; c < 2; c++) {
        const float* src = c ? R : L;
        im.real_[c].insert(im.real_[c].end(), src, src + n);
    }
    im.real_len += n;
    im.run_ready_();
}

long long ScnetEngine::latency_host_samples() const {
    const Impl& im = *impl_;
    const double model441 = (double)im.net->algorithmic_latency_samples();
    const double down_delay = double(kResamplerHalf);                        // 48 kHz domain
    const double up_delay = double(kResamplerHalf) * kHostRate / 44100.0;    // 44.1 -> 48 kHz
    return (long long)std::ceil((model441 + up_delay) * kHostRate / 44100.0 + down_delay);
}

bool ScnetEngine::reset(std::string& err) {
    Impl& im = *impl_;
    im.net->reset();
    im.res.reset();
    im.in_[0].clear(); im.in_[1].clear();
    im.mid_[0].clear(); im.mid_[1].clear();
    im.real_[0].clear(); im.real_[1].clear();
    im.real_len = 0;
    im.real_base = im.prefill;
    im.npass = 0;
    im.win.clear();
    for (int c = 0; c < kChannels; c++) {
        im.out441[c].clear();
        im.out_[c].clear();
    }
    im.steps = 0;
    im.p95 = 0.0;
    im.total_ms = 0.0;
    im.window_ms_.clear();
    (void)err;
    return true;
}

void ScnetEngine::flush() {
    Impl& im = *impl_;
    // smallest p with p*step + blk0 + step >= prefill + real_len
    const int64_t num = im.real_len + im.prefill - im.blk0 - im.step;
    const int64_t p_target = num <= 0 ? 0 : (num + im.step - 1) / im.step;
    const std::vector<float> zeros(16384, 0.f);
    for (int guard = 0; im.npass <= p_target && guard < 100000; guard++)
        push(zeros.data(), zeros.data(), 8192);
}

int ScnetEngine::read(float* out8, int max) {
    Impl& im = *impl_;
    im.pump_out_();
    const int n = (int)std::min<size_t>((size_t)max, im.out_[0].size());
    if (n > 0) {
        for (int c = 0; c < kChannels; ++c) {
            std::copy(im.out_[c].begin(), im.out_[c].begin() + n, out8 + (size_t)c * n);
            im.out_[c].erase(im.out_[c].begin(), im.out_[c].begin() + n);
        }
    }
    return n;
}

int ScnetEngine::read_model(float* out8, int max) {
    Impl& im = *impl_;
    const int n = (int)std::min<size_t>((size_t)max, im.out441[0].size());
    if (n > 0) {
        for (int c = 0; c < kChannels; ++c) {
            std::copy(im.out441[c].begin(), im.out441[c].begin() + n, out8 + (size_t)c * n);
            im.out441[c].erase(im.out441[c].begin(), im.out441[c].begin() + n);
        }
    }
    return n;
}

double ScnetEngine::step_audio_ms() const { return 1000.0 * impl_->net->emit() * ScnetNet::kHop / 44100.0; }

long long ScnetEngine::steps() const { return impl_->steps; }
double ScnetEngine::step_ms_p95() const { return impl_->p95; }
double ScnetEngine::step_ms_total() const { return impl_->total_ms; }

}  // namespace scnet
}  // namespace srf
