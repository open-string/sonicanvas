#include "synth_drums.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <vector>

namespace {
constexpr double tau = 6.283185307179586;
enum Drum { kick, snare, clap, closedHat, openHat, lowTom, midTom, highTom, crash, ride, drumCount };
struct Sound {
    double seconds;
    double pitch;
    float level;
    float pan; // -1 = left, +1 = right
};
constexpr std::array<Sound, drumCount> sounds {{
    {0.65, 51, .68f, 0}, {0.38, 178, .52f, -.04f}, {0.31, 0, .46f, .10f},
    {0.12, 0, .34f, -.18f}, {0.65, 0, .35f, -.18f},
    {0.58, 91, .52f, .29f}, {0.50, 128, .50f, .03f}, {0.42, 169, .49f, -.25f},
    {1.65, 0, .45f, -.27f}, {1.30, 0, .40f, .29f}
}};

// General MIDI kit pieces, including alternate GM notes commonly sent by drum pads.
int drumForNote(unsigned note) {
    switch (note) {
        case 35: case 36: return kick;
        case 38: case 40: return snare;
        case 39: return clap;
        case 42: case 44: return closedHat;
        case 46: return openHat;
        case 41: case 43: case 45: return lowTom;
        case 47: case 48: return midTom;
        case 50: return highTom;
        case 49: case 52: case 55: case 57: return crash;
        case 51: case 53: case 59: return ride;
        default: return -1;
    }
}

std::vector<float> synthesize(Drum drum, double rate) {
    const Sound &s = sounds[drum];
    std::vector<float> pcm(static_cast<size_t>(std::ceil(s.seconds * rate)));
    uint32_t seed = 7919u * (1u + drum);
    double slow = 0, fast = 0;
    const double low = 1 - std::exp(-tau * std::min(1700.0, .18 * rate) / rate);
    const double high = 1 - std::exp(-tau * std::min(9000.0, .43 * rate) / rate);
    float peak = 0;
    for (size_t i = 0; i < pcm.size(); ++i) {
        const double t = i / rate;
        seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5;
        const double white = seed / 2147483648.0 - 1;
        slow += low * (white - slow);
        fast += high * (white - fast);
        const double hiss = fast - slow;
        double sample;
        if (drum == kick || drum == lowTom || drum == midTom || drum == highTom) {
            // Integrate the falling pitch to keep the membrane's phase continuous.
            const bool bass = drum == kick;
            const double drop = bass ? .026 : .045;
            const double phase = tau * (s.pitch * t + (bass ? 135 : 0.45 * s.pitch) * drop * -std::expm1(-t / drop));
            sample = std::sin(phase) * std::exp(-7 * t / s.seconds)
                   + .24 * std::sin((bass ? 2.0 : 1.57) * phase) * std::exp(-19 * t / s.seconds)
                   + .18 * hiss * std::exp(-t / .006);
        } else if (drum == snare) {
            const double body = std::sin(tau * (s.pitch * t + .52 * -std::expm1(-t / .014)))
                              + .35 * std::sin(tau * 322 * t);
            sample = .53 * body * std::exp(-t / .045) + 1.35 * hiss * std::exp(-t / .063);
        } else if (drum == clap) {
            const double burst = t < .031 ? std::exp(-std::fmod(t, .0105) / .0031)
                                          : .65 * std::exp(-(t - .031) / .044);
            sample = (slow + .54 * hiss) * burst;
        } else {
            const bool cymbal = drum == crash || drum == ride;
            // Inharmonic modes give the cymbals a metallic attack. Keep partials below Nyquist.
            double metal = 0;
            for (double hz : {2137., 3191., 4273., 5897., 7433.}) {
                const double frequency = hz * (drum == ride ? .72 : 1.);
                if (frequency < .46 * rate) metal += std::sin(tau * frequency * t);
            }
            const double tail = std::exp(-t * 7 / s.seconds);
            sample = hiss * tail + (drum == ride ? .19 : .09) * metal *
                     std::exp(-t * (cymbal ? 9 : 15) / s.seconds);
            if (drum == ride) sample += .52 * std::sin(tau * 1063 * t) * std::exp(-t / .115);
        }
        const double attack = std::min(1.0, t / .0007);
        const double release = std::min(1.0, (pcm.size() - 1 - i) / (.007 * rate));
        pcm[i] = static_cast<float>(sample * attack * release);
        peak = std::max(peak, std::abs(pcm[i]));
    }
    for (auto &sample : pcm) sample *= s.level / peak;
    return pcm;
}

struct Voice {
    int drum = -1;
    int channel = 0;
    size_t frame = 0;
    uint64_t hit = 0;
    float gain = 0, chokeStep = 0;
};
} // namespace

struct sm_drums {
    std::array<std::vector<float>, drumCount> pcm;
    std::array<Voice, 32> voices;
    uint64_t hits = 0;
    float chokeFrames;

    explicit sm_drums(double rate) : chokeFrames(static_cast<float>(.009 * rate)) {
        for (int i = 0; i < drumCount; ++i) pcm[i] = synthesize(static_cast<Drum>(i), rate);
    }

    void midi(uint32_t word) {
        const unsigned command = (word >> 16) & 0xf0;
        const int channel = (word >> 16) & 15;
        const unsigned note = (word >> 8) & 127, velocity = word & 127;
        if (command == 0xb0 && (note == 120 || note == 123)) {
            for (auto &voice : voices) if (voice.channel == channel) voice.drum = -1;
            return;
        }
        if (command != 0x90 || velocity == 0) return; // One-shots ring through note-off.
        const int drum = drumForNote(note);
        if (drum < 0) return;
        Voice *slot = &voices.front();
        for (auto &voice : voices) {
            if (voice.channel == channel && voice.drum == openHat &&
                (drum == closedHat || drum == openHat) && voice.chokeStep == 0)
                voice.chokeStep = voice.gain / chokeFrames;
            if (voice.drum < 0 || (slot->drum >= 0 && voice.hit < slot->hit)) slot = &voice;
        }
        const float v = velocity / 127.f;
        *slot = Voice{drum, channel, 0, ++hits, v * (.35f + .65f * v), 0};
    }
};

sm_drums *sm_drums_open(double rate) {
    if (!(rate >= 8000 && rate <= 384000)) return nullptr;
    try { return new sm_drums(rate); } catch (...) { return nullptr; }
}

void sm_drums_close(sm_drums *kit) { delete kit; }

void sm_drums_render(sm_drums *kit, const uint32_t *events, int count, float *left, float *right, int frames) {
    std::fill_n(left, frames, 0.f);
    std::fill_n(right, frames, 0.f);
    for (int i = 0; i < count; ++i) kit->midi(events[i]);
    for (auto &voice : kit->voices) {
        if (voice.drum < 0) continue;
        const auto &pcm = kit->pcm[voice.drum];
        const float pan = sounds[voice.drum].pan;
        const int length = std::min<size_t>(frames, pcm.size() - voice.frame);
        for (int i = 0; i < length; ++i) {
            const float sample = pcm[voice.frame++] * voice.gain;
            left[i] += sample * (1 - pan);
            right[i] += sample * (1 + pan);
            voice.gain -= voice.chokeStep;
            if (voice.gain <= 0) break;
        }
        if (voice.frame == pcm.size() || voice.gain <= 0) voice.drum = -1;
    }
}
