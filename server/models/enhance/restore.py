"""Local CPU super-resolution. One tiled frame at a time, no external service."""
import os
import subprocess
import sys

import cv2
import numpy as np

cv2.setNumThreads(2)
model = cv2.dnn_superres.DnnSuperResImpl_create()
model.readModel(os.path.join(os.path.dirname(__file__), 'FSRCNN_x2.pb'))
model.setModel('fsrcnn', 2)


def restore(frame, width, height):
    # Neighbouring tiles overlap to avoid hard seams at the convolution edges.
    h, w = frame.shape[:2]
    output = np.empty((h * 2, w * 2, 3), dtype=np.uint8)
    for y in range(0, h, 256):
        for x in range(0, w, 256):
            top, left = max(y - 12, 0), max(x - 12, 0)
            end, right = min(y + 256, h), min(x + 256, w)
            tile = model.upsample(frame[top:end + 12, left:right + 12])
            output[2*y:2*end, 2*x:2*right] = tile[2*(y-top):2*(end-top), 2*(x-left):2*(right-left)]
    return cv2.resize(output, (width, height), interpolation=cv2.INTER_LANCZOS4)


def video(src, dest, width, height):
    reader = cv2.VideoCapture(src)
    fps = reader.get(cv2.CAP_PROP_FPS)
    if not reader.isOpened() or not 0 < fps <= 240:
        raise ValueError("Unsupported frame rate")
    # Copy timing from the source's average rate and retain the original audio track.
    cmd = ['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'rawvideo',
           '-pix_fmt', 'bgr24', '-s', f'{width}x{height}', '-r', str(fps), '-i', 'pipe:0',
           '-i', src, '-map', '0:v:0', '-map', '1:a:0?', '-threads', '2', '-c:v', 'libx264',
           '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
           '-b:a', '192k', '-movflags', '+faststart', dest]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE) as enc:
        while True:
            ok, frame = reader.read()
            if not ok:
                break
            enc.stdin.write(restore(frame, width, height).tobytes())
        reader.release()
        enc.stdin.close()
        if enc.wait():
            raise RuntimeError("Encoder failed")


if __name__ == '__main__':
    if sys.argv[1] == 'check':
        restore(np.zeros((12, 12, 3), np.uint8), 24, 24)
    else:
        kind, src, dest, w, h = sys.argv[1:]
        if kind == 'photo':
            frame = cv2.imread(src)
            if frame is None or not cv2.imwrite(dest, restore(frame, int(w), int(h)), [cv2.IMWRITE_JPEG_QUALITY, 94]):
                raise ValueError("Cannot restore photo")
        else:
            video(src, dest, int(w), int(h))
