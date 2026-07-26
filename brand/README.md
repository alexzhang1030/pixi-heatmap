# Brand assets

- `logo-source.png` is the transparent contour mark.
- `icon-source.png` is the rounded-square app icon.
- `docs/public/logo.png` is the cropped 512 px README mark.
- `docs/public/icon.png` and `icon-192.png` serve browser and social metadata.
- `docs/public/favicon.ico` contains 16, 32, and 48 px PNG frames.

Rebuild the derived PNG files with:

```sh
ffmpeg -y -i brand/logo-source.png \
  -vf "crop=576:576:224:210,scale=512:512:flags=lanczos,format=rgba" \
  -frames:v 1 docs/public/logo.png

ffmpeg -y -i brand/icon-source.png \
  -vf "crop=640:640:190:176,scale=512:512:flags=lanczos,format=rgba" \
  -frames:v 1 docs/public/icon.png

ffmpeg -y -i docs/public/icon.png \
  -vf "scale=192:192:flags=lanczos,format=rgba" \
  -frames:v 1 docs/public/icon-192.png

uv run --with pillow python -c \
  "from PIL import Image; im=Image.open('docs/public/icon.png').convert('RGBA'); im.save('docs/public/favicon.ico', format='ICO', sizes=[(16,16),(32,32),(48,48)])"
```
