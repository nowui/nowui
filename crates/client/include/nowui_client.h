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
    NOWUI_THREAD, NOWUI_ENCODING, NOWUI_OFFSET, NOWUI_INTERNAL, NOWUI_UNVERIFIED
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

/* 任意线程同步核验 27 字节 YYYY-MM-DDTHH:mm:ss.ffffffZ，不留引用。
 * 长度或内容不符返回 NOWUI_ENCODING。业务瞬时值与消息的 micros 独立。 */
uint32_t nowui_check_instant(const uint8_t *data, uint32_t length);

/* 任意线程同步查询，不留引用。输入为 UTF-8，选区为有方向的 UTF-16
 * 位置，输出为原串字节偏移。只核标量边界，字素与组字由宿主判断。 */
uint32_t nowui_selection(uint32_t version, const uint8_t *data, uint32_t length,
                         uint32_t anchor, uint32_t focus,
                         uint32_t *anchor_byte, uint32_t *focus_byte);

/* 静态正文。所有调用在同一宿主线程串行完成，运行期间不回调宿主。
 * 每次取独立的当前安装记录，禁止从候选自报的字段构造批准。
 * manifest_sha256 为完整清单的二进制摘要。其余三个标识为 64 字节
 * 小写十六进制 ASCII。generation 非零且不可复用，target 为实际目标。 */
enum {
    NOWUI_MACOS = 1, NOWUI_WINDOWS, NOWUI_LINUX,
    NOWUI_IOS, NOWUI_ANDROID, NOWUI_HARMONYOS
};
typedef struct {
    uint32_t version, size, target;
    uint64_t generation;
    uint8_t manifest_sha256[32], build_id[64], sdk_abi[64], theme[64];
} NowuiInstallation;
typedef struct NowuiTexts NowuiTexts;
typedef struct { uint32_t reference, offset, length; } NowuiLabel;
#define NOWUI_MAX_LABELS 512u
#define NOWUI_MAX_TEXT_BYTES 49152u

/* size 均传 sizeof(NowuiInstallation)。仅支持整份计划恰有一个直接文本页。
 * 通过时持有已核页块的独立副本。失败时保留原安装，不产生新句柄。 */
uint32_t nowui_admit_texts(const NowuiInstallation *, uint32_t size,
                           const uint8_t *manifest, uint32_t manifest_length,
                           const uint8_t *page, uint32_t page_length, NowuiTexts **out);
/* page 取入口引用 1。输出按原序，offset 和 length 均为 utf8 内的字节单位。
 * 输出内存归调用方，容量不足时不输出部分内容。挂载前仍须核实当前安装和窗口。 */
uint32_t nowui_read_texts(const NowuiTexts *, const NowuiInstallation *, uint32_t size,
                          uint32_t page, NowuiLabel *labels, uint32_t capacity,
                          uint32_t *count, uint8_t *utf8, uint32_t bytes);
uint32_t nowui_release_texts(NowuiTexts *);

/* macOS 受信单图或独立图标页。调用方在同一有效期内借出独立的安装记录、整份批准和
 * 安装原件。任何线程同步核对，不反调、不保留指针。长度均指字节，字符串为
 * UTF-8，摘要为 32 字节原值。原件每份最多 NOWUI_MAX_BYTES，须经宿主另核
 * 离线格式、分发权限和解码能力。file 只做比对，不用于打开文件。
 * approved 为签发时绑定的安装，函数首参为独立重取的当前安装。不得从页块补齐。
 * 仅允许不可变输入相互重叠。没有回退时 fallback 为空指针。装饰图没有辅助名。
 * 三个 size 分别是安装、批准、成员结构的 sizeof。成功只用于本次挂载，
 * 每次绘制前仍须核对同一安装、许可及剩余额度。失败不得尝试备用图。 */
typedef struct {
    const uint8_t *name, *file, *original;
    uint32_t name_length, file_length, byte_length, directional;
    uint64_t width, height;
    uint8_t sha256[32];
} NowuiImageMember;
typedef struct {
    NowuiInstallation approved;
    const NowuiImageMember *source, *fallback;
    const uint8_t *label;
    uint32_t label_length, pixel_width, pixel_height;
    uint64_t approval, width, height, row_bytes, scratch_bytes;
    uint64_t original_bytes, source_pixels, decoded_bytes, peak_bytes;
    uint8_t archive_sha256[32], installed_sha256[32];
} NowuiImageApproval;
/* 普通图片专用。不得用该入口核准图标或掩码着色。 */
uint32_t nowui_check_image(const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    const NowuiImageApproval *, uint32_t approval_size, uint32_t member_size);

/* 仅供受信宿主持有本次独立单色边界掩码许可时调用。不得从页面或原图颜色推定。
 * fallback 必须为空指针。批准的 width、height 为独立核准的逻辑展示框，
 * 均为 1 到 2^53-1 的整数，不能从 source 固有尺寸推导。宿主另核实际布局和像素。
 * 仅允许当前主题的 boundary.base 和实际不透明 Page.surface，逐窗核对对比度和方向。
 * 只镜像 RTL 下的方向图标。缺证或失败不得改用普通图片入口。 */
uint32_t nowui_check_monochrome_icon(const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    const NowuiImageApproval *, uint32_t approval_size, uint32_t member_size);

/* macOS、Android 的单页静态列表索引。只读成功不代表平台已支持挂载。任意线程同步只读，无回调，不持有指针。
 * size 与 row_size 分别传入 NowuiInstallation、NowuiListRow 的 sizeof。
 * 输出为本次 page 内的 UTF-8 字节区间。调用方保留该页原件，不得换页复用索引。
 * 键只按原字节比较，禁止展示为正文、控件标识或辅助名称。挂载前再核当前安装。
 * 每次调用须独占输出，capacity 为行数，失败不得使用任何输出。 */
typedef struct {
    uint32_t reference, key_offset, key_length, text_offset, text_length;
} NowuiListRow;
uint32_t nowui_list_index(const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    NowuiListRow *rows, uint32_t row_size, uint32_t capacity, uint32_t *count);

/* iOS 固定索引专用。同步借用本次原件，调用方在挂载及使用前重核安装。
 * 两个 size 分别为段和行结构的 sizeof，容量按项计，均可用 NOWUI_MAX_LABELS。
 * 先核整页与两组容量，成功后按声明顺序输出。所有字符串均为原页的 UTF-8 字节范围。
 * value 在本索引内唯一，行键仅在直属列表内唯一，均按原字节比较。label 为段标题。
 * first_row 从 0 开始。空段保留标题。row_capacity 为 0 时 rows 可为空指针。 */
typedef struct {
    uint32_t reference, list_reference, value_offset, value_length;
    uint32_t label_offset, label_length, first_row, row_count;
} NowuiIndexSection;
uint32_t nowui_index_list(const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    NowuiIndexSection *sections, uint32_t section_size, uint32_t section_capacity, uint32_t *section_count,
    NowuiListRow *rows, uint32_t row_size, uint32_t row_capacity, uint32_t *row_count);

/* macOS 单个输入框与正文回显。仅原窗生产端创建线程同步调用。
 * state 为两处读取共用的状态，read 属于输入框，echo 属于正文。
 * initial 与 label 的字节区间指向本次不可变 page，初值可空，名称必须有内容。
 * size 和 index_size 分别为安装与输出结构的 sizeof。失败不写输出。
 * 宿主绑定原窗、展示及当前安装，挂载和交付前须再核。组字、选区归原控件。 */
typedef struct {
    uint32_t state, input, read, event, parameter, update, argument, echo;
    NowuiLabel initial, label;
} NowuiInputIndex;
uint32_t nowui_input_index(const NowuiProducer *, NowuiTarget target,
    const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    NowuiInputIndex *out, uint32_t index_size);

#if defined(__ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__)
/* macOS 单页受控弹窗。原窗生产端创建线程同步借用，不入队、不持有指针。
 * index 清零后填入当前受信 installation、target、非零 display 与 mount。
 * size 为整个 index 的 sizeof。失败不改写。五处文字指向本页内 UTF-8 区间。
 * 四个 *_ref 是展示初值、打开、确认关闭、取消关闭的原引用，值已核为 0、1、0、0。
 * event、confirm、cancel 只标识来源。宿主采用前须重核安装、原窗、展示与挂载。 */
typedef struct {
    NowuiInstallation installation;
    NowuiTarget target;
    uint64_t display, mount;
    uint32_t open, open_initial_ref, result, button, event, show, show_value_ref, read;
    uint32_t panel, open_read, confirm, update, finish, finish_value_ref;
    uint32_t cancel, dismiss, dismiss_value_ref;
    NowuiLabel initial, caption, title, body, value;
} NowuiDialogIndex;
uint32_t nowui_dialog_index(const NowuiProducer *, NowuiDialogIndex *index, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length, const uint8_t *page, uint32_t page_length);

/* macOS 单页独立选择器。原窗生产端创建线程同步读取，不入队、不持有指针。
 * index 清零后填入当前受信 installation、target、非零展示期 display 和挂载 mount。
 * size 为整个 index 的 sizeof。失败不改写。initial 和 label 分别为规范初值和
 * 原辅助名称在本次 page 内的 UTF-8 区间，同文仍有独立引用。kind 按下列常量取值，
 * 日期为 YYYY-MM-DD，钟点为 HH:mm:ss.ffffff。均不含时区。
 * 采用前宿主重核本次安装、窗口、展示期与挂载。event 仅指向来源，不授予动作。 */
enum { NOWUI_DATE_ONLY = 1, NOWUI_TIME_ONLY = 2 };
typedef struct {
    NowuiInstallation installation;
    NowuiTarget target;
    uint64_t display, mount;
    uint32_t kind, state, input, read, event;
    NowuiLabel initial, label;
} NowuiPickerIndex;
uint32_t nowui_picker_index(const NowuiProducer *, NowuiPickerIndex *index,
    uint32_t size, const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length);
/* 只校验所选域的完整规范原文。同步借用，不转换、不发送、不核准操作。 */
uint32_t nowui_check_picker_value(uint32_t kind, const uint8_t *data, uint32_t length);

/* macOS 只读双页索引。原窗生产端创建线程同步调用。size 和 index_size 分别传
 * 安装和输出结构的 sizeof。两块按清单顺序一次核验，失败不写输出，不留指针。
 * button 正文、argument 实参值（可空）指向 entry；parameter 参数名指向 detail，
 * 原实参名已核同。区间按 UTF-8 字节计。disabled、loading 为最终的 0/1。
 * navigation、destination、read 分别为导航、目标页、读取表达式的原引用。
 * 未授予动作或展示资格。使用前宿主须重核窗口、展示、挂载与当前受信安装。 */
typedef struct {
    NowuiLabel button, argument, parameter;
    uint32_t disabled, loading, navigation, destination, read;
} NowuiNavigationIndex;
uint32_t nowui_navigation_index(const NowuiProducer *, NowuiTarget target,
    const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *entry, uint32_t entry_length,
    const uint8_t *detail, uint32_t detail_length,
    NowuiNavigationIndex *out, uint32_t index_size);

/* macOS 结果导航静态索引。仅原窗生产端创建线程同步调用。size 和 index_size 分别传
 * 安装和输出结构的 sizeof。按清单页序借用输入至返回，失败不改输出，不入队。
 * initial、title 和 input 分别指向 entry 的初值、入口标题和目标按钮所显示的实参。
 * value 指向 detail 的返回值。按所属块的 UTF-8 字节取区间，初值和返回值均可为空。
 * 其余字段是各自的原引用。使用前重核安装、原窗、展示和挂载。读取不受理或交付结果。 */
typedef struct {
    NowuiLabel initial, title, input, value;
    uint32_t state, button, event, wait, navigation, argument;
    uint32_t confirmed, result_read, update, read, destination;
    uint32_t parameter, result_field, finish_button, display_read;
    uint32_t finish_event, finish, finish_argument;
} NowuiRouteResultIndex;
uint32_t nowui_route_result_index(const NowuiProducer *, NowuiTarget target,
    const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *entry, uint32_t entry_length,
    const uint8_t *detail, uint32_t detail_length,
    NowuiRouteResultIndex *out, uint32_t index_size);

/* macOS 每个原窗仅一项受检结果导航。生产端创建线程同步调用，指针只借到返回。
 * source 为来源条目，display 为发起展示代，revision 为独立核准的会话修订。
 * action、finish 分别取本窗本挂载刚实际取用的打开、确认序号。其余动态字段初始为零。
 * SHOW 在目标挂载后填入 entry、shown。FINISH 仅登记确认，预览取消不交接。
 * SETTLE 在实际退栈后填入原来源的新展示代 returned，打开失败时保持初始帧。
 * 下轮 TAKE 只消费一次。宿主重核安装、会话、原条目和展示后，只有 CONFIRMED
 * 可按同一索引写回。失效调用 DROP。size 传 sizeof，失败不改输出。 */
typedef struct {
    NowuiTarget target;
    uint64_t source, display, mount, revision, action;
    uint64_t entry, shown, finish, returned;
    uint32_t navigation, destination, finish_route;
} NowuiRouteFrame;
enum {
    NOWUI_ROUTE_BEGIN = 1, NOWUI_ROUTE_SHOW, NOWUI_ROUTE_FINISH,
    NOWUI_ROUTE_SETTLE, NOWUI_ROUTE_TAKE, NOWUI_ROUTE_DROP
};
enum { NOWUI_ROUTE_NONE, NOWUI_ROUTE_FAILED, NOWUI_ROUTE_CANCELLED, NOWUI_ROUTE_CONFIRMED };
uint32_t nowui_route_step(const NowuiProducer *, const NowuiRouteFrame *, uint32_t size,
    uint32_t step, uint32_t *outcome);

/* macOS 固定树。原窗生产端创建线程同步读取，不入队、不持有指针。
 * size、index_size、node_size 为各自结构的 sizeof。capacity 按节点数计，
 * 可用 NOWUI_MAX_LABELS。失败不写输出。label 为树引用及整树辅助名称。
 * nodes 按原前序含全部后代。根的 level 为 1，父项为前序路径上的上一层。
 * row 的原键只作树内身份，按 UTF-8 原字节核对，显示只取正文。所有区间均指向
 * 本次不可变 page。宿主在挂载和使用前重核原窗、当前安装和挂载，旧索引不可复用。 */
typedef struct { NowuiLabel label; uint32_t count; } NowuiTreeIndex;
typedef struct { NowuiListRow row; uint32_t level; } NowuiTreeNode;
uint32_t nowui_tree_index(const NowuiProducer *, NowuiTarget target,
    const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    NowuiTreeIndex *out, uint32_t index_size,
    NowuiTreeNode *nodes, uint32_t node_size, uint32_t capacity);

/* macOS 固定只读表格。原窗生产端创建线程同步调用，不入队、不持有指针。
 * size、index_size、row_size、label_size 为各自结构的 sizeof。容量按项计，
 * 两组均可用 NOWUI_MAX_LABELS。失败不写输出。区间为本次 page 的 UTF-8 字节。
 * C 列 R 行，rows[0..R) 的原键仅用于身份，按原字节比较，不作为显示或辅助名称。
 * labels 共 (R+1)*C 项。下标从 0 起，labels[c] 是表头，labels[(r+1)*C+c]
 * 是第 r 行第 c 列的正文，按原声明顺序。挂载和使用前宿主重核原窗与当前安装。 */
typedef struct { uint32_t reference, column_count, row_count; } NowuiTableIndex;
typedef struct { uint32_t reference, key_offset, key_length; } NowuiTableRow;
uint32_t nowui_table_index(const NowuiProducer *, NowuiTarget target,
    const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    NowuiTableIndex *out, uint32_t index_size,
    NowuiTableRow *rows, uint32_t row_size, uint32_t row_capacity,
    NowuiLabel *labels, uint32_t label_size, uint32_t label_capacity);

/* macOS 单字段文本表单。原窗生产端创建线程同步读取，不入队、不持有指针。
 * index 清零后填入当前受信 installation、target、非零展示期 display 及本窗不复用的
 * mount。size 为整个 index 的 sizeof。失败不改写。宿主在挂载和交付前重新核同
 * 安装、原窗和展示期。此调用不确认编辑或激活。
 * initial 为外部正文初值，draft 为字段初值，两者可空。所有区间均指向原 page
 * 的 UTF-8 字节。同文可共用区间，引用独立。无显式按钮时 column、button、
 * submit_type 和 title 全零。两种入口共用唯一 event。 */
typedef struct {
    NowuiInstallation installation;
    NowuiTarget target;
    uint64_t display, mount;
    uint32_t state, form, event, parameter, update, receiver, argument;
    uint32_t column, item, field, input, button, submit_type, echo;
    NowuiLabel initial, name, draft, label, title;
} NowuiTextFormIndex;
uint32_t nowui_text_form_index(const NowuiProducer *, NowuiTextFormIndex *index,
    uint32_t size, const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length);

/* macOS 单开关表单，入参与只读借用约定同上。draft_ref 指向布尔初值，
 * checked 仅为 0 或 1。切换 input 只改草稿，不能触发提交 event。
 * initial 为原正文。独立提交时按当次快照取 when_true 或 when_false，
 * 两者允许为空或同文，仍各自保留原引用。此调用不确认任何操作。 */
typedef struct {
    NowuiInstallation installation;
    NowuiTarget target;
    uint64_t display, mount;
    uint32_t state, form, event, parameter, update, receiver, argument;
    uint32_t column, item, field, input, button, submit_type, echo;
    NowuiLabel initial, name;
    uint32_t draft_ref, checked;
    NowuiLabel when_true, when_false, label, title;
} NowuiSwitchFormIndex;
uint32_t nowui_switch_form_index(const NowuiProducer *, NowuiSwitchFormIndex *index,
    uint32_t size, const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length);
#endif

#if defined(__ENVIRONMENT_IPHONE_OS_VERSION_MIN_REQUIRED__) || defined(__ANDROID__) || defined(__OHOS__) || defined(_WIN32)
/* 直接持有原窗口的宿主只读本端输入页。区间及借用规则同上。
 * 在所属 UI 线程调用，挂载、回显时另核原窗、控件与当前安装。 */
uint32_t nowui_scene_input_index(const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    NowuiInputIndex *out, uint32_t index_size);
#endif

#ifdef __ANDROID__
/* 独立数值页。借用和原窗核对同上。initial 只指 null 来源，event 是直接 setter。 */
typedef struct {
    uint32_t state, initial, input, read;
    NowuiLabel label;
    uint32_t event;
} NowuiNumberIndex;
uint32_t nowui_android_number_index(const NowuiInstallation *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length,
    NowuiNumberIndex *out, uint32_t index_size);

/* 只借入已确认的 UTF-16，count 为单元数，超过 1024 直接交 LIMIT，不读 units。
 * 只有 EXACT 返回规范 ASCII，长度为 length，不附终止符。CLEAR 表示 null。
 * 其余结果保留草稿，不更新状态。结构大小须匹配，失败不写输出。 */
enum {
    NOWUI_NUMBER_CLEAR, NOWUI_NUMBER_EXACT, NOWUI_NUMBER_INCOMPLETE,
    NOWUI_NUMBER_FORMAT, NOWUI_NUMBER_LIMIT
};
typedef struct {
    uint32_t kind, length;
    uint8_t bytes[1003];
} NowuiNumberValue;
uint32_t nowui_android_number_value(const uint16_t *units, uint32_t count,
    NowuiNumberValue *out, uint32_t value_size);
#endif

/* 仅 macOS 已核的状态单页。每展示独占，一次一帧，创建线程串行调用。
 * Frame 初次清零。指针只借到返回，须对齐、有效且互不重叠。每步核原窗当前安装与展示。
 * size 是 sizeof(NowuiStateFrame)。换安装、换展示须关闭。先 close 再 release，
 * 关闭即作废在途帧。释放前须确保不再调用，句柄所有权不可复制。
 */
typedef struct NowuiState NowuiState;
typedef struct {
    uint64_t environment;
    double width, height, first, last;
} NowuiMeasured;
typedef struct {
    NowuiInstallation installation;
    NowuiTarget target;
    uint64_t display, mount, environment, revision;
    uint32_t page, button, action, read;
    NowuiMessage message;
    uint64_t sequence;
    NowuiLabel text, title;
    double width, height, gap;
    NowuiMeasured measured_text, measured_button;
    double button_y;
    uint32_t text_changes, button_changes;
} NowuiStateFrame;
enum {
    NOWUI_REPLACE=1, NOWUI_CONTENT=2, NOWUI_PAINT=4, NOWUI_SEMANTICS=8,
    NOWUI_GEOMETRY=16, NOWUI_HIT=32, NOWUI_MEASURE=64, NOWUI_ACTION=128
};
uint32_t nowui_state_open(const NowuiStateFrame *, uint32_t size,
    const uint8_t *manifest,uint32_t manifest_length,
    const uint8_t *page,uint32_t page_length, NowuiState **out);
/* click=0 首挂或全量重建，revision=sequence=0，重建须用更高 mount。
 * click=1 使用按钮派发时已确认的原帧、按钮引用和实际 take 的 message、sequence。
 * 禁止取件时改用最新帧。已受理的事件即使拒交也不得重播。
 * capacity 至少 NOWUI_MAX_TEXT_BYTES。成功写新 revision、read/button/action、
 * text/title 和 UTF-8，offset 和 length 按字节计。 */
uint32_t nowui_state_begin(NowuiState *, NowuiStateFrame *, uint32_t size,
    uint32_t click, uint8_t *utf8, uint32_t capacity);
/* 仅补当前可用宽高、间隔与两项实测。正文 width 为实际排字宽度，按钮为 fittingSize 最小宽度。
 * 返回两项变化与按钮顶边。finish(1) 需传回未修改、已核应用的该帧。
 * 正文顶边及两项左边均为零，逻辑宽度为 width，高度各按 measured.height。 */
uint32_t nowui_state_propose(NowuiState *, NowuiStateFrame *, uint32_t size);
/* 拒交或取消传 0。仅在实际应用并复核后传 1，成功返回才可开放交互。 */
uint32_t nowui_state_finish(NowuiState *,const NowuiStateFrame *,uint32_t size,uint32_t applied);
uint32_t nowui_state_close(NowuiState *);
uint32_t nowui_state_release(NowuiState *);

#if defined(__ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__) || defined(__ENVIRONMENT_IPHONE_OS_VERSION_MIN_REQUIRED__)
/* macOS、iOS 单窗独立开关。只认本端安装。所有调用在原生产端线程同步完成，指针仅本次借用。
 * open 前将帧清零，填入当前安装、原窗、展示期 display 与本窗不复用的 mount。
 * 首帧和后续提案均须在实际应用并再次核实资格后 finish。size 为帧的 sizeof。
 * initial 和 disabled_ref 是来源引用，后者仅在省略时为 0。label 指向原页 UTF-8。
 * checked 和 disabled 只取 0 或 1。changes 沿用 NowuiStateFrame 的变化位。
 */
typedef struct NowuiSwitch NowuiSwitch;
typedef struct {
    NowuiInstallation installation;
    NowuiTarget target;
    uint64_t display, mount, revision;
    uint32_t state, initial, input, read, event, disabled_ref;
    NowuiLabel label;
    uint32_t checked, disabled, changes;
} NowuiSwitchFrame;
uint32_t nowui_switch_open(const NowuiProducer *, NowuiSwitchFrame *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length,
    const uint8_t *page, uint32_t page_length, NowuiSwitch **out);
/* 用户操作交派发时的原确认帧、已按序取用归还的原消息和序号，以及其唯一字节。
 * 静默回填交当前确认帧、空消息指针和序号 0。同值回填也会更新帧号。
 * 成功后原位返回待确认帧，不得在待确认期间再交动作。 */
uint32_t nowui_switch_propose(const NowuiProducer *, NowuiSwitch *, NowuiSwitchFrame *,
    uint32_t size, uint32_t checked, const NowuiMessage *, uint64_t sequence);
/* 传回未修改的提案，applied=1 确认，0 永久停用。失权、关窗或中断可直接
 * release 放弃在途提案。宿主先撤回事件再释放唯一句柄，释放后禁止再调用。 */
uint32_t nowui_switch_finish(const NowuiProducer *, NowuiSwitch *,
    const NowuiSwitchFrame *, uint32_t size, uint32_t applied);
uint32_t nowui_switch_release(NowuiSwitch *);

/* Apple 独立选择组。与开关同线程、同窗、同次展示和安装规则，另有独占句柄。
 * rows 借用原页键和选项名的字节范围，名称可重复，键按 UTF-8 原字节比较。
 * rows 和 marks 均按候选原序。rank 为 0 表示未选，正值为选中键在整组值中的
 * 一基次序。multiple 和 disabled 均为 0 或 1，changes 沿用状态帧变化位。 */
#define NOWUI_MAX_CHOICES 504u
typedef struct NowuiChoice NowuiChoice;
typedef struct {
    NowuiInstallation installation;
    NowuiTarget target;
    uint64_t display, mount, revision;
    uint32_t state, initial, input, read, event, disabled_ref;
    NowuiLabel label;
    uint32_t multiple, disabled, count;
} NowuiChoiceFrame;
typedef struct { uint32_t reference, rank, changes; } NowuiChoiceMark;
/* 清零帧并填 installation、target、display、mount。capacity 为两个数组各自的
 * 容量，成功写回 count 项，首次应用也须确认。size 等传对应结构的 sizeof。 */
uint32_t nowui_choice_open(const NowuiProducer *, NowuiChoiceFrame *, uint32_t size,
    const uint8_t *manifest, uint32_t manifest_length, const uint8_t *page, uint32_t page_length,
    NowuiListRow *rows, uint32_t row_size, NowuiChoiceMark *marks, uint32_t mark_size,
    uint32_t capacity, NowuiChoice **out);
/* 传回派发时的原确认帧和整组 marks，成功原位换成待确认提案。用户操作传本窗
 * 已取用归还的消息和原序号，source 是原选项引用，event 是整组处理器引用。
 * checked 为消息中唯一字节 0/1，fill 为空。静默回填用空消息指针，sequence 和
 * checked 置零，fill 传本次挂载中所有选中项的有序引用，length 为引用数。 */
uint32_t nowui_choice_propose(const NowuiProducer *, NowuiChoice *, NowuiChoiceFrame *, uint32_t size,
    const NowuiMessage *, uint64_t sequence, uint32_t checked, const uint32_t *fill, uint32_t length,
    NowuiChoiceMark *marks, uint32_t mark_size, uint32_t capacity);
/* 应用后核原资格和所有控件的身份、名称、禁用与绑定。传回原帧和 marks，checked
 * 按候选原序交实际选中位，每项一字节。仅整组确认成功后发布。拒交时 applied=0
 * 永久停用，亦可撤销动作后直接 release。count 为 0 时两个数组可为空指针。 */
uint32_t nowui_choice_finish(const NowuiProducer *, NowuiChoice *, const NowuiChoiceFrame *, uint32_t size,
    const NowuiChoiceMark *marks, uint32_t mark_size, const uint8_t *checked, uint32_t count, uint32_t applied);
uint32_t nowui_choice_release(NowuiChoice *);
#endif

#ifdef __cplusplus
}
#endif
#endif
