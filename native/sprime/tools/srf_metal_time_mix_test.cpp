#include "ggml-metal.h"
#include "ggml.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <memory>
#include <vector>

namespace {

using Context = std::unique_ptr<ggml_context, decltype(&ggml_free)>;
using Buffer = std::unique_ptr<ggml_backend_buffer, decltype(&ggml_backend_buffer_free)>;

std::vector<float> signal(size_t count, float phase, float amplitude) {
    std::vector<float> data(count);
    for (size_t i = 0; i < count; ++i) data[i] = amplitude * std::sin(float(i) * 0.193f + phase);
    return data;
}

bool check(ggml_context* ctx, ggml_backend_t backend, ggml_tensor* result,
           const std::vector<float>& expected, const char* operation) {
    auto* graph = ggml_new_graph(ctx);
    ggml_build_forward_expand(graph, result);
    if (ggml_backend_graph_compute(backend, graph) != GGML_STATUS_SUCCESS) return false;

    std::vector<float> got(expected.size());
    ggml_backend_tensor_get(result, got.data(), 0, got.size() * sizeof(float));
    for (size_t i = 0; i < got.size(); ++i) {
        if (!(std::abs(got[i] - expected[i]) <= 3e-5f * (1.0f + std::abs(expected[i])))) {
            std::fprintf(stderr, "%s disagrees at element %zu: %.8g vs %.8g\n",
                         operation, i, got[i], expected[i]);
            return false;
        }
    }
    return true;
}

bool check_geglu(ggml_backend_t backend, int channels) {
    constexpr int rows = 5;
    Context ctx(ggml_init({2 << 20, nullptr, true}), ggml_free);
    if (!ctx) return false;
    auto* x = ggml_new_tensor_2d(ctx.get(), GGML_TYPE_F32, 2 * channels, rows);
    auto* bias = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_F32, 2 * channels);
    auto* result = ggml_srf_geglu_erf(ctx.get(), x, bias);
    Buffer buffer(ggml_backend_alloc_ctx_tensors(ctx.get(), backend), ggml_backend_buffer_free);
    if (!buffer) return false;
    const auto input = signal(2 * channels * rows, 0.4f, 3.8f);
    const auto offsets = signal(2 * channels, 1.1f, 0.35f);
    ggml_backend_tensor_set(x, input.data(), 0, ggml_nbytes(x));
    ggml_backend_tensor_set(bias, offsets.data(), 0, ggml_nbytes(bias));

    std::vector<float> expected(channels * rows);
    for (int r = 0; r < rows; ++r) {
        for (int c = 0; c < channels; ++c) {
            int i = r * 2 * channels + c;
            float gate = input[i] + offsets[c];
            float value = input[i + channels] + offsets[c + channels];
            expected[r * channels + c] = 0.5f * gate * (1.0f + std::erf(gate / std::sqrt(2.0f))) * value;
        }
    }
    return check(ctx.get(), backend, result, expected, "GEGLU with bias");
}

bool check_depthwise(ggml_backend_t backend, int frames, int skip = 0) {
    constexpr int channels = 128, bands = 3, tap_count = 7;
    constexpr float eps = 1e-5f;
    const auto input = signal(channels * frames * bands, 0.17f, 1.3f);
    const auto bias = signal(channels, 0.8f, 0.21f);
    const auto scale = signal(channels, 0.53f, 1.17f);
    const auto weights = signal(channels * tap_count, 0.23f, 0.45f);
    std::vector<ggml_fp16_t> taps(weights.size());
    for (size_t i = 0; i < weights.size(); ++i) taps[i] = ggml_fp32_to_fp16(weights[i]);

    Context ctx(ggml_init({2 << 20, nullptr, true}), ggml_free);
    if (!ctx) return false;
    auto* x = ggml_new_tensor_3d(ctx.get(), GGML_TYPE_F32, channels, frames, bands);
    auto* w = ggml_new_tensor_2d(ctx.get(), GGML_TYPE_F16, channels, tap_count);
    auto* b = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_F32, channels);
    auto* s = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_F32, channels);
    auto* result = ggml_srf_depthwise_rms_skip(ctx.get(), x, w, b, s, eps, skip);
    Buffer buffer(ggml_backend_alloc_ctx_tensors(ctx.get(), backend), ggml_backend_buffer_free);
    if (!buffer) return false;
    ggml_backend_tensor_set(x, input.data(), 0, ggml_nbytes(x));
    ggml_backend_tensor_set(w, taps.data(), 0, ggml_nbytes(w));
    ggml_backend_tensor_set(b, bias.data(), 0, ggml_nbytes(b));
    ggml_backend_tensor_set(s, scale.data(), 0, ggml_nbytes(s));

    std::vector<float> expected(input.size());
    for (int band = 0; band < bands; ++band)
        for (int f = 0; f < frames; ++f) {
            const int row = (band * frames + f) * channels;
            float squares = 0.0f;
            for (int c = 0; c < channels; ++c) {
                float y = bias[c];
                for (int tap = 0; tap < tap_count; ++tap) {
                    const int src = f + tap - 3;
                    if (src < 0 || src >= frames) continue;
                    const float sample = input[(band * frames + src) * channels + c];
                    const float rounded = ggml_fp16_to_fp32(ggml_fp32_to_fp16(sample));
                    y += rounded * ggml_fp16_to_fp32(taps[tap * channels + c]);
                }
                expected[row + c] = y;
                squares += y * y;
            }
            const float inv_rms = 1.0f / std::sqrt(squares / channels + eps);
            for (int c = 0; c < channels; ++c) expected[row + c] *= inv_rms * scale[c];
        }
    if (skip > 0) {
        std::vector<float> fresh;
        for (int band = 0; band < bands; ++band) {
            for (int f = 0; f < frames; ++f) {
                if (f >= 3 && f < 3 + skip) continue;
                const auto row = expected.begin() + (band * frames + f) * channels;
                fresh.insert(fresh.end(), row, row + channels);
            }
        }
        expected.swap(fresh);
    }
    return check(ctx.get(), backend, result, expected, "depthwise RMS");
}

bool check_grn(ggml_backend_t backend, int valid, int first, int count) {
    constexpr int channels = 341, frames = 51, bands = 3;
    const auto input = signal(channels * frames * bands, 0.15f, 0.27f);
    const auto gamma = signal(channels, 0.61f, 1.2f);
    const auto beta = signal(channels, 0.95f, 0.34f);
    Context ctx(ggml_init({2 << 20, nullptr, true}), ggml_free);
    if (!ctx) return false;
    auto* x = ggml_new_tensor_3d(ctx.get(), GGML_TYPE_F32, channels, frames, bands);
    auto* g = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_F32, channels);
    auto* b = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_F32, channels);
    auto* result = ggml_srf_grn(ctx.get(), x, g, b, valid, first, count);
    Buffer buffer(ggml_backend_alloc_ctx_tensors(ctx.get(), backend), ggml_backend_buffer_free);
    if (!buffer) return false;
    ggml_backend_tensor_set(x, input.data(), 0, ggml_nbytes(x));
    ggml_backend_tensor_set(g, gamma.data(), 0, ggml_nbytes(g));
    ggml_backend_tensor_set(b, beta.data(), 0, ggml_nbytes(b));

    std::vector<float> expected(channels * count * bands);
    for (int band = 0; band < bands; ++band) {
        float norms[channels], sum = 0.0f;
        for (int c = 0; c < channels; ++c) {
            float squares = 0.0f;
            for (int f = frames - valid; f < frames; ++f) {
                const float v = input[(band * frames + f) * channels + c];
                squares += v * v;
            }
            norms[c] = std::sqrt(squares);
            sum += norms[c];
        }
        const float mean = sum / channels + 1e-6f;
        for (int f = 0; f < count; ++f)
            for (int c = 0; c < channels; ++c) {
                const float v = input[(band * frames + first + f) * channels + c];
                expected[(band * count + f) * channels + c] = ((v * (norms[c] / mean)) * gamma[c] + beta[c]) + v;
            }
    }
    return check(ctx.get(), backend, result, expected, "global response normalization");
}

// Compare with the full GPU reduction and inspect the saved rows. Low Latency
// copies overlapping cache ranges, while Power Saving replaces them entirely.
bool check_cache(ggml_backend_t backend, int save_first, int keep, bool prime) {
    constexpr int channels = 341, frames = 51, bands = 3;
    const int skip = prime ? 0 : keep;
    const int valid = prime ? 36 : frames;
    const auto full = signal(channels * frames * bands, 0.73f, 1.25f);
    const auto gamma = signal(channels, 0.21f, 0.6f);
    const auto beta = signal(channels, 0.86f, 0.4f);
    std::vector<float> fresh, old_cache, next_cache;
    for (int b = 0; b < bands; ++b) {
        for (int f = 0; f < frames; ++f) {
            const auto row = full.begin() + (b * frames + f) * channels;
            if (f < 3 || f >= 3 + skip) fresh.insert(fresh.end(), row, row + channels);
            if (f >= 3 && f < 3 + keep) old_cache.insert(old_cache.end(), row, row + channels);
            if (f >= save_first && f < save_first + keep) next_cache.insert(next_cache.end(), row, row + channels);
        }
    }
    if (prime) std::fill(old_cache.begin(), old_cache.end(), -8.0f);
    Context ctx(ggml_init({2 << 20, nullptr, true}), ggml_free);
    if (!ctx) return false;
    auto* whole = ggml_new_tensor_3d(ctx.get(), GGML_TYPE_F32, channels, frames, bands);
    auto* part = ggml_new_tensor_3d(ctx.get(), GGML_TYPE_F32, channels, frames - skip, bands);
    auto* cache = ggml_new_tensor_3d(ctx.get(), GGML_TYPE_F32, channels, keep, bands);
    auto* g = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_F32, channels);
    auto* b = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_F32, channels);
    auto* reference = ggml_srf_grn(ctx.get(), whole, g, b, valid, 3, frames - 6);
    auto* result = ggml_srf_grn_cached(ctx.get(), part, g, b, cache, frames, save_first, valid, 3, frames - 6);
    Buffer buffer(ggml_backend_alloc_ctx_tensors(ctx.get(), backend), ggml_backend_buffer_free);
    if (!buffer) return false;
    auto upload = [](ggml_tensor* t, const std::vector<float>& data) {
        ggml_backend_tensor_set(t, data.data(), 0, data.size() * sizeof(float));
    };
    upload(whole, full);
    upload(part, fresh);
    upload(cache, old_cache);
    upload(g, gamma);
    upload(b, beta);
    auto* graph = ggml_new_graph(ctx.get());
    ggml_build_forward_expand(graph, reference);
    ggml_build_forward_expand(graph, result);
    if (ggml_backend_graph_compute(backend, graph) != GGML_STATUS_SUCCESS) return false;
    auto read = [](ggml_tensor* t) {
        std::vector<float> data(ggml_nelements(t));
        ggml_backend_tensor_get(t, data.data(), 0, ggml_nbytes(t));
        return data;
    };
    if (read(reference) == read(result) && read(cache) == next_cache) return true;
    std::fprintf(stderr, "TimeMix cache mismatch (save %d, keep %d, prime %d)\n", save_first, keep, int(prime));
    return false;
}

bool check_rebase(ggml_backend_t backend) {
    constexpr int slots = 5, heads = 3, bands = 7, positions = 8;
    Context ctx(ggml_init({2 << 20, nullptr, true}), ggml_free);
    if (!ctx) return false;
    auto* baseline = ggml_new_tensor_4d(ctx.get(), GGML_TYPE_F16, 64, slots, heads, bands);
    auto* packed = ggml_dup_tensor(ctx.get(), baseline);
    auto* pos = ggml_new_tensor_1d(ctx.get(), GGML_TYPE_I32, slots);
    auto* table = ggml_new_tensor_3d(ctx.get(), GGML_TYPE_F32, 2, 16, positions);
    auto* keys = ggml_view_4d(ctx.get(), baseline, 32, slots, heads, bands,
                              baseline->nb[1], baseline->nb[2], baseline->nb[3], 0);
    auto* rotated = ggml_srf_rope(ctx.get(), ggml_cast(ctx.get(), keys, GGML_TYPE_F32), pos, table, 1, 0);
    auto* graph = ggml_new_graph(ctx.get());
    ggml_build_forward_expand(graph, ggml_cpy(ctx.get(), rotated, keys));
    ggml_build_forward_expand(graph, ggml_srf_rebase_keys_inplace(ctx.get(), packed, pos, table));
    Buffer buffer(ggml_backend_alloc_ctx_tensors(ctx.get(), backend), ggml_backend_buffer_free);
    if (!buffer) return false;

    const auto input = signal(ggml_nelements(packed), 0.71f, 4.5f);
    std::vector<ggml_fp16_t> before(input.size()), expected(input.size()), got(input.size());
    for (size_t i = 0; i < input.size(); ++i) before[i] = ggml_fp32_to_fp16(input[i]);
    ggml_backend_tensor_set(baseline, before.data(), 0, ggml_nbytes(baseline));
    ggml_backend_tensor_set(packed, before.data(), 0, ggml_nbytes(packed));
    std::vector<float> angles(ggml_nelements(table));
    for (int p = 0; p < positions; ++p) for (int j = 0; j < 16; ++j) {
        const float angle = 0.061f * p * (j + 1);
        angles[p * 32 + 2 * j] = std::cos(angle);
        angles[p * 32 + 2 * j + 1] = std::sin(angle);
    }
    ggml_backend_tensor_set(table, angles.data(), 0, ggml_nbytes(table));
    for (int shift : {0, -3, 6}) {
        const std::vector<int32_t> offsets(slots, shift);
        ggml_backend_tensor_set(pos, offsets.data(), 0, ggml_nbytes(pos));
        if (ggml_backend_graph_compute(backend, graph) != GGML_STATUS_SUCCESS) return false;
        ggml_backend_tensor_get(baseline, expected.data(), 0, ggml_nbytes(baseline));
        ggml_backend_tensor_get(packed, got.data(), 0, ggml_nbytes(packed));
        const auto mismatch = std::mismatch(expected.begin(), expected.end(), got.begin()).first;
        if (mismatch != expected.end()) {
            const auto i = size_t(mismatch - expected.begin());
            std::fprintf(stderr, "packed key rotation at shift %d, element %zu: %.8g vs %.8g (input %.8g)\n",
                         shift, i, ggml_fp16_to_fp32(got[i]), ggml_fp16_to_fp32(expected[i]), ggml_fp16_to_fp32(before[i]));
            return false;
        }
    }
    return true;
}

} // namespace

int main() {
    std::unique_ptr<ggml_backend, decltype(&ggml_backend_free)> backend(ggml_backend_metal_init(), ggml_backend_free);
    if (!backend || !ggml_backend_metal_supports_family(backend.get(), 7)) return 77;
    return check_geglu(backend.get(), 31) && check_geglu(backend.get(), 256) &&
           check_depthwise(backend.get(), 1) && check_depthwise(backend.get(), 51) &&
           check_depthwise(backend.get(), 51, 21) && check_grn(backend.get(), 51, 0, 51) &&
           check_grn(backend.get(), 24, 23, 24) && check_cache(backend.get(), 27, 21, true) &&
           check_cache(backend.get(), 27, 17, false) && check_cache(backend.get(), 11, 37, false) &&
           check_rebase(backend.get()) ? 0 : 1;
}
