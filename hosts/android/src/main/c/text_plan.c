#include <jni.h>
#include <stdlib.h>
#include "nowui_client.h"

static int copy(JNIEnv *env, jbyteArray src, uint8_t *out, jsize length) {
    if (!src || (*env)->GetArrayLength(env, src) != length) return 0;
    (*env)->GetByteArrayRegion(env, src, 0, length, (jbyte *)out);
    return !(*env)->ExceptionCheck(env);
}

/* 成功返回条数，失败返回负的 C 状态码。避免用 JNI 修改版 UTF-8 传正文。 */
JNIEXPORT jint JNICALL Java_nowui_android_TextReader_read(
    JNIEnv *env, jobject self, jlong generation, jbyteArray digest, jbyteArray build,
    jbyteArray abi, jbyteArray theme, jbyteArray manifest, jbyteArray page,
    jintArray labels, jbyteArray bytes) {
    (void)self;
    if (generation <= 0 || !manifest || !page || !labels || !bytes) return -NOWUI_ARGUMENT;
    if ((*env)->GetArrayLength(env, labels) != 3 * NOWUI_MAX_LABELS ||
        (*env)->GetArrayLength(env, bytes) != NOWUI_MAX_TEXT_BYTES) return -NOWUI_SIZE_ERROR;

    NowuiInstallation record = {
        .version = NOWUI_VERSION, .size = sizeof(record),
        .target = NOWUI_ANDROID, .generation = (uint64_t)generation
    };
    if (!copy(env, digest, record.manifest_sha256, sizeof(record.manifest_sha256)) ||
        !copy(env, build, record.build_id, sizeof(record.build_id)) ||
        !copy(env, abi, record.sdk_abi, sizeof(record.sdk_abi)) ||
        !copy(env, theme, record.theme, sizeof(record.theme))) return -NOWUI_ARGUMENT;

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
