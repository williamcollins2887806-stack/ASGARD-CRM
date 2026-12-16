package com.asgard.ting.tv

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/**
 * D-457: пакет для AudioProbeModule.
 *
 * Модуль живёт прямо в проекте (не в node_modules), поэтому автолинкинг его
 * не видит — регистрируем вручную в MainApplication.onCreate.
 */
class AudioProbePackage : ReactPackage {

    override fun createNativeModules(
        reactContext: ReactApplicationContext
    ): List<NativeModule> = listOf(
        AudioProbeModule(reactContext),
        AudioRouteModule(reactContext)
    )

    override fun createViewManagers(
        reactContext: ReactApplicationContext
    ): List<ViewManager<*, *>> = emptyList()
}
