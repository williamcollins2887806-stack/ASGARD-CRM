package com.oney.WebRTCModule;

import android.content.Context;
import android.graphics.SurfaceTexture;
import android.view.TextureView;
import android.view.View;

import livekit.org.webrtc.EglBase;
import livekit.org.webrtc.EglRenderer;
import livekit.org.webrtc.RendererCommon;
import livekit.org.webrtc.VideoFrame;
import livekit.org.webrtc.VideoSink;

/**
 * D-461: рендерер на TextureView.
 *
 * WebRTC SDK даёт только SurfaceViewRenderer. SurfaceView при zOrder>=1
 * рисуется поверх React Native UI — поэтому никнеймы нельзя наложить на
 * видео. TextureView ведёт себя как обычный View: React Native оверлеи
 * ложатся сверху.
 *
 * D-474: ПОРЯДОК ИНИЦИАЛИЗАЦИИ — причина падения приложения при входе в зал.
 *
 * TextureView вызывает onSurfaceTextureAvailable() сразу после прикрепления
 * к окну, то есть ДО прихода видеотрека. EglRenderer.init() вызывается позже,
 * из tryAddRendererToVideoTrack(), когда трек уже есть. Получалось:
 * createEglSurface(surface) исполнялся на пустом eglBase и EglRenderer падал
 * NullPointerException в своём render-потоке. Это не JS-исключение — процесс
 * умирал без единой строки в логе JS. Ровно то, что мы видели: лог
 * обрывался на «разрешения».
 *
 * SurfaceViewRenderer этой беды не знает: surfaceCreated() начинается с
 * проверки isStarted и молча выходит, пока init() не позвали. Делаем так же:
 * поверхность запоминаем и поднимаем EGL только после init().
 */
public class TextureViewRenderer extends EglRenderer implements VideoSink, TextureView.SurfaceTextureListener {
    private static final String TAG = "TextureViewRenderer";

    private final TextureView textureView;
    private boolean surfaceCreatedFlag = false;
    private RendererCommon.RendererEvents rendererEvents;

    /* D-474: EGL поднят (init() вызван, release() ещё не было). */
    private boolean initialized = false;

    /* D-474: поверхность пришла раньше init() — держим до инициализации. */
    private SurfaceTexture pendingSurface;

    private int rotatedFrameWidth;
    private int rotatedFrameHeight;
    private boolean enableFixedSize;
    private int surfaceWidth;
    private int surfaceHeight;

    public TextureViewRenderer(Context context) {
        super("TextureViewRenderer");
        textureView = new TextureView(context);
        textureView.setSurfaceTextureListener(this);
        textureView.setOpaque(false);
    }

    public View getView() {
        return textureView;
    }

    /** Инициализация GL-контекста. Вызывать один раз до первого кадра. */
    public void init(EglBase.Context sharedContext,
                     RendererCommon.RendererEvents rendererEvents,
                     int[] configAttributes,
                     RendererCommon.GlDrawer drawer) {
        this.rendererEvents = rendererEvents;
        rotatedFrameWidth = 0;
        rotatedFrameHeight = 0;
        initialized = true;
        init(sharedContext, configAttributes, drawer);

        /* D-474: поверхность пришла раньше — поднимаем EGL сейчас. */
        if (pendingSurface != null) {
            SurfaceTexture surface = pendingSurface;
            pendingSurface = null;
            android.util.Log.d(TAG, "взводим отложенную поверхность");
            createEglSurface(surface);
        }
    }

    public void setScalingType(RendererCommon.ScalingType scalingType) {
        this.scalingType = scalingType;
    }

    private RendererCommon.ScalingType scalingType = RendererCommon.ScalingType.SCALE_ASPECT_FIT;

    public RendererCommon.ScalingType getScalingType() {
        return scalingType;
    }

    public void setEnableHardwareScaler(boolean enabled) {
        enableFixedSize = enabled;
        updateSurfaceSize();
    }

    private void updateSurfaceSize() {
        if (!enableFixedSize || !surfaceCreatedFlag) return;
        int w = textureView.getWidth();
        int h = textureView.getHeight();
        if (w == 0 || h == 0) return;
        if (w == surfaceWidth && h == surfaceHeight) return;
        surfaceWidth = w;
        surfaceHeight = h;
        SurfaceTexture st = textureView.getSurfaceTexture();
        /* D-474: поверхность могли уже отдать системе — не роняемся. */
        if (st == null) return;
        st.setDefaultBufferSize(w, h);
    }

    @Override
    public void onFrame(VideoFrame frame) {
        updateFrameDimensionsAndReportEvents(frame);
        super.onFrame(frame);
    }

    private void updateFrameDimensionsAndReportEvents(VideoFrame frame) {
        if (rendererEvents == null) return;
        int w = frame.getRotatedWidth();
        int h = frame.getRotatedHeight();
        if (rotatedFrameWidth == w && rotatedFrameHeight == h) return;
        rotatedFrameWidth = w;
        rotatedFrameHeight = h;
        rendererEvents.onFrameResolutionChanged(w, h, frame.getRotation());
    }

    @Override
    public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
        android.util.Log.d(TAG, "onSurfaceTextureAvailable(" + width + "x" + height
                + ") initialized=" + initialized);
        surfaceCreatedFlag = true;
        surfaceWidth = width;
        surfaceHeight = height;

        /* D-474: ГЛАВНОЕ. EGL ещё не поднят — запоминаем поверхность.
           Создавать EGL-поверхность на пустом eglBase нельзя: падение
           в render-потоке убивает процесс целиком. */
        if (!initialized) {
            pendingSurface = surface;
            return;
        }
        createEglSurface(surface);
        updateSurfaceSize();
    }

    @Override
    public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
        android.util.Log.d(TAG, "onSurfaceTextureSizeChanged(" + width + "x" + height + ")");
        surfaceWidth = width;
        surfaceHeight = height;
        updateSurfaceSize();
    }

    @Override
    public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
        android.util.Log.d(TAG, "onSurfaceTextureDestroyed initialized=" + initialized);
        surfaceCreatedFlag = false;
        pendingSurface = null;
        if (initialized) {
            releaseEglSurface(null);
        }
        return true;
    }

    @Override
    public void onSurfaceTextureUpdated(SurfaceTexture surface) {
        /* Кадры приходят через VideoSink.onFrame, здесь ничего не делаем. */
    }
}
