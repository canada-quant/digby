#!/usr/bin/env python3
"""digby-video-engine — renders ONE clip through the locally-installed pipeline.

Runs INSIDE the venv `digby-video-install` creates (torch / diffusers are NOT in
the image — that is the point: the heavy, multi-GB pipeline is the operator's
EXPLICIT opt-in local action, never a build-time layer). Invoked by
`digby-video-serve` as a subprocess; runnable by hand:

    /opt/digby-video/venv/bin/python /opt/digby-video/engine.py \
        --prompt "..." --width 832 --height 480 --frames 81 --out clip.mp4

Default model: **Wan-AI/Wan2.1-T2V-1.3B-Diffusers** (Apache-2.0) — the same
family the seat's DashScope built-ins serve remotely, here locally: 480p,
8.19 GB VRAM, ~4 min per 5 s clip on an RTX 4090 (the model card's own
measure). Text-to-video only; an image-to-video install (any [i2v] weights
dir) is honoured through the SAME entry point (--image).

`--plan` prints the render plan as JSON and exits 0 WITHOUT importing torch —
the dep-free validation path (the server's selftest and CI smoke use it to
prove the contract mapping: aspect → canvas, seconds → frames, fps).
"""
import argparse
import json
import os
import sys

FPS = 16          # the Wan pipeline's native rate: num_frames = seconds*16 + 1
CANVAS = {        # the 1.3B model's 480p grid (the model card: 832*480 / 480*832)
    'landscape': (832, 480),
    'portrait': (480, 832),
    'square': (640, 640),
}
NEGATIVE_PROMPT = (
    'Bright tones, overexposed, static, blurred details, subtitles, style, works, '
    'paintings, images, static, overall gray, worst quality, low quality, JPEG '
    'compression residue, ugly, incomplete, extra fingers, poorly drawn hands, '
    'poorly drawn faces, deformed, disfigured, misshapen limbs, fused fingers, '
    'still picture, messy background, three legs, many people in the background, '
    'walking backwards'
)


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description='render one clip on the local video pipeline')
    ap.add_argument('--prompt', required=True)
    ap.add_argument('--width', type=int, default=832)
    ap.add_argument('--height', type=int, default=480)
    ap.add_argument('--frames', type=int, default=81)
    ap.add_argument('--fps', type=int, default=FPS)
    ap.add_argument('--image', help='a reference still — the FIRST frame (image-to-video weights only)')
    ap.add_argument('--out', required=True)
    ap.add_argument('--weights', default=os.path.join(
        os.environ.get('DIGBY_VIDEO_MODEL_DIR', '/opt/digby-video'), 'weights'))
    ap.add_argument('--device', default='auto', choices=['auto', 'cuda', 'cpu'])
    ap.add_argument('--guidance', type=float, default=5.0)
    ap.add_argument('--negative', default=NEGATIVE_PROMPT)
    ap.add_argument('--plan', action='store_true', help='print the plan JSON and exit (no torch import)')
    return ap.parse_args(argv)


def plan(args):
    """Pure: the render plan. Dep-free so CI can pin the contract mapping."""
    frames = max(9, min(481, int(args.frames)))
    seconds = round((frames - 1) / max(1, args.fps), 2)
    # snap the canvas to the model's own grid when the request is off it (the
    # server passes the seat's CUSTOM_SIZES; the pipeline snaps to 480p)
    width, height = int(args.width), int(args.height)
    ratio = width / max(1, height)
    aspect = 'landscape' if ratio > 1.1 else 'portrait' if ratio < 0.9 else 'square'
    grid_w, grid_h = CANVAS[aspect]
    return {
        'ok': True,
        'model': 'Wan-AI/Wan2.1-T2V-1.3B-Diffusers',
        'weights': args.weights,
        'prompt_chars': len(args.prompt),
        'aspect': aspect,
        'requested_canvas': [width, height],
        'canvas': [grid_w, grid_h],
        'frames': frames,
        'fps': args.fps,
        'duration_sec': seconds,
        'image_to_video': bool(args.image),
        'device': 'auto (resolved at render time)' if args.device == 'auto' else args.device,
        'guidance': args.guidance,
    }


def render(args):
    import torch                                   # the venv's, never the image's
    from diffusers import AutoencoderKLWan, WanPipeline, WanImageToVideoPipeline
    from diffusers.utils import export_to_video

    weights = args.weights
    index_path = os.path.join(weights, 'model_index.json')
    if not os.path.isfile(index_path):
        return {'ok': False, 'error': 'no model_index.json under %s — run digby-video-install first' % weights}
    with open(index_path, encoding='utf-8') as f:
        pipeline_class = json.load(f).get('_class_name', '')

    device = args.device
    if device == 'auto':
        device = 'cuda' if torch.cuda.is_available() else 'cpu'
    if device == 'cuda' and not torch.cuda.is_available():
        return {'ok': False, 'error': 'device is cuda but torch.cuda.is_available() is false'}

    # Render at the model's OWN grid, not the requested canvas: the backend's
    # seat sends the custom grid (1344x768…), ~2.9x the 1.3B's pixels — at raw
    # size a 5 s landscape clip blows both the serve wall clock and the seat's
    # leg budget (the free path would defeat itself). plan() is the single
    # source of the mapping; render uses its snapped canvas + frame clamp, so
    # --plan and the render agree.
    p = plan(args)
    width, height = p['canvas']
    frames = p['frames']

    if args.image:
        # image-to-video needs I2V weights (the default install is T2V-only);
        # refuse honestly rather than silently ignoring the still
        if pipeline_class != 'WanImageToVideoPipeline':
            return {'ok': False, 'error':
                    'the installed weights are text-to-video (%s) — image-to-video needs '
                    'WanImageToVideo weights (see docs/CODING_RUNNER_IMAGE.md)' % pipeline_class}
        from PIL import Image
        pipe = WanImageToVideoPipeline.from_pretrained(weights, torch_dtype=torch.bfloat16)
        pipe.to(device)
        image = Image.open(args.image).convert('RGB')
        frames_out = pipe(
            prompt=args.prompt, negative_prompt=args.negative, image=image,
            height=height, width=width, num_frames=frames,
            guidance_scale=args.guidance,
        ).frames[0]
    else:
        if pipeline_class != 'WanPipeline':
            return {'ok': False, 'error': 'unexpected pipeline class %s under %s (WanPipeline expected)' % (pipeline_class, weights)}
        vae = AutoencoderKLWan.from_pretrained(weights, subfolder='vae', torch_dtype=torch.float32)
        pipe = WanPipeline.from_pretrained(weights, vae=vae, torch_dtype=torch.bfloat16)
        pipe.to(device)
        frames_out = pipe(
            prompt=args.prompt, negative_prompt=args.negative,
            height=height, width=width, num_frames=frames,
            guidance_scale=args.guidance,
        ).frames[0]

    if device == 'cpu':
        print('digby-video-engine: rendering on CPU — a 5 s clip can take hours; '
              'a CUDA GPU is the practical path', file=sys.stderr)
    export_to_video(frames_out, args.out, fps=args.fps)
    return {'ok': True, 'out': args.out, 'frames': frames, 'fps': args.fps,
            'width': width, 'height': height, 'device': device}


def main():
    args = parse_args()
    if args.plan:
        print(json.dumps(plan(args)))
        return
    try:
        result = render(args)
    except Exception as exc:
        result = {'ok': False, 'error': '%s: %s' % (type(exc).__name__, exc)}
    print(json.dumps(result))
    sys.exit(0 if result.get('ok') else 1)


if __name__ == '__main__':
    main()
