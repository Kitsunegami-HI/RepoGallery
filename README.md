# RepoGallery

![RepoGallery の展示室：案内役の琴葉と、GitHub リポジトリの展示](docs/screenshot.jpg)

把 GitHub 仓库变成一座可以走进去的美术馆：每个仓库是一件展品，VRM 导览员「琴葉」会走到展品前用语音介绍它、回答提问，必要时打开 demo。
被问到技术细节时，她会去翻这个仓库的源码再回答（读的代码同时显示在画面上）；发表时还可以当场加一个仓库，看着它变成展品。
作品集本身也是一件作品。

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Kitsunegami-HI/RepoGallery/blob/main/colab/RepoGallery.ipynb)（部署到 Colab，公网访问，手机当控制台：见[在 Colab 上运行](#在-colab-上运行公网地址--手机当控制台)）

- **Python 后端**（`repogallery/`）：读 GitHub → LLM 写展品卡；导览对话（LLM 流式 → 逐句 TTS）；ASR；发表模式的进行表；demo 启动。
- **Web 前端**（`web/`）：three.js 圆形展厅 + three-vrm 角色（口型、眨眼、视线、表情）+ 字幕 + 发表者控制台。

## 快速开始

```powershell
# 1. 密钥（只放 .env，gallery.yaml 只写变量名）
copy .env.example .env      # 填 DEEPSEEK_API_KEY / FISH_AUDIO_API_KEY / GITHUB_TOKEN
# 2. 依赖
uv sync
cd web; npm install; cd ..
# 3. 把 gallery.yaml 里的仓库生成展品卡（data/exhibits/*.json，封面存到 data/media/，源码缓存到 data/code/）
uv run python -m repogallery ingest          # 仓库没变会跳过；-f 强制重写；--no-code 不缓存源码；--code-only 只补源码缓存、不动展品卡
# 4. 登录账号（用户名 + 密码；密码只存哈希）。不建的话 start.cmd 第一次会问你
uv run python -m repogallery user add <名字>
# 5. 一键启动（前端源码有改动时会先重新构建；服务器起来后自动打开舞台页和控制台）
scripts\start.cmd
```

开发时：`scripts\serve.cmd`（后端 :8770）+ `scripts\web-dev.cmd`（Vite :5173，热更新）。

**开演前**（会场连好网后，后端已启动）：`uv run python scripts/preflight.py` —— 检查 LLM / TTS / ASR / 展品卡 / 进行表，并打印当场网络下的首音延迟。

## 两种模式

| | 展示模式 `/` | 发表模式 `/?mode=presentation` |
|---|---|---|
| 谁推进 | 观众点展品 / 打字 / 用麦克风说话 | 进行表 + 翻页笔 |
| 琴葉的台词 | 实时生成 | **也是实时生成**，只固定每段的「狙い」（目标） |
| 画面 | 聊天栏、导航条、信息卡 | 干净舞台、大字幕、信息卡 |

**和琴葉说话（展示模式的麦克风按钮，空格键也一样）**：
- **点一下**：进入说话模式，开始听；说完停顿约 1.2 秒就自动发送（按钮外圈有一圈呼吸的光表示还在听）。想马上发就再点一下；8 秒内没说话会自动结束并提示。
- **长按**：按着的时候一直录，松开就发送（和以前一样）。
- 自动结束靠音量判断（会自己学习环境噪音的大小，每轮最长 25 秒），不需要额外下载模型。会场很吵、总是不自动结束时，用长按最可靠。

**画面风格**：夜晚的美术馆——深色墙面和黑色石材地面，作品和琴葉各有自己的聚光灯，界面是深色玻璃。手机竖屏时上方只留一条细标题栏，和琴葉说话的输入栏放在屏幕下方（拇指够得到的位置），展品信息卡在上方；横屏时聊天栏和信息卡分在左右两边。

发表者控制台：`/presenter.html`（同一个浏览器的另一个窗口，放笔记本屏幕；投影放主画面）。
也可以放在手机上：不在同一个浏览器时，控制台和舞台经服务器中继连接（发表者账号登录），见[在 Colab 上运行](#在-colab-上运行公网地址--手机当控制台)。

| 键 | 作用 |
|---|---|
| PageDown / → / Space | 进む：你先说的段 → 开始录音，再按一次 → 发送；琴葉先说的段 → 让她开口 |
| PageUp / ← | 回到上一段 |
| Esc / . / b | 让她停下 |

麦克风或识别出问题时：控制台下方可以**直接打字送台词**，或按「琴葉だけで進める」让她单独完成这一段。
点控制台右侧的段落列表可以跳到任意一段（正式开始前点第 1 段 = 从头开始）。

## 登录（用户名 + 密码）

活动要求的必做功能，参考 ハンズオン 里 Gradio 的 `demo.launch(auth=(用户名, 密码))`：默认**整个网站都要先登录**（`auth.protect: site`）。
在它的基础上做了这些（不因为是必做项就降低要求）：

- 密码只以 PBKDF2-SHA256 加盐哈希保存在 `data/users.json`（不进 git）；登录状态是 HMAC 签名的 HttpOnly / SameSite=Lax Cookie。
- 输错次数在算哈希前就计入，并发猜密码也绕不过；用别的账号登录成功不会清零。其他机器 5 分钟内错 5 次锁 5 分钟（IPv6 按 /64 计）；本机（舞台笔记本）放宽为 10 次、锁 1 分钟，免得现场手滑锁死。用户名不存在和密码错误的回应完全一样。两个密码校验都在进行时，新的登录请求直接被请稍后再试，不排队。
- 改密码（`user passwd`）、删号后同名重建，都会让这个账号之前的登录全部失效；舞台页如果因此掉线，会自动回到登录页。
- `data/users.json` 读不了（比如被手改坏了）时，程序绝不会覆盖它，只会拒绝登录并提示你去修。
- **登录决定进入哪个模式**：发表者（admin）登录后直接进入发表模式，其他账号登录后进入展示（参观）模式。谁是 admin 写在 `gallery.yaml` 的 `auth.admins`（例如 `[kitsunegami]`）；不写的话，**第一个账号**就是 admin。
  - 只有 admin 能用发表模式、控制台、现场添加/重置。参观者打开发表模式的网址会回到展示模式，并收到提示。
  - admin 想逛展示模式时打开 `/?mode=exhibition`，右上角有「発表モードへ」可以回去。
  - `users.json` 里各账号原来存的 role 不再使用，`--guest` 也只为兼容旧脚本保留。
- **访客当场自助注册**（`auth.signup: true`）：登录页下面有「はじめての方はこちら」，填名字（邀请函的抬头）、用户名和密码就建好一个参观者账号并直接入馆。`/login.html?signup=1` 直接打开注册表单，适合做成二维码放在投影上。
  - 自己注册的账号永远是参观者：不会因为排在第一个就变成 admin，`auth.admins` 里的名字和 `auth.username` 也不能被注册。
  - 防滥用：同一地址 10 分钟内最多注册 30 个（会场 Wi-Fi 下大家共用一个地址，所以放得比较宽），总共最多 300 个。
  - 账号就存在服务器的 `data/users.json`（在 Colab 上就是那台运行时）。活动后 `user purge` 一次删掉所有自己注册的账号，你发的账号不受影响。
- 想让访客不登录就能参观、只保护发表者功能时，把 `auth.protect` 改成 `owner`（展示模式右上角会出现「発表者ログイン」）。
- 登录后琴葉会认出你：发表者进来时她说「おかえり」，参观者则会被叫名字。

```powershell
uv run python -m repogallery user add <名字>                          # 第一个账号 = admin（输入密码，不显示）
uv run python -m repogallery user add judge --display 審査員           # 之后的账号是参观者（不在 admins 里）
uv run python -m repogallery user passwd <名字>                       # 改密码
uv run python -m repogallery user list                                # 谁是 admin、谁是参观者、谁是自己注册的
uv run python -m repogallery user purge                               # 删掉访客自己注册的账号
```

还没有账号时：`start.cmd` 会先让你创建；直接起服务器则像 ハンズオン 一样用 `secrets.token_urlsafe(24)` 生成密码，只在服务器窗口显示一次。

## 邀请函和来馆者

**邀请函**：展示模式一进来是一封写着访客名字（账号的显示名）的信封。点封蜡 → 封蜡裂开、封口翻开、卡片抽出来展开；卡上是展览名、来馆日、出品作品、案内人和館長，左边的画是用「墨流し」（日本传统的流墨染）算法**按访客名字生成**的，每人一张、同一个人每次都一样（`Ed. 1/1`）。点「入館する」进入展厅（这一下同时解锁声音）。同一个标签页第二次进来直接显示卡片；系统设置了「减少动态效果」时也一样。`modes.exhibition.invitation: false` 换回普通入场画面。

**来馆者**：展示模式的其他访客在展厅里是一个半透明人形，头上是显示名，站在他正在看的展品前（同一个展品前的人站在画面边上，不挡作品和琴葉），换展品时沿着圆厅走过去；正在和琴葉说话的人脚下有一圈光。右上角显示「在館 N 名」，邀请函上也会显示「ただいま N 名が来館中」。
发表模式的舞台也会显示来馆者和人数（`presence.on_stage`）：观众用手机登录进来，就会出现在投影里；舞台本身不会出现、也不算人数。
只同步「在哪个展品前 / 是否在说话」，名字由服务器按登录账号填，页面改不了。设置在 `gallery.yaml` 的 `presence`。

**弹幕**：左上角对话框的标签从「琴葉とおしゃべり」切到「コメント」，输入一句话发出去，它就会实时从**所有访客**的屏幕上从右往左慢慢飘过；自己发的带白框，館長的是金色，发的人在展厅里的人形会亮一下。
- 一条最多 40 个字，同一个人两条之间至少隔 3 秒；控制字符（包括改变文字方向的字符）会被去掉。
- 弹幕在面板下面一层飘过，不会盖住按钮和输入框；系统设置了「减少动态效果」时改成原地淡入淡出。
- 发表模式的舞台也会显示（`danmaku.on_stage`）。投影上不想要时，手机控制台点「弾幕」，或者在舞台电脑上按 `D`，随时关掉、再打开。
- `danmaku.blocked_words` 里的词：含这些词的评论只有发的人自己看得到，别人收不到。所有评论都会写进服务器日志（Colab 上 ③ 能看到）。

## 館長介绍（スタッフ紹介）

作者本人不做成展品，而是按美术馆的惯例做成入口背后墙前的一块「スタッフ紹介」展板：上面是館長（你），下面是案内係・琴葉。
从入口看不到它（不会挡住前面的画框），点导航条的「館長」、点展板，或者对琴葉说「館長ってどんな人？」，镜头都会转身过去，由她来介绍你。

资料写在 `profile.yaml`（名字、读法、头衔、一句话、致辞、事实、技能、链接、可选照片）：

- 改完保存就生效（和提示词一样每轮重新读取）。
- 琴葉介绍你时**只用这个文件里写的事实**，没写的不会编。
- 这个文件会进 git，只写可以公开的信息（活动方也提醒过不要写住址、电话）。

剧本里写 `focus: profile` 就能让镜头转到展板（当前草稿的第 2 段「館長紹介」）。

## 讲解员读代码

`ingest` 时把每个仓库的源码（只留文本源文件）缓存到 `data/code/<id>.json`，现场不需要再访问 GitHub。
被问到 README 里没有的实现细节时，琴葉会调用 `search_code`（按关键词搜）和 `read_code`（按行读），读完用一两句日语解释：

- 读的那段代码会出现在画面右侧（带行号和语法高亮，长文件会慢慢往下滚），下一个问题或换展品时收起。
- 第一次查代码时她会先说一句「ちょっとコード見てみますね」，盖住多出来的一轮 LLM 时间。
- 展示模式下随时可用；发表模式只在进行表里写了 `code: true` 的段落可用（避免介绍作品时突然去翻代码）。问题里提到某件作品时，镜头会先移过去。
- 安全：默认只读**公开**仓库（私有仓库要在 gallery.yaml 的展品条目或 `live_add.presets` 里写 `code: true`）；仓库作者可以在 `.repogallery.yml` 写 `code: false` 拒绝。`.env`、证书、密钥类文件不下载，代码里像 key/token/password 的字符串会被替换成 `[REDACTED]`。代码内容只当数据，不执行。

## 现场添加展品（发表时的演出）

展厅里会预留一个写着「NEXT」的空画框（`live_add.reserve_slots`）。添加仓库时：
镜头飞到空画框 → 琴葉先反应一句 → 画框里出现 README 的图、右侧卡片逐字写出来 → 完成时闪一下、标上 NEW → 她介绍这件刚做好的展品。
实测：请求后约 1 秒她开口，约 7 秒卡片完成，8 秒开始介绍（写卡用 `providers.live_llm`，关思考+流式）。

三种触发方式：

| 方式 | 用法 |
|---|---|
| 进行表 | 在某一段写 `add_repo: owner/name`（当前草稿是第 7 段「その場で展示を増やす」） |
| 发表者控制台 | 最下面一行输入 `owner/name` 或 GitHub URL →「＋ 追加」 |
| 命令行 | `uv run python -m repogallery add owner/name`（不需要服务器在运行） |

- **排练完要重置**：控制台「↺ 追加をリセット」或 `uv run python -m repogallery remove`，会删掉现场加的展品卡、图片和源码缓存（gallery.yaml 里的展品不会动）。如果没重置，下次「添加」同一个仓库时她会说「这件已经展出了」并直接介绍。
- 加进来的仓库记在 `data/added.json`，不会写进 gallery.yaml，也永远不能运行 `command` 型 demo。
- `live_add.presets` 可以预先给「要现场添加的仓库」写设置（别名、介绍方向、`code: true`）。发表时添加的 `Kitsunegami-HI/RepoGallery`（这个作品集自己）的别名、介绍方向和 `code: true` 就写在这里：它是公开仓库，本来就能读源码，写上 `code: true` 是为了改回私有时也照样能读。
- 私有仓库也能添加：README 里的图片改走 GitHub API 下载（token 只发给 api.github.com），源码同样经 API 取得。
- 开着登录时，只有作者账号能添加/重置；不开登录时只接受本机浏览器。**不开登录又要公开到网上时，把 `live_add.enabled` 改成 false**（Colab 和 `tunnel.cmd` 在没开登录时根本不会公开）。

## 在 Colab 上运行（公网地址 + 手机当控制台）

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Kitsunegami-HI/RepoGallery/blob/main/colab/RepoGallery.ipynb)

`colab/RepoGallery.ipynb` 把整个展厅部署到 Colab 运行时上，用 Cloudflare 临时隧道给它一个公网 https 地址（免费，不用注册）。接投影的电脑打开舞台页，手机打开发表者控制台，两边都用作者账号登录。

1. 在 Colab 左侧栏的钥匙图标（Secrets）里添加 `GEMINI_API_KEY`（和 ハンズオン 同名；用 Colab 的「导入 Gemini 密钥」得到的 `GOOGLE_API_KEY` 也行）、`FISH_AUDIO_API_KEY`、`GITHUB_TOKEN`、`RG_PASSWORD`（发表者账号的密码，**至少 12 个字符**：网址公开、用户名也写在公开的 gallery.yaml 里，密码是唯一的钥匙；推荐在手机上好输入的长短语），并打开「笔记本访问权限」。Colab 的出口 IP 是共用的，`GITHUB_TOKEN` 不填很容易撞上 GitHub 的限流。
2. 把 `Kotoba.vrm` 放到云端硬盘的 `MyDrive/RepoGallery/`，或者运行 ① 时按提示上传（只放在这台运行时上）。
3. 依次运行 ①（克隆、装依赖、构建、写密钥、建账号，首次约 3–5 分钟）和 ②（启动，显示网址和手机用的二维码）。发表期间让 ③ 一直运行：它显示服务器日志，也让运行时不被判定为闲置。

逻辑都在 `scripts/colab_launch.py`，在普通 Linux 上也能用（密钥改从环境变量读）。几点说明：

- **Colab 上导览员默认用 Gemini**（`gemini-4-hydrogen`，`gallery.yaml` 的 `profiles.gemini`；① 把 `REPOGALLERY_PROFILE=gemini` 写进 `.env`）。声音仍是 FishAudio 的琴葉。① 里把 `LLM` 选成 `deepseek` 就和本机一样（要 `DEEPSEEK_API_KEY`）。本机实测：Gemini 关思考首个 token 约 1.4 秒，DeepSeek 约 0.45 秒；读代码的工具调用两边都正常。
- Colab 上没有 `data/code`（不进 git），① 会用 `ingest --code-only` 补上源码缓存，展品卡保持仓库里的版本不变。
- 公开前会检查：正在运行的服务器开着登录、有作者账号，否则拒绝开隧道。隧道后面服务器看到的是访客的真实 IP，Cookie 带 Secure。
- 连错锁定按 IP 计（IPv6 按 /64）：5 分钟内错 5 次锁 5 分钟。本机的宽松规则（10 次 / 1 分钟）在隧道后面不适用，笔记本和手机若在同一网络也共用一个计数。两台设备请在发表前就登录好（登录保持 12 小时）。
- **Colab 免费版禁止「绕开笔记本界面、主要通过网页 UI 使用」**，运行时可能被直接终止；付费方案在计算单元余额为正时不受这条限制。
- 运行时多在海外机房，琴葉开口会比本机慢零点几秒；临时隧道也没有可用性保证。正式发表前完整排练一遍，并准备好本机 `start.cmd` 作为后备。
- Cloudflare 偶尔会暂时拒绝新建临时隧道（429，Colab 的出口 IP 是共用的，更容易碰到）：脚本会按 10 秒、30 秒、60 秒自动重试。所以发表前就把 ② 跑好、两台设备登录好，发表时不要临时重跑 ②（地址也会变）。

**只想让手机当控制台、后端留在本机**：先运行 `scripts\start.cmd`，再运行 `scripts\tunnel.cmd`（第一次需要 `winget install --id Cloudflare.cloudflared`），用手机扫终端里的二维码。舞台仍然直连本机，没有额外延迟。它问的是正在运行的服务器：改了 gallery.yaml 的登录设置要先重启服务器。

控制台和舞台不在同一个浏览器时，经服务器中继（`/ws/show`，只限作者账号）通信；在同一个浏览器里仍走 BroadcastChannel，两条路都收到的同一条消息只处理一次。手机上的控制台会保持屏幕常亮。

## 配置（全部在 `gallery.yaml`）

- `providers.llm / ingest_llm / live_llm / tts / asr`：任何 OpenAI 兼容 LLM；FishAudio TTS/ASR。密钥用 `api_key_env` 指向 `.env` 里的变量。`live_llm` 沿用 `ingest_llm`，`ingest_llm` 沿用 `llm`，只写要改的字段。
- `profiles.<名字>`：一组叠加在其余设置上的覆盖值，环境变量或 `.env` 里写 `REPOGALLERY_PROFILE=<名字>` 时生效（写错名字会直接报错）。现在有 `gemini`：把三个 LLM 换成 Gemini，并去掉 DeepSeek 专用的 thinking 参数。本机想试 Gemini 就在 `.env` 加一行 `REPOGALLERY_PROFILE=gemini`。
- `live_add`：现场添加（开关、预留空画框数、超时）。`guide.code_reading`：读代码总开关。
- `presence`：来馆者（开关、显示名字、舞台上是否显示、连接上限）。`danmaku`：弹幕（开关、舞台上是否显示、字数、间隔、屏蔽词）。`modes.exhibition.invitation`：入场邀请函。
- `guide`：名字、人设文件、语音规则、VRM 路径（`assets/private/` 不进 git）、待机动画、允许驱动的表情白名单。
- `exhibits`：仓库列表。作者也可以在作品仓库根目录放 `.repogallery.yml`（同样的字段），`gallery.yaml` 优先：

```yaml
guide:
  emphasize: [リアルタイム性]        # 重点讲什么
  avoid: [未完成のログイン機能]       # 不要提什么
  audience: 採用担当                 # 讲给谁听
  tone: 自慢げに
  facts: ["<确定的事实>"]            # 只许用这些和 README，不许编
demo:
  kind: video                        # url | video | command（command 只认 gallery.yaml 里写的）
  src: assets/media/logos.mp4
```

- 提示词：`personas/kotoba.ja.md`（性格）、`prompts/voice-rules.ja.md`（情感标记 `[happy]`、禁止读不出来的东西）、`prompts/exhibition.ja.md` / `presentation.ja.md`。**每一轮都会重新读取，排练时改了立刻生效**。
- 进行表：`shows/sapporo-it-camp.yaml`，同样改完下一次「進む」就生效。

## 实时性（2026-12-02 实测）

| 环节 | 结果 |
|---|---|
| LLM 首 token（deepseek-flash，关思考） | ≈0.45 s（开思考 ≈2.2 s） |
| TTS 首包（FishAudio s2-pro，balanced，热连接） | ≈0.3 s（冷连接首次 ≈3 s → 启动时和每 45 s 预热） |
| 点展品 → 第一声 | ≈0.96 s |
| 发表者说完 → 琴葉开口（含 ASR 0.4 s） | ≈1.3 s |
| 技术问题 → 「我看看代码」/ 正式回答 | ≈1 s / ≈2.6 s（两轮工具调用，整轮 ≈8 s） |
| 现场添加：她开口 / 卡片完成 / 开始介绍 | ≈1.2 s / ≈7 s / ≈8 s |

做法：LLM 增量立即下发；第一句在「、」处提前切出送 TTS；下一句提前合成（look-ahead）；镜头移动在 LLM 思考时就开始；每轮独立取消；客户端按 turn id 丢弃被打断那一轮还在路上的音频。

协议见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

## 致谢

- 口型、眨眼、视线、VRM/VRMA 加载的部分代码移植自 [airi](https://github.com/moeru-ai/airi)（MIT，Copyright (c) 2024-PRESENT Neko Ayaka）。
- `assets/animations/idle_loop.vrma` 原样取自 airi；`web/src/avatar/lip-sync-profile.json` 是 [wLipSync](https://github.com/mrxz/wLipSync)（MIT，Copyright (c) 2021 hecomi, (c) 2024 Noeri Huisman）的音素配置，经 airi 取得。
- 版权与许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
