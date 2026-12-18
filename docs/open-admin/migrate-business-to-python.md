# 业务项目从 Java 后端迁移到 Python 后端指南

> 面向基于 open-admin Java 后端（Spring Boot + JPA）的业务项目，说明如何将后端逐步迁移到 `open-admin-py`（FastAPI + SQLAlchemy 2 + Pydantic v2），同时复用现有前端与部署链路。  
> 框架能力对照与已知差异见 [Python 兼容矩阵](../../python/docs/compat-matrix.md)，旧库数据迁移细节见 [Java → Python 数据迁移清单](../../python/docs/migration-from-java.md)，可运行示例见 [business-project](../../python/examples/business-project/)。

## 1. 适用前提

适合迁移的项目：

- 后端基于 open-admin Java 框架（使用 `BaseEntity`、`AjaxResult`、`@HasPermission`、`BaseJob`、`FileOperator` 等框架能力）
- 前端使用 `@jiangood/open-admin`（React + antd），希望保留现有页面与交互
- 低并发、单实例或可接受进程内调度的后台应用

需要提前接受的边界：

- Python 后端接口固定 `/api` 前缀，**没有 servlet `context-path`**
- 数据库只支持 **SQLite（默认）与 MySQL**；不支持 H2、PostgreSQL
- 定时任务使用 APScheduler（进程内调度），**不支持 Quartz 集群**；多实例部署需拆分单调度进程或加分布式锁
- 前后端统一为 `/api` 约定，Java 后端常见的 `/admin/**`、`/file/**` 路径需迁移
- Java 与 Python 不保证直接共用同一数据库表结构（框架表名接近但有差异），迁移后不能假设自动双向兼容

## 2. 推荐迁移顺序

整体采用「**先补框架能力 → 再逐个业务模块重写 → 快照双跑验证 → 停机切换**」的方式，不要在线上直接一次性替换。

1. **框架准备**：升级 `open-admin` 到支持 Python 后端的版本；如涉及框架能力缺口（如跨源 Cookie、CORS、文件关联等），先在框架仓库修改、测试并发布预览版
2. **业务工程骨架**：新建 Python 后端目录，接入 `open-admin-py`，迁移菜单、系统参数分组、数据模型与低风险模块
3. **前端适配**：升级 `@jiangood/open-admin`，把业务接口路径统一到 `/api`
4. **重业务模块迁移**：按依赖与复杂度逐个迁移（文件解析、外部抓取、长任务等）
5. **数据迁移脚本**：从旧库导出、转换字段并导入 SQLite/MySQL，做行数与抽样校验
6. **双跑与切换**：用旧库快照起 Python 实例，做完冒烟与差异对比后停机切换，保留旧镜像与数据备份用于回滚

## 3. 框架版本与依赖

Python 后端通过 PyPI 包 `open-admin-py` 引入，导入名为 `open_admin`；前端使用 npm 包 `@jiangood/open-admin`。两者版本与仓库版本保持对应：

| 发布类型 | Python `open-admin-py` | Maven / npm | 说明 |
|---|---|---|---|
| 正式版 `X.Y.Z` | `X.Y.Z` | `X.Y.Z` | 正式发布 |
| 预览版 `X.Y.Z-rcN` | `X.Y.ZrcN`（PEP 440） | `X.Y.Z-rcN` | npm 使用 `next` dist-tag |

安装命令示例：

```bash
# Python 后端
pip install open-admin-py
pip install 'open-admin-py[mysql,s3]'   # 需要 MySQL / S3 对象存储时

# 前端
npm install @jiangood/open-admin@next   # 预览版
npm install @jiangood/open-admin        # 正式版
```

使用时注意 Python 与前端版本对齐，业务项目可通过锁文件固定具体版本。

## 4. 后端工程接入

建议在业务仓库新增独立的 Python 后端目录（例如 `python/` 或 `server/`），与现有前端 `web/` 并列：

```text
my-project/
├── python/
│   ├── pyproject.toml
│   ├── resources/           # 非代码文件统一放这里
│   │   ├── application.yml
│   │   ├── application-{profile}.yml
│   │   └── menu-*.yml       # 业务菜单与权限码
│   ├── src/my_project/
│   │   ├── main.py          # 创建 FastAPI 应用
│   │   ├── models.py        # 业务表模型（继承 Base + AuditMixin）
│   │   ├── routers/         # 业务 APIRouter
│   │   ├── jobs.py          # 定时任务
│   │   └── config.py        # 业务配置分组
│   └── tests/
├── web/                     # 保留现有前端
└── client/                  # 如有 Tauri/移动客户端
```

入口示例：

```python
# my_project/main.py
import my_project.models  # noqa: F401  # 必须在 create_app 前导入，注册到 Base.metadata
import my_project.jobs    # noqa: F401  # 注册 @register_job 定时任务
from my_project.config import register_business_config
from my_project.routers import router as biz_router

from open_admin import Settings, create_app, get_settings


def build_app(settings: Settings | None = None):
    register_business_config()
    settings = settings or get_settings()
    app = create_app(settings)
    app.include_router(biz_router, prefix="/api")
    return app


app = build_app()
```

启动（在 `python/` 目录执行，框架自动读取 `resources/application.yml` 与 `resources/menu-*.yml`）：

```bash
export SYS_DATA_DIR=../data
uvicorn my_project.main:app --host 0.0.0.0 --port 8888
```

`create_app()` 自动完成建表、写入种子数据、注册内置定时任务并挂载 `/api` 静态资源；业务路由通过 `app.include_router(router, prefix="/api")` 追加，会自动排在 `/api` 静态资源之前。

### 4.1 数据模型

- Java `BaseEntity` → Python `Base` + `AuditMixin`（提供 `id`、`create_time`/`createTime` 对应字段、`create_user`、`update_time`、`update_user`）
- ID 默认 UUIDv7 字符串；时间字段为 SQLAlchemy `DateTime`，前端展示格式由框架序列化
- 旧项目中的 epoch 毫秒字段、JSON 文本字段、布尔 `0/1` 约定可按业务需要保留自定义列
- 业务模型必须在 `create_app()` 之前导入，否则 `Base.metadata.create_all` 不会建表
- 生产环境建议使用 Alembic 管理增量变更；`open-admin db upgrade` 使用包内迁移，业务自己的迁移可在项目内维护

### 4.2 路由与权限

```python
from fastapi import APIRouter, Depends, Request
from open_admin import DbSession, get_current_user, ok, require_perm

router = APIRouter(prefix="/order", dependencies=[Depends(get_current_user)])


@router.get("/page")
def page(request: Request, db: DbSession, _user=Depends(require_perm("order:read"))):
    ...
    return ok(...)
```

- Java `@RequestMapping("admin/xxx")` → Python `APIRouter(prefix="/xxx")` + 挂载前缀 `/api`，最终路径 `/api/xxx/**`
- 权限注解 `@HasPermission("order:create")` → `Depends(require_perm("order:create"))`
- 返回 `ok(...)` / `err(...)` 对应 `AjaxResult`；业务校验失败统一抛 `BusinessException`
- 分页使用 `page_params / paginate / apply_sort / page_payload`，输出字段与前端 ProTable 期望的 Spring Page 结构一致
- 操作日志使用 `write_log(...)`；框架在请求中间件中统一补齐操作者、IP 与耗时

### 4.3 菜单与权限码

Java 菜单通常在 `src/main/resources/menu-*.yml`；Python 端统一放到项目根目录 `resources/` 下（`resources/menu-*.yml`），启动时自动加载；也可通过 `Settings(resources_dir=...)` / `OPEN_ADMIN_RESOURCES_DIR` 指定其他资源目录（兼容 `Settings(menu_dir=...)` / `OPEN_ADMIN_MENU_DIR`）。结构兼容 `menus:`、`pid`、`seq`、`type: divider`、`perms`、`path`、`icon`。菜单 id 全局不能重复，否则启动报错。

### 4.4 系统参数（业务配置分组）

Java `ConfigProvider` + `Configs.group(...)` → Python `register_config_group`：

```python
from open_admin import ConfigGroupDef, ConfigSpec, register_config_group

register_config_group(
    ConfigGroupDef(
        code="biz",
        label="业务参数",
        seq=100,
        items=[
            ConfigSpec(key="biz.page-size", label="每页条数", type="int", default=20, min=1),
            ConfigSpec(key="biz.token", label="接口令牌", type="string", secret=True),
        ],
    ),
    replace=True,
)
```

- `secret=True` 对应 Java `.asSecret()`：页面不回显，留空保存不覆盖
- `public=True` 对应 `.asPublic()`：随 `/api/public/site-info` 下发
- 在 `create_app()` 前注册；读取配置使用 `ConfigService`（或业务内直接查 `sys_config` 的封装）

### 4.5 文件与对象存储

- 本地存储默认落在 `${sys.data-dir}/upload`；S3 通过 `sys.file.store-type: S3` 与 `sys.file.s3.*`（或环境变量 `SYS_FILE_STORE_TYPE` / `SYS_FILE_S3_*`）配置
- Java `FileOperator` / `FileField` / `SysFileService` → Python 端上传接口 `/api/sys-file/**`、文件预览 `/api/file/{objectName}`、直传 `/api/sys-file/direct-upload/**`
- 含文件字段的业务保存时，在同一事务内调用：
  - `confirm_temp_files(db, join_table, join_id, object_names)` 把临时文件标记为业务引用
  - `discard_temp_files(db, join_table, join_id, object_names)` 更新时释放旧引用
- 从 HTML 正文提取文件引用可使用框架文件工具方法；已有对象存储中的 `object_name` 保持不变即可继续访问
- 配置方式：所有配置项都有框架默认值，业务项目可以不放 `application.yml`，需要时在项目根目录 `resources/application.yml` 只写覆盖项（兼容旧位置当前目录 / `./config/`，`resources/` 优先）；支持同目录 `application-{profile}.yml` 与 `open-admin.profile` / `OPEN_ADMIN_PROFILE`；环境变量按 yml 键大写加下划线覆盖（如 `SYS_DATA_DIR`、`SYS_FILE_STORE_TYPE`、`SYS_FILE_S3_BUCKET_NAME`、`SERVER_SESSION_COOKIE_SAME_SITE`），优先级高于 YAML。从 Java 项目迁移时需改名的键：`spring.datasource.url` → `database.url`（`DATABASE_URL`）、`spring.servlet.multipart.max-file-size` → `server.multipart.max-file-size`、`server.servlet.session.cookie.*` → `server.session.cookie.*`、`spring.profiles.active` → `open-admin.profile`；`sys.*` 与 `server.address` / `server.port` 保持不变

### 4.6 定时任务

Java `extends BaseJob` + `@JobDescription` → Python `@register_job`：

```python
from open_admin import JobContext, JobResult, register_job


@register_job(label="业务同步", key="biz:sync", default_cron="0 0/30 * * * ?", default_enabled=True)
class BizSyncJob:
    def execute(self, ctx: JobContext) -> JobResult:
        ctx.logger.info("开始同步")
        if ctx.cancel_event.is_set():
            return JobResult.skip("已取消")
        return JobResult.ok("同步完成")
```

- `ctx` 提供 `data`（任务参数，对应 JobDataMap）、`logger`（写入任务日志并可在页面查看）、`db`、`settings`、`cancel_event`
- cron 支持 6/7 段表达式，但 APScheduler 不支持 Quartz 的 `L`、`W`、`#` 等高级语法；迁移前需检查并改写
- 长任务通过 `ctx.cancel_event` 响应中断；任务日志与执行记录可在 `/api/job/**`、`/api/sys/log/**` 查看
- Java `ApplicationRunner` / `CommandLineRunner` 中的清理/迁移逻辑应改为启动钩子（`lifespan`）或一次性 CLI/迁移脚本

### 4.7 邮件、Excel 及其他 Java 专有库

- 邮件：Java `MailService` → 框架 `open_admin.core.mail`（对应系统参数「邮件发送」分组）
- Excel 导出：Java `ExcelTool` 无 1:1 包装，Python 业务侧使用 `openpyxl` 等库生成，接口直接返回流式响应
- 农历、EPUB、HTML 清洗等第三方库：分别寻找 Python 等价库（如农历 `lunar_python`、EPUB 用 `zipfile` + `lxml`/`ebooklib`、HTML 用 `BeautifulSoup`/`lxml` 等），不要直接照搬 Java API

## 5. Java → Python 框架概念对照

| Java / Spring 项目 | Python (`open-admin-py`) 对应 |
|---|---|
| `@RestController` + `@RequestMapping("admin/x")` | `APIRouter(prefix="/x")`，`create_app()` 后 `include_router(..., prefix="/api")` |
| `AjaxResult` | `ok(data, msg=...)` / `err(msg, code=...)` / `BusinessException` |
| `@HasPermission("x:read")` | `Depends(require_perm("x:read"))` |
| `Pageable` / `Page<T>` / `PageExt` | `page_params` + `paginate` + `page_payload` + `apply_sort` |
| `BaseEntity` | `Base` + `AuditMixin` |
| JPA Repository / `@Query` | SQLAlchemy `Session` + `select(...)` / `text(...)` |
| `@Transactional` | FastAPI 依赖注入 `DbSession` 会话事务（提交/回滚按请求管理或业务内显式处理） |
| `SysConfigService` + `ConfigProvider` + `Configs` | `ConfigService` + `register_config_group(ConfigGroupDef/ConfigSpec)` |
| `BaseJob` + `@JobDescription` + `JobResult` | `@register_job` + `JobContext` + `JobResult` |
| `TaskLog` / `SysTaskExecutor` | `open_admin.core.tasklog`、后台任务接口 `/api/sys/task/**` |
| `FileOperator` / `FileField` / `SysFileService` | `/api/sys-file/**`、`confirm_temp_files` / `discard_temp_files` |
| `MailService` | `open_admin.core.mail` + 系统参数「邮件发送」 |
| `ExcelTool` | 业务侧使用 `openpyxl` 等实现 |
| `JdbcTemplate` / 原生 SQL | SQLAlchemy `text(...)` / 业务模型查询（注意 H2 专有 `MERGE INTO` 等语法需改写） |
| `application.yml` | `resources/application.yml` / `resources/application-{profile}.yml` 只写覆盖项，其余沿用框架默认 + 环境变量覆盖；系统参数由数据库覆盖 |

## 6. 前端适配

1. **升级依赖**：将 `@jiangood/open-admin` 升级到与 Python 后端匹配的版本
2. **接口路径统一 `/api`**：
   - 框架内置页面已改为相对 API 路径（axios `baseURL=/api`）
   - 业务页面中原来的 `admin/xxx/yyy` 调用改为相对路径 `xxx/yyy`（或 `/api/xxx/yyy`），不要继续写 `/admin` 前缀
   - `UrlUtils.contextPath('/file/...')`、`UrlUtils.contextPath('/xxx/...')` 保留，会自动拼接 API 基础地址（默认 `/api`）
   - 上传地址、下载地址、iframe/图片 `src` 使用 `/api/file/...` 或通过 `apiUrl()` / `UrlUtils.contextPath()` 生成
3. **开发代理**：`vite.config.js` 只代理 `/api` 到后端，不再需要 `/admin`、`/file`、`/ureport` 等多前缀
4. **部署反向代理**：Nginx 只将 `/api/` 转发到 Python 后端（`proxy_pass` 不带尾斜杠以保留 `/api/` 前缀），其余交给 `web/dist` 静态文件
5. **跨源客户端（Tauri / WebView 等）**：
   - 后端配置 `sys.allowed-origins`（或 `SYS_ALLOWED_ORIGINS`，逗号分隔/列表、精确匹配、禁止 `*`）
   - 需要跨站 Cookie 时设置 `server.session.cookie.same-site: none`（或 `SERVER_SESSION_COOKIE_SAME_SITE=none`，会自动启用 `Secure`，线上必须是 HTTPS）
   - 客户端在页面脚本执行前注入 `window.__OPEN_ADMIN_API_BASE__ = 'https://api.example.com'`（可传 origin，框架自动补 `/api`；也可传完整 `https://api.example.com/api`）
   - 框架 `HttpClient`、`UrlUtils.contextPath()`、`apiUrl()`、下载、WebSocket 与文件/头像地址都会跟随该运行时地址

## 7. 数据迁移步骤

Python 后端与 Java 后端表结构不完全一致，必须通过脚本迁移而不是直接换连接：

1. **导出旧库**：H2 可用 `SCRIPT TO` / JDBC 导出，MySQL 可用 `mysqldump`，导出为可编程格式（SQL/CSV/JSON）
2. **确定目标库**：个人/低并发项目推荐 SQLite；需要多连接、运维备份生态或较大数据量选 MySQL
3. **逐表映射**：
   - 框架表（`sys_user`、`sys_role`、`sys_role_menu`/`sys_user_role`、`sys_org`、`sys_dict_*`、`sys_config`、`sys_file`、`sys_log`、`sys_job` 等）对照 [migration-from-java.md](../../python/docs/migration-from-java.md) 的字段差异
   - 业务表按 Python 模型建表后导入；注意字段名（Java 驼峰列名默认转下划线）、类型（布尔 `0/1`、时间、JSON 文本）、主键与唯一约束
   - 跳过或无意义的表：旧会话、进程内存登录计数；任务执行记录按字段映射迁移或只保留近期
4. **账号与密码**：Java Spring Security `BCryptPasswordEncoder` 的 `$2a$` 哈希通常可被 Python `bcrypt` 校验；迁移前用少量账号验证登录与改密
5. **文件对象**：本地存储保持 `data/upload` 下 `public/`、`private/` 目录结构与 `object_name`；S3 保持相同 bucket/endpoint/key 即可复用
6. **配置与任务**：系统参数通过新旧 key 映射导入 `sys_config`；定时任务参数与新 cron 需核对（高级语法改写）
7. **校验**：表行数、关键字段抽样、唯一约束冲突检查、加密/附件等特殊数据抽查，并保留旧库备份用于回滚

> 应用首次启动会自动建表并写入种子数据，建议先启动一次 Python 实例建好空库，再执行数据导入脚本覆盖/补齐数据。

## 8. 验证与上线检查清单

迁移前本地检查：

- [ ] `ruff check src tests` 通过
- [ ] `pytest` 通过（建议把原 Java 关键单元测试迁移为 pytest）
- [ ] 前端 `npm run build` 通过
- [ ] 接口冒烟：登录/改密/跨源 Cookie、用户/角色/权限/菜单、字典/配置、文件上传/预览/Range 下载/删除、定时任务/任务日志、邮件、S3
- [ ] 长任务：触发、日志查看、取消/中断、重启后僵死状态处理
- [ ] 旧库快照迁移后在 Python 实例上逐模块验证，必要时与 Java 实例同数据对比返回

部署与切换：

- [ ] Python 镜像使用单 worker（或 web worker 与 APScheduler 调度分离），健康检查地址可访问
- [ ] 反向代理只转发 `/api/`，静态资源由 Nginx/Tauri 提供
- [ ] Tauri Windows / Android 客户端实测跨源登录、上传、下载、Cookie 与文件预览
- [ ] 保留旧 Java 镜像、旧数据库备份与回滚步骤
- [ ] 发布流程（Docker/GHCR 或自建）只构建 Python 后端与前端静态资源

## 9. 常见问题

- **业务路由被 `/api` 静态资源吞掉？** `create_app()` 返回的 `OpenAdminApp` 会把之后 `include_router` 的路由排到静态挂载之前；请使用 `app.include_router(..., prefix="/api")`，不要手动 mount 同名静态路径。
- **前端请求 404？** 检查是否还保留了 `/admin/...` 前缀或 context-path 配置；Python 端固定 `/api`。
- **Tauri 登录成功但请求不带 Cookie？** 检查 `sys.allowed-origins` / `SYS_ALLOWED_ORIGINS` 是否包含客户端来源、Cookie 是否 `SameSite=None; Secure`、客户端是否在 HTTPS 下访问，以及 `withCredentials` 是否开启。
- **H2 函数/语法报错？** 将 `MERGE INTO ... KEY(...)` 等 H2 语法改写为 SQLAlchemy upsert 或 `select` 后 `update/insert`。
- **多 worker 定时任务重复执行？** APScheduler 在进程内调度，多 worker 会重复运行；使用单 worker，或把调度拆到独立进程。
