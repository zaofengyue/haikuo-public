# 海阔仓库公开版

海阔视界只读公开规则仓库，由维护者统一审核发布，免令牌访问，不支持匿名上传或修改。

- **客户端**：导入 `dist/client/haikuo-public.json`（或使用作者分享的 `.hk小程序.zip` / 口令）。
- **服务地址**：`https://hkpub.zaofengyue.com`
- **更新方式**：打开首页自动同步目录，发现新版客户端时按提示校验并确认覆盖导入。
- **规则来源**：仅发布维护者标记为公开的规则。各规则的原作者均在 `author` 字段保留致谢。

公开版 v13 起支持空目录。所有规则下架后仍可检查客户端更新。使用 v12 时若无法同步空目录，请直接导入[最新公开版客户端](https://hkpub.zaofengyue.com/client/haikuo-public.json)。

## 本机规则核对

从 v16 起，嗅觉浏览器等环境的本机列表和规则详情都未提供作者时，仓库会按名称和版本判断更新。请在更新或回退前核对是否为同一规则。若本机详情读取失败或版本与列表不一致，请刷新后重试。确认期间安装状态、版本或作者信息有变化时，需重新打开详情。

## 订阅其他仓库

从 v14 起，打开「仓库设置 → 订阅管理 → 添加仓库」，输入可信开发者提供的 HTTPS 仓库地址、完整的 `index.json` 地址，或 `海阔仓库订阅￥地址` 分享口令。启用后可在首页切换仓库、聚合搜索，也可单独同步、停用、分享或删除订阅。订阅不会自动安装规则。

从 v17 起，跨来源同名规则不再报错拦截，首页仅显示一张卡片（已装来源优先，其次主仓库），可在详情页查看并切换「其他来源」。

开发者可以使用[模板仓库](https://github.com/zaofengyue/haikuo-sub-template)（[一键创建](https://github.com/zaofengyue/haikuo-sub-template/generate)）或参考[订阅格式说明](SUBSCRIPTIONS.md)与 [developer-kit/](developer-kit/接入说明.md) 里的 `build.py` 独立托管规则。导入第三方规则前请核对来源，规则脚本可能在海阔中运行。

## 部署

在仓库 Secrets 中配置：
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`（限定账号与 `zaofengyue.com`）

推送到 `main` 自动运行测试并部署到 Cloudflare Worker `haikuo-public`（纯 Markdown 改动不触发）。静态文件通过 Cloudflare Workers Static Assets 直出（`run_worker_first: false` + `dist/_headers`），不占用每日 Worker 请求配额。

## 致谢

- 思路参考「道长仓库Pro」及海阔视界社区规则规范。
- 感谢各收录规则的原作者与开源社区维护者。
