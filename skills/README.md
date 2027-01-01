# DSH Enterprise Hub · 内置企业全生命周期技能套件

本目录包含 **9 个开箱即用的脱敏企业级 Skill**，覆盖从**业务调研 → 需求初稿 → 需求预审 → 测试用例 → 研发实现 → 精准测试 → 上线预审 → 故障排查**以及**本地 Agent 互联中台**的完整需求生命周期。

## 技能总览

| 技能名 | 适用阶段 / 角色 | 形态 | 核心能力 |
| :--- | :--- | :--- | :--- |
| [`dsh-hub-client`](./dsh-hub-client/SKILL.md) | 本地 Agent 互联中台（全员） | Skill + 零依赖 CLI | 直连本插件 `POST /api/v1/chat`、任务轮询、会话续接与历史只读查看 |
| [`hub-business-research`](./hub-business-research/SKILL.md) | 阶段 1 · 业务调研（产品/运营/研发） | Skill | 结合共享代码库核实现行业务规则、流程边界与影响范围 |
| [`hub-prd-draft`](./hub-prd-draft/SKILL.md) | 阶段 2 · 需求初稿（产品/运营） | Skill + PRD 模板 | 将粗粒度需求转化为对齐现行系统的标准 PRD 初稿与分角色拍板清单 |
| [`hub-requirement-prereview`](./hub-requirement-prereview/SKILL.md) | 阶段 3 · 需求预审（产品/研发） | Skill | 上线前逻辑闭环与规则冲突检查，输出 `【场景】➔【影响】➔【建议】` |
| [`hub-test-case`](./hub-test-case/SKILL.md) | 阶段 4 · 测试用例（测试/产品/研发） | Skill + 16 列模板 | 结合代码边界与回归面生成 16 列标准功能/冒烟/回归测试用例与待确认边界清单 |
| [`hub-backend-workflow`](./hub-backend-workflow/SKILL.md) | 阶段 5 · 研发工作流（研发本地 Agent） | Skill + 配置脚本 | 两段式推进（方案对齐 → 实现 → 去冗余瘦身 → 独立评审 → 交付） |
| [`hub-junit-runner`](./hub-junit-runner/SKILL.md) | 阶段 5 · 精准测试（Java 研发） | Skill | Maven 方法级精准测试执行与按需生成 IDEA 运行配置 |
| [`hub-release-check`](./hub-release-check/SKILL.md) | 阶段 6 · 上线预审（研发/TL） | Skill + 审查清单 | 五大 P0 代码/资金/安全审查与数据库 SQL 上线红线核验 |
| [`hub-incident-analysis`](./hub-incident-analysis/SKILL.md) | 阶段 7 · 故障分析（研发/测试/运维） | Skill | 证据优先排查框架：先日志后代码、时序链路 1:1 代码印证与三级定界 |

## 双层优先级与覆盖规则（私有优先 > 开源兜底）

无需复制或修改插件源码即可实现**企业私有 Skill 与开源基线双线并行**：

1. **云端 DSH 与租户 Docker 沙箱**：插件以低优先级（`bundled`）自动注册本目录，并在租户容器缺失宿主机同名技能时只读兜底挂载。凡宿主机 `~/.agents/skills/<name>` 已存在同名技能，**永远优先使用企业私有版本**。
2. **本地 Agent 分发（`/.well-known/skills`）**：查找 `wellKnownSkills.skillNames` 时，先查配置的 `skillsDir`，未命中再自动兜底读取本目录。
3. **独立安装到任意本地 Agent**：本目录遵循标准 `skills` 协议，也可直接通过以下命令安装到本机 `~/.agents/skills`：

```bash
npx skills add 0xtangping/dsh-enterprise-hub -g -y
```
