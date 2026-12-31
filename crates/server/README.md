# NowUI Server 联调入口

服务只监听本机回环地址。每次启动装入编译器产出的一份 ApiPlan 和服务端授予的权限，客户端不能提交计划、SQL 或授权范围。

## HTTP

- `POST /api/{operationId}`。路径参数为声明中 `@nowuiId` 的 UUID 字符串。请求头为 `Content-Type: application/json`、`Authorization: Bearer <token>`、`X-NowUI-Build: <编译产物标识>`。一次请求只调用一个操作。
- 请求体直接采用操作输入对象。键为字符串，`version` 与 `total` 为十进制字符串。页码从 1 开始，页长默认 20，最多 100。请求体最多 256 KiB，更新最多 100 项。未提供的列保持不变，显式 `null` 只写入可空列。
- 查询成功返回 200 和 `{"list":[...],"total":"3"}`，无输出的命令提交成功返回 204。服务端以 `X-NowUI-Trace` 响应头关联执行记录。
- 失败返回 JSON 对象，唯一字段为字符串 `code`。400 `INVALID_INPUT`，403 `FORBIDDEN`，409 `CONFLICT` 或 `BUILD_MISMATCH`，413 `LIMIT`，503 `OVERLOADED` 或 `COMMIT_UNKNOWN`，500 `EXECUTION_FAILED`。提交未知时不得重发。
- 执行记录从服务进程标准输出按 JSON Lines 读取。每条包含 `buildId`、`operationId`、`traceId`、`outcome`、`inputCount`、`sqlCount`、`statements`。每条语句包含 `kind`（`page` 或 `update`）、`columns`（模型字段名数组）、`inputIndexes`（原项下标，从 0 开始）、`matchedIndexes`（已按键和版本核验的原项下标）。`outcome` 为 `read`、`committed`、`rolledBack`、`rejected`、`unknown` 或 `failed`。语句命中与事务提交分开判断。统计范围是已向驱动发起的顶层业务 SQL，不含事务控制，不推断库内访问和网络往返。
