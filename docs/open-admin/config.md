# 配置参考

> open-admin 配置项说明。部署期配置写在 `application.yml`（Java 后端位于 `src/main/resources/`，Python 后端统一放在项目根目录 `resources/` 下，读取同名 YAML 键并支持 `resources/application-{profile}.yml` 与环境变量覆盖）；少量展示类配置可在「系统管理 → 系统参数」中运行时修改。

## 启动配置（`application.yml`，需重启）

| 配置 | 说明 | 默认值 |
|------|------|--------|
| `sys.title` | 系统标题（必填），可在系统参数页覆盖 | 管理系统 |
| `sys.short-title` | 系统简称，用于左侧菜单顶部与浏览器标题等空间受限处；留空则使用 `sys.title`，可在系统参数页覆盖 | 空 |
| `sys.file.store-type` | 文件存储 (`LOCAL`/`S3`) | LOCAL |
| `sys.file.upload-path` | 本地上传路径，默认由 `sys.data-dir` 派生 | ${sys.data-dir}/upload |
| `sys.file.clean-temp-minutes` | 临时文件自动清理时间（分钟） | 120 |
| `sys.file.s3.*` | S3 对象存储配置 | — |
| `sys.data-dir` | 数据根目录（**不带结尾斜杠**）：日志、上传文件、自动生成配置均在其下派生；换挂载点只改这一项 | /data |
| `sys.session-idle-time` | Session 超时（分钟），通过 `server.servlet.session.timeout` 生效 | 180 |
| `sys.remember-me-days` | 「记住我」令牌有效期（天），只影响新签发的令牌 | 7 |
| `sys.login-lock-minutes` | 登录锁定时长（分钟） | 5 |
| `sys.login-lock-max-attempts` | 登录异常最大次数，超过则锁定 | 10 |
| `sys.maximum-sessions` | 最大并发会话数（同一账号同时在线数），超出时按 `sys.max-sessions-prevents-login` 处理 | 5 |
| `sys.max-sessions-prevents-login` | 并发会话数超限时是否阻止新登录：`true` 阻止新登录（旧会话继续有效），`false` 踢出旧会话 | true |
| `server.servlet.session.timeout` | 会话空闲超时，默认引用 `sys.session-idle-time` | 180m |
| `server.servlet.session.cookie.same-site` | 会话 cookie 与「记住我」cookie 的 SameSite 策略（`lax` / `strict` / `none`）；跨站客户端场景用 `none`（需同时 `secure: true` 且 HTTPS） | lax |
| `server.servlet.session.cookie.secure` | 会话 cookie 是否仅通过 HTTPS 发送；`SameSite=None` 时必须为 `true`（线上经反向代理需正确传递 `X-Forwarded-Proto`） | false |
| `sys.allowed-origins` | 允许跨源携带凭证访问 API 的前端来源列表（精确匹配，如 `https://tauri.localhost`）；留空表示不允许任何跨源请求，禁止配置 `*` | 空 |
| `server.servlet.session.cookie.name` | 会话 cookie 名；同一域名/IP 下部署多套应用时必须各不相同 | JSESSIONID |
| `server.compression.enabled` | 响应 gzip 压缩（静态资源与 JSON 等）；前置代理已压缩时可关闭 | true |
| `logging.file.path` | 文件日志目录，由 `sys.data-dir` 派生 | ${sys.data-dir}/logs |
| `sys.concurrent-login-message` | 被并发登录顶下线或管理员强制下线时的提示文案 | 您的账号已在别处登录，请重新登录 |
| `sys.concurrent-login-blocked-message` | 并发会话超限、新登录被阻止时的提示文案 | 该账号已在别处登录，请先退出后再登录 |
| `sys.job-enable` | 定时任务开关 | true |
| `sys.job-auto-register` | 启动时扫描 `BaseJob` 子类 / `@JobDescription` 并补建缺失的定时任务记录（只补建，不覆盖已有配置） | true |
| `sys.job-log-retain-days` | 定时任务执行记录保留天数；任务执行后惰性清理（同一天最多一次，异步执行），`<=0` 表示不清理 | 30 |
| `sys.job-log-size-warn-mb` | 定时任务日志文件总占用告警阈值（MB），仅用于管理页红色提示，不自动清理；`<=0` 关闭告警 | 1024 |

> **跨站客户端（Tauri / WebView 等内嵌前端）**：页面源与接口源不同时，需把客户端源加入白名单，并允许跨站 Cookie；Web 同源访问不受影响：
>
> ```yaml
> sys:
>   allowed-origins:
>     - https://tauri.localhost
> server:
>   servlet:
>     session:
>       cookie:
>         same-site: none
>         secure: true
> ```
>
> 跨源请求启用 CORS（`allowCredentials=true`，仅白名单来源），预检请求不经过登录校验；接口响应会暴露 `Content-Disposition` / `Content-Range` / `Accept-Ranges` / `Content-Length`。前端默认使用 `/api` 前缀；内嵌客户端可在页面脚本前注入 `window.__OPEN_ADMIN_API_BASE__`（origin 或完整 API 地址）覆盖运行时接口地址。Python 后端读取同名 `application.yml` 键，也可用对应环境变量 `SYS_ALLOWED_ORIGINS`、`SERVER_SERVLET_SESSION_COOKIE_SAME_SITE`、`SERVER_SERVLET_SESSION_COOKIE_SECURE` 覆盖（`SameSite=None` 时自动启用 `Secure`）。

> **「记住我」密钥自动生成**：签名密钥保存在 `${sys.data-dir}/config/generated.properties`（首次启动自动创建，权限 600），无需配置环境变量。删除文件中的 `sys.remember-me-key` 并重启即可轮换密钥，所有旧令牌立即失效。登录页的「记住我」提示文案由 `sys.remember-me-days` 经 `public/site-info` 下发，改配置后刷新页面即生效。

> 框架的 `.opencode/skills/` 与 `docs/open-admin/` 由 `oa-upgrade-docs` skill 按 `docs/framework-sync.json` 清单，从对应 tag 源码归档同步到业务项目根目录（无需配置）。同步范围与规则以清单为准。

> **数据目录只配一个开关**：日志（`${sys.data-dir}/logs`）、上传文件（`${sys.data-dir}/upload`）、自动生成值（`${sys.data-dir}/config/generated.properties`）都从 `sys.data-dir` 派生，它是**不带结尾斜杠**的根目录。换挂载点/数据卷时只改 `sys.data-dir` 即可，不要在结尾加 `/`（否则会拼出 `/data//logs` 之类的路径）。需要单独指定某项时，在业务项目里覆盖对应的派生项。

> **静态资源缓存与压缩**：框架默认开启 gzip 响应压缩；`/assets/**` 下是带内容哈希的构建产物，响应头为 `Cache-Control: public, max-age=31536000, immutable`，版本更新后文件名变化自然失效；根目录的品牌图/背景图（`logo.png`、`login_bg.jpg` 等）缓存 7 天；`index.html` 等未哈希页面仍走协商缓存（`Last-Modified`）。

> 「在线用户」列表复用同一套会话注册表，记录保存在内存，**仅单实例部署准确**；应用重启后会话与在线记录都会清空，用户需重新登录。多实例部署请引入 Spring Session 等共享会话方案，否则各节点只能看到本节点登录的用户。

> **同域多套应用必须区分 session cookie 名**：浏览器识别 cookie 只看 `name + domain + path`，**不看端口**。同一台主机（或同一域名）上部署多套 open-admin 应用、且接口都使用固定的 `/api` 根路径时，它们会共用同一个 `JSESSIONID`，互相覆盖对方 cookie 里的会话 id，表现为「用着用着就要求重新登录」；被覆盖的会话在服务端仍然存活，还会继续占用 `sys.maximum-sessions` 名额（见下方「并发登录策略」）。
>
> 给每套应用配置不同的 cookie 名即可隔离：
>
> ```yaml
> server:
>   servlet:
>     session:
>       cookie:
>         name: DOCKER_ADMIN_SESSION   # 每套应用取不同值，建议「大写应用名 + _SESSION」
> ```
>
> 更彻底的做法是给每套应用独立域名（cookie 天然按域名隔离）。当前框架接口统一固定为 `/api` 前缀，不再通过 `context-path` 区分应用，请使用不同的 cookie 名或独立域名隔离。
>
> 启动日志会打印实际生效的 `name / path / timeout`，出现「莫名掉线」时先对比两个应用的值。

> **并发登录策略**：默认 `sys.maximum-sessions=5` 且 `sys.max-sessions-prevents-login=true`，同一账号最多 5 个会话同时在线，第 6 次登录会被拒绝并提示 `sys.concurrent-login-blocked-message`。可以在原设备退出、让管理员在「在线用户」强制下线，或等待会话空闲超时（`sys.session-idle-time`）后再登录。若希望新登录直接顶掉旧会话，把 `sys.max-sessions-prevents-login` 设为 `false`。若用户频繁「莫名掉线」且会话在服务端仍然存活，先排查上一条「同域多套应用必须区分 session cookie 名」。

> 想收紧或放宽限制（例如恢复单点登录、或验证个人中心「登录设备」的多处登录提示），在业务项目 `application.yml` 的 `---` 之后覆盖 `sys.maximum-sessions` 即可。

### 覆盖框架默认值

`spring.config.import` 的优先级比较反直觉：被导入的文件会被当作**插在「声明 import 的那个文档」之后**的额外文档，优先级更高（见 [Spring Boot 文档](https://docs.spring.io/spring-boot/reference/features/external-config.html#features.external-config.files.importing)）。所以与 import 写在同一个 YAML 文档里的同 key 配置**不会生效**，会被 `application-lib.yml` 覆盖：

```yaml
# ❌ 错误：与 import 同一文档，show-sql 实际仍是 lib 的 false
spring:
  config:
    import: classpath:application-lib.yml
  jpa:
    show-sql: true
```

业务配置必须写在 `---` 之后的新文档里：

```yaml
# ✅ 正确：第一个文档只放 import
spring:
  config:
    import: classpath:application-lib.yml

# 第二个文档：业务项目自己的配置，优先级高于 application-lib.yml
---
spring:
  jpa:
    show-sql: true
sys:
  title: 客户管理系统
```

- 把覆盖项放进 `application-{profile}.yml` 效果相同（profile 文件天然排在主文件之后）；但在同一个文件里覆盖时必须用 `---` 分隔。
- 列表型配置（如 `spring.autoconfigure.exclude`、`spring.config.import`）是**整体替换**而不是合并，覆盖时要把 lib 里的值一起写上，否则会重新打开框架已排除的自动配置。
- 覆盖 `spring.config.import` 时不要丢掉 `classpath:application-lib.yml`，否则启动会因缺少框架配置而报错。

## 系统参数（运行时可改）

「系统管理 → 系统参数」页面的数据来自 `sys_config` 表，但**默认值不落库**：

- 取值优先级：**数据库覆盖值 > `application.yml` > 代码声明的默认值**
- 只有被修改过的项才写入 `sys_config`；删除记录即恢复默认
- 覆盖值在内存中缓存，保存后本机立即生效；多节点部署时其他节点最长 30 秒后生效
- 敏感项接口不回显，修改时留空表示保持原值；清除请点「恢复默认」

### 只读系统参数

页面右侧用两张只读卡片分别展示「运行时状态」和「启动期配置」：第一张是运行时长（以标签突出）、内网 IP、外网 IP 与数据库连接池用量，底部另起一行展示系统版本与框架版本；第二张是 `application.yml` / 代码默认值的当前生效值。这些值不能在页面修改，改完 `application.yml` 后需重启；保留版本信息便于确认部署状态，结合连接池水位可定位连接不足等问题。「运行时状态」卡片每 15 秒自动刷新（浏览器标签页隐藏时暂停），方便观察运行时长、IP 与连接池水位。外网 IP 通过公网服务查询，结果缓存 1 小时，获取失败时显示 `-`。

| 展示名 | 配置键 | 说明 |
|--------|--------|------|
| 运行时长 | - | JVM 启动至今的时长；重启后归零即说明服务已重新部署 |
| 内网IP | - | 本机 IPv4 地址，优先取默认出站网卡地址 |
| 外网IP | - | 公网 IPv4 地址，通过公网服务查询，结果缓存 1 小时；获取失败显示 `-` |
| 数据库连接 | `spring.datasource.url` | 当前生效的 JDBC URL（取连接池实际值）；`//用户:密码@` 与 `password=` 形式的密码已脱敏 |
| 连接池 | `spring.datasource.hikari` | Hikari 实时用量：活动 / 空闲 / 上限 / 等待线程；非 Hikari 数据源不展示 |
| 系统版本 | `sys.app-version` | 业务项目（本系统）版本号 |
| 框架版本 | `sys.framework-version` | open-admin 版本号 |
| 最大并发会话数 | `sys.maximum-sessions` | 同一账号同时在线会话上限 |
| 并发超限策略 | `sys.max-sessions-prevents-login` | `true` 阻止新登录，`false` 踢出旧会话 |
| 会话空闲超时 | `sys.session-idle-time` | 单位分钟 |
| 登录失败上限 | `sys.login-lock-max-attempts` | 单位次 |
| 登录锁定时长 | `sys.login-lock-minutes` | 单位分钟 |
| 文件存储方式 | `sys.file.store-type` | 本地存储 / S3 对象存储 |
| 上传目录 | `sys.file.upload-path` | 本地上传路径 |
| 临时文件清理 | `sys.file.clean-temp-minutes` | 单位分钟 |
| 数据目录 | `sys.data-dir` | 数据根目录；日志、上传文件、自动生成配置在其下派生 |
| 日志目录 | `logging.file.path` | 文件日志目录 |

> 只读卡片不返回 S3 密钥、邮箱授权码、代理密码等敏感值，JDBC URL 中的密码同样脱敏；除运行时长、连接池用量、版本信息外，其余项都是启动期配置，改完需重启。

### 内置配置项

| 分组 | key | 类型 | 默认值 | 说明 |
|------|-----|------|--------|------|
| 站点信息 | `sys.title` | STRING（必填） | 管理系统 | 登录页与侧栏标题 |
| 站点信息 | `sys.short-title` | STRING | 空 | 侧栏与浏览器标题的简称，空则使用 `sys.title` |
| 站点信息 | `sys.water-mark` | BOOL | false | 登录后页面右下角显示当前用户水印 |
| 站点信息 | `sys.login-box-bottom-tip` | STRING | 空 | 登录框底部提示文案 |
| 默认界面 | `sys.ui.theme-preset` | SELECT | `antd` | 未自定义用户的默认主题色预设 |
| 默认界面 | `sys.ui.tabs-enabled` | BOOL | true | 页签模式，关闭为单页模式 |
| 默认界面 | `sys.ui.menu-mode` | SELECT | `top_side` | 菜单模式：`top` 全顶部菜单 / `top_side` 顶部+侧边菜单 / `side` 全侧边菜单 |
| 邮件发送 | `email.provider` | SELECT | 空 | 邮箱类型，决定 SMTP 服务器/端口/加密方式 |
| 邮件发送 | `email.username` | STRING | 空 | 发件邮箱 |
| 邮件发送 | `email.password` | STRING（敏感） | 空 | 授权码/应用专用密码，留空表示不修改 |
| 邮件发送 | `email.from.name` | STRING | 空 | 发件人显示名，可选 |
| 邮件发送 | `email.default-to` | LIST | 空 | 默认收件人，多个用逗号分隔；发送时未填收件人则使用 |
| 邮件发送 | `email.proxy` | PROXY | 空 | 代理 URL，留空表示不使用 |

其余 `sys.*` 仍在 `application.yml` 中维护，**修改后需要重启**；原因是它们属于启动期装配（最大会话数、Quartz 开关、对象存储等）或安全结构性配置。

### 邮件发送

邮件配置全部在「系统管理 → 系统参数 → 邮件发送」中维护，不需要填写 SMTP 服务器/端口/加密方式：

| 邮箱类型 | SMTP |
|------|------|
| QQ 邮箱 | smtp.qq.com:465 / SSL |
| 腾讯企业邮 | smtp.exmail.qq.com:465 / SSL |
| 网易 163 | smtp.163.com:465 / SSL |
| 网易 126 | smtp.126.com:465 / SSL |
| Outlook / Microsoft 365 | smtp.office365.com:587 / STARTTLS |
| Gmail | smtp.gmail.com:587 / STARTTLS |
| 阿里企业邮 | smtp.qiye.aliyun.com:465 / SSL |

- QQ/163/126 使用邮箱授权码，不是登录密码；Gmail 需要两步验证 + 应用专用密码；
- Outlook/M365 需要在租户/邮箱开启 SMTP AUTH；个人 Outlook.com 已停用基础认证，当前版本不支持 OAuth2；
- 代理写一行地址：`http://user:pass@192.168.1.10:8080`、`socks5://192.168.1.10:1080`；不写 scheme 按 http 处理，端口必填，留空表示不使用；
- 代理密码回显为 `***`，保存时保持 `***` 表示沿用已保存的密码；清空字段即不使用代理；
- SOCKS5 代理不支持账号密码（JavaMail 的限制），需要认证请用 HTTP 代理。

未填写 `email.default-to` 时，`MailMessage` 的 `to` / `cc` / `bcc` 全为空才会报「收件邮箱不能为空」；只填 `cc` 或 `bcc` 时，框架会把发件邮箱放入 `To`，避免部分服务器判定为无收件人而拒收。

业务模块注入 `MailService` 发送：

```java
mailService.sendAsync(MailMessage.builder()
        .to("ops@example.com")
        .subject("构建成功")
        .html(MailTemplate.notification("构建成功", MailTemplate.Status.SUCCESS)
                .row("项目", "demo")
                .paragraph("镜像已推送。")
                .build())
        .build());
```

HTML 正文需要内嵌图片时使用 `inline`（CID），客户端直接显示图片，不会变成附件：

```java
mailService.sendAsync(MailMessage.builder()
        .to("ops@example.com")
        .subject("巡检报告")
        .html("<p>趋势见下图：</p><img src=\"cid:trend\">")
        .inline(MailInline.of("trend", new File("/data/trend.png")))   // 文件
        .inline(MailInline.of("logo", logoBytes, "image/png"))         // 字节数组
        .build());
```

- `cid` 可以写 `trend`、`cid:trend` 或 `<trend>`，正文统一用 `cid:trend` 引用；框架发送时按 RFC 用尖括号包裹 `Content-ID`；
- 只填 `bcc` / `cc` 时框架会用发件邮箱补一个 `To`，避免部分服务器把「没有收件人」的邮件拒收；`bcc` 收件人之间互不可见。

需要记录失败、提示用户补配置或自行重试时，使用返回结果的 API：

```java
MailSendResult result = mailService.trySend(message);
if (!result.success()) {
    // result.errorType()：NOT_CONFIGURED / AUTH / PROXY / NETWORK / RECIPIENT_MISSING / INVALID_MESSAGE / UNKNOWN
    // result.error()：可直接展示的失败原因
}

// 异步版本，future 完成时得到同样的结果
mailService.sendAsyncResult(message).thenAccept(r -> { ... });
```

### 业务项目扩展

实现 `ConfigProvider` 并注册为 Spring Bean，配置项会自动出现在配置页：

```java
@Component
public class CvsConfigProvider implements ConfigProvider {

    @Override
    public List<ConfigGroup> define() {
        return List.of(
                Configs.group("cvs.capture", "抓拍", 10)
                        .description("抓拍任务的运行参数")
                        .add(Configs.bool("cvs.capture.enabled", "启用抓拍").defaultValue(true))
                        .add(Configs.integer("cvs.capture.interval", "抓拍间隔（秒）")
                                .defaultValue(10).min(5).max(3600))
                        .add(Configs.time("cvs.capture.start-time", "开始时间").defaultValue("09:00"))
                        .add(Configs.list("cvs.capture.channels", "通道列表").hint("逗号分隔"))
        );
    }
}
```

读取：

```java
boolean enabled = sysConfigService.getBool("cvs.capture.enabled");
int interval = sysConfigService.getInt("cvs.capture.interval");
List<String> channels = sysConfigService.getList("cvs.capture.channels");
```

约束：

- key 与分组 code 均需全局唯一，key 全小写、点分隔、段落内允许连字符，例如 `cvs.capture.start-time`
- 可选类型：`bool` / `integer` / `decimal` / `string` / `text` / `time` / `list` / `select` / `proxy`，默认值类型需与声明类型一致
- `proxy` 类型用于带凭据的代理地址：一个字段同时包含类型、主机、端口与账号密码，回显时密码为 `***`，保存时自动还原已存密码
- `.asPublic()`：随 `/api/public/site-info` 的 `config` 字段下发给未登录页面
- `.asSecret()`：接口只返回 `hasValue`，不回显值；不能同时 `.asPublic()`
- `.asRequired()`：保存时不允许为空
- `.allowEmpty()`：仅用于 `select`，允许保存空值表示「不设置」；不能与 `.asRequired()` 同时使用
- `.asHidden()`：内部配置项，业务可正常读写，但不出现在配置页，也不能通过页面接口修改或重置；不能同时 `.asPublic()`
- 配置文件里用相同 key 写默认值也会生效（优先级低于数据库覆盖值）
- 配置项声明错误（重复 key、非法 key、敏感项同时公开、隐藏项同时公开等）会让应用启动失败，便于尽早发现

> 修改配置的接口不要直接加 `@Log`：请求体可能包含敏感值。框架通过 `SysConfigOperationLogger` 只记录变更的 key（操作详情里列出 key，不记录值）。

#### 动态下拉选项

选项来自数据库表（且会随时增删改）时，用 `Supplier` 声明，不要在启动时写死：

```java
@Component
public class DockerConfigProvider implements ConfigProvider {

    private final RegistryRepository registryRepository;

    @Override
    public List<ConfigGroup> define() {
        return List.of(
                Configs.group("docker", "Docker", 30)
                        .add(Configs.select("docker.default-registry", "默认注册中心",
                                        // 每次渲染参数页 / 保存时求值，新增的注册中心无需重启
                                        () -> Option.convertList(registryRepository.findAll(),
                                                Registry::getId, Registry::getName))
                                .allowEmpty()
                                .hint("留空表示不设置默认注册中心"))
        );
    }
}
```

求值时机与语义：

- **启动阶段不求值**，所以不会因为业务表未初始化而启动失败；
- 每次 `GET api/sys-config/items` / `value` 请求对同一个 supplier 只求值一次，一个分组多个动态项不会重复查库；
- 保存时用最新选项校验，选项已删除的旧值会被拒绝；
- 动态项加载失败时，该项按空选项渲染并记录 `warn`，不影响参数页其他配置；保存时返回「选项加载失败」；
- 业务侧 `getString` / `getInt` 等读取配置值**不会**触发 supplier，`application.yml` 中的值也不做成员校验；
- 框架只做请求级缓存，**不做全局缓存**：需要实时就不要再在 supplier 内部加缓存；
- 选项值统一按字符串处理，`Option.value` 可以传 `Long` 等类型。

### 内部配置项与废弃键

指纹、初始化标记、内部开关等不需要出现在「系统参数」页的键，用 `.asHidden()` 声明：

```java
.add(Configs.string("cvs.encode-fp", "编码指纹").asHidden())
```

- 配置页接口（`items` / `update` / `reset`）不会返回、也不允许修改隐藏项；只包含隐藏项的分组不会显示
- 业务代码仍可正常读取，写操作使用 `putInternal` / `removeInternal`（仅限隐藏项）：

```java
sysConfigService.putInternal("cvs.encode-fp", "fp-20261108");
String fp = sysConfigService.getString("cvs.encode-fp");
sysConfigService.removeInternal("cvs.encode-fp");   // 恢复默认
```

- 页面「全部恢复默认」会保留隐藏项的值，避免误删内部状态；需要清理时显式调用 `removeInternal`

已下线的键直接在 `ConfigProvider` 中声明，应用启动时会幂等清理数据库残留行（日志只记录 key，不记录值）：

```java
@Override
public List<String> deprecatedKeys() {
    return List.of("cvs.old-interval", "cvs.old-mode");
}
```

从业务自建参数表迁移历史覆盖值时，建议在一次性启动钩子里读取旧表，逐项调用 `update`（可见项）或 `putInternal`（隐藏项）；写入前会按框架声明的类型校验，迁移完成后即可删除旧表与旧页面。

## 数据库

框架自身（示例应用 / 独立运行 / Docker 镜像）默认使用**内置 H2 文件数据库**（MySQL 兼容模式），零外部依赖、开箱即用：

| 配置 | 说明 | 默认 |
|------|------|------|
| `db_path` | H2 数据库文件路径（不含扩展名） | /data/db/open-admin |
| `spring.jpa.hibernate.ddl-auto` | 建表策略 | update（自动建表/更新） |

- 数据文件、上传文件、日志均在 `/data` 下，容器部署请持久化该目录（见 `docker-compose/docker-compose.yml`）
- 本地开发可用 `-Ddb_path=./data/db/open-admin` 覆盖
- 业务项目自行配置数据源；推荐同样默认 H2、可选 MySQL（参考 open-admin-example）
- 建表由 JPA 完成，种子数据由 `SeedDataInitializer` 幂等写入（不覆盖已有记录）

## 文件存储

通过 `sys.file.store-type` 选择后端（`LOCAL` / `S3`）：

- `LOCAL` — 本地文件系统，保存到 `sys.file.upload-path`，按 `public/`、`private/` 子目录区分可见性
- `S3` — S3 协议对象存储（AWS SDK v2 客户端），可对接 AWS S3、RustFS、阿里云 OSS、腾讯云 COS、Ceph 等。依赖已随框架引入（`software.amazon.awssdk:s3` + `url-connection-client`），业务项目无需额外配置

| 配置 | 说明 | 默认值 |
|------|------|--------|
| `sys.file.s3.endpoint` | 服务地址，如 `http://localhost:9000`；对接 AWS S3 时可留空 | 空 |
| `sys.file.s3.region` | 地域，RustFS 可保持默认；AWS 中国区需改为 `cn-north-1` 等 | us-east-1 |
| `sys.file.s3.access-key` | Access Key；留空则使用默认凭证链（环境变量 / IAM Role / 实例角色） | 空 |
| `sys.file.s3.secret-key` | Secret Key | 空 |
| `sys.file.s3.bucket-name` | 存储桶，需提前创建 | — |
| `sys.file.s3.path-style-access` | 是否使用 path-style 访问；RustFS 默认 `true`，AWS S3 / 阿里云 OSS 建议 `false`（virtual-hosted） | true |

```yaml
sys:
  file:
    store-type: S3
    s3:
      endpoint: http://localhost:9000
      access-key: your-access-key
      secret-key: your-secret-key
      bucket-name: open-admin
```

本地开发可用 Docker 快速起一个 S3 兼容服务（RustFS，端口 9000 为 S3 API、9001 为控制台）：

```bash
docker run -d --name rustfs -p 9000:9000 -p 9001:9001 \
  -e RUSTFS_ACCESS_KEY=openadmin -e RUSTFS_SECRET_KEY=openadmin \
  -v rustfs-data:/data ghcr.io/rustfs/rustfs:latest
```

启动后把上面的 `access-key` / `secret-key` 改为 `openadmin` 即可；`bucket-name` 指定的桶需先在控制台创建。

文件 `objectName` 带可见性前缀（如 `public/202607/xxx.jpg` / `private/202607/xxx.pdf`），本地磁盘路径 = `sys.file.upload-path` + `objectName`，与 URL `/api/file/{objectName}` 完全一致。

## 临时文件自动清理

上传文件默认标记为未绑定业务记录的临时文件 (`joinTable=null`)，仅在业务数据保存后通过 `SysFileService.confirmTempFiles(entity)`（实体文件字段打 `@FileField` 注解）设置 `joinTable/joinId` 后方转为使用中。临时文件超过期限后由 Quartz 定时任务 `CleanTempFileJob` 自动删除。

- **确认时机**：业务实体对文件字段打 `@FileField` 注解，在 Service 的 `@Transactional` 方法中调用确认/丢弃临时文件（update 时先 `sysFileService.discardTempFiles(old)` 丢弃旧引用，save 后再 `sysFileService.confirmTempFiles(entity)` 确认新引用）。discardTempFiles + save + confirmTempFiles 必须放在**同一个事务方法**内，不要在 Controller 层调用（详见 development.md「临时文件确认」）。旧方法名 `claim` / `unclaim` 已标记 `@Deprecated`
- **清理配置**：`sys.file.clean-temp-minutes=120`（默认 2 小时）
- **清理频率**：每 10 分钟执行一次（cron `0 */10 * * * ?`）
- **孤儿文件**：业务数据删除后残留的使用中文件，同一任务会检查对应业务表（主键列约定为 `id`）中记录是否已不存在，不存在则一并清理

完整配置项见 `SystemProperties.java`。

## API 前缀

前后端统一使用**写死的 `/api` 前缀**，没有 servlet context-path，也不需要 `.env` 配置：

- `web/src/framework/utils/ApiConfig.ts` 固定导出 `/api`（`API_BASE` / `getApiBaseUrl()`）；
- `HttpClient` 自动在该前缀下发起 `/api/**`、`/api/file/**` 等请求；
- 图片/文件/静态资源等直连地址直接写 `/api/...`（不再提供 `UrlUtils.contextPath`）；
- 开发时 `web/vite.config.js` 只需一条 `/api` 代理到后端；生产反向代理也只需转发 `/api`；
- 后端静态资源按目录结构直接映射：Java 放 `src/main/resources/static/api/...`；Python 放 `python/src/open_admin/static/api/...`，URL 即 `/api/...`，由静态资源默认处理提供，无需额外资源映射；
- `UrlUtils.toWebsocketUrl(path)` 可把相对路径转换为对应 WebSocket 地址，`getApiOrigin()` 返回接口地址的 origin。

## 主题定制

框架默认回归 **antd 原生主题**（主色 `#1677ff`、侧栏 `#001529`、圆角 `6`），零配置即用。顶栏右侧的太阳/月亮图标可一键切换深色/浅色模式；调色板按钮可打开「界面设置」面板，可调整页签模式、菜单模式、预设主题、界面密度与圆角，选择后即时生效并持久化到 `localStorage`。

### 预设主题

| key | 名称 | 主色 | 侧栏底色 |
|-----|------|------|----------|
| `antd` | Ant Design 默认 | `#1677ff` | `#001529` |
| `graphite` | 石墨灰 | `#2f3542` | `#1B2026` |
| `indigo` | 靛蓝 | `#4f46e5` | `#1E1B4B` |
| `purple` | 紫罗兰 | `#722ed1` | `#1E1440` |
| `pink` | 樱花粉 | `#eb2f96` | `#2B1024` |
| `red` | 中国红 | `#cf1322` | `#2A1418` |
| `orange` | 暖橙 | `#d46b08` | `#2A1D10` |
| `green` | 翠竹 | `#389e0d` | `#10291A` |
| `cyan` | 青碧 | `#13c2c2` | `#0C2E2E` |

代码中控制：

```js
import { THEME_PRESETS, applyThemePreset, getActivePresetKey, resetUserTheme } from '@jiangood/open-admin';

THEME_PRESETS;              // 预设列表
getActivePresetKey();       // 当前预设 key；未自定义时为系统参数的全局默认
applyThemePreset('cyan');   // 应用预设
resetUserTheme();           // 恢复全局默认（系统参数中的默认主题色）
```

### 业务定制配色

业务侧仍可在入口 `<Layouts>` 传入 `colors` prop，作为**基线**；用户选择的预设会覆盖基线，`resetUserTheme()` 回到系统参数的全局默认（默认预设为 `antd` 时即回到基线）：

```jsx
<Layouts colors={{
    colorPrimary: '#1961AC',
    colorSuccess: '#52c41a',
    colorWarning: '#faad14',
    colorError: '#ff4d4f',
    colorInfo: '#1677ff',
    // 页面底色：colorBgLayout 仅浅色模式生效
    colorBgLayout: '#f5f5f5',
    // 暗色模式页面底色（非 antd token）；不设则由 antd 暗色算法推导（#000000）
    darkColorBgLayout: '#0f1115',
    // 侧栏配色，不设则用 antd 默认
    siderBg: '#102A43',
    siderSubBg: '#102A43',
    siderHoverBg: 'rgba(255,255,255,0.06)',
    siderTriggerBg: '#0B2038',
}}/>
```

`colors` 为可选字段，未传的项使用框架默认值。菜单/标签栏等处的 `--primary-color` CSS 变量会随主题自动同步。

### 暗色模式

框架内置明/暗两种模式，可通过顶栏右侧的太阳/月亮图标一键切换（不在「界面设置」面板中重复提供）。切换结果持久化在 `localStorage` 的 `oa-theme-mode`，刷新后保持。

也可在代码中控制：

```js
import { getThemeMode, setThemeMode, toggleThemeMode } from '@jiangood/open-admin';

getThemeMode();        // 'light' | 'dark'
setThemeMode('dark');  // 指定模式
toggleThemeMode();     // 明暗互切
```

- 页面底色分模式生效：浅色用 `colors.colorBgLayout`，暗色用 `colors.darkColorBgLayout`（框架自定义字段，非 antd token）。暗色下**不再复用** `colorBgLayout`，未传 `darkColorBgLayout` 时由 antd 暗色算法推导（`#000000`）。暗色下若只传了浅色的 `colorBgLayout`，控制台会提示一次迁移，避免配置静默失效。
- 左侧栏独立套用 antd 暗色算法，因此分割线、边框在深色底上始终可见；业务无需额外处理。
- 颜色/预设切换通过 `EventBus` 的 `themeChange` 事件广播，`Layouts` 已内置监听并重渲染，业务无需处理。
- 自定义样式请复用框架同步的 CSS 变量以自动跟随明/暗：`--primary-color`、`--primary-color-hover`、`--oa-color-bg-container`、`--oa-color-bg-layout`、`--oa-color-border`、`--oa-color-text`、`--oa-color-text-secondary`、`--oa-color-text-tertiary`、`--oa-color-fill`、`--oa-color-fill-quaternary`、`--oa-color-primary-bg`，以及侧栏相关的 `--oa-sider-bg`、`--oa-sider-text`、`--oa-sider-hover-bg`、`--oa-sider-trigger-bg`。

### 界面密度

在「界面设置」面板的「界面密度」中选择 `默认` 或 `紧凑`，切换即时生效，持久化在 `localStorage` 的 `oa-theme-density`。紧凑模式叠加 antd `compactAlgorithm`，并缩小控件高度与字号。

代码中控制：

```js
import { DENSITY_PRESETS, applyDensityPreset, getActiveDensityKey } from '@jiangood/open-admin';

DENSITY_PRESETS;              // 密度预设列表
getActiveDensityKey();        // 'default' | 'compact'
applyDensityPreset('compact');// 应用紧凑
```

### 圆角

「界面设置」面板的「圆角」提供 `默认 / 直角 / 圆润`（对应 `6 / 0 / 10`），默认回归 antd 原生 `6`。持久化在 `localStorage` 的 `oa-theme-radius`。

```js
import { RADIUS_PRESETS, applyRadiusPreset, getActiveRadiusKey } from '@jiangood/open-admin';

RADIUS_PRESETS;               // 圆角预设列表
getActiveRadiusKey();         // 'sharp' | 'default' | 'round'
applyRadiusPreset('round');
```

### 页签模式

页签模式默认开启（`tabs`），可切换为单页模式（`single`）。单页模式不显示页签栏，仅渲染当前路由页面。持久化在 `localStorage` 的 `oa-layout-tabs`。

切换入口在顶栏「界面设置」面板的「布局模式」中。

```js
import { getLayoutMode, setLayoutMode, toggleLayoutMode } from '@jiangood/open-admin';

getLayoutMode();              // 'tabs' | 'single'
setLayoutMode('single');
toggleLayoutMode();
```

- 页签模式切换通过 `EventBus` 的 `layoutChange` 事件广播，管理布局已内置监听并重渲染。
- 单页模式下业务调用 `PageUtils.closeCurrent()` 不再关闭页面（无页签可关），由业务自行跳转。

### 菜单模式

菜单模式默认 `top_side`（顶部+侧边菜单），可切换为 `top`（全顶部菜单）或 `side`（全侧边菜单）。持久化在 `localStorage` 的 `oa-menu-mode`。

| 模式 | 桌面端 | 手机端（≤768px） |
|------|--------|------------------|
| `top` | 顶栏显示完整菜单树（一级菜单只显示文字，图标保留在下拉子菜单），子菜单通过悬浮下拉展开，不显示左侧栏与快捷菜单 | 固定汉堡抽屉 + 完整菜单树 |
| `top_side` | 顶栏显示一级目录，左侧显示当前一级菜单的子菜单 | 固定汉堡抽屉 + 完整菜单树 |
| `side` | 左侧直接渲染完整菜单树 | 固定汉堡抽屉 + 完整菜单树 |

- **默认目录**：`top_side` 模式下，根级叶子菜单（未设置 `pid`）会自动归入虚拟一级菜单「业务模块」，避免顶栏一级菜单过多；该虚拟节点仅前端展示，不落库。根级分隔线在 `top_side` 模式下忽略。`top` 直接使用完整菜单树，不做归组。
- **移动端**：固定使用抽屉导航，菜单模式只影响桌面端；在手机端修改后，回到桌面端生效。
- 菜单模式切换通过 `EventBus` 的 `menuModeChange` 事件广播，管理布局已内置监听并重渲染。
- 切换一级菜单时，若当前页面不属于新菜单，左侧不再高亮；打开页面、快捷菜单跳转、浏览器前进/后退会自动定位所属一级菜单。

```js
import { getMenuMode, setMenuMode } from '@jiangood/open-admin';

getMenuMode();                // 'side' | 'top' | 'top_side'
setMenuMode('top_side');
```

### 全局默认主题色、页签模式与菜单模式

管理员可在「系统管理 → 系统参数 → 默认界面」中维护未自定义用户的默认值，保存后立即生效：

| key | 类型 | 默认 | 说明 |
|-----|------|------|------|
| `sys.ui.theme-preset` | select | `antd` | 默认主题色预设，可选值与上方「预设主题」一致 |
| `sys.ui.tabs-enabled` | bool | `true` | `true` 开启页签模式，`false` 为单页模式 |
| `sys.ui.menu-mode` | select | `top_side` | `top` 全顶部菜单 / `top_side` 顶部+侧边菜单 / `side` 全侧边菜单 |

- **优先级**：用户在本地自定义的 `oa-theme-preset` / `oa-layout-tabs` / `oa-menu-mode` 高于系统参数；已自定义用户不受默认值变更影响。
- 三项均声明为 `publicVisible`，随 `/api/public/site-info` 的 `config` 字段下发，前端在后台布局渲染前应用，避免闪一下默认样式。
- 业务侧可通过 `applyServerUiDefaults(siteInfo.config)` 手动应用，或用 `getDefaultPresetKey()` / `getDefaultLayoutMode()` / `getDefaultMenuMode()` 读取当前全局默认。

### 恢复默认

「界面设置」面板底部的「恢复默认」会一次性复位全部界面设置（颜色 / 明暗 / 密度 / 圆角 / 页签模式 / 菜单模式），其中主题色、页签模式与菜单模式回到系统参数的全局默认。

```js
import { resetAllSettings, resetUserTheme, resetLayoutMode, resetMenuMode } from '@jiangood/open-admin';

resetAllSettings();   // 主题 + 页签模式 + 菜单模式 全复位
resetUserTheme();     // 仅主题（颜色/明暗/密度/圆角）
resetLayoutMode();    // 仅页签模式
resetMenuMode();      // 仅菜单模式
```

尺寸与圆角相关的 CSS 变量：`--oa-border-radius`、`--oa-control-height`、`--oa-font-size`，自定义样式可复用它们以跟随密度/圆角预设。
