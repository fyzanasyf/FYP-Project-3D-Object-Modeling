# Plugging in a pretrained 3D network (future work for M11 / M12)

Camera captures already use pretrained networks (SegFormer, DETR, Depth Anything) in the browser.
Uploaded PLY files, and the future LiDAR scans, have no photo. They currently get the geometric
baseline in `src/lib/processing/scene.js`. To use a pretrained **3D** network on them, run it as a
separate service, because Vercel's free functions have no GPU and a 250 MB size limit.

## Suggested setup

- **Model:** a point-cloud segmentation network trained on indoor scenes, for example RandLA-Net or
  KPConv on S3DIS / ScanNet (Open3D-ML ships pretrained weights). For detection, use VoteNet or a
  similar model on ScanNet / SUN RGB-D (MMDetection3D).
- **Host:** a free Hugging Face Space (Docker or Gradio) or Google Colab with a public tunnel for demos.
- **Framework:** FastAPI.

## Contract the web app can call

```
POST /segment
  body:   { "points": [[x,y,z], ...], "colors": [[r,g,b], ...] }      # metres, Y up, ≤ 150k points
  return: { "classes": ["ceiling","floor","wall",...], "labels": [2,1,1,...], "model": "RandLA-Net S3DIS" }

POST /detect
  body:   same as /segment
  return: { "detections": [ { "label": "chair", "score": 0.91,
                              "center": {"x":..,"y":..,"z":..}, "size": {"x":..,"y":..,"z":..}, "yaw": 0.0 } ],
            "model": "VoteNet ScanNet" }
```

The return shapes match what the app already stores in `scan.ai.segmentation` and
`scan.ai.detections`, so the viewer, legend, boxes and dimension suggestions work without changes.

## Where to call it

In `src/lib/jobRunner.js`, after the worker result arrives and before the GLB export:

1. Send `result.positions` / `result.colors` to `/segment` and `/detect`. Send them straight from the
   browser to the service (enable CORS there), not through Vercel, because the request is larger than 4.5 MB.
2. Replace `result.labels`, `result.classes` and `result.detections` with the response.
3. Set `segmentation.method = 'pretrained-3d'` and `segmentation.model` to the model name.
4. Recompute the suggestions with `measurementSuggestions()` from `scene.js`.
