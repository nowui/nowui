// 在 tsconfig 覆盖范围内，未被入口引用。这条错误不应出现在入口诊断中。
const unrelated: number = "unused"
