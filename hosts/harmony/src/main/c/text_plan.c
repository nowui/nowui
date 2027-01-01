#include <node_api.h>
#include <stdlib.h>
#include <string.h>
#include "nowui_client.h"

static bool bytes(napi_env env, napi_value value, void **data, size_t *size) {
    napi_typedarray_type type;
    napi_value buffer;
    bool ordinary;
    return napi_get_typedarray_info(env, value, &type, size, data, &buffer, NULL) == napi_ok &&
        type == napi_uint8_array && *data && *size && *size <= NOWUI_MAX_BYTES &&
        napi_is_arraybuffer(env, buffer, &ordinary) == napi_ok && ordinary;
}

static bool identifier(napi_env env, napi_value value, uint8_t out[64]) {
    size_t length;
    char raw[65];
    if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok || length != 64 ||
        napi_get_value_string_utf8(env, value, raw, sizeof raw, &length) != napi_ok || length != 64)
        return false;
    memcpy(out, raw, 64);
    return true;
}

typedef struct {
    NowuiLabel labels[NOWUI_MAX_LABELS];
    uint8_t text[NOWUI_MAX_TEXT_BYTES];
    // 非空字符串按偏移只解码一次。0 留给尚未出现的偏移。
    uint16_t first[NOWUI_MAX_TEXT_BYTES];
    napi_value strings[NOWUI_MAX_LABELS];
} Output;

static bool append(napi_env env, napi_value array, Output *out, uint32_t i) {
    NowuiLabel label = out->labels[i];
    if (!label.reference || !label.length || label.offset >= NOWUI_MAX_TEXT_BYTES ||
        label.length > NOWUI_MAX_TEXT_BYTES - label.offset) return false;
    uint16_t *at = &out->first[label.offset];
    if (!*at) {
        if (napi_create_string_utf8(env, (const char *)out->text + label.offset,
                                    label.length, &out->strings[i]) != napi_ok) return false;
        *at = (uint16_t)(i + 1);
    }
    napi_value object, reference;
    return napi_create_object(env, &object) == napi_ok &&
        napi_create_uint32(env, label.reference, &reference) == napi_ok &&
        napi_set_named_property(env, object, "reference", reference) == napi_ok &&
        napi_set_named_property(env, object, "value", out->strings[*at - 1]) == napi_ok &&
        napi_object_freeze(env, object) == napi_ok &&
        napi_set_element(env, array, i, object) == napi_ok;
}

static napi_value read_page(napi_env env, napi_callback_info info, bool input) {
    napi_value args[8], array;
    size_t argc = 8, d, m, p;
    bool exact;
    void *digest, *manifest, *page;
    NowuiInstallation record = {
        .version = NOWUI_VERSION, .size = sizeof(record), .target = NOWUI_HARMONYOS
    };
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 7 ||
        napi_get_value_bigint_uint64(env, args[0], &record.generation, &exact) != napi_ok ||
        !exact || !record.generation || !bytes(env, args[1], &digest, &d) ||
        d != sizeof record.manifest_sha256 || !identifier(env, args[2], record.build_id) ||
        !identifier(env, args[3], record.sdk_abi) || !identifier(env, args[4], record.theme) ||
        !bytes(env, args[5], &manifest, &m) || !bytes(env, args[6], &page, &p)) goto fail;

    memcpy(record.manifest_sha256, digest, d);
    if (input) {
        NowuiInputIndex index;
        if (m > 16384 || p > 65536 ||
            nowui_scene_input_index(&record, record.size, manifest, (uint32_t)m, page, (uint32_t)p,
                                    &index, sizeof index) != NOWUI_OK ||
            index.initial.length || !index.label.length || index.label.offset >= p ||
            index.label.length > p - index.label.offset) goto fail;
        napi_value value, field, echo, label;
        if (napi_create_object(env, &value) != napi_ok ||
            napi_create_uint32(env, index.input, &field) != napi_ok ||
            napi_create_uint32(env, index.echo, &echo) != napi_ok ||
            napi_create_string_utf8(env, (const char *)page + index.label.offset,
                                     index.label.length, &label) != napi_ok ||
            napi_set_named_property(env, value, "input", field) != napi_ok ||
            napi_set_named_property(env, value, "echo", echo) != napi_ok ||
            napi_set_named_property(env, value, "label", label) != napi_ok ||
            napi_object_freeze(env, value) != napi_ok) goto fail;
        return value;
    }
    NowuiTexts *texts = NULL;
    if (nowui_admit_texts(&record, record.size, manifest, (uint32_t)m, page, (uint32_t)p,
                          &texts) != NOWUI_OK) goto fail;
    Output *out = calloc(1, sizeof *out);
    uint32_t count = 0;
    bool ok = out && nowui_read_texts(texts, &record, record.size, 1, out->labels,
        NOWUI_MAX_LABELS, &count, out->text, NOWUI_MAX_TEXT_BYTES) == NOWUI_OK;
    uint32_t released = nowui_release_texts(texts);
    ok = ok && released == NOWUI_OK && count && count <= NOWUI_MAX_LABELS &&
        napi_create_array_with_length(env, count, &array) == napi_ok;
    for (uint32_t i = 0; ok && i < count; ++i) ok = append(env, array, out, i);
    free(out);
    if (ok) return array;
fail:
    napi_throw_error(env, NULL, input ? "Input admission failed" : "Static text admission failed");
    return NULL;
}

static napi_value read_texts(napi_env env, napi_callback_info info) {
    return read_page(env, info, false);
}

static napi_value read_input(napi_env env, napi_callback_info info) {
    return read_page(env, info, true);
}

static napi_value read_instant(napi_env env, napi_callback_info info) {
    napi_value args[2], buffer, result;
    napi_typedarray_type type;
    size_t argc = 2, length;
    void *data;
    bool ordinary;
    uint8_t utc[27];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc == 1 &&
        napi_get_typedarray_info(env, args[0], &type, &length, &data, &buffer, NULL) == napi_ok &&
        type == napi_uint8_array && data && length == sizeof utc &&
        napi_is_arraybuffer(env, buffer, &ordinary) == napi_ok && ordinary) {
        // 只把本次核过的原字节交为不可变字符串，不保留调用方的视图。
        memcpy(utc, data, sizeof utc);
        if (nowui_check_instant(utc, sizeof utc) == NOWUI_OK) {
            return napi_create_string_utf8(env, (const char *)utc, sizeof utc, &result) == napi_ok
                ? result : NULL;
        }
    }
    return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
}

static napi_value init(napi_env env, napi_value exports) {
    const napi_property_descriptor methods[] = {
        {.utf8name = "readTexts", .method = read_texts, .attributes = napi_default},
        {.utf8name = "readInput", .method = read_input, .attributes = napi_default},
        {.utf8name = "readInstant", .method = read_instant, .attributes = napi_default}
    };
    return napi_define_properties(env, exports, sizeof methods / sizeof methods[0], methods) == napi_ok
        ? exports : NULL;
}

NAPI_MODULE(nowui_harmony, init)
