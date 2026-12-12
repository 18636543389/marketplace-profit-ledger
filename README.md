# 电商账本

用于 Ozon、Wildberries 和 Yandex Market 的多店铺订单与财务核对，支持本土与跨境账本、订单明细、成本维护、定价和 Excel 导出。

## 用另一台电脑或另一个 Codex 账号继续

首次接手选 `bzyu/codex-handoff`，合并后选 `main`。先看 [跨设备协作](docs/COLLABORATION.md)、[项目记忆](docs/CODEX_CONTEXT.md) 和 [最近交接](docs/handoffs/)。版本以 package.json 和 Git 提交为准。

## 启动

安装 Node.js 24 或更高版本。在本目录运行 `npm start`，然后在本机浏览器打开 `http://127.0.0.1:47831`。Windows 也可以双击 `开始对账.cmd`。首次打开页面时注册父账号，再添加店铺并设置对应的市场、结算币种和平台授权。

## 运行与数据

程序使用 SQLite，默认将运行数据写入项目下的 `data` 目录。`OZON_DATA_DIR` 可指定独立的数据目录。`OZON_PORT`、`OZON_HOST` 可配置监听地址。经营账本和管理后台使用独立入口，后台地址为 `/admin`。更新线上安装时使用已配置的数据库目录和加密密钥。部署模板位于 `deployment/`。

## 核对和测试

以订单维度核对销售、退款、平台费用、已填 SKU 成本和暂估利润。收款、费用或退款证据不完整时，按页面标记识别待核部分。店铺公共费用按平台扣费日期单列。逐单导出说明见 [逐单核对 Excel](docs/reconciliation-export.md)。

在本目录运行 `npm test` 可执行随包的回归测试。
