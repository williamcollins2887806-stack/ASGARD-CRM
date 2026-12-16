cmake_minimum_required(VERSION 3.13)

# New Architecture: libappmodules.so (без этого TurboModules падают).
project(appmodules)

include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)

# Userspace USB mic (Generalplus) — отдельная .so, не ломает appmodules.
add_library(ting_usb_mic SHARED ../cpp/usb_mic.cpp)
find_library(log-lib log)
target_link_libraries(ting_usb_mic ${log-lib})
