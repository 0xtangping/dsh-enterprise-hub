---
name: hub-junit-runner
description: "Use for Java JUnit targets. Default to fast, targeted Maven method-level test execution (-Dtest=Class#method), avoiding workspace build pollution. Optionally create IntelliJ IDEA .run/*.run.xml configs when explicitly requested."
license: MIT
---

# Java 精准测试执行（`hub-junit-runner`）

用于 Java JUnit 测试的执行与配置管理。**默认优先使用 Maven 命令行执行精准方法级测试**，避免多模块工作区全量构建污染；仅在明确要求时才生成 IntelliJ IDEA `.run/*.run.xml` 配置。

## 核心原则

1. **默认优先 Maven 命令行**：在多模块仓库中，IDEA 图形构建易触发全量 Make 并被无关模块报错阻断；Maven CLI 环境纯净无状态，与 CI 行为一致。
2. **方法级精准执行（Target-Only Testing）**：默认只跑本次改动直接对应的方法（`-Dtest=ClassName#methodA+methodB`），避免无关存量用例干扰，秒级闭环。
3. **按需生成 `.run` 文件**：能用 Maven 执行时默认不落盘 `.run/*.run.xml`，保持工作区整洁。

## 路径一：Maven 精准执行（默认首选）

多模块工程在父工程根目录通过 `-pl <module> -am` 仅构建目标模块及其上游依赖：

```bash
mvn -pl <module> -am test \
  -DfailIfNoTests=false \
  -DskipTests=false \
  -Dtest=<TestClass>#<methodA>+<methodB>
```

示例：

```bash
mvn -pl order-service -am test \
  -DfailIfNoTests=false \
  -DskipTests=false \
  -Dtest=OrderSettlementIntegrationTest#testCreateOrderIdempotent+testRefundRollback
```

- **成功准入**：Surefire 输出 `Tests run: N, Failures: 0, Errors: 0, Skipped: 0`（`N` 等于指定方法数）且 `BUILD SUCCESS`。
- **常见排查**：
  - `Blocked mirror for repositories: maven-default-http-blocker`：Maven 3.8+ 拦截内部 HTTP 私服，可通过 `-s` 指定含镜像放行的 `settings.xml`；
  - `No tests matching pattern`：核对类名、方法名与 JUnit 4/5 注解是否匹配。

## 路径二：生成 IDEA `.run` 配置（仅明确要求时）

在项目 `.run/<ConfigName>.run.xml` 写入 `ProjectRunConfigurationManager` 配置，且避免在 `<method v="2" />` 中启用全局 Make：

```xml
<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="OrderSettlementIntegrationTest#testCreateOrderIdempotent" type="JUnit" factoryName="JUnit">
    <module name="order-service" />
    <option name="PACKAGE_NAME" value="com.example.order" />
    <option name="MAIN_CLASS_NAME" value="com.example.order.OrderSettlementIntegrationTest" />
    <option name="METHOD_NAME" value="testCreateOrderIdempotent" />
    <option name="TEST_OBJECT" value="method" />
    <method v="2" />
  </configuration>
</component>
```
