/**
 * Userspace USB Audio Class capture for TCL Smart TV Pro.
 *
 * Kernel holds Generalplus (vid=6975 pid=8200) via snd-usb-audio, but AudioPolicy
 * never publishes the mic to Available inputs. App cannot open /dev/snd.
 *
 * Path: USBDEVFS_DISCONNECT_CLAIM → SETINTERFACE(alt=1) → ISO IN URBs → PCM ring.
 */
#include <jni.h>
#include <android/log.h>
#include <cerrno>
#include <cstring>
#include <cstdlib>
#include <pthread.h>
#include <unistd.h>
#include <sys/ioctl.h>
#include <linux/usbdevice_fs.h>

#define LOG_TAG "TingUsbMic"
#define ALOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define ALOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)
#define ALOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

#ifndef USBDEVFS_DISCONNECT_CLAIM
struct usbdevfs_disconnect_claim {
  unsigned int interface;
  unsigned int flags;
  char driver[256];
};
#define USBDEVFS_DISCONNECT_CLAIM _IOR('U', 27, struct usbdevfs_disconnect_claim)
#endif

static constexpr int kMaxPacket = 1024;
static constexpr int kPacketsPerUrb = 8;
static constexpr int kNumUrbs = 4;
static constexpr int kRingBytes = 48000 * 2 * 2; /* 2 s mono s16 @ 48 kHz */

struct CaptureState {
  int fd = -1;
  int iface = -1;
  unsigned char ep = 0;
  int maxPacket = 100;
  /* Сколько полезных байт PCM в ISO-кадре (обычно 96 при wMax=100). */
  int usefulPacket = 96;
  int bytesPerFrame = 2; /* mono s16 */
  volatile bool running = false;
  pthread_t thread{};
  pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

  uint8_t ring[kRingBytes]{};
  int ringWrite = 0;
  int ringRead = 0;
  int ringAvail = 0;

  int peak = 0;
  int64_t bytesCaptured = 0;
  int lastErrno = 0;
  char lastError[128]{};
  int dbgPackets = 0;
};

static CaptureState g;

static void ringWriteBytes(const uint8_t* data, int len) {
  if (len <= 0) return;
  pthread_mutex_lock(&g.lock);
  int peak = g.peak;
  for (int i = 0; i + 1 < len; i += 2) {
    int16_t s = static_cast<int16_t>(data[i] | (data[i + 1] << 8));
    int v = s >= 0 ? s : -s;
    if (v > peak) peak = v;
  }
  g.peak = peak;
  g.bytesCaptured += len;

  for (int i = 0; i < len; i++) {
    if (g.ringAvail >= kRingBytes) {
      /* drop oldest byte */
      g.ringRead = (g.ringRead + 1) % kRingBytes;
      g.ringAvail--;
    }
    g.ring[g.ringWrite] = data[i];
    g.ringWrite = (g.ringWrite + 1) % kRingBytes;
    g.ringAvail++;
  }
  pthread_mutex_unlock(&g.lock);
}

static int ringReadBytes(uint8_t* out, int len) {
  pthread_mutex_lock(&g.lock);
  int n = len < g.ringAvail ? len : g.ringAvail;
  for (int i = 0; i < n; i++) {
    out[i] = g.ring[g.ringRead];
    g.ringRead = (g.ringRead + 1) % kRingBytes;
  }
  g.ringAvail -= n;
  pthread_mutex_unlock(&g.lock);
  return n;
}

static size_t urbAllocSize() {
  return sizeof(struct usbdevfs_urb) +
         sizeof(struct usbdevfs_iso_packet_desc) * kPacketsPerUrb;
}

static struct usbdevfs_urb* makeUrb(uint8_t* buf) {
  auto* urb = reinterpret_cast<struct usbdevfs_urb*>(calloc(1, urbAllocSize()));
  if (!urb) return nullptr;
  urb->type = USBDEVFS_URB_TYPE_ISO;
  urb->endpoint = g.ep;
  urb->flags = USBDEVFS_URB_ISO_ASAP;
  urb->buffer = buf;
  urb->buffer_length = g.maxPacket * kPacketsPerUrb;
  urb->number_of_packets = kPacketsPerUrb;
  urb->usercontext = buf;
  for (int i = 0; i < kPacketsPerUrb; i++) {
    urb->iso_frame_desc[i].length = g.maxPacket;
    urb->iso_frame_desc[i].actual_length = 0;
    urb->iso_frame_desc[i].status = 0;
  }
  return urb;
}

static void resetUrb(struct usbdevfs_urb* urb) {
  urb->status = 0;
  urb->actual_length = 0;
  urb->error_count = 0;
  urb->start_frame = 0;
  for (int i = 0; i < kPacketsPerUrb; i++) {
    urb->iso_frame_desc[i].length = g.maxPacket;
    urb->iso_frame_desc[i].actual_length = 0;
    urb->iso_frame_desc[i].status = 0;
  }
}

static void harvestUrb(struct usbdevfs_urb* urb) {
  auto* buf = reinterpret_cast<uint8_t*>(urb->usercontext);
  int offset = 0;
  const int bpf = g.bytesPerFrame > 0 ? g.bytesPerFrame : 2;
  for (int i = 0; i < urb->number_of_packets; i++) {
    int alen = urb->iso_frame_desc[i].actual_length;
    if (alen > 0 && urb->iso_frame_desc[i].status == 0) {
      /* КОРЕНЬ «грязного» звука: в ring писали alen=100 вместе с pad,
         сэмплы съезжали на 4 байта каждый мс → полный цифровой мусор. */
      int use = alen;
      if (g.usefulPacket > 0 && use >= g.usefulPacket) {
        use = g.usefulPacket;
      }
      use -= use % bpf;
      if (use > 0) {
        ringWriteBytes(buf + offset, use);
      }
      if (g.dbgPackets < 24) {
        ALOGI("iso[%d] alen=%d use=%d status=%d",
              g.dbgPackets, alen, use, urb->iso_frame_desc[i].status);
        g.dbgPackets++;
      }
    }
    offset += g.maxPacket;
  }
}

static void* captureThread(void*) {
  ALOGI("capture thread start fd=%d iface=%d ep=0x%02x pkt=%d",
        g.fd, g.iface, g.ep, g.maxPacket);

  uint8_t* bufs[kNumUrbs];
  struct usbdevfs_urb* urbs[kNumUrbs];
  for (int i = 0; i < kNumUrbs; i++) {
    bufs[i] = reinterpret_cast<uint8_t*>(malloc(g.maxPacket * kPacketsPerUrb));
    urbs[i] = makeUrb(bufs[i]);
    if (!bufs[i] || !urbs[i]) {
      snprintf(g.lastError, sizeof(g.lastError), "oom urb");
      g.running = false;
      return nullptr;
    }
    if (ioctl(g.fd, USBDEVFS_SUBMITURB, urbs[i]) < 0) {
      g.lastErrno = errno;
      snprintf(g.lastError, sizeof(g.lastError), "SUBMITURB:%s", strerror(errno));
      ALOGE("%s", g.lastError);
      g.running = false;
      return nullptr;
    }
  }

  while (g.running) {
    struct usbdevfs_urb* done = nullptr;
#ifdef USBDEVFS_REAPURBNDELAY
    int rc = ioctl(g.fd, USBDEVFS_REAPURBNDELAY, &done);
    if (rc < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      usleep(2000);
      continue;
    }
#else
    int rc = ioctl(g.fd, USBDEVFS_REAPURB, &done);
#endif
    if (rc < 0) {
      if (errno == EINTR) continue;
      if (!g.running) break;
      g.lastErrno = errno;
      snprintf(g.lastError, sizeof(g.lastError), "REAPURB:%s", strerror(errno));
      ALOGE("%s", g.lastError);
      break;
    }
    if (!done) continue;
    harvestUrb(done);
    if (!g.running) break;
    resetUrb(done);
    if (ioctl(g.fd, USBDEVFS_SUBMITURB, done) < 0) {
      g.lastErrno = errno;
      snprintf(g.lastError, sizeof(g.lastError), "resubmit:%s", strerror(errno));
      ALOGE("%s", g.lastError);
      break;
    }
  }

  for (int i = 0; i < kNumUrbs; i++) {
    if (urbs[i] && g.fd >= 0) {
      ioctl(g.fd, USBDEVFS_DISCARDURB, urbs[i]);
      free(urbs[i]);
    } else if (urbs[i]) {
      free(urbs[i]);
    }
    free(bufs[i]);
  }
  ALOGI("capture thread end bytes=%lld peak=%d",
        (long long)g.bytesCaptured, g.peak);
  return nullptr;
}

/**
 * Забрать интерфейс у драйвера.
 *
 * allowGlobalFallback=true допустим ТОЛЬКО для чисто аудио-устройства
 * (спикерфон): там USBDEVFS_DISCONNECT отцепит snd-usb-audio и ничего
 * больше не сломает.
 *
 * Для композитной камеры (UVC+UAC) глобальный DISCONNECT запрещён: он
 * снимает драйвер со ВСЕХ интерфейсов, включая uvcvideo → пропадает
 * картинка. Там остаётся только точный DISCONNECT_CLAIM по интерфейсу.
 */
static int claimInterfaceImpl(int fd, int iface, bool allowGlobalFallback) {
  struct usbdevfs_disconnect_claim dc{};
  dc.interface = static_cast<unsigned int>(iface);
  dc.flags = 0;
  dc.driver[0] = '\0';
  int rc = ioctl(fd, USBDEVFS_DISCONNECT_CLAIM, &dc);
  if (rc == 0) {
    ALOGI("claimed iface=%d", iface);
    return 0;
  }
  int claimErr = errno;
  ALOGW("DISCONNECT_CLAIM iface=%d failed: %s", iface, strerror(claimErr));
  if (!allowGlobalFallback) {
    ALOGE("refusing global DISCONNECT on composite device (would kill video)");
    return -claimErr;
  }
  unsigned int ifn = static_cast<unsigned int>(iface);
  ioctl(fd, USBDEVFS_DISCONNECT);
  rc = ioctl(fd, USBDEVFS_CLAIMINTERFACE, &ifn);
  if (rc < 0) {
    ALOGE("claim fallback failed: %s", strerror(errno));
    return -errno;
  }
  ALOGI("claimed iface=%d (global fallback)", iface);
  return 0;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeDisconnectClaim(
    JNIEnv*, jclass, jint fd, jint iface) {
  return claimInterfaceImpl(fd, iface, /*allowGlobalFallback=*/false);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeDisconnectClaimAudioOnly(
    JNIEnv*, jclass, jint fd, jint iface) {
  return claimInterfaceImpl(fd, iface, /*allowGlobalFallback=*/true);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeSetInterface(
    JNIEnv*, jclass, jint fd, jint iface, jint alt) {
  struct usbdevfs_setinterface setif{};
  setif.interface = static_cast<unsigned int>(iface);
  setif.altsetting = static_cast<unsigned int>(alt);
  int rc = ioctl(fd, USBDEVFS_SETINTERFACE, &setif);
  if (rc < 0) {
    ALOGE("SETINTERFACE %d/%d: %s", iface, alt, strerror(errno));
    return -errno;
  }
  ALOGI("SETINTERFACE iface=%d alt=%d ok", iface, alt);
  return 0;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeReleaseInterface(
    JNIEnv*, jclass, jint fd, jint iface) {
  unsigned int ifn = static_cast<unsigned int>(iface);
  int rc = ioctl(fd, USBDEVFS_RELEASEINTERFACE, &ifn);
  ioctl(fd, USBDEVFS_CONNECT); /* allow snd-usb-audio rebind */
  return rc < 0 ? -errno : 0;
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeStartCaptureEx(
    JNIEnv*, jclass, jint fd, jint iface, jint ep, jint maxPacket,
    jint usefulPacket, jint bytesPerFrame) {
  if (g.running) {
    return JNI_TRUE;
  }
  g.fd = fd;
  g.iface = iface;
  g.ep = static_cast<unsigned char>(ep & 0xff);
  g.maxPacket = maxPacket > 0 && maxPacket <= kMaxPacket ? maxPacket : 100;
  g.usefulPacket = usefulPacket > 0 ? usefulPacket : g.maxPacket;
  if (g.usefulPacket > g.maxPacket) g.usefulPacket = g.maxPacket;
  g.bytesPerFrame = bytesPerFrame >= 1 && bytesPerFrame <= 8 ? bytesPerFrame : 2;
  g.peak = 0;
  g.bytesCaptured = 0;
  g.lastErrno = 0;
  g.lastError[0] = '\0';
  g.dbgPackets = 0;
  ALOGI("startCapture maxPkt=%d useful=%d bpf=%d",
        g.maxPacket, g.usefulPacket, g.bytesPerFrame);
  pthread_mutex_lock(&g.lock);
  g.ringWrite = g.ringRead = g.ringAvail = 0;
  pthread_mutex_unlock(&g.lock);

  g.running = true;
  if (pthread_create(&g.thread, nullptr, captureThread, nullptr) != 0) {
    g.running = false;
    snprintf(g.lastError, sizeof(g.lastError), "pthread_create failed");
    return JNI_FALSE;
  }
  return JNI_TRUE;
}

extern "C" JNIEXPORT void JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeStopCapture(JNIEnv*, jclass) {
  if (!g.running) return;
  g.running = false;
  /* REAPURBNDELAY выходит по таймауту; join ждёт поток. */
  pthread_join(g.thread, nullptr);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeReadPcm(
    JNIEnv* env, jclass, jbyteArray out) {
  jsize len = env->GetArrayLength(out);
  jbyte* ptr = env->GetByteArrayElements(out, nullptr);
  if (!ptr) return -1;
  int n = ringReadBytes(reinterpret_cast<uint8_t*>(ptr), len);
  env->ReleaseByteArrayElements(out, ptr, 0);
  return n;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativePeak(JNIEnv*, jclass) {
  pthread_mutex_lock(&g.lock);
  int p = g.peak;
  g.peak = 0; /* reset for next window */
  pthread_mutex_unlock(&g.lock);
  return p;
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeBytesCaptured(JNIEnv*, jclass) {
  return static_cast<jlong>(g.bytesCaptured);
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeIsRunning(JNIEnv*, jclass) {
  return g.running ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeLastError(JNIEnv* env, jclass) {
  return env->NewStringUTF(g.lastError);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_asgard_ting_tv_UsbMicNative_nativeAvail(JNIEnv*, jclass) {
  pthread_mutex_lock(&g.lock);
  int a = g.ringAvail;
  pthread_mutex_unlock(&g.lock);
  return a;
}
