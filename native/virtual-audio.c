/*
     File: virtual-audio.c

     SonicanvasVirtualAudio — a dynamic multi-device virtual audio driver (AudioServerPlugIn / HAL plugin).

     Copyright (c) 2026 Yihui Xiong and Sonicanvas contributors.
     Released under the MIT License; see the LICENSE file at the repository root.

     The AudioServerPlugIn object model, property dispatch and zero-timestamp scaffolding
     in this file are derived from Apple's "Creating an Audio Server Driver Plug-in"
     sample code (NullAudio.c), which carries the following notice:

       Copyright © 2021 Apple Inc.

       Permission is hereby granted, free of charge, to any person obtaining a copy of this
       software and associated documentation files (the "Software"), to deal in the Software
       without restriction, including without limitation the rights to use, copy, modify,
       merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
       permit persons to whom the Software is furnished to do so, subject to the following
       conditions:

       The above copyright notice and this permission notice shall be included in all copies
       or substantial portions of the Software.

       THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
       INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
       PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
       HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
       CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE
       OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

     Architecture:
       - one plug-in bundle, one box, N runtime-configured devices (max 16)
       - each device: user-visible name, persistent UID, arbitrary channel count (1..64),
         one input stream + one output stream, volume/mute controls per scope,
         its own ring buffer (loopback: apps play into it, apps record from it)
       - all devices share one virtual clock and one nominal sample rate
       - the device table is persisted via AudioServerPlugInHost storage and restored
         in Initialize(), so devices survive coreaudiod restarts
       - external control channel: custom property 'wvcg' on the plug-in object
           GET  -> CFArray of {uid, name, channels}
           SET  -> CFDictionary command {action: add|remove|update, uid, name?, channels?}
         mutations notify the HAL (box/plugin device-list) so devices appear/disappear
         immediately; channel-count and sample-rate changes are STAGED (pendingChannels /
         gRequestedSampleRate) and only committed inside PerformDeviceConfigurationChange,
         where the HAL guarantees IO is stopped — committing them early would let the IO
         path read the live buffers with a geometry they were not allocated for. The
         sample rate is shared, so its change is requested on every device at once.

     Limits: devices <= 16, channels <= 64, sources of commands: any local client
     (the property only reaches this code through coreaudiod).
*/

//==================================================================================================
//	Includes
//==================================================================================================
#include <CoreAudio/AudioServerPlugIn.h>
#include <CoreFoundation/CoreFoundation.h>
#include <dispatch/dispatch.h>
#include <mach/mach_time.h>
#include <math.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/syslog.h>

//==================================================================================================
#pragma mark Macros
//==================================================================================================

#if TARGET_RT_BIG_ENDIAN
#define    FourCCToCString(the4CC)    { ((char*)&the4CC)[0], ((char*)&the4CC)[1], ((char*)&the4CC)[2], ((char*)&the4CC)[3], 0 }
#else
#define    FourCCToCString(the4CC)    { ((char*)&the4CC)[3], ((char*)&the4CC)[2], ((char*)&the4CC)[1], ((char*)&the4CC)[0], 0 }
#endif

#ifndef __MAC_12_0
#define kAudioObjectPropertyElementMain kAudioObjectPropertyElementMaster
#endif

#define	WAVYVA_DEBUG	0

#if WAVYVA_DEBUG
    #define    DebugMsg(inFormat, ...)    syslog(LOG_NOTICE, "SonicanvasVA: " inFormat, ## __VA_ARGS__)
    #define    FailIf(inCondition, inHandler, inMessage)                           \
    if(inCondition)                                                                \
    {                                                                              \
        DebugMsg(inMessage);                                                       \
        goto inHandler;                                                            \
    }
    #define    FailWithAction(inCondition, inAction, inHandler, inMessage)         \
    if(inCondition)                                                                \
    {                                                                              \
        DebugMsg(inMessage);                                                       \
        { inAction; }                                                              \
        goto inHandler;                                                            \
    }
#else
    #define    DebugMsg(inFormat, ...)
    #define    FailIf(inCondition, inHandler, inMessage)                           \
    if(inCondition)                                                                \
    {                                                                              \
    goto inHandler;                                                                \
    }
    #define    FailWithAction(inCondition, inAction, inHandler, inMessage)         \
    if(inCondition)                                                                \
    {                                                                              \
    { inAction; }                                                                  \
    goto inHandler;                                                                \
    }
#endif

#ifndef	minimum
#define minimum(a,b) (((a)<(b))?(a):(b))
#endif

//==================================================================================================
#pragma mark Constants and object IDs
//==================================================================================================

#define kPlugIn_BundleID        "audio.sonicanvas.virtualaudio"
#define kVA_ManufacturerName      "sonicanvas"
#define kBox_UID                "SonicanvasVA_Box_UID"
#define kDevice_ModelUID        "SonicanvasVA_Model_UID"
#define kDevice_UID_Prefix      "SonicanvasVA_"
#define kDevice_UID_Suffix      "_UID"

#define kMax_Devices            16
#define kMax_Channels           64
#define kMax_NameChars          96

//	Object ID layout: the plug-in object, one box, then a 16-slot block per device.
enum
{
    kObjectID_PlugIn            = kAudioObjectPlugInObject,
    kObjectID_Box               = 2,
    kDeviceID_Base              = 0x00000100,
    kDeviceID_Block             = 0x00000010,
};

enum
{
    kDeviceSubID_Device         = 0,
    kDeviceSubID_Stream_Input   = 1,
    kDeviceSubID_Stream_Output  = 2,
    kDeviceSubID_Volume_In      = 3,
    kDeviceSubID_Mute_In        = 4,
    kDeviceSubID_Volume_Out     = 5,
    kDeviceSubID_Mute_Out       = 6,
};

enum
{
    kVAChange_SampleRate  = 1,
    kVAChange_Channels    = 2,
    kVAChange_Name        = 3,
};

//	Custom configuration property on the plug-in object.
#define kVAProperty_Config       'wvcg'

static const UInt32 kSampleRateList[] = { 8000, 16000, 24000, 44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000, 705600, 768000 };
enum { kSampleRateListSize = sizeof(kSampleRateList) / sizeof(UInt32) };

#define kRing_Buffer_Frames      16384	//	必须与 kTimeStamp_Period 一致（HAL 按周期推算输入可用性）
#define kTimeStamp_Period        16384
#define kVA_BitsPerChannel        32
#define kVA_BytesPerChannel       4

//	Volume control model. Each device keeps a linear gain (0..1) per scope that the IO
//	path multiplies into the signal. The HAL slider position p (0..1) maps to that gain
//	through a cubic taper, gain = p^3: it follows perceived loudness closely across a
//	~60 dB span and reaches true silence at p = 0. Decibel properties describe the same
//	gain, clamped to [kVolumeFloorDB, kVolumeCeilingDB]; the floor itself means silence.
static const Float32 kVolumeFloorDB   = -72.0f;
static const Float32 kVolumeCeilingDB = 0.0f;

//==================================================================================================
#pragma mark State
//==================================================================================================

typedef struct VADevice
{
    //	`inUse` and `channels` are written while BOTH locks are held and read under
    //	either one, so the IO path can validate a slot and its geometry with only
    //	gIO_Mutex (see SonicanvasVA_DoIOOperation).
    Boolean         inUse;
    AudioObjectID   id;             //	device object ID (block base)
    CFStringRef     uid;            //	retained, persistent
    CFStringRef     name;           //	retained, user visible
    UInt32          channels;
    UInt32          pendingChannels; //	requested count, committed in PerformDeviceConfigurationChange

    //	IO state (guarded by gIO_Mutex)
    UInt64          ioRunning;
    UInt64          pendingStops;   //	StopIO calls the HAL still owes a device removed from this slot
    Float32*        ring;
    UInt32          ringChannels;   //	geometry the ring was allocated with (must equal `channels` to use it)
    Boolean         ringCleared;
    Float64         lastWriteEndSampleTime;

    //	controls: written from the control path, read from the IO path every cycle.
    //	Atomic so the IO path does not need gState_Mutex to sample them.
    _Atomic Float32 volumeIn;
    _Atomic Float32 volumeOut;
    _Atomic Boolean muteIn;
    _Atomic Boolean muteOut;
} VADevice;

//	Lock order is always gState_Mutex → gIO_Mutex. The IO path takes gIO_Mutex only:
//	the control path builds CF objects and calls WriteToStorage under gState_Mutex,
//	and holding that on the render thread stalls every sonicanvas device system-wide.
static pthread_mutex_t              gState_Mutex                 = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t              gIO_Mutex                    = PTHREAD_MUTEX_INITIALIZER;
static UInt32                       gPlugIn_RefCount             = 0;
static AudioServerPlugInHostRef     gPlugIn_Host                 = NULL;

static Boolean                      gBox_Acquired                = true;
static CFStringRef                  gBox_Name                    = NULL;

static VADevice                     gDevices[kMax_Devices];

//	Shared virtual clock (all devices run at the same nominal rate).
static Float64                      gSampleRate                  = 48000.0;
static Float64                      gRequestedSampleRate         = 0.0;
static Float64                      gHostTicksPerFrame           = 0.0;
static UInt64                       gClock_AnchorHostTime        = 0;
static Float64                      gClock_PreviousTicks         = 0.0;
static UInt64                       gClock_NumberTimeStamps      = 0;
//	Number of devices with at least one IO client (guarded by gIO_Mutex). The virtual
//	clock is re-anchored on every 0→1 transition: GetZeroTimeStamp only advances one
//	ring period per call, so a stamp left behind after an idle stretch would take
//	thousands of cycles to catch up to wall time.
static UInt32                       gIO_ActiveDevices            = 0;

//==================================================================================================
#pragma mark Prototypes
//==================================================================================================

void*   SonicanvasVA_Create(CFAllocatorRef inAllocator, CFUUIDRef inRequestedTypeUUID);
static HRESULT     SonicanvasVA_QueryInterface(void* inDriver, REFIID inUUID, LPVOID* outInterface);
static ULONG       SonicanvasVA_AddRef(void* inDriver);
static ULONG       SonicanvasVA_Release(void* inDriver);
static OSStatus    SonicanvasVA_Initialize(AudioServerPlugInDriverRef inDriver, AudioServerPlugInHostRef inHost);
static OSStatus    SonicanvasVA_CreateDevice(AudioServerPlugInDriverRef inDriver, CFDictionaryRef inDescription, const AudioServerPlugInClientInfo* inClientInfo, AudioObjectID* outDeviceObjectID);
static OSStatus    SonicanvasVA_DestroyDevice(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID);
static OSStatus    SonicanvasVA_AddDeviceClient(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, const AudioServerPlugInClientInfo* inClientInfo);
static OSStatus    SonicanvasVA_RemoveDeviceClient(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, const AudioServerPlugInClientInfo* inClientInfo);
static OSStatus    SonicanvasVA_PerformDeviceConfigurationChange(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt64 inChangeAction, void* inChangeInfo);
static OSStatus    SonicanvasVA_AbortDeviceConfigurationChange(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt64 inChangeAction, void* inChangeInfo);
static Boolean     SonicanvasVA_HasProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress);
static OSStatus    SonicanvasVA_IsPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable);
static OSStatus    SonicanvasVA_GetPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize);
static OSStatus    SonicanvasVA_GetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData);
static OSStatus    SonicanvasVA_SetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData);
static OSStatus    SonicanvasVA_StartIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID);
static OSStatus    SonicanvasVA_StopIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID);
static OSStatus    SonicanvasVA_GetZeroTimeStamp(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, Float64* outSampleTime, UInt64* outHostTime, UInt64* outSeed);
static OSStatus    SonicanvasVA_WillDoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, Boolean* outWillDo, Boolean* outWillDoInPlace);
static OSStatus    SonicanvasVA_BeginIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo* inIOCycleInfo);
static OSStatus    SonicanvasVA_DoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, AudioObjectID inStreamObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo* inIOCycleInfo, void* ioMainBuffer, void* ioSecondaryBuffer);
static OSStatus    SonicanvasVA_EndIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo* inIOCycleInfo);

static Boolean     VA_HasPlugInProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress);
static OSStatus    VA_IsPlugInPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable);
static OSStatus    VA_GetPlugInPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize);
static OSStatus    VA_GetPlugInPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData);
static OSStatus    VA_SetPlugInPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData);

static Boolean     VA_HasBoxProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress);
static OSStatus    VA_IsBoxPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable);
static OSStatus    VA_GetBoxPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize);
static OSStatus    VA_GetBoxPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData);
static OSStatus    VA_SetBoxPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData);

static Boolean     VA_HasDeviceProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress);
static OSStatus    VA_IsDevicePropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable);
static OSStatus    VA_GetDevicePropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize);
static OSStatus    VA_GetDevicePropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData);
static OSStatus    VA_SetDevicePropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData);

static Boolean     VA_HasStreamProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress);
static OSStatus    VA_IsStreamPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable);
static OSStatus    VA_GetStreamPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize);
static OSStatus    VA_GetStreamPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData);
static OSStatus    VA_SetStreamPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData);

static Boolean     VA_HasControlProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress);
static OSStatus    VA_IsControlPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable);
static OSStatus    VA_GetControlPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize);
static OSStatus    VA_GetControlPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData);
static OSStatus    VA_SetControlPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData);

//==================================================================================================
#pragma mark The Interface
//==================================================================================================

static AudioServerPlugInDriverInterface    gAudioServerPlugInDriverInterface =
{
    NULL,
    SonicanvasVA_QueryInterface,
    SonicanvasVA_AddRef,
    SonicanvasVA_Release,
    SonicanvasVA_Initialize,
    SonicanvasVA_CreateDevice,
    SonicanvasVA_DestroyDevice,
    SonicanvasVA_AddDeviceClient,
    SonicanvasVA_RemoveDeviceClient,
    SonicanvasVA_PerformDeviceConfigurationChange,
    SonicanvasVA_AbortDeviceConfigurationChange,
    SonicanvasVA_HasProperty,
    SonicanvasVA_IsPropertySettable,
    SonicanvasVA_GetPropertyDataSize,
    SonicanvasVA_GetPropertyData,
    SonicanvasVA_SetPropertyData,
    SonicanvasVA_StartIO,
    SonicanvasVA_StopIO,
    SonicanvasVA_GetZeroTimeStamp,
    SonicanvasVA_WillDoIOOperation,
    SonicanvasVA_BeginIOOperation,
    SonicanvasVA_DoIOOperation,
    SonicanvasVA_EndIOOperation
};
static AudioServerPlugInDriverInterface*    gAudioServerPlugInDriverInterfacePtr    = &gAudioServerPlugInDriverInterface;
static AudioServerPlugInDriverRef           gAudioServerPlugInDriverRef             = &gAudioServerPlugInDriverInterfacePtr;

//==================================================================================================
#pragma mark Device table helpers
//==================================================================================================

static AudioObjectID device_object_id(UInt32 slot)
{
    return (AudioObjectID)(kDeviceID_Base + slot * kDeviceID_Block + kDeviceSubID_Device);
}

static AudioObjectID device_sub_object_id(const VADevice* dev, UInt32 sub)
{
    return (AudioObjectID)(dev->id - kDeviceSubID_Device + sub);
}

//	These lookups must be called with gState_Mutex held (or from contexts where the
//	table is quiescent, e.g. before Initialize returns).
static VADevice* find_device_by_id(AudioObjectID inObjectID)
{
    if(inObjectID < kDeviceID_Base || (inObjectID - kDeviceID_Base) % kDeviceID_Block != 0)
    {
        return NULL;
    }
    UInt32 slot = (inObjectID - kDeviceID_Base) / kDeviceID_Block;
    if(slot >= kMax_Devices || !gDevices[slot].inUse || gDevices[slot].id != inObjectID)
    {
        return NULL;
    }
    return &gDevices[slot];
}

//	Slot lookup that ignores `inUse`: StopIO for a device removed while it still had
//	clients must still find its slot to drain the outstanding count (see free_device).
static VADevice* find_slot_by_id(AudioObjectID inObjectID)
{
    if(inObjectID < kDeviceID_Base || (inObjectID - kDeviceID_Base) % kDeviceID_Block != 0)
    {
        return NULL;
    }
    UInt32 slot = (inObjectID - kDeviceID_Base) / kDeviceID_Block;
    if(slot >= kMax_Devices || device_object_id(slot) != inObjectID)
    {
        return NULL;
    }
    return &gDevices[slot];
}

//	Restart the shared virtual clock from now. Call with gIO_Mutex held, whenever the
//	first device starts IO or the sample rate changes (the stored tick offsets are in
//	old-rate units and would otherwise be reinterpreted at the new rate).
static void reanchor_clock(void)
{
    gClock_AnchorHostTime = mach_absolute_time();
    gClock_PreviousTicks = 0.0;
    gClock_NumberTimeStamps = 0;
}

static VADevice* find_device_by_sub_object(AudioObjectID inObjectID)
{
    if(inObjectID < kDeviceID_Base + kDeviceSubID_Stream_Input)
    {
        return NULL;
    }
    UInt32 offset = inObjectID - kDeviceID_Base;
    UInt32 slot = offset / kDeviceID_Block;
    UInt32 sub = offset % kDeviceID_Block;
    if(slot >= kMax_Devices || sub < kDeviceSubID_Stream_Input || sub > kDeviceSubID_Mute_Out)
    {
        return NULL;
    }
    VADevice* dev = &gDevices[slot];
    if(!dev->inUse || device_sub_object_id(dev, sub) != inObjectID)
    {
        return NULL;
    }
    return dev;
}

static UInt32 device_count(void)
{
    UInt32 n = 0;
    for(UInt32 i = 0; i < kMax_Devices; ++i)
    {
        if(gDevices[i].inUse)
        {
            ++n;
        }
    }
    return n;
}

//	Valid UIDs look like SonicanvasVA_<1..32 chars of [A-Za-z0-9-]>_UID
static Boolean valid_uid(CFStringRef uid)
{
    if(uid == NULL || CFGetTypeID(uid) != CFStringGetTypeID())
    {
        return false;
    }
    char buf[160];
    if(!CFStringGetCString(uid, buf, sizeof(buf), kCFStringEncodingUTF8))
    {
        return false;
    }
    size_t len = strlen(buf);
    size_t plen = strlen(kDevice_UID_Prefix);
    size_t slen = strlen(kDevice_UID_Suffix);
    if(len <= plen + slen || len >= 128)
    {
        return false;
    }
    if(strncmp(buf, kDevice_UID_Prefix, plen) != 0 || strcmp(buf + len - slen, kDevice_UID_Suffix) != 0)
    {
        return false;
    }
    for(size_t i = plen; i < len - slen; ++i)
    {
        char c = buf[i];
        if(!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-'))
        {
            return false;
        }
    }
    return true;
}

static Boolean valid_name(CFStringRef name)
{
    if(name == NULL || CFGetTypeID(name) != CFStringGetTypeID())
    {
        return false;
    }
    CFIndex len = CFStringGetLength(name);
    return len > 0 && len <= kMax_NameChars;
}

static VADevice* find_device_by_uid(CFStringRef uid)
{
    for(UInt32 i = 0; i < kMax_Devices; ++i)
    {
        if(gDevices[i].inUse && CFStringCompare(gDevices[i].uid, uid, 0) == kCFCompareEqualTo)
        {
            return &gDevices[i];
        }
    }
    return NULL;
}

//	Caller holds gState_Mutex.
static void free_device(VADevice* dev)
{
    //	ring buffer and the slot's IO bookkeeping are owned by the IO path
    pthread_mutex_lock(&gIO_Mutex);
    if(dev->ring != NULL)
    {
        free(dev->ring);
        dev->ring = NULL;
    }
    dev->ringChannels = 0;
    //	Removing a device with live clients: the HAL still owes us one StopIO per
    //	client, and those arrive after the slot is already free. Carry the count
    //	over to pendingStops so the late stops drain it (StopIO uses find_slot_by_id
    //	for exactly this) instead of leaving ioRunning stuck above zero forever,
    //	which used to make the slot permanently unallocatable — the only recovery
    //	being `killall coreaudiod`.
    if(dev->ioRunning > 0)
    {
        dev->pendingStops += dev->ioRunning;
        dev->ioRunning = 0;
        if(gIO_ActiveDevices > 0)
        {
            --gIO_ActiveDevices;
        }
    }
    //	published under both locks so the IO path can trust it while holding gIO_Mutex
    dev->inUse = false;
    pthread_mutex_unlock(&gIO_Mutex);
    if(dev->uid != NULL)
    {
        CFRelease(dev->uid);
        dev->uid = NULL;
    }
    if(dev->name != NULL)
    {
        CFRelease(dev->name);
        dev->name = NULL;
    }
    dev->pendingChannels = 0;
}

//	Serialize the device table for host storage. Caller releases the result.
static CFArrayRef serialize_devices(void)
{
    CFMutableArrayRef array = CFArrayCreateMutable(NULL, 0, &kCFTypeArrayCallBacks);
    for(UInt32 i = 0; i < kMax_Devices; ++i)
    {
        VADevice* dev = &gDevices[i];
        if(!dev->inUse)
        {
            continue;
        }
        CFMutableDictionaryRef d = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
        CFDictionarySetValue(d, CFSTR("uid"), dev->uid);
        CFDictionarySetValue(d, CFSTR("name"), dev->name);
        CFNumberRef ch = CFNumberCreate(NULL, kCFNumberSInt32Type, &dev->channels);
        CFDictionarySetValue(d, CFSTR("channels"), ch);
        CFRelease(ch);
        CFArrayAppendValue(array, d);
        CFRelease(d);
    }
    return array;
}

//	Rebuild the device table from storage. Returns how many devices were loaded.
static UInt32 deserialize_devices(CFArrayRef array)
{
    UInt32 loaded = 0;
    CFIndex count = array != NULL ? CFArrayGetCount(array) : 0;
    for(CFIndex i = 0; i < count && loaded < kMax_Devices; ++i)
    {
        CFDictionaryRef d = (CFDictionaryRef)CFArrayGetValueAtIndex(array, i);
        if(d == NULL || CFGetTypeID(d) != CFDictionaryGetTypeID())
        {
            continue;
        }
        CFStringRef uid = (CFStringRef)CFDictionaryGetValue(d, CFSTR("uid"));
        CFStringRef name = (CFStringRef)CFDictionaryGetValue(d, CFSTR("name"));
        CFNumberRef chNum = (CFNumberRef)CFDictionaryGetValue(d, CFSTR("channels"));
        SInt32 channels = 0;
        if(!valid_uid(uid) || !valid_name(name) || chNum == NULL || CFGetTypeID(chNum) != CFNumberGetTypeID() ||
           !CFNumberGetValue(chNum, kCFNumberSInt32Type, &channels) || channels < 1 || channels > kMax_Channels)
        {
            continue;
        }
        if(find_device_by_uid(uid) != NULL)
        {
            continue;
        }
        VADevice* dev = &gDevices[loaded];
        dev->inUse = true;
        dev->id = device_object_id(loaded);
        dev->uid = CFRetain(uid);
        dev->name = CFRetain(name);
        dev->channels = (UInt32)channels;
        dev->pendingChannels = 0;
        dev->ioRunning = 0;
        dev->pendingStops = 0;
        dev->ring = NULL;
        dev->ringChannels = 0;
        dev->ringCleared = true;
        dev->lastWriteEndSampleTime = 0.0;
        dev->volumeIn = 1.0;
        dev->volumeOut = 1.0;
        dev->muteIn = false;
        dev->muteOut = false;
        ++loaded;
    }
    return loaded;
}

//	Caller holds gState_Mutex. Snapshots the table under the lock (cheap — at most 16
//	small dictionaries) but hands the actual WriteToStorage to a background queue:
//	that call reaches coreaudiod's storage layer and can take milliseconds, and every
//	millisecond spent holding gState_Mutex here is a millisecond of stalled IO on
//	every sonicanvas device (add/remove/rename/channel changes all land in this path).
static void persist_devices(void)
{
    if(gPlugIn_Host == NULL)
    {
        return;
    }
    //	serial: back-to-back snapshots must reach storage in the order they were taken
    static dispatch_once_t once;
    static dispatch_queue_t queue;
    dispatch_once(&once, ^{ queue = dispatch_queue_create("com.sonicanvas.va.persist", DISPATCH_QUEUE_SERIAL); });

    CFArrayRef array = serialize_devices();
    if(array != NULL)
    {
        //	ownership of `array` moves into the block (plain C blocks do not retain)
        dispatch_async(queue, ^{
            if(gPlugIn_Host != NULL)
            {
                gPlugIn_Host->WriteToStorage(gPlugIn_Host, CFSTR("devices"), array);
            }
            CFRelease(array);
        });
    }
}

//	Stage a new nominal sample rate and run EVERY device through the HAL's
//	config-change machinery. gSampleRate / gHostTicksPerFrame are shared by all
//	devices, so changing one card's rate re-times all of them: requesting the change
//	on only the edited device left the others running IO while their zero timestamps
//	silently switched cadence, and their clients kept feeding at the old rate (48k→96k
//	played back at double speed). Caller holds gState_Mutex.
static void request_sample_rate_change(Float64 newRate)
{
    if(gRequestedSampleRate == newRate)
    {
        return;
    }
    gRequestedSampleRate = newRate;

    //	wrapped in a struct so the block captures the ids by value (C arrays cannot be)
    struct { AudioObjectID ids[kMax_Devices]; UInt32 count; } snapshot = { { 0 }, 0 };
    for(UInt32 i = 0; i < kMax_Devices; ++i)
    {
        if(gDevices[i].inUse)
        {
            snapshot.ids[snapshot.count++] = gDevices[i].id;
        }
    }
    if(snapshot.count == 0)
    {
        return;
    }
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        if(gPlugIn_Host == NULL)
        {
            return;
        }
        for(UInt32 i = 0; i < snapshot.count; ++i)
        {
            gPlugIn_Host->RequestDeviceConfigurationChange(gPlugIn_Host, snapshot.ids[i], kVAChange_SampleRate, NULL);
        }
    });
}

//	Notify the HAL that the set of devices changed. Called after the table was
//	mutated (with gState_Mutex no longer held).
static void notify_device_list_changed(void)
{
    if(gPlugIn_Host == NULL)
    {
        return;
    }
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        AudioObjectPropertyAddress addresses[2];
        addresses[0].mSelector = kAudioBoxPropertyDeviceList;
        addresses[0].mScope = kAudioObjectPropertyScopeGlobal;
        addresses[0].mElement = kAudioObjectPropertyElementMain;
        addresses[1].mSelector = kAudioObjectPropertyOwnedObjects;
        addresses[1].mScope = kAudioObjectPropertyScopeGlobal;
        addresses[1].mElement = kAudioObjectPropertyElementMain;
        gPlugIn_Host->PropertiesChanged(gPlugIn_Host, kObjectID_Box, 2, addresses);

        AudioObjectPropertyAddress pluginAddress = { kAudioPlugInPropertyDeviceList, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        gPlugIn_Host->PropertiesChanged(gPlugIn_Host, kObjectID_PlugIn, 1, &pluginAddress);
    });
}

static void notify_device_property(AudioObjectID inDeviceObjectID, AudioObjectPropertySelector inSelector)
{
    if(gPlugIn_Host == NULL)
    {
        return;
    }
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        AudioObjectPropertyAddress address = { inSelector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        gPlugIn_Host->PropertiesChanged(gPlugIn_Host, inDeviceObjectID, 1, &address);
    });
}

//	Volume conversions for the model described at kVolumeFloorDB. Every HAL volume
//	property goes through these four, so scalar, decibel and the Convert* selectors
//	always agree. The `!(x > bound)` form also sends NaN to the silent end.

static Float32 gain_from_position(Float32 position)
{
    if(!(position > 0.0f)) return 0.0f;
    if(position >= 1.0f) return 1.0f;
    return position * position * position;
}

static Float32 position_from_gain(Float32 gain)
{
    if(!(gain > 0.0f)) return 0.0f;
    if(gain >= 1.0f) return 1.0f;
    return cbrtf(gain);
}

static Float32 decibels_from_gain(Float32 gain)
{
    if(!(gain > 0.0f)) return kVolumeFloorDB;
    Float32 db = 20.0f * log10f(gain);
    return (db < kVolumeFloorDB) ? kVolumeFloorDB : ((db > kVolumeCeilingDB) ? kVolumeCeilingDB : db);
}

static Float32 gain_from_decibels(Float32 db)
{
    if(!(db > kVolumeFloorDB)) return 0.0f;
    if(db >= kVolumeCeilingDB) return 1.0f;
    return powf(10.0f, db / 20.0f);
}

//	Ring buffer access. Sample time t lives at frame (t mod kRing_Buffer_Frames) of the
//	interleaved ring; a transfer that runs past the last frame continues at frame 0.

static void ring_read(const Float32* ring, UInt32 channels, Float64 sampleTime, Float32* dst, UInt32 frames)
{
    UInt32 start = (UInt32)((UInt64)sampleTime % kRing_Buffer_Frames);
    UInt32 beforeWrap = kRing_Buffer_Frames - start;
    if(beforeWrap > frames) beforeWrap = frames;
    size_t frameBytes = (size_t)channels * sizeof(Float32);
    memcpy(dst, ring + (size_t)start * channels, beforeWrap * frameBytes);
    if(frames > beforeWrap)
        memcpy(dst + (size_t)beforeWrap * channels, ring, (frames - beforeWrap) * frameBytes);
}

static void ring_write(Float32* ring, UInt32 channels, Float64 sampleTime, const Float32* src, UInt32 frames)
{
    UInt32 start = (UInt32)((UInt64)sampleTime % kRing_Buffer_Frames);
    UInt32 beforeWrap = kRing_Buffer_Frames - start;
    if(beforeWrap > frames) beforeWrap = frames;
    size_t frameBytes = (size_t)channels * sizeof(Float32);
    memcpy(ring + (size_t)start * channels, src, beforeWrap * frameBytes);
    if(frames > beforeWrap)
        memcpy(ring, src + (size_t)beforeWrap * channels, (frames - beforeWrap) * frameBytes);
}

//==================================================================================================
#pragma mark Factory and COM
//==================================================================================================

__attribute__((visibility("default")))
void*	SonicanvasVA_Create(CFAllocatorRef inAllocator, CFUUIDRef inRequestedTypeUUID)
{
    #pragma unused(inAllocator)
    void* theAnswer = NULL;
    if(inRequestedTypeUUID != NULL && CFEqual(inRequestedTypeUUID, kAudioServerPlugInTypeUUID))
    {
        theAnswer = gAudioServerPlugInDriverRef;
    }
    return theAnswer;
}

static HRESULT	SonicanvasVA_QueryInterface(void* inDriver, REFIID inUUID, LPVOID* outInterface)
{
    HRESULT theAnswer = 0;
    CFUUIDRef theRequestedUUID = NULL;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_QueryInterface: bad driver reference");
    FailWithAction(outInterface == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_QueryInterface: no place to store the returned interface");

    theRequestedUUID = CFUUIDCreateFromUUIDBytes(NULL, inUUID);
    FailWithAction(theRequestedUUID == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_QueryInterface: failed to create the CFUUIDRef");

    if(CFEqual(theRequestedUUID, IUnknownUUID) || CFEqual(theRequestedUUID, kAudioServerPlugInDriverInterfaceUUID))
    {
        pthread_mutex_lock(&gState_Mutex);
        ++gPlugIn_RefCount;
        pthread_mutex_unlock(&gState_Mutex);
        *outInterface = gAudioServerPlugInDriverRef;
    }
    else
    {
        theAnswer = E_NOINTERFACE;
    }

    CFRelease(theRequestedUUID);

Done:
    return theAnswer;
}

static ULONG	SonicanvasVA_AddRef(void* inDriver)
{
    ULONG theAnswer = 0;
    FailIf(inDriver != gAudioServerPlugInDriverRef, Done, "SonicanvasVA_AddRef: bad driver reference");
    pthread_mutex_lock(&gState_Mutex);
    if(gPlugIn_RefCount < UINT32_MAX)
    {
        ++gPlugIn_RefCount;
    }
    theAnswer = gPlugIn_RefCount;
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static ULONG	SonicanvasVA_Release(void* inDriver)
{
    ULONG theAnswer = 0;
    FailIf(inDriver != gAudioServerPlugInDriverRef, Done, "SonicanvasVA_Release: bad driver reference");
    pthread_mutex_lock(&gState_Mutex);
    if(gPlugIn_RefCount > 0)
    {
        --gPlugIn_RefCount;
    }
    theAnswer = gPlugIn_RefCount;
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark Basic Operations
//==================================================================================================

static OSStatus	SonicanvasVA_Initialize(AudioServerPlugInDriverRef inDriver, AudioServerPlugInHostRef inHost)
{
    OSStatus theAnswer = 0;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_Initialize: bad driver reference");

    gPlugIn_Host = inHost;

    //	box acquired flag
    CFPropertyListRef theSettingsData = NULL;
    gPlugIn_Host->CopyFromStorage(gPlugIn_Host, CFSTR("box acquired"), &theSettingsData);
    if(theSettingsData != NULL)
    {
        if(CFGetTypeID(theSettingsData) == CFBooleanGetTypeID())
        {
            gBox_Acquired = CFBooleanGetValue((CFBooleanRef)theSettingsData);
        }
        else if(CFGetTypeID(theSettingsData) == CFNumberGetTypeID())
        {
            SInt32 theValue = 0;
            CFNumberGetValue((CFNumberRef)theSettingsData, kCFNumberSInt32Type, &theValue);
            gBox_Acquired = theValue ? 1 : 0;
        }
        CFRelease(theSettingsData);
        theSettingsData = NULL;
    }

    if(gBox_Name == NULL)
    {
        gBox_Name = CFSTR("Sonicanvas Virtual Audio");
    }

    //	device table
    gPlugIn_Host->CopyFromStorage(gPlugIn_Host, CFSTR("devices"), &theSettingsData);
    if(theSettingsData != NULL)
    {
        if(CFGetTypeID(theSettingsData) == CFArrayGetTypeID())
        {
            deserialize_devices((CFArrayRef)theSettingsData);
        }
        CFRelease(theSettingsData);
    }

    //	host clock
    struct mach_timebase_info theTimeBaseInfo;
    mach_timebase_info(&theTimeBaseInfo);
    Float64 theHostClockFrequency = (Float64)theTimeBaseInfo.denom / (Float64)theTimeBaseInfo.numer;
    theHostClockFrequency *= 1000000000.0;
    gHostTicksPerFrame = theHostClockFrequency / gSampleRate;

    DebugMsg("initialized with %u device(s)", (unsigned)device_count());

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_CreateDevice(AudioServerPlugInDriverRef inDriver, CFDictionaryRef inDescription, const AudioServerPlugInClientInfo* inClientInfo, AudioObjectID* outDeviceObjectID)
{
    #pragma unused(inDescription, inClientInfo, outDeviceObjectID)
    //	Only transport managers implement this.
    OSStatus theAnswer = kAudioHardwareUnsupportedOperationError;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_CreateDevice: bad driver reference");

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_DestroyDevice(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID)
{
    #pragma unused(inDeviceObjectID)
    OSStatus theAnswer = kAudioHardwareUnsupportedOperationError;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_DestroyDevice: bad driver reference");

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_AddDeviceClient(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, const AudioServerPlugInClientInfo* inClientInfo)
{
    #pragma unused(inClientInfo)
    OSStatus theAnswer = 0;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_AddDeviceClient: bad driver reference");
    pthread_mutex_lock(&gState_Mutex);
    FailWithAction(find_device_by_id(inDeviceObjectID) == NULL, theAnswer = kAudioHardwareBadObjectError, Done_unlock, "SonicanvasVA_AddDeviceClient: bad device ID");
Done_unlock:
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_RemoveDeviceClient(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, const AudioServerPlugInClientInfo* inClientInfo)
{
    #pragma unused(inClientInfo)
    OSStatus theAnswer = 0;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_RemoveDeviceClient: bad driver reference");
    pthread_mutex_lock(&gState_Mutex);
    FailWithAction(find_device_by_id(inDeviceObjectID) == NULL, theAnswer = kAudioHardwareBadObjectError, Done_unlock, "SonicanvasVA_RemoveDeviceClient: bad device ID");
Done_unlock:
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_PerformDeviceConfigurationChange(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt64 inChangeAction, void* inChangeInfo)
{
    //	The HAL guarantees IO is stopped while this runs. It re-reads the affected
    //	properties afterwards.
    #pragma unused(inChangeInfo)
    OSStatus theAnswer = 0;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_PerformDeviceConfigurationChange: bad driver reference");

    pthread_mutex_lock(&gState_Mutex);
    VADevice* dev = find_device_by_id(inDeviceObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done_unlock, "SonicanvasVA_PerformDeviceConfigurationChange: bad device ID");

    switch(inChangeAction)
    {
        case kVAChange_SampleRate:
        {
            //	The rate is global, so the first device to reach Perform commits it and
            //	the rest arrive as no-ops — but they still had their IO stopped and
            //	restarted around it, which is the point of requesting the change on
            //	every device (see request_sample_rate_change).
            Float64 newRate = gRequestedSampleRate;
            gRequestedSampleRate = 0.0;
            if(newRate >= 1.0)
            {
                gSampleRate = newRate;
                struct mach_timebase_info theTimeBaseInfo;
                mach_timebase_info(&theTimeBaseInfo);
                Float64 theHostClockFrequency = (Float64)theTimeBaseInfo.denom / (Float64)theTimeBaseInfo.numer;
                theHostClockFrequency *= 1000000000.0;
                gHostTicksPerFrame = theHostClockFrequency / gSampleRate;
                //	the stored tick offsets are in old-rate units
                pthread_mutex_lock(&gIO_Mutex);
                reanchor_clock();
                pthread_mutex_unlock(&gIO_Mutex);
            }
            break;
        }

        case kVAChange_Channels:
        {
            //	IO is stopped: commit the staged channel count and drop the ring so the
            //	next StartIO reallocates it at the new geometry
            Boolean committed = false;
            pthread_mutex_lock(&gIO_Mutex);
            if(dev->pendingChannels >= 1 && dev->pendingChannels <= kMax_Channels &&
               dev->pendingChannels != dev->channels)
            {
                dev->channels = dev->pendingChannels;
                committed = true;
            }
            dev->pendingChannels = 0;
            if(dev->ring != NULL)
            {
                free(dev->ring);
                dev->ring = NULL;
            }
            dev->ringChannels = 0;
            dev->ringCleared = true;
            dev->lastWriteEndSampleTime = 0.0;
            pthread_mutex_unlock(&gIO_Mutex);
            if(committed)
            {
                persist_devices();
                DebugMsg("committed channels=%d", (int)dev->channels);
            }
            break;
        }

        case kVAChange_Name:
            //	name already updated by the command handler
            break;

        default:
            theAnswer = kAudioHardwareIllegalOperationError;
            break;
    }

Done_unlock:
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_AbortDeviceConfigurationChange(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt64 inChangeAction, void* inChangeInfo)
{
    #pragma unused(inChangeInfo)
    OSStatus theAnswer = 0;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_AbortDeviceConfigurationChange: bad driver reference");

    //	the change never happened: drop what was staged for it, otherwise the next
    //	unrelated config change would commit a stale request
    pthread_mutex_lock(&gState_Mutex);
    if(inChangeAction == kVAChange_SampleRate)
    {
        gRequestedSampleRate = 0.0;
    }
    else if(inChangeAction == kVAChange_Channels)
    {
        VADevice* dev = find_device_by_id(inDeviceObjectID);
        if(dev != NULL)
        {
            pthread_mutex_lock(&gIO_Mutex);
            dev->pendingChannels = 0;
            pthread_mutex_unlock(&gIO_Mutex);
        }
    }
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark Property Operations (dispatch)
//==================================================================================================

static Boolean	SonicanvasVA_HasProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress)
{
    Boolean theAnswer = false;
    FailIf(inDriver != gAudioServerPlugInDriverRef, Done, "SonicanvasVA_HasProperty: bad driver reference");
    FailIf(inAddress == NULL, Done, "SonicanvasVA_HasProperty: no address");

    pthread_mutex_lock(&gState_Mutex);
    if(inObjectID == kObjectID_PlugIn)
    {
        theAnswer = VA_HasPlugInProperty(inDriver, inObjectID, inClientProcessID, inAddress);
    }
    else if(inObjectID == kObjectID_Box)
    {
        theAnswer = VA_HasBoxProperty(inDriver, inObjectID, inClientProcessID, inAddress);
    }
    else if(find_device_by_id(inObjectID) != NULL)
    {
        theAnswer = VA_HasDeviceProperty(inDriver, inObjectID, inClientProcessID, inAddress);
    }
    else
    {
        VADevice* dev = find_device_by_sub_object(inObjectID);
        if(dev != NULL)
        {
            AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;
            if(sub == kDeviceSubID_Stream_Input || sub == kDeviceSubID_Stream_Output)
            {
                theAnswer = VA_HasStreamProperty(inDriver, inObjectID, inClientProcessID, inAddress);
            }
            else
            {
                theAnswer = VA_HasControlProperty(inDriver, inObjectID, inClientProcessID, inAddress);
            }
        }
    }
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_IsPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable)
{
    OSStatus theAnswer = kAudioHardwareBadObjectError;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_IsPropertySettable: bad driver reference");
    FailWithAction(inAddress == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_IsPropertySettable: no address");
    FailWithAction(outIsSettable == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_IsPropertySettable: no place to put the return value");

    pthread_mutex_lock(&gState_Mutex);
    if(inObjectID == kObjectID_PlugIn)
    {
        theAnswer = VA_IsPlugInPropertySettable(inDriver, inObjectID, inClientProcessID, inAddress, outIsSettable);
    }
    else if(inObjectID == kObjectID_Box)
    {
        theAnswer = VA_IsBoxPropertySettable(inDriver, inObjectID, inClientProcessID, inAddress, outIsSettable);
    }
    else if(find_device_by_id(inObjectID) != NULL)
    {
        theAnswer = VA_IsDevicePropertySettable(inDriver, inObjectID, inClientProcessID, inAddress, outIsSettable);
    }
    else
    {
        VADevice* dev = find_device_by_sub_object(inObjectID);
        if(dev != NULL)
        {
            AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;
            if(sub == kDeviceSubID_Stream_Input || sub == kDeviceSubID_Stream_Output)
            {
                theAnswer = VA_IsStreamPropertySettable(inDriver, inObjectID, inClientProcessID, inAddress, outIsSettable);
            }
            else
            {
                theAnswer = VA_IsControlPropertySettable(inDriver, inObjectID, inClientProcessID, inAddress, outIsSettable);
            }
        }
    }
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_GetPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize)
{
    OSStatus theAnswer = kAudioHardwareBadObjectError;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_GetPropertyDataSize: bad driver reference");
    FailWithAction(inAddress == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_GetPropertyDataSize: no address");
    FailWithAction(outDataSize == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_GetPropertyDataSize: no place to put the return value");

    pthread_mutex_lock(&gState_Mutex);
    if(inObjectID == kObjectID_PlugIn)
    {
        theAnswer = VA_GetPlugInPropertyDataSize(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, outDataSize);
    }
    else if(inObjectID == kObjectID_Box)
    {
        theAnswer = VA_GetBoxPropertyDataSize(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, outDataSize);
    }
    else if(find_device_by_id(inObjectID) != NULL)
    {
        theAnswer = VA_GetDevicePropertyDataSize(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, outDataSize);
    }
    else
    {
        VADevice* dev = find_device_by_sub_object(inObjectID);
        if(dev != NULL)
        {
            AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;
            if(sub == kDeviceSubID_Stream_Input || sub == kDeviceSubID_Stream_Output)
            {
                theAnswer = VA_GetStreamPropertyDataSize(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, outDataSize);
            }
            else
            {
                theAnswer = VA_GetControlPropertyDataSize(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, outDataSize);
            }
        }
    }
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_GetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData)
{
    OSStatus theAnswer = kAudioHardwareBadObjectError;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_GetPropertyData: bad driver reference");
    FailWithAction(inAddress == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_GetPropertyData: no address");
    FailWithAction(outDataSize == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_GetPropertyData: no place to put the return value size");
    FailWithAction(outData == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_GetPropertyData: no place to put the return value");

    pthread_mutex_lock(&gState_Mutex);
    if(inObjectID == kObjectID_PlugIn)
    {
        theAnswer = VA_GetPlugInPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, outDataSize, outData);
    }
    else if(inObjectID == kObjectID_Box)
    {
        theAnswer = VA_GetBoxPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, outDataSize, outData);
    }
    else if(find_device_by_id(inObjectID) != NULL)
    {
        theAnswer = VA_GetDevicePropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, outDataSize, outData);
    }
    else
    {
        VADevice* dev = find_device_by_sub_object(inObjectID);
        if(dev != NULL)
        {
            AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;
            if(sub == kDeviceSubID_Stream_Input || sub == kDeviceSubID_Stream_Output)
            {
                theAnswer = VA_GetStreamPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, outDataSize, outData);
            }
            else
            {
                theAnswer = VA_GetControlPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, outDataSize, outData);
            }
        }
    }
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_SetPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData)
{
    OSStatus theAnswer = kAudioHardwareBadObjectError;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_SetPropertyData: bad driver reference");
    FailWithAction(inAddress == NULL, theAnswer = kAudioHardwareIllegalOperationError, Done, "SonicanvasVA_SetPropertyData: no address");

    pthread_mutex_lock(&gState_Mutex);
    if(inObjectID == kObjectID_PlugIn)
    {
        theAnswer = VA_SetPlugInPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, inData);
    }
    else if(inObjectID == kObjectID_Box)
    {
        theAnswer = VA_SetBoxPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, inData);
    }
    else if(find_device_by_id(inObjectID) != NULL)
    {
        theAnswer = VA_SetDevicePropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, inData);
    }
    else
    {
        VADevice* dev = find_device_by_sub_object(inObjectID);
        if(dev != NULL)
        {
            AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;
            if(sub == kDeviceSubID_Stream_Input || sub == kDeviceSubID_Stream_Output)
            {
                theAnswer = VA_SetStreamPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, inData);
            }
            else
            {
                theAnswer = VA_SetControlPropertyData(inDriver, inObjectID, inClientProcessID, inAddress, inQualifierDataSize, inQualifierData, inDataSize, inData);
            }
        }
    }
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark PlugIn Property Operations
//==================================================================================================

static Boolean	VA_HasPlugInProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    Boolean theAnswer = false;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyManufacturer:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioPlugInPropertyBoxList:
        case kAudioPlugInPropertyTranslateUIDToBox:
        case kAudioPlugInPropertyDeviceList:
        case kAudioPlugInPropertyTranslateUIDToDevice:
        case kAudioPlugInPropertyResourceBundle:
        case kVAProperty_Config:
        case kAudioObjectPropertyCustomPropertyInfoList:
            theAnswer = true;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_IsPlugInPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyManufacturer:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioPlugInPropertyBoxList:
        case kAudioPlugInPropertyTranslateUIDToBox:
        case kAudioPlugInPropertyDeviceList:
        case kAudioPlugInPropertyTranslateUIDToDevice:
        case kAudioPlugInPropertyResourceBundle:
        case kAudioObjectPropertyCustomPropertyInfoList:
            *outIsSettable = false;
            break;

        case kVAProperty_Config:
            *outIsSettable = true;
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetPlugInPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyManufacturer:
        case kAudioPlugInPropertyResourceBundle:
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyOwnedObjects:
        case kAudioPlugInPropertyBoxList:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioPlugInPropertyTranslateUIDToBox:
        case kAudioPlugInPropertyTranslateUIDToDevice:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioPlugInPropertyDeviceList:
            *outDataSize = device_count() * sizeof(AudioObjectID);
            break;

        case kVAProperty_Config:
            *outDataSize = sizeof(CFTypeRef);
            break;

        case kAudioObjectPropertyCustomPropertyInfoList:
            *outDataSize = sizeof(AudioServerPlugInCustomPropertyInfo);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetPlugInPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    OSStatus theAnswer = 0;
    UInt32 theNumberItemsToFetch;

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioObjectPropertyBaseClass");
            *((AudioClassID*)outData) = kAudioObjectClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioObjectPropertyClass");
            *((AudioClassID*)outData) = kAudioPlugInClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            FailWithAction(inDataSize < sizeof(AudioObjectID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioObjectPropertyOwner");
            *((AudioObjectID*)outData) = kAudioObjectUnknown;
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyManufacturer:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioObjectPropertyManufacturer");
            *((CFStringRef*)outData) = CFSTR(kVA_ManufacturerName);
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyOwnedObjects:
        case kAudioPlugInPropertyBoxList:
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioObjectID), 1);
            if(theNumberItemsToFetch > 0)
            {
                ((AudioObjectID*)outData)[0] = kObjectID_Box;
            }
            *outDataSize = theNumberItemsToFetch * sizeof(AudioObjectID);
            break;

        case kAudioPlugInPropertyTranslateUIDToBox:
        {
            FailWithAction(inDataSize < sizeof(AudioObjectID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioPlugInPropertyTranslateUIDToBox");
            FailWithAction(inQualifierData == NULL || inQualifierDataSize != sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: bad qualifier for kAudioPlugInPropertyTranslateUIDToBox");
            *((AudioObjectID*)outData) = kAudioObjectUnknown;
            if(CFStringCompare(*((CFStringRef*)inQualifierData), CFSTR(kBox_UID), 0) == kCFCompareEqualTo)
            {
                *((AudioObjectID*)outData) = kObjectID_Box;
            }
            *outDataSize = sizeof(AudioObjectID);
            break;
        }

        case kAudioPlugInPropertyDeviceList:
        {
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioObjectID), device_count());
            UInt32 k = 0;
            if(gBox_Acquired)
            {
                for(UInt32 i = 0; i < kMax_Devices && k < theNumberItemsToFetch; ++i)
                {
                    if(gDevices[i].inUse)
                    {
                        ((AudioObjectID*)outData)[k++] = gDevices[i].id;
                    }
                }
            }
            else
            {
                k = 0;
            }
            *outDataSize = k * sizeof(AudioObjectID);
            break;
        }

        case kAudioPlugInPropertyTranslateUIDToDevice:
        {
            FailWithAction(inDataSize < sizeof(AudioObjectID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioPlugInPropertyTranslateUIDToDevice");
            FailWithAction(inQualifierData == NULL || inQualifierDataSize != sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: bad qualifier for kAudioPlugInPropertyTranslateUIDToDevice");
            *((AudioObjectID*)outData) = kAudioObjectUnknown;
            if(gBox_Acquired && valid_uid(*((CFStringRef*)inQualifierData)))
            {
                VADevice* dev = find_device_by_uid(*((CFStringRef*)inQualifierData));
                if(dev != NULL)
                {
                    *((AudioObjectID*)outData) = dev->id;
                }
            }
            *outDataSize = sizeof(AudioObjectID);
            break;
        }

        case kAudioPlugInPropertyResourceBundle:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioPlugInPropertyResourceBundle");
            *((CFStringRef*)outData) = CFSTR("SonicanvasVirtualAudio");
            *outDataSize = sizeof(CFStringRef);
            break;

        case kVAProperty_Config:
        {
            FailWithAction(inDataSize < sizeof(CFTypeRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kVAProperty_Config");
            CFArrayRef array = serialize_devices();
            *((CFTypeRef*)outData) = array;
            *outDataSize = sizeof(CFTypeRef);
            break;
        }

        case kAudioObjectPropertyCustomPropertyInfoList:
        {
            //	声明自定义属性的数据类型 —— 宿主据此在 server/client 间序列化数据
            FailWithAction(inDataSize < sizeof(AudioServerPlugInCustomPropertyInfo), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetPlugInPropertyData: not enough space for kAudioObjectPropertyCustomPropertyInfoList");
            AudioServerPlugInCustomPropertyInfo* info = (AudioServerPlugInCustomPropertyInfo*)outData;
            info[0].mSelector = kVAProperty_Config;
            info[0].mPropertyDataType = kAudioServerPlugInCustomPropertyDataTypeCFPropertyList;
            info[0].mQualifierDataType = kAudioServerPlugInCustomPropertyDataTypeNone;
            *outDataSize = sizeof(AudioServerPlugInCustomPropertyInfo);
            break;
        }

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

//	Handle one {action: add|remove|update} command dictionary.
//	Called with gState_Mutex held. Returns 0 on success.
static OSStatus	apply_config_command(CFDictionaryRef cmd)
{
    OSStatus theAnswer = 0;
    CFStringRef action = (CFStringRef)CFDictionaryGetValue(cmd, CFSTR("action"));

    if(action == NULL || CFGetTypeID(action) != CFStringGetTypeID())
    {
        return kAudioHardwareIllegalOperationError;
    }

    if(CFStringCompare(action, CFSTR("add"), 0) == kCFCompareEqualTo)
    {
        CFStringRef uid = (CFStringRef)CFDictionaryGetValue(cmd, CFSTR("uid"));
        CFStringRef name = (CFStringRef)CFDictionaryGetValue(cmd, CFSTR("name"));
        CFNumberRef chNum = (CFNumberRef)CFDictionaryGetValue(cmd, CFSTR("channels"));
        SInt32 channels = 0;
        if(!valid_uid(uid) || find_device_by_uid(uid) != NULL || !valid_name(name) ||
           chNum == NULL || CFGetTypeID(chNum) != CFNumberGetTypeID() ||
           !CFNumberGetValue(chNum, kCFNumberSInt32Type, &channels) || channels < 1 || channels > kMax_Channels)
        {
            return kAudioHardwareIllegalOperationError;
        }
        VADevice* dev = NULL;
        UInt32 slot = 0;
        pthread_mutex_lock(&gIO_Mutex);
        for(UInt32 i = 0; i < kMax_Devices; ++i)
        {
            //	skip slots the HAL has not finished tearing down: either IO is still
            //	running, or free_device parked outstanding StopIO calls on the slot
            //	(teardown lags the remove command). Reusing such a slot would let a
            //	late StopIO decrement the new device's count.
            if(!gDevices[i].inUse && gDevices[i].ioRunning == 0 && gDevices[i].pendingStops == 0)
            {
                dev = &gDevices[i];
                slot = i;
                break;
            }
        }
        if(dev == NULL)
        {
            pthread_mutex_unlock(&gIO_Mutex);
            return kAudioHardwareIllegalOperationError;
        }
        //	fields the IO path reads under gIO_Mutex are published while both locks
        //	are held (no memset: it would clobber pendingStops on a draining slot)
        dev->id = device_object_id(slot);
        dev->channels = (UInt32)channels;
        dev->pendingChannels = 0;
        dev->ioRunning = 0;
        dev->ring = NULL;
        dev->ringChannels = 0;
        dev->ringCleared = true;
        dev->lastWriteEndSampleTime = 0.0;
        dev->inUse = true;
        pthread_mutex_unlock(&gIO_Mutex);
        dev->uid = CFRetain(uid);
        dev->name = CFRetain(name);
        dev->volumeIn = 1.0;
        dev->volumeOut = 1.0;
        dev->muteIn = false;
        dev->muteOut = false;
        persist_devices();
        notify_device_list_changed();
        DebugMsg("added device (channels=%d)", (int)channels);
    }
    else if(CFStringCompare(action, CFSTR("remove"), 0) == kCFCompareEqualTo)
    {
        CFStringRef uid = (CFStringRef)CFDictionaryGetValue(cmd, CFSTR("uid"));
        if(!valid_uid(uid))
        {
            return kAudioHardwareIllegalOperationError;
        }
        VADevice* dev = find_device_by_uid(uid);
        if(dev == NULL)
        {
            return kAudioHardwareIllegalOperationError;
        }
        free_device(dev);
        persist_devices();
        notify_device_list_changed();
        DebugMsg("removed device");
    }
    else if(CFStringCompare(action, CFSTR("update"), 0) == kCFCompareEqualTo)
    {
        CFStringRef uid = (CFStringRef)CFDictionaryGetValue(cmd, CFSTR("uid"));
        if(!valid_uid(uid))
        {
            return kAudioHardwareIllegalOperationError;
        }
        VADevice* dev = find_device_by_uid(uid);
        if(dev == NULL)
        {
            return kAudioHardwareIllegalOperationError;
        }
        CFStringRef name = (CFStringRef)CFDictionaryGetValue(cmd, CFSTR("name"));
        if(name != NULL && valid_name(name) && CFStringCompare(name, dev->name, 0) != kCFCompareEqualTo)
        {
            CFRelease(dev->name);
            dev->name = CFRetain(name);
            notify_device_property(dev->id, kAudioObjectPropertyName);
        }
        CFNumberRef chNum = (CFNumberRef)CFDictionaryGetValue(cmd, CFSTR("channels"));
        SInt32 channels = 0;
        if(chNum != NULL && CFGetTypeID(chNum) == CFNumberGetTypeID() &&
           CFNumberGetValue(chNum, kCFNumberSInt32Type, &channels) && channels >= 1 && channels <= kMax_Channels &&
           (UInt32)channels != dev->channels)
        {
            //	Do NOT commit dev->channels here. The ring is sized for the current
            //	channel count, and the HAL only stops IO once it gets around to
            //	PerformDeviceConfigurationChange — in between, DoIOOperation would
            //	index the old ring with the new stride (2→64 channels overruns the
            //	4 MB allocation by ~62/64 of it, inside coreaudiod). Stage it exactly
            //	the way the sample rate does and commit it in Perform; persistence
            //	moves there too so storage can never disagree with the live geometry
            //	if the HAL aborts the change.
            dev->pendingChannels = (UInt32)channels;
            AudioObjectID deviceID = dev->id;
            dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
                if(gPlugIn_Host != NULL)
                {
                    gPlugIn_Host->RequestDeviceConfigurationChange(gPlugIn_Host, deviceID, kVAChange_Channels, NULL);
                }
            });
            DebugMsg("updated channels to %d", (int)channels);
        }
    }
    else
    {
        theAnswer = kAudioHardwareIllegalOperationError;
    }

    return theAnswer;
}

static OSStatus	VA_SetPlugInPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;

    switch(inAddress->mSelector)
    {
        case kVAProperty_Config:
        {
            FailWithAction(inDataSize != sizeof(CFDictionaryRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetPlugInPropertyData: wrong size for kVAProperty_Config");
            FailWithAction(inData == NULL || CFGetTypeID(*(CFTypeRef*)inData) != CFDictionaryGetTypeID(), theAnswer = kAudioHardwareIllegalOperationError, Done, "VA_SetPlugInPropertyData: kVAProperty_Config requires a CFDictionary");
            theAnswer = apply_config_command(*(CFDictionaryRef*)inData);
            break;
        }

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark Box Property Operations
//==================================================================================================

static Boolean	VA_HasBoxProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    Boolean theAnswer = false;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyName:
        case kAudioObjectPropertyManufacturer:
        case kAudioObjectPropertyModelName:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioObjectPropertyIdentify:
        case kAudioObjectPropertySerialNumber:
        case kAudioObjectPropertyFirmwareVersion:
        case kAudioBoxPropertyBoxUID:
        case kAudioBoxPropertyTransportType:
        case kAudioBoxPropertyHasAudio:
        case kAudioBoxPropertyHasVideo:
        case kAudioBoxPropertyHasMIDI:
        case kAudioBoxPropertyIsProtected:
        case kAudioBoxPropertyAcquired:
        case kAudioBoxPropertyAcquisitionFailed:
        case kAudioBoxPropertyDeviceList:
            theAnswer = true;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_IsBoxPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyIdentify:
        case kAudioObjectPropertyName:
        case kAudioBoxPropertyAcquired:
            *outIsSettable = true;
            break;

        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyManufacturer:
        case kAudioObjectPropertyModelName:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioObjectPropertySerialNumber:
        case kAudioObjectPropertyFirmwareVersion:
        case kAudioBoxPropertyBoxUID:
        case kAudioBoxPropertyTransportType:
        case kAudioBoxPropertyHasAudio:
        case kAudioBoxPropertyHasVideo:
        case kAudioBoxPropertyHasMIDI:
        case kAudioBoxPropertyIsProtected:
        case kAudioBoxPropertyAcquisitionFailed:
        case kAudioBoxPropertyDeviceList:
            *outIsSettable = false;
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetBoxPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyName:
        case kAudioObjectPropertyManufacturer:
        case kAudioObjectPropertyModelName:
        case kAudioObjectPropertySerialNumber:
        case kAudioObjectPropertyFirmwareVersion:
        case kAudioBoxPropertyBoxUID:
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyOwnedObjects:
        case kAudioBoxPropertyDeviceList:
            *outDataSize = (gBox_Acquired ? device_count() : 0) * sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyIdentify:
        case kAudioBoxPropertyTransportType:
        case kAudioBoxPropertyHasAudio:
        case kAudioBoxPropertyHasVideo:
        case kAudioBoxPropertyHasMIDI:
        case kAudioBoxPropertyIsProtected:
        case kAudioBoxPropertyAcquired:
        case kAudioBoxPropertyAcquisitionFailed:
            *outDataSize = sizeof(UInt32);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetBoxPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    UInt32 theNumberItemsToFetch;

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyBaseClass");
            *((AudioClassID*)outData) = kAudioBoxClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyClass");
            *((AudioClassID*)outData) = kAudioBoxClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            FailWithAction(inDataSize < sizeof(AudioObjectID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyOwner");
            *((AudioObjectID*)outData) = kObjectID_PlugIn;
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyName:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyName");
            *((CFStringRef*)outData) = gBox_Name;
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyManufacturer:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyManufacturer");
            *((CFStringRef*)outData) = CFSTR(kVA_ManufacturerName);
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyModelName:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyModelName");
            *((CFStringRef*)outData) = CFSTR("Sonicanvas Virtual Audio");
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertySerialNumber:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertySerialNumber");
            *((CFStringRef*)outData) = CFSTR("SonicanvasVA-1");
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyFirmwareVersion:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyFirmwareVersion");
            *((CFStringRef*)outData) = CFSTR("1.0");
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyOwnedObjects:
        case kAudioBoxPropertyDeviceList:
        {
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioObjectID), gBox_Acquired ? device_count() : 0);
            UInt32 k = 0;
            for(UInt32 i = 0; i < kMax_Devices && k < theNumberItemsToFetch; ++i)
            {
                if(gDevices[i].inUse)
                {
                    ((AudioObjectID*)outData)[k++] = gDevices[i].id;
                }
            }
            *outDataSize = k * sizeof(AudioObjectID);
            break;
        }

        case kAudioObjectPropertyIdentify:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioObjectPropertyIdentify");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioBoxPropertyBoxUID:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyBoxUID");
            *((CFStringRef*)outData) = CFSTR(kBox_UID);
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioBoxPropertyTransportType:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyTransportType");
            *((UInt32*)outData) = kAudioDeviceTransportTypeVirtual;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioBoxPropertyHasAudio:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyHasAudio");
            *((UInt32*)outData) = 1;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioBoxPropertyHasVideo:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyHasVideo");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioBoxPropertyHasMIDI:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyHasMIDI");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioBoxPropertyIsProtected:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyIsProtected");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioBoxPropertyAcquired:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyAcquired");
            *((UInt32*)outData) = gBox_Acquired ? 1 : 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioBoxPropertyAcquisitionFailed:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetBoxPropertyData: not enough space for kAudioBoxPropertyAcquisitionFailed");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

static OSStatus	VA_SetBoxPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData, inDataSize, inData)
    OSStatus theAnswer = 0;

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyIdentify:
            syslog(LOG_NOTICE, "SonicanvasVA: the identify property has been set on the box");
            break;

        case kAudioBoxPropertyAcquired:
            FailWithAction(inDataSize != sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetBoxPropertyData: wrong size for kAudioBoxPropertyAcquired");
            if(gBox_Acquired != (*((UInt32*)inData) != 0))
            {
                gBox_Acquired = *((UInt32*)inData) != 0;
                gPlugIn_Host->WriteToStorage(gPlugIn_Host, CFSTR("box acquired"), gBox_Acquired ? kCFBooleanTrue : kCFBooleanFalse);
                dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
                    AudioObjectPropertyAddress addresses[2];
                    addresses[0].mSelector = kAudioBoxPropertyAcquired;
                    addresses[0].mScope = kAudioObjectPropertyScopeGlobal;
                    addresses[0].mElement = kAudioObjectPropertyElementMain;
                    addresses[1].mSelector = kAudioBoxPropertyDeviceList;
                    addresses[1].mScope = kAudioObjectPropertyScopeGlobal;
                    addresses[1].mElement = kAudioObjectPropertyElementMain;
                    gPlugIn_Host->PropertiesChanged(gPlugIn_Host, kObjectID_Box, 2, addresses);
                    AudioObjectPropertyAddress theAddress = { kAudioPlugInPropertyDeviceList, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
                    gPlugIn_Host->PropertiesChanged(gPlugIn_Host, kObjectID_PlugIn, 1, &theAddress);
                });
            }
            break;

        case kAudioObjectPropertyName:
            FailWithAction(inDataSize != sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetBoxPropertyData: wrong size for kAudioObjectPropertyName");
            if(gBox_Name != NULL)
            {
                CFRelease(gBox_Name);
            }
            gBox_Name = *(CFStringRef*)inData;
            CFRetain(gBox_Name);
            notify_device_property(kObjectID_Box, kAudioObjectPropertyName);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark Device Property Operations
//==================================================================================================

static Boolean	VA_HasDeviceProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    Boolean theAnswer = false;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyName:
        case kAudioObjectPropertyManufacturer:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioObjectPropertyControlList:
        case kAudioDevicePropertyDeviceUID:
        case kAudioDevicePropertyModelUID:
        case kAudioDevicePropertyTransportType:
        case kAudioDevicePropertyRelatedDevices:
        case kAudioDevicePropertyClockDomain:
        case kAudioDevicePropertyDeviceIsAlive:
        case kAudioDevicePropertyDeviceIsRunning:
        case kAudioDevicePropertyDeviceCanBeDefaultDevice:
        case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
        case kAudioDevicePropertyLatency:
        case kAudioDevicePropertyStreams:
        case kAudioDevicePropertySafetyOffset:
        case kAudioDevicePropertyNominalSampleRate:
        case kAudioDevicePropertyAvailableNominalSampleRates:
        case kAudioDevicePropertyIsHidden:
        case kAudioDevicePropertyPreferredChannelsForStereo:
        case kAudioDevicePropertyPreferredChannelLayout:
        case kAudioDevicePropertyZeroTimeStampPeriod:
            theAnswer = true;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_IsDevicePropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioDevicePropertyNominalSampleRate:
            *outIsSettable = true;
            break;

        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyName:
        case kAudioObjectPropertyManufacturer:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioObjectPropertyControlList:
        case kAudioDevicePropertyDeviceUID:
        case kAudioDevicePropertyModelUID:
        case kAudioDevicePropertyTransportType:
        case kAudioDevicePropertyRelatedDevices:
        case kAudioDevicePropertyClockDomain:
        case kAudioDevicePropertyDeviceIsAlive:
        case kAudioDevicePropertyDeviceIsRunning:
        case kAudioDevicePropertyDeviceCanBeDefaultDevice:
        case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
        case kAudioDevicePropertyLatency:
        case kAudioDevicePropertyStreams:
        case kAudioDevicePropertySafetyOffset:
        case kAudioDevicePropertyAvailableNominalSampleRates:
        case kAudioDevicePropertyIsHidden:
        case kAudioDevicePropertyPreferredChannelsForStereo:
        case kAudioDevicePropertyPreferredChannelLayout:
        case kAudioDevicePropertyZeroTimeStampPeriod:
            *outIsSettable = false;
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetDevicePropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    VADevice* dev = find_device_by_id(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_GetDevicePropertyDataSize: not a device object");

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyName:
        case kAudioObjectPropertyManufacturer:
        case kAudioDevicePropertyDeviceUID:
        case kAudioDevicePropertyModelUID:
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyOwnedObjects:
            *outDataSize = 6 * sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyControlList:
            *outDataSize = 4 * sizeof(AudioObjectID);
            break;

        case kAudioDevicePropertyStreams:
            *outDataSize = (inAddress->mScope == kAudioObjectPropertyScopeGlobal ? 2 : 1) * sizeof(AudioObjectID);
            break;

        case kAudioDevicePropertyTransportType:
        case kAudioDevicePropertyClockDomain:
        case kAudioDevicePropertyDeviceIsAlive:
        case kAudioDevicePropertyDeviceIsRunning:
        case kAudioDevicePropertyDeviceCanBeDefaultDevice:
        case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
        case kAudioDevicePropertyLatency:
        case kAudioDevicePropertySafetyOffset:
        case kAudioDevicePropertyIsHidden:
        case kAudioDevicePropertyZeroTimeStampPeriod:
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyRelatedDevices:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioDevicePropertyNominalSampleRate:
            *outDataSize = sizeof(Float64);
            break;

        case kAudioDevicePropertyAvailableNominalSampleRates:
            *outDataSize = kSampleRateListSize * sizeof(AudioValueRange);
            break;

        case kAudioDevicePropertyPreferredChannelsForStereo:
            *outDataSize = 2 * sizeof(UInt32);
            break;

        case kAudioDevicePropertyPreferredChannelLayout:
            *outDataSize = offsetof(AudioChannelLayout, mChannelDescriptions) + (dev->channels * sizeof(AudioChannelDescription));
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

static OSStatus	VA_GetDevicePropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData)
{
    #pragma unused(inDriver, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    UInt32 theNumberItemsToFetch;
    UInt32 theItemIndex;

    VADevice* dev = find_device_by_id(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_GetDevicePropertyData: not a device object");

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioObjectPropertyBaseClass");
            *((AudioClassID*)outData) = kAudioObjectClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioObjectPropertyClass");
            *((AudioClassID*)outData) = kAudioDeviceClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            FailWithAction(inDataSize < sizeof(AudioObjectID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioObjectPropertyOwner");
            *((AudioObjectID*)outData) = kObjectID_PlugIn;
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyName:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioObjectPropertyName");
            *((CFStringRef*)outData) = dev->name;
            CFRetain(dev->name);
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyManufacturer:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioObjectPropertyManufacturer");
            *((CFStringRef*)outData) = CFSTR(kVA_ManufacturerName);
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioObjectPropertyOwnedObjects:
        {
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioObjectID), 6);
            UInt32 k = 0;
            AudioObjectID objects[6];
            objects[k++] = device_sub_object_id(dev, kDeviceSubID_Stream_Input);
            objects[k++] = device_sub_object_id(dev, kDeviceSubID_Volume_In);
            objects[k++] = device_sub_object_id(dev, kDeviceSubID_Mute_In);
            objects[k++] = device_sub_object_id(dev, kDeviceSubID_Stream_Output);
            objects[k++] = device_sub_object_id(dev, kDeviceSubID_Volume_Out);
            objects[k++] = device_sub_object_id(dev, kDeviceSubID_Mute_Out);
            UInt32 written = 0;
            for(UInt32 i = 0; i < k && written < theNumberItemsToFetch; ++i)
            {
                if(inAddress->mScope == kAudioObjectPropertyScopeGlobal)
                {
                    ((AudioObjectID*)outData)[written++] = objects[i];
                }
                else if(inAddress->mScope == kAudioObjectPropertyScopeInput && (i == 0 || i == 1 || i == 2))
                {
                    ((AudioObjectID*)outData)[written++] = objects[i];
                }
                else if(inAddress->mScope == kAudioObjectPropertyScopeOutput && (i == 3 || i == 4 || i == 5))
                {
                    ((AudioObjectID*)outData)[written++] = objects[i];
                }
            }
            *outDataSize = written * sizeof(AudioObjectID);
            break;
        }

        case kAudioObjectPropertyControlList:
        {
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioObjectID), 4);
            AudioObjectID objects[4];
            objects[0] = device_sub_object_id(dev, kDeviceSubID_Volume_In);
            objects[1] = device_sub_object_id(dev, kDeviceSubID_Mute_In);
            objects[2] = device_sub_object_id(dev, kDeviceSubID_Volume_Out);
            objects[3] = device_sub_object_id(dev, kDeviceSubID_Mute_Out);
            for(UInt32 i = 0; i < theNumberItemsToFetch; ++i)
            {
                ((AudioObjectID*)outData)[i] = objects[i];
            }
            *outDataSize = theNumberItemsToFetch * sizeof(AudioObjectID);
            break;
        }

        case kAudioDevicePropertyDeviceUID:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyDeviceUID");
            *((CFStringRef*)outData) = dev->uid;
            CFRetain(dev->uid);
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioDevicePropertyModelUID:
            FailWithAction(inDataSize < sizeof(CFStringRef), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyModelUID");
            *((CFStringRef*)outData) = CFSTR(kDevice_ModelUID);
            *outDataSize = sizeof(CFStringRef);
            break;

        case kAudioDevicePropertyTransportType:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyTransportType");
            *((UInt32*)outData) = kAudioDeviceTransportTypeVirtual;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyRelatedDevices:
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioObjectID), 1);
            if(theNumberItemsToFetch > 0)
            {
                ((AudioObjectID*)outData)[0] = dev->id;
            }
            *outDataSize = theNumberItemsToFetch * sizeof(AudioObjectID);
            break;

        case kAudioDevicePropertyClockDomain:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyClockDomain");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyDeviceIsAlive:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyDeviceIsAlive");
            *((UInt32*)outData) = 1;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyDeviceIsRunning:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyDeviceIsRunning");
            pthread_mutex_lock(&gIO_Mutex);
            *((UInt32*)outData) = (dev->ioRunning > 0) ? 1 : 0;
            pthread_mutex_unlock(&gIO_Mutex);
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyDeviceCanBeDefaultDevice:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyDeviceCanBeDefaultDevice");
            *((UInt32*)outData) = 1;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyDeviceCanBeDefaultSystemDevice");
            *((UInt32*)outData) = 1;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyLatency:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyLatency");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyStreams:
        {
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioObjectID), 2);
            UInt32 written = 0;
            if(inAddress->mScope == kAudioObjectPropertyScopeGlobal || inAddress->mScope == kAudioObjectPropertyScopeInput)
            {
                if(written < theNumberItemsToFetch)
                {
                    ((AudioObjectID*)outData)[written++] = device_sub_object_id(dev, kDeviceSubID_Stream_Input);
                }
            }
            if(inAddress->mScope == kAudioObjectPropertyScopeGlobal || inAddress->mScope == kAudioObjectPropertyScopeOutput)
            {
                if(written < theNumberItemsToFetch)
                {
                    ((AudioObjectID*)outData)[written++] = device_sub_object_id(dev, kDeviceSubID_Stream_Output);
                }
            }
            *outDataSize = written * sizeof(AudioObjectID);
            break;
        }

        case kAudioDevicePropertySafetyOffset:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertySafetyOffset");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyNominalSampleRate:
            FailWithAction(inDataSize < sizeof(Float64), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyNominalSampleRate");
            *((Float64*)outData) = gSampleRate;
            *outDataSize = sizeof(Float64);
            break;

        case kAudioDevicePropertyAvailableNominalSampleRates:
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioValueRange), kSampleRateListSize);
            for(theItemIndex = 0; theItemIndex < theNumberItemsToFetch; ++theItemIndex)
            {
                ((AudioValueRange*)outData)[theItemIndex].mMinimum = (Float64)kSampleRateList[theItemIndex];
                ((AudioValueRange*)outData)[theItemIndex].mMaximum = (Float64)kSampleRateList[theItemIndex];
            }
            *outDataSize = theNumberItemsToFetch * sizeof(AudioValueRange);
            break;

        case kAudioDevicePropertyIsHidden:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyIsHidden");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioDevicePropertyPreferredChannelsForStereo:
            FailWithAction(inDataSize < 2 * sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyPreferredChannelsForStereo");
            ((UInt32*)outData)[0] = 1;
            ((UInt32*)outData)[1] = 2;
            *outDataSize = 2 * sizeof(UInt32);
            break;

        case kAudioDevicePropertyPreferredChannelLayout:
        {
            UInt32 theACLSize = offsetof(AudioChannelLayout, mChannelDescriptions) + (dev->channels * sizeof(AudioChannelDescription));
            FailWithAction(inDataSize < theACLSize, theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyPreferredChannelLayout");
            ((AudioChannelLayout*)outData)->mChannelLayoutTag = kAudioChannelLayoutTag_UseChannelDescriptions;
            ((AudioChannelLayout*)outData)->mChannelBitmap = 0;
            ((AudioChannelLayout*)outData)->mNumberChannelDescriptions = dev->channels;
            for(theItemIndex = 0; theItemIndex < dev->channels; ++theItemIndex)
            {
                if(dev->channels == 2)
                {
                    ((AudioChannelLayout*)outData)->mChannelDescriptions[theItemIndex].mChannelLabel = (theItemIndex == 0) ? kAudioChannelLabel_Left : kAudioChannelLabel_Right;
                }
                else
                {
                    ((AudioChannelLayout*)outData)->mChannelDescriptions[theItemIndex].mChannelLabel = kAudioChannelLabel_Discrete_0 + theItemIndex;
                }
                ((AudioChannelLayout*)outData)->mChannelDescriptions[theItemIndex].mChannelFlags = 0;
                ((AudioChannelLayout*)outData)->mChannelDescriptions[theItemIndex].mCoordinates[0] = 0;
                ((AudioChannelLayout*)outData)->mChannelDescriptions[theItemIndex].mCoordinates[1] = 0;
                ((AudioChannelLayout*)outData)->mChannelDescriptions[theItemIndex].mCoordinates[2] = 0;
            }
            *outDataSize = theACLSize;
            break;
        }

        case kAudioDevicePropertyZeroTimeStampPeriod:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetDevicePropertyData: not enough space for kAudioDevicePropertyZeroTimeStampPeriod");
            *((UInt32*)outData) = kTimeStamp_Period;
            *outDataSize = sizeof(UInt32);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

static OSStatus	VA_SetDevicePropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData, inDataSize, inData)
    OSStatus theAnswer = 0;

    VADevice* dev = find_device_by_id(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_SetDevicePropertyData: not a device object");

    switch(inAddress->mSelector)
    {
        case kAudioDevicePropertyNominalSampleRate:
        {
            FailWithAction(inDataSize != sizeof(Float64), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetDevicePropertyData: wrong size for kAudioDevicePropertyNominalSampleRate");
            Float64 theAskedRate = *((const Float64*)inData);
            Boolean found = false;
            for(UInt32 i = 0; i < kSampleRateListSize; ++i)
            {
                if(((Float64)kSampleRateList[i]) == theAskedRate)
                {
                    found = true;
                    break;
                }
            }
            FailWithAction(!found, theAnswer = kAudioHardwareIllegalOperationError, Done, "VA_SetDevicePropertyData: unsupported sample rate");
            //	the rate is shared: every device has to be stopped and restarted around it
            request_sample_rate_change(theAskedRate);
            break;
        }

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark Stream Property Operations
//==================================================================================================

static Boolean	VA_HasStreamProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    Boolean theAnswer = false;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioStreamPropertyIsActive:
        case kAudioStreamPropertyDirection:
        case kAudioStreamPropertyTerminalType:
        case kAudioStreamPropertyStartingChannel:
        case kAudioStreamPropertyLatency:
        case kAudioStreamPropertyVirtualFormat:
        case kAudioStreamPropertyPhysicalFormat:
        case kAudioStreamPropertyAvailableVirtualFormats:
        case kAudioStreamPropertyAvailablePhysicalFormats:
            theAnswer = true;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_IsStreamPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioStreamPropertyVirtualFormat:
        case kAudioStreamPropertyPhysicalFormat:
            *outIsSettable = true;
            break;

        case kAudioStreamPropertyAvailableVirtualFormats:
        case kAudioStreamPropertyAvailablePhysicalFormats:
            *outIsSettable = false;
            break;

        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioStreamPropertyIsActive:
        case kAudioStreamPropertyDirection:
        case kAudioStreamPropertyTerminalType:
        case kAudioStreamPropertyStartingChannel:
        case kAudioStreamPropertyLatency:
            *outIsSettable = false;
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetStreamPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyOwnedObjects:
            *outDataSize = 0;
            break;

        case kAudioStreamPropertyIsActive:
        case kAudioStreamPropertyDirection:
        case kAudioStreamPropertyTerminalType:
        case kAudioStreamPropertyStartingChannel:
        case kAudioStreamPropertyLatency:
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioStreamPropertyVirtualFormat:
        case kAudioStreamPropertyPhysicalFormat:
            *outDataSize = sizeof(AudioStreamBasicDescription);
            break;

        case kAudioStreamPropertyAvailableVirtualFormats:
        case kAudioStreamPropertyAvailablePhysicalFormats:
            *outDataSize = kSampleRateListSize * sizeof(AudioStreamRangedDescription);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetStreamPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData)
{
    #pragma unused(inDriver, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    UInt32 theNumberItemsToFetch;
    UInt32 theItemIndex;

    VADevice* dev = find_device_by_sub_object(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_GetStreamPropertyData: not a stream object");
    AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;
    Boolean isInput = (sub == kDeviceSubID_Stream_Input);

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioObjectPropertyBaseClass");
            *((AudioClassID*)outData) = kAudioStreamClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioObjectPropertyClass");
            *((AudioClassID*)outData) = kAudioStreamClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            FailWithAction(inDataSize < sizeof(AudioObjectID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioObjectPropertyOwner");
            *((AudioObjectID*)outData) = dev->id;
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyOwnedObjects:
            *outDataSize = 0;
            break;

        case kAudioStreamPropertyIsActive:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioStreamPropertyIsActive");
            *((UInt32*)outData) = 1;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioStreamPropertyDirection:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioStreamPropertyDirection");
            *((UInt32*)outData) = isInput ? 1 : 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioStreamPropertyTerminalType:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioStreamPropertyTerminalType");
            *((UInt32*)outData) = isInput ? kAudioStreamTerminalTypeMicrophone : kAudioStreamTerminalTypeSpeaker;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioStreamPropertyStartingChannel:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioStreamPropertyStartingChannel");
            *((UInt32*)outData) = 1;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioStreamPropertyLatency:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for kAudioStreamPropertyLatency");
            *((UInt32*)outData) = 0;
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioStreamPropertyAvailableVirtualFormats:
        case kAudioStreamPropertyAvailablePhysicalFormats:
        {
            //	每个支持的采样率一条（离散：min = max）
            FailWithAction(inDataSize < sizeof(AudioStreamRangedDescription), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for available formats");
            theNumberItemsToFetch = minimum(inDataSize / sizeof(AudioStreamRangedDescription), kSampleRateListSize);
            for(theItemIndex = 0; theItemIndex < theNumberItemsToFetch; ++theItemIndex)
            {
                AudioStreamRangedDescription* desc = &((AudioStreamRangedDescription*)outData)[theItemIndex];
                desc->mFormat.mSampleRate = (Float64)kSampleRateList[theItemIndex];
                desc->mFormat.mFormatID = kAudioFormatLinearPCM;
                desc->mFormat.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagsNativeEndian | kAudioFormatFlagIsPacked;
                desc->mFormat.mBytesPerPacket = kVA_BytesPerChannel * dev->channels;
                desc->mFormat.mFramesPerPacket = 1;
                desc->mFormat.mBytesPerFrame = kVA_BytesPerChannel * dev->channels;
                desc->mFormat.mChannelsPerFrame = dev->channels;
                desc->mFormat.mBitsPerChannel = kVA_BitsPerChannel;
                desc->mFormat.mReserved = 0;
                desc->mSampleRateRange.mMinimum = (Float64)kSampleRateList[theItemIndex];
                desc->mSampleRateRange.mMaximum = (Float64)kSampleRateList[theItemIndex];
            }
            *outDataSize = theNumberItemsToFetch * sizeof(AudioStreamRangedDescription);
            break;
        }

        case kAudioStreamPropertyVirtualFormat:
        case kAudioStreamPropertyPhysicalFormat:
            FailWithAction(inDataSize < sizeof(AudioStreamBasicDescription), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetStreamPropertyData: not enough space for the format");
            ((AudioStreamBasicDescription*)outData)->mSampleRate = gSampleRate;
            ((AudioStreamBasicDescription*)outData)->mFormatID = kAudioFormatLinearPCM;
            ((AudioStreamBasicDescription*)outData)->mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagsNativeEndian | kAudioFormatFlagIsPacked;
            ((AudioStreamBasicDescription*)outData)->mBytesPerPacket = kVA_BytesPerChannel * dev->channels;
            ((AudioStreamBasicDescription*)outData)->mFramesPerPacket = 1;
            ((AudioStreamBasicDescription*)outData)->mBytesPerFrame = kVA_BytesPerChannel * dev->channels;
            ((AudioStreamBasicDescription*)outData)->mChannelsPerFrame = dev->channels;
            ((AudioStreamBasicDescription*)outData)->mBitsPerChannel = kVA_BitsPerChannel;
            ((AudioStreamBasicDescription*)outData)->mReserved = 0;
            *outDataSize = sizeof(AudioStreamBasicDescription);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

static OSStatus	VA_SetStreamPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData, inDataSize, inData)
    OSStatus theAnswer = 0;

    VADevice* dev = find_device_by_sub_object(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_SetStreamPropertyData: not a stream object");

    switch(inAddress->mSelector)
    {
        case kAudioStreamPropertyVirtualFormat:
        case kAudioStreamPropertyPhysicalFormat:
        {
            //	Only sample-rate changes are accepted and only if the rest of the
            //	format matches what we vend; channel-count changes go through the
            //	plug-in's config command, not through stream format selection.
            FailWithAction(inDataSize != sizeof(AudioStreamBasicDescription), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetStreamPropertyData: wrong size for the format");
            const AudioStreamBasicDescription* asbd = (const AudioStreamBasicDescription*)inData;
            FailWithAction(asbd->mFormatID != kAudioFormatLinearPCM, theAnswer = kAudioHardwareIllegalOperationError, Done, "VA_SetStreamPropertyData: unsupported format ID");
            FailWithAction(asbd->mChannelsPerFrame != dev->channels, theAnswer = kAudioHardwareIllegalOperationError, Done, "VA_SetStreamPropertyData: unsupported channel count");
            Float64 theAskedRate = asbd->mSampleRate;
            Boolean found = false;
            for(UInt32 i = 0; i < kSampleRateListSize; ++i)
            {
                if(((Float64)kSampleRateList[i]) == theAskedRate)
                {
                    found = true;
                    break;
                }
            }
            FailWithAction(!found, theAnswer = kAudioHardwareIllegalOperationError, Done, "VA_SetStreamPropertyData: unsupported sample rate");
            //	the rate is shared: every device has to be stopped and restarted around it
            request_sample_rate_change(theAskedRate);
            break;
        }

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark Control Property Operations
//==================================================================================================

static Boolean	VA_HasControlProperty(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    Boolean theAnswer = false;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioControlPropertyScope:
        case kAudioControlPropertyElement:
        case kAudioLevelControlPropertyScalarValue:
        case kAudioLevelControlPropertyDecibelValue:
        case kAudioLevelControlPropertyDecibelRange:
        case kAudioLevelControlPropertyConvertScalarToDecibels:
        case kAudioLevelControlPropertyConvertDecibelsToScalar:
        case kAudioBooleanControlPropertyValue:
            theAnswer = true;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_IsControlPropertySettable(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, Boolean* outIsSettable)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID)
    OSStatus theAnswer = 0;

    VADevice* dev = find_device_by_sub_object(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_IsControlPropertySettable: not a control object");
    AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;
    Boolean isVolume = (sub == kDeviceSubID_Volume_In || sub == kDeviceSubID_Volume_Out);

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
        case kAudioObjectPropertyOwner:
        case kAudioObjectPropertyOwnedObjects:
        case kAudioControlPropertyScope:
        case kAudioControlPropertyElement:
        case kAudioLevelControlPropertyDecibelRange:
        case kAudioLevelControlPropertyConvertScalarToDecibels:
        case kAudioLevelControlPropertyConvertDecibelsToScalar:
            *outIsSettable = false;
            break;

        case kAudioLevelControlPropertyScalarValue:
        case kAudioLevelControlPropertyDecibelValue:
            FailWithAction(!isVolume, theAnswer = kAudioHardwareUnknownPropertyError, Done, "VA_IsControlPropertySettable: volume selectors on a mute control");
            *outIsSettable = true;
            break;

        case kAudioBooleanControlPropertyValue:
            FailWithAction(isVolume, theAnswer = kAudioHardwareUnknownPropertyError, Done, "VA_IsControlPropertySettable: mute selector on a volume control");
            *outIsSettable = true;
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

static OSStatus	VA_GetControlPropertyDataSize(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize)
{
    #pragma unused(inDriver, inObjectID, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;
    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
        case kAudioObjectPropertyClass:
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyOwnedObjects:
            *outDataSize = 0;
            break;

        case kAudioControlPropertyScope:
        case kAudioControlPropertyElement:
        case kAudioLevelControlPropertyScalarValue:
        case kAudioLevelControlPropertyDecibelValue:
        case kAudioBooleanControlPropertyValue:
            *outDataSize = sizeof(UInt32);
            break;

        case kAudioLevelControlPropertyDecibelRange:
            *outDataSize = sizeof(AudioValueRange);
            break;

        case kAudioLevelControlPropertyConvertScalarToDecibels:
        case kAudioLevelControlPropertyConvertDecibelsToScalar:
            *outDataSize = sizeof(Float32);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };
    return theAnswer;
}

static OSStatus	VA_GetControlPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, UInt32* outDataSize, void* outData)
{
    #pragma unused(inDriver, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;

    VADevice* dev = find_device_by_sub_object(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_GetControlPropertyData: not a control object");
    AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;

    switch(inAddress->mSelector)
    {
        case kAudioObjectPropertyBaseClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioObjectPropertyBaseClass");
            //	类层级：Control ← Level ← Volume / Control ← Boolean ← Mute。
            //	设备级 VolumeScalar 只从 Volume 类（'vlme'）控件聚合 —— 泛 Level（'levl'）不会接线
            *((AudioClassID*)outData) = (sub == kDeviceSubID_Volume_In || sub == kDeviceSubID_Volume_Out)
                ? kAudioLevelControlClassID
                : kAudioBooleanControlClassID;
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyClass:
            FailWithAction(inDataSize < sizeof(AudioClassID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioObjectPropertyClass");
            if(sub == kDeviceSubID_Volume_In || sub == kDeviceSubID_Volume_Out)
            {
                *((AudioClassID*)outData) = kAudioVolumeControlClassID;
            }
            else
            {
                *((AudioClassID*)outData) = kAudioMuteControlClassID;
            }
            *outDataSize = sizeof(AudioClassID);
            break;

        case kAudioObjectPropertyOwner:
            FailWithAction(inDataSize < sizeof(AudioObjectID), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioObjectPropertyOwner");
            *((AudioObjectID*)outData) = dev->id;
            *outDataSize = sizeof(AudioObjectID);
            break;

        case kAudioObjectPropertyOwnedObjects:
            *outDataSize = 0;
            break;

        case kAudioControlPropertyScope:
            FailWithAction(inDataSize < sizeof(AudioObjectPropertyScope), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioControlPropertyScope");
            *((AudioObjectPropertyScope*)outData) = (sub == kDeviceSubID_Volume_In || sub == kDeviceSubID_Mute_In) ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput;
            *outDataSize = sizeof(AudioObjectPropertyScope);
            break;

        case kAudioControlPropertyElement:
            FailWithAction(inDataSize < sizeof(AudioObjectPropertyElement), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioControlPropertyElement");
            *((AudioObjectPropertyElement*)outData) = kAudioObjectPropertyElementMain;
            *outDataSize = sizeof(AudioObjectPropertyElement);
            break;

        case kAudioLevelControlPropertyScalarValue:
            FailWithAction(inDataSize < sizeof(Float32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioLevelControlPropertyScalarValue");
            *((Float32*)outData) = position_from_gain((sub == kDeviceSubID_Volume_In) ? dev->volumeIn : dev->volumeOut);
            *outDataSize = sizeof(Float32);
            break;

        case kAudioLevelControlPropertyDecibelValue:
            FailWithAction(inDataSize < sizeof(Float32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioLevelControlPropertyDecibelValue");
            *((Float32*)outData) = decibels_from_gain((sub == kDeviceSubID_Volume_In) ? dev->volumeIn : dev->volumeOut);
            *outDataSize = sizeof(Float32);
            break;

        case kAudioLevelControlPropertyDecibelRange:
            FailWithAction(inDataSize < sizeof(AudioValueRange), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioLevelControlPropertyDecibelRange");
            ((AudioValueRange*)outData)->mMinimum = kVolumeFloorDB;
            ((AudioValueRange*)outData)->mMaximum = kVolumeCeilingDB;
            *outDataSize = sizeof(AudioValueRange);
            break;

        case kAudioLevelControlPropertyConvertScalarToDecibels:
            //	in/out: the caller passes the value to convert in outData
            FailWithAction(inDataSize < sizeof(Float32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioLevelControlPropertyConvertScalarToDecibels");
            *((Float32*)outData) = decibels_from_gain(gain_from_position(*((Float32*)outData)));
            *outDataSize = sizeof(Float32);
            break;

        case kAudioLevelControlPropertyConvertDecibelsToScalar:
            FailWithAction(inDataSize < sizeof(Float32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioLevelControlPropertyConvertDecibelsToScalar");
            *((Float32*)outData) = position_from_gain(gain_from_decibels(*((Float32*)outData)));
            *outDataSize = sizeof(Float32);
            break;

        case kAudioBooleanControlPropertyValue:
            FailWithAction(inDataSize < sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_GetControlPropertyData: not enough space for kAudioBooleanControlPropertyValue");
            *((UInt32*)outData) = ((sub == kDeviceSubID_Mute_In) ? dev->muteIn : dev->muteOut) ? 1 : 0;
            *outDataSize = sizeof(UInt32);
            break;

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

static OSStatus	VA_SetControlPropertyData(AudioServerPlugInDriverRef inDriver, AudioObjectID inObjectID, pid_t inClientProcessID, const AudioObjectPropertyAddress* inAddress, UInt32 inQualifierDataSize, const void* inQualifierData, UInt32 inDataSize, const void* inData)
{
    #pragma unused(inDriver, inClientProcessID, inQualifierDataSize, inQualifierData)
    OSStatus theAnswer = 0;

    VADevice* dev = find_device_by_sub_object(inObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done, "VA_SetControlPropertyData: not a control object");
    AudioObjectID sub = inObjectID - dev->id + kDeviceSubID_Device;

    switch(inAddress->mSelector)
    {
        case kAudioLevelControlPropertyScalarValue:
        {
            FailWithAction(inDataSize != sizeof(Float32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetControlPropertyData: wrong size for kAudioLevelControlPropertyScalarValue");
            FailWithAction(sub != kDeviceSubID_Volume_In && sub != kDeviceSubID_Volume_Out, theAnswer = kAudioHardwareUnknownPropertyError, Done, "VA_SetControlPropertyData: volume selector on a mute control");
            Float32 theNewVolume = gain_from_position(*((const Float32*)inData));
            if(sub == kDeviceSubID_Volume_In)
            {
                if(dev->volumeIn != theNewVolume)
                {
                    dev->volumeIn = theNewVolume;
                    notify_device_property(inObjectID, kAudioLevelControlPropertyScalarValue);
                }
            }
            else
            {
                if(dev->volumeOut != theNewVolume)
                {
                    dev->volumeOut = theNewVolume;
                    notify_device_property(inObjectID, kAudioLevelControlPropertyScalarValue);
                }
            }
            break;
        }

        case kAudioLevelControlPropertyDecibelValue:
        {
            FailWithAction(inDataSize != sizeof(Float32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetControlPropertyData: wrong size for kAudioLevelControlPropertyDecibelValue");
            FailWithAction(sub != kDeviceSubID_Volume_In && sub != kDeviceSubID_Volume_Out, theAnswer = kAudioHardwareUnknownPropertyError, Done, "VA_SetControlPropertyData: volume selector on a mute control");
            Float32 theNewVolume = gain_from_decibels(*((const Float32*)inData));
            if(sub == kDeviceSubID_Volume_In)
            {
                if(dev->volumeIn != theNewVolume)
                {
                    dev->volumeIn = theNewVolume;
                    notify_device_property(inObjectID, kAudioLevelControlPropertyScalarValue);
                }
            }
            else
            {
                if(dev->volumeOut != theNewVolume)
                {
                    dev->volumeOut = theNewVolume;
                    notify_device_property(inObjectID, kAudioLevelControlPropertyScalarValue);
                }
            }
            break;
        }

        case kAudioBooleanControlPropertyValue:
        {
            FailWithAction(inDataSize != sizeof(UInt32), theAnswer = kAudioHardwareBadPropertySizeError, Done, "VA_SetControlPropertyData: wrong size for kAudioBooleanControlPropertyValue");
            FailWithAction(sub != kDeviceSubID_Mute_In && sub != kDeviceSubID_Mute_Out, theAnswer = kAudioHardwareUnknownPropertyError, Done, "VA_SetControlPropertyData: mute selector on a volume control");
            Boolean theNewMute = (*((const UInt32*)inData) != 0);
            if(sub == kDeviceSubID_Mute_In)
            {
                if(dev->muteIn != theNewMute)
                {
                    dev->muteIn = theNewMute;
                    notify_device_property(inObjectID, kAudioBooleanControlPropertyValue);
                }
            }
            else
            {
                if(dev->muteOut != theNewMute)
                {
                    dev->muteOut = theNewMute;
                    notify_device_property(inObjectID, kAudioBooleanControlPropertyValue);
                }
            }
            break;
        }

        default:
            theAnswer = kAudioHardwareUnknownPropertyError;
            break;
    };

Done:
    return theAnswer;
}

//==================================================================================================
#pragma mark IO Operations
//==================================================================================================

static OSStatus	SonicanvasVA_StartIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID)
{
    #pragma unused(inClientID)
    OSStatus theAnswer = 0;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_StartIO: bad driver reference");

    pthread_mutex_lock(&gState_Mutex);
    VADevice* dev = find_device_by_id(inDeviceObjectID);
    FailWithAction(dev == NULL, theAnswer = kAudioHardwareBadObjectError, Done_state, "SonicanvasVA_StartIO: bad device ID");

    pthread_mutex_lock(&gIO_Mutex);
    FailWithAction(dev->ioRunning == UINT64_MAX, theAnswer = kAudioHardwareIllegalOperationError, Done_io, "SonicanvasVA_StartIO: overflow error");
    if(dev->ioRunning == 0)
    {
        if(dev->ring != NULL && dev->ringChannels != dev->channels)
        {
            //	geometry changed while the slot was idle
            free(dev->ring);
            dev->ring = NULL;
        }
        if(dev->ring == NULL)
        {
            dev->ring = calloc(kRing_Buffer_Frames * dev->channels, sizeof(Float32));
            FailWithAction(dev->ring == NULL, theAnswer = kAudioHardwareUnspecifiedError, Done_io, "SonicanvasVA_StartIO: could not allocate the ring buffer");
            dev->ringChannels = dev->channels;
        }
        dev->ringCleared = true;
        dev->lastWriteEndSampleTime = 0.0;
        //	First device to go live re-anchors the shared clock. Anchoring only once
        //	per driver load meant that after an idle night the stored zero timestamp
        //	was hours behind wall time, and GetZeroTimeStamp advances at most one
        //	16384-frame period (~341 ms @48k) per call — the HAL then sees the device
        //	clock racing for minutes, with overload logs and glitching throughout.
        if(gIO_ActiveDevices == 0)
        {
            reanchor_clock();
        }
        ++gIO_ActiveDevices;
    }
    dev->ioRunning += 1;

Done_io:
    pthread_mutex_unlock(&gIO_Mutex);
Done_state:
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_StopIO(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID)
{
    #pragma unused(inClientID)
    OSStatus theAnswer = 0;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_StopIO: bad driver reference");

    pthread_mutex_lock(&gState_Mutex);
    //	Deliberately a slot lookup, not find_device_by_id: when a device is removed
    //	while clients still hold it, the HAL's stops arrive after the slot went free.
    //	Those late stops must still drain the slot's bookkeeping or it can never be
    //	handed out again (see free_device / apply_config_command "add").
    VADevice* dev = find_slot_by_id(inDeviceObjectID);
    if(dev != NULL)
    {
        pthread_mutex_lock(&gIO_Mutex);
        if(dev->pendingStops > 0)
        {
            dev->pendingStops -= 1;
        }
        else if(dev->ioRunning > 0)
        {
            dev->ioRunning -= 1;
            if(dev->ioRunning == 0)
            {
                if(gIO_ActiveDevices > 0)
                {
                    --gIO_ActiveDevices;
                }
                if(dev->ring != NULL)
                {
                    free(dev->ring);
                    dev->ring = NULL;
                    dev->ringChannels = 0;
                    dev->ringCleared = true;
                    dev->lastWriteEndSampleTime = 0.0;
                }
            }
        }
        pthread_mutex_unlock(&gIO_Mutex);
    }
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_GetZeroTimeStamp(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, Float64* outSampleTime, UInt64* outHostTime, UInt64* outSeed)
{
    #pragma unused(inClientID)
    OSStatus theAnswer = 0;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_GetZeroTimeStamp: bad driver reference");

    //	realtime path: gIO_Mutex only, same rationale as DoIOOperation
    pthread_mutex_lock(&gIO_Mutex);
    VADevice* dev = find_slot_by_id(inDeviceObjectID);
    if(dev == NULL || !dev->inUse)
    {
        pthread_mutex_unlock(&gIO_Mutex);
        theAnswer = kAudioHardwareBadObjectError;
        goto Done;
    }

    UInt64 theCurrentHostTime = mach_absolute_time();
    Float64 theHostTicksPerRingBuffer = gHostTicksPerFrame * (Float64)kRing_Buffer_Frames;
    Float64 theNextTickOffset = gClock_PreviousTicks + theHostTicksPerRingBuffer;
    UInt64 theNextHostTime = gClock_AnchorHostTime + ((UInt64)theNextTickOffset);

    if(theNextHostTime <= theCurrentHostTime)
    {
        ++gClock_NumberTimeStamps;
        gClock_PreviousTicks = theNextTickOffset;
    }

    *outSampleTime = (Float64)gClock_NumberTimeStamps * (Float64)kRing_Buffer_Frames;
    *outHostTime = gClock_AnchorHostTime + (UInt64)gClock_PreviousTicks;
    *outSeed = 1;

    pthread_mutex_unlock(&gIO_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_WillDoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, Boolean* outWillDo, Boolean* outWillDoInPlace)
{
    #pragma unused(inClientID)
    OSStatus theAnswer = 0;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_WillDoIOOperation: bad driver reference");

    pthread_mutex_lock(&gState_Mutex);
    FailWithAction(find_device_by_id(inDeviceObjectID) == NULL, theAnswer = kAudioHardwareBadObjectError, Done_unlock, "SonicanvasVA_WillDoIOOperation: bad device ID");
    pthread_mutex_unlock(&gState_Mutex);

    bool willDo = false;
    bool willDoInPlace = true;
    switch(inOperationID)
    {
        case kAudioServerPlugInIOOperationReadInput:
        case kAudioServerPlugInIOOperationWriteMix:
            willDo = true;
            break;
    };

    if(outWillDo != NULL)
    {
        *outWillDo = willDo;
    }
    if(outWillDoInPlace != NULL)
    {
        *outWillDoInPlace = willDoInPlace;
    }
    goto Done;

Done_unlock:
    pthread_mutex_unlock(&gState_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_BeginIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo* inIOCycleInfo)
{
    #pragma unused(inClientID, inOperationID, inIOBufferFrameSize, inIOCycleInfo)
    OSStatus theAnswer = 0;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_BeginIOOperation: bad driver reference");

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_DoIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, AudioObjectID inStreamObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo* inIOCycleInfo, void* ioMainBuffer, void* ioSecondaryBuffer)
{
    #pragma unused(inDriver, inClientID, ioSecondaryBuffer)
    OSStatus theAnswer = 0;

    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_DoIOOperation: bad driver reference");

    //	IO takes gIO_Mutex only. Everything it reads (inUse / channels / ring) is
    //	published while both locks are held, so this stays coherent — while no longer
    //	waiting behind the control path, which builds CF objects and persists the
    //	device table under gState_Mutex. Holding that here meant every add / remove /
    //	rename / channel change froze the audio of every sonicanvas device system-wide.
    pthread_mutex_lock(&gIO_Mutex);

    VADevice* dev = find_slot_by_id(inDeviceObjectID);
    if(dev == NULL || !dev->inUse)
    {
        pthread_mutex_unlock(&gIO_Mutex);
        theAnswer = kAudioHardwareBadObjectError;
        goto Done;
    }
    AudioObjectID streamSub = inStreamObjectID - dev->id + kDeviceSubID_Device;
    if(streamSub != kDeviceSubID_Stream_Input && streamSub != kDeviceSubID_Stream_Output)
    {
        pthread_mutex_unlock(&gIO_Mutex);
        theAnswer = kAudioHardwareBadObjectError;
        goto Done;
    }

    UInt32 channels = dev->channels;
    Float32 volumeIn = dev->volumeIn;
    Float32 volumeOut = dev->volumeOut;
    Boolean muteIn = dev->muteIn;
    Boolean muteOut = dev->muteOut;

    Float32* ring = dev->ring;
    //	ringChannels != channels can only happen if a config change slipped past the
    //	HAL's IO stop; bail to silence rather than index the ring with the wrong stride
    if(ring == NULL || dev->ioRunning == 0 || dev->ringChannels != channels)
    {
        pthread_mutex_unlock(&gIO_Mutex);
        if(inOperationID == kAudioServerPlugInIOOperationReadInput && ioMainBuffer != NULL)
        {
            memset(ioMainBuffer, 0, inIOBufferFrameSize * channels * sizeof(Float32));
        }
        goto Done;
    }

    if(inOperationID == kAudioServerPlugInIOOperationReadInput)
    {
        //	From the virtual device to the app (recording side)
        Boolean silent = muteIn || muteOut || (dev->lastWriteEndSampleTime - inIOBufferFrameSize < inIOCycleInfo->mInputTime.mSampleTime);
        if(silent)
        {
            memset(ioMainBuffer, 0, inIOBufferFrameSize * channels * sizeof(Float32));
            if(!dev->ringCleared)
            {
                memset(ring, 0, kRing_Buffer_Frames * channels * sizeof(Float32));
                dev->ringCleared = true;
            }
        }
        else
        {
            ring_read(ring, channels, inIOCycleInfo->mInputTime.mSampleTime, (Float32*)ioMainBuffer, inIOBufferFrameSize);
            Float32 gain = volumeOut * volumeIn;
            if(gain < 1.0)
            {
                Float32* p = (Float32*)ioMainBuffer;
                size_t n = (size_t)inIOBufferFrameSize * channels;
                for(size_t i = 0; i < n; ++i)
                {
                    p[i] *= gain;
                }
            }
        }
    }
    else if(inOperationID == kAudioServerPlugInIOOperationWriteMix)
    {
        //	From the app into the virtual device (playback side)
        if(inIOCycleInfo->mCurrentTime.mSampleTime > inIOCycleInfo->mOutputTime.mSampleTime + inIOBufferFrameSize)
        {
            pthread_mutex_unlock(&gIO_Mutex);
            DebugMsg("overload error: WriteMix missed the deadline");
            theAnswer = kAudioHardwareUnspecifiedError;
            goto Done;
        }
        ring_write(ring, channels, inIOCycleInfo->mOutputTime.mSampleTime, (const Float32*)ioMainBuffer, inIOBufferFrameSize);
        dev->lastWriteEndSampleTime = inIOCycleInfo->mOutputTime.mSampleTime + inIOBufferFrameSize;
        dev->ringCleared = false;
    }

    pthread_mutex_unlock(&gIO_Mutex);

Done:
    return theAnswer;
}

static OSStatus	SonicanvasVA_EndIOOperation(AudioServerPlugInDriverRef inDriver, AudioObjectID inDeviceObjectID, UInt32 inClientID, UInt32 inOperationID, UInt32 inIOBufferFrameSize, const AudioServerPlugInIOCycleInfo* inIOCycleInfo)
{
    #pragma unused(inClientID, inOperationID, inIOBufferFrameSize, inIOCycleInfo)
    OSStatus theAnswer = 0;
    FailWithAction(inDriver != gAudioServerPlugInDriverRef, theAnswer = kAudioHardwareBadObjectError, Done, "SonicanvasVA_EndIOOperation: bad driver reference");

Done:
    return theAnswer;
}
