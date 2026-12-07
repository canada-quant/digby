---
name: image-prompting
description: Create or edit an image with generate_image — a full prompt (subject, setting, style, light, composition), the right shape, one focused revision at a time.
category: Research & writing
---
# Image prompting

Use this when the owner asks you to draw, design, generate, illustrate or mock up an image, or to edit or re-style one they attached.

## Write the prompt in full sentences

Cover, in this order:

1. **Subject** — who or what, doing what, with concrete details (age, clothing, material, colour, count).
2. **Setting** — place, time of day, season, background.
3. **Style** — photo (lens, film stock), illustration (flat vector, watercolour, line art), 3D render, poster, icon.
4. **Light and mood** — soft morning light, high contrast, warm, moody.
5. **Composition** — close-up, wide shot, centred, rule of thirds, empty space for text on the left.
6. **Text in the image** — quote the exact words ("a sign that reads "OPEN"") and keep it short; long text renders badly.

Example: "A flat vector illustration of a small bakery storefront at dawn, warm orange light in the windows, a chalkboard sign that reads "FRESH BREAD", soft pastel palette, centred composition with empty sky at the top for a headline."

## Call the tool

- `generate_image` with `prompt`, and `aspect`: square (avatars, icons), landscape or wide (banners, slides), portrait or tall (posters, phone screens).
- `style` for a short style hint; `negativePrompt` for things to avoid (e.g. "blurry, extra fingers, watermark").
- To edit an attached image pass `referenceUploadId`; to revise one you made earlier pass `referenceFileId`. Describe only the change you want plus what must stay the same.

## After it renders

The image already shows in the chat and is saved to Files — never paste it again or embed base64. Say in one line what you made and offer ONE specific revision. For a deck, use its File id on an image slide (slide-deck skill).

## Limits

Do not imitate a living artist's signature style by name, create realistic images of real private people, or produce logos that copy an existing brand. Offer an original alternative instead.
