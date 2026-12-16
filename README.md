# insjiexi

## ins解析下载

Cloudflare Worker 托管静态页面和解析接口。仅供保存自己或已获许可的公开作品。支持直接粘贴分享文字，也可在页面地址后加 `#url=` 和编码后的 Instagram 链接预填。预填不会自动发起付费调用。

### 配置与发布

[线上站点](https://insjiexi.xiweiniboss.workers.dev/) 使用 Cloudflare Workers Builds。推送到 main 后，Cloudflare 在仓库根目录运行 `npm test`，通过后执行 `npx wrangler deploy`。GitHub Actions 单独做测试和试构建，无需部署密钥。

部署令牌由 Cloudflare Workers Builds 管理。轮换时，在 Cloudflare 控制台更新构建配置。解析密钥 `REDFOX_API_KEY` 通过 Worker 的「变量和机密」配置，重新部署沿用已有密钥。人机验证为必填：需同时设置 `TURNSTILE_SITE_KEY` 和 `TURNSTILE_SECRET_KEY`，没配齐时暂停解析（fail-closed），并在 Turnstile 中允许实际站点域名。

用 Node.js 24 执行 `npm ci`、`npm test`、`npm run build`。本地调试运行 `npm run dev`，可在未跟踪的 .dev.vars 中配置 REDFOX_API_KEY。没有密钥时页面提示服务未配置。自动化测试模拟上游，不消耗解析额度。

### 接口与限额

[RedFox Instagram 文档](https://redfox.hk/apis/Instagram) 中，Reels 和 TV 使用 POST /story/api/parseWork/videoDownload/instagram，参数为 url。普通帖子使用 POST /story/api/ins/postDetail，参数为 codeOrUrl。一次提交最多调用一个接口，先去掉链接的跟踪参数。可下载内容取决于上游实际返回，无法保证轮播完整性。预览和下载仅转发允许的 HTTPS 媒体，不跟随跳转。

每个 IP（IPv6 按 /64）每天最多成功解析 30 次，两次提交至少相隔 60 秒。wrangler.toml 的 DAILY_SITE_LIMIT 默认限制全站每天 100 次上游请求，含失败请求。均按北京时间零点重置。计数与临时媒体地址由独立的 SQLite Durable Object 管理，使用 IP 摘要作为计数键。下载凭据有效 30 分钟，上游地址可能提前过期。请勿分享临时链接。

解析获准后会临时占用一个用户成功名额，页面剩余次数已扣除在途预留。解析失败会释放该名额，保留提交时间和全站请求计数。若回写结果未知，未结算的预留在当天继续占位。次日使用新额度，60 秒提交间隔仍从上次准入算起。前一日的成功回写不会扣减新日额度。升级时自动创建预留表，沿用已有计数。

页面沿用同系列站点排版并调整预览和下载交互。原排版参考 [unslop](https://heydamir.design/unslop)（Damir Sokolovsky，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。字体许可见 public/fonts。

### 可露希尔桌宠与在线反馈

`public/pet-chat.js` 和 `src/live-chat.js` 来自 allfeedback 的 shared 目录（aab64ad）。站点标识为 `ins`，与解析共用 Turnstile 配置。通过 PARSE_DB 访问已有对话表，通过 FEEDBACK_BUCKET 读取 pet/ 下的动图并存储聊天附件。无需初始化或重建共享库。

### 显示皮肤

页底可选择可露希尔（默认）、深色和浅色。选择保存在当前域名的 localStorage（jx-skin-v1）。背景采用《明日方舟》可露希尔精二立绘（画师 Liyu黎，[PRTS 资料页](https://prts.wiki/w/可露希尔)，[原图](https://media.prts.wiki/2/21/立绘_可露希尔_2.png)），转换为本地 WebP。美术权利归原权利人所有。像素字及字标字体的来源和许可见 public/fonts/FONT-NOTICE.md。
