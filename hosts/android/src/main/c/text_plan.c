#include <jni.h>
#include <stdlib.h>
#include "nowui_client.h"

static int copy(JNIEnv *env, jbyteArray src, uint8_t *out, jsize length) {
    if (!src || (*env)->GetArrayLength(env, src) != length) return 0;
    (*env)->GetByteArrayRegion(env, src, 0, length, (jbyte *)out);
    return !(*env)->ExceptionCheck(env);
}

static int installed(JNIEnv *env, NowuiInstallation *record, jlong generation,
        jbyteArray digest, jbyteArray build, jbyteArray abi, jbyteArray theme) {
    if (generation <= 0) return 0;
    *record = (NowuiInstallation){
        .version = NOWUI_VERSION, .size = sizeof(*record),
        .target = NOWUI_ANDROID, .generation = (uint64_t)generation
    };
    return copy(env, digest, record->manifest_sha256, sizeof(record->manifest_sha256)) &&
           copy(env, build, record->build_id, sizeof(record->build_id)) &&
           copy(env, abi, record->sdk_abi, sizeof(record->sdk_abi)) &&
           copy(env, theme, record->theme, sizeof(record->theme));
}

/* 成功返回条数，失败返回负的 C 状态码。避免用 JNI 修改版 UTF-8 传正文。 */
JNIEXPORT jint JNICALL Java_nowui_android_TextReader_read(
    JNIEnv *env, jobject self, jlong generation, jbyteArray digest, jbyteArray build,
    jbyteArray abi, jbyteArray theme, jbyteArray manifest, jbyteArray page,
    jintArray labels, jbyteArray bytes) {
    (void)self;
    if (!manifest || !page || !labels || !bytes) return -NOWUI_ARGUMENT;
    if ((*env)->GetArrayLength(env, labels) != 3 * NOWUI_MAX_LABELS ||
        (*env)->GetArrayLength(env, bytes) != NOWUI_MAX_TEXT_BYTES) return -NOWUI_SIZE_ERROR;

    NowuiInstallation record;
    if (!installed(env, &record, generation, digest, build, abi, theme)) return -NOWUI_ARGUMENT;
    uint32_t m = (*env)->GetArrayLength(env, manifest);
    uint32_t p = (*env)->GetArrayLength(env, page);
    if (!m || !p || m > NOWUI_MAX_BYTES || p > NOWUI_MAX_BYTES) return -NOWUI_LIMIT;
    uint8_t *input = malloc(m + p);
    if (!input) return -NOWUI_INTERNAL;
    NowuiTexts *texts = NULL;
    uint32_t status = NOWUI_ARGUMENT;
    if (copy(env, manifest, input, m) && copy(env, page, input + m, p)) {
        status = nowui_admit_texts(&record, record.size, input, m, input + m, p, &texts);
    }
    free(input);
    if (status != NOWUI_OK) return -(jint)status;

    NowuiLabel refs[NOWUI_MAX_LABELS];
    uint8_t *utf8 = malloc(NOWUI_MAX_TEXT_BYTES);
    uint32_t count = 0;
    status = utf8 ? nowui_read_texts(texts, &record, record.size, 1, refs, NOWUI_MAX_LABELS,
                                    &count, utf8, NOWUI_MAX_TEXT_BYTES) : NOWUI_INTERNAL;
    uint32_t released = nowui_release_texts(texts);
    if (released != NOWUI_OK) status = released;
    if (status == NOWUI_OK) {
        jint positions[3 * NOWUI_MAX_LABELS];
        uint32_t used = 0;
        for (uint32_t i = 0; i < count; ++i) {
            positions[3 * i] = refs[i].reference;
            positions[3 * i + 1] = refs[i].offset;
            positions[3 * i + 2] = refs[i].length;
            uint32_t end = refs[i].offset + refs[i].length;
            if (end > used) used = end;
        }
        (*env)->SetIntArrayRegion(env, labels, 0, 3 * count, positions);
        if (!(*env)->ExceptionCheck(env)) {
            (*env)->SetByteArrayRegion(env, bytes, 0, used, (jbyte *)utf8);
        }
    }
    free(utf8);
    return status == NOWUI_OK ? (jint)count : -(jint)status;
}

JNIEXPORT jboolean JNICALL Java_nowui_android_InstantReader_check(
    JNIEnv *env, jobject self, jbyteArray source) {
    (void)self;
    uint8_t bytes[27];
    return copy(env, source, bytes, sizeof bytes) && nowui_check_instant(bytes, sizeof bytes) == NOWUI_OK
        ? JNI_TRUE : JNI_FALSE;
}

/* 两种静态绑定共用安装与快照检查。数值页没有回显正文。 */
static jint input_index(
    JNIEnv *env, int number, jlong generation, jbyteArray digest, jbyteArray build,
    jbyteArray abi, jbyteArray theme, jbyteArray manifest, jbyteArray page, jintArray index) {
    NowuiInstallation record;
    if (!manifest || !page || !index ||
        !installed(env, &record, generation, digest, build, abi, theme)) return NOWUI_ARGUMENT;
    if ((*env)->GetArrayLength(env, index) != (number ? 3 : 4)) return NOWUI_SIZE_ERROR;
    const jsize m = (*env)->GetArrayLength(env, manifest), p = (*env)->GetArrayLength(env, page);
    if (m <= 0 || m > 16384 || p <= 0 || p > 65536) return NOWUI_LIMIT;
    uint8_t *input = malloc(m + p);
    if (!input) return NOWUI_INTERNAL;
    if (!copy(env, manifest, input, m) || !copy(env, page, input + m, p)) {
        free(input);
        return NOWUI_ARGUMENT;
    }
    if (number) {
        NowuiNumberIndex row;
        uint32_t status = nowui_android_number_index(&record, record.size, input, m, input + m, p, &row, sizeof(row));
        free(input);
        if (status != NOWUI_OK) return (jint)status;
        const jint positions[] = {row.input, row.label.offset, row.label.length};
        (*env)->SetIntArrayRegion(env, index, 0, 3, positions);
        return NOWUI_OK;
    }
    NowuiInputIndex row;
    uint32_t status = nowui_scene_input_index(&record, record.size, input, m, input + m, p, &row, sizeof(row));
    free(input);
    if (status != NOWUI_OK) return (jint)status;
    if (row.initial.length != 0) return NOWUI_UNVERIFIED;
    const jint positions[] = {row.input, row.echo, row.label.offset, row.label.length};
    (*env)->SetIntArrayRegion(env, index, 0, 4, positions);
    return NOWUI_OK;
}

JNIEXPORT jint JNICALL Java_nowui_android_InputReader_index(
    JNIEnv *env, jobject self, jlong generation, jbyteArray digest, jbyteArray build,
    jbyteArray abi, jbyteArray theme, jbyteArray manifest, jbyteArray page, jintArray index) {
    (void)self;
    return input_index(env, 0, generation, digest, build, abi, theme, manifest, page, index);
}

JNIEXPORT jint JNICALL Java_nowui_android_InputReader_numberIndex(
    JNIEnv *env, jobject self, jlong generation, jbyteArray digest, jbyteArray build,
    jbyteArray abi, jbyteArray theme, jbyteArray manifest, jbyteArray page, jintArray index) {
    (void)self;
    return input_index(env, 1, generation, digest, build, abi, theme, manifest, page, index);
}

/* 正数为规范小数的 ASCII 长度，0 为清空，负数保留原草稿。 */
JNIEXPORT jint JNICALL Java_nowui_android_InputReader_numberValue(
    JNIEnv *env, jobject self, jstring text, jbyteArray output) {
    (void)self;
    if (!text || !output) return -4;
    jchar units[1024];
    jsize count = (*env)->GetStringLength(env, text);
    if (count > 1024) return -3;
    (*env)->GetStringRegion(env, text, 0, count, units);
    if ((*env)->ExceptionCheck(env)) return -4;
    NowuiNumberValue value;
    if (nowui_android_number_value(units, count, &value, sizeof(value)) != NOWUI_OK) return -4;
    switch (value.kind) {
        case NOWUI_NUMBER_CLEAR: return 0;
        case NOWUI_NUMBER_INCOMPLETE: return -1;
        case NOWUI_NUMBER_FORMAT: return -2;
        case NOWUI_NUMBER_LIMIT: return -3;
        case NOWUI_NUMBER_EXACT:
            if (!value.length || value.length > sizeof(value.bytes) ||
                value.length > (uint32_t)(*env)->GetArrayLength(env, output)) return -4;
            (*env)->SetByteArrayRegion(env, output, 0, (jsize)value.length, (const jbyte *)value.bytes);
            return (jint)value.length;
        default: return -4;
    }
}

/* 每个位置指向本次调用保留的页快照。没有原生跨帧指针。 */
JNIEXPORT jint JNICALL Java_nowui_android_ListReader_index(
    JNIEnv *env, jobject self, jlong generation, jbyteArray digest, jbyteArray build,
    jbyteArray abi, jbyteArray theme, jbyteArray manifest, jbyteArray page, jintArray index) {
    (void)self;
    NowuiInstallation record;
    if (!manifest || !page || !index ||
        !installed(env, &record, generation, digest, build, abi, theme)) return -NOWUI_ARGUMENT;
    const jsize m = (*env)->GetArrayLength(env, manifest), p = (*env)->GetArrayLength(env, page);
    const jsize n = (*env)->GetArrayLength(env, index);
    if (m <= 0 || m > 16384 || p <= 0 || p > 65536) return -NOWUI_LIMIT;
    enum { MAX_ROWS = 509, STRIDE = 5 };
    if (n <= 0 || n > MAX_ROWS * STRIDE || n % STRIDE != 0) return -NOWUI_SIZE_ERROR;
    uint8_t *input = malloc(m + p);
    if (!input) return -NOWUI_INTERNAL;
    NowuiListRow rows[MAX_ROWS];
    uint32_t count = 0, status = NOWUI_ARGUMENT;
    if (copy(env, manifest, input, m) && copy(env, page, input + m, p)) {
        status = nowui_list_index(&record, record.size, input, m, input + m, p, rows,
                                  sizeof(*rows), n / STRIDE, &count);
    }
    free(input);
    if (status != NOWUI_OK) return -(jint)status;
    if (!count || count > (uint32_t)n / STRIDE) return -NOWUI_SIZE_ERROR;
    jint *result = (*env)->GetIntArrayElements(env, index, NULL);
    if (!result) return -NOWUI_INTERNAL;
    for (uint32_t i = 0; i < count; ++i) {
        result[STRIDE * i] = rows[i].reference;
        result[STRIDE * i + 1] = rows[i].key_offset;
        result[STRIDE * i + 2] = rows[i].key_length;
        result[STRIDE * i + 3] = rows[i].text_offset;
        result[STRIDE * i + 4] = rows[i].text_length;
    }
    (*env)->ReleaseIntArrayElements(env, index, result, 0);
    return (jint)count;
}
