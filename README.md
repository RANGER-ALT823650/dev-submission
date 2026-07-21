# Plant Talk 🌿

An interactive, AI-powered plant companion app that gives your plants a voice through real-time environmental sensors and multimodal LLM models.

> 💡 *Inspired by Codex team's open source project*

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
2. Enter your API Key for OpenAI, DeepSeek, or Qwen (DashScope).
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

## 📄 License

[MIT License](LICENSE)
