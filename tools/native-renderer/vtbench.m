// Direct macOS VideoToolbox throughput control. See README for build and invocation.
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#include <stdatomic.h>
#include <time.h>

static double now(void) {
    return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e9;
}

static void check(OSStatus status, const char *what) {
    if (status != noErr) {
        fprintf(stderr, "%s failed with %d\n", what, (int)status);
        exit(1);
    }
}

typedef struct {
    atomic_int packets, missing;
    atomic_uint_fast64_t bytes;
} Result;

static void packet(void *ctx, void *frame, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef samples) {
    (void)frame;
    Result *result = ctx;
    if (status || (flags & kVTEncodeInfo_FrameDropped) || !samples || !CMSampleBufferDataIsReady(samples)) {
        atomic_fetch_add(&result->missing, 1);
        return;
    }
    atomic_fetch_add(&result->packets, CMSampleBufferGetNumSamples(samples));
    atomic_fetch_add(&result->bytes, CMSampleBufferGetTotalSampleSize(samples));
}

static void set(VTCompressionSessionRef session, CFStringRef key, id value) {
    check(VTSessionSetProperty(session, key, (__bridge CFTypeRef)value), [(__bridge NSString *)key UTF8String]);
}

int main(void) {
    @autoreleasepool {
        NSArray *args = NSProcessInfo.processInfo.arguments;
        BOOL hevc = [args containsObject:@"--hevc"];
        BOOL small = [args containsObject:@"--1080p"];
        BOOL realtime = ![args containsObject:@"--offline"];
        int width = small ? 1920 : 3840, height = small ? 1080 : 2160;
        const int frames = 300;
        NSMutableDictionary *spec = [@{
            (__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES
        } mutableCopy];
        if ([args containsObject:@"--low-delay"]) {
            spec[(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = @YES;
        }
        NSDictionary *attrs = @{
            (__bridge NSString *)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            (__bridge NSString *)kCVPixelBufferWidthKey: @(width),
            (__bridge NSString *)kCVPixelBufferHeightKey: @(height),
            (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{}
        };
        VTCompressionSessionRef session = NULL;
        Result result = {0};
        check(VTCompressionSessionCreate(NULL, width, height, hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
                (__bridge CFDictionaryRef)spec, (__bridge CFDictionaryRef)attrs, NULL, packet, &result, &session), "create");
        set(session, kVTCompressionPropertyKey_RealTime, @(realtime));
        set(session, kVTCompressionPropertyKey_ExpectedFrameRate, @60);
        set(session, kVTCompressionPropertyKey_MaxKeyFrameInterval, @120);
        set(session, kVTCompressionPropertyKey_AverageBitRate, @35000000);
        set(session, kVTCompressionPropertyKey_AllowFrameReordering, @([args containsObject:@"--reorder"]));
        CFStringRef profile = hevc ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel;
        set(session, kVTCompressionPropertyKey_ProfileLevel, (__bridge NSString *)profile);
        if ([args containsObject:@"--fast"]) {
            set(session, kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, @YES);
        }
        if ([args containsObject:@"--delay-one"]) {
            set(session, kVTCompressionPropertyKey_MaxFrameDelayCount, @1);
        }
        check(VTCompressionSessionPrepareToEncodeFrames(session), "prepare");
        // Reuse immutable, initialized frames. Never overwrite a buffer in flight.
        CVPixelBufferPoolRef pool = VTCompressionSessionGetPixelBufferPool(session);
        if (!pool) return 2;
        CVPixelBufferRef images[4];
        for (int i = 0; i < 4; i++) {
            check(CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &images[i]), "allocate");
            CVPixelBufferRef image = images[i];
            check(CVPixelBufferLockBaseAddress(image, 0), "lock");
            for (size_t p = 0; p < 2; p++) {
                size_t size = CVPixelBufferGetHeightOfPlane(image, p) * CVPixelBufferGetBytesPerRowOfPlane(image, p);
                memset(CVPixelBufferGetBaseAddressOfPlane(image, p), p ? 128 : 16 + i, size);
            }
            check(CVPixelBufferUnlockBaseAddress(image, 0), "unlock");
        }
        double start = now();
        for (int i = 0; i < frames; i++) {
            check(VTCompressionSessionEncodeFrame(session, images[i % 4], CMTimeMake(i, 60), CMTimeMake(1, 60),
                    NULL, NULL, NULL), "encode");
        }
        check(VTCompressionSessionCompleteFrames(session, kCMTimeInvalid), "flush");
        double elapsed = now() - start;
        VTCompressionSessionInvalidate(session);
        CFRelease(session);
        for (int i = 0; i < 4; i++) CVPixelBufferRelease(images[i]);
        int encoded = atomic_load(&result.packets);
        printf("%s %dx%d  %d frames  %d missing  %llu bytes  %.3fs  %.2f FPS\n", hevc ? "HEVC" : "H264",
               width, height, encoded, atomic_load(&result.missing), (unsigned long long)atomic_load(&result.bytes),
               elapsed, encoded / elapsed);
        return encoded == frames && !atomic_load(&result.missing) ? 0 : 1;
    }
}
