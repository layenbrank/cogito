# document · 文档与资产

资产（上传文件）元数据、文本抽取与切片。

## 数据所有权

| 表 | 说明 |
| --- | --- |
| `asset` | 上传资产元数据（对象存储键、摘要、类型、大小）。 |
| `chunk` | 文本切片（派生数据，无租户列，随 `asset` 生命周期）。 |

## 对外接口

- `asset`：资产词汇——`UploadStatus` / `Visibility` 与 `viewers` 列的编解码。这两个枚举既是
  库里的字面量、又是 openapi 里的枚举，所以契约直接引用这里的定义（没有第二份）。
- `validation`：资产规则的唯一实现——大小 / 分片边界、哈希、会话状态、上传与下载 ACL、
  秒传布局判定。身份一律收类型化的 `Uuid`，字符串解析留在边界层（那里才知道该回哪个业务码）。
- `persistence`：`asset` / `chunk` 的读写，事务由调用方提供（两张表都有行级策略：
  `asset` 按创建者/可见性，`chunk` 只跟着 `asset` 走）。并发 cancel 与 chunk 写入的竞态按
  **数据**判定（会话行还在不在），不嗅外键错误文本。
- `blob`：字节存储 `CasStore`——内容寻址（文件名即 SHA-256）、零拷贝复用、分片流式读取、
  整文件摘要校验。不认识 HTTP（返回裸 `Vec<u8>` 块），也不持数据库连接。
- `error`：`DocumentError`——只装调用方要区别对待的情形（400 / 403 / 404 / 500）。

### 为什么没有 `trait BlobStore`

端口只在**存在第二个实现**时才值得抽象。现在只有本地目录一种落地方式，唯一会变的「配置」是根目录，
那是构造参数而不是实现替换；异步 trait 还要 `dyn`/`async_trait` 才能装进 `app_data`，
为不存在的 S3/OSS 实现付这笔钱没有收益。真上对象存储时再引入 trait，届时调用点
（`CasStore` 的固有方法）一处处换成端口方法是机械改动。

文本抽取与切片属于 compute，cogito 只出资产正文。

## 边界约束

- 不依赖 HTTP 框架；multipart 解析属于 `cogito`。
- 不依赖 `cogito`（R1）；不 JOIN 其他 crate 的表。
- `chunk` 无租户列：任何查询必须由 `asset` 的租户范围驱动（见 `guide/database.md`）。
- 权限判断调用 `authz`（R3）。

## 迁移状态

- **已迁完**（P3b）：`asset`（词汇）/ `validation`（规则）/ `error` / `persistence`（落库）/
  `blob`（CAS 字节）都在本 crate；`src/services/upload` 只剩 HTTP 边界（路由、multipart、
  契约形状、进程级装配）。
- 有意留在 api 侧：`asset_to_r` / `prepare_response`（契约形状）、`safe_filename`
  （`Content-Disposition` 头）；`trait BlobStore` 刻意不做（见「为什么没有」）。
