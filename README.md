# Plant Talk 🌿

An interactive, AI-powered plant companion app that gives your plants a voice through real-time environmental sensors and multimodal LLM models.

> 💡 *Inspired by Codex team's open source project https://github.com/openai/planttalk*

---

## ✨ Key Features

* 🌊 **SwiftUI with Fluid Animations**: Built natively with SwiftUI, featuring smooth state transitions, reactive voice visualizers, and a modern glassmorphism aesthetic.
* ⚙️ **Code & ESP32 Hardware Integration**: Seamless connection between the iOS app and custom ESP32 BLE firmware (`PlantSensorBLE`) to measure temperature, air humidity, soil moisture (ADC), and light intensity.
* 🤖 **Text & Realtime LLM Plug-in**: Plug-and-play support for OpenAI (`gpt-4o`), DeepSeek, Qwen (DashScope), and any OpenAI-compatible API for text analysis, plus WebSocket real-time voice interaction (`gpt-4o-realtime`, `qwen3.5-omni`).
* 🛠️ **Tool Calling Ability**: Equips AI models with native Function Calling tools (`get_current_sensor_reading`, `get_sensor_summary`, `get_sensor_series`) to query live environment data and multi-day trends accurately.
* 🧠 **In-App Long-Term Memory**: Autonomous memory extraction engine that retains plant care history and user preferences across chat sessions.

---

## ⚡ Quick Start (Instant Testing Without Hardware!)

**No physical ESP32 hardware? No problem!** The app features a built-in one-tap **Mock Data & BLE Simulator** designed for instant out-of-the-box evaluation.

### 1. Build & Run
```bash
git clone https://github.com/RANGER-ALT823650/dev-submission.git
cd dev-submission/ios

# Open PlantTalkBLE.xcodeproj in Xcode 15+ and run on iOS Simulator or Device (iOS 17.0+)
open PlantTalkBLE.xcodeproj
```

### 2. One-Tap Mock Data Testing
1. Launch the app on your simulator or device.
2. On the main home screen (with plant status collapsed), tap **"Import Mock Data for Testing"**.
3. The app will immediately:
   * Populate **7 days of realistic historical sensor trends** into the local SQLite database.
   * Launch a **5-minute periodic BLE simulator** generating live sensor updates.
   * Enable interactive 7-day trend charts and AI tool queries instantly.

### 3. Configure AI Models
1. Tap **Settings (Gear Icon)** -> **AI Model Settings**.
2. Enter your API Key for OpenAI.
3. Start asking your plant about its health, temperature, or care advice via text or real-time voice!

---

## 📂 Project Structure

```
.
├── ios/                  # iOS App (SwiftUI, GRDB, CoreBluetooth, WebSockets)
├── firmware/             # ESP32 BLE Hardware Firmware (Arduino / C++)
├── sketch_jul3a/         # Hardware test sketch
├── web/                  # Web dashboard & visualization
└── PROJECT_STORY.md      # Development background and project story
```

---

## 🚀 Development with Codex and GPT-5.6

* **How Codex accelerated the workflow:** I used Codex as an engineering partner across SwiftUI, ESP32 firmware, BLE protocol design, automated tests, and documentation. It turned concrete bug reports into focused code changes, traced issues across the full firmware → BLE → SQLite → UI path, and shortened the build–test–debug loop while keeping each change reviewable.
* **Where I made the key decisions:** I retained ownership of the product and engineering trade-offs: building a standalone, local-first iOS app instead of requiring an always-on Mac; keeping offline history in an ESP32 ring buffer; acknowledging BLE batches only after an atomic SQLite commit; separating a provider-neutral sensor-tool layer from text and realtime model adapters; storing user-supplied keys in Keychain; and manually refining the final interaction and animation quality. Codex proposed implementations and surfaced evidence, while I set the constraints, selected the approach, and defined the acceptance criteria.
* **How GPT-5.6 is integrated:** GPT-5.6 powers the Codex workflow used to plan, implement, review, and validate the project. At runtime, Plant Talk's configurable OpenAI-compatible text adapter can also use GPT-5.6 when it is available through the configured endpoint: the user supplies the model ID and API key, and the model receives conversation context plus controlled function-calling access to live readings, historical summaries, and trend data. Realtime voice remains a separate provider-specific path, and no API key is committed to this repository.
* BTW,from my point of view,codex's abilities on animation design is so weak. I have to design time-cost loop to let it run simulator to check its own work and keep improving its design, which also cost me a lot of tokens but not always a satisfied result. While Gemini 3.5 Flash in antigravity may sometimes beat 5.6 in animation design.

---

## 📄 License

[MIT License](LICENSE)
