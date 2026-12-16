package com.asgard.ting.tv

/**
 * JNI к userspace USB Audio capture (usb_mic.cpp).
 */
object UsbMicNative {
    @JvmField
    var loaded: Boolean = false

    @JvmField
    var loadError: String? = null

    init {
        try {
            System.loadLibrary("ting_usb_mic")
            loaded = true
        } catch (e: Throwable) {
            loaded = false
            loadError = "${e.javaClass.simpleName}: ${e.message}"
        }
    }

    @JvmStatic external fun nativeDisconnectClaim(fd: Int, iface: Int): Int

    /** Разрешён глобальный DISCONNECT — только для чисто аудио-устройств. */
    @JvmStatic external fun nativeDisconnectClaimAudioOnly(fd: Int, iface: Int): Int
    @JvmStatic external fun nativeSetInterface(fd: Int, iface: Int, alt: Int): Int
    @JvmStatic external fun nativeReleaseInterface(fd: Int, iface: Int): Int
    @JvmStatic external fun nativeStartCaptureEx(
        fd: Int,
        iface: Int,
        ep: Int,
        maxPacket: Int,
        usefulPacket: Int,
        bytesPerFrame: Int,
    ): Boolean
    @JvmStatic external fun nativeStopCapture()
    @JvmStatic external fun nativeReadPcm(out: ByteArray): Int
    @JvmStatic external fun nativePeak(): Int
    @JvmStatic external fun nativeBytesCaptured(): Long
    @JvmStatic external fun nativeIsRunning(): Boolean
    @JvmStatic external fun nativeLastError(): String?
    @JvmStatic external fun nativeAvail(): Int
}
