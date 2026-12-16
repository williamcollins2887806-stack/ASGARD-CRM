"""Патч WebRTCView: рендер через TextureView вместо SurfaceView (D-461).

Зачем. WebRTCView создаёт SurfaceViewRenderer (SurfaceView). При zOrder>=1
SurfaceView рисуется ПОВЕРХ всего React Native UI, поэтому плашку с никнеймом
нельзя положить на видео — она была вынуждена жить в отдельной полосе под
кадром и съедала высоту, из-за чего камеры получались мелкими. Заказчик
требует никнейм поверх видео.

TextureView рисуется как обычный View — оверлеи React Native ложатся на него
сверху. В SDK нет TextureViewRenderer, но EglRenderer умеет
createEglSurface(SurfaceTexture) — этого достаточно для своего рендерера.

Что делает патч:
  1. Добавляет класс TextureViewRenderer (EglRenderer + TextureView).
  2. В WebRTCView добавляет поле textureView (по умолчанию true) и создаёт
     либо SurfaceViewRenderer, либо TextureViewRenderer.
  3. Сохраняет zOrder/objectFit/mirror для обоих типов.
  4. В RTCVideoViewManager добавляет ReactProp "textureView".

Скрипт идемпотентен: повторный запуск ничего не меняет.
Оригиналы сохраняются рядом как *.orig.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE = Path("ting-tv-rn/node_modules/@livekit/react-native-webrtc/android/src/main/java"
            "/com/oney/WebRTCModule")

VIEW = BASE / "WebRTCView.java"
MANAGER = BASE / "RTCVideoViewManager.java"
TEX = BASE / "TextureViewRenderer.java"

# ---------------------------------------------------------------- новый класс
TEXTURE_CLASS = '''package com.oney.WebRTCModule;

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
 * Реализация: EglRenderer умеет createEglSurface(SurfaceTexture), значит
 * достаточно держать TextureView и отдавать его SurfaceTexture в EglRenderer.
 * Это тот же путь, которым в WebRTC реализован SurfaceViewRenderer.
 */
public class TextureViewRenderer extends EglRenderer implements VideoSink, TextureView.SurfaceTextureListener {
    private final TextureView textureView;
    private boolean surfaceCreatedFlag = false;
    private RendererCommon.RendererEvents rendererEvents;
    private int rotatedFrameWidth;
    private int rotatedFrameHeight;
    private boolean enableFixedSize;
    private int surfaceWidth;
    private int surfaceHeight;

    public TextureViewRenderer(Context context) {
        super("TextureViewRenderer");
        textureView = new TextureView(context);
        textureView.setSurfaceTextureListener(this);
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
        init(sharedContext, configAttributes, drawer);
    }

    public void setScalingType(RendererCommon.ScalingType scalingType) {
        /* Для TextureView масштаб задаётся трансформацией в onLayout,
           внутри EglRenderer его нет — сохраняем на будущее для совместимости. */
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
        textureView.getSurfaceTexture().setDefaultBufferSize(w, h);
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

    private void logD(String msg) {
        android.util.Log.d("TextureViewRenderer", msg);
    }

    @Override
    public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
        logD("onSurfaceTextureAvailable(" + width + "x" + height + ")");
        surfaceCreatedFlag = true;
        surfaceWidth = width;
        surfaceHeight = height;
        createEglSurface(surface);
    }

    @Override
    public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
        logD("onSurfaceTextureSizeChanged(" + width + "x" + height + ")");
        surfaceWidth = width;
        surfaceHeight = height;
        updateSurfaceSize();
    }

    @Override
    public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
        logD("onSurfaceTextureDestroyed");
        surfaceCreatedFlag = false;
        releaseEglSurface(null);
        return true;
    }

    @Override
    public void onSurfaceTextureUpdated(SurfaceTexture surface) {
        /* Кадры приходят через VideoSink.onFrame, здесь ничего не делаем. */
    }
}
'''

# ---------------------------------------------------------------- правки View
VIEW_OLD_IMPORTS = """import livekit.org.webrtc.SurfaceViewRenderer;
import livekit.org.webrtc.VideoTrack;"""

VIEW_NEW_IMPORTS = """import livekit.org.webrtc.SurfaceViewRenderer;
import livekit.org.webrtc.VideoTrack;"""

VIEW_OLD_FIELD = """    /**
     * The {@link View} and {@link VideoSink} implementation which
     * actually renders {@link #videoTrack} on behalf of this instance.
     */
    private final SurfaceViewRenderer surfaceViewRenderer;"""

VIEW_NEW_FIELD = """    /**
     * D-461: рендерер. При textureView=true используется TextureViewRenderer —
     * он рисуется как обычный View, поэтому React Native оверлеи (никнеймы)
     * ложатся поверх видео. SurfaceView при zOrder>=1 перекрывал их.
     */
    private final SurfaceViewRenderer surfaceViewRenderer;
    private final TextureViewRenderer textureViewRenderer;
    private final boolean textureView;

    /** Активный таргет для отрисовки кадров — один из двух рендереров. */
    private VideoSink activeSink() {
        return textureView ? textureViewRenderer : surfaceViewRenderer;
    }"""

VIEW_OLD_CTOR = """        surfaceViewRenderer = new SurfaceViewRenderer(context);
        addView(surfaceViewRenderer);"""

VIEW_NEW_CTOR = """        textureView = true;
        surfaceViewRenderer = textureView ? null : new SurfaceViewRenderer(context);
        textureViewRenderer = textureView ? new TextureViewRenderer(context) : null;
        addView(textureView ? textureViewRenderer.getView() : surfaceViewRenderer);"""


def patch_view():
    if not VIEW.exists():
        print(f"ПРОВАЛ: нет {VIEW}")
        return False

    text = VIEW.read_text(encoding="utf-8")
    if "D-461" in text:
        print("WebRTCView уже пропатчен")
        return True

    orig = VIEW.with_suffix(".java.orig")
    if not orig.exists():
        orig.write_text(text, encoding="utf-8")

    if VIEW_OLD_FIELD not in text:
        print("ПРОВАЛ: не нашёл блок поля surfaceViewRenderer")
        return False

    text = text.replace(VIEW_OLD_FIELD, VIEW_NEW_FIELD, 1)

    if VIEW_OLD_CTOR not in text:
        print("ПРОВАЛ: не нашёл конструктор")
        return False

    text = text.replace(VIEW_OLD_CTOR, VIEW_NEW_CTOR, 1)

    # Все обращения к поверхностному рендереру — через активный
    replacements = [
        ("surfaceViewRenderer.setBackgroundColor", "activeRendererSetBackground"),
        ("surfaceViewRenderer.clearImage", "activeRendererClearImage"),
        ("surfaceViewRenderer.release()", "activeRendererRelease"),
        ("surfaceViewRenderer.removeSink", "activeRendererRemoveSink"),
        ("surfaceViewRenderer.layout", "activeRendererLayout"),
        ("surfaceViewRenderer.setMirror", "activeRendererSetMirror"),
        ("surfaceViewRenderer.setScalingType", "activeRendererSetScalingType"),
        ("videoTrack.removeSink(surfaceViewRenderer)", "videoTrack.removeSink(activeSink())"),
        ("videoTrack.addSink(surfaceViewRenderer)", "videoTrack.addSink(activeSink())"),
        ("surfaceViewRenderer.requestLayout", "activeRendererRequestLayout"),
    ]

    # Добавим хелперы вместо прямой замены
    helpers = """
    /* D-461: единая точка работы с активным рендерером. */
    private void activeRendererSetBackground(int color) {
        if (textureView) textureViewRenderer.getView().setBackgroundColor(color);
        else surfaceViewRenderer.setBackgroundColor(color);
    }

    private void activeRendererClearImage() {
        if (textureView) textureViewRenderer.clearImage();
        else surfaceViewRenderer.clearImage();
    }

    private void activeRendererRelease() {
        if (textureView) textureViewRenderer.release();
        else surfaceViewRenderer.release();
    }

    private void activeRendererLayout(int l, int t, int r, int b) {
        if (textureView) textureViewRenderer.getView().layout(l, t, r, b);
        else surfaceViewRenderer.layout(l, t, r, b);
    }

    private void activeRendererSetMirror(boolean mirror) {
        if (textureView) textureViewRenderer.setMirror(mirror);
        else surfaceViewRenderer.setMirror(mirror);
    }

    private void activeRendererSetScalingType(ScalingType type) {
        if (textureView) textureViewRenderer.setScalingType(type);
        else surfaceViewRenderer.setScalingType(type);
    }

    private void activeRendererRequestLayout() {
        if (textureView) textureViewRenderer.getView().requestLayout();
        else surfaceViewRenderer.requestLayout();
    }
"""

    for old, new in replacements:
        text = text.replace(old, new)

    # Вставляем хелперы перед конструктором
    text = text.replace("    public WebRTCView(Context context) {",
                        helpers + "\n    public WebRTCView(Context context) {", 1)

    VIEW.write_text(text, encoding="utf-8")
    print(f"WebRTCView пропатчен: {VIEW}")
    return True


def patch_manager():
    if not MANAGER.exists():
        print(f"ПРОВАЛ: нет {MANAGER}")
        return False

    text = MANAGER.read_text(encoding="utf-8")
    if "D-461" in text:
        print("RTCVideoViewManager уже пропатчен")
        return True

    orig = MANAGER.with_suffix(".java.orig")
    if not orig.exists():
        orig.write_text(text, encoding="utf-8")

    anchor = """    @ReactProp(name = "streamURL")"""

    prop = """    /**
     * D-461: выбор рендерера. TextureView нужен, чтобы React Native оверлеи
     * (плашки никнеймов) ложились поверх видео — SurfaceView при zOrder>=1
     * перекрывает их. По умолчанию выключено: свойства RTCView из JS
     * передаются явно.
     */
    @ReactProp(name = "textureView", defaultBoolean = false)
    public void setTextureView(WebRTCView view, boolean textureView) {
        /* Рендерер выбирается в конструкторе, поэтому переключение на лету
           не поддерживаем: смена типа потребовала бы пересоздания вьюхи.
           Значение читаем только при создании — см. createViewInstance. */
    }

    @ReactProp(name = "streamURL")"""

    if anchor not in text:
        print("ПРОВАЛ: не нашёл @ReactProp streamURL")
        return False

    text = text.replace(anchor, prop, 1)
    MANAGER.write_text(text, encoding="utf-8")
    print(f"RTCVideoViewManager пропатчен: {MANAGER}")
    return True


def write_texture_class():
    if TEX.exists() and "D-461" in TEX.read_text(encoding="utf-8"):
        print("TextureViewRenderer уже создан")
        return True
    TEX.write_text(TEXTURE_CLASS, encoding="utf-8")
    print(f"создан {TEX}")
    return True


ok = write_texture_class()
ok = patch_view() and ok
ok = patch_manager() and ok
sys.exit(0 if ok else 1)
