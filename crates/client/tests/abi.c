// 编译静态库后从 C 实际调用，验证头文件与 Rust 同版。
// cargo rustc --locked -p nowui-client --lib --crate-type staticlib
// cc -std=c11 crates/client/tests/abi.c target/debug/libnowui_client.a -o target/debug/check-abi
#include "../include/nowui_client.h"
#include <assert.h>
#include <string.h>

#if defined(__ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__)
static void route_wait(void) {
    NowuiProducer *p;
    NowuiConsumer *c;
    NowuiConfig cfg = {NOWUI_VERSION, sizeof(cfg), {8, 7}, 1, 1};
    NowuiMessage msg = {cfg.target, 41, 12, 0, 1}, received;
    NowuiRouteFrame f = {.target = cfg.target, .source = 81, .display = 3, .mount = msg.mount,
                         .revision = 5, .navigation = 41, .destination = 52, .finish_route = 62};
    NowuiReturn item;
    uint64_t sequence, replaced;
    uint32_t n, left, result = 99;
    uint8_t byte;
    assert(!nowui_open(&cfg, sizeof(cfg), sizeof(msg), sizeof(item), &p, &c));
    assert(!nowui_post(p, &msg, NULL, 0, &f.action, &replaced));
    assert(nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_BEGIN, &result) == NOWUI_STALE && result == 99);
    assert(!nowui_take(c, &received, &byte, 1, &n, &sequence) && sequence == f.action);
    assert(!nowui_reclaim(p, &item, 1, &n, &left) && item.end == NOWUI_USED);
    assert(!nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_BEGIN, &result) && result == NOWUI_ROUTE_NONE);
    f.entry = 17;
    f.shown = 8;
    assert(!nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_SHOW, &result));
    msg.source = f.finish_route;
    assert(!nowui_post(p, &msg, NULL, 0, &f.finish, &replaced));
    assert(!nowui_take(c, &received, &byte, 1, &n, &sequence) && sequence == f.finish);
    assert(!nowui_reclaim(p, &item, 1, &n, &left) && item.end == NOWUI_USED);
    assert(!nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_FINISH, &result));
    assert(nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_TAKE, &result) == NOWUI_STALE);
    f.returned = f.display;
    assert(nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_SETTLE, &result) == NOWUI_STALE);
    f.returned = 13;
    assert(!nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_SETTLE, &result) && result == NOWUI_ROUTE_NONE);
    assert(nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_SETTLE, &result) == NOWUI_STALE);
    NowuiRouteFrame other = f;
    other.revision++;
    assert(nowui_route_step(p, &other, sizeof(other), NOWUI_ROUTE_TAKE, &result) == NOWUI_STALE);
    assert(!nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_TAKE, &result) && result == NOWUI_ROUTE_CONFIRMED);
    assert(nowui_route_step(p, &f, sizeof(f), NOWUI_ROUTE_TAKE, &result) == NOWUI_STALE);
    assert(!nowui_close(p) && !nowui_detach(c) && !nowui_destroy(p));
}
#endif

int main(void) {
    const uint8_t bytes[] = {0, 0xf0, 0x9f, 0x8c, 0xbf};
    NowuiState *state = NULL;
    NowuiStateFrame frame = {0};
    assert(nowui_state_open(&frame, sizeof(frame) - 1, NULL, 0, NULL, 0, &state) == NOWUI_SIZE_ERROR);
    assert(nowui_state_open(&frame, sizeof(frame), NULL, 0, NULL, 0, &state) == NOWUI_VERSION_ERROR);
    frame.installation.version = NOWUI_VERSION;
    frame.installation.size = sizeof(frame.installation);
    frame.installation.generation = 1;
    frame.installation.target = NOWUI_MACOS;
    assert(nowui_state_open(&frame, sizeof(frame), bytes, sizeof(bytes), NULL, 0, &state) == NOWUI_UNVERIFIED);
    assert(!state);

    NowuiImageApproval permit = {0};
    assert(nowui_check_image(&frame.installation, sizeof(frame.installation), bytes, sizeof(bytes),
                             NULL, 0, &permit, sizeof(permit), sizeof(NowuiImageMember) - 1) == NOWUI_SIZE_ERROR);
    assert(nowui_check_image(&frame.installation, sizeof(frame.installation), bytes, sizeof(bytes),
                             NULL, 0, &permit, sizeof(permit), sizeof(NowuiImageMember)) == NOWUI_STALE);
    permit.approved = frame.installation;
    assert(nowui_check_image(&frame.installation, sizeof(frame.installation), bytes, sizeof(bytes),
                             NULL, 0, &permit, sizeof(permit), sizeof(NowuiImageMember)) == NOWUI_ARGUMENT);

    NowuiListRow row = {0};
    uint32_t rows = 42;
    assert(nowui_list_index(&frame.installation, sizeof(frame.installation), bytes, sizeof(bytes),
                            NULL, 0, &row, sizeof(row) - 1, 1, &rows) == NOWUI_SIZE_ERROR);
    assert(nowui_list_index(&frame.installation, sizeof(frame.installation), bytes, sizeof(bytes),
                            NULL, 0, &row, sizeof(row), 1, &rows) == NOWUI_UNVERIFIED);
    assert(rows == 42 && row.reference == 0);

    const uint8_t instant[] = "2024-02-29T23:59:59.123456Z";
    const uint8_t invalid[] = "2023-02-29T23:59:59.123456Z";
    const uint8_t millis[] = "2024-02-29T23:59:59.123Z";
    assert(nowui_check_instant(instant, sizeof(instant) - 1) == NOWUI_OK);
    assert(nowui_check_instant(invalid, sizeof(invalid) - 1) == NOWUI_ENCODING);
    assert(nowui_check_instant(millis, sizeof(millis) - 1) == NOWUI_ENCODING);
    assert(nowui_check_instant(instant, sizeof(instant)) == NOWUI_ENCODING);
    assert(nowui_check_instant(NULL, sizeof(instant) - 1) == NOWUI_ARGUMENT);

    uint32_t anchor, focus;
    assert(nowui_selection(NOWUI_VERSION, bytes, 5, 3, 1, &anchor, &focus) == NOWUI_OK);
    assert(anchor == 5 && focus == 1);
    assert(nowui_selection(NOWUI_VERSION, bytes, 5, 2, 1, &anchor, &focus) == NOWUI_OFFSET);
    assert(nowui_selection(NOWUI_VERSION, bytes, 4, 1, 0, &anchor, &focus) == NOWUI_ENCODING);

    NowuiProducer *producer;
    NowuiConsumer *consumer;
    NowuiConfig cfg = {NOWUI_VERSION, sizeof(cfg), {1, 1}, 2, 10};
    NowuiMessage msg = {cfg.target, 1, 1, 0, INT64_C(9007199254740993)};
    NowuiReturn items[2];
    assert(nowui_open(&cfg, sizeof(cfg), sizeof(msg) - 1, sizeof(items[0]),
                      &producer, &consumer) == NOWUI_SIZE_ERROR);
    assert(nowui_open(&cfg, sizeof(cfg), sizeof(msg), sizeof(items[0]),
                      &producer, &consumer) == NOWUI_OK);
    NowuiInputIndex index = {.state = 42};
    NowuiTarget stale = {cfg.target.window, cfg.target.generation + 1};
    assert(nowui_input_index(producer, stale, &frame.installation, sizeof(frame.installation),
                             bytes, sizeof(bytes), NULL, 0, &index, sizeof(index)) == NOWUI_STALE);
    assert(nowui_input_index(producer, cfg.target, &frame.installation, sizeof(frame.installation),
                             bytes, sizeof(bytes), NULL, 0, &index, sizeof(index) - 1) == NOWUI_SIZE_ERROR);
    assert(nowui_input_index(producer, cfg.target, &frame.installation, sizeof(frame.installation),
                             bytes, sizeof(bytes), NULL, 0, &index, sizeof(index)) == NOWUI_UNVERIFIED);
#if defined(__ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__)
    route_wait();
    _Static_assert(sizeof(NowuiNavigationIndex) == 56 && _Alignof(NowuiNavigationIndex) == 4,
                   "navigation index layout");
    _Static_assert(sizeof(NowuiRouteResultIndex) == 120 && _Alignof(NowuiRouteResultIndex) == 4,
                   "route result index layout");
    NowuiNavigationIndex navigation = {.read = 42};
    NowuiRouteResultIndex result = {.state = 42, .finish_argument = 17};
    NowuiRouteResultIndex unchanged = result;
    assert(nowui_navigation_index(producer, cfg.target, &frame.installation, sizeof(frame.installation),
                                  bytes, sizeof(bytes), NULL, 0, NULL, 0, &navigation, sizeof(result)) == NOWUI_SIZE_ERROR);
    assert(nowui_route_result_index(producer, cfg.target, &frame.installation, sizeof(frame.installation),
                                    bytes, sizeof(bytes), NULL, 0, NULL, 0, &result, sizeof(navigation)) == NOWUI_SIZE_ERROR);
    assert(nowui_route_result_index(producer, stale, &frame.installation, sizeof(frame.installation),
                                    bytes, sizeof(bytes), NULL, 0, NULL, 0, &result, sizeof(result)) == NOWUI_STALE);
    assert(nowui_route_result_index(producer, cfg.target, &frame.installation, sizeof(frame.installation),
                                    bytes, sizeof(bytes), NULL, 0, NULL, 0, &result, sizeof(result)) == NOWUI_UNVERIFIED);
    assert(navigation.read == 42 && !memcmp(&unchanged, &result, sizeof(result)));
    NowuiDialogIndex dialog = {.installation = frame.installation, .target = stale,
                               .display = 1, .mount = 1, .confirm = 42};
    assert(nowui_dialog_index(producer, &dialog, sizeof(dialog), bytes, sizeof(bytes), NULL, 0) == NOWUI_STALE);
    dialog.target = cfg.target;
    uint8_t original[sizeof(dialog)];
    memcpy(original, &dialog, sizeof(dialog));
    assert(nowui_dialog_index(producer, &dialog, sizeof(dialog) - 1, bytes, sizeof(bytes), NULL, 0) == NOWUI_SIZE_ERROR);
    assert(nowui_dialog_index(producer, &dialog, sizeof(dialog), bytes, sizeof(bytes), NULL, 0) == NOWUI_UNVERIFIED);
    assert(!memcmp(original, &dialog, sizeof(dialog)));
    NowuiPickerIndex picker = {.installation = frame.installation, .target = cfg.target, .display = 1};
    assert(nowui_picker_index(producer, &picker, sizeof(picker), bytes, sizeof(bytes), NULL, 0) == NOWUI_STALE);
    picker.mount = 1;
    assert(nowui_picker_index(producer, &picker, sizeof(picker), bytes, sizeof(bytes), NULL, 0) == NOWUI_UNVERIFIED);
    assert(picker.kind == 0 && picker.initial.reference == 0 && picker.label.reference == 0);
    assert(nowui_check_picker_value(NOWUI_DATE_ONLY, instant, 10) == NOWUI_OK);
    assert(nowui_check_picker_value(NOWUI_DATE_ONLY, invalid, 10) == NOWUI_ENCODING);
    assert(nowui_check_picker_value(NOWUI_TIME_ONLY, instant + 11, 15) == NOWUI_OK);
    assert(nowui_check_picker_value(NOWUI_TIME_ONLY, instant + 11, 12) == NOWUI_ENCODING);
    assert(nowui_check_picker_value(NOWUI_DATE_ONLY, instant + 11, 15) == NOWUI_ENCODING);
    assert(nowui_check_picker_value(0, instant, 10) == NOWUI_ARGUMENT);
#endif
    uint64_t id, replaced;
    assert(!nowui_post(producer, &msg, bytes, sizeof(bytes), &id, &replaced));
    assert(id == 1 && replaced == 0);
    assert(!nowui_post(producer, &msg, bytes, sizeof(bytes), &id, &replaced));
    assert(!nowui_cancel(producer, cfg.target, id));
    assert(nowui_cancel(producer, cfg.target, id) == NOWUI_STALE);
    uint8_t copy[10];
    uint32_t length, count, left;
    NowuiMessage out;
    assert(!nowui_take(consumer, &out, copy, sizeof(copy), &length, &id));
    assert(out.micros == msg.micros && id == 1);
    assert(length == sizeof(bytes) && !memcmp(copy, bytes, length));
    assert(!nowui_close(producer));
    assert(nowui_input_index(producer, cfg.target, &frame.installation, sizeof(frame.installation),
                             bytes, sizeof(bytes), NULL, 0, &index, sizeof(index)) == NOWUI_CLOSED);
    assert(index.state == 42);
    assert(nowui_destroy(producer) == NOWUI_BUSY);
    assert(!nowui_detach(consumer));
    assert(!nowui_reclaim(producer, items, 2, &count, &left));
    assert(count == 2 && left == 0);
    assert(items[0].sequence == 1 && items[0].end == NOWUI_USED);
    assert(items[1].sequence == 2 && items[1].end == NOWUI_CANCELLED);
    assert(!nowui_destroy(producer));
}
