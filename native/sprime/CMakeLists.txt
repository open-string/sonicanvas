# native/sprime — the SubRoFormer S' streaming music-source-separation runtime, vendored from
# research/ggml_subroformer (dsp.cpp + net.cpp + the C ABI wrapper srf_stream.cpp, on a patched
# ggml copy whose Metal backend carries the SRF custom ops).
#
# Builds the static library lib/libsrf_stream.a that scripts/build-sprime.sh links into sc-audio.
# The S' weights are NOT part of this build: they live in native/models/ and are located at
# runtime (see native/separator.swift).
cmake_minimum_required(VERSION 3.21)
project(sonicanvas_sprime LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
endif()

set(GGML_DIR "${CMAKE_CURRENT_SOURCE_DIR}/ggml_custom" CACHE PATH "ggml sources" FORCE)
set(GGML_METAL ON CACHE BOOL "" FORCE)
set(GGML_METAL_EMBED_LIBRARY ON CACHE BOOL "" FORCE)   # compile the Metal shaders into the library
set(GGML_ACCELERATE ON CACHE BOOL "" FORCE)
set(GGML_OPENMP OFF CACHE BOOL "" FORCE)               # no libomp dependency in the app bundle
set(GGML_BACKEND_DL OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_TOOLS OFF CACHE BOOL "" FORCE)
add_subdirectory(${GGML_DIR} ${CMAKE_CURRENT_BINARY_DIR}/ggml EXCLUDE_FROM_ALL)

add_library(srf_dsp STATIC src/dsp.cpp)
target_include_directories(srf_dsp PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src)

add_library(srf_net STATIC src/net.cpp)
target_include_directories(srf_net PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src)
target_link_libraries(srf_net PUBLIC ggml)

add_library(srf_stream STATIC src/srf_stream.cpp)
target_include_directories(srf_stream PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_link_libraries(srf_stream PUBLIC srf_net srf_dsp)
