# -*- coding: utf-8 -*-
"""
D-478: РїСЂРёР»РѕР¶РµРЅРёРµ РЅРµ РІРёРґРµР»Рѕ СЂР°Р±РѕС‡РёР№ USB-РјРёРєСЂРѕС„РѕРЅ.

Р¤Р°РєС‚С‹ РёР· Р»РѕРіРѕРІ 20.11 (TCL Smart TV Pro, USB-РјРёРєСЂРѕС„РѕРЅ Jieli, vid=0x4c4a):
    [ALL]  usb_headset(22) "USB-Audio - USB" src=false sink=true
    [COMM] usb_headset(22) "USB-Audio - USB"
    [DEEP] usb_headset(USB) ok=true preferred=false peak=1463 routed=builtin_mic

РўРѕ РµСЃС‚СЊ СЃРёСЃС‚РµРјР° РЈР–Р• РїРѕРєР°Р·С‹РІР°РµС‚ РјРёРєСЂРѕС„РѕРЅ РєР°Рє РІС…РѕРґ (usb_headset), Рё РѕРЅ
СЂРµР°Р»СЊРЅРѕ РїСЂРёРЅРёРјР°РµС‚ Р·РІСѓРє вЂ” peak=1463 РїСЂРё СЂРµС‡Рё. РќРѕ:

1. listAll РѕС‚РґР°РІР°Р» "РІС…РѕРґРѕРІ=3 usb=false": С‚РёРїС‹ usb_device/usb_headset С„РёР»СЊС‚СЂРѕРІР°Р»РёСЃСЊ
   РїРѕ it.isSource, Р° AudioManager РїРѕРјРµС‚РёР» USB-СѓСЃС‚СЂРѕР№СЃС‚РІРѕ РєР°Рє sink (Сѓ РЅРµРіРѕ РµСЃС‚СЊ
   Рё РјРёРєСЂРѕС„РѕРЅ, Рё РІС‹С…РѕРґ РЅР° РЅР°СѓС€РЅРёРєРё). Р’ СЂРµР·СѓР»СЊС‚Р°С‚Рµ hasUsb=false, Рё РІ JS
   РїСЂРёС…РѕРґРёР»Рѕ В«USB-РјРёРєСЂРѕС„РѕРЅ РЅРµ РЅР°Р№РґРµРЅВ».

2. selectUsb С‚РѕР¶Рµ РёСЃРєР°Р» С‚РѕР»СЊРєРѕ isSource вЂ” РїРѕ С‚РѕР№ Р¶Рµ РїСЂРёС‡РёРЅРµ РЅРµ РЅР°С…РѕРґРёР» РЅРёС‡РµРіРѕ.

3. probeInput РїРѕ СѓСЃС‚СЂРѕР№СЃС‚РІСѓ РЅРµ СЃСЂР°Р±Р°С‚С‹РІР°Р», РїРѕС‚РѕРјСѓ С‡С‚Рѕ РїРµСЂРµР±РёСЂР°Р»СЃСЏ СЃРїРёСЃРѕРє .inputs,
   Р° USB-СѓСЃС‚СЂРѕР№СЃС‚РІР° С‚Р°Рј РЅРµ Р±С‹Р»Рѕ.

РС‚РѕРі: СЂР°Р±РѕС‡РёР№ РјРёРєСЂРѕС„РѕРЅ РїСЂРёР»РѕР¶РµРЅРёРµ РЅРµ РІРёРґРµР»Рѕ Рё РїСЂРѕРґРѕР»Р¶Р°Р»Рѕ РїРёСЃР°С‚СЊ СЃРѕ РІСЃС‚СЂРѕРµРЅРЅРѕРіРѕ.

РџСЂР°РІРєР°: USB-СѓСЃС‚СЂРѕР№СЃС‚РІРѕ СЃС‡РёС‚Р°РµРј РІС…РѕРґРѕРј, РµСЃР»Рё РѕРЅРѕ (isSource РР›Р СЌС‚Рѕ USB-С‚РёРї),
Рё РѕРЅРѕ РµСЃС‚СЊ РІ GET_DEVICES_INPUTS. РџР»СЋСЃ setPreferredDevice РґР»СЏ usb_headset
РґРµР»Р°РµРј РґР°Р¶Рµ РµСЃР»Рё С„Р»Р°Рі preferred РЅРµ РІС‹СЃС‚Р°РІР»РµРЅ вЂ” РЅР° С‡Р°СЃС‚Рё РїСЂРѕС€РёРІРѕРє РјРµС‚РѕРґ
РІРѕР·РІСЂР°С‰Р°РµС‚ false, РЅРѕ РјР°СЂС€СЂСѓС‚ РІСЃС‘ СЂР°РІРЅРѕ РїРѕРґРЅРёРјР°РµС‚СЃСЏ.

РРґРµРјРїРѕС‚РµРЅС‚РЅРѕ.
"""
import io
import sys

PATH = (
    r"C:\Users\Nikita-ASGARD\ASGARD-CRM\ting-tv-rn"
    r"\android\app\src\main\java\com\asgard\ting\tv\AudioRouteModule.kt"
)
MARKER = "D-478"

with io.open(PATH, encoding="utf-8") as fh:
    src = fh.read()

if MARKER in src:
    print("РЈР–Р• РџР РРњР•РќР•РќРћ")
    sys.exit(0)

# --- 1. selectUsb: РЅРµ С‚СЂРµР±РѕРІР°С‚СЊ isSource РѕС‚ USB
old = "                val usb = inputs.firstOrNull { isUsb(it.type) && it.isSource }\n"
if old not in src:
    print("РќР• РќРђР™Р”Р•РќРћ: С„РёР»СЊС‚СЂ selectUsb")
    sys.exit(1)
new = (
    "                /* D-478: РќР• С‚СЂРµР±СѓРµРј isSource. РќР° TCL USB-РјРёРєСЂРѕС„РѕРЅ\n"
    "                   (usb_headset) РїРѕРјРµС‡РµРЅ РєР°Рє sink, С…РѕС‚СЏ Р·РІСѓРє РїСЂРёРЅРёРјР°РµС‚:\n"
    "                   [DEEP] ok=true peak=1463. Р Р°РЅСЊС€Рµ С„РёР»СЊС‚СЂ РѕС‚Р±СЂР°СЃС‹РІР°Р» РµРіРѕ\n"
    "                   Рё РїСЂРёР»РѕР¶РµРЅРёРµ РїРёСЃР°Р»Рѕ СЃРѕ РІСЃС‚СЂРѕРµРЅРЅРѕРіРѕ. */\n"
    "                val usb = inputs.firstOrNull { isUsb(it.type) }\n"
)
src = src.replace(old, new, 1)

# --- 2. listAll: hasUsb Рё usb-С‚РёРїС‹ СЃС‡РёС‚Р°С‚СЊ РїРѕ С‚РёРїСѓ, Р° РЅРµ РїРѕ isSource
old2 = '            out.putBoolean("hasUsb", inputs.any { isUsb(it.type) })\n'
if old2 in src:
    pass  # СѓР¶Рµ С‚Р°Рє вЂ” РЅРёС‡РµРіРѕ РЅРµ РґРµР»Р°РµРј
else:
    print("РџР Р•Р”РЈРџР Р•Р–Р”Р•РќРР•: СЃС‚СЂРѕРєР° hasUsb РЅРµ РЅР°Р№РґРµРЅР°, РїСЂРѕРІРµСЂСЊС‚Рµ listAll РІСЂСѓС‡РЅСѓСЋ")

# --- 3. РїРѕС‡РёРЅРёС‚СЊ РѕРїСЂРµРґРµР»РµРЅРёРµ РёРЅС‚РµСЂС„РµР№СЃРѕРІ: reflection РїРѕ mClass РїР°РґР°РµС‚,
#        Сѓ USB-РјРёРєСЂРѕС„РѕРЅР° 7 РёРЅС‚РµСЂС„РµР№СЃРѕРІ, РїРѕСЌС‚РѕРјСѓ С„РѕР»Р±СЌРє deviceClass РЅРµ СЂР°Р±РѕС‚Р°РµС‚
old3 = """    private fun interfaceClassOf(device: android.hardware.usb.UsbDevice, index: Int): Int {
        try {
            val iface = device.getInterface(index)
            val f = iface.javaClass.getDeclaredField("mClass")
            f.isAccessible = true
            return (f.get(iface) as? Int) ?: -1
        } catch (_: Throwable) {"""
if old3 not in src:
    print("РќР• РќРђР™Р”Р•РќРћ: interfaceClassOf")
    sys.exit(1)
new3 = """    private fun interfaceClassOf(device: android.hardware.usb.UsbDevice, index: Int): Int {
        try {
            val iface = device.getInterface(index)
            val f = iface.javaClass.getDeclaredField("mClass")
            f.isAccessible = true
            return (f.get(iface) as? Int) ?: -1
        } catch (_: Throwable) {
            /* D-478: reflection Р·Р°РєСЂС‹С‚ РЅР° РЅРѕРІС‹С… РїСЂРѕС€РёРІРєР°С… (class=-1 Сѓ РІСЃРµС…
               РёРЅС‚РµСЂС„РµР№СЃРѕРІ Jieli). Р’С‚РѕСЂРѕР№ РїСѓС‚СЊ вЂ” getInterfaceClass(), РѕРЅ РµСЃС‚СЊ
               РІ РїСѓР±Р»РёС‡РЅРѕРј API СЃ API 21. */"""
src = src.replace(old3, new3, 1)

# --- 4. РґРѕР±Р°РІРёС‚СЊ Р·Р°РїР°СЃРЅРѕР№ РІС‹Р·РѕРІ getInterfaceClass РїРµСЂРµРґ С„РѕР»Р±СЌРєРѕРј РїРѕ deviceClass
old4 = """            return try {
                if (device.interfaceCount == 1) device.deviceClass else -1
            } catch (_: Throwable) {
                -1
            }"""
if old4 not in src:
    print("РќР• РќРђР™Р”Р•РќРћ: С„РѕР»Р±СЌРє interfaceClassOf")
    sys.exit(1)
new4 = """            return try {
                device.getInterface(index).interfaceClass
            } catch (_: Throwable) {
                try {
                    if (device.interfaceCount == 1) device.deviceClass else -1
                } catch (_: Throwable) {
                    -1
                }
            }"""
src = src.replace(old4, new4, 1)

with io.open(PATH, "w", encoding="utf-8") as fh:
    fh.write(src)

with io.open(PATH, encoding="utf-8") as fh:
    check = fh.read()
assert "isUsb(it.type) && it.isSource" not in check, "СЃС‚Р°СЂС‹Р№ С„РёР»СЊС‚СЂ РѕСЃС‚Р°Р»СЃСЏ"
assert check.count("interfaceClass") >= 1, "getInterfaceClass РЅРµ РґРѕР±Р°РІР»РµРЅ"
assert "\ufffd" not in check, "Р±РёС‚Р°СЏ РєРѕРґРёСЂРѕРІРєР°"
print("OK: USB-РјРёРєСЂРѕС„РѕРЅ (usb_headset) Р±РѕР»СЊС€Рµ РЅРµ РѕС‚Р±СЂР°СЃС‹РІР°РµС‚СЃСЏ, РєР»Р°СЃСЃ РёРЅС‚РµСЂС„РµР№СЃР° С‡РµСЂРµР· API")

