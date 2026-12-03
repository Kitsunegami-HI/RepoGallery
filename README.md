# RepoGallery

![RepoGallery の展示室：案内役の琴葉と、GitHub リポジトリの展示](docs/screenshot.jpg)

把 GitHub 仓库变成一座可以走进去的美术馆：每个仓库是一件展品，VRM 导览员「琴葉」会走到展品前用语音介绍它、回答提问，必要时打开 demo。
被问到技术细节时，她会去翻这个仓库的源码再回答（读的代码同时显示在画面上）；发表时还可以当场加一个仓库，看着它变成展品。
作品集本身也是一件作品。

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
uv run python -m repogallery ingest          # 仓库没变会跳过；-f 强制重写；--no-code 不缓存源码
# 4. 一键启动（前端源码有改动时会先重新构建）
scripts\start.cmd
```

开发时：`scripts\serve.cmd`（后端 :8770）+ `scripts\web-dev.cmd`（Vite :5173，热更新）。

**开演前**（会场连好网后，后端已启动）：`uv run python scripts/preflight.py` —— 检查 LLM / TTS / ASR / 展品卡 / 进行表，并打印当场网络下的首音延迟。

## 两种模式

| | 展示模式 `/` | 发表模式 `/?mode=presentation` |
|---|---|---|
| 谁推进 | 观众点展品 / 打字 / 按住空格说话 | 进行表 + 翻页笔 |
| 琴葉的台词 | 实时生成 | **也是实时生成**，只固定每段的「狙い」（目标） |
| 画面 | 聊天栏、导航条、信息卡 | 干净舞台、大字幕、信息卡 |

发表者控制台：`/presenter.html`（同一个浏览器的另一个窗口，放笔记本屏幕；投影放主画面）。

| 键 | 作用 |
|---|---|
| PageDown / → / Space | 进む：你先说的段 → 开始录音，再按一次 → 发送；琴葉先说的段 → 让她开口 |
| PageUp / ← | 回到上一段 |
| Esc / . / b | 让她停下 |

麦克风或识别出问题时：控制台下方可以**直接打字送台词**，或按「琴葉だけで進める」让她单独完成这一段。
点控制台右侧的段落列表可以跳到任意一段（正式开始前点第 1 段 = 从头开始）。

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
- `live_add.presets` 可以预先给「要现场添加的仓库」写设置（别名、介绍方向、`code: true`）。发表时添加的 `Kitsunegami-HI/RepoGallery`（这个作品集自己，私有仓库）就是在这里授权读源码的。
- 私有仓库也能添加：README 里的图片改走 GitHub API 下载（token 只发给 api.github.com），源码同样经 API 取得。
- 只接受本机浏览器发来的添加/重置请求；**部署到公网时把 `live_add.enabled` 改成 false**。

## 配置（全部在 `gallery.yaml`）

- `providers.llm / ingest_llm / live_llm / tts / asr`：任何 OpenAI 兼容 LLM；FishAudio TTS/ASR。密钥用 `api_key_env` 指向 `.env` 里的变量。`live_llm` 沿用 `ingest_llm`，`ingest_llm` 沿用 `llm`，只写要改的字段。
- `live_add`：现场添加（开关、预留空画框数、超时）。`guide.code_reading`：读代码总开关。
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
