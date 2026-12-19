# native/sprime — the SubRoFormer streaming music-source-separation runtime, vendored from
# Separatit's engine/ (dsp.cpp + net.cpp + the C ABI wrapper srf_stream.cpp, on a patched
# ggml copy whose CPU and Metal backends carry the SRF custom ops).
#
# Builds the srf_stream static library that scripts/build-sprime.sh links into sc-audio.
# The model weights are NOT part of this build: they live in native/models/ and are located at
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
option(SRF_USE_METAL "Build the Apple Metal backend" ${APPLE})
# Vulkan runs the network on discrete GPUs (the Windows build).  The SRF fused ops have no Vulkan kernels, so net.cpp
# composes them from standard ggml ops there.  Building it needs the Vulkan SDK (headers, loader, glslc).
option(SRF_USE_VULKAN "Build the Vulkan backend" OFF)
option(SRF_BUILD_TOOLS "Build srf_compare, the backend comparison tool (engine/tools)" OFF)
set(GGML_METAL ${SRF_USE_METAL} CACHE BOOL "" FORCE)
set(GGML_VULKAN ${SRF_USE_VULKAN} CACHE BOOL "" FORCE)
set(GGML_METAL_EMBED_LIBRARY ${SRF_USE_METAL} CACHE BOOL "" FORCE)
set(GGML_ACCELERATE ${APPLE} CACHE BOOL "" FORCE)
set(GGML_OPENMP OFF CACHE BOOL "" FORCE)               # no libomp dependency in the app bundle
set(GGML_BACKEND_DL OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_TOOLS OFF CACHE BOOL "" FORCE)
add_subdirectory(${GGML_DIR} ${CMAKE_CURRENT_BINARY_DIR}/ggml EXCLUDE_FROM_ALL)

add_library(srf_dsp STATIC src/dsp.cpp src/synth_drums.cpp)
target_include_directories(srf_dsp PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src ${CMAKE_CURRENT_SOURCE_DIR}/include)
if(APPLE)
  target_link_libraries(srf_dsp PRIVATE "-framework Accelerate")
  target_compile_definitions(srf_dsp PRIVATE ACCELERATE_NEW_LAPACK)
endif()
if(MSVC AND CMAKE_SYSTEM_PROCESSOR MATCHES "^(AMD64|amd64|x86_64|x64)$" AND NOT CMAKE_GENERATOR_PLATFORM MATCHES "ARM")
  # Windows separation already checks AVX2/FMA. Keep independent mic/drum entry points at baseline.
  set_source_files_properties(src/dsp.cpp PROPERTIES COMPILE_OPTIONS "/arch:AVX2")
elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "^(AMD64|amd64|x86_64|x64)$" AND CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
  # Same intent as the MSVC flag above for gcc/clang x86-64 builds (mingw on Windows, Intel Macs).
  set_source_files_properties(src/dsp.cpp PROPERTIES COMPILE_OPTIONS "-mavx2;-mfma")
endif()

add_library(srf_net STATIC src/net.cpp)
target_include_directories(srf_net PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src)
target_link_libraries(srf_net PUBLIC ggml)
if(SRF_USE_METAL)
  target_compile_definitions(srf_net PUBLIC SRF_HAVE_METAL)
endif()
if(SRF_USE_VULKAN)
  target_compile_definitions(srf_net PUBLIC SRF_HAVE_VULKAN)
endif()

# SCNet uses Accelerate on Apple Silicon and portable FFT/GEMM on Windows x64.
option(SRF_SCNET_PORTABLE_MATH "Use the portable SCNet math backend on Apple too" OFF)
if(APPLE OR (WIN32 AND CMAKE_SIZEOF_VOID_P EQUAL 8 AND NOT CMAKE_GENERATOR_PLATFORM MATCHES "ARM"))
  add_library(srf_scnet STATIC src/scnet/scnet_net.cpp src/scnet/scnet_stream.cpp)
  target_include_directories(srf_scnet PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src)
  if(WIN32 OR SRF_SCNET_PORTABLE_MATH)
    include(FetchContent)
    FetchContent_Declare(scnet_eigen
      URL https://gitlab.com/libeigen/eigen/-/archive/3.4.0/eigen-3.4.0.tar.gz
      URL_HASH SHA256=8586084f71f9bde545ee7fa6d00288b264a2b7ac3607b974e54d13e7162c1c72
      SOURCE_SUBDIR headers-only)
    FetchContent_MakeAvailable(scnet_eigen)
    target_sources(srf_scnet PRIVATE src/scnet/portable_math.cpp)
    target_include_directories(srf_scnet SYSTEM PRIVATE ${scnet_eigen_SOURCE_DIR})
    target_compile_definitions(srf_scnet PRIVATE SCNET_PORTABLE_MATH EIGEN_MPL2_ONLY _USE_MATH_DEFINES)
    configure_file("${scnet_eigen_SOURCE_DIR}/COPYING.MPL2" "${CMAKE_BINARY_DIR}/SCNet-Eigen-LICENSE.txt" COPYONLY)
  else()
    target_link_libraries(srf_scnet PUBLIC "-framework Accelerate")
  endif()
  if(WIN32)
    # The official LP64 build dispatches SGEMM for the user's x64 CPU.
    FetchContent_Declare(scnet_blas
      URL https://github.com/OpenMathLib/OpenBLAS/releases/download/v0.3.30/OpenBLAS-0.3.30-x64.zip
      URL_HASH SHA256=8b04387766efc05c627e26d24797ec0d4ed4c105ec14fa7400aa84a02db22b66
      SOURCE_SUBDIR headers-only)
    FetchContent_MakeAvailable(scnet_blas)
    add_library(scnet_openblas SHARED IMPORTED GLOBAL)
    set_target_properties(scnet_openblas PROPERTIES
      IMPORTED_LOCATION "${scnet_blas_SOURCE_DIR}/bin/libopenblas.dll"
      IMPORTED_IMPLIB "${scnet_blas_SOURCE_DIR}/lib/libopenblas.lib"
      INTERFACE_INCLUDE_DIRECTORIES "${scnet_blas_SOURCE_DIR}/include")
    target_link_libraries(srf_scnet PRIVATE scnet_openblas)
    target_compile_definitions(srf_scnet PRIVATE SCNET_OPENBLAS)
    add_custom_command(TARGET srf_scnet POST_BUILD COMMAND ${CMAKE_COMMAND} -E copy_if_different
      "$<TARGET_FILE:scnet_openblas>" "$<TARGET_FILE_DIR:srf_scnet>")
  endif()
  if(MSVC)
    target_compile_options(srf_scnet PRIVATE /arch:AVX2 /bigobj /fp:fast)
  elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "^(AMD64|amd64|x86_64|x64)$" OR CMAKE_OSX_ARCHITECTURES STREQUAL "x86_64")
    target_compile_options(srf_scnet PRIVATE -mavx2 -mfma)
  endif()
endif()

add_library(srf_stream STATIC src/srf_stream.cpp src/connection_cue.cpp)
target_include_directories(srf_stream PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_link_libraries(srf_stream PUBLIC srf_net srf_dsp)
if(TARGET srf_scnet)
  target_link_libraries(srf_stream PUBLIC srf_scnet)
  target_compile_definitions(srf_stream PUBLIC SRF_HAVE_SCNET)
endif()

if(SRF_BUILD_TOOLS)
  add_executable(srf_compare tools/srf_compare.cpp)
  target_link_libraries(srf_compare PRIVATE srf_stream)
  enable_testing()
  find_package(Threads REQUIRED)
  add_executable(srf_fifo_test tools/srf_fifo_test.cpp)
  target_include_directories(srf_fifo_test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
  target_link_libraries(srf_fifo_test PRIVATE Threads::Threads)
  add_test(NAME srf_fifo_test COMMAND srf_fifo_test)
  add_executable(srf_connection_cue_test tools/srf_connection_cue_test.cpp)
  target_link_libraries(srf_connection_cue_test PRIVATE srf_stream)
  add_test(NAME srf_connection_cue_test COMMAND srf_connection_cue_test)
  add_executable(synth_drums_test tools/synth_drums_test.cpp)
  target_link_libraries(synth_drums_test PRIVATE srf_dsp)
  add_test(NAME synth_drums_test COMMAND synth_drums_test)
  if(SRF_USE_METAL)
    add_executable(srf_metal_time_mix_test tools/srf_metal_time_mix_test.cpp)
    target_link_libraries(srf_metal_time_mix_test PRIVATE ggml)
    add_test(NAME srf_metal_time_mix_test COMMAND srf_metal_time_mix_test)
    set_tests_properties(srf_metal_time_mix_test PROPERTIES SKIP_RETURN_CODE 77)
  endif()
  if(WIN32 AND TARGET srf_scnet)
    add_executable(scnet_model_bench tools/scnet_model_bench.cpp)
    target_link_libraries(scnet_model_bench PRIVATE srf_scnet)
    add_custom_command(TARGET scnet_model_bench POST_BUILD COMMAND ${CMAKE_COMMAND} -E copy_if_different
      "$<TARGET_FILE:scnet_openblas>" "$<TARGET_FILE_DIR:scnet_model_bench>")
  endif()
  if(TARGET srf_scnet)
    add_executable(scnet_abi_check tools/scnet_abi_check.cpp)
    target_link_libraries(scnet_abi_check PRIVATE srf_stream)
    if(MSVC AND SRF_USE_VULKAN)
      target_link_options(scnet_abi_check PRIVATE "/DELAYLOAD:vulkan-1.dll")
      target_link_libraries(scnet_abi_check PRIVATE delayimp)
    endif()
  endif()
endif()
