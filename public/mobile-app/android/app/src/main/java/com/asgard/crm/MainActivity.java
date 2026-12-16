package com.asgard.crm;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

/**
 * ASGARD CRM.
 *
 * Регистрируем MicBridge — нативный микрофон для Мимир Live. Без регистрации
 * плагин не появится в window.Capacitor.Plugins, и запись голоса в приложении
 * молча уйдёт в getUserMedia, который на server.url-схеме не работает.
 */
public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // ВАЖЕН ПОРЯДОК: BridgeActivity.onCreate() создаёт мост и читает
        // capacitor.plugins.json. Если зарегистрировать плагин ПОСЛЕ super,
        // MicBridge не попадёт в window.Capacitor.Plugins, и запись голоса
        // молча уйдёт в getUserMedia, который на схеме server.url не работает.
        // Поэтому registerPlugin — строго ДО super.onCreate.
        registerPlugin(MicBridge.class);
        super.onCreate(savedInstanceState);
    }
}
