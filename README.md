# RigBridge

做遊戲用骨架與動作的獨立小工具，匯出 AI agent 看得懂、能在 Blender 裡一比一還原的 JSON。

- **第一人稱 Viewmodel**：相機骨、武器骨、雙臂與手指；手用 IK 鎖在武器握把上，動武器時手自動跟著。右下角是遊戲相機視角預覽。
- **第三人稱人物**：走路、跑步、跳躍、待機產生器，產生後就是一般的關鍵影格，可直接微調。腳用 IK 固定在地面，蹲下或移動骨盆時腳不會滑。

## 啟動

```powershell
pnpm install
```

```powershell
pnpm dev
```

打開 http://localhost:5391（固定 port，被占用時會直接報錯而不是換 port）。專案會自動存在瀏覽器裡；正式保存請用「匯出 JSON」。

### 桌面版（Tauri 2）

需要 [Rust](https://rustup.rs/)。第一次編譯要幾分鐘。

```powershell
pnpm tauri dev
```

```powershell
pnpm tauri:build:unsigned
```

- 本機打包用 `tauri:build:unsigned`（不產生更新檔，不需要簽章私鑰）；安裝檔在 `src-tauri/target/release/bundle/`。
- 桌面版的自動存檔和瀏覽器版（localhost:5391）是分開的，舊專案請先在瀏覽器「匯出 JSON」，再到桌面版「開啟…」。
- 匯出時會跳出存檔對話框。
- 右上角的版本號可以檢查更新；啟動後也會自動檢查一次，有新版時跳出提示，按「更新並重新啟動」即可。

### 發版

1. 改版本：`pnpm version patch`（或 `minor` / `major`），會改 `package.json`、commit 並打 `vX.Y.Z` tag。桌面版的版本號直接讀 `package.json`。
2. `git push --follow-tags`：GitHub Actions（`.github/workflows/release.yml`）依序打包 Windows（NSIS）/ macOS（通用版 DMG）/ Linux，建立 **draft** release。三個平台一個接一個跑，因為它們共用同一份 `latest.json`，同時上傳會互相覆蓋。沒設私鑰 secret、pubkey 還是佔位字串、或 tag 和 `package.json` 版本不一致時，會直接失敗。
3. 到 GitHub Releases 檢查後按 Publish。**沒 publish 之前，已安裝的 app 看不到這次更新**（更新來源是 `releases/latest/download/latest.json`，會略過 draft 與 pre-release）。

更新檔用金鑰簽章，第一次設定：

```powershell
pnpm tauri signer generate -w "$HOME\.tauri\rigbridge.key"
```

- 公鑰（`rigbridge.key.pub` 的內容）填進 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。
- 私鑰內容設成 repo secret `TAURI_SIGNING_PRIVATE_KEY`；有設密碼的話再加 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
- **私鑰要備份**，遺失後已安裝的版本就再也收不到更新。

安裝檔沒有程式碼簽章：Windows 第一次執行會出現 SmartScreen（「其他資訊 → 仍要執行」）；macOS 是 ad-hoc 簽署、沒經過 Apple 公證，第一次開啟要到「系統設定 → 隱私權與安全性」按「強制打開」。Linux 只有 AppImage 能自動更新。

## 基本操作

| 動作 | 方式 |
| --- | --- |
| 選骨頭 | 點畫面中的骨頭/身體，或左側列表 |
| 旋轉 / 移動 | 拖 gizmo；R 旋轉、G 移動、Q 切換 local/world |
| IK 擺位 | 點黃色方塊拖曳（手、腳末端），上下兩節自動彎曲 |
| 關鍵影格 | I 插入選取骨、Shift+I 全身、Del 刪除；預設開「自動關鍵」 |
| 時間軸 | 拖曳刻度跳影格；拖曳菱形改時間；↑↓ 跳到上/下一個關鍵 |
| 多選 | Shift+點骨頭加選，Shift+點目前的骨頭取消；複製、I、Del、插值套用全部選取（gizmo 只動目前那根） |
| 局部複製 | Ctrl+C 只複製選取的骨頭；選 IK 方塊＝整條鏈；Alt+C 連同子骨（手＋手指）。沒選＝全身 |
| 走路後半段 | 複製姿勢 → 到半個循環 → 鏡像貼上（Ctrl+Shift+V） |
| 手指 | 選 hand 骨，用「手指彎曲」滑桿一次彎整組手指 |
| 骨架編輯 | Tab 切換；點綠色圓點移動頭/尾，可新增子骨、鏡像 .L/.R、對齊 roll |
| 參考模型 | 開啟 `.blend` 時自動帶入會跟著動的模型；也可以載入 GLB（Blender 預設 glTF 匯出即可）對照骨頭位置 |

## 交給 AI agent 在 Blender 還原

1. 按「匯出 JSON」得到 `xxx.rigbridge.json`，按「Blender 匯入腳本」得到 `rigbridge_import.py`（也在 `blender/` 資料夾）。
2. 按「複製 AI 指示」，貼給 agent（例如有 Blender MCP 的 Claude），連同兩個檔案路徑。
3. Agent 在 Blender 執行：

```python
import runpy
rb = runpy.run_path(r"C:/path/rigbridge_import.py")
rb["build"](r"C:/path/xxx.rigbridge.json")
```

會建立：骨架物件、每個動作（Action + 靜音的 NLA track，方便 FBX/glTF 匯出多個動作）、Viewmodel 的相機。

就算 agent 不用這支腳本，JSON 本身也寫了 `README` 與 `conventions`（座標系、單位、插值、循環設定），每根骨頭附 `rest_axes` 和 `rotation_hints`（例如 `thigh.L` 的 `x+` = 腿往後擺），讓 agent 理解每個數字的意義。

### 已有 Blender 檔案？

「開啟…」可以直接選 `.blend`，不用開 Blender。會讀出骨架物件（檔案裡有多個時會問要哪一個）、所有驅動它 pose 骨頭的動作、場景相機，以及跟著骨架的模型；Blender 存檔時有勾 Compress 也能讀。

- **模型**：用 Armature 修改器蒙皮的網格會跟著姿勢變形，掛在骨頭上的物件（例如武器）會跟著那根骨頭，顏色取材質的 Base Color。頂點群組模式的 Mask 修改器會依動作開關（可以由自訂屬性的 driver 控制，例如第一人稱動作只顯示手臂）。模型只用來顯示：不存進專案、不寫進匯出的 JSON，重新整理後要再開一次 `.blend`。開關在「參考模型」。
- **相機**：場景相機變成「相機預覽」，位置（固定或掛在骨頭上）、垂直 FOV、近裁切面都照 Blender。匯出後 `rigbridge_import.py` 會還原同一台相機。
- **約束**：IK（兩節、Use Tail、可有 pole）、Copy Rotation（世界空間）、Limit Rotation（區域空間）會逐格照 Blender 的算法求出姿勢，烤進 FK 關鍵影格；Blender 的 IK 也會建成 RigBridge 的 IK 鏈，可以繼續拖黃色方塊調整。控制約束 influence 的簡單 driver（讀自訂屬性）也會算。
- 旋轉一律轉成 XYZ Euler：四元數、軸角、其他 Euler 順序的骨頭都會轉換。
- 原本的關鍵影格會保留。RigBridge 只有 auto-clamped 曲線，所以只要在任一整數影格和 Blender 差超過 0.05° / 0.05 mm，就自動補關鍵影格；整數影格上的姿勢和 Blender 一致，影格之間則照 RigBridge 的平滑曲線。四元數骨頭、Continuous Acceleration 平滑、easing 曲線或 IK 驅動的骨頭通常會變密。
- 會跳提示並略過：縮放動畫、Cycles 以外的 F-Curve 修改器、取樣曲線、其他約束與修改器、相機動畫；循環動作的曲線頭尾不一致時也會提示（RigBridge 的循環結尾一定接回開頭姿勢）。
- 不讀：貼圖、形狀鍵、NLA 時間軸、不是讀自訂屬性的 driver。

也可以在 Blender 裡用 `blender/rigbridge_export_armature.py` 只匯出骨架：

```python
import runpy
rx = runpy.run_path(r"C:/path/rigbridge_export_armature.py")
rx["export"](r"C:/path/my_rig.rigbridge.json", "Armature")
```

## 檔案格式重點

- Blender armature 空間：Z 朝上、角色面向 -Y、+X 是角色左邊、單位公尺。
- 骨頭：`head` / `tail` / `roll_deg` 就是 Blender EditBone 的值。
- 動作：每根骨頭的 `rotation_euler_deg`（Blender XYZ Euler，**度**）與 `location_m`，每個鍵是 `[frame, value]` 或 `[frame, value, "LINEAR"]`。
- 插值：預設 BEZIER + AUTO_CLAMPED、F-Curve `auto_smoothing = NONE`；循環動作每條曲線加 Cycles modifier，最後一個鍵等於第一個鍵。
- IK 鏈只是編輯輔助，匯出的關鍵影格是完整的 FK 資料，Blender 不需要 IK 約束。
- 相機（`armature.camera`）：沒有 `matrix` 時在骨頭 head、朝骨頭 +Y 看；有 `matrix` 時是 Blender 相機物件的矩陣，相對骨頭的 pose 矩陣，`bone` 為 null 時相對骨架物件。

## 驗證

App 的曲線計算是照 Blender 的 F-Curve 演算法（auto-clamped 把手、Cycles 循環感知）實作的。下面這個測試會用無介面的 Blender 匯入範例檔，逐半格比對所有骨頭的姿勢矩陣：

```powershell
$env:BLENDER = "K:\Applications\Blender 5.2\blender.exe"; pnpm verify:blender
```

`.blend` 匯入的測試：Blender 先產生測試檔（一般與壓縮存檔，涵蓋四元數 / 軸角 / 其他 Euler 順序、各種把手、全部 easing、Cycles 各模式、靜音曲線、IK + pole + Copy Rotation、driver、蒙皮網格、Mask 修改器、骨頭上的物件與相機），再比對骨頭、F-Curve 求值、匯入後每個動作的姿勢矩陣、模型頂點與相機，並用 `rigbridge_import.py` 重建一次確認相機：

```powershell
$env:BLENDER = "K:\Applications\Blender 5.2\blender.exe"; pnpm verify:blend
```

## 結構

```
src/core/   骨架、動畫曲線、IK、產生器、檔案格式、.blend 讀取（不依賴 DOM，Node 也能跑）
src/ui/     three.js 視窗、面板、時間軸、桌面版更新（updater.js）
src-tauri/  Tauri 2 桌面殼（設定、權限、圖示）
blender/    Blender 匯入 / 骨架匯出腳本
samples/    範例匯出檔（人物、Viewmodel）
tests/      Blender 一致性驗證
```
