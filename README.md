# Voxa · 3D Scan Studio

Final year project: **3D object modelling with LiDAR in AR**, built as an installable web app (PWA) for iPhone.

For now, capture uses the **iPhone camera** in place of LiDAR. Photos of an object go to a free **AI image-to-3D** model (TRELLIS on Hugging Face), which removes the background and builds a clean, textured 3D model of just that object; if the AI service is unavailable, the phone builds the model itself. In **360° object** mode the user walks once around an object: the gyroscope records where each of 24 photos was taken, AI background removal cuts the object out of every view, monocular depth recovers hollow parts, and all views are fused into one closed, coloured 3D model. **Single photo** mode turns one photo into a depth relief (useful for room corners). Pretrained detection and segmentation models label the 3D model. PLY files from any LiDAR app can be uploaded too, so the pipeline is ready for when the LiDAR iOS app is added.

Stack: React.js + Vite (frontend, PWA) · Node.js + Express.js (REST API on Vercel Functions) · MongoDB Atlas · Vercel Blob (file storage) · Three.js (3D, AR export) · transformers.js / ONNX Runtime Web (AI in the browser).

Everything runs on free tiers: Vercel Hobby, MongoDB Atlas M0 and Vercel Blob's free allowance.

---

## 1. What is in the app

| Module | Where it lives | What it does in this build |
|---|---|---|
| M1 LiDAR data acquisition | `src/pages/capture/*`, `src/lib/ai/cloud3d.js`, `src/workers/orbit.worker.js`, `src/lib/orbit/*`, `src/workers/ai.worker.js`, `src/lib/ai/*` | **AI image-to-3D** (TRELLIS, Hugging Face) from 1–4 photos, **360° object capture** (gyroscope-guided ring of photos → ISNet / U²-Net-p silhouettes + Depth Anything V2 → multi-view reconstruction) and **single-photo depth capture** both produce a PLY with metadata. LiDAR comes later through the iOS app (section 9). |
| M2 Data transfer | `src/lib/storage.js`, `server/routes/uploads.js` | HTTPS upload straight from the browser to Vercel Blob with a short-lived token. Manual web upload page. |
| M3 Data validation | `shared/validation.js` (used by browser **and** server), `src/lib/scanCreate.js` | File type and size, PLY header, encoding, vertex properties, truncation, metadata, units, up axis, SHA-256 checksum. The server re-checks everything and re-hashes the stored file. |
| M4 Data processing | `src/lib/processing/*`, `src/workers/process.worker.js`, `src/lib/jobRunner.js` | Parse (ASCII and binary PLY), unit/axis normalisation, flyer removal, voxel downsampling, outlier filter, statistics, GLB export. |
| M5 User interface | `src/pages/*`, `src/components/*`, `src/styles/global.css` | Dashboard, capture, upload, processing status, viewer, AR, measurements, scan history, profile. |
| M6 Backend / API | `server/app.js`, `server/routes/*`, `api/index.js` | Express REST API with JWT auth, deployed as one Vercel Function. |
| M7 Database and scan management | `server/models/*` | MongoDB collections: `users`, `scans`, `scanfiles`, `measurements`, `processingjobs`. |
| M8 3D visualisation | `src/lib/three/Viewer.js` | Orbit, pan, zoom (mouse and touch); colour, height, label and surface modes; class filter; detection boxes. |
| M9 Augmented reality | `src/lib/three/ar.js`, `src/pages/ARPage.jsx` | AR Quick Look on iPhone/iPad (USDZ made in the browser), WebXR on Android, and a fallback message elsewhere. |
| M10 Measurement | `src/pages/ScanView.jsx` | Tap two points to measure, save, list, delete. Scale calibration against a known length. |
| M11 AI semantic segmentation | `ai.worker.js`, `processing/scene.js` | SegFormer-B0 (ADE20K, 150 classes) labels every pixel; labels are projected onto every 3D point. Uploaded PLY files get a geometric baseline (RANSAC planes + clustering). |
| M12 AI 3D object detection | `ai.worker.js`, `lift.js`, `scene.js` | DETR ResNet-50 (COCO) 2D boxes are lifted to 3D boxes with class and confidence using the depth map. PLY files get boxes from clustering. |
| M13 AI-assisted measurement | `processing/scene.js` | Suggested room height, length, width, floor area, wall-to-wall distance and object sizes; one tap saves a suggestion as a measurement. |

---

## 2. How it fits together

```
iPhone (PWA)                                        Vercel (free)
┌──────────────────────────────────────┐            ┌─────────────────────────────┐
│ React UI                             │  /api/*    │ api/index.js → Express      │
│  ├─ Capture → AI worker (depth, seg, │──────────▶ │  auth · scans · files ·     │──▶ MongoDB Atlas
│  │   detect) → PLY + mesh + photo    │   JSON     │  jobs · measurements        │
│  ├─ Upload  → validation (M3)        │            │  /api/uploads/token ────┐   │
│  ├─ Process → processing worker (M4) │            └─────────────────────────┼───┘
│  ├─ Viewer (Three.js) · Measure      │                                      │ token
│  └─ AR (USDZ / WebXR)                │──── files over HTTPS ──────────▶ Vercel Blob
└──────────────────────────────────────┘
```

**Why the heavy work runs in the browser:** Vercel Functions accept at most 4.5 MB per request and have no GPU. So files go straight to Blob storage, and parsing, cleaning, downsampling and AI inference run in Web Workers on the phone. The server handles authentication, validation, records and file management. A processing job is still recorded in MongoDB with every stage, so the status page and the database always agree.

---

## 3. Project structure

```
api/index.js              Vercel Function entry (exports the Express app)
server/                   Express app, MongoDB models, routes, storage drivers
shared/validation.js      Validation rules shared by browser and server (M3)
src/
  pages/                  One file per screen
  components/             Shell, icons, UI pieces, hero canvas, scan card
  lib/
    processing/           Pure processing code (core, scene AI, labels, pipeline, demo room)
    ai/models.js          Model list and loading (download progress, WebGPU → WASM fallback)
    ai/cloud3d.js         AI image-to-3D through Hugging Face Spaces (TRELLIS, TRELLIS.2)
    three/glbModel.js     GLB → normalised mesh + coloured surface points (AI models, demo scans)
    demoScans.js          Built-in demo scans (CC0 photogrammetry, public/demo/)
    ai/lift.js            Depth map → 3D points/mesh, 2D results → 3D
    orbit/geometry.js     360° reconstruction: poses, visual hull, depth carving, surface, colour
    orbit/capture.js      Motion sensors, frame grabbing, photo / video import
    three/                Viewer, GLB/USDZ export, AR
    api.js storage.js scanCreate.js jobRunner.js sha256.js …
  workers/                process.worker.js (M4), ai.worker.js (single photo), orbit.worker.js (360°)
  styles/global.css       Design tokens and all styles
public/                   Icons, favicon (PWA manifest is generated by vite.config.js)
scripts/                  test-processing.mjs, test-orbit.mjs, make-icons.mjs (logo source: src/lib/brandMark.js)
docs/AI_SERVICE.md        How to plug in a pretrained 3D network later
```

---

## 4. Run it on your computer

You need **Node.js 18.18 or newer** (20 LTS recommended) and a free MongoDB Atlas cluster (section 5).

```bash
npm install
cp .env.example .env        # on Windows: copy .env.example .env
# open .env and paste your MONGODB_URI and a JWT_SECRET
npm run dev
```

Open http://localhost:5173. The API runs inside the same dev server, so there is nothing else to start. If `BLOB_READ_WRITE_TOKEN` is empty, uploaded files are saved in `.data/uploads` on your computer.

Check that processing works without a browser:

```bash
npm run test:processing
npm run test:orbit          # 360° reconstruction on a synthetic mug with known shape
```

**Testing on your iPhone during development:** the dev server prints a network address (for example `http://192.168.1.20:5173`). Safari only allows the camera and motion sensors on HTTPS, so on that address use **Choose photos** / **Choose a video** (360°) or **Choose a photo** (single photo) instead of the live camera. Everything else works. The deployed Vercel URL is HTTPS, so the live camera works there.

---

## 5. Set up MongoDB Atlas (free)

1. Create an account at mongodb.com/atlas and create a free **M0** cluster.
2. **Database Access** → add a database user with a password.
3. **Network Access** → add `0.0.0.0/0` (allow from anywhere). Vercel's servers do not have fixed IP addresses, so this is needed.
4. **Connect → Drivers** → copy the connection string. It looks like
   `mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority`
5. Put it in `.env` as `MONGODB_URI`. Collections are created automatically on first use.

---

## 6. Deploy to Vercel (free)

1. Push the project to a GitHub repository (the `.gitignore` already excludes `node_modules`, `.env` and `.data`).
2. At vercel.com, choose **Add New → Project**, import the repository and keep the detected settings (Framework **Vite**, build `npm run build`, output `dist`).
3. Under **Environment Variables**, add:
   - `MONGODB_URI`: your Atlas connection string
   - `JWT_SECRET`: a long random string (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
   - `MONGODB_DB`: `voxa` (optional)
4. Click **Deploy**.
5. Add file storage: open the project → **Storage** → **Create** → **Blob**. Choose **public** access and connect it to the project. Vercel adds `BLOB_READ_WRITE_TOKEN` for you.
6. **Redeploy** (Deployments → ⋯ → Redeploy) so the new variable is picked up.
7. **AI 3D models (recommended):** create an account at fal.ai, add a little credit (TRELLIS costs about US$0.02 per model), create an API key (Dashboard › Keys), and add it in Vercel as `FAL_KEY`. Optional: `AI3D_DAILY_LIMIT` (models per user per day, default 25). Redeploy. Without a key the app falls back to Hugging Face's free GPUs, which allow only about one model a day.
8. Open `https://your-project.vercel.app/api/health`. You should see `"db":"connected"`, `"storage":"blob"` and, with an AI key, `"FAL_KEY": true`.

`vercel.json` sends every `/api/*` request to the Express function and serves the React app for every other route.

---

## 7. Install it on your iPhone

1. Open your Vercel URL in **Safari**.
2. Tap **Share → Add to Home Screen**.
3. Launch Voxa from the home screen. It opens full screen and respects the notch and home indicator.

If AR Quick Look does not open from the home-screen app, open the same page in Safari. Some iOS versions only open Quick Look from Safari itself.

---

## 8. Using the app

**Demo scans.** The Home page lists three real photogrammetry scans (avocado, water bottle, barramundi fish; CC0 from the Khronos glTF Sample Assets). Tapping one copies it into your scans and processes it, so you can view, measure and place it in AR immediately.

**AI object models (default).** In both capture modes, **Build with: AI model (online)** sends the photos (up to 4 views spread around the object) to the free TRELLIS model on Hugging Face. It cuts out the object, builds a closed textured mesh in about a minute, and Voxa names it with DETR. Enter the object's real height (AI models have no real size) and save. The free GPU allows only a few models a day per network; add a free Hugging Face token in **Profile › Online AI 3D models** for more (it is stored only on the device). If the service is busy, offline or out of quota, the phone builds the model instead. Switch online AI off in Profile to keep every photo on the device.

**360° object capture.** Put the object on a table with room to walk around it, in good light. Tap **Start 360° capture** and allow camera and motion access. Aim at the object and take the first photo; then walk slowly around it, keeping it inside the frame at about the same distance. The ring in the corner fills in as the phone takes a photo every 15° by itself (the shutter button also works). After a full circle (24 views, at least 8) the review screen opens: set your distance from the object (this sets the model's size), pick the detail level and tap **Build 3D model**. Without a gyroscope (desktop, or motion access refused) take one photo, step about 15° around, and repeat. You can also **Choose photos** (8–48, in order around the object) or **Choose a video** of one slow circle; camera positions are then solved automatically. The first run downloads the models (about 30–150 MB depending on detail, cached afterwards). Check the preview (surface, points, camera positions, AI cut-outs), give it a title and save.

**Single-photo capture.** Switch to **Single photo**. **The object** builds an AI model of the object in the photo (or, without the online AI, a depth relief of just the cut-out object). **Whole scene** makes a depth relief of everything in the photo, for the corner of a room: set the distance to the subject and the scene depth, then tap **Build 3D model**.

**Upload.** Choose a `.ply` file (ASCII or binary, up to 200 MB), optionally with a `metadata.json`, set the units and up axis, and check the validation list. **Use the demo room** generates a synthetic room so you can demonstrate the whole pipeline without any files.

`metadata.json` example (all fields optional):

```json
{ "title": "Bedroom", "units": "m", "upAxis": "y", "device": "iPhone 15 Pro", "capturedAt": "2026-12-10T14:30:00Z", "source": "ios-app" }
```

**Look and feel.** The interface uses a "slate glass" design built on a five-colour palette (ink `#101820`, slate `#354B60`, steel `#7394AC`, mist `#B8D0DE`, frost `#F0F5F7`) with Helvetica Neue type (Inter on devices without it). Frosted glass cards sit on a still silver glow, with luminous silver-to-steel buttons, liquid icon tiles, a floating tab bar and spring animations. Animations switch off when the phone's *Reduce Motion* setting is on.

**Smooth mode (Android).** Live glass blur (`backdrop-filter`) and always-running animations are cheap on iPhones but make Chrome on most Android phones re-blur every glass surface on every frame, which delays taps. `src/lib/effects.js` therefore puts the app in *Smooth* mode on Android and low-memory devices: no live blur, no decorative loops, and a lighter 3D hero (fewer points, lower resolution, 30 fps, paused when off screen). The look stays the same apart from the blur. Profile › Display lets anyone switch between Automatic, Full glass and Smooth. In a simulated mid-range Android phone (4× slower CPU, software GPU) this took the home screen from 2 fps to 58 fps and the median tap-to-response time from 6.7 s to about 0.5 s.

**Viewer.** Drag to orbit, pinch to zoom, two fingers to pan. Modes: Colour, Height, Labels, Surface. The **AI** tab shows the class legend (tap a class to hide it), detected objects and suggested dimensions. The **Measure** tab measures two-point distances. **Calibrate scale** fixes the size of camera scans: tap both ends of something you know (an A4 sheet is 29.7 cm), enter the real length, and every measurement updates.

**AR.** Open a scan and tap **AR**. Choose real size or table-top size, tap **Prepare AR model**, then **Open in AR Quick Look**. Point clouds become a coloured voxel model, because AR viewers need surfaces.

---

## 9. Adding LiDAR later (M1 with the iOS app)

The web app already accepts LiDAR scans. A small Swift app only has to produce a PLY and send it:

1. Capture with ARKit: `ARWorldTrackingConfiguration` with `sceneReconstruction = .mesh` (ARMeshAnchor) or `frameSemantics = .sceneDepth`. Convert to points in metres, Y up, and optionally colour them from the camera image.
2. Write a binary little-endian PLY (`x y z` floats, optional `red green blue` uchars, optional faces).
3. Send it to the same API:
   - `POST /api/auth/login` → `token`
   - Upload the file: either use the Vercel Blob client upload flow with `POST /api/uploads/token` and the header `Authorization: Bearer <token>` (the path must start with `scans/<userId>/`), or upload the PLY on the web Upload page with source **Voxa iOS LiDAR app**.
   - `POST /api/scans` with `title`, `source: "ios-app"`, `metadata` (`units: "m"`, `upAxis: "y"`, `scaleSource: "lidar"`), `header` (the PLY header text), `headerByteLength`, `checksum` (`{ algorithm: "SHA-256", value }`) and `file` (`{ url, pathname, size, storage: "blob" }`).
4. Open the scan in the web app: processing, viewer, measurement, AI and AR work unchanged. Because LiDAR scans are metric, measurements need no calibration.

---

## 10. About the AI (useful for your viva)

- **AI image-to-3D (`src/lib/ai/cloud3d.js`, `server/routes/ai3d.js`):** with `FAL_KEY` set, the browser sends up to four JPEG photos (as data URIs) to `POST /api/ai3d/jobs`; the server submits them to TRELLIS on fal.ai's queue (`fal-ai/trellis`, or `fal-ai/trellis/multi` for several views), stores the job in the `aijobs` collection and the browser polls `GET /api/ai3d/jobs/:id` until the GLB URL is ready, then downloads it directly. The key never reaches the browser, and each user is limited to `AI3D_DAILY_LIMIT` models a day.
- **AI image-to-3D, how the model works:** TRELLIS (Microsoft, 2024) is a generative model trained on hundreds of thousands of 3D objects. From one or several photos it predicts a sparse 3D structure and a structured latent that decodes into a textured mesh, including the sides the camera did not see. It runs on a free Hugging Face ZeroGPU Space and is called from the browser with the official Gradio client; the Space's own background-removal step cuts the object out first, so the background never becomes part of the model. TRELLIS.2 is the backup when the first Space is down. Results come back without a real size, so the user enters the object's height.
- **360° object reconstruction (multi-view, on the phone, `src/lib/orbit/geometry.js`):**
  1. *Camera poses.* Each photo is a pinhole camera on a sphere around the object, looking at its centre. With the gyroscope, yaw, pitch and roll come from the phone's orientation sensor (W3C DeviceOrientation, converted to a Y-up frame). For imported photos or video, the walking direction, camera height and covered arc are unknown: every combination is carved at low resolution and the one whose visual hull agrees best with all silhouettes wins.
  2. *Silhouettes (AI).* ISNet (DIS, salient-object segmentation) or U²-Net-p cuts the object out of every view; the largest central blob is kept.
  3. *Pose refinement.* For each view in turn, yaw, pitch, roll, distance and image offset are adjusted to maximise the IoU between that view's silhouette and the projection of the hull carved from all *other* views (leave-one-out silhouette consistency). The mean distance is renormalised every round, because a common scale cannot be observed from images. Views that still disagree (a failed cut-out) are left out.
  4. *Visual hull.* Shape-from-silhouette voxel carving: a voxel survives if (almost) every camera sees it inside the object's outline. A small vote tolerance absorbs bad masks. Cameras above an object never see under it, so a flat base is found where the lowest silhouette points meet the hull.
  5. *Depth carving (AI).* Outlines cannot see concave parts (the inside of a cup). Depth Anything V2 gives relative inverse depth per view; it is aligned to metres by a RANSAC fit to the hull's *lower envelope* (the hull always contains the object, so it is never behind the true surface). Voxels that at least two views see clearly in front of the observed surface are carved away.
  6. *Surface and colour.* The voxels become a smooth closed mesh (Gaussian-smoothed field → Surface Nets → Taubin smoothing). Each vertex is coloured from the three photos that see it most head-on, with z-buffer visibility.
  7. *Recognition (AI).* DETR (COCO) runs on three views; boxes overlapping the cut-out vote for the object's name, which labels the model and its oriented 3D box.
  Hand-held captures rarely keep the object centred at a fixed distance, so poses are refined coarse-to-fine (thickened outlines first, so thin parts such as bicycle tubes overlap), each view can be re-aimed at its cut-out, and gyroscope readings are cross-checked against the outlines. Depth maps are only computed once the outlines agree on a shape.
  `npm run test:orbit` renders a synthetic mug from noisy camera positions and a hand-held bicycle (off-centre, varying distance, thin parts) and checks that direction and height are solved, the result is close to the ideal visual hull, depth carving opens the cup, the mesh is closed, a broken mask is ignored, and processing keeps the model's points. Limits: scale comes from the distance you enter (calibrate with a known length), plain or shiny objects can confuse the cut-out, and deep hollows no camera can see into stay filled.
- **Depth (single-photo capture):** Depth Anything V2 Small predicts relative inverse depth from one photo. The app converts it to metres using the distance to the subject and the scene depth ratio you choose, back-projects each pixel through a pinhole camera model (iPhone main lens about 69° horizontal field of view), and triangulates the pixel grid into a mesh. It skips triangles across depth jumps so foreground and background are not joined. Single-image depth has no true scale, so the app offers calibration.
- **Semantic segmentation (M11):** SegFormer-B0 trained on ADE20K labels every pixel. Every 3D point comes from one pixel, so every point gets that pixel's class. These are real pretrained network predictions lifted to 3D.
- **Object detection (M12):** DETR ResNet-50 trained on COCO gives 2D boxes. For each box the app takes the 3D points inside it, keeps the ones near the object's median depth, and fits a 3D box (5th–95th percentiles) with class and confidence.
- **PLY uploads without a photo:** a pretrained 3D network needs a GPU server, which the free tier does not have. So uploaded files get a clearly labelled **geometric baseline**: RANSAC plane fitting finds floor, walls, ceiling and surfaces, voxel clustering separates objects, and oriented boxes come with a size-based class guess. `docs/AI_SERVICE.md` explains how to plug in a pretrained 3D model (for example PointNet++ or RandLA-Net) as a separate service later.
- **AI-assisted measurement (M13):** room height comes from the floor and ceiling planes. Length and width come from PCA on the floor points. Wall-to-wall distance comes from pairs of parallel wall planes. Object sizes come from the 3D boxes. All of these are suggestions you accept with one tap.
- Models run with ONNX Runtime Web (WebAssembly; WebGPU optional in Profile) and are cached on the device after the first download.

---

## 11. API reference

All routes except `health`, `config`, `auth/register` and `auth/login` need `Authorization: Bearer <token>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | API, database and storage status |
| GET | `/api/config` | Storage mode, upload limit |
| POST | `/api/auth/register` · `/api/auth/login` | Create account / sign in → `{ token, user }` |
| GET / PATCH | `/api/auth/me` | Current user / update name and preferences |
| POST | `/api/uploads/token` | Vercel Blob client-upload token (M2) |
| POST | `/api/uploads/local` | Raw upload in local development only |
| GET / POST | `/api/scans` | List (search, filter, sort, page) / register a validated scan (M3 re-validation) |
| GET / PATCH / DELETE | `/api/scans/:id` | Scan with files and latest job / update / delete with all files |
| POST | `/api/scans/:id/files` | Register a result file (processed, mesh, labels, thumbnail, photo, usdz) |
| POST | `/api/scans/:id/verify` | Server-side SHA-256 check of the stored raw file |
| GET / POST | `/api/scans/:id/jobs` | Processing job history / start a job |
| PATCH | `/api/jobs/:id` | Update job stage, progress, status, log |
| GET / POST | `/api/scans/:id/measurements` | List / save a measurement |
| PATCH / DELETE | `/api/measurements/:id` | Rename / delete a measurement |
| GET | `/api/stats` | Dashboard figures |

---

## 12. Making changes

| You want to change | Edit |
|---|---|
| Colours, fonts, spacing | `src/styles/global.css` (tokens at the top) |
| Navigation | `src/components/AppShell.jsx` |
| A screen | the matching file in `src/pages/` |
| Validation rules | `shared/validation.js` (browser and server both pick it up) |
| Processing steps | `src/lib/processing/pipeline.js`, `core.js` |
| Room/object classification | `src/lib/processing/scene.js` (`guessClass`, `analyzeScene`) |
| AI models | `MODELS` in `src/lib/ai/models.js` |
| 360° capture screen / reconstruction | `src/pages/capture/OrbitCapture.jsx` / `src/lib/orbit/geometry.js` |
| Database fields | `server/models/*.js` |
| API routes | `server/routes/*.js` |
| App name / icons | `vite.config.js` (manifest), `index.html`, `src/lib/brandMark.js` + `npm run icons` (needs Playwright: `npm i --no-save playwright`) |

---

## 13. Troubleshooting

- **`/api/health` shows a database error:** check `MONGODB_URI`, the user's password (URL-encode special characters) and that Network Access allows `0.0.0.0/0`.
- **"File storage is not configured" on Vercel:** connect a Blob store (section 6, step 5) and redeploy.
- **Uploads fail with 403 from Blob:** the store must allow public access.
- **Camera does not open:** use the HTTPS Vercel URL, allow camera access in Settings › Safari › Camera, or import photos / a video.
- **The 360° ring does not fill by itself:** motion access was refused or the browser has no gyroscope. Use the shutter button and step about 15° between photos, or allow Motion & Orientation Access in Settings › Apps › Safari and start again.
- **"The free AI GPU allowance is used up":** Hugging Face gives each network a small free GPU quota per day. Add a free token in Profile (huggingface.co › Settings › Access Tokens › New token, type Read), or wait; meanwhile the phone builds the models.
- **The AI model looks wrong:** photograph the whole object, filling most of the frame, from slightly above, against a plain background, without other objects in view. For 360° captures, keep it centred while walking around it.
- **The 360° model is lumpy or too fat:** keep the object centred at the same distance, use a plain background that contrasts with the object, avoid walking past other objects, and make a full circle. The result panel shows how well the views agreed and which cut-outs were left out.
- **The AI step is slow the first time:** that is the model download. Later runs use the cached models. Choose **Fast** detail on older phones.
- **The phone runs out of memory on a large PLY:** lower **Maximum points** on the processing screen or in Profile.
- **Measurements on camera scans look wrong:** calibrate the scale with a known length.
