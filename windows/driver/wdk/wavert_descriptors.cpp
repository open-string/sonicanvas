// SPDX-License-Identifier: MIT
#include "wavert.hpp"

namespace sonicanvas {
namespace {
// PCM16 / 48 kHz. Each PnP adapter owns its channel-specific descriptor;
// reconfiguring one card cannot change another live card's format.
KSDATARANGE_AUDIO pcm_range = {
    {sizeof(KSDATARANGE_AUDIO), 0, 4, 0, STATICGUIDOF(KSDATAFORMAT_TYPE_AUDIO),
     STATICGUIDOF(KSDATAFORMAT_SUBTYPE_PCM), STATICGUIDOF(KSDATAFORMAT_SPECIFIER_WAVEFORMATEX)},
    2, 16, 16, 48000, 48000
};
KSDATARANGE bridge_range = {
    sizeof(KSDATARANGE), 0, 0, 0, STATICGUIDOF(KSDATAFORMAT_TYPE_AUDIO),
    STATICGUIDOF(KSDATAFORMAT_SUBTYPE_ANALOG), STATICGUIDOF(KSDATAFORMAT_SPECIFIER_NONE)
};
PKSDATARANGE pcm_ranges[] = {reinterpret_cast<PKSDATARANGE>(&pcm_range)};
PKSDATARANGE bridge_ranges[] = {&bridge_range};

PCPIN_DESCRIPTOR pin(bool input, bool host, const GUID* category, ULONG instances) {
    PCPIN_DESCRIPTOR p = {};
    p.MaxGlobalInstanceCount = p.MaxFilterInstanceCount = instances;
    auto& k = p.KsPinDescriptor;
    k.DataRangesCount = 1;
    k.DataRanges = host ? pcm_ranges : bridge_ranges;
    k.DataFlow = input ? KSPIN_DATAFLOW_IN : KSPIN_DATAFLOW_OUT;
    k.Communication = host ? KSPIN_COMMUNICATION_SINK : KSPIN_COMMUNICATION_NONE;
    k.Category = category;
    return p;
}
PCPIN_DESCRIPTOR render_pins[2], capture_pins[2], render_topology[2], capture_topology[2];
PCCONNECTION_DESCRIPTOR connection = {PCFILTER_NODE, 0, PCFILTER_NODE, 1};
PCFILTER_DESCRIPTOR render_description = {}, capture_description = {};
PCFILTER_DESCRIPTOR render_topology_description = {}, capture_topology_description = {};
volatile LONG initialized = 0;
void describe(PCFILTER_DESCRIPTOR& d, PCPIN_DESCRIPTOR* pins) {
    d.PinSize = sizeof(PCPIN_DESCRIPTOR);
    d.PinCount = 2;
    d.Pins = pins;
    d.ConnectionCount = 1;
    d.Connections = &connection;
}
void initialize() {
    // DriverEntry calls this before registering the AddDevice callback.
    // There are no dynamic initializers or pageable callbacks at DPC level.
    if (InterlockedCompareExchange(&initialized, 1, 0)) return;
    render_pins[0] = pin(true, true, &KSCATEGORY_AUDIO, 1);
    render_pins[1] = pin(false, false, &KSCATEGORY_AUDIO, 0);
    capture_pins[0] = pin(true, false, &KSCATEGORY_AUDIO, 0);
    capture_pins[1] = pin(false, true, &KSCATEGORY_AUDIO, 8);
    render_topology[0] = pin(true, false, &KSCATEGORY_AUDIO, 0);
    render_topology[1] = pin(false, false, &KSNODETYPE_SPEAKER, 0);
    capture_topology[0] = pin(true, false, &KSNODETYPE_MICROPHONE, 0);
    capture_topology[1] = pin(false, false, &KSCATEGORY_AUDIO, 0);
    describe(render_description, render_pins);
    describe(capture_description, capture_pins);
    describe(render_topology_description, render_topology);
    describe(capture_topology_description, capture_topology);
}
KSDATAFORMAT_WAVEFORMATEXTENSIBLE format(ULONG channels) {
    KSDATAFORMAT_WAVEFORMATEXTENSIBLE f = {};
    f.DataFormat.FormatSize = sizeof(f);
    f.DataFormat.SampleSize = channels*2;
    f.DataFormat.MajorFormat = KSDATAFORMAT_TYPE_AUDIO;
    f.DataFormat.SubFormat = KSDATAFORMAT_SUBTYPE_PCM;
    f.DataFormat.Specifier = KSDATAFORMAT_SPECIFIER_WAVEFORMATEX;
    auto& w = f.WaveFormatExt;
    w.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
    w.Format.nChannels = static_cast<WORD>(channels);
    w.Format.nSamplesPerSec = 48000;
    w.Format.nAvgBytesPerSec = 48000*channels*2;
    w.Format.nBlockAlign = static_cast<WORD>(channels*2);
    w.Format.wBitsPerSample = 16;
    w.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
    w.Samples.wValidBitsPerSample = 16;
    w.dwChannelMask = channels==2 ? KSAUDIO_SPEAKER_STEREO : 0;
    w.SubFormat = KSDATAFORMAT_SUBTYPE_PCM;
    return f;
}
} // namespace
PCFILTER_DESCRIPTOR* WaveDescription(bool capture) {
    initialize();
    return capture ? &capture_description : &render_description;
}
PCFILTER_DESCRIPTOR* TopologyDescription(bool capture) {
    initialize();
    return capture ? &capture_topology_description : &render_topology_description;
}
void ConfigureDescriptions(CableAdapter& adapter) {
    initialize();adapter.range=pcm_range;adapter.range.MaximumChannels=adapter.channels;adapter.range.DataRange.SampleSize=adapter.frame_bytes;
    adapter.ranges[0]=reinterpret_cast<PKSDATARANGE>(&adapter.range);
    for(ULONG i=0;i<2;++i) {
        const auto* original=WaveDescription(i!=0);adapter.descriptions[i]=*original;
        RtlCopyMemory(adapter.pins[i],original->Pins,2*sizeof(PCPIN_DESCRIPTOR));
        adapter.pins[i][i ? 1 : 0].KsPinDescriptor.DataRanges=adapter.ranges;adapter.descriptions[i].Pins=adapter.pins[i];
    }
}
bool ValidFormat(PKSDATAFORMAT f,ULONG channels) {
    if (!f || f->FormatSize < sizeof(KSDATAFORMAT_WAVEFORMATEX) ||
        !IsEqualGUIDAligned(f->MajorFormat, KSDATAFORMAT_TYPE_AUDIO) ||
        !IsEqualGUIDAligned(f->SubFormat, KSDATAFORMAT_SUBTYPE_PCM) ||
        !IsEqualGUIDAligned(f->Specifier, KSDATAFORMAT_SPECIFIER_WAVEFORMATEX)) return false;
    const auto& w = reinterpret_cast<KSDATAFORMAT_WAVEFORMATEX*>(f)->WaveFormatEx;
    if (w.nChannels != channels || w.nSamplesPerSec != 48000 || w.wBitsPerSample != 16 ||
        w.nBlockAlign != channels*2 || w.nAvgBytesPerSec != 48000*channels*2) return false;
    if (w.wFormatTag == WAVE_FORMAT_PCM) return w.cbSize == 0;
    if (w.wFormatTag != WAVE_FORMAT_EXTENSIBLE || w.cbSize < 22 ||
        f->FormatSize < sizeof(KSDATAFORMAT_WAVEFORMATEXTENSIBLE)) return false;
    const auto& ext = reinterpret_cast<KSDATAFORMAT_WAVEFORMATEXTENSIBLE*>(f)->WaveFormatExt;
    return ext.Samples.wValidBitsPerSample == 16 &&
        (ext.dwChannelMask == 0 || (channels==2 && ext.dwChannelMask == KSAUDIO_SPEAKER_STEREO)) &&
        IsEqualGUIDAligned(ext.SubFormat, KSDATAFORMAT_SUBTYPE_PCM);
}
NTSTATUS FormatIntersection(ULONG pin_id, PKSDATARANGE range, ULONG size, PVOID output, PULONG required,ULONG channels) {
    if (!range || !required || pin_id > 1) return STATUS_INVALID_PARAMETER;
    *required = 0;
    if (range->FormatSize < sizeof(KSDATARANGE_AUDIO) ||
        !IsEqualGUIDAligned(range->MajorFormat, KSDATAFORMAT_TYPE_AUDIO) ||
        (!IsEqualGUIDAligned(range->SubFormat, KSDATAFORMAT_SUBTYPE_PCM) &&
         !IsEqualGUIDAligned(range->SubFormat, KSDATAFORMAT_SUBTYPE_WILDCARD)) ||
        !IsEqualGUIDAligned(range->Specifier, KSDATAFORMAT_SPECIFIER_WAVEFORMATEX)) return STATUS_NO_MATCH;
    const auto audio = reinterpret_cast<KSDATARANGE_AUDIO*>(range);
    if (audio->MaximumChannels < channels || audio->MinimumBitsPerSample > 16 ||
        audio->MaximumBitsPerSample < 16 || audio->MinimumSampleFrequency > 48000 ||
        audio->MaximumSampleFrequency < 48000) return STATUS_NO_MATCH;
    *required = sizeof(KSDATAFORMAT_WAVEFORMATEXTENSIBLE);
    if (!size) return STATUS_BUFFER_OVERFLOW;
    if (size < *required) return STATUS_BUFFER_TOO_SMALL;
    if (!output) return STATUS_INVALID_PARAMETER;
    const auto value = format(channels);
    RtlCopyMemory(output, &value, sizeof(value));
    return STATUS_SUCCESS;
}
} // namespace sonicanvas
