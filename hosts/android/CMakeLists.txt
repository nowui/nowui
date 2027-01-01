cmake_minimum_required(VERSION 3.22)
project(nowui_android LANGUAGES C)

if(NOT ANDROID OR NOT CMAKE_ANDROID_NDK OR NOT CMAKE_ANDROID_ARCH_ABI)
    message(FATAL_ERROR "Use the Android NDK toolchain and select one ABI")
endif()

set(NOWUI_CLIENT_ROOT "" CACHE PATH "Directory containing <ABI>/libnowui_client.a")
if(NOT IS_ABSOLUTE "${NOWUI_CLIENT_ROOT}")
    message(FATAL_ERROR "Set NOWUI_CLIENT_ROOT to the absolute Rust artifact directory")
endif()
set(archive "${NOWUI_CLIENT_ROOT}/${CMAKE_ANDROID_ARCH_ABI}/libnowui_client.a")
if(NOT EXISTS "${archive}" OR IS_DIRECTORY "${archive}")
    message(FATAL_ERROR "Missing Rust static library: ${archive}")
endif()

add_library(nowui_android SHARED src/main/c/text_plan.c)
target_compile_features(nowui_android PRIVATE c_std_11)
target_include_directories(nowui_android PRIVATE ../../crates/client/include)
target_link_libraries(nowui_android PRIVATE "${archive}" dl log m)
target_link_options(nowui_android PRIVATE -Wl,--no-undefined -Wl,--exclude-libs,ALL)

# 检查实际链接输入，替换同路径归档后也要重新核验。
get_filename_component(llvm_bin "${CMAKE_AR}" DIRECTORY)
find_program(objdump llvm-objdump PATHS "${llvm_bin}" NO_DEFAULT_PATH NO_CMAKE_FIND_ROOT_PATH NO_CACHE REQUIRED)
set(check "${CMAKE_CURRENT_SOURCE_DIR}/check-abi.cmake")
set_property(TARGET nowui_android APPEND PROPERTY LINK_DEPENDS "${check}")
add_custom_command(TARGET nowui_android PRE_LINK
    COMMAND "${CMAKE_COMMAND}" "-DABI=${CMAKE_ANDROID_ARCH_ABI}" "-DARCHIVE=${archive}"
        "-DAR=${CMAKE_AR}" "-DOBJDUMP=${objdump}"
        -P "${check}"
    VERBATIM)
