# Plant Talk 桌面网站

面向本机 Chrome / Edge 的植物感知工作台。网站可通过 Web Bluetooth 连接现有 `Plant Sensor` ESP32，先把历史记录持久化到 IndexedDB，再向设备 ACK；同一时间仍只让 iOS App 或电脑网站中的一方占用 ESP32。

界面与交互根据当前 iOS 产品偏好重新设计为桌面三栏工作台，没有照搬手机页面。架构参考了 [`openai/planttalk`](https://github.com/openai/planttalk)，BLE 协议、历史同步、文字工具与 Qwen Realtime 适配均为本项目独立实现。

## 主要能力

- 用户点击后才弹出 Web Bluetooth 设备选择器，不在页面加载时抢占 ESP32。
- 解析实时 16 字节读数和带 CRC-8/ATM 的 20 字节历史记录。
- 每批历史记录和同步游标在同一 IndexedDB 事务中提交，提交成功后才 ACK。
- 支持从序号 `0` 核对 ESP32 当前仍保留的全部历史，并展示首序号、最新序号、缺口、CRC 失败等证据。
- 文字聊天使用 OpenAI-compatible Chat Completions SSE，支持五种只读植物数据工具和最多三轮工具循环。
- 实时语音使用 Qwen Realtime WebRTC；永久 API Key 只在本机服务端使用。
- 一个标签页独占连接、显式断开、不自动重连；语音在 60 秒静默后自动释放麦克风与 WebRTC。

## 本机运行

要求 Node.js `>=22.13.0`。

```bash
npm ci
cp .env.example .env.local
npm run dev
```

打开 `http://localhost:3000/`。开发服务只监听本机回环地址，不会暴露到局域网。

若只想检查界面，可打开 `http://localhost:3000/?demo=1`；演示设备使用独立的 `demo-device` 本地数据，不会伪装成真实 ESP32 同步结果。

## 模型配置

可在 `.env.local` 中配置：

```dotenv
PLANTTALK_CHAT_BASE_URL=https://api.openai.com/v1
PLANTTALK_CHAT_MODEL=gpt-4.1-mini
PLANTTALK_CHAT_API_KEY=

PLANTTALK_REALTIME_PROVIDER=qwen
PLANTTALK_REALTIME_BASE_URL=https://dashscope.aliyuncs.com/api/v1/webrtc/realtime
PLANTTALK_REALTIME_MODEL=qwen3.5-omni-flash-realtime
PLANTTALK_REALTIME_VOICE=Tina
PLANTTALK_REALTIME_API_KEY=
```

也可使用 `OPENAI_API_KEY` 或 `DASHSCOPE_API_KEY` 作为服务端回退环境变量。不要使用 `NEXT_PUBLIC_*`，也不要把 Key 写入浏览器设置、localStorage 或 IndexedDB。

## 连接 ESP32

1. 在 iOS App 中主动断开 Plant Sensor，避免 App 自动重新占用单连接固件。
2. 使用 macOS 上的 Chrome 或 Edge 打开本机地址。
3. 点击“连接 ESP32”，在浏览器设备列表中选择 `Plant Sensor`。
4. 等待增量同步完成。需要完整核对时，进入“ESP32 数据”，点击“从序号 0 核对全部保留记录”。
5. 使用完毕后点击设备按钮显式断开，ESP32 才能重新被 iOS App 连接。

当前固件没有跨平台硬件 UUID。网站用 Chrome 按 origin 生成的 `BluetoothDevice.id` 作为本地设备键；更换域名、浏览器资料或硬件时，这个键不会与 iOS 的 `CBPeripheral.identifier` 相同。

## 验证

```bash
npm run typecheck
npm run lint
npm test
npm audit
```

`npm test` 会运行协议/工具单测、生产构建和服务端渲染安全检查。
