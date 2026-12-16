cmake_minimum_required(VERSION 3.22.1)
project(ting_usb_mic)

add_library(ting_usb_mic SHARED usb_mic.cpp)

find_library(log-lib log)

target_link_libraries(ting_usb_mic ${log-lib})
