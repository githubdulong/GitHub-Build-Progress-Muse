<p align="center"><img src="banner.jpg" alt="GitHub 构建进度" width="100%"></p>

# GitHub 构建进度 — Muse Space 脱敏源码

这是 Muse「GitHub 构建进度」Space 的脱敏源码（TypeScript 全栈版），可部署到自己的 Muse。黑白扁平 iOS 原生风：系统灰底白卡、深色纯黑 + 深灰卡、字重收细、状态绿/红小字，无拟物、无渐变光晕。

实时显示三个 GitHub 仓库的 Actions 构建进度：到哪一步、每步几点开始、花了多久、排队等机器多久；历史构建可展开看步骤。自动刷新 10/20/30 秒（默认 30），正在构建的卡排上面、已结束的下沉。

脱敏说明：三个仓库都是占位符，不含任何人的令牌、账号信息。令牌由使用者自己生成、只存服务端数据库（owner-only），不靠浏览器缓存，设置持久化、重开不丢。

## 本次更新（UI 修复版）

- 新增第三个仓库：别人名下的官方仓也能盯（显示名可自定义，如「某某（官方仓）」）。Fine-grained 令牌勾不了别人名下的仓库，所以官方仓带令牌读不到时自动走公开接口兜底（它本身是公开仓），令牌不用为它重生成。
- 排队/重排时间修复：排队与总耗时从本次尝试的重新排队起点（`run_started_at`）算，不再把上一次尝试的等待累进来（曾把真实排队 9 秒显示成 14 小时 35 分）。
- 排队中被取消、从未拿到机器的构建如实显示「排队等待 X 后被取消，未拿到机器」，不再把等待算成构建时间。
- 多 job 分组计时，跳过的 job 不参与；已跳过步骤不显示假耗时，步骤中文名修正。
- 补齐「需要批准 / 启动失败」等状态翻译；版本号从分支/标签提取；新增 workflow 名与触发事件。
- 额度按令牌 / 公开分开显示；令牌验证直读自己名下的仓库；排队/构建中耗时每秒跳动；折叠时优先显示失败步骤；单个仓库拉取失败只挂该卡。

## 在 Muse 里部署

把本仓库源码发给你的 Muse，部署成全栈 Space 后，改 `server/src/actions.ts` 顶部的 `PROJECTS` 数组为你自己的三个仓库（显示名 / owner / repo，第三个可以是别人名下的公开官方仓）。

打开空间后在底部粘贴你的只读令牌保存即可（不填也能用，只是公开接口额度低、容易被限流）。令牌只存服务端、保存前验证、永不回显，设置成功后隐藏令牌输入区。

## 令牌怎么准备

GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token：

- Repository access：Only select repositories，只选自己名下要看的仓库（别人名下的官方仓勾不了，走公开接口即可）
- Permissions → Repository permissions → Actions：Read-only（Metadata 会自动带 Read-only）
- 生成后在空间底部粘贴保存；保存前服务端会验证它能读自己名下仓库的 Actions，验证不过不存

不要把令牌写进代码或发给别人。

## 文件说明

- `server/src/actions.ts` — 服务端动作：getBuilds（三个仓库最新构建 + 任务/步骤分组 + 历史 + 额度，单仓失败只挂该卡，全部失败返回缓存标 stale）、getRunSteps（历史构建步骤，展开时才拉）、setToken / getTokenStatus / clearToken（令牌验证、保存、状态、删除）
- `server/src/schema.ts` + `drizzle/` — settings 表（令牌与设置服务端持久化）
- `client/src/App.tsx` — 前端：卡片渲染、步骤折叠、历史展开懒加载、自动刷新、令牌区显隐
- `client/src/theme.css` — 黑白扁平 iOS 风样式，浅色 + 自适应深色、手机窄屏优先
- `banner.jpg` — 仓库排头图
