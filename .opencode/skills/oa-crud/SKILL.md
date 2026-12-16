---
name: oa-crud
description: 在业务项目中创建 CRUD 业务模块，遵循 open-admin 框架的 Entity→Repository→Service→Controller→前端页面→菜单配置的完整模式。适用于以 Maven JAR + npm 包方式引入 open-admin 的业务项目。
---

# oa-crud — 业务模块创建指南

## 适用范围

当业务项目已通过 Maven JAR（`io.github.jiangood:open-admin`）和 npm 包（`@jiangood/open-admin`）方式集成了 open-admin 框架，需要创建新的业务 CRUD 模块时使用。

## 前提条件检查

开始之前，Claude 必须读取业务项目的以下文件确认集成状态：

### Maven

`pom.xml` 中必须有：

```xml
<dependency>
    <groupId>io.github.jiangood</groupId>
    <artifactId>open-admin</artifactId>
    <version>${open-admin.version}</version>
</dependency>
```

### Spring Boot 配置

`application.yml` 必须分两个文档：第一个只导入框架默认配置，业务配置写在 `---` 之后（import 的内容会插在声明它的文档之后，写在同一文档里的业务配置会被 `application-lib.yml` 覆盖而失效）：

```yaml
# 第一个文档：只放 import
spring:
  config:
    import: classpath:application-lib.yml

# 第二个文档：业务项目自己的配置，优先级高于 application-lib.yml
---
server:
  port: 8080
  servlet:
    context-path: /
sys:
  title: 业务系统名称
```

列表型配置（如 `spring.autoconfigure.exclude`）是整体替换而非合并，覆盖时要把 lib 里的值一起写上。

同时检查 `@SpringBootApplication` 或 `@ComponentScan` 是否覆盖了业务项目自身的包扫描范围。业务项目需要确保自己的包（如 `com.mycompany.myproject`）被扫描到，框架的 `OpenAdminConfiguration` 只扫描 `io.github.jiangood.openadmin` 包。

### npm

`package.json` 中包含：

```json
"dependencies": {
    "@jiangood/open-admin": "^3.0.1",
    "antd": "^6.0.0",
    "react": "^19.0.0",
    ...
},
"devDependencies": {
    "vite": "^8.0.0",
    "@vitejs/plugin-react": "^6.0.0",
    ...
}
```

并确认 `vite.config.ts` 使用了框架插件（`import openAdmin from '@jiangood/open-admin/vite-plugin'`）。

### 目录结构检查

```
业务项目 src/ 下应包含：
  main/java/com/xxx/          # Java 源码
  main/resources/             # 配置资源
    config/                    # 菜单/字典 YAML（可选，无则使用框架默认）
  main/resources/application.yml
```

## 第一步：需求确认

向开发者确认以下信息：

1. **业务实体名称**：中英文名（如"客户 / Customer"）
2. **字段列表**：每个字段的名称、类型（String / Integer / BigDecimal / Boolean / LocalDateTime / 枚举）、是否必填、是否作为查询条件、是否为字典项
3. **权限规划**：增删改查分别用什么权限 code（如 `biz-customer:read`、`biz-customer:create`、`biz-customer:update`、`biz-customer:delete` 等）
4. **菜单位置**：顶级菜单还是挂在现有菜单下

## 第二步：后端模块创建

### 命名约定

| 元素 | 命名规则 | 示例 |
|------|---------|------|
| 基础包 | `{groupId}.{project}` | `com.mycompany.myproject` |
| 模块包 | `{base}.modules.{module}` | `com.mycompany.myproject.modules.customer` |
| 实体类 | `{Entity}` | `Customer` |
| 数据库表 | 小写、下划线分隔、`biz_` 前缀 | `biz_customer` |
| 请求路径 | `admin/{kebab-module}` | `admin/customer` |
| 权限前缀 | `{kebab-module}:{action}` | `customer:read`, `customer:create`, `customer:update`, `customer:delete` |

### 注释约定

生成的代码**默认不写注释**：

- 只给实体描述、实体名和非自明字段加注释；`age`、`name` 这类一看就懂的字段不加（`@Remark` 是字段标签，按需保留）
- Controller / Service / Repository / 前端页面不写类注释、方法注释和流程注释
- 仅逻辑复杂或反直觉时补一两句「为什么」，不复述代码，不用 `// ---- xxx ----` 分节

### Entity

- 包：`{base}.modules.{module}.entity.{Entity}`
- 继承 `io.github.jiangood.openadmin.framework.data.BaseEntity`（自带 id/UUIDv7、createTime、updateTime、createUser、updateUser）
- `@Table(name = "biz_xxx")` 指定物理表名
- `@Getter` `@Setter` `@FieldNameConstants`（Lombok）
- Java 21 的 `String` 类型字段不需要 `@Column`（Hibernate 自动驼峰转下划线），除非需要指定 `length` 或 `nullable`
- 校验用 `jakarta.validation` 注解（`@NotBlank`、`@NotNull`、`@Size`）
- 枚举字段使用 `@Enumerated(EnumType.STRING)` + 普通 Java enum
- 可选：`@Remark("字段说明")` 来自 `io.github.jiangood.openadmin.util.annotation.Remark`

```java
package com.mycompany.myproject.modules.customer.entity;

import io.github.jiangood.openadmin.framework.data.BaseEntity;
import io.github.jiangood.openadmin.util.annotation.Remark;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import lombok.Getter;
import lombok.Setter;
import lombok.experimental.FieldNameConstants;

@Remark("客户")
@Entity
@Getter
@Setter
@FieldNameConstants
@Table(name = "biz_customer")
public class Customer extends BaseEntity {
    private static final long serialVersionUID = 1L;

    @NotBlank
    @Remark("客户名称")
    @Size(max = 100)
    private String name;

    @Remark("联系人")
    @Size(max = 50)
    private String contact;

    @Remark("联系电话")
    @Size(max = 20)
    private String phone;

    @NotNull
    @Remark("状态")
    private Boolean enabled;
}
```

### Repository

- 包：`{base}.modules.{module}.repository.{Entity}Repository`
- 继承 `io.github.jiangood.openadmin.framework.data.BaseRepository<Entity, String>`
- 无需额外方法，通用 CRUD + Spec 动态查询 + 分页由 BaseRepository 提供
- 复杂查询用 `Spec` 构建（`io.github.jiangood.openadmin.framework.data.specification.Spec`）

```java
package com.mycompany.myproject.modules.customer.repository;

import com.mycompany.myproject.modules.customer.entity.Customer;
import io.github.jiangood.openadmin.framework.data.BaseRepository;
import org.springframework.stereotype.Repository;

@Repository
public interface CustomerRepository extends BaseRepository<Customer, String> {
}
```

### DTO

- 包：`{base}.modules.{module}.dto`
- 创建与更新请求分开；更新请求使用专用 `XxxUpdateReq`，只放允许修改的字段，不要放审计字段、密码、权限集合或关联对象
- 更新为完整更新语义：请求体提交全部可编辑字段

```java
package com.mycompany.myproject.modules.customer.dto;

public record CustomerUpdateReq(String id, String name, String contact, String phone, Boolean enabled) {
}
```

### Service

- 包：`{base}.modules.{module}.service.{Entity}Service`
- 继承 `io.github.jiangood.openadmin.framework.data.BaseService<Entity>`
- Repository 已由 BaseService 自动注入（`repository` 字段），一般无需重复声明；仅当需要调用 Repository 自定义方法时，才用 `@RequiredArgsConstructor` 声明 `private final {Entity}Repository {entity}Repository;`（避免与继承的 `repository` 字段同名）
- 通用方法由 BaseService 提供：`findAll()`、`findById()`、`save()`、`create()`、`deleteById()`、`findByField()`、`isFieldExist()`、`isUnique()` 等
- 更新不走通用反射：Service 必须显式定义 `update(XxxUpdateReq req)`，加载数据库实体后逐字段赋值；只映射允许更新的字段

```java
package com.mycompany.myproject.modules.customer.service;

import com.mycompany.myproject.modules.customer.dto.CustomerUpdateReq;
import com.mycompany.myproject.modules.customer.entity.Customer;
import com.mycompany.myproject.modules.customer.repository.CustomerRepository;
import io.github.jiangood.openadmin.framework.data.BaseService;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@RequiredArgsConstructor
@Service
public class CustomerService extends BaseService<Customer> {

    private final CustomerRepository customerRepository;

    @Transactional
    public Customer update(CustomerUpdateReq req) {
        Customer db = customerRepository.findById(req.id())
                .orElseThrow(() -> new IllegalArgumentException("记录不存在"));
        db.setName(req.name());
        db.setContact(req.contact());
        db.setPhone(req.phone());
        db.setEnabled(req.enabled());
        return db;
    }
}
```

### Controller

- 包：`{base}.modules.{module}.controller.{Entity}Controller`
- `@RestController` + `@RequestMapping("admin/{kebab-module}")`
- `@RequiredArgsConstructor` 构造器注入 Service
- `@HasPermission("{module}:{action}")` 权限控制
- 统一返回 `io.github.jiangood.openadmin.util.dto.AjaxResult`

标准 5 个端点：

| 端点 | 方法 | URL | 权限 | 说明 |
|------|------|-----|------|------|
| 分页查询 | `@RequestMapping("page")` | `admin/{module}/page` | `{module}:read` | 支持 searchText 模糊搜索 + Pageable |
| 详情 | `@GetMapping("info/{id}")` | `admin/{module}/info/{id}` | `{module}:read` | 返回单条记录 |
| 创建 | `@PostMapping("create")` | `admin/{module}/create` | `{module}:create` | @RequestBody @Valid + @Log（建议带 detail） |
| 更新 | `@PostMapping("update")` | `admin/{module}/update` | `{module}:update` | @RequestBody @Valid（专用 UpdateReq） + `CrudOps.requireUpdate(id, ...)` + 显式 `service.update(input)` + @Log（建议带 detail） |
| 删除 | `@PostMapping("delete")` | `admin/{module}/delete` | `{module}:delete` | @RequestBody IdReq + @Log + `OperationLogContext.setDetail(...)` |
| 选项列表 | `@GetMapping("options")` | `admin/{module}/options` | `{module}:read` | 下拉框数据源（非必选） |

> **搜索参数契约（易踩坑）**：`ProTable` 会把搜索表单各 `Form.Item` 的 `name` 值**原样**作为 query 参数发送给 `page`/`options`，不会自动映射。因此后端方法参数名必须与前端搜索字段名**完全一致**。本模板后端 `page`/`options` 参数名统一为 `searchText`，前端搜索框也必须用 `name='searchText'`（见「第三步」模板）；若改成其他名字（如 `name`），必须同步修改后端参数名，否则搜索输入不生效。

```java
package com.mycompany.myproject.modules.customer.controller;

import com.mycompany.myproject.modules.customer.dto.CustomerUpdateReq;
import com.mycompany.myproject.modules.customer.entity.Customer;
import com.mycompany.myproject.modules.customer.service.CustomerService;
import io.github.jiangood.openadmin.framework.log.Log;
import io.github.jiangood.openadmin.framework.log.OperationLogContext;
import io.github.jiangood.openadmin.framework.data.specification.Spec;
import io.github.jiangood.openadmin.framework.perm.HasPermission;
import io.github.jiangood.openadmin.framework.web.CrudOps;
import io.github.jiangood.openadmin.util.dto.AjaxResult;
import io.github.jiangood.openadmin.util.dto.IdReq;
import io.github.jiangood.openadmin.util.dto.Option;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;
import org.springframework.data.web.PageableDefault;
import org.springframework.web.bind.annotation.*;

import java.util.List;

@RestController
@RequestMapping("admin/customer")
@RequiredArgsConstructor
public class CustomerController {

    private final CustomerService service;

    @HasPermission("customer:read")
    @RequestMapping("page")
    public AjaxResult page(String searchText,
            @PageableDefault(direction = Sort.Direction.DESC, sort = "updateTime") Pageable pageable) {
        return CrudOps.page(service, pageable, spec -> {
            spec.orLike(searchText, "name", "contact");
            return spec;
        });
    }

    @HasPermission("customer:read")
    @GetMapping("info/{id}")
    public AjaxResult info(@PathVariable String id) {
        return CrudOps.info(service.findById(id), "记录不存在");
    }

    @Log(value = "客户-创建", detail = "创建客户「${#input.name}」")
    @HasPermission("customer:create")
    @PostMapping("create")
    public AjaxResult create(@Valid @RequestBody Customer input) throws Exception {
        service.save(input);
        return CrudOps.created();
    }

    @Log(value = "客户-更新", detail = "修改客户「${#req.name ?: #req.id}」")
    @HasPermission("customer:update")
    @PostMapping("update")
    public AjaxResult update(@Valid @RequestBody CustomerUpdateReq req) throws Exception {
        CrudOps.requireUpdate(req.id(),
                () -> service.findById(req.id()), "记录不存在");
        service.update(req);
        return CrudOps.updated();
    }

    @Log("客户-删除")
    @HasPermission("customer:delete")
    @PostMapping("delete")
    public AjaxResult delete(@Valid @RequestBody IdReq req) {
        Customer entity = CrudOps.requireDelete(service.findById(req.getId()), "记录不存在");
        OperationLogContext.setDetail("删除客户「" + entity.getName() + "」");
        service.deleteById(req.getId());
        return CrudOps.deleted();
    }

    @HasPermission("customer:read")
    @GetMapping("options")
    public AjaxResult options(String searchText) {
        Spec<Customer> q = Spec.of().orLike(searchText, "name");
        List<Customer> list = service.findAll(q, Sort.by("name"));
        List<Option> options = list.stream().map(a -> new Option(a.getId(), a.getName())).toList();
        return AjaxResult.ok().data(options);
    }
}
```

> **CrudOps 统一校验**：`page` / `info` / `created` / `updated` / `deleted` 收敛固定响应；`requireUpdate(id, existingSupplier, notFoundMsg)` 校验 id 非空与记录存在，`requireDelete` 校验记录存在，失败抛 `BusinessException` 并返回业务文案。更新接口使用完整更新语义：请求体是专用 UpdateReq，Service 内显式字段映射。

### 临时文件确认（必须）

实体如果包含上传文件/图片字段（`FieldUploadFile`、`FieldUploadImage`、`FieldEditor` 富文本），业务保存后**必须确认临时文件**，否则文件一直处于"临时(TEMP)"状态，默认 120 分钟后被清理任务物理删除：

- 实体文件字段打 `@FileField` 注解（富文本加 `html = true`）；实体无需继承 `BaseEntity`，实现 `Persistable<String>` 即可
- `sysFileService.confirmTempFiles(entity)` 确认 / `discardTempFiles(entity)` 丢弃，joinTable/joinId 自动取实体 `@Table(name)` 与 `getId()`
- 更新时**先 `discardTempFiles(old)` 再 save，save 后 `confirmTempFiles(entity)`**；删除时先 `discardTempFiles` 再删除
- discardTempFiles + save + confirmTempFiles 必须整体放在**同一个 `@Transactional` Service 方法**内，不要拆到 Controller 或非事务方法

完整规则（事务边界、单记录独占、save/update/delete 代码示例）见[development.md「临时文件确认」](../../../docs/open-admin/development.md#临时文件确认)。若实体无任何文件/图片/富文本字段，可跳过本小节。

## 第三步：前端页面创建

### 路由机制说明

框架的 `@jiangood/open-admin/vite-plugin`（Vite 插件）在构建时自动扫描 `src/pages/` 目录和 `node_modules/@jiangood/open-admin/src/pages/` 目录，根据文件名和目录结构生成虚拟路由模块 `virtual:open-admin/routes`。**只需在 `src/pages/{模块}/index.jsx`（也支持 `.tsx`）创建页面文件，无需手动配置路由。**

业务项目的 `vite.config.ts` 应注册 `@jiangood/open-admin/vite-plugin`。

### 页面模板

使用 class 组件，遵循框架现有页面风格：

```jsx
import {PlusOutlined} from '@ant-design/icons'
import {Form, Input} from 'antd'
import React from 'react'
import {FormModal, HttpClient, Page, PermActions, ProTable} from "@jiangood/open-admin";

export default class extends React.Component {

    modalRef = React.createRef()
    tableRef = React.createRef()

    columns = [
        { title: '名称', dataIndex: 'name' },
        { title: '联系人', dataIndex: 'contact' },
        { title: '联系电话', dataIndex: 'phone' },
        { title: '状态', dataIndex: 'enabled', render: (v) => v ? '启用' : '停用' },
        { title: '创建时间', dataIndex: 'createTime' },
        { title: '操作', dataIndex: 'option',
            render: (_, record) => (
                <PermActions actions={[
                    {label: '编辑', perm: 'customer:update', onClick: () => this.handleEdit(record)},
                    {label: '删除', perm: 'customer:delete', confirm: '确定删除？', onClick: () => this.handleDelete(record)},
                ]}/>
            ),
        },
    ]

    handleAdd = () => this.modalRef.current.open({})
    handleEdit = record => this.modalRef.current.open({...record})
    handleSubmit = async values => {
        const url = values.id ? 'admin/customer/update' : 'admin/customer/create'
        await HttpClient.post(url, values)
        this.tableRef.current.reload()
    }
    handleDelete = record => {
        HttpClient.post('admin/customer/delete', {id: record.id}, null).then(() => this.tableRef.current.reload())
    }

    render() {
        return <Page padding={true}>
            <ProTable
                actionRef={this.tableRef}
                toolBarRightRender={() => (
                    <PermActions actions={[
                        {label: '新增', type: 'primary', icon: <PlusOutlined/>, perm: 'customer:create', onClick: this.handleAdd},
                    ]}/>
                )}
                request={(params) => HttpClient.get('admin/customer/page', params)}
                columns={this.columns}
                searchFormRender={() => (
                    <Form.Item label='名称' name='searchText'>
                        <Input/>
                    </Form.Item>
                )}
            />
            <FormModal ref={this.modalRef} title='客户信息' onFinish={this.handleSubmit}>
                <Form.Item label='名称' name='name' rules={[{required: true}]}>
                    <Input/>
                </Form.Item>
                <Form.Item label='联系人' name='contact'>
                    <Input/>
                </Form.Item>
                <Form.Item label='联系电话' name='phone'>
                    <Input/>
                </Form.Item>
                <Form.Item label='状态' name='enabled'>
                    <Switch/>
                </Form.Item>
            </FormModal>
        </Page>
    }
}
```

> **工具栏左右插槽的分工**：**操作按钮统一放右侧** `toolBarRightRender`（新增/导出/清理/刷新等，签名与 `toolBarRender` 相同，参数为 `params` + `{selectedRows, selectedRowKeys}`）；左槽 `toolBarRender` 只放状态/说明类内容，例如：
>
> ```jsx
> toolBarRender={(params, {selectedRowKeys}) => (
>     <span>已选 {selectedRowKeys.length} 项</span>
> )}
> toolBarRightRender={() => (
>     <PermActions actions={[{label: '新增', type: 'primary', perm: 'customer:create', onClick: this.handleAdd}]}/>
> )}
> ```
>
> 与行选择强耦合的批量操作（如批量删除）放右侧时，把数量写进按钮文案（`批量删除(2)`）以保留与勾选框的关联。左右插槽可单独或同时使用；不要再写 CSS 覆盖 `.pro-table-toolbar-left` 来绕过。

### 页面生命周期

多 Tab 布局中所有页面保持 mounted（仅 `display` 切换），页面组件可实现 `onShow()` 在首次加载或 Tab 切回时自动刷新数据。完整规则与代码示例见[页面生命周期](../../../docs/open-admin/api.md#页面生命周期)。

### 字段组件选用指南

当字段需要特殊业务组件时，替换模板中的 `Input`。全部组件均从 `@jiangood/open-admin` 引入，props 详见[api.md「字段组件」](../../../docs/open-admin/api.md#字段组件)：

| 业务需求 | 组件 |
|---------|------|
| 字典下拉 | `FieldDictSelect typeCode="dict_type"` |
| 远程搜索下拉 | `FieldRemoteSelect url="admin/xxx/options"` |
| 远程树 | `FieldRemoteTree url="..."` |
| 远程树选择 | `FieldRemoteTreeSelect url="..."` |
| 远程树级联 | `FieldRemoteTreeCascader url="..."` |
| 组织树选择 | `FieldSysOrgTreeSelect` |
| 组织树 | `FieldSysOrgTree` |
| 部门树 | `FieldDeptTreeSelect` |
| 单位树 | `FieldUnitTreeSelect` |
| 用户选择 | `FieldUserSelect` |
| 用户多选 | `FieldUserSelectMultiple` |
| 组织多选 | `FieldOrgTreeMultipleSelect` |
| 布尔开关 | `FieldBoolean` |
| 日期选择 | `FieldDate` / `FieldDateRange` |
| 数字范围 | `FieldNumberRange` |
| 富文本 | `FieldEditor` |
| 文件上传 | `FieldUploadFile` |
| 图片上传（裁剪/压缩） | `FieldUploadImage` |
| 表格选择 | `FieldTableSelect` |
| 百分比 | `FieldPercent` |
| 表格内嵌 | `FieldTable` |

### 展示视图组件选用指南

在表格列中渲染字段值时使用，均从 `@jiangood/open-admin` 引入，props 详见[api.md「展示组件」](../../../docs/open-admin/api.md#展示组件)：

| 场景 | 组件 |
|------|------|
| 布尔值（是/否） | `ViewBoolean` |
| 布尔值（启用/停用开关） | `ViewSwitch` |
| 审批状态 | `ViewApproveStatus` |
| 图片预览 | `ViewImage` |
| 文件下载 | `ViewFile` / `ViewFileButton` |
| 密码脱敏 | `ViewPassword` |
| 纯文本展示 | `ViewText` |
| 范围展示 | `ViewRange` |

## 第四步：菜单与权限配置

### YAML 菜单定义

业务项目在 `src/main/resources/menu-*.yml` 中定义自己的菜单（Map 格式，key 为菜单 id，`pid` 表达父子关系）。框架的 `SysMenuRepositoryImpl` 扫描 `classpath*:menu.yml` + `classpath*:menu-*.yml` 自动合并，框架默认菜单与业务菜单互不干扰。旧名 `application-menu*.yml` 已不再识别。

```yaml
# src/main/resources/menu-customer.yml
menus:
  customer:
    name: 客户管理
    icon: TeamOutlined
    seq: 20000
  customer-list:
    pid: customer
    name: 客户列表
    path: /customer
    perms:
      - {name: 读取, code: read}
      - {name: 创建, code: create}
      - {name: 更新, code: update}
      - {name: 删除, code: delete}
```

如需要将菜单挂在框架已有菜单下（如挂在"系统管理"下），将 `pid` 指定为框架菜单 id：

```yaml
  customer-list:
    pid: system   # 挂在系统管理菜单下
    name: 客户管理
    path: /customer
```

如需在左侧菜单中用分隔线对菜单项分组，配置 `type: divider`（无需 `name`/`path`，用 `pid` + `seq` 控制分隔线位置）。分隔线仅对左侧菜单生效：

```yaml
  customer-sep:
    pid: customer
    type: divider
    seq: 20500
```

### 权限对应关系

三层权限对应关系：

| 层级 | 配置位置 | 写法 |
|------|---------|------|
| 后端 | Controller `@HasPermission` | `@HasPermission("customer:create")` |
| 前端 | Button `perm` prop | `<Button perm="customer:create">新增</Button>` |
| 菜单 | YAML `perms` | `- {name: 创建, code: read}`（框架自动拼接为 `{menuId}:{code}` 即 `customer-list:read`） |

> 注意：菜单 YAML 中 `code` 填写短名称（如 `read`、`create`），框架的 `MenuDefinition.getPermCodes()` 会自动拼接为 `{菜单id}:{code}`。如需跨菜单复用权限码，可直接填写完整码（包含冒号）。

框架通过 `@HasPermission` 注解 + AOP 切面拦截未授权请求。前端 `PermActions` 和 `Perm` 组件根据当前用户的权限动态显示/隐藏按钮。

## 第五步：验证清单

完成后逐项确认：

### 编译验证
- [ ] `mvn compile` 编译通过
- [ ] 前端 `npm run build` 或 `npm run dev` 正常

### 后端验证
- [ ] `GET admin/{module}/page` 返回正确分页数据
- [ ] `GET admin/{module}/info/{id}` 返回单条数据
- [ ] `POST admin/{module}/create` 新增成功
- [ ] `POST admin/{module}/update` 修改成功
- [ ] `POST admin/{module}/delete` 删除成功

### 前端验证
- [ ] 页面通过菜单访问正常显示
- [ ] 列表数据正常展示
- [ ] 搜索/分页功能正常
- [ ] 新增/编辑弹窗正常
- [ ] 删除操作正常

### 权限验证
- [ ] 无权限用户看不到操作按钮
- [ ] 未授权 API 返回 403

## 代码规范约束

- 后端/前端开发规范（命名、构造器注入、`AjaxResult`、REST 端点等）遵循 [development.md](../../../docs/open-admin/development.md)
- 需要操作日志的端点加 `@Log("业务-操作描述")`；建议补 `detail` 详情（`${#input.name}` 之类），删除等只有 id 的用 `OperationLogContext.setDetail(...)`，详情不要拼敏感字段
- 敏感端点加 `@RateLimit` 限流（如登录、短信验证码）
- Java import 使用框架的全限定名（参见上文模板）；前端 import 使用 `@jiangood/open-admin` 包名
- 直接输出代码，避免冗余说明；确保代码完整可运行

## 参考

需要时查阅框架源码：

- `io.github.jiangood.openadmin.framework.data.specification.Spec` — 动态查询构建器
- `io.github.jiangood.openadmin.framework.data.BaseEntity` — 实体基类
- `io.github.jiangood.openadmin.framework.data.BaseRepository` — Repository 基类
- `io.github.jiangood.openadmin.framework.data.BaseService` — Service 基类（含 `save`、`create`、`deleteById`、`findByField`、`isUnique` 等方法；更新逻辑由业务 Service 显式实现）
- `io.github.jiangood.openadmin.framework.validator` — 自定义校验注解包（`@ValidateMobile`、`@ValidateIdNum`、`@ValidatePassword` 等）
- `io.github.jiangood.openadmin.framework.log.Log` — 操作日志注解
- `io.github.jiangood.openadmin.framework.ratelimit.RateLimit` — 接口限流注解
- `io.github.jiangood.openadmin.util.dto.AjaxResult` — 统一响应体
- `io.github.jiangood.openadmin.util.dto.Option` — 下拉选项 DTO
- `web/src/framework/components/ProTable/` — 表格组件源码
- `web/src/framework/components/FormModal/` — 弹窗表单组件源码
