# 阶段二后续 · AI 选品 SOP 删除残留清理报告

> 执行日期：2026-11-09
> 执行环境：本地开发环境（Windows + Node.js v24 + node:sqlite）
> 生产环境：**全程未连接、未修改** Cloudflare 生产 D1 / R2 / Pages / Workers
> Git：**未 commit、未 push**；未执行 `git reset` / `git clean` / 覆盖性 `git checkout`
> 验收数据库：`C:\Users\Administrator\AppData\Local\Temp\chunge-verify\chunge-dev.sqlite`（本地 8790 端口所用库）

---

## 一、结论摘要

| # | 事项 | 结论 |
| --- | --- | --- |
| 1 | AI 选品 SOP 内容 | 验收库中为**软删除**（`status='deleted'`），未物理删除 |
| 2 | 后台「工具内容（非课程分类）」区域 | 已从代码中**完全移除**（JS + CSS） |
| 3 | 仅为 AI SOP 服务的分类保护逻辑 | 已移除（`fillCategorySelect` 第 5 参数及专用 optgroup） |
| 4 | 资源分类 11 / 12 | **全部保留**，未删除、未改动状态与名称 |
| 5 | `/tools/ai-sourcing/` 工具入口 | **保留且有效**，由 `tools` 表驱动，不依赖已删除内容 |
| 6 | 六个正式课程分类、五项导航、9 门课程 | **未改动**（分类/导航/权限/发布状态均未被本次清理修改） |
| 7 | 自动化测试 | **251 项全部通过** |
| 8 | 本地回归验证 | 接口/页面 **44/44 通过**；浏览器后台渲染 **3/3 PASS** |
| 9 | 遗留风险 | 2 项需管理员确认（详见第八节），本次未擅自处理 |

---

## 二、AI 选品 SOP 原始记录的删除状态

查询语句：

```sql
SELECT id, slug, title, category_id, access_level, status, created_at, updated_at
  FROM contents WHERE slug LIKE 'ai-sourcing-sop%';
```

验收库实际结果（单条）：

| 字段 | 值 |
| --- | --- |
| id | 10 |
| slug | `ai-sourcing-sop--del-10` |
| title | AI 选品 SOP：从关键词到候选清单 |
| category_id | 12（`prompt` 提示词与 AI 工具包） |
| access_level | member |
| status | **deleted** |
| updated_at | 2026-11-09T12:38:15.269Z |

判定：

- **是软删除，不是物理删除**。删除时 slug 被改写为 `<原 slug>--del-<id>`，这是既有删除逻辑（`/api/admin/contents/:id/delete`），后台列表与计数均排除 `status='deleted'`。
- **无其他同 slug 或同名记录**（验收库内唯一）。
- **无子表引用**：`content_chapters` = 0 条、`content_files` = 0 条。
- 原始开发库（`%TEMP%\chunge-dev.sqlite`）中该记录仍为 `ai-sourcing-sop / published / category_id=12 / member` —— 说明删除只发生在验收库，与本次代码清理无关。

---

## 三、数据库残留查询结果

### 3.1 验收库 contents 状态统计

| status | 条数 | 明细 |
| --- | --- | --- |
| published | 10 | 9 门原课程 + 1 条人工测试课程 `2222`（cat=stage-01） |
| deleted | 2 | id=10 AI SOP、id=21 早期测试课程 `qa-temp-course` |

### 3.2 分类引用

| 分类 | type | 名称 | contents 引用（含已删除） | resources 引用 |
| --- | --- | --- | --- | --- |
| id=11 `sop` | resource | 实操 SOP 与模板 | 0 | 4 |
| id=12 `prompt` | resource | 提示词与 AI 工具包 | 1（仅那条软删除的 AI SOP） | 1 |

结论：AI SOP 删除后，**资源分类 12 上不再有有效内容**，但它仍是资源中心分类（`resources` 表仍有 1 条资料归属），且 `content_categories` 为课程与资源共用表，**不得删除 id=12，也不得删除整张表**。

### 3.3 未被本次清理触碰的数据

- 六个正式课程分类（`stage-01`…`stage-05`、`public-free`）保持 `active`。
- 旧 10 条课程分类（`start`…`growth`）保持 `disabled`，未删除。
- 9 门原课程的分类（`public-free`）、导航栏目、发布状态未被本次清理修改（本次任务未执行任何数据库写操作；回归脚本中的写入均发生在临时副本库）。
- `tools` 表 5 条工具记录保持原样（含 `id=5 ai-sourcing`，published / member）。

---

## 四、后台特殊分组及代码清理清单

### 4.1 已删除（专为 AI SOP 保留）

| # | 文件 | 位置 | 内容 | 处理 |
| --- | --- | --- | --- | --- |
| 1 | `public/assets/js/admin.js` | `renderContents()` 兜底区 | `otherItems` / `uncategorizedItems` 计算，「工具内容（非课程分类）」`<section>`、计数「条内容」、说明文案「此区为工具 / 资料类内容…请勿移入课程分类。」 | 整块删除 |
| 2 | `public/assets/js/admin.js` | `renderContents()` | 随兜底区失效的 `idToSlug` 映射与 `matchedIds` 记录 | 删除 |
| 3 | `public/assets/js/admin.js` | `fillCategorySelect()` | 第 5 参数 `currentCategoryId` 及「工具/资料分类（当前条目不是普通课程）」optgroup（仅为编辑 AI SOP 时保住 cat=12 而加） | 删除，签名简化为 `(select, items, placeholder, mode)` |
| 4 | `public/assets/js/admin.js` | 课程表单 / 资料表单调用点 | 第 5 个实参 `data.item.category_id` / `item.category_id` | 同步删除 |
| 5 | `public/assets/css/admin.css` | L1135–1152 | `.a-accordion-tools`（虚线边框 + 米色底）、`.a-accordion-tools .a-accordion-head`、`.a-accordion-note`（说明条） | 全部删除 |

### 4.2 明确保留（通用功能）

- `STAGE_CATS` 六个正式课程分类常量、六分组手风琴渲染、默认展开会员-01、空分组「暂无课程」、动态课程数量。
- `bindAccordionToggles()` / `toggleAccordion()` / `bindContentRowActions()` 的展开收起与行操作。
- `fillCategorySelect()` 的 `mode="course"`（过滤 `disabled`，只出现六个正式课程分类）与 `mode="resource"`（只出现资料分类）两条通用分支——**资料管理功能不受影响**。
- `NAV_LABEL`（含 `member: "图文实战课程"`）与五项导航栏目。
- `.a-accordion` / `.a-accordion-group` / `.a-accordion-head` / `.a-accordion-arrow` / `.a-accordion-body` / `.a-empty-row` 等通用样式。

### 4.3 `public/_worker.js`

**本次未修改**。只读核查结论：

- `MEMBER_TOOL_GUIDE_SLUGS = ["ai-sourcing-sop"]`（L1327）与 `MEMBER_COURSE_GUIDES["ai-sourcing-sop"]`（L1375）、`"ai-sourcing-sop": ["ai-sourcing"]`（L1445）为基于 slug 的展示层静态配置。内容删除后：
  - `MEMBER_TOOL_GUIDE_SLUGS` 过滤条件变为 no-op（列表里已无该 slug）；
  - `MEMBER_COURSE_GUIDES` 只在按 `row.slug` 渲染详情时命中，无对应记录即不会生成任何链接，**不会产生失效入口**。
- 这些配置与课程分类、六分组、导航、权限无关，删除或改写风险大于收益，本次保留并在第八节记录。

---

## 五、资源分类 11、12 保留情况

| 分类 | 处理 | 依据 |
| --- | --- | --- |
| id=11 `sop`（实操 SOP 与模板，resource / active） | **原样保留** | 资源中心分类，`resources` 表归属 4 条资料 |
| id=12 `prompt`（提示词与 AI 工具包，resource / active） | **原样保留** | 资源中心分类，`resources` 表归属 1 条资料；仅因 AI SOP 软删除而暂无有效 contents |

- 未删除 id=12，未删除 `content_categories` 表，未修改任何 resource 分类的 `name` / `slug` / `status` / `sort_order`。
- 后台「资料」表单的分类下拉（`mode="resource"`）仍完整列出这两个资料分类，资料新建/编辑不受影响。

---

## 六、工具入口与阶段 01 引用检查结果

| 检查项 | 结果 | 说明 |
| --- | --- | --- |
| `/tools/ai-sourcing/` | **有效，保留** | 由 `tools` 表（id=5，published / member）与 `computeTool("ai-sourcing")` 驱动，与已删除的 contents 记录无关；未登录访问 302 引导登录，非 404 |
| `MEMBER_STAGE_MAP.s1.tools` 含 `"ai-sourcing"` | **保留** | 指向工具（tool），不是已删除的内容（content），不属于失效引用 |
| 会员首页常用工具入口 | 正常 | 工具卡片来自 `tools` 表，AI 选品 SOP 工具入口照常显示 |
| 首页课程推荐 / 最近更新 / 全部课程目录 | 正常 | 首页「最新免费课程」按 contents 渲染，已删除内容不再出现（回归 C1/C2 通过） |
| 会员课程目录 | 正常 | 不含 `ai-sourcing-sop`（回归 C10 通过） |
| 课程详情兼容路由 `/member/app/courses/ai-sourcing-sop` | **404（预期）** | 兼容路由依赖 content slug，内容被管理员删除后自然 404；这是数据删除的预期结果，非代码缺陷，也未产生新的残留入口 |
| 公开详情路由 `/library/ai-sourcing-sop/` | 404 | 同上 |

结论：唯一变化的入口是「指向该内容本身的详情链接」，删除内容后返回 404，前端各列表（首页 / 公开课程 / 会员目录 / 最近更新）均已不再生成该链接；**工具库入口 `/tools/ai-sourcing/` 与阶段 01 工具引用属独立工具功能，不能因名称相似而删除**，本次保留。

---

## 七、修改文件清单与验证结果

### 7.1 本次修改

| # | 文件 | 改动 |
| --- | --- | --- |
| 1 | `public/assets/js/admin.js` | 删除「工具内容（非课程分类）」兜底分组（含说明文案、专用样式类、计数）；删除 `idToSlug` / `matchedIds`；`fillCategorySelect` 去掉 AI SOP 专用第 5 参数与 optgroup，并同步两处调用 |
| 2 | `public/assets/css/admin.css` | 删除 `.a-accordion-tools`、`.a-accordion-tools .a-accordion-head`、`.a-accordion-note` |
| 3 | `tests/worker.test.mjs` | 第 35 组断言由「必须包含工具内容区」改为「必须不存在」，并新增 4 条断言：无 `a-accordion-tools`、无 `a-accordion-note`、无 `currentCategoryId`、`admin.css` 无对应样式 |
| 4 | `docs/27-阶段二后续AI选品SOP删除残留清理报告.md` | 本报告（新增） |

**未修改**：`public/_worker.js`、`db/migrate-stage2-v1.mjs`、`db/rollback-stage2-v1.mjs`、`db/seed.sql`、`docs/15–26`、`public/assets/css/member.css`、`public/data/roadmap.json`。

### 7.2 自动化测试

```
node tests/worker.test.mjs
→ 共 251 项服务端测试全部通过
```

第 35 组（阶段二专项）关键断言：

- 六分组固定顺序 `stage-01…stage-05, public-free`，默认仅展开会员-01；
- 课程下拉过滤 `disabled`；
- 空分组显示「暂无课程」；
- **不再包含**「工具内容（非课程分类）」/ `a-accordion-tools` / `a-accordion-note` / `currentCategoryId`；
- `admin.css` 已无工具内容区专用样式。

### 7.3 本地回归验证（44 项）

使用独立临时副本库（复制验收库后注入一次性管理员与会员会话，端口 8791），逐项结果（另含 1 项服务启动检查，合计 44 项）：

| 分组 | 覆盖内容 | 结果 |
| --- | --- | --- |
| A（9 项） | admin.js / admin.css 清理结果与通用样式保留 | 9/9 PASS |
| B（21 项） | 管理员登录、后台页面容器、六个正式分类、旧 10 条 disabled、资源分类 11/12、列表不含已删除 AI SOP、无越界分类、分组计数、课程回显、新建→发布→下架→删除、资料管理 5 条与分类分布 | 21/21 PASS |
| C（13 项） | 首页免费课程列表、公开课程页、匿名会员页 302、`/tools/ai-sourcing/` 302、会员首页/课程目录/工具库 200、无 AI SOP 链接、已删除详情 404 | 13/13 PASS |

补充说明：临时副本库启动时 `db/seed.sql` 会把 AI SOP 重新插回（`INSERT OR IGNORE`），脚本先按管理员的实际操作再次软删除，使副本库与验收库现状一致后再校验（该现象列入第八节风险）。

### 7.4 真实浏览器验收（临时副本库 + 一次性管理员）

| # | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 后台课程管理只显示六个正式课程分组 | PASS | 页面快照可见「会员-01…会员-05」「首页-免费课程」六个分组标题 |
| 2 | 不再出现「工具内容（非课程分类）」区域 | PASS | 页面快照与整页截图均无该文案/区域 |
| 3 | 新建课程分类下拉只有六个课程分类 | PASS | 下拉为「未分类 + 6 个有效课程分类」 |

> 说明：浏览器验收运行在临时副本库（含一次性测试账号），**未使用、未修改验收库与生产库**。

---

## 八、Git 工作区状态

`git status --short`（清理完成后）：

```
 M public/_worker.js
 M public/assets/css/admin.css
 M public/assets/css/member.css
 M public/assets/js/admin.js
 M public/data/roadmap.json
 M tests/dev-server.mjs
 M tests/worker.test.mjs
?? db/migrate-stage2-v1.mjs
?? db/rollback-stage2-v1.mjs
?? docs/15 … docs/27（阶段一/三/四与阶段二全部交付文档）
```

- 已跟踪文件仍为 7 个（与清理前一致，无新增、无删除；其中本轮仅 `admin.js`、`admin.css`、`worker.test.mjs` 有追加改动）。
- 未跟踪：阶段二迁移/回滚脚本、docs/15–27。
- 未执行任何 Git 写操作；`docs/15–26` 与此前已验收修改完整保留。

---

## 九、尚未处理的风险（需管理员确认）

| # | 风险 | 影响 | 本次处理 |
| --- | --- | --- | --- |
| 1 | `db/seed.sql` 仍包含 AI SOP 的 `INSERT OR IGNORE`（slug `ai-sourcing-sop`、`category_id` 指向 `prompt`、member、published） | 本地 dev-server **每次启动都会把已删除的 AI SOP 重新插回**；且因后台工具区已移除，重新插入的记录不属于六个课程分类，将**不出现在后台课程列表的六个分组中**（接口仍返回该行） | **未修改 seed 数据**（任务禁止擅自修改内容）；建议后续单独授权：把该条改为 `public-free` + free，或从 seed 移除 |
| 2 | 验收库中 9 门原课程的 `access_level` 现状均为 `free`（updated_at 2026-11-09T12:48–12:51），与 docs/25 交付时「3 free / 6 member」不同 | 会员中心按 `access_level='member'` 统计，会员课程数量会与交付文档不一致 | **本次未写任何数据**；变更来源为验收库上的人工操作，请管理员确认是否符合预期 |
| 3 | AI SOP 为软删除，记录仍挂 `category_id=12` | 资源分类 12 的 `contents` 引用数为 1（已删除内容），不影响资源中心展示 | 按边界不物理删除；如需彻底清理需单独授权 |
| 4 | `MEMBER_TOOL_GUIDE_SLUGS`、`MEMBER_COURSE_GUIDES["ai-sourcing-sop"]` 成为 no-op 配置 | 无功能影响，无失效链接 | 保留，避免改动已验收的会员端逻辑 |
| 5 | 生产环境未连接 | 无法确认生产库是否同样已删除、生产 seed/初始化流程是否含该条 | 未操作，等待单独授权 |

---

## 十、边界确认

- 未连接或修改 Cloudflare 生产 D1；未修改生产 R2；未部署 Pages / Workers。
- 未执行 `git commit` / `git push` / `git reset` / `git clean` / 覆盖性 `git checkout`。
- 未删除或覆盖 docs/15–26 及此前已验收的文件与文档（docs/26 中对旧工具内容区的描述保留原文，本报告记录其已被移除）。
- 未删除任何资源分类或共用分类数据；六个正式课程分类、旧 10 条 disabled 分类、五项导航栏目、9 门课程均未改动。
- 本次完成后停止，等待管理员审查本报告并单独授权下一步操作。
