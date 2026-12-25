<p align="center"><img src="banner.jpg" alt="GitHub 构建进度" width="100%"></p>

# GitHub 构建进度 — Muse Space 脱敏源码

这是 Muse「GitHub 构建进度」Space 的脱敏源码，可按下方说明部署到自己的 Muse 或本地运行。

实时显示两个 GitHub 仓库的 Actions 构建进度：到哪一步、每步几点开始、花了多久、排队等机器多久；历史构建可展开看步骤。浅色主题自适应深色，自动刷新 10/20/30 秒（默认 30，只刷动态区不整页闪），正在构建的卡排上面、已结束的下沉。

脱敏说明：仓库是占位符，不含任何人的令牌、账号信息。令牌由使用者自己生成、只存服务端。

## 在 Muse 里部署（推荐）

把这个压缩包发给你的 Muse，然后发这一句（把仓库换成你自己的）：

> 把这个压缩包里的源码部署成一个全栈空间，名字叫「构建进度」。两个仓库改成 `你的用户名/仓库1` 和 `你的用户名/仓库2`，显示名分别叫「项目一」「项目二」（按需改）。服务端动作照源码里的接口做：getBuilds、getRunSteps、setToken、getTokenStatus、clearToken；令牌只存服务端、保存前验证、永不回显，设置成功后隐藏令牌输入区。前端照 client/app.js 和 client/style.css 的界面与交互做，不要改功能。

部署好后打开空间，底部粘贴你的只读令牌保存即可（不填也能用，只是公开接口额度低、容易被限流）。

## 本地直接跑（不用 Muse 也行）

需要 Node 18+ 或 Bun：

```bash
cp config.example.json config.json   # 改成你自己的两个仓库
node server/server.js                # 或 bun server/server.js
# 打开 http://localhost:8787
```

也可以不改配置文件，用环境变量：

```bash
REPO_1=你的用户名/仓库1 REPO_2=你的用户名/仓库2 NAME_1=项目一 NAME_2=项目二 node server/server.js
```

## 令牌怎么准备

GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token：

- Repository access：Only select repositories，只选要看的那两个仓库
- Permissions → Repository permissions → Actions：Read-only（Metadata 会自动带 Read-only）
- 生成后在空间底部粘贴保存；保存前服务端会验证它能读两个仓库的 Actions，验证不过不存

令牌只存在服务端（本地跑时是 `.token.local`，已在 .gitignore 里；也可设环境变量 `GITHUB_TOKEN`），接口永不回传令牌本身，状态只报末 4 位。不要把令牌写进 config.json 或发给别人。

## 文件说明

- `config.example.json` — 配置模板：标题、两个仓库（显示名/owner/repo）、历史条数
- `server/server.js` — 服务端：拉 GitHub API（actions/runs、runs/{id}/jobs）、缓存兜底、限流时显示过期数据、令牌验证与保存、页面与接口服务
- `client/app.js` — 前端交互：卡片渲染、步骤折叠（默认只显当前行）、历史展开懒加载、自动刷新、令牌区显隐
- `client/style.css` — 样式：浅色 + 自适应深色、手机窄屏优先

## 接口（服务端动作对照）

- `GET /api/builds`（getBuilds）：两个仓库最新构建 + 最新一次的步骤 + 历史列表 + 剩余额度；GitHub 拉不到时返回缓存并标 `stale`
- `GET /api/run-steps?repoIndex=0&runId=123`（getRunSteps）：某次历史构建的步骤，展开时才拉
- `GET /api/token-status`（getTokenStatus）：有没有令牌、是否有效、末 4 位
- `POST /api/token`（setToken）：`{"token":"..."}`，验证通过才保存
- `DELETE /api/token`（clearToken）：删掉已存令牌，回落公开 API
