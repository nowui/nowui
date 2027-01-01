#ifndef NOWUI_CLIENT_H
#define NOWUI_CLIENT_H
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define NOWUI_VERSION 1u
#define NOWUI_MAX_BYTES 1048576u

/* 状态即诊断，无须释放。非 OK 时不得采用任何输出。 */
enum {
    NOWUI_OK, NOWUI_VERSION_ERROR, NOWUI_SIZE_ERROR, NOWUI_LIMIT,
    NOWUI_STALE, NOWUI_BUSY, NOWUI_CLOSED, NOWUI_EMPTY, NOWUI_ARGUMENT,
    NOWUI_THREAD, NOWUI_ENCODING, NOWUI_OFFSET, NOWUI_INTERNAL
};
enum {
    NOWUI_USED, NOWUI_DISCARDED, NOWUI_CANCELLED, NOWUI_REPLACED, NOWUI_ON_CLOSE
};

typedef struct NowuiProducer NowuiProducer;
typedef struct NowuiConsumer NowuiConsumer;
typedef struct { uint64_t window, generation; } NowuiTarget;
typedef struct {
    uint32_t version, size;
    NowuiTarget target;
    uint32_t slots, bytes;
} NowuiConfig;
typedef struct {
    NowuiTarget target;
    uint64_t source, mount, motion;
    int64_t micros;
} NowuiMessage;
typedef struct {
    NowuiTarget target;
    uint64_t sequence;
    uint32_t end;
} NowuiReturn;

/* 两个端点各自串行调用，可在不同线程并发。窗口代次不可复用。
 * 除端点外，指针只借至返回，须对齐、有效且互不重叠。输入只读。
 * 仅长度为零时字节指针可为空。不得复制端点所有权或在销毁后调用。
 *
 * 创建线程持有生产端并执行全部生产端操作，负责取消与释放。
 * 三个 size 依次为调用方 Config、Message、Return 的 sizeof。
 * slots 为 1..256，bytes 为 1..NOWUI_MAX_BYTES，含未回收的原件。 */
uint32_t nowui_open(const NowuiConfig *config, uint32_t config_size,
                    uint32_t message_size, uint32_t return_size,
                    NowuiProducer **producer, NowuiConsumer **consumer);

/* post 复制指定长度的二进制。成功时消费者取得一次使用权。
 * motion=0 禁止合并。非零仅合并相邻同源同挂载同流的未读位移。
 * replaced 非零表示该序号已在本次调用归还，之后不再出现在 reclaim。 */
uint32_t nowui_post(const NowuiProducer *, const NowuiMessage *, const uint8_t *data,
                    uint32_t length, uint64_t *sequence, uint64_t *replaced);
uint32_t nowui_cancel(const NowuiProducer *, NowuiTarget, uint64_t sequence);
uint32_t nowui_close(const NowuiProducer *);
uint32_t nowui_reclaim(const NowuiProducer *, NowuiReturn *items, uint32_t capacity,
                       uint32_t *count, uint32_t *remaining);

/* 首次通过参数校验的 take 绑定消费线程。capacity 至少为 config.bytes。
 * 复制完成即结算原件，USED 仅证明取走。采用前仍须核验展示期与挂载。
 * 关窗、取消或丢弃后不得使用输出。消费线程 detach 后端点失效。
 * 未开始消费时，接手该端点的线程可直接 detach。 */
uint32_t nowui_take(NowuiConsumer *, NowuiMessage *, uint8_t *data,
                    uint32_t capacity, uint32_t *length, uint64_t *sequence);
uint32_t nowui_detach(NowuiConsumer *);

/* 先 close、停止消费并 detach。reclaim 容量至少为 config.slots，
 * 逐件核对直至 remaining 为零。宿主释放控件后方可销毁生产端。 */
uint32_t nowui_destroy(NowuiProducer *);

/* 任意线程同步查询，不留引用。输入为 UTF-8，选区为有方向的 UTF-16
 * 位置，输出为原串字节偏移。只核标量边界，字素与组字由宿主判断。 */
uint32_t nowui_selection(uint32_t version, const uint8_t *data, uint32_t length,
                         uint32_t anchor, uint32_t focus,
                         uint32_t *anchor_byte, uint32_t *focus_byte);

#ifdef __cplusplus
}
#endif
#endif
