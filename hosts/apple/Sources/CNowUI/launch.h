#ifndef NOWUI_MACOS_LAUNCH_H
#define NOWUI_MACOS_LAUNCH_H
#ifdef __ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__
#include "../../../../crates/client/include/nowui_client.h"

/* 仅供宿主在持久化前同步比较。namespace_id 指向独立批准的 32 字节。
 * 借用条件同 nowui_client.h。成功只说明两个原件与这一步一致，不提供许可。 */
enum { NOWUI_MOUNTED = 1, NOWUI_DRAWN, NOWUI_AFTER_FRAME };
#ifdef __cplusplus
extern "C"
#endif
uint32_t nowui_macos_check_launch_step(
    const NowuiInstallation *, uint32_t size, const uint8_t *namespace_id,
    uint64_t serial, uint64_t window, uint64_t revision, uint32_t step,
    const uint8_t *previous, uint32_t previous_length,
    const uint8_t *next, uint32_t next_length);
#endif
#endif
